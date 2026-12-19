import * as v from 'valibot';
import {
  FACTORY_AUTONOMY_EVENTS,
  FACTORY_AUTONOMY_LEVELS,
  type FactoryAutonomyAudit,
  type FactoryAutonomyBoundary,
  type FactoryAutonomyEvent,
  type FactoryAutonomyEvidence,
  type FactoryAutonomyLevel,
  type FactoryAutonomyPolicy,
  type FactoryManualConfirmation,
  type FactoryRun,
} from './types.ts';

const autonomyLevelSchema = v.picklist(FACTORY_AUTONOMY_LEVELS);
const autonomyEventSchema = v.picklist(FACTORY_AUTONOMY_EVENTS);
const rateSchema = v.pipe(v.number(), v.minValue(0), v.maxValue(1));
/** Demotion events other than `security-failure` expire after this many newer runs (ADR 0019). */
const DEMOTION_WINDOW_RUNS = 10;

export const factoryAutonomyPolicySchema = v.object({
  version: v.pipe(v.string(), v.minLength(1)),
  promotionEnabled: v.optional(v.boolean(), false),
  defaultLevel: autonomyLevelSchema,
  maximumLevel: autonomyLevelSchema,
  minimumSamples: v.object({
    implementAndVerify: v.pipe(v.number(), v.integer(), v.minValue(1)),
    publishDraftPr: v.pipe(v.number(), v.integer(), v.minValue(1)),
  }),
  promotionThresholds: v.object({
    verificationSuccessRate: rateSchema,
    reviewReadyRate: rateSchema,
    publicationSuccessRate: rateSchema,
  }),
  demotions: v.optional(
    v.object({
      'verification-failure': v.optional(autonomyLevelSchema),
      'review-failure': v.optional(autonomyLevelSchema),
      'security-failure': v.optional(autonomyLevelSchema),
      'publication-failure': v.optional(autonomyLevelSchema),
    }),
    {},
  ),
  // #193 caps automatic repair at three rounds; a person must decide after that.
  repair: v.optional(
    v.object({
      maxRounds: v.pipe(v.number(), v.integer(), v.minValue(0), v.maxValue(3)),
      maxSpendUsd: v.optional(v.pipe(v.number(), v.minValue(0))),
    }),
  ),
});

export function parseFactoryAutonomyPolicy(value: unknown): FactoryAutonomyPolicy {
  const policy = v.parse(factoryAutonomyPolicySchema, value);
  if (levelRank(policy.defaultLevel) > levelRank(policy.maximumLevel)) {
    throw new Error('Factory autonomy defaultLevel cannot exceed maximumLevel.');
  }
  for (const [event, level] of Object.entries(policy.demotions)) {
    if (level !== undefined && levelRank(level) > levelRank(policy.maximumLevel)) {
      throw new Error(`Factory autonomy demotion for ${event} cannot exceed maximumLevel.`);
    }
  }
  return policy;
}

export function evaluateFactoryAutonomy(
  policyValue: FactoryAutonomyPolicy | undefined,
  history: FactoryRun[],
): FactoryAutonomyAudit {
  const runs = history.flatMap(factoryRunAttemptHistory);
  const policy = policyValue && parseFactoryAutonomyPolicy(policyValue);
  const policyVersion = policy?.version ?? 'implicit-plan-only-v1';
  const demotions = classifyDemotionEvents(runs, policyVersion);
  const evidence = summarizeFactoryOutcomes(runs, demotions.active);
  if (!policy) {
    return {
      policyVersion,
      evidence,
      effectiveLevel: 'plan-only',
      explanation: ['No autonomy policy configured; defaulted to Plan only.'],
      gateDecisions: [],
    };
  }

  let effectiveLevel = policy.promotionEnabled
    ? 'plan-only'
    : minLevel(policy.defaultLevel, policy.maximumLevel);
  const explanation = [
    policy.promotionEnabled
      ? `Policy ${policy.version} starts history-based promotion at plan-only and caps at ${policy.maximumLevel}.`
      : `Policy ${policy.version} uses static level ${policy.defaultLevel} and caps at ${policy.maximumLevel}.`,
    `Verification: ${evidence.verificationSuccesses}/${evidence.verificationSamples} (${formatRate(evidence.verificationSuccessRate)}).`,
    `Review readiness: ${evidence.reviewReady}/${evidence.reviewSamples} (${formatRate(evidence.reviewReadyRate)}).`,
    `Draft publication: ${evidence.publicationSuccesses}/${evidence.publicationSamples} (${formatRate(evidence.publicationSuccessRate)}).`,
  ];

  if (policy.promotionEnabled) {
    if (
      evidence.verificationSamples >= policy.minimumSamples.implementAndVerify &&
      evidence.verificationSuccessRate >= policy.promotionThresholds.verificationSuccessRate
    ) {
      effectiveLevel = maxLevel(effectiveLevel, 'implement-and-verify');
      explanation.push('Implement-and-verify promotion threshold passed.');
    } else {
      explanation.push('Implement-and-verify promotion threshold not met.');
    }

    if (
      evidence.publicationSamples >= policy.minimumSamples.publishDraftPr &&
      evidence.verificationSuccessRate >= policy.promotionThresholds.verificationSuccessRate &&
      evidence.reviewReadyRate >= policy.promotionThresholds.reviewReadyRate &&
      evidence.publicationSuccessRate >= policy.promotionThresholds.publicationSuccessRate
    ) {
      effectiveLevel = maxLevel(effectiveLevel, 'publish-draft-pr');
      explanation.push('Publish-draft-PR promotion thresholds passed.');
    } else {
      explanation.push('Publish-draft-PR promotion thresholds not met.');
    }
  } else {
    explanation.push('History-based promotion is disabled.');
  }

  effectiveLevel = minLevel(effectiveLevel, policy.maximumLevel);
  for (const event of FACTORY_AUTONOMY_EVENTS) {
    const demotedLevel = policy.demotions[event];
    if (demotedLevel && evidence.events.includes(event)) {
      effectiveLevel = minLevel(effectiveLevel, demotedLevel);
      explanation.push(`${event} immediately demoted the run to at most ${demotedLevel}.`);
    }
  }
  for (const { event, reason } of demotions.expired) {
    if (policy.demotions[event]) explanation.push(`${event} no longer demotes: ${reason}`);
  }
  return {
    policyVersion: policy.version,
    evidence,
    effectiveLevel,
    explanation,
    gateDecisions: [],
  };
}

export function applyFactoryAutonomyEvent(
  audit: FactoryAutonomyAudit,
  policyValue: FactoryAutonomyPolicy | undefined,
  eventValue: unknown,
): FactoryAutonomyAudit {
  const event = v.parse(autonomyEventSchema, eventValue);
  if (audit.evidence.events.includes(event)) return audit;
  const evidence = {
    ...audit.evidence,
    events: [...audit.evidence.events, event].sort(),
  };
  if (!policyValue) return { ...audit, evidence };

  const policy = parseFactoryAutonomyPolicy(policyValue);
  if (policy.version !== audit.policyVersion) {
    throw new Error(
      `Factory autonomy policy ${policy.version} does not match audit policy ${audit.policyVersion}.`,
    );
  }
  const demotedLevel = policy.demotions[event];
  if (!demotedLevel) return { ...audit, evidence };
  return {
    ...audit,
    evidence,
    effectiveLevel: minLevel(audit.effectiveLevel, demotedLevel),
    explanation: [
      ...audit.explanation,
      `${event} immediately demoted the run to at most ${demotedLevel}.`,
    ],
    gateDecisions: audit.gateDecisions,
  };
}

/**
 * One history entry per run attempt (ADR 0021): each earlier attempt of a
 * retried run, and each earlier repair round (ADR 0024), counts as its own
 * outcome, with its own autonomy events and start time, so a retry or a
 * repair erases no evidence and no demotion.
 */
export function factoryRunAttemptHistory(run: FactoryRun): FactoryRun[] {
  const attempts = run.previousAttempts ?? [];
  if (attempts.length === 0) return [run];
  // The demotion window orders entries by their first event, else `updatedAt`.
  const startedAt = (index: number) =>
    index === 0 ? runCreatedAt(run) : attempts[index - 1]!.retriedAt;
  const earlier = attempts.map((attempt, index): FactoryRun => ({
    id: `${run.id}#attempt-${attempt.attempt}`,
    task: run.task,
    state: 'failed',
    version: run.version,
    updatedAt: startedAt(index),
    failure: attempt.failure,
    branch: attempt.branch,
    implementation: attempt.implementation,
    review: attempt.review,
    autonomy: attempt.autonomy,
    autonomyEvents: attempt.autonomyEvents,
  }));
  const current: FactoryRun = {
    ...run,
    previousAttempts: undefined,
    events: undefined,
    updatedAt: startedAt(attempts.length),
  };
  return [...earlier, current];
}

export function summarizeFactoryOutcomes(
  runs: FactoryRun[],
  demotionEvents: FactoryAutonomyEvent[],
): FactoryAutonomyEvidence {
  const verificationRuns = runs.filter(
    (run) => run.implementation && run.implementation.commands.length > 0,
  );
  const verificationSuccesses = verificationRuns.filter(
    (run) =>
      run.implementation?.commands.every((command) => command.exitCode === 0) &&
      !run.autonomyEvents?.includes('verification-failure'),
  ).length;
  const reviewRuns = runs.filter((run) => run.review !== undefined);
  const reviewReady = reviewRuns.filter((run) => run.review?.readyForHumanReview).length;
  const publicationRuns = runs.filter(
    (run) => run.review !== undefined || run.autonomyEvents?.includes('publication-failure'),
  );
  const publicationSuccesses = publicationRuns.filter((run) => run.prNumber !== undefined).length;
  return {
    runsConsidered: runs.length,
    verificationSamples: verificationRuns.length,
    verificationSuccesses,
    verificationSuccessRate: rate(verificationSuccesses, verificationRuns.length),
    reviewSamples: reviewRuns.length,
    reviewReady,
    reviewReadyRate: rate(reviewReady, reviewRuns.length),
    publicationSamples: publicationRuns.length,
    publicationSuccesses,
    publicationSuccessRate: rate(publicationSuccesses, publicationRuns.length),
    events: demotionEvents,
  };
}

/**
 * Splits history events into those that still demote and those that expired (ADR 0019).
 * `security-failure` ignores the run window: it demotes until a human changes the policy
 * version. A run without a recorded policy version still counts, so the check fails closed.
 */
function classifyDemotionEvents(
  runs: FactoryRun[],
  policyVersion: string,
): {
  active: FactoryAutonomyEvent[];
  expired: { event: FactoryAutonomyEvent; reason: string }[];
} {
  const recentRunIds = new Set(newestRuns(runs, DEMOTION_WINDOW_RUNS).map((run) => run.id));
  const active = new Set<FactoryAutonomyEvent>();
  const resetVersions = new Set<string>();
  const olderEvents = new Set<FactoryAutonomyEvent>();
  for (const run of runs) {
    for (const event of run.autonomyEvents ?? []) {
      if (event === 'security-failure') {
        const recordedVersion = run.autonomy?.policyVersion;
        if (recordedVersion === undefined || recordedVersion === policyVersion) active.add(event);
        else resetVersions.add(recordedVersion);
      } else if (recentRunIds.has(run.id)) {
        active.add(event);
      } else {
        olderEvents.add(event);
      }
    }
  }
  const expired = [...olderEvents]
    .filter((event) => !active.has(event))
    .map((event) => ({
      event,
      reason: `it appears only in runs older than the last ${DEMOTION_WINDOW_RUNS}.`,
    }));
  if (resetVersions.size > 0 && !active.has('security-failure')) {
    expired.push({
      event: 'security-failure',
      reason: `it was recorded under policy ${[...resetVersions].sort().join(', ')}, and changing the policy version to ${policyVersion} reset it.`,
    });
  }
  return {
    active: [...active].sort(),
    expired: expired.sort((a, b) => a.event.localeCompare(b.event)),
  };
}

function newestRuns(runs: FactoryRun[], count: number): FactoryRun[] {
  return runs
    .toSorted(
      (left, right) => runCreatedAt(right) - runCreatedAt(left) || left.id.localeCompare(right.id),
    )
    .slice(0, count);
}

// The event log is append-only and starts with `run.started` at creation; runs saved
// before event logs existed fall back to their last update time.
function runCreatedAt(run: FactoryRun): number {
  return run.events?.[0]?.timestamp ?? run.updatedAt;
}

export function decideFactoryAutonomyGate(
  audit: FactoryAutonomyAudit,
  boundary: FactoryAutonomyBoundary,
  confirmation: FactoryManualConfirmation | undefined,
): { allowed: boolean; manualConfirmation: boolean; reason: string } {
  const requiredLevel = boundary === 'implementation' ? 'implement-and-verify' : 'publish-draft-pr';
  const allowedByPolicy = levelRank(audit.effectiveLevel) >= levelRank(requiredLevel);
  const manualConfirmation = confirmation === boundary;
  return {
    allowed: allowedByPolicy || manualConfirmation,
    manualConfirmation,
    reason: allowedByPolicy
      ? `Policy level ${audit.effectiveLevel} allows ${boundary}.`
      : manualConfirmation
        ? `One-run manual confirmation allows ${boundary}.`
        : `Policy level ${audit.effectiveLevel} stops before ${boundary}.`,
  };
}

export function assertFactoryAutonomyGate(
  run: FactoryRun,
  boundary: FactoryAutonomyBoundary,
): void {
  if (!factoryAutonomyGateAllowed(run, boundary)) {
    throw new Error(`Factory run ${run.id} has no allowed ${boundary} autonomy gate.`);
  }
}

export function factoryAutonomyGateAllowed(
  run: FactoryRun,
  boundary: FactoryAutonomyBoundary,
): boolean {
  return (
    run.autonomy?.gateDecisions.some(
      (candidate) => candidate.boundary === boundary && candidate.allowed,
    ) ?? false
  );
}

function rate(successes: number, samples: number): number {
  return samples === 0 ? 0 : successes / samples;
}

function formatRate(value: number): string {
  return `${Math.round(value * 100)}%`;
}

function levelRank(level: FactoryAutonomyLevel): number {
  return FACTORY_AUTONOMY_LEVELS.indexOf(level);
}

function minLevel(left: FactoryAutonomyLevel, right: FactoryAutonomyLevel): FactoryAutonomyLevel {
  return levelRank(left) <= levelRank(right) ? left : right;
}

function maxLevel(left: FactoryAutonomyLevel, right: FactoryAutonomyLevel): FactoryAutonomyLevel {
  return levelRank(left) >= levelRank(right) ? left : right;
}
