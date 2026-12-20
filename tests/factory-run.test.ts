import assert from 'node:assert/strict';
import { appendFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, test } from 'node:test';
import { runFlueImplementer } from '../factory/agent-implementer.ts';
import { implementerUsageReport } from '../factory/implementer-usage.ts';
import type {
  FactoryBranchCleaner,
  FactoryGitMutator,
  FactoryImplementer,
  FactoryVerifier,
} from '../factory/implementation.ts';
import { projectFactoryRun } from '../factory/events.ts';
import { FactoryOrchestrator } from '../factory/orchestrator.ts';
import { FactoryDraftPrPublisher, type FactoryPullRequestClient } from '../factory/publisher.ts';
import { deleteEarlierBranches, earlierBranchesToDelete } from '../factory/repair.ts';
import { runFactoryPipeline, type FactoryPipelineDependencies } from '../factory/run.ts';
import { FileFactoryRunStore, MemoryFactoryRunStore } from '../factory/store.ts';
import type {
  FactoryRun,
  FactoryTask,
  ImplementationPlan,
  TaskClassification,
} from '../factory/types.ts';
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

describe('runFactoryPipeline repair loop (ADR 0024)', () => {
  const repairPolicy = (repair: FactoryAutonomyPolicy['repair']): FactoryAutonomyPolicy => ({
    ...publishPolicy,
    demotions: { 'verification-failure': 'plan-only', 'review-failure': 'implement-and-verify' },
    repair,
  });
  const changesRequested = {
    summary: 'The null case is not handled.',
    verdict: 'REQUEST_CHANGES' as const,
    findings: [{ title: 'Null input', explanation: 'run(null) throws.' }],
  };
  const approved = { summary: 'Looks right.', verdict: 'COMMENT' as const, findings: [] };

  test('repairs a failed check, then a change request, and publishes the third round', async () => {
    const calls: string[] = [];
    const dependencies = pipelineDependencies(calls);
    dependencies.autonomyPolicy = repairPolicy({ maxRounds: 2 });
    const inputs: unknown[] = [];
    dependencies.implementer = {
      async implement(input) {
        calls.push(`implement:${input.workspace.path}`);
        inputs.push(input.repair);
      },
    };
    let verifications = 0;
    dependencies.verifier = {
      async run(commands) {
        verifications += 1;
        return commands.map((command) => ({
          command,
          exitCode: verifications === 1 ? 1 : 0,
          stdout: verifications === 1 ? 'expected 2, received 3' : '',
          stderr: '',
          durationMs: 1,
          timedOut: false,
        }));
      },
    };
    const reviews = [changesRequested, approved];
    dependencies.reviewer = {
      async review() {
        return reviews.shift()!;
      },
    };

    const result = await runFactoryPipeline(task, dependencies);

    assert.equal(result.state, 'completed');
    assert.equal(result.branch, 'factory/94-add-factory-pipeline-attempt-3');
    assert.deepEqual(inputs, [
      undefined,
      {
        round: 1,
        reason: 'verification',
        findings: ['Verification command failed with exit code 1: npm test'],
        failedChecks: [{ command: 'npm test', exitCode: 1, output: 'expected 2, received 3' }],
      },
      {
        round: 2,
        reason: 'review',
        findings: ['Null input: run(null) throws.'],
        failedChecks: [],
      },
    ]);
    // Each round keeps its autonomy event; the run's own level is not demoted mid-loop.
    assert.deepEqual(
      result.previousAttempts?.map((attempt) => attempt.autonomyEvents),
      [['verification-failure'], ['review-failure']],
    );
    assert.equal(result.autonomy?.effectiveLevel, 'publish-draft-pr');
    assert.deepEqual(
      calls.filter((call) => call.startsWith('push:') || call.startsWith('create:')),
      [`push:${COMMIT}`, `push:${COMMIT}`, 'create:factory/94-add-factory-pipeline-attempt-3'],
    );
    const timeline = result.events!.filter((event) => event.type.startsWith('repair.'));
    assert.deepEqual(
      timeline.map((event) => [event.type, event.metadata.round, event.metadata.outcome]),
      [
        ['repair.started', 1, undefined],
        ['repair.completed', 1, 'changes-requested'],
        ['repair.started', 2, undefined],
        ['repair.completed', 2, 'review-ready'],
      ],
    );
  });

  test('a GitHub check that fails on the draft PR head starts a repair round (ADR 0029)', async (t) => {
    const directory = await mkdtemp(path.join(tmpdir(), 'flowly-github-checks-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const calls: string[] = [];
    const dependencies = pipelineDependencies(calls);
    // The file store parses each run on load, so the observation must survive the schema.
    dependencies.orchestrator = new FactoryOrchestrator(new FileFactoryRunStore(directory));
    dependencies.autonomyPolicy = repairPolicy({ maxRounds: 1 });
    dependencies.checkPolicy = async () => ({
      baseSha: 'b'.repeat(40),
      digest: 'sha256:policy',
      mandatory: [],
      definitions: [],
      github: { checks: ['check'], timeoutMinutes: 1 },
    });
    const repairs: unknown[] = [];
    dependencies.implementer = {
      async implement(input) {
        repairs.push(input.repair);
      },
    };
    const rounds = ['failure', 'success'] as const;
    let round = -1;
    dependencies.githubChecks = {
      client: {
        async checkStates(sha) {
          calls.push(`checks:${sha}`);
          round += 1;
          return [{ name: 'check', state: rounds[round]! }];
        },
        async pullRequestHeadSha() {
          return COMMIT;
        },
      },
      sleep: async () => {},
    };

    const result = await runFactoryPipeline(task, dependencies);

    assert.equal(result.state, 'completed');
    assert.equal(result.implementation?.githubChecks?.outcome, 'pass');
    assert.deepEqual(repairs[1], {
      round: 1,
      reason: 'verification',
      findings: [`GitHub checks failed on ${COMMIT.slice(0, 12)} of draft PR #110: check.`],
      failedChecks: [{ command: 'GitHub check: check', exitCode: 1, output: 'check: failure' }],
    });
    assert.equal(result.previousAttempts?.[0]?.implementation?.githubChecks?.outcome, 'fail');
    assert.deepEqual(result.previousAttempts?.[0]?.autonomyEvents, ['verification-failure']);
  });

  test('stops at the round limit and publishes nothing, also through a parsing store', async (t) => {
    const directory = await mkdtemp(path.join(tmpdir(), 'flowly-repair-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const calls: string[] = [];
    const comments: string[] = [];
    const dependencies = pipelineDependencies(calls);
    // The file store parses each run on load, so a dropped round counter would loop forever.
    dependencies.orchestrator = new FactoryOrchestrator(new FileFactoryRunStore(directory));
    dependencies.autonomyPolicy = repairPolicy({ maxRounds: 1 });
    dependencies.progress = {
      async publish(_task, body) {
        comments.push(body);
      },
    };
    let reviews = 0;
    dependencies.reviewer = {
      async review() {
        reviews += 1;
        if (reviews > 3) throw new Error('The repair loop did not stop.');
        return changesRequested;
      },
    };

    const stopped = await runFactoryPipeline(task, dependencies);
    const redelivered = await runFactoryPipeline(task, dependencies);

    assert.equal(stopped.state, 'failed');
    assert.equal(
      stopped.failure,
      'Repair round limit reached: 1 of 1 rounds used, and the review still fails.',
    );
    assert.equal(redelivered.state, 'failed');
    assert.equal(calls.filter((call) => call.startsWith('implement:')).length, 2);
    assert.equal(
      calls.some((call) => call.startsWith('create:')),
      false,
    );
    assert.equal(stopped.prNumber, undefined);
    assert.match(comments.at(-1)!, /^Factory run stopped without a draft PR\. Repair round limit/);
    assert.ok(
      stopped.events?.some(
        (event) => event.type === 'stage.failed' && event.summary === stopped.failure,
      ),
    );
  });

  test('stops at the spend limit, and an unknown cost stops a limited loop', async () => {
    const calls: string[] = [];
    const dependencies = pipelineDependencies(calls);
    dependencies.autonomyPolicy = repairPolicy({ maxRounds: 3, maxSpendUsd: 1 });
    dependencies.implementer = {
      async implement(input) {
        calls.push('implement:');
        input.reportUsage?.({ costUsd: 0.6 });
      },
    };
    dependencies.reviewer = {
      async review() {
        return changesRequested;
      },
    };

    const spent = await runFactoryPipeline(task, dependencies);
    assert.equal(spent.failure, 'Repair spend limit reached: 1.2 of 1 USD used.');
    assert.equal(calls.filter((call) => call === 'implement:').length, 2);

    const unknownCalls: string[] = [];
    const unknown = pipelineDependencies(unknownCalls);
    unknown.autonomyPolicy = repairPolicy({ maxRounds: 3, maxSpendUsd: 1 });
    unknown.reviewer = dependencies.reviewer;
    const stopped = await runFactoryPipeline(task, unknown);
    assert.match(stopped.failure!, /^Repair spend limit cannot be checked/);
    assert.equal(unknownCalls.filter((call) => call.startsWith('implement:')).length, 1);

    // A negative cost would lower the spend; it makes the round's cost unknown instead.
    const invalid = pipelineDependencies([]);
    invalid.autonomyPolicy = repairPolicy({ maxRounds: 3, maxSpendUsd: 1 });
    invalid.reviewer = dependencies.reviewer;
    invalid.implementer = {
      async implement(input) {
        input.reportUsage?.({ costUsd: 0.6 });
        input.reportUsage?.({ costUsd: -5 });
      },
    };
    const invalidStopped = await runFactoryPipeline(task, invalid);
    assert.match(invalidStopped.failure!, /^Repair spend limit cannot be checked/);
    assert.equal(
      [...calls, ...unknownCalls].some((call) => call.startsWith('create:')),
      false,
    );
  });

  describe('the Flue implementer reports its cost (ADR 0037)', () => {
    // A stand-in for `flue run`: each call writes what the agent's response-finish
    // hook writes, one line per Flue response with that response's total cost.
    const flueReporting =
      (...responseCosts: number[]) =>
      (calls: string[]): FactoryImplementer => ({
        implement: runFlueImplementer('openrouter/test', async (_args, env) => {
          calls.push('implement:');
          for (const total of responseCosts) {
            const usage = {
              input: 1000,
              output: 200,
              cacheRead: 0,
              cacheWrite: 0,
              totalTokens: 1200,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total },
            };
            await appendFile(
              env.FACTORY_USAGE_PATH!,
              `${JSON.stringify(implementerUsageReport(usage))}\n`,
            );
          }
        }),
      });

    test('a repair round continues under maxSpendUsd while the reported spend is below it', async () => {
      const calls: string[] = [];
      const dependencies = pipelineDependencies(calls);
      dependencies.autonomyPolicy = repairPolicy({ maxRounds: 2, maxSpendUsd: 1 });
      dependencies.implementer = flueReporting(0.3)(calls);
      const reviews = [changesRequested, approved];
      dependencies.reviewer = {
        async review() {
          return reviews.shift()!;
        },
      };

      const result = await runFactoryPipeline(task, dependencies);

      assert.equal(result.state, 'completed');
      assert.equal(calls.filter((call) => call === 'implement:').length, 2);
      assert.equal(result.previousAttempts?.[0]?.implementation?.costUsd, 0.3);
      assert.equal(result.repair?.spentUsd, 0.3);
      assert.deepEqual(
        calls.filter((call) => call.startsWith('create:')),
        ['create:factory/94-add-factory-pipeline-attempt-2'],
      );
    });

    test('the run stops once the reported spend reaches maxSpendUsd', async () => {
      const calls: string[] = [];
      const dependencies = pipelineDependencies(calls);
      dependencies.autonomyPolicy = repairPolicy({ maxRounds: 3, maxSpendUsd: 1 });
      // Two Flue responses per round: 0.5 + 0.25 USD.
      dependencies.implementer = flueReporting(0.5, 0.25)(calls);
      dependencies.reviewer = {
        async review() {
          return changesRequested;
        },
      };

      const stopped = await runFactoryPipeline(task, dependencies);

      assert.equal(stopped.state, 'failed');
      assert.equal(stopped.failure, 'Repair spend limit reached: 1.5 of 1 USD used.');
      assert.equal(calls.filter((call) => call === 'implement:').length, 2);
      assert.equal(
        calls.some((call) => call.startsWith('create:')),
        false,
      );
    });

    test('a zero cost with tokens, or no usage, is unknown and stops a limited loop', async () => {
      for (const implementer of [
        // Flue reads $0 for a model outside its catalog; that is not a known free cost.
        flueReporting(0),
        flueReporting(),
      ]) {
        const calls: string[] = [];
        const dependencies = pipelineDependencies(calls);
        dependencies.autonomyPolicy = repairPolicy({ maxRounds: 3, maxSpendUsd: 1 });
        dependencies.implementer = implementer(calls);
        dependencies.reviewer = {
          async review() {
            return changesRequested;
          },
        };

        const stopped = await runFactoryPipeline(task, dependencies);

        assert.match(stopped.failure!, /^Repair spend limit cannot be checked/);
        assert.equal(calls.filter((call) => call === 'implement:').length, 1);
        assert.equal(stopped.implementation?.costUsd, undefined);
      }
    });
  });

  describe('earlier branches after publication (ADR 0037)', () => {
    /** One remote: the fake git pushes into it, and the cleaner deletes like a lease push. */
    function remoteBranches(calls: string[]) {
      const heads = new Map<string, string>();
      const cleaner: FactoryBranchCleaner = {
        async branchHead(branch) {
          return heads.get(branch) ?? null;
        },
        async deleteBranch(branch, expectedSha) {
          calls.push(`delete:${branch}`);
          if (heads.get(branch) !== expectedSha) throw new Error(`stale info for ${branch}`);
          heads.delete(branch);
        },
      };
      return { heads, cleaner };
    }

    /** Round 1 fails its check (no push), round 2 is pushed and rejected, round 3 publishes. */
    function threeRounds(calls: string[]) {
      const dependencies = pipelineDependencies(calls);
      dependencies.autonomyPolicy = repairPolicy({ maxRounds: 2 });
      const remote = remoteBranches(calls);
      let round = 0;
      const git = dependencies.git;
      dependencies.git = {
        ...git,
        async commit(workspace, message) {
          round += 1;
          await git.commit(workspace, message);
          return { commitSha: String(round).repeat(40), changedFiles: ['factory/run.ts'] };
        },
        async push(workspace, commitSha) {
          await git.push(workspace, commitSha);
          remote.heads.set(workspace.branch, commitSha);
        },
      };
      let verifications = 0;
      dependencies.verifier = {
        async run(commands) {
          verifications += 1;
          return commands.map((command) => ({
            command,
            exitCode: verifications === 1 ? 1 : 0,
            stdout: '',
            stderr: '',
            durationMs: 1,
            timedOut: false,
          }));
        },
      };
      const reviews = [changesRequested, approved];
      dependencies.reviewer = {
        async review() {
          return reviews.shift()!;
        },
      };
      dependencies.branches = remote.cleaner;
      return { dependencies, remote };
    }

    test('deletes the pushed branch of an earlier round, once, also on replay', async () => {
      const calls: string[] = [];
      const { dependencies, remote } = threeRounds(calls);
      const store = new MemoryFactoryRunStore();
      let failConfirm = true;
      const save = store.save.bind(store);
      // The delete reaches the remote, then the journal write of its result is lost.
      store.save = async (run, expectedVersion) => {
        const confirmed = run.effects?.some(
          (effect) => effect.kind === 'delete-branch' && effect.status === 'confirmed',
        );
        if (confirmed && failConfirm) {
          failConfirm = false;
          throw new Error('Run store unavailable.');
        }
        return save(run, expectedVersion);
      };
      dependencies.orchestrator = new FactoryOrchestrator(store);

      await assert.rejects(() => runFactoryPipeline(task, dependencies), /Run store unavailable/);
      const replayed = await runFactoryPipeline(task, dependencies);
      const duplicate = await runFactoryPipeline(task, dependencies);

      assert.equal(replayed.state, 'completed');
      assert.equal(duplicate.state, 'completed');
      assert.deepEqual(
        calls.filter((call) => call.startsWith('delete:')),
        ['delete:factory/94-add-factory-pipeline-attempt-2'],
      );
      // Round 1 was never pushed; the published round keeps its branch.
      assert.deepEqual(
        [...remote.heads],
        [['factory/94-add-factory-pipeline-attempt-3', '3'.repeat(40)]],
      );
      assert.deepEqual(
        replayed.effects
          ?.filter((effect) => effect.kind === 'delete-branch')
          .map((effect) => [effect.branch, effect.runAttempt, effect.status]),
        [['factory/94-add-factory-pipeline-attempt-2', 2, 'confirmed']],
      );
      // The delete targets an earlier branch; the event still names the run's own branch.
      const deleteEvent = replayed.events!.find(
        (event) => event.type === 'effect.confirmed' && event.metadata.kind === 'delete-branch',
      );
      assert.equal(deleteEvent?.metadata.branch, 'factory/94-add-factory-pipeline-attempt-3');
      assert.equal(deleteEvent?.metadata.effectBranch, 'factory/94-add-factory-pipeline-attempt-2');
      assert.deepEqual(
        projectFactoryRun(replayed.events!)
          .effects.filter((effect) => effect.kind === 'delete-branch')
          .map((effect) => [effect.runAttempt, effect.status]),
        [[2, 'confirmed']],
      );
    });

    test('a refused delete posts one redacted notice, and a failed notice does not stop the run', async () => {
      const calls: string[] = [];
      const { dependencies, remote } = threeRounds(calls);
      remote.cleaner.deleteBranch = async (branch) => {
        calls.push(`delete:${branch}`);
        throw new Error('fatal: unable to access https://bot:s3cret@github.com/jellydn/flowly/');
      };
      const notices: string[] = [];
      dependencies.progress = {
        async publish(_task, body) {
          if (!body.startsWith('Factory kept')) return;
          notices.push(body);
          throw new Error('GitHub comment API unavailable.');
        },
      };

      // The first delivery dies after cleanup, so the next one replays it at pr-created.
      const orchestrator = dependencies.orchestrator;
      const complete = orchestrator.complete.bind(orchestrator);
      let failComplete = true;
      orchestrator.complete = async (id) => {
        if (failComplete) {
          failComplete = false;
          throw new Error('Worker lost.');
        }
        return complete(id);
      };

      await assert.rejects(() => runFactoryPipeline(task, dependencies), /Worker lost/);
      // The replay finds the journaled intent, tries the delete again, and does not post again.
      const result = await runFactoryPipeline(task, dependencies);

      assert.equal(result.state, 'completed');
      assert.equal(calls.filter((call) => call.startsWith('delete:')).length, 2);
      assert.deepEqual(notices, [
        'Factory kept the earlier branch `factory/94-add-factory-pipeline-attempt-2`: ' +
          'fatal: unable to access https://***@github.com/jellydn/flowly/',
      ]);
      assert.equal(
        result.effects?.find((effect) => effect.kind === 'delete-branch')?.status,
        'uncertain',
      );
    });

    test('keeps a branch that moved, and never deletes a branch the run does not own', async () => {
      const calls: string[] = [];
      const { dependencies, remote } = threeRounds(calls);
      const publisher = dependencies.publisher;
      dependencies.publisher = Object.assign(Object.create(publisher), {
        async publish(run: FactoryRun) {
          // Someone pushes to the round 2 branch before the run publishes round 3.
          remote.heads.set('factory/94-add-factory-pipeline-attempt-2', 'f'.repeat(40));
          return publisher.publish(run);
        },
      });

      const result = await runFactoryPipeline(task, dependencies);

      assert.equal(result.state, 'completed');
      assert.equal(remote.heads.get('factory/94-add-factory-pipeline-attempt-2'), 'f'.repeat(40));
      assert.ok(
        calls.includes(
          'progress:Factory kept the earlier branch `factory/94-add-factory-pipeline-attempt-2`: ' +
            `Factory run ${result.id} pushed ${'2'.repeat(40)} to factory/94-add-factory-pipeline-attempt-2, but the remote has ${'f'.repeat(40)}.`,
        ),
      );

      // A forged journal entry for a branch outside `factory/*`, and an earlier
      // round's branch that has its own draft PR: the run owns neither.
      const forged: FactoryRun = {
        ...result,
        previousAttempts: [
          { attempt: 1, retriedAt: 0, branch: 'main' },
          { attempt: 2, retriedAt: 0, branch: 'factory/94-published-earlier' },
        ],
        effects: [
          {
            kind: 'push',
            branch: 'main',
            commitSha: '1'.repeat(40),
            attempt: 1,
            runAttempt: 1,
            status: 'confirmed',
          },
          {
            kind: 'push',
            branch: 'factory/94-published-earlier',
            commitSha: '2'.repeat(40),
            attempt: 1,
            runAttempt: 2,
            status: 'confirmed',
          },
          {
            kind: 'draft-pr',
            branch: 'factory/94-published-earlier',
            prNumber: 7,
            attempt: 1,
            runAttempt: 2,
            status: 'confirmed',
          },
        ],
      };
      assert.deepEqual(
        earlierBranchesToDelete(forged).map((target) => target.branch),
        ['main'],
      );
      remote.heads.set('main', '1'.repeat(40));
      const before = calls.length;
      await deleteEarlierBranches(forged, {
        orchestrator: dependencies.orchestrator,
        branches: remote.cleaner,
      });
      // The implementer capability allows only `factory/*`, so the call never reaches the remote.
      assert.deepEqual(calls.slice(before), []);
      assert.equal(remote.heads.get('main'), '1'.repeat(40));
    });
  });

  test('a delivery after a lost publish result reuses the repaired round draft PR', async () => {
    const calls: string[] = [];
    const store = new MemoryFactoryRunStore();
    let failConfirm = true;
    const save = store.save.bind(store);
    store.save = async (run, expectedVersion) => {
      const confirmed = run.effects?.some(
        (effect) => effect.kind === 'draft-pr' && effect.status === 'confirmed',
      );
      if (confirmed && failConfirm) {
        failConfirm = false;
        throw new Error('Run store unavailable.');
      }
      return save(run, expectedVersion);
    };
    const dependencies = pipelineDependencies(calls);
    dependencies.orchestrator = new FactoryOrchestrator(store);
    dependencies.autonomyPolicy = repairPolicy({ maxRounds: 1 });
    const reviews = [changesRequested, approved];
    dependencies.reviewer = {
      async review() {
        return reviews.shift()!;
      },
    };

    await assert.rejects(() => runFactoryPipeline(task, dependencies), /Run store unavailable/);
    const replayed = await runFactoryPipeline(task, dependencies);
    const duplicate = await runFactoryPipeline(task, dependencies);

    assert.equal(replayed.state, 'completed');
    assert.equal(replayed.prNumber, 110);
    assert.equal(duplicate.prNumber, 110);
    assert.deepEqual(
      calls.filter((call) => call.startsWith('create:')),
      ['create:factory/94-add-factory-pipeline-attempt-2'],
    );
    assert.equal(calls.filter((call) => call.startsWith('implement:')).length, 2);
  });

  test('a needs-input run continues on the same run after a person edits the issue', async () => {
    const calls: string[] = [];
    const dependencies = pipelineDependencies(calls);
    dependencies.classifier = {
      async classify(current) {
        calls.push('classify:');
        const answered = current.body.includes('Expected:');
        return {
          ...classification,
          actionable: answered,
          missingInformation: answered ? [] : ['Describe the expected behavior.'],
        };
      },
    };

    const waiting = await runFactoryPipeline(task, dependencies);
    const relabeled = await runFactoryPipeline(task, dependencies);
    const answeredTask = { ...task, body: `${task.body}\n\nExpected: a draft PR.` };
    const resumed = await runFactoryPipeline(answeredTask, dependencies);
    const duplicate = await runFactoryPipeline(answeredTask, dependencies);

    assert.equal(waiting.state, 'needs-input');
    assert.equal(relabeled.state, 'needs-input');
    assert.equal(resumed.id, waiting.id);
    assert.equal(resumed.state, 'completed');
    assert.equal(resumed.task.body, answeredTask.body);
    assert.equal(duplicate.prNumber, resumed.prNumber);
    assert.equal(calls.filter((call) => call === 'classify:').length, 2);
    assert.equal(calls.filter((call) => call.startsWith('create:')).length, 1);
    const interventions = resumed.events!.filter((event) => event.type === 'operator.intervened');
    assert.deepEqual(
      interventions.map((event) => event.metadata.kind),
      ['clarification'],
    );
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
    body: string;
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
        body: input.body,
      };
      existing.push(record);
      return record;
    },
  };
}
