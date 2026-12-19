import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { FactoryGitMutator, FactoryVerifier } from '../factory/implementation.ts';
import { FactoryOrchestrator } from '../factory/orchestrator.ts';
import { FactoryDraftPrPublisher, type FactoryPullRequestClient } from '../factory/publisher.ts';
import { runFactoryPipeline, type FactoryPipelineDependencies } from '../factory/run.ts';
import { MemoryFactoryRunStore } from '../factory/store.ts';
import type { FactoryTask, ImplementationPlan, TaskClassification } from '../factory/types.ts';
import type { FactoryAutonomyPolicy } from '../factory/types.ts';

const task: FactoryTask = {
  issueNumber: 94,
  title: 'Add factory pipeline',
  body: 'Implement it.',
  repository: 'jellydn/flowly',
};
const classification: TaskClassification = {
  actionable: true,
  type: 'feature',
  priority: 'high',
  complexity: 'large',
  missingInformation: [],
};
const plan: ImplementationPlan = {
  summary: 'Build the remaining factory stages.',
  steps: ['Plan', 'Implement', 'Review'],
  acceptanceCriteria: [{ description: 'A draft PR is created.' }],
  verificationCommands: ['npm test'],
};
const DIFF = [
  'diff --git a/factory/run.ts b/factory/run.ts',
  '--- a/factory/run.ts',
  '+++ b/factory/run.ts',
  '@@ -1,0 +1,1 @@',
  '+export async function runFactoryPipeline() {}',
].join('\n');
const COMMIT = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';

describe('runFactoryPipeline', () => {
  test('defaults to plan only when no autonomy policy is configured', async () => {
    const calls: string[] = [];
    const dependencies = pipelineDependencies(calls);
    dependencies.autonomyPolicy = undefined;

    const result = await runFactoryPipeline(task, dependencies);

    assert.equal(result.state, 'planned');
    assert.equal(result.autonomy?.effectiveLevel, 'plan-only');
    assert.equal(
      result.autonomy?.gateDecisions.find((decision) => decision.boundary === 'implementation')
        ?.allowed,
      false,
    );
    assert.equal(
      calls.some((call) => call.startsWith('implement:')),
      false,
    );
    assert.equal(
      calls.some((call) => call.startsWith('create:')),
      false,
    );
  });

  test('implement-and-verify level stops before review and draft publication', async () => {
    const calls: string[] = [];
    const dependencies = pipelineDependencies(calls);
    dependencies.autonomyPolicy = {
      ...publishPolicy,
      version: 'test-verify-v1',
      defaultLevel: 'implement-and-verify',
      maximumLevel: 'implement-and-verify',
    };

    const result = await runFactoryPipeline(task, dependencies);

    assert.equal(result.state, 'reviewing');
    assert.equal(result.review, undefined);
    assert.equal(result.prNumber, undefined);
    assert.equal(
      calls.some((call) => call.startsWith('review:')),
      false,
    );
    assert.equal(
      calls.some((call) => call.startsWith('create:')),
      false,
    );
  });

  test('one-run confirmations advance one boundary and remain idempotent on retry', async () => {
    const calls: string[] = [];
    const dependencies = pipelineDependencies(calls);
    dependencies.autonomyPolicy = undefined;
    dependencies.manualConfirmation = 'implementation';

    const implemented = await runFactoryPipeline(task, dependencies);
    assert.equal(implemented.state, 'reviewing');
    assert.equal(implemented.prNumber, undefined);
    assert.equal(
      implemented.autonomy?.gateDecisions.find((decision) => decision.boundary === 'implementation')
        ?.manualConfirmation,
      true,
    );

    dependencies.manualConfirmation = 'publication';
    const published = await runFactoryPipeline(task, dependencies);
    const retried = await runFactoryPipeline(task, dependencies);
    assert.equal(published.state, 'completed');
    assert.equal(retried.id, published.id);
    assert.equal(calls.filter((call) => call.startsWith('implement:')).length, 1);
    assert.equal(calls.filter((call) => call.startsWith('create:')).length, 1);
  });

  test('runs classify → plan → implement → review → draft PR without merging', async () => {
    const calls: string[] = [];
    const dependencies = pipelineDependencies(calls);

    const result = await runFactoryPipeline(task, dependencies);

    assert.equal(result.state, 'completed');
    assert.equal(result.prNumber, 110);
    assert.equal(result.branch, 'factory/94-add-factory-pipeline');
    assert.deepEqual(result.plan, plan);
    assert.match(calls.join('\n'), /classify:/);
    assert.match(calls.join('\n'), /plan:/);
    assert.match(calls.join('\n'), /implement:/);
    assert.match(calls.join('\n'), /review:/);
    assert.match(calls.join('\n'), /create:/);
    assert.equal(
      calls.some((call) => call.startsWith('merge:') || call.startsWith('approve:')),
      false,
    );
  });

  test('stops non-actionable issues before planning or implementation', async () => {
    const calls: string[] = [];
    const dependencies = pipelineDependencies(calls, {
      actionable: false,
      missingInformation: ['Describe the expected behavior.'],
    });

    const result = await runFactoryPipeline(task, dependencies);

    assert.equal(result.state, 'needs-input');
    assert.equal(result.plan, undefined);
    assert.equal(result.prNumber, undefined);
    assert.equal(
      calls.some((call) => call.startsWith('plan:')),
      false,
    );
    assert.equal(
      calls.some((call) => call.startsWith('implement:')),
      false,
    );
    assert.equal(
      calls.some((call) => call.startsWith('create:')),
      false,
    );
  });

  test('resumes a queued run left by a previous delivery', async () => {
    const calls: string[] = [];
    const dependencies = pipelineDependencies(calls);
    await dependencies.orchestrator.start(task);

    const result = await runFactoryPipeline(task, dependencies);

    assert.equal(result.state, 'completed');
    assert.equal(result.prNumber, 110);
    assert.equal(calls.filter((call) => call.startsWith('classify:')).length, 1);
    assert.equal(calls.filter((call) => call.startsWith('plan:')).length, 1);
  });

  test('does not re-classify or re-plan duplicate deliveries of a completed run', async () => {
    const calls: string[] = [];
    const dependencies = pipelineDependencies(calls);

    const first = await runFactoryPipeline(task, dependencies);
    const second = await runFactoryPipeline(task, dependencies);

    assert.equal(first.id, second.id);
    assert.equal(second.state, 'completed');
    assert.equal(calls.filter((call) => call.startsWith('classify:')).length, 1);
    assert.equal(calls.filter((call) => call.startsWith('plan:')).length, 1);
    assert.equal(calls.filter((call) => call.startsWith('create:')).length, 1);
  });

  test('failed verification completes as failed and never opens a PR', async () => {
    const calls: string[] = [];
    const dependencies = pipelineDependencies(calls);
    dependencies.autonomyPolicy = {
      ...publishPolicy,
      demotions: { 'verification-failure': 'plan-only' },
    };
    dependencies.verifier = {
      async run(commands) {
        return commands.map((command) => ({
          command,
          exitCode: 1,
          stdout: '',
          stderr: 'boom',
          durationMs: 1,
          timedOut: false,
        }));
      },
    };

    const result = await runFactoryPipeline(task, dependencies);

    assert.equal(result.state, 'failed');
    assert.equal(result.autonomy?.effectiveLevel, 'plan-only');
    assert.deepEqual(result.autonomy?.evidence.events, ['verification-failure']);
    assert.equal(
      result.autonomy?.gateDecisions.find((decision) => decision.boundary === 'implementation')
        ?.allowed,
      false,
    );
    assert.equal(result.prNumber, undefined);
    assert.equal(
      calls.some((call) => call.startsWith('create:')),
      false,
    );
    assert.equal(
      calls.some((call) => call.startsWith('push:')),
      false,
    );
  });

  test('a failed check comments on the issue, and a retry runs a new attempt', async () => {
    const calls: string[] = [];
    const dependencies = pipelineDependencies(calls);
    dependencies.runUrl = 'https://github.com/jellydn/flowly/actions/runs/7';
    const comments: string[] = [];
    dependencies.progress = {
      async publish(_task, body) {
        comments.push(body);
      },
    };
    let verifications = 0;
    dependencies.verifier = {
      async run(commands) {
        verifications += 1;
        return commands.map((command) => ({
          command,
          exitCode: verifications === 1 ? 2 : 0,
          stdout: '',
          stderr: '',
          durationMs: 1,
          timedOut: false,
        }));
      },
    };

    const failed = await runFactoryPipeline(task, dependencies);
    assert.equal(failed.state, 'failed');
    assert.equal(
      comments.at(-1),
      [
        'Factory verification failed on attempt 1: `npm test` exited with code 2.',
        `Run \`${failed.id}\`: \`npm run factory -- runs explain ${failed.id}\`, log: https://github.com/jellydn/flowly/actions/runs/7.`,
        `To try again from a fresh clone, run \`npm run factory -- runs retry ${failed.id}\`, then add the \`factory\` label again.`,
      ].join('\n'),
    );
    // Relabeling alone keeps the failed run.
    assert.equal((await runFactoryPipeline(task, dependencies)).state, 'failed');

    await dependencies.orchestrator.retry(failed.id);
    const completed = await runFactoryPipeline(task, dependencies);
    const duplicate = await runFactoryPipeline(task, dependencies);

    assert.equal(completed.id, failed.id);
    assert.equal(completed.state, 'completed');
    assert.equal(completed.branch, 'factory/94-add-factory-pipeline-attempt-2');
    assert.deepEqual(completed.previousAttempts?.[0]?.autonomyEvents, ['verification-failure']);
    assert.deepEqual(completed.autonomy?.evidence, {
      ...completed.autonomy?.evidence,
      runsConsidered: 1,
      verificationSamples: 1,
      verificationSuccesses: 0,
      events: ['verification-failure'],
    });
    assert.ok(completed.events?.some((event) => event.type === 'run.resumed'));
    assert.equal(duplicate.state, 'completed');
    // Each attempt implements and verifies in its own clone; the replay reuses the draft PR.
    assert.deepEqual(
      calls.filter((call) => call.startsWith('workspace:')),
      [
        `workspace:${failed.id}:factory/94-add-factory-pipeline`,
        `workspace:${failed.id}:factory/94-add-factory-pipeline`,
        `workspace:${failed.id}-a2:factory/94-add-factory-pipeline-attempt-2`,
        `workspace:${failed.id}-a2:factory/94-add-factory-pipeline-attempt-2`,
      ],
    );
    assert.deepEqual(
      calls.filter((call) => call.startsWith('push:') || call.startsWith('create:')),
      [`push:${COMMIT}`, 'create:factory/94-add-factory-pipeline-attempt-2'],
    );
  });

  test('applies review demotion before publication and keeps retries blocked', async () => {
    const calls: string[] = [];
    const dependencies = pipelineDependencies(calls);
    dependencies.autonomyPolicy = {
      ...publishPolicy,
      defaultLevel: 'implement-and-verify',
      demotions: { 'review-failure': 'implement-and-verify' },
    };
    dependencies.manualConfirmation = 'publication';
    dependencies.reviewer = {
      async review() {
        calls.push('review:changes-requested');
        return {
          summary: 'The implementation does not satisfy the plan.',
          verdict: 'REQUEST_CHANGES',
          findings: [
            { title: 'Missing behavior', explanation: 'The required behavior is absent.' },
          ],
        };
      },
    };
    dependencies.judgmentsFrom = () => [];

    const stopped = await runFactoryPipeline(task, dependencies);
    const retried = await runFactoryPipeline(task, dependencies);

    assert.equal(stopped.state, 'reviewing');
    assert.equal(retried.state, 'reviewing');
    assert.equal(retried.autonomy?.effectiveLevel, 'implement-and-verify');
    assert.deepEqual(retried.autonomyEvents, ['review-failure']);
    assert.equal(
      retried.autonomy?.gateDecisions.find((decision) => decision.boundary === 'publication')
        ?.allowed,
      false,
    );
    assert.equal(calls.filter((call) => call === 'review:changes-requested').length, 1);
    assert.equal(
      calls.some((call) => call.startsWith('create:')),
      false,
    );
  });

  test('applies publication demotion before a failed publish can retry', async () => {
    const calls: string[] = [];
    const dependencies = pipelineDependencies(calls);
    dependencies.autonomyPolicy = {
      ...publishPolicy,
      defaultLevel: 'implement-and-verify',
      demotions: { 'publication-failure': 'implement-and-verify' },
    };
    dependencies.manualConfirmation = 'publication';
    let publishAttempts = 0;
    dependencies.publisher.publish = async () => {
      publishAttempts += 1;
      throw new Error('GitHub unavailable.');
    };

    await assert.rejects(() => runFactoryPipeline(task, dependencies), /GitHub unavailable/);
    const retried = await runFactoryPipeline(task, dependencies);

    assert.equal(retried.state, 'reviewing');
    assert.equal(retried.autonomy?.effectiveLevel, 'implement-and-verify');
    assert.deepEqual(retried.autonomyEvents, ['publication-failure']);
    assert.equal(publishAttempts, 1);
  });
});

function pipelineDependencies(
  calls: string[],
  classify: Partial<TaskClassification> = {},
): FactoryPipelineDependencies {
  const client = fakeClient(calls);
  return {
    orchestrator: new FactoryOrchestrator(new MemoryFactoryRunStore()),
    classifier: {
      async classify() {
        calls.push('classify:');
        return { ...classification, ...classify };
      },
    },
    planner: {
      async plan() {
        calls.push('plan:');
        return plan;
      },
    },
    progress: {
      async publish(_task, body) {
        calls.push(`progress:${body.split('\n')[0]}`);
      },
    },
    git: fakeGit(calls),
    implementer: {
      async implement({ workspace }) {
        calls.push(`implement:${workspace.path}`);
      },
    },
    verifier: fakeVerifier(calls),
    reviewer: {
      async review(evidence) {
        calls.push(`review:${evidence.branch}`);
        return {
          summary: 'Acceptance criteria hold against the diff.',
          verdict: 'COMMENT',
          findings: [],
        };
      },
    },
    publisher: new FactoryDraftPrPublisher(client),
    readDiff: async (current) => {
      calls.push(`diff:${current.branch}`);
      return DIFF;
    },
    judgmentsFrom: (evidence) =>
      evidence.acceptanceCriteria.map((criterion) => ({
        description: criterion.description,
        satisfied: true,
        evidence: `${criterion.description} is present in the diff.`,
      })),
    autonomyPolicy: publishPolicy,
  };
}

const publishPolicy: FactoryAutonomyPolicy = {
  version: 'test-publish-v1',
  promotionEnabled: false,
  defaultLevel: 'publish-draft-pr',
  maximumLevel: 'publish-draft-pr',
  minimumSamples: { implementAndVerify: 1, publishDraftPr: 1 },
  promotionThresholds: {
    verificationSuccessRate: 1,
    reviewReadyRate: 1,
    publicationSuccessRate: 1,
  },
  demotions: {},
};

function fakeGit(calls: string[]): FactoryGitMutator {
  return {
    async createWorkspace(id, branch, baseRef) {
      calls.push(`workspace:${id}:${branch}`);
      return { id, branch, baseRef: baseRef ?? 'origin/main', path: '/workspace' };
    },
    async commit(_workspace, message) {
      calls.push(`commit:${message}`);
      return { commitSha: COMMIT, changedFiles: ['factory/run.ts'] };
    },
    async push(_workspace, commitSha) {
      calls.push(`push:${commitSha}`);
    },
    async isPristine() {
      return true;
    },
    async remoteBranchSha() {
      return null;
    },
  };
}

function fakeVerifier(calls: string[]): FactoryVerifier {
  return {
    async run(commands, workspacePath) {
      calls.push(`verify:${workspacePath}`);
      return commands.map((command) => ({
        command,
        exitCode: 0,
        stdout: '',
        stderr: '',
        durationMs: 1,
        timedOut: false,
      }));
    },
  };
}

function fakeClient(calls: string[]): FactoryPullRequestClient {
  const existing: Array<{
    number: number;
    htmlUrl: string;
    draft: boolean;
    state: 'open' | 'closed';
    head: string;
    base: string;
  }> = [];
  return {
    owner: 'jellydn',
    repo: 'flowly',
    async findPullRequestsByHead(head) {
      calls.push(`find:${head}`);
      return existing.filter((pullRequest) => pullRequest.head === head);
    },
    async createDraftPullRequest(input) {
      calls.push(`create:${input.head}`);
      const record = {
        number: 110,
        htmlUrl: 'https://github.com/jellydn/flowly/pull/110',
        draft: true,
        state: 'open' as const,
        head: input.head,
        base: input.base,
      };
      existing.push(record);
      return record;
    },
  };
}
