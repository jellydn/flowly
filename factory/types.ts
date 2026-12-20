import type { CandidateArtifact } from './candidate-artifact.ts';
import type { FactoryCapabilityAudit } from './capabilities.ts';
import type { FactoryRunEvent } from './events.ts';
import type { GitHubCheckObservation } from './github-checks.ts';
import type { CheckEvidence } from './trusted-checks.ts';

/** Explicit, serializable state exchanged by the isolated factory stages. */
export const FACTORY_RUN_STATES = [
  'queued',
  'classified',
  'planning',
  'planned',
  'implementing',
  'verifying',
  'reviewing',
  'pr-created',
  'completed',
  'failed',
  'needs-input',
] as const;

export type FactoryRunState = (typeof FACTORY_RUN_STATES)[number];

export type FactoryTask = {
  issueNumber: number;
  title: string;
  body: string;
  repository: string;
  campaign?: {
    campaignId: string;
    batchId: string;
  };
};

export type TaskClassification = {
  actionable: boolean;
  type: 'bug' | 'feature' | 'refactor' | 'docs' | 'maintenance';
  priority: 'low' | 'medium' | 'high';
  complexity: 'small' | 'medium' | 'large';
  missingInformation: string[];
};

/**
 * One acceptance criterion and the trusted evidence that can decide it
 * (ADR 0030). Every criterion is required. Without a mapping it stays
 * unverified until a person decides it.
 */
export type AcceptanceCriterion = {
  description: string;
  /** Plan verification commands whose trusted results prove this criterion. */
  checks?: string[];
  /** Repository paths that the candidate must change, such as a new test file. */
  artifacts?: string[];
  /** Only a person can pass this criterion (`runs decide`). */
  manualReview?: boolean;
};

/** An audited operator decision on one criterion, valid only for `candidateSha` (ADR 0030). */
export type FactoryCriterionDecision = {
  /** The criterion description, exactly as in the plan. */
  criterion: string;
  candidateSha: string;
  decision: 'passed' | 'failed';
  by: string;
  note: string;
  decidedAt: number;
};

export type ImplementationPlan = {
  summary: string;
  steps: string[];
  acceptanceCriteria: AcceptanceCriterion[];
  verificationCommands: string[];
  relevantFiles?: string[];
  risks?: string[];
};

/** Output supplied by the isolated, writable implementation stage. */
export type ImplementationResult = {
  workspaceId: string;
  /** The base the workspace was cloned from (ADR 0031); absent in older runs. */
  baseRef?: string;
  baseSha?: string;
  commitSha: string;
  changedFiles: string[];
  commands: Array<{ command: string; exitCode: number }>;
  /** Trusted check evidence for `commitSha` (ADR 0023). Absent before verification. */
  evidence?: CheckEvidence;
  /** The saved candidate a second worker restores when the clone is lost (ADR 0034). */
  artifact?: CandidateArtifact;
  /** Implementer spend in USD, set only when the implementer reported it. */
  costUsd?: number;
  /** The first failed check with the tail of its output, for a repair round (ADR 0024). */
  failedCheck?: FactoryFailedCheck;
  /** The configured GitHub checks on the draft PR head of this candidate (ADR 0029). */
  githubChecks?: GitHubCheckObservation;
};

export type FactoryFailedCheck = { command: string; exitCode: number; output: string };

/**
 * Isolated evidence that starts a repair round (ADR 0024): reviewer findings
 * and failed-check output of the round before. Never implementer scratch.
 */
export type FactoryRepairRequest = {
  /** 1 for the first repair round. */
  round: number;
  reason: 'review' | 'verification';
  findings: string[];
  failedChecks: FactoryFailedCheck[];
  /** Known implementer spend of the earlier rounds; absent when a round's cost is unknown. */
  spentUsd?: number;
};

/** Bounds of the repair loop inside one run. Without it, a run does not repair. */
export type FactoryRepairPolicy = {
  maxRounds: number;
  /** When set, a round whose implementer cost is unknown stops the loop (fail closed). */
  maxSpendUsd?: number;
};

/** The independent review outcome. It contains evidence, not agent scratch context. */
export type ReviewVerdict = {
  readyForHumanReview: boolean;
  acceptanceCriteria: Array<{ description: string; satisfied: boolean; evidence: string }>;
  summary: string;
  unresolvedFindings: string[];
};

export const FACTORY_AUTONOMY_LEVELS = [
  'plan-only',
  'implement-and-verify',
  'publish-draft-pr',
] as const;
export type FactoryAutonomyLevel = (typeof FACTORY_AUTONOMY_LEVELS)[number];

export const FACTORY_AUTONOMY_EVENTS = [
  'verification-failure',
  'review-failure',
  'security-failure',
  'publication-failure',
] as const;
export type FactoryAutonomyEvent = (typeof FACTORY_AUTONOMY_EVENTS)[number];

export type FactoryAutonomyBoundary = 'implementation' | 'publication';
export type FactoryManualConfirmation = FactoryAutonomyBoundary;

export type FactoryAutonomyPolicy = {
  version: string;
  promotionEnabled: boolean;
  defaultLevel: FactoryAutonomyLevel;
  maximumLevel: FactoryAutonomyLevel;
  minimumSamples: {
    implementAndVerify: number;
    publishDraftPr: number;
  };
  promotionThresholds: {
    verificationSuccessRate: number;
    reviewReadyRate: number;
    publicationSuccessRate: number;
  };
  demotions: Partial<Record<FactoryAutonomyEvent, FactoryAutonomyLevel>>;
  repair?: FactoryRepairPolicy;
};

export type FactoryAutonomyEvidence = {
  runsConsidered: number;
  verificationSamples: number;
  verificationSuccesses: number;
  verificationSuccessRate: number;
  reviewSamples: number;
  reviewReady: number;
  reviewReadyRate: number;
  publicationSamples: number;
  publicationSuccesses: number;
  publicationSuccessRate: number;
  events: FactoryAutonomyEvent[];
};

export type FactoryAutonomyGateDecision = {
  boundary: FactoryAutonomyBoundary;
  allowed: boolean;
  manualConfirmation: boolean;
  reason: string;
  decidedAt: number;
};

export type FactoryAutonomyAudit = {
  policyVersion: string;
  evidence: FactoryAutonomyEvidence;
  effectiveLevel: FactoryAutonomyLevel;
  explanation: string[];
  gateDecisions: FactoryAutonomyGateDecision[];
};

/** Exclusive claim on the `implementing` stage, like the planning lease. */
export type FactoryImplementationLease = {
  holder: string;
  /** 1 for the first claim; a reclaim after expiry increments it. */
  attempt: number;
  startedAt: number;
};

/** Where the implementation ran. Recorded by the executor once its environment exists. */
export type FactoryRunExecution = {
  executor: 'local' | 'smolvm';
  attempt: number;
  baseSha: string;
  vmName?: string;
};

/**
 * Journal entry for one remote side effect. It is recorded as `uncertain`
 * before the call and becomes `confirmed` only after the exact remote result
 * is known, so a crash between the two leaves `uncertain`, not false success.
 */
export type FactoryRunEffect = {
  /** `delete-branch` removes the pushed branch of an earlier attempt after publication (ADR 0037). */
  kind: 'push' | 'draft-pr' | 'delete-branch';
  /** Remote identity to reconcile: the branch and, for a push, the exact commit. */
  branch: string;
  commitSha?: string;
  /** Set when a draft-pr effect is confirmed. */
  prNumber?: number;
  /** The lease attempt that recorded the intent. */
  attempt: number;
  /**
   * The run attempt that owns the effect (ADR 0021). With `kind` it is the
   * journal key; an entry without it belongs to run attempt 1. A
   * `delete-branch` entry names the earlier attempt whose branch it deletes.
   */
  runAttempt?: number;
  status: 'uncertain' | 'confirmed';
};

/**
 * The outcome of an earlier attempt of a retried run (ADR 0021). Autonomy
 * history counts it as its own outcome, so a retry erases no autonomy event.
 */
export type FactoryRunAttempt = {
  attempt: number;
  /** When the operator started the next attempt. */
  retriedAt: number;
  failure?: string;
  branch?: string;
  implementation?: ImplementationResult;
  review?: ReviewVerdict;
  autonomy?: FactoryAutonomyAudit;
  autonomyEvents?: FactoryAutonomyEvent[];
  implementationLease?: FactoryImplementationLease;
  execution?: FactoryRunExecution;
  /** The repair request this attempt worked on, if it was a repair round. */
  repair?: FactoryRepairRequest;
};

export type FactoryRun = {
  id: string;
  task: FactoryTask;
  state: FactoryRunState;
  version: number;
  classification?: TaskClassification;
  plan?: ImplementationPlan;
  branch?: string;
  implementation?: ImplementationResult;
  review?: ReviewVerdict;
  autonomy?: FactoryAutonomyAudit;
  autonomyEvents?: FactoryAutonomyEvent[];
  capabilities?: FactoryCapabilityAudit;
  prNumber?: number;
  failure?: string;
  updatedAt: number;
  /** Set when the run enters `planning`; used to reclaim a stale lease. */
  planningStartedAt?: number;
  implementationLease?: FactoryImplementationLease;
  execution?: FactoryRunExecution;
  /** At most one entry per effect kind and run attempt. */
  effects?: FactoryRunEffect[];
  /** Earlier failed attempts and repair rounds, oldest first. The current attempt is `length + 1`. */
  previousAttempts?: FactoryRunAttempt[];
  /** Set while the current attempt is a repair round (ADR 0024). */
  repair?: FactoryRepairRequest;
  /** Operator decisions on acceptance criteria, oldest first; each binds to one candidate. */
  criterionDecisions?: FactoryCriterionDecision[];
  /** Durable event history, persisted atomically with each run transition. */
  events?: FactoryRunEvent[];
};

/** The current run attempt: 1, then one more for each operator retry. */
export function factoryRunAttempt(run: Pick<FactoryRun, 'previousAttempts'>): number {
  return (run.previousAttempts?.length ?? 0) + 1;
}

/** The journal key of an effect: its kind and its run attempt. */
export function sameFactoryEffect(
  left: Pick<FactoryRunEffect, 'kind' | 'runAttempt'>,
  right: Pick<FactoryRunEffect, 'kind' | 'runAttempt'>,
): boolean {
  return left.kind === right.kind && (left.runAttempt ?? 1) === (right.runAttempt ?? 1);
}

/** Run attempt 2 and later get their own branch, so a retry never meets an earlier push. */
export function factoryBranch(
  issueNumber: number,
  title: string,
  campaign?: FactoryTask['campaign'],
  runAttempt = 1,
): string {
  const slug =
    title
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '')
      .slice(0, 60) || 'issue';
  const campaignSlug = campaign
    ? `${campaign.campaignId}-${campaign.batchId}`
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-|-$/g, '')
        .slice(0, 50)
    : undefined;
  const suffix = runAttempt > 1 ? `-attempt-${runAttempt}` : '';
  return `factory/${issueNumber}-${campaignSlug ? `${campaignSlug}-` : ''}${slug}${suffix}`;
}
