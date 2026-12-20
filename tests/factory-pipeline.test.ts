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
import { GitHubApiError } from '../github/client.ts';
import {
  githubCheckStates,
  observeGitHubChecks,
  type FactoryGitHubChecksClient,
  type GitHubCheckState,
} from '../factory/github-checks.ts';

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

describe('GitHub checks on the draft PR head (ADR 0029)', () => {
  const MOVED = 'c'.repeat(40);
  const github = { checks: ['check', 'lint'], timeoutMinutes: 1 };

  async function publishWithChecks(polls: Poll[]) {
    const { orchestrator, run } = await verifyingRun(undefined, { github });
    const checks = fakeChecks(polls);
    const progress: string[] = [];
    const result = await runIndependentReviewAndPublish(run, {
      orchestrator,
      publisher: new FactoryDraftPrPublisher(fakeClient([])),
      readDiff: async () => DIFF,
      reviewer: {
        async review() {
          return { summary: 'Ready.', verdict: 'COMMENT', findings: [] };
        },
      },
      judgmentsFrom: (evidence) =>
        evidence.acceptanceCriteria.map(({ description }) => ({
          description,
          satisfied: true,
          evidence: 'Present in the diff.',
        })),
      progress: {
        async publish(_task, body) {
          progress.push(body);
        },
      },
      githubChecks: checks.options,
    });
    return { result, checks, progress };
  }

  test('pass: completes only after every configured check passed on the candidate', async () => {
    const { result, checks } = await publishWithChecks([
      { states: [{ name: 'check', state: 'pending' }] },
      {
        states: [
          { name: 'check', state: 'success' },
          { name: 'lint', state: 'success' },
          { name: 'optional', state: 'failure' },
        ],
      },
    ]);

    assert.equal(result.state, 'completed');
    assert.equal(result.implementation?.githubChecks?.outcome, 'pass');
    assert.equal(result.implementation?.githubChecks?.headSha, CANDIDATE);
    assert.deepEqual(checks.reads, [
      `checks:${CANDIDATE}`,
      'head:110',
      `checks:${CANDIDATE}`,
      'head:110',
    ]);
    assert.match(result.events!.at(-1)!.summary, /GitHub checks passed on aaaaaaaaaaaa/);
    // Metrics end time to PR at this event (ADR 0040).
    assert.equal(result.events!.at(-1)!.metadata.githubChecks, 'pass');
  });

  test('fail: a failed check stops the run with repair evidence, before the deadline', async () => {
    const { result, checks, progress } = await publishWithChecks([
      {
        states: [
          { name: 'check', state: 'failure' },
          { name: 'lint', state: 'pending' },
        ],
      },
    ]);

    assert.equal(result.state, 'failed');
    assert.equal(result.prNumber, 110);
    assert.equal(result.failure, 'GitHub checks failed on aaaaaaaaaaaa of draft PR #110: check.');
    assert.deepEqual(result.implementation?.failedCheck, {
      command: 'GitHub check: check',
      exitCode: 1,
      output: 'check: failure\nlint: pending',
    });
    assert.deepEqual(result.autonomyEvents, ['verification-failure']);
    assert.equal(checks.sleeps, 0);
    assert.match(progress.at(-1) ?? '', /#110 is not ready for human review/);
    const stopped = result.events!.find((event) => event.metadata.githubChecks !== undefined);
    assert.equal(stopped?.type, 'stage.failed');
    assert.equal(stopped?.metadata.githubChecks, 'fail');
  });

  test('missing: a check that never reports fails the run at the deadline', async () => {
    const { result, checks } = await publishWithChecks([
      { states: [{ name: 'check', state: 'success' }] },
    ]);

    assert.equal(result.state, 'failed');
    assert.equal(result.implementation?.githubChecks?.outcome, 'missing');
    assert.equal(
      result.failure,
      'GitHub checks never reported on aaaaaaaaaaaa of draft PR #110: lint.',
    );
    // The wait is bounded: one minute in 30-second polls.
    assert.deepEqual(checks.sleeps, 2);
  });

  test('timeout: a check that stays pending fails the run at the deadline', async () => {
    const { result } = await publishWithChecks([
      {
        states: [
          { name: 'check', state: 'success' },
          { name: 'lint', state: 'pending' },
        ],
      },
    ]);

    assert.equal(result.state, 'failed');
    assert.equal(result.implementation?.githubChecks?.outcome, 'timeout');
    assert.match(result.failure ?? '', /did not finish in time .*: lint\.$/);
  });

  test('moved head: a push to the PR head invalidates the observation without a repair', async () => {
    const { result } = await publishWithChecks([
      { states: [{ name: 'check', state: 'pending' }] },
      {
        head: MOVED,
        states: [
          { name: 'check', state: 'success' },
          { name: 'lint', state: 'success' },
        ],
      },
    ]);

    assert.equal(result.state, 'failed');
    assert.equal(result.implementation?.githubChecks?.outcome, 'moved');
    assert.equal(result.implementation?.githubChecks?.movedTo, MOVED);
    assert.equal(result.implementation?.failedCheck, undefined);
    assert.equal(result.autonomyEvents, undefined);
    assert.match(result.failure ?? '', /moved from aaaaaaaaaaaa to cccccccccccc/);
  });

  test('a published run without a checks reader is not completed', async () => {
    const { orchestrator, run } = await verifyingRun(undefined, { github });
    const dependencies = {
      orchestrator,
      publisher: new FactoryDraftPrPublisher(fakeClient([])),
      readDiff: async () => DIFF,
      reviewer: {
        async review() {
          return { summary: 'Ready.', verdict: 'COMMENT' as const, findings: [] };
        },
      },
      judgmentsFrom: () => [
        { description: 'A run is persisted.', satisfied: true, evidence: 'Yes.' },
      ],
    };
    await assert.rejects(
      () => runIndependentReviewAndPublish(run, dependencies),
      /no GitHub checks reader/,
    );
    await assert.rejects(
      () => orchestrator.complete(run.id),
      /cannot complete: GitHub checks were not observed/,
    );
    assert.equal((await orchestrator.get(run.id)).state, 'pr-created');
  });

  test('a transient GitHub error during the wait is retried; an auth error is not', async () => {
    const pass = { states: [{ name: 'check', state: 'success' as const }] };
    let time = 0;
    let calls = 0;
    const flaky: FactoryGitHubChecksClient = {
      async checkStates() {
        calls += 1;
        if (calls === 1)
          throw new GitHubApiError('GitHub API GET /check-runs failed with 503', 503, '');
        return pass.states;
      },
      async pullRequestHeadSha() {
        return CANDIDATE;
      },
    };
    const options = {
      prNumber: 110,
      headSha: CANDIDATE,
      required: ['check'],
      timeoutMs: 60_000,
      now: () => time,
      sleep: async (ms: number) => {
        time += ms;
      },
    };
    const observed = await observeGitHubChecks({ ...options, client: flaky });
    assert.equal(observed.outcome, 'pass');
    assert.equal(calls, 2);

    const unauthorized: FactoryGitHubChecksClient = {
      ...flaky,
      async checkStates() {
        throw new GitHubApiError('GitHub API GET /check-runs failed with 401', 401, '');
      },
    };
    await assert.rejects(() => observeGitHubChecks({ ...options, client: unauthorized }), /401/);
  });

  test('a GitHub rate-limit 403 waits for retry-after within the deadline', async () => {
    const observeRateLimitedOnce = async (timeoutMs: number) => {
      let time = 0;
      const polledAt: number[] = [];
      const observed = await observeGitHubChecks({
        client: {
          async checkStates() {
            polledAt.push(time);
            if (polledAt.length === 1) {
              throw new GitHubApiError(
                'GitHub API GET /check-runs failed with 403',
                403,
                '{"message":"API rate limit exceeded for installation ID 1."}',
                90_000,
              );
            }
            return [{ name: 'check', state: 'success' }];
          },
          async pullRequestHeadSha() {
            return CANDIDATE;
          },
        },
        prNumber: 110,
        headSha: CANDIDATE,
        required: ['check'],
        timeoutMs,
        now: () => time,
        sleep: async (ms) => {
          time += ms;
        },
      });
      return { outcome: observed.outcome, polledAt };
    };
    // 90 s from retry-after, not the 30 s default poll.
    assert.deepEqual(await observeRateLimitedOnce(600_000), {
      outcome: 'pass',
      polledAt: [0, 90_000],
    });
    // A delay that ends after the deadline stops the wait without another poll.
    await assert.rejects(() => observeRateLimitedOnce(60_000), /failed with 403/);
  });

  test('maps check runs and commit statuses the way required checks count them', () => {
    assert.deepEqual(
      githubCheckStates(
        [
          { name: 'a', status: 'completed', conclusion: 'skipped' },
          { name: 'b', status: 'completed', conclusion: 'timed_out' },
          { name: 'c', status: 'in_progress', conclusion: null },
        ],
        [
          { context: 'd', state: 'error' },
          { context: 'e', state: 'pending' },
          // A status with a check run's name merges into one entry with the worse state.
          { context: 'a', state: 'pending' },
          { context: 'b', state: 'success' },
        ],
      ),
      [
        { name: 'a', state: 'pending' },
        { name: 'b', state: 'failure' },
        { name: 'c', state: 'pending' },
        { name: 'd', state: 'failure' },
        { name: 'e', state: 'pending' },
      ],
    );
  });
});

type Poll = { head?: string; states: Array<{ name: string; state: GitHubCheckState }> };

/**
 * A read-only GitHub checks client on a fake clock. Each poll returns the next
 * scripted result; the last one repeats until the deadline.
 */
function fakeChecks(polls: Poll[]) {
  let time = 0;
  let index = -1;
  const reads: string[] = [];
  const state = { sleeps: 0 };
  const client: FactoryGitHubChecksClient = {
    async checkStates(sha) {
      reads.push(`checks:${sha}`);
      index = Math.min(index + 1, polls.length - 1);
      return polls[index]!.states;
    },
    async pullRequestHeadSha(prNumber) {
      reads.push(`head:${prNumber}`);
      return polls[index]!.head ?? CANDIDATE;
    },
  };
  return {
    reads,
    get sleeps() {
      return state.sleeps;
    },
    options: {
      client,
      now: () => time,
      sleep: async (ms: number) => {
        state.sleeps += 1;
        time += ms;
      },
    },
  };
}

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
