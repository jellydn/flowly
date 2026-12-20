/**
 * Outcome accounting for the "Flowly builds Flowly" measures (ADR 0014, ADR 0025).
 * Pure: the caller supplies run events, pull request state, and `factory-defect`
 * issues, and gets the same report for the same input.
 */
import type { FactoryRunEvent, FactoryUsage } from './events.ts';

export const FACTORY_INTERVENTION_KINDS = [
  'clarification',
  'manual-repair',
  'retry',
  'policy-exception',
] as const;
export type FactoryInterventionKind = (typeof FACTORY_INTERVENTION_KINDS)[number];

export type FactoryPullRequestReview = {
  state: string;
  commitId?: string;
  submittedAt?: string;
  bot: boolean;
};

export type FactoryPullRequestState = {
  number: number;
  title: string;
  body: string;
  headSha?: string;
  mergedAt?: string;
  mergeCommitSha?: string;
  /** Needed only for factory PRs. */
  reviews?: FactoryPullRequestReview[];
};

export type FactoryDefectIssue = { number: number; title: string; body: string; createdAt: string };

export type FactoryMetricsInput = {
  now: number;
  events: FactoryRunEvent[];
  /** Factory PRs and every merged PR that can revert one. */
  pullRequests: FactoryPullRequestState[];
  defectIssues: FactoryDefectIssue[];
};

export type MetricStatus = 'pass' | 'fail' | 'unknown';

/**
 * Where a time-to-PR sample ends (ADR 0040): `checks-passed` is the `run.completed`
 * event after the configured GitHub checks passed (ADR 0029); `draft-published` is
 * the first draft PR of a task that observed no GitHub checks.
 */
export type TimeToPrEnd = 'checks-passed' | 'draft-published';

export type FactoryMetricsReport = {
  asOf: string;
  admittedTasks: number;
  attempts: number;
  successRate: { accepted: number; admitted: number; value?: number; status: MetricStatus };
  costPerAcceptedPr: {
    reportedUsd: number;
    estimatedUsd: number;
    unknownValues: number;
    acceptedPrs: number;
    /** Undefined at 0 accepted PRs. A lower bound while unknownValues > 0. */
    valueUsd?: number;
    status: MetricStatus;
  };
  interventionsPerTask: {
    byKind: Record<FactoryInterventionKind, number>;
    total: number;
    value?: number;
    /** Routine final approvals: one per accepted PR, not counted as interventions. */
    finalApprovals: number;
    status: MetricStatus;
  };
  timeToPr: {
    samples: number;
    /** One entry per sample, with the end point it used. */
    sampleEnds: Array<{ task: string; minutes: number; end: TimeToPrEnd }>;
    unknownValues: number;
    /** Tasks whose GitHub checks never reported (`missing`): still open, so the status is unknown. */
    pending: string[];
    /** Tasks whose GitHub checks failed, timed out, or saw the head move: never human-ready. */
    notHumanReady: string[];
    medianMinutes?: number;
    p95Minutes?: number;
    approvalWait: { samples: number; medianMinutes?: number; p95Minutes?: number };
    status: MetricStatus;
  };
  defectRate: {
    mergedPrs: number;
    defective: number[];
    pending: number[];
    value?: number;
    status: MetricStatus;
  };
};

export const FACTORY_METRIC_TARGETS = {
  successRate: 0.5,
  costPerAcceptedPrUsd: 5,
  interventionsPerTask: 1,
  timeToPrMedianMinutes: 60,
  timeToPrP95Minutes: 180,
  defectRate: 0.1,
} as const;

const DEFECT_WINDOW_MS = 30 * 24 * 60 * 60_000;

type Task = {
  key: string;
  events: FactoryRunEvent[];
  prNumbers: number[];
  admittedAt?: number;
  draftAt?: number;
  checksPassedAt?: number;
  /** Outcome of the task's latest GitHub checks observation. */
  lastChecks?: string;
};

export function computeFactoryMetrics(input: FactoryMetricsInput): FactoryMetricsReport {
  const targets = FACTORY_METRIC_TARGETS;
  const tasks = groupTasks(input.events);
  const pullRequests = new Map(input.pullRequests.map((pr) => [pr.number, pr]));
  const attempts = new Set(input.events.map((event) => `${event.runId}:${event.attempt}`));

  const acceptance = tasks.map((task) => acceptedAt(task, pullRequests));
  const accepted = acceptance.filter((at) => at !== undefined).length;
  const successValue = tasks.length > 0 ? accepted / tasks.length : undefined;

  const cost = sumCost(input.events, attempts);
  const knownCost = cost.reportedUsd + cost.estimatedUsd;
  const costValue = accepted > 0 ? roundUsd(knownCost / accepted) : undefined;
  let costStatus: MetricStatus = 'unknown';
  if (costValue !== undefined && costValue > targets.costPerAcceptedPrUsd) costStatus = 'fail';
  else if (costValue !== undefined && cost.unknownValues === 0) costStatus = 'pass';

  const byKind = countInterventions(input.events);
  const interventionTotal = Object.values(byKind).reduce((sum, count) => sum + count, 0);
  const interventionValue = tasks.length > 0 ? interventionTotal / tasks.length : undefined;

  const durations: number[] = [];
  const sampleEnds: FactoryMetricsReport['timeToPr']['sampleEnds'] = [];
  const pending: string[] = [];
  const notHumanReady: string[] = [];
  const approvalWaits: number[] = [];
  let unknownTimes = 0;
  tasks.forEach((task, index) => {
    if (task.draftAt === undefined) return;
    const ready = humanReady(task, task.draftAt);
    if (ready === 'pending') pending.push(task.key);
    else if (ready === 'not-ready') notHumanReady.push(task.key);
    else if (task.admittedAt === undefined) unknownTimes += 1;
    else {
      const duration = minutes(ready.at - task.admittedAt);
      durations.push(duration);
      sampleEnds.push({ task: task.key, minutes: duration, end: ready.end });
      const acceptedTime = acceptance[index];
      if (acceptedTime !== undefined) approvalWaits.push(minutes(acceptedTime - ready.at));
    }
  });
  const median = percentile(durations, 50);
  const p95 = percentile(durations, 95);
  let timeStatus: MetricStatus = 'unknown';
  if (median !== undefined && p95 !== undefined && unknownTimes === 0 && pending.length === 0) {
    timeStatus =
      median <= targets.timeToPrMedianMinutes && p95 <= targets.timeToPrP95Minutes
        ? 'pass'
        : 'fail';
  }

  const defects = defectOutcome(input, tasks, pullRequests);

  return {
    asOf: new Date(input.now).toISOString(),
    admittedTasks: tasks.length,
    attempts: attempts.size,
    successRate: {
      accepted,
      admitted: tasks.length,
      value: successValue,
      status: rateStatus(successValue, (value) => value >= targets.successRate),
    },
    costPerAcceptedPr: { ...cost, acceptedPrs: accepted, valueUsd: costValue, status: costStatus },
    interventionsPerTask: {
      byKind,
      total: interventionTotal,
      value: interventionValue,
      finalApprovals: accepted,
      status: rateStatus(interventionValue, (value) => value <= targets.interventionsPerTask),
    },
    timeToPr: {
      samples: durations.length,
      sampleEnds,
      unknownValues: unknownTimes,
      pending,
      notHumanReady,
      medianMinutes: median,
      p95Minutes: p95,
      approvalWait: {
        samples: approvalWaits.length,
        medianMinutes: percentile(approvalWaits, 50),
        p95Minutes: percentile(approvalWaits, 95),
      },
      status: timeStatus,
    },
    defectRate: {
      ...defects,
      status: rateStatus(defects.value, (value) => value <= targets.defectRate),
    },
  };
}

/** One task per issue: retries and repair rounds of the same issue stay one task. */
function groupTasks(events: FactoryRunEvent[]): Task[] {
  const tasks = new Map<string, Task>();
  const runTask = new Map<string, string>();
  for (const event of events) {
    const { repository, issueNumber } = event.metadata;
    if (typeof repository === 'string' && typeof issueNumber === 'number') {
      runTask.set(event.runId, `${repository}#${issueNumber}`);
    }
  }
  for (const event of [...events].sort((left, right) => left.timestamp - right.timestamp)) {
    const key = runTask.get(event.runId) ?? event.runId;
    const task = tasks.get(key) ?? { key, events: [], prNumbers: [] };
    tasks.set(key, task);
    task.events.push(event);
    if (event.type === 'run.started') task.admittedAt ??= event.timestamp;
    const checks = event.metadata.githubChecks;
    if (typeof checks === 'string') {
      task.lastChecks = checks;
      if (event.type === 'run.completed' && checks === 'pass') {
        task.checksPassedAt ??= event.timestamp;
      }
    }
    const prNumber = publishedPr(event);
    if (prNumber === undefined) continue;
    task.draftAt ??= event.timestamp;
    if (!task.prNumbers.includes(prNumber)) task.prNumbers.push(prNumber);
  }
  return [...tasks.values()];
}

/**
 * When a task with a draft PR became ready for a human (ADR 0014, ADR 0040). A task
 * that observed GitHub checks is ready only at a `run.completed` after they passed.
 */
function humanReady(
  task: Task,
  draftAt: number,
): { at: number; end: TimeToPrEnd } | 'pending' | 'not-ready' {
  if (task.checksPassedAt !== undefined) return { at: task.checksPassedAt, end: 'checks-passed' };
  if (task.lastChecks === undefined) return { at: draftAt, end: 'draft-published' };
  // The default Actions token starts no workflows, so `missing` says nothing about the change.
  return task.lastChecks === 'missing' ? 'pending' : 'not-ready';
}

/** Draft PR numbers the factory published, so a caller knows which PRs to read. */
export function factoryPullRequestNumbers(events: FactoryRunEvent[]): number[] {
  return [...new Set(events.map(publishedPr).filter((number) => number !== undefined))];
}

function publishedPr(event: FactoryRunEvent): number | undefined {
  const { prNumber, kind } = event.metadata;
  if (typeof prNumber !== 'number') return undefined;
  if (event.type === 'publication.completed') return prNumber;
  if (event.type === 'effect.confirmed' && kind === 'draft-pr') return prNumber;
  return undefined;
}

/** Merged, or approved by a human for the exact head; the earliest such time. */
function acceptedAt(
  task: Task,
  pullRequests: Map<number, FactoryPullRequestState>,
): number | undefined {
  const times: number[] = [];
  for (const number of task.prNumbers) {
    const pr = pullRequests.get(number);
    if (!pr) continue;
    if (pr.mergedAt) times.push(Date.parse(pr.mergedAt));
    for (const review of pr.reviews ?? []) {
      if (review.bot || review.state !== 'APPROVED' || !review.submittedAt) continue;
      if (pr.headSha && review.commitId === pr.headSha) times.push(Date.parse(review.submittedAt));
    }
  }
  return times.length > 0 ? Math.min(...times) : undefined;
}

/** Each usage record is one cost value; an attempt with no usage record is one unknown value. */
function sumCost(events: FactoryRunEvent[], attempts: Set<string>) {
  let reportedUsd = 0;
  let estimatedUsd = 0;
  let unknownValues = 0;
  const priced = new Set<string>();
  for (const event of events) {
    const usage = event.metadata.usage as FactoryUsage | undefined;
    if (!usage || typeof usage !== 'object') continue;
    priced.add(`${event.runId}:${event.attempt}`);
    if (typeof usage.cost !== 'number' || usage.unknown?.includes('cost')) unknownValues += 1;
    else if (usage.costSource === 'estimated') estimatedUsd += usage.cost;
    else reportedUsd += usage.cost;
  }
  for (const attempt of attempts) if (!priced.has(attempt)) unknownValues += 1;
  return {
    reportedUsd: roundUsd(reportedUsd),
    estimatedUsd: roundUsd(estimatedUsd),
    unknownValues,
  };
}

/**
 * Counted today: operator events, a retry recorded as `run.resumed` with
 * `runAttempt` (#229), and a gate opened by a one-run manual confirmation.
 */
function countInterventions(events: FactoryRunEvent[]): Record<FactoryInterventionKind, number> {
  const counts = Object.fromEntries(FACTORY_INTERVENTION_KINDS.map((kind) => [kind, 0])) as Record<
    FactoryInterventionKind,
    number
  >;
  for (const event of events) {
    const kind = interventionKind(event);
    if (kind) counts[kind] += 1;
  }
  return counts;
}

function interventionKind(event: FactoryRunEvent): FactoryInterventionKind | undefined {
  const { metadata } = event;
  if (event.type === 'operator.intervened') {
    return FACTORY_INTERVENTION_KINDS.find((kind) => kind === metadata.kind);
  }
  if (event.type === 'run.resumed' && typeof metadata.runAttempt === 'number') return 'retry';
  if (event.type === 'gate.evaluated' && metadata.manualConfirmation === true) {
    return 'policy-exception';
  }
  return undefined;
}

function defectOutcome(
  input: FactoryMetricsInput,
  tasks: Task[],
  pullRequests: Map<number, FactoryPullRequestState>,
) {
  const merged = tasks
    .flatMap((task) => task.prNumbers)
    .map((number) => pullRequests.get(number))
    .filter((pr): pr is FactoryPullRequestState & { mergedAt: string } => Boolean(pr?.mergedAt));
  const defective: number[] = [];
  const pending: number[] = [];
  for (const pr of merged) {
    const mergedAt = Date.parse(pr.mergedAt);
    const inWindow = (at: string) => {
      const time = Date.parse(at);
      return time >= mergedAt && time - mergedAt <= DEFECT_WINDOW_MS;
    };
    const reverted = input.pullRequests.some(
      (other) => other.mergedAt && inWindow(other.mergedAt) && reverts(other, pr),
    );
    const named = input.defectIssues.some(
      (issue) => inWindow(issue.createdAt) && referencedNumbers(issue).includes(pr.number),
    );
    if (reverted || named) defective.push(pr.number);
    else if (input.now - mergedAt < DEFECT_WINDOW_MS) pending.push(pr.number);
  }
  const settled = merged.length - pending.length;
  return {
    mergedPrs: merged.length,
    defective,
    pending,
    value: settled > 0 ? defective.length / settled : undefined,
  };
}

/** GitHub's revert button writes "Reverts owner/repo#N"; `git revert` writes the merge commit SHA. */
function reverts(revert: FactoryPullRequestState, pr: FactoryPullRequestState): boolean {
  const text = `${revert.title}\n${revert.body}`;
  for (const match of text.matchAll(/\bReverts\s+(?:[\w.-]+\/[\w.-]+)?#(\d+)\b/g)) {
    if (Number(match[1]) === pr.number) return true;
  }
  if (!pr.mergeCommitSha) return false;
  for (const match of text.matchAll(/\bThis reverts commit ([0-9a-f]{7,40})\b/g)) {
    if (pr.mergeCommitSha.startsWith(match[1]!)) return true;
  }
  return false;
}

/** Same-repository references: `#N` or a `/pull/N` link. */
function referencedNumbers(issue: FactoryDefectIssue): number[] {
  const text = `${issue.title}\n${issue.body}`;
  return [...text.matchAll(/(?<![\w/.-])#(\d+)\b|\/pull\/(\d+)\b/g)].map((match) =>
    Number(match[1] ?? match[2]),
  );
}

function rateStatus(value: number | undefined, passes: (value: number) => boolean): MetricStatus {
  if (value === undefined) return 'unknown';
  return passes(value) ? 'pass' : 'fail';
}

/** Median averages the two middle values; p95 uses the nearest rank. */
function percentile(values: number[], p: 50 | 95): number | undefined {
  if (values.length === 0) return undefined;
  const sorted = [...values].sort((left, right) => left - right);
  if (p === 50) {
    const middle = Math.floor(sorted.length / 2);
    return sorted.length % 2 === 1 ? sorted[middle] : (sorted[middle - 1]! + sorted[middle]!) / 2;
  }
  return sorted[Math.ceil((p / 100) * sorted.length) - 1];
}

function minutes(ms: number): number {
  return Math.round(ms / 6_000) / 10;
}

function roundUsd(value: number): number {
  return Math.round(value * 1e6) / 1e6;
}

export function formatFactoryMetrics(report: FactoryMetricsReport): string {
  const percent = (value?: number) =>
    value === undefined ? 'unknown' : `${(value * 100).toFixed(1)}%`;
  const number = (value?: number, unit = '') =>
    value === undefined ? 'unknown' : `${Number(value.toFixed(2))}${unit}`;
  const cost = report.costPerAcceptedPr;
  const time = report.timeToPr;
  const defects = report.defectRate;
  const interventions = report.interventionsPerTask;
  const ends = (end: TimeToPrEnd) => time.sampleEnds.filter((sample) => sample.end === end).length;
  const tasks = (keys: string[]) => (keys.length > 0 ? keys.join(', ') : 'none');
  let costValue = 'undefined (0 accepted PRs)';
  if (cost.valueUsd !== undefined) {
    costValue = `${cost.unknownValues > 0 ? '≥ ' : ''}${number(cost.valueUsd, ' USD')}`;
  }
  const rows = [
    ['Measure', 'Value', 'Target', 'Status'],
    [
      'Task success rate',
      `${percent(report.successRate.value)} (${report.successRate.accepted}/${report.successRate.admitted})`,
      '≥ 50%',
      report.successRate.status,
    ],
    ['Cost per accepted PR', costValue, '≤ 5 USD', cost.status],
    [
      'Human interventions per task',
      `${number(interventions.value)} (${interventions.total}/${report.admittedTasks})`,
      '≤ 1',
      interventions.status,
    ],
    [
      'Time from issue to PR',
      `median ${number(time.medianMinutes, ' min')}, p95 ${number(time.p95Minutes, ' min')}`,
      'median ≤ 60 min, p95 ≤ 180 min',
      time.status,
    ],
    [
      'Post-merge defect rate',
      `${percent(defects.value)} (${defects.defective.length}/${defects.mergedPrs - defects.pending.length})`,
      '≤ 10% within 30 days',
      defects.status,
    ],
  ];
  const widths = rows[0]!.map((_, column) => Math.max(...rows.map((row) => row[column]!.length)));
  const table = rows.map(
    (row) => `| ${row.map((cell, column) => cell.padEnd(widths[column]!)).join(' | ')} |`,
  );
  table.splice(1, 0, `|${widths.map((width) => '-'.repeat(width + 2)).join('|')}|`);
  const kinds = Object.entries(interventions.byKind)
    .map(([kind, count]) => `${kind} ${count}`)
    .join(', ');
  return [
    `Factory outcome metrics as of ${report.asOf}: ${report.admittedTasks} admitted tasks, ${report.attempts} attempts.`,
    '',
    ...table,
    '',
    `Cost: reported ${cost.reportedUsd} USD, estimated ${cost.estimatedUsd} USD, ${cost.unknownValues} unknown values.`,
    `Interventions: ${kinds}. Routine final approvals: ${interventions.finalApprovals}.`,
    `Time to PR: ${time.samples} PRs (${ends('checks-passed')} at run.completed after GitHub checks passed, ${ends('draft-published')} at draft publication), ${time.unknownValues} unknown values. Pending (GitHub checks never reported) ${tasks(time.pending)}; not human-ready (GitHub checks failed, timed out, or the head moved) ${tasks(time.notHumanReady)}. Approval wait: median ${number(time.approvalWait.medianMinutes, ' min')}, p95 ${number(time.approvalWait.p95Minutes, ' min')} over ${time.approvalWait.samples} accepted PRs.`,
    ...time.sampleEnds.map(
      (sample) =>
        `  ${sample.task}: ${number(sample.minutes, ' min')} to ${sample.end === 'checks-passed' ? 'run.completed after GitHub checks passed' : 'draft publication'}.`,
    ),
    `Defects: ${defects.mergedPrs} merged factory PRs; defective ${list(defects.defective)}; pending (merged < 30 days ago) ${list(defects.pending)}.`,
  ].join('\n');
}

function list(numbers: number[]): string {
  return numbers.length > 0 ? numbers.map((number) => `#${number}`).join(', ') : 'none';
}
