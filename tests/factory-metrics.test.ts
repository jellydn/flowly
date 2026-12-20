import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { FactoryRunEvent, FactoryRunEventType } from '../factory/events.ts';
import {
  computeFactoryMetrics,
  formatFactoryMetrics,
  type FactoryMetricsInput,
} from '../factory/metrics.ts';

const repository = 'jellydn/flowly';
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const T0 = Date.UTC(2026, 10, 1); // 2026-11-01T00:00Z
const NOW = Date.UTC(2026, 11, 19); // 2026-12-19T00:00Z
const iso = (time: number) => new Date(time).toISOString();

const sequences = new Map<string, number>();
function event(
  issue: number,
  type: FactoryRunEventType,
  at: number,
  metadata: Record<string, unknown> = {},
  attempt = 1,
): FactoryRunEvent {
  const runId = `run-${issue}`;
  const sequence = (sequences.get(runId) ?? 0) + 1;
  sequences.set(runId, sequence);
  return {
    runId,
    sequence,
    type,
    timestamp: at,
    attempt,
    summary: type,
    metadata: { repository, issueNumber: issue, ...metadata },
  };
}
const cost = (usd: number, costSource?: 'estimated') => ({
  usage: { cost: usd, costSource, unknown: [] },
});
const published = (prNumber: number) => ({ prNumber, draft: true });

// Start of each task (admission).
const A = T0;
const B = T0 + 60 * MINUTE;
const C = T0 + 120 * MINUTE;
const D = T0 + 180 * MINUTE;
const E = T0 + 240 * MINUTE;
const F = T0 + 300 * MINUTE;
const G = Date.UTC(2026, 11, 10);
const H = T0 + 360 * MINUTE;

const fixture: FactoryMetricsInput = {
  now: NOW,
  events: [
    // A #301: merged; a human repaired it by hand.
    event(301, 'run.started', A),
    event(301, 'stage.completed', A + 20 * MINUTE, cost(1.2)),
    event(301, 'review.completed', A + 25 * MINUTE, cost(0.3)),
    event(301, 'publication.completed', A + 30 * MINUTE, published(401)),
    event(301, 'operator.intervened', A + 60 * MINUTE, { kind: 'manual-repair' }),
    // B #302: verification failed, the operator retried (#229 form), failed again.
    event(302, 'run.started', B),
    event(302, 'verification.completed', B + 10 * MINUTE, { passed: false, ...cost(0.5) }),
    event(302, 'run.resumed', B + 30 * MINUTE, { runAttempt: 2 }, 2),
    event(302, 'verification.completed', B + 40 * MINUTE, { passed: false, ...cost(0.4) }, 2),
    // C #303: needed a clarification, then cancelled; cost only estimated.
    event(303, 'run.started', C),
    event(303, 'operator.intervened', C + 5 * MINUTE, { kind: 'clarification' }),
    event(303, 'workspace.cancelled', C + 15 * MINUTE, cost(0.25, 'estimated')),
    // D #304: repaired in a second round; approved for the exact head, not merged.
    event(304, 'run.started', D),
    event(304, 'verification.completed', D + 30 * MINUTE, { passed: false, ...cost(1) }),
    event(304, 'verification.completed', D + 100 * MINUTE, { passed: true, ...cost(1.5) }, 2),
    event(304, 'publication.completed', D + 120 * MINUTE, published(402), 2),
    // E #305: no usage recorded (unknown cost); a manual confirmation opened publication.
    event(305, 'run.started', E),
    event(305, 'gate.evaluated', E + 40 * MINUTE, { allowed: true, manualConfirmation: true }),
    event(305, 'effect.confirmed', E + 45 * MINUTE, { kind: 'draft-pr', prNumber: 403 }),
    // F #306: one stage reported cost, the reviewer's provider did not.
    event(306, 'run.started', F),
    event(306, 'stage.completed', F + 30 * MINUTE, cost(0.8)),
    event(306, 'review.completed', F + 45 * MINUTE, { usage: { unknown: ['cost'] } }),
    event(306, 'publication.completed', F + 50 * MINUTE, published(404)),
    // G #307: merged 9 days before NOW.
    event(307, 'run.started', G),
    event(307, 'stage.completed', G + 10 * MINUTE, cost(0.9)),
    event(307, 'publication.completed', G + 20 * MINUTE, published(405)),
    // H #308: a lease resume (no runAttempt) is not a retry; approval only on an old head.
    event(308, 'run.started', H),
    event(308, 'stage.completed', H + 60 * MINUTE, cost(0.4)),
    event(308, 'run.resumed', H + 120 * MINUTE, {}, 2),
    event(308, 'stage.completed', H + 190 * MINUTE, cost(0.6), 2),
    event(308, 'publication.completed', H + 200 * MINUTE, published(406), 2),
  ],
  pullRequests: [
    { number: 401, title: 'A', body: '', headSha: 'a1', mergedAt: iso(A + 120 * MINUTE) },
    {
      number: 402,
      title: 'D',
      body: '',
      headSha: 'd2',
      reviews: [
        { state: 'APPROVED', commitId: 'd1', submittedAt: iso(D + 150 * MINUTE), bot: false },
        { state: 'APPROVED', commitId: 'd2', submittedAt: iso(D + 200 * MINUTE), bot: true },
        { state: 'APPROVED', commitId: 'd2', submittedAt: iso(D + 240 * MINUTE), bot: false },
      ],
    },
    {
      number: 403,
      title: 'E',
      body: '',
      headSha: 'e1',
      mergedAt: iso(E + 105 * MINUTE),
      mergeCommitSha: 'eeee1234abcd',
    },
    { number: 404, title: 'F', body: '', headSha: 'f1', mergedAt: iso(F + 110 * MINUTE) },
    { number: 405, title: 'G', body: '', headSha: 'g1', mergedAt: iso(G + 50 * MINUTE) },
    {
      number: 406,
      title: 'H',
      body: '',
      headSha: 'h2',
      reviews: [
        { state: 'APPROVED', commitId: 'h1', submittedAt: iso(H + 300 * MINUTE), bot: false },
      ],
    },
    // E is reverted 3 days after its merge.
    {
      number: 410,
      title: 'Revert "E"',
      body: 'Reverts jellydn/flowly#403',
      mergedAt: iso(E + 105 * MINUTE + 3 * DAY),
    },
    // An unmerged revert of F does not count.
    { number: 411, title: 'Revert "F"', body: 'Reverts jellydn/flowly#404' },
  ],
  defectIssues: [
    // Day 29 after A's merge: inside the window.
    {
      number: 501,
      title: 'Crash',
      body: 'Regression from #401',
      createdAt: iso(A + 120 * MINUTE + 29 * DAY),
    },
    // Day 31 after F's merge: outside the window.
    {
      number: 502,
      title: 'Broke after #404',
      body: '',
      createdAt: iso(F + 110 * MINUTE + 31 * DAY),
    },
  ],
};

describe('computeFactoryMetrics', () => {
  test('computes the five measures from a mixed fixture', () => {
    const report = computeFactoryMetrics(fixture);

    // 8 tasks; attempts: 1 each, plus attempt 2 for B, D, and H = 11.
    assert.equal(report.admittedTasks, 8);
    assert.equal(report.attempts, 11);

    // Accepted: A, E, F, G merged; D approved for head d2. H's approval is for an old head.
    assert.deepEqual(
      { ...report.successRate },
      { accepted: 5, admitted: 8, value: 0.625, status: 'pass' },
    );

    // Reported: A 1.2+0.3, B 0.5+0.4, D 1+1.5, F 0.8, G 0.9, H 0.4+0.6 = 7.6. Estimated: C 0.25.
    // Unknown: E attempt 1 has no usage, F's review marks cost unknown = 2.
    // Lower bound (7.6 + 0.25) / 5 = 1.57, but unknown values leave the status unknown.
    assert.deepEqual(report.costPerAcceptedPr, {
      reportedUsd: 7.6,
      estimatedUsd: 0.25,
      unknownValues: 2,
      acceptedPrs: 5,
      valueUsd: 1.57,
      status: 'unknown',
    });

    // A manual-repair, B retry, C clarification, E policy exception = 4 / 8 tasks.
    assert.deepEqual(report.interventionsPerTask, {
      byKind: { clarification: 1, 'manual-repair': 1, retry: 1, 'policy-exception': 1 },
      total: 4,
      value: 0.5,
      finalApprovals: 5,
      status: 'pass',
    });

    // Minutes to PR: A 30, D 120, E 45, F 50, G 20, H 200 -> sorted 20 30 45 50 120 200.
    // Median (45+50)/2 = 47.5; p95 nearest rank ceil(0.95*6) = 6th = 200 > 180, so fail.
    // Approval wait: A 90, D 120, E 60, F 60, G 30 -> median 60, p95 rank 5 = 120.
    // No task observed GitHub checks, so every sample ends at draft publication.
    const draft = (issue: number, minutes: number) => ({
      task: `${repository}#${issue}`,
      minutes,
      end: 'draft-published',
    });
    assert.deepEqual(report.timeToPr, {
      samples: 6,
      sampleEnds: [
        draft(301, 30),
        draft(304, 120),
        draft(305, 45),
        draft(306, 50),
        draft(308, 200),
        draft(307, 20),
      ],
      unknownValues: 0,
      pending: [],
      notHumanReady: [],
      medianMinutes: 47.5,
      p95Minutes: 200,
      approvalWait: { samples: 5, medianMinutes: 60, p95Minutes: 120 },
      status: 'fail',
    });

    // Merged: 401, 403, 404, 405. 401 has a day-29 issue, 403 a revert; 404's issue is day 31.
    // 405 merged 9 days ago with no defect: pending. Rate 2 / 3.
    assert.deepEqual(report.defectRate, {
      mergedPrs: 4,
      defective: [401, 403],
      pending: [405],
      value: 2 / 3,
      status: 'fail',
    });
  });

  test('ends time to PR when the run is human-ready (ADR 0040)', () => {
    const checks = (outcome: string) => ({ githubChecks: outcome });
    const input: FactoryMetricsInput = {
      now: NOW,
      events: [
        // #340: checks fail on PR 440; a repair round publishes PR 441, whose checks pass after a wait.
        event(340, 'run.started', T0),
        event(340, 'publication.completed', T0 + 20 * MINUTE, published(440)),
        event(340, 'stage.failed', T0 + 32 * MINUTE, checks('fail')),
        event(340, 'repair.started', T0 + 33 * MINUTE, { round: 1 }, 2),
        event(340, 'publication.completed', T0 + 70 * MINUTE, published(441), 2),
        event(340, 'run.completed', T0 + 85 * MINUTE, checks('pass'), 2),
        // #341: checks fail on PR 442 and the run stops.
        event(341, 'run.started', T0),
        event(341, 'publication.completed', T0 + 15 * MINUTE, published(442)),
        event(341, 'stage.failed', T0 + 27 * MINUTE, checks('fail')),
        // #342: no `github` block, so the run completes at publication.
        event(342, 'run.started', T0),
        event(342, 'publication.completed', T0 + 40 * MINUTE, published(443)),
        event(342, 'run.completed', T0 + 40 * MINUTE),
        // #343: the default Actions token started no workflow, so the checks never reported.
        event(343, 'run.started', T0),
        event(343, 'publication.completed', T0 + 25 * MINUTE, published(444)),
        event(343, 'stage.failed', T0 + 35 * MINUTE, checks('missing')),
      ],
      pullRequests: [
        {
          number: 441,
          title: 'repaired',
          body: '',
          headSha: 'p2',
          reviews: [
            { state: 'APPROVED', commitId: 'p2', submittedAt: iso(T0 + 100 * MINUTE), bot: false },
          ],
        },
      ],
      defectIssues: [],
    };
    const report = computeFactoryMetrics(input);

    // #340 ends at run.completed (85), not its first draft (20); #342 at its draft (40).
    // Sorted 40 85: median 62.5, p95 rank ceil(0.95*2) = 2nd = 85. Approval wait 100 - 85 = 15.
    // #341 is not a 15-minute PR, and #343 stays open, so the status is unknown.
    assert.deepEqual(report.timeToPr, {
      samples: 2,
      sampleEnds: [
        { task: `${repository}#340`, minutes: 85, end: 'checks-passed' },
        { task: `${repository}#342`, minutes: 40, end: 'draft-published' },
      ],
      unknownValues: 0,
      pending: [`${repository}#343`],
      notHumanReady: [`${repository}#341`],
      medianMinutes: 62.5,
      p95Minutes: 85,
      approvalWait: { samples: 1, medianMinutes: 15, p95Minutes: 15 },
      status: 'unknown',
    });
    const text = formatFactoryMetrics(report);
    assert.match(
      text,
      /2 PRs \(1 at run\.completed after GitHub checks passed, 1 at draft publication\)/,
    );
    assert.match(text, /Pending \(GitHub checks never reported\) jellydn\/flowly#343;/);
    assert.match(
      text,
      /jellydn\/flowly#340: 85 min to run\.completed after GitHub checks passed\./,
    );

    // Once #343 is gone, the median 62.5 fails the 60-minute target. Ending at the
    // first draft would give 15 20 40, median 20, a pass.
    const settled = computeFactoryMetrics({
      ...input,
      events: input.events.filter((item) => item.metadata.issueNumber !== 343),
    });
    assert.deepEqual(settled.timeToPr.pending, []);
    assert.equal(settled.timeToPr.status, 'fail');
  });

  test('leaves cost undefined with zero accepted PRs and time unknown without admission', () => {
    const report = computeFactoryMetrics({
      now: NOW,
      events: [
        event(320, 'run.started', T0),
        event(320, 'stage.failed', T0 + 10 * MINUTE, cost(0.7)),
        // A legacy run with a draft PR but no run.started event and no usage.
        event(321, 'publication.completed', T0 + 30 * MINUTE, published(420)),
      ],
      pullRequests: [{ number: 420, title: 'open', body: '', headSha: 'x1', reviews: [] }],
      defectIssues: [],
    });

    assert.equal(report.successRate.value, 0);
    assert.equal(report.successRate.status, 'fail');
    assert.deepEqual(report.costPerAcceptedPr, {
      reportedUsd: 0.7,
      estimatedUsd: 0,
      unknownValues: 1,
      acceptedPrs: 0,
      valueUsd: undefined,
      status: 'unknown',
    });
    assert.equal(report.timeToPr.samples, 0);
    assert.equal(report.timeToPr.unknownValues, 1);
    assert.equal(report.timeToPr.status, 'unknown');
    assert.equal(report.defectRate.value, undefined);
    assert.equal(report.defectRate.status, 'unknown');
    assert.match(
      formatFactoryMetrics(report),
      /Cost per accepted PR +\| undefined \(0 accepted PRs\)/,
    );
  });

  test('a cost lower bound above the target fails even with unknown values', () => {
    const report = computeFactoryMetrics({
      now: NOW,
      events: [
        event(330, 'run.started', T0),
        event(330, 'stage.completed', T0 + 10 * MINUTE, cost(6)),
        event(330, 'review.completed', T0 + 20 * MINUTE, { usage: { unknown: ['cost'] } }),
        event(330, 'publication.completed', T0 + 30 * MINUTE, published(430)),
      ],
      pullRequests: [{ number: 430, title: 'x', body: '', headSha: 'z', mergedAt: iso(T0 + DAY) }],
      defectIssues: [],
    });
    assert.equal(report.costPerAcceptedPr.valueUsd, 6);
    assert.equal(report.costPerAcceptedPr.status, 'fail');
    assert.match(formatFactoryMetrics(report), /≥ 6 USD/);
  });
});
