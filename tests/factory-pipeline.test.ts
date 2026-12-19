import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { FactoryOrchestrator } from '../factory/orchestrator.ts';
import { runIndependentReviewAndPublish } from '../factory/pipeline.ts';
import {
  FactoryDraftPrPublisher,
  type FactoryPullRequestClient,
  type FactoryPullRequestRecord,
} from '../factory/publisher.ts';
import { explainFactoryRun } from '../factory/events.ts';
import { MemoryFactoryRunStore, type FactoryRunStore } from '../factory/store.ts';
import type { CheckEvidence } from '../factory/trusted-checks.ts';
import type { FactoryRun } from '../factory/types.ts';

const DIFF = [
  'diff --git a/factory/orchestrator.ts b/factory/orchestrator.ts',
  '--- a/factory/orchestrator.ts',
  '+++ b/factory/orchestrator.ts',
  '@@ -1,0 +1,1 @@',
  '+export class FactoryOrchestrator {}',
].join('\n');

describe('runIndependentReviewAndPublish', () => {
  test('reviews isolated evidence, opens a draft PR, and completes the run', async () => {
    const { orchestrator, run } = await verifyingRun();
    const calls: string[] = [];
    const client = fakeClient(calls);

    const result = await runIndependentReviewAndPublish(run, {
      orchestrator,
      publisher: new FactoryDraftPrPublisher(client),
      readDiff: async (current) => {
        calls.push(`diff:${current.branch}`);
        return DIFF;
      },
      reviewer: {
        async review(evidence) {
          calls.push(`review:${JSON.stringify(evidence)}`);
          return {
            summary: 'Acceptance criteria hold against the diff.',
            verdict: 'COMMENT',
            findings: [],
          };
        },
      },
      judgmentsFrom: (evidence) =>
        evidence.acceptanceCriteria.map((criterion) => ({
          description: criterion.description,
          satisfied: true,
          evidence: `${criterion.description} is present in the diff.`,
        })),
      progress: {
        async publish(_task, body) {
          calls.push(`progress:${body}`);
        },
      },
    });

    assert.equal(result.state, 'completed');
    assert.equal(result.prNumber, 110);
    assert.equal(result.review?.readyForHumanReview, true);
    assert.equal(result.review?.acceptanceCriteria[0]?.satisfied, true);
    assert.equal(
      calls.some((call) => call.includes('IMPLEMENTER_SCRATCH_TOKEN')),
      false,
    );
    assert.match(calls.find((call) => call.startsWith('progress:Factory draft PR')) ?? '', /#110/);
    assert.equal(client.created.length, 1);
    assert.equal(client.created[0]?.head.startsWith('factory/'), true);
  });

  test('does not publish a PR when independent review fails', async () => {
    const { orchestrator, run } = await verifyingRun();
    const client = fakeClient([]);
    await assert.rejects(
      () =>
        runIndependentReviewAndPublish(run, {
          orchestrator,
          publisher: new FactoryDraftPrPublisher(client),
          readDiff: async () => DIFF,
          reviewer: {
            async review() {
              throw new Error('Reviewer unavailable.');
            },
          },
          judgmentsFrom: () => [],
        }),
      /Reviewer unavailable/,
    );
    assert.equal(client.created.length, 0);
  });

  test('completes an already published run without opening another PR', async () => {
    const { orchestrator, run } = await verifyingRun();
    const client = fakeClient([]);
    const dependencies = {
      orchestrator,
      publisher: new FactoryDraftPrPublisher(client),
      readDiff: async () => DIFF,
      reviewer: {
        async review() {
          return {
            summary: 'Ready for human review.',
            verdict: 'COMMENT' as const,
            findings: [],
          };
        },
      },
      judgmentsFrom: () => [
        {
          description: 'A run is persisted.',
          satisfied: true,
          evidence: 'FactoryRun exists.',
        },
      ],
    };

    const first = await runIndependentReviewAndPublish(run, dependencies);
    const second = await runIndependentReviewAndPublish(run, dependencies);
    assert.equal(first.state, 'completed');
    assert.equal(second.state, 'completed');
    assert.equal(second.prNumber, first.prNumber);
    assert.equal(client.created.length, 1);
  });

  test('publishes a draft even when independent review requests changes', async () => {
    const { orchestrator, run } = await verifyingRun();
    const client = fakeClient([]);
    const result = await runIndependentReviewAndPublish(run, {
      orchestrator,
      publisher: new FactoryDraftPrPublisher(client),
      readDiff: async () => DIFF,
      reviewer: {
        async review() {
          return {
            summary: 'The diff does not meet the plan.',
            verdict: 'REQUEST_CHANGES',
            findings: [{ title: 'Missing persistence', explanation: 'No store write.' }],
          };
        },
      },
      judgmentsFrom: () => [],
    });

    assert.equal(result.state, 'completed');
    assert.equal(result.review?.readyForHumanReview, false);
    assert.equal(client.created.length, 1);
    assert.match(client.created[0]?.body ?? '', /Ready for human review: no/);
  });

  test('retries publish after a failure without re-running review', async () => {
    const { orchestrator, run } = await verifyingRun();
    const calls: string[] = [];
    const client = fakeClient(calls);
    let publishAttempts = 0;
    const publisher = new FactoryDraftPrPublisher(client);
    const originalPublish = publisher.publish.bind(publisher);
    publisher.publish = async (current) => {
      publishAttempts += 1;
      if (publishAttempts === 1) throw new Error('GitHub unavailable.');
      return originalPublish(current);
    };

    const dependencies = {
      orchestrator,
      publisher,
      readDiff: async () => {
        calls.push('diff');
        return DIFF;
      },
      reviewer: {
        async review() {
          calls.push('review');
          return {
            summary: `Attempt ${publishAttempts}`,
            verdict: 'COMMENT' as const,
            findings: [],
          };
        },
      },
      judgmentsFrom: () => [
        {
          description: 'A run is persisted.',
          satisfied: true,
          evidence: 'FactoryRun exists.',
        },
      ],
    };

    await assert.rejects(
      () => runIndependentReviewAndPublish(run, dependencies),
      /GitHub unavailable/,
    );
    const result = await runIndependentReviewAndPublish(run, dependencies);

    assert.equal(result.state, 'completed');
    assert.equal(result.prNumber, 110);
    assert.equal(calls.filter((call) => call === 'review').length, 1);
    assert.equal(client.created.length, 1);
  });
  test('a crash after the remote created the draft PR replays without a second PR', async () => {
    const store = new CrashingStore();
    const { run } = await verifyingRun(store);
    const client = fakeClient([]);
    const createDraftPullRequest = client.createDraftPullRequest.bind(client);
    client.createDraftPullRequest = async (input) => {
      const created = await createDraftPullRequest(input);
      store.crashed = true; // GitHub has the PR; no local save after this succeeds.
      return created;
    };
    const dependencies = (orchestrator: FactoryOrchestrator) => ({
      orchestrator,
      publisher: new FactoryDraftPrPublisher(client),
      readDiff: async () => DIFF,
      reviewer: {
        async review() {
          return { summary: 'Ready for human review.', verdict: 'COMMENT' as const, findings: [] };
        },
      },
      judgmentsFrom: () => [
        { description: 'A run is persisted.', satisfied: true, evidence: 'FactoryRun exists.' },
      ],
    });

    await assert.rejects(
      runIndependentReviewAndPublish(run, dependencies(new FactoryOrchestrator(store))),
      /process died/,
    );
    store.crashed = false;
    const crashed = (await store.load(run.id))!;
    assert.equal(crashed.state, 'reviewing');
    assert.match(explainFactoryRun(crashed.events!), /Effect draft-pr: uncertain\./);
    assert.doesNotMatch(explainFactoryRun(crashed.events!), /Publication:/);

    const replayed = await runIndependentReviewAndPublish(
      crashed,
      dependencies(new FactoryOrchestrator(store)),
    );
    assert.equal(replayed.state, 'completed');
    assert.equal(replayed.prNumber, 110);
    assert.equal(client.created.length, 1);
    const types = replayed.events!.map((event) => event.type);
    assert.equal(types.filter((type) => type === 'publication.completed').length, 1);
    assert.equal(types.filter((type) => type === 'effect.confirmed').length, 1);
    assert.match(explainFactoryRun(replayed.events!), /Effect draft-pr: confirmed\./);
  });

  test('evidence for another candidate, a timeout, or a skipped mandatory check blocks publication', async () => {
    const cases: Array<[Partial<CheckEvidence>, RegExp]> = [
      [{ candidateSha: 'c'.repeat(40) }, /evidence is for c{40}, not candidate a{40}/],
      [
        { checks: [{ command: 'npm test', exitCode: 0, timedOut: true, durationMs: 600_000 }] },
        /timed out: npm test/,
      ],
      [{ mandatory: ['npm test', 'npm run check'] }, /did not run: npm run check/],
    ];
    for (const [evidence, reason] of cases) {
      const { orchestrator, run } = await verifyingRun(undefined, evidence);
      const calls: string[] = [];
      const client = fakeClient(calls);
      await assert.rejects(
        runIndependentReviewAndPublish(run, {
          orchestrator,
          publisher: new FactoryDraftPrPublisher(client),
          readDiff: async () => DIFF,
          reviewer: {
            async review() {
              calls.push('review');
              return { summary: 'Fine.', verdict: 'COMMENT', findings: [] };
            },
          },
          judgmentsFrom: () => [],
        }),
        reason,
      );
      assert.deepEqual(calls, []);
    }
  });

  test('a candidate that changes check definitions is not ready for human review', async () => {
    const { orchestrator, run } = await verifyingRun(undefined, {
      changedDefinitions: ['package.json'],
    });
    const result = await runIndependentReviewAndPublish(run, {
      orchestrator,
      publisher: new FactoryDraftPrPublisher(fakeClient([])),
      readDiff: async () => DIFF,
      reviewer: {
        async review() {
          return { summary: 'Checks pass.', verdict: 'COMMENT', findings: [] };
        },
      },
      judgmentsFrom: (evidence) =>
        evidence.acceptanceCriteria.map(({ description }) => ({
          description,
          satisfied: true,
          evidence: 'npm test passes.',
        })),
    });

    assert.equal(result.review?.readyForHumanReview, false);
    assert.match(result.review?.unresolvedFindings.join('\n') ?? '', /package\.json.*human/);
  });
});

/** A store whose process "dies" at a chosen moment: every later save throws. */
class CrashingStore extends MemoryFactoryRunStore {
  crashed = false;
  override async save(run: FactoryRun, expectedVersion: number): Promise<void> {
    if (this.crashed) throw new Error('process died');
    return super.save(run, expectedVersion);
  }
}

const CANDIDATE = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';

async function verifyingRun(
  store: FactoryRunStore = new MemoryFactoryRunStore(),
  evidence: Partial<CheckEvidence> = {},
): Promise<{
  orchestrator: FactoryOrchestrator;
  run: FactoryRun;
}> {
  const orchestrator = new FactoryOrchestrator(store);
  const { run } = await orchestrator.start({
    issueNumber: 94,
    title: 'Add factory pipeline',
    body: 'Implement it.',
    repository: 'jellydn/flowly',
  });
  await orchestrator.classify(run.id, {
    actionable: true,
    type: 'feature',
    priority: 'high',
    complexity: 'large',
    missingInformation: [],
  });
  await orchestrator.plan(run.id, {
    summary: 'Build foundation',
    steps: ['Add state'],
    acceptanceCriteria: [{ description: 'A run is persisted.' }],
    verificationCommands: ['npm test'],
  });
  await orchestrator.beginImplementation(run.id);
  await orchestrator.recordImplementation(run.id, {
    workspaceId: 'factory-run-94',
    commitSha: CANDIDATE,
    changedFiles: ['factory/orchestrator.ts'],
    commands: [{ command: 'npm test', exitCode: 0 }],
    evidence: {
      policyDigest: 'sha256:policy',
      imageDigest: 'sha256:image',
      baseSha: 'b'.repeat(40),
      candidateSha: CANDIDATE,
      mandatory: ['npm test'],
      changedDefinitions: [],
      checks: [{ command: 'npm test', exitCode: 0, timedOut: false, durationMs: 5 }],
      ...evidence,
    },
  });
  const reviewing = await orchestrator.recordVerification(run.id, true);
  await orchestrator.recordAutonomyAudit(run.id, {
    policyVersion: 'test-v1',
    evidence: {
      runsConsidered: 0,
      verificationSamples: 0,
      verificationSuccesses: 0,
      verificationSuccessRate: 0,
      reviewSamples: 0,
      reviewReady: 0,
      reviewReadyRate: 0,
      publicationSamples: 0,
      publicationSuccesses: 0,
      publicationSuccessRate: 0,
      events: [],
    },
    effectiveLevel: 'publish-draft-pr',
    explanation: ['Test policy.'],
    gateDecisions: [],
  });
  const gated = await orchestrator.recordAutonomyGate(run.id, 'publication', {
    allowed: true,
    manualConfirmation: false,
    reason: 'Test policy allows publication.',
  });
  return { orchestrator, run: gated.state === 'reviewing' ? gated : reviewing };
}

function fakeClient(calls: string[]): FactoryPullRequestClient & {
  created: Array<{ title: string; body: string; head: string; base: string }>;
} {
  const created: Array<{ title: string; body: string; head: string; base: string }> = [];
  const existing: FactoryPullRequestRecord[] = [];
  return {
    owner: 'jellydn',
    repo: 'flowly',
    created,
    async findPullRequestsByHead(head) {
      calls.push(`find:${head}`);
      return existing.filter((pullRequest) => pullRequest.head === head);
    },
    async createDraftPullRequest(input) {
      calls.push(`create:${input.head}`);
      created.push(input);
      const record: FactoryPullRequestRecord = {
        number: 110,
        htmlUrl: 'https://github.com/jellydn/flowly/pull/110',
        draft: true,
        state: 'open',
        head: input.head,
        base: input.base,
        body: input.body,
      };
      existing.push(record);
      return record;
    },
  };
}
