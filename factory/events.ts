import * as v from 'valibot';
import { FACTORY_STAGES, type FactoryStage } from './capabilities.ts';
import {
  criteriaVerified,
  criterionEvidence,
  summarizeCriteria,
  type CriterionEvidence,
} from './criterion-evidence.ts';
import type { GitHubCheckObservation } from './github-checks.ts';
import type { FactoryRunStore } from './store.ts';
import { factoryRunAttempt, sameFactoryEffect, type FactoryRun } from './types.ts';
import type { FactoryWorkspaceEvent } from './workspace-lifecycle.ts';

export const FACTORY_RUN_EVENT_TYPES = [
  'run.started',
  'stage.started',
  'stage.completed',
  'stage.failed',
  'tool.invoked',
  /** One model call or executor run with its usage, also when it failed (ADR 0026). */
  'usage.recorded',
  'verification.completed',
  'gate.evaluated',
  'review.completed',
  'publication.completed',
  'effect.intended',
  'effect.confirmed',
  'repair.started',
  'repair.completed',
  'run.suspended',
  'run.resumed',
  'run.completed',
  'workspace.allocated',
  'workspace.hydrated',
  'workspace.activated',
  'workspace.suspended',
  'workspace.resumed',
  'workspace.completed',
  'workspace.failed',
  'workspace.cancelled',
  'workspace.retained',
  'workspace.cleaned',
  /** A human action that no other event records; `metadata.kind` names it (ADR 0024, ADR 0025). */
  'operator.intervened',
] as const;
export type FactoryRunEventType = (typeof FACTORY_RUN_EVENT_TYPES)[number];

export type FactoryUsage = {
  model?: string;
  inputTokens?: number;
  outputTokens?: number;
  cacheTokens?: number;
  durationMs?: number;
  /** USD for the work this event closes, not a running total. */
  cost?: number;
  /**
   * `reported` (the default) comes from the provider bill; `estimated` from a price table;
   * `unknown` keeps `cost` unset, never zero (ADR 0026).
   */
  costSource?: 'reported' | 'estimated' | 'unknown';
  /** PROVIDER_PRICING_VERSION of an `estimated` cost. */
  pricingVersion?: string;
  inspectionBudgetUsed?: number;
  unknown: string[];
};

export type FactoryRunEvent = {
  runId: string;
  sequence: number;
  stage?: FactoryStage | 'run';
  type: FactoryRunEventType;
  timestamp: number;
  attempt: number;
  summary: string;
  metadata: Record<string, unknown>;
  policyVersion?: string;
};

export type FactoryEventInput = Omit<FactoryRunEvent, 'sequence'> & { sequence?: number };

export const factoryRunEventSchema = v.object({
  runId: v.pipe(v.string(), v.minLength(1)),
  sequence: v.pipe(v.number(), v.integer(), v.minValue(1)),
  stage: v.optional(v.union([v.picklist(FACTORY_STAGES), v.literal('run')])),
  type: v.picklist(FACTORY_RUN_EVENT_TYPES),
  timestamp: v.pipe(v.number(), v.integer(), v.minValue(0)),
  attempt: v.pipe(v.number(), v.integer(), v.minValue(1)),
  summary: v.pipe(v.string(), v.minLength(1)),
  metadata: v.record(v.string(), v.unknown()),
  policyVersion: v.optional(v.pipe(v.string(), v.minLength(1))),
});

export function parseFactoryRunEvent(value: unknown): FactoryRunEvent {
  return v.parse(factoryRunEventSchema, value);
}

export type FactoryEventLog = {
  append(event: FactoryEventInput): Promise<FactoryRunEvent>;
  list(runId?: string): Promise<FactoryRunEvent[]>;
};

export class MemoryFactoryEventLog implements FactoryEventLog {
  private readonly events = new Map<string, FactoryRunEvent[]>();

  async append(event: FactoryEventInput): Promise<FactoryRunEvent> {
    const current = this.events.get(event.runId) ?? [];
    const recorded = ingestEvent(current, event);
    this.events.set(event.runId, structuredClone(recorded.events));
    return structuredClone(recorded.event);
  }

  async list(runId?: string): Promise<FactoryRunEvent[]> {
    if (runId) return structuredClone(this.events.get(runId) ?? []);
    return structuredClone([...this.events.values()].flat().sort(compareEvents));
  }
}

/** Durable event log backed by the same run store as the orchestrator. */
export class StoredFactoryEventLog implements FactoryEventLog {
  constructor(
    private readonly store: FactoryRunStore,
    private readonly repository: string,
  ) {}

  async append(event: FactoryEventInput): Promise<FactoryRunEvent> {
    for (;;) {
      const run = await this.store.load(event.runId);
      if (!run) throw new Error(`Factory run ${event.runId} does not exist.`);
      const recorded = ingestEvent(run.events ?? [], event);
      if (recorded.events === run.events) return recorded.event;
      const next = {
        ...run,
        events: recorded.events,
        version: run.version + 1,
        updatedAt: Math.max(run.updatedAt, event.timestamp),
      };
      try {
        await this.store.save(next, run.version);
        return recorded.event;
      } catch (error) {
        if (!isVersionConflict(error)) throw error;
      }
    }
  }

  async list(runId?: string): Promise<FactoryRunEvent[]> {
    if (runId) return structuredClone((await this.store.load(runId))?.events ?? []);
    return structuredClone(
      (await this.store.listByRepository(this.repository))
        .flatMap((run) => run.events ?? [])
        .sort(compareEvents),
    );
  }
}

export type FactoryStageProjection = {
  stage: FactoryStage | 'run';
  status: 'started' | 'completed' | 'failed';
  attempt: number;
  startedAt?: number;
  endedAt?: number;
  durationMs?: number;
};

export type FactoryRunProjection = {
  runId: string;
  status: string;
  currentStage?: FactoryStage | 'run';
  repository?: string;
  issueNumber?: number;
  title?: string;
  branch?: string;
  workspaceId?: string;
  attempts: number;
  stages: FactoryStageProjection[];
  verification?: { passed: boolean; commands?: unknown; summary: string };
  review?: {
    verdict?: string;
    readyForHumanReview?: boolean;
    summary: string;
    unresolvedFindings: string[];
  };
  publication?: { prNumber?: number; draft?: boolean; summary: string };
  /** Acceptance-criterion evidence from the latest review, completion, or operator decision (ADR 0030). */
  criteria?: CriterionEvidence[];
  /** Repair rounds in order (ADR 0024); `outcome` is unset while a round runs. */
  repairs: Array<{ round: number; reason?: string; outcome?: string }>;
  /** Remote effects; `uncertain` means the intent was journaled but no result was confirmed. */
  /** One per kind, except `delete-branch`: one per deleted attempt (`runAttempt`). */
  effects: Array<{
    kind: string;
    runAttempt?: number;
    status: 'uncertain' | 'confirmed';
    summary: string;
  }>;
  gates: Array<{
    boundary?: string;
    allowed?: boolean;
    reason?: string;
    policyVersion?: string;
    effectiveLevel?: string;
  }>;
  usage: FactoryUsage;
  workspace?: { id?: string; state?: string; path?: string };
  failure?: string;
};

export function projectFactoryRun(events: FactoryRunEvent[]): FactoryRunProjection {
  const ordered = [...events].sort(compareEvents);
  if (ordered.length === 0) {
    throw new Error('Cannot project a factory run from an empty event list.');
  }
  const projection: FactoryRunProjection = {
    runId: ordered[0]!.runId,
    status: 'unknown',
    attempts: 1,
    stages: [],
    repairs: [],
    effects: [],
    gates: [],
    usage: { unknown: [] },
  };
  let usageRecorded = false;
  const stages = new Map<string, FactoryStageProjection>();

  for (const event of ordered) {
    projection.attempts = Math.max(projection.attempts, event.attempt);
    mergeIdentifiers(projection, event.metadata);
    usageRecorded = mergeUsage(projection.usage, event.metadata.usage) || usageRecorded;
    if (Array.isArray(event.metadata.criteria)) {
      projection.criteria = event.metadata.criteria.map(readCriterion);
    }
    switch (event.type) {
      case 'run.started':
        projection.status = 'started';
        projection.currentStage = 'run';
        break;
      case 'stage.started':
        projection.status = 'running';
        projection.currentStage = event.stage ?? projection.currentStage;
        upsertStage(stages, event, 'started');
        break;
      case 'stage.completed':
        projection.status = 'running';
        upsertStage(stages, event, 'completed');
        break;
      case 'stage.failed':
        projection.status = 'failed';
        projection.failure = String(event.metadata.failure ?? event.summary);
        upsertStage(stages, event, 'failed');
        break;
      case 'verification.completed':
        projection.verification = {
          passed: event.metadata.passed === true,
          commands: event.metadata.commands,
          summary: event.summary,
        };
        if (event.metadata.passed !== true) {
          projection.status = 'failed';
          projection.failure = event.summary;
        }
        break;
      case 'gate.evaluated':
        projection.gates.push({
          boundary: optionalString(event.metadata.boundary),
          allowed: event.metadata.allowed === true,
          reason: optionalString(event.metadata.reason) ?? event.summary,
          policyVersion: event.policyVersion ?? optionalString(event.metadata.policyVersion),
          effectiveLevel: optionalString(event.metadata.effectiveLevel),
        });
        if (event.metadata.allowed === false) projection.status = 'blocked';
        break;
      case 'review.completed':
        projection.review = {
          verdict: optionalString(event.metadata.verdict),
          readyForHumanReview: event.metadata.readyForHumanReview === true,
          summary: event.summary,
          unresolvedFindings: Array.isArray(event.metadata.unresolvedFindings)
            ? event.metadata.unresolvedFindings.map(String)
            : [],
        };
        break;
      case 'publication.completed':
        projection.publication = {
          prNumber: optionalNumber(event.metadata.prNumber),
          draft: event.metadata.draft !== false,
          summary: event.summary,
        };
        break;
      case 'effect.intended':
      case 'effect.confirmed': {
        const kind = String(event.metadata.kind);
        const runAttempt =
          kind === 'delete-branch' ? optionalNumber(event.metadata.runAttempt) : undefined;
        projection.effects = projection.effects.filter(
          (effect) => effect.kind !== kind || effect.runAttempt !== runAttempt,
        );
        projection.effects.push({
          kind,
          ...(runAttempt === undefined ? {} : { runAttempt }),
          status: event.type === 'effect.confirmed' ? 'confirmed' : 'uncertain',
          summary: event.summary,
        });
        break;
      }
      case 'repair.started':
        projection.status = 'running';
        projection.repairs.push({
          round: Number(event.metadata.round),
          reason: optionalString(event.metadata.reason),
        });
        // A repair round is a new attempt: the outcome of the round before is no longer current.
        projection.failure = undefined;
        projection.verification = undefined;
        projection.review = undefined;
        projection.criteria = undefined;
        break;
      case 'repair.completed': {
        const round = projection.repairs.find((item) => item.round === event.metadata.round);
        if (round) round.outcome = optionalString(event.metadata.outcome);
        break;
      }
      case 'run.completed':
        projection.status = 'completed';
        projection.currentStage = 'run';
        break;
      case 'run.suspended':
        projection.status = 'suspended';
        break;
      case 'run.resumed':
        projection.status = 'running';
        projection.currentStage = 'run';
        // A retry starts a new attempt: the failure of the earlier one is no longer current.
        projection.failure = undefined;
        projection.verification = undefined;
        projection.criteria = undefined;
        break;
      default:
        if (event.type.startsWith('workspace.')) {
          const workspaceId = optionalString(event.metadata.id) ?? projection.workspaceId;
          projection.workspace = {
            id: workspaceId,
            state: optionalString(event.metadata.state),
            path: optionalString(event.metadata.path),
          };
          projection.workspaceId = workspaceId;
        }
    }
  }
  projection.stages = [...stages.values()];
  // Without any usage record, tokens and cost are unknown, never zero.
  if (!usageRecorded) projection.usage = emptyUsage();
  return projection;
}

export function explainFactoryRun(events: FactoryRunEvent[]): string {
  const projection = projectFactoryRun(events);
  const lines = [
    `Run ${projection.runId} is ${projection.status}.`,
    projection.currentStage ? `Current stage: ${projection.currentStage}.` : undefined,
    projection.repository && projection.issueNumber
      ? `Issue: ${projection.repository}#${projection.issueNumber}.`
      : undefined,
    projection.branch ? `Branch: ${projection.branch}.` : undefined,
    projection.workspaceId ? `Workspace: ${projection.workspaceId}.` : undefined,
  ].filter((line): line is string => Boolean(line));
  const lastGate = projection.gates.at(-1);
  if (lastGate) {
    const reason = lastGate.reason ? ` ${lastGate.reason}` : '';
    lines.push(
      `Last gate (${lastGate.boundary ?? 'unknown'}): ${lastGate.allowed ? 'allowed' : 'blocked'}.${reason}`,
    );
    if (lastGate.policyVersion) lines.push(`Policy version: ${lastGate.policyVersion}.`);
    if (lastGate.effectiveLevel)
      lines.push(`Effective autonomy level: ${lastGate.effectiveLevel}.`);
  }
  if (projection.verification) {
    lines.push(`Verification: ${projection.verification.passed ? 'passed' : 'failed'}.`);
  }
  if (projection.review) {
    lines.push(`Review: ${projection.review.summary}`);
    for (const finding of projection.review.unresolvedFindings) {
      // Model-written text must not start a line that looks like a recorded gate or event.
      lines.push(`Review finding: ${finding.replace(/\s+/g, ' ')}`);
    }
  }
  if (projection.criteria) {
    lines.push(`Acceptance criteria: ${summarizeCriteria(projection.criteria)}`);
    for (const criterion of projection.criteria) {
      // Planner-written text must not start a line that looks like a recorded gate or event.
      lines.push(
        `Criterion ${criterion.number} ${criterion.status}: ${oneLine(criterion.description)}`,
      );
      for (const evidence of criterion.evidence) lines.push(`  Evidence: ${oneLine(evidence)}`);
    }
  }
  for (const repair of projection.repairs) {
    lines.push(
      `Repair round ${repair.round}${repair.reason ? ` (${repair.reason})` : ''}: ${repair.outcome ?? 'running'}.`,
    );
  }
  if (projection.publication) lines.push(`Publication: ${projection.publication.summary}`);
  for (const effect of projection.effects) {
    lines.push(`Effect ${effect.kind}: ${effect.status}. ${effect.summary}`);
  }
  if (projection.failure) lines.push(`Failure: ${projection.failure}`);
  const usage = formatUsage(projection.usage);
  if (usage) lines.push(`Usage: ${usage}`);
  return lines.join('\n');
}

export function workspaceEventsToLog(log: FactoryEventLog): {
  emit(event: FactoryWorkspaceEvent): Promise<void>;
} {
  return {
    async emit(event) {
      await log.append({
        runId: event.runId,
        stage: 'implementer',
        type: event.type,
        timestamp: event.timestamp,
        attempt: Number(event.metadata.attempt) || 1,
        summary: event.summary,
        metadata: { ...event.metadata, id: event.workspaceId },
      });
    },
  };
}

export function unknownUsage(fields: string[]): FactoryUsage {
  return { unknown: [...fields] };
}

const FORBIDDEN_METADATA_KEYS = [
  'chainOfThought',
  'chain-of-thought',
  'transcript',
  'scratch',
  'implementerScratch',
];

export function eventsForRunTransition(
  previous: FactoryRun | undefined,
  next: FactoryRun,
): FactoryEventInput[] {
  const now = next.updatedAt;
  const previousAttempt = Math.max(1, ...(previous?.events ?? []).map((event) => event.attempt));
  const resumedPlanning = previous?.state === 'planning' && next.state === 'planning';
  const repaired = (next.repair?.round ?? 0) > (previous?.repair?.round ?? 0);
  const retried = !repaired && previous?.state === 'failed' && next.state !== 'failed';
  const answered = previous?.state === 'needs-input' && next.state === 'queued';
  const attempt = resumedPlanning || retried || repaired ? previousAttempt + 1 : previousAttempt;
  const base = {
    runId: next.id,
    timestamp: now,
    attempt,
    metadata: identifiers(next),
    policyVersion: next.capabilities?.policyVersion ?? next.autonomy?.policyVersion,
  };
  const events: FactoryEventInput[] = [];
  if (!previous) {
    events.push({
      ...base,
      stage: 'run',
      type: 'run.started',
      summary: `Factory run started for ${next.task.repository}#${next.task.issueNumber}.`,
    });
  }
  const from = previous?.state;
  const to = next.state;
  if (resumedPlanning) {
    events.push({
      ...base,
      stage: 'run',
      type: 'run.resumed',
      summary: 'Factory run resumed after the planning lease expired.',
    });
    events.push(started(base, 'planner', 'Planning resumed.'));
  } else if (repaired && next.repair) {
    events.push({
      ...base,
      stage: 'implementer',
      type: 'repair.started',
      summary: `Repair round ${next.repair.round} started after the ${next.repair.reason} failed.`,
      metadata: {
        ...base.metadata,
        round: next.repair.round,
        reason: next.repair.reason,
        runAttempt: factoryRunAttempt(next),
        findings: next.repair.findings,
        failedChecks: next.repair.failedChecks.map(({ command, exitCode }) => ({
          command,
          exitCode,
        })),
      },
    });
  } else if (answered) {
    // The answer is one human intervention; #183 counts `operator.intervened` by `kind`.
    events.push({
      ...base,
      stage: 'run',
      type: 'operator.intervened',
      summary: 'A person answered the factory question on the issue.',
      metadata: { ...base.metadata, kind: 'clarification' },
    });
    events.push({
      ...base,
      stage: 'run',
      type: 'run.resumed',
      summary: 'Factory run resumed after a person answered on the issue.',
    });
  } else if (retried) {
    events.push({
      ...base,
      stage: 'run',
      type: 'run.resumed',
      summary: `Factory run attempt ${factoryRunAttempt(next)} started after a failed attempt.`,
      metadata: { ...base.metadata, runAttempt: factoryRunAttempt(next) },
    });
  } else if (from !== to) {
    events.push(...stageEvents(base, from, to, next));
  } else if (to === 'failed' && previous?.failure !== next.failure) {
    // The repair limit replaced the check failure with the reason the run stopped.
    events.push(failed(base, 'verifier', next.failure ?? 'Factory run stopped.'));
  }
  if (!previous?.review && next.review) {
    events.push({
      ...base,
      stage: 'reviewer',
      type: 'review.completed',
      summary: next.review.summary,
      metadata: {
        ...base.metadata,
        readyForHumanReview: next.review.readyForHumanReview,
        unresolvedFindings: next.review.unresolvedFindings,
        ...criteriaMetadata(next),
      },
    });
  }
  const decisions = next.criterionDecisions ?? [];
  for (const decision of decisions.slice(previous?.criterionDecisions?.length ?? 0)) {
    // Review, like a final approval: ADR 0025 metrics do not count this kind as an intervention.
    events.push({
      ...base,
      stage: 'reviewer',
      type: 'operator.intervened',
      summary: `${decision.by} marked an acceptance criterion ${decision.decision}.`,
      metadata: {
        ...base.metadata,
        kind: 'criterion-review',
        criterion: decision.criterion,
        decision: decision.decision,
        by: decision.by,
        note: decision.note,
        candidateSha: decision.candidateSha,
        ...criteriaMetadata(next),
      },
    });
  }
  // A repair round ends when its review is recorded or its check fails.
  if (
    next.repair &&
    ((!previous?.review && next.review) || (from === 'verifying' && to === 'failed'))
  ) {
    const outcome = next.review
      ? next.review.readyForHumanReview
        ? 'review-ready'
        : 'changes-requested'
      : 'check-failed';
    events.push({
      ...base,
      stage: next.review ? 'reviewer' : 'verifier',
      type: 'repair.completed',
      summary: `Repair round ${next.repair.round} ended: ${outcome}.`,
      metadata: { ...base.metadata, round: next.repair.round, outcome },
    });
  }
  for (const effect of next.effects ?? []) {
    const before = previous?.effects?.find((item) => sameFactoryEffect(item, effect));
    if (before?.status === effect.status) continue;
    const target = `${effect.branch}${effect.commitSha ? ` at ${effect.commitSha}` : ''}`;
    events.push({
      ...base,
      stage: effect.kind === 'draft-pr' ? 'publisher' : 'implementer',
      type: effect.status === 'confirmed' ? 'effect.confirmed' : 'effect.intended',
      summary:
        effect.status === 'confirmed'
          ? `Confirmed ${effect.kind} to ${target}${effect.prNumber ? ` as PR #${effect.prNumber}` : ''}.`
          : `Journaled ${effect.kind} to ${target} before the remote call.`,
      // The run's identifiers win: a `delete-branch` targets an earlier attempt's branch.
      metadata: { ...effect, ...base.metadata, effectBranch: effect.branch },
    });
  }
  const previousGates = previous?.autonomy?.gateDecisions ?? [];
  for (const decision of next.autonomy?.gateDecisions ?? []) {
    const seen = previousGates.find(
      (item) =>
        item.boundary === decision.boundary &&
        item.allowed === decision.allowed &&
        item.reason === decision.reason,
    );
    if (seen) continue;
    events.push({
      ...base,
      stage: decision.boundary === 'publication' ? 'publisher' : 'implementer',
      type: 'gate.evaluated',
      summary: decision.reason,
      metadata: {
        ...base.metadata,
        boundary: decision.boundary,
        allowed: decision.allowed,
        manualConfirmation: decision.manualConfirmation,
        reason: decision.reason,
        policyVersion: next.autonomy?.policyVersion,
        effectiveLevel: next.autonomy?.effectiveLevel,
      },
      policyVersion: next.autonomy?.policyVersion,
    });
  }
  return events.map((event) => ({ ...event, metadata: sanitizeMetadata(event.metadata) }));
}

function stageEvents(
  base: Omit<FactoryEventInput, 'type' | 'summary' | 'stage'>,
  from: FactoryRun['state'] | undefined,
  to: FactoryRun['state'],
  next: FactoryRun,
): FactoryEventInput[] {
  switch (`${from ?? ''}->${to}`) {
    case '->queued':
    case 'queued->queued':
      return [];
    case 'queued->classified':
      return [completed(base, 'classifier', 'Classification complete.')];
    case 'queued->needs-input':
      return [failed(base, 'classifier', next.failure ?? 'Issue needs input before planning.')];
    case 'classified->planning':
      return [started(base, 'planner', 'Planning started.')];
    case 'planning->planned':
    case 'classified->planned':
      return [completed(base, 'planner', next.plan?.summary ?? 'Plan recorded.')];
    case 'planned->implementing':
      return [started(base, 'implementer', 'Implementation started.')];
    case 'implementing->failed':
      return [failed(base, 'implementer', next.failure ?? 'Implementation failed.')];
    case 'reviewing->failed':
      return [failed(base, 'reviewer', next.failure ?? 'Review stopped the run.')];
    case 'pr-created->failed': {
      const event = failed(base, 'publisher', next.failure ?? 'GitHub checks stopped the run.');
      event.metadata = { ...event.metadata, ...githubChecksMetadata(next) };
      return [event];
    }
    case 'verifying->failed':
      if (!next.implementation?.commands.length) {
        return [failed(base, 'verifier', next.failure ?? 'Verification stopped.')];
      }
      return verificationFailed(base, next);
    case 'implementing->verifying':
      return [
        completed(base, 'implementer', 'Implementation recorded.'),
        started(base, 'verifier', 'Verification started.'),
      ];
    case 'verifying->reviewing':
      return [
        {
          ...base,
          stage: 'verifier',
          type: 'verification.completed',
          summary: 'Verification passed.',
          metadata: { ...base.metadata, passed: true, commands: next.implementation?.commands },
        },
        completed(base, 'verifier', 'Verification passed.'),
        started(base, 'reviewer', 'Independent review started.'),
      ];
    case 'reviewing->pr-created':
      return [
        {
          ...base,
          stage: 'publisher',
          type: 'publication.completed',
          summary: `Draft PR #${next.prNumber} created.`,
          metadata: { ...base.metadata, prNumber: next.prNumber, draft: true },
        },
      ];
    case 'pr-created->completed':
    case 'reviewing->completed':
      return [
        {
          ...base,
          stage: 'run',
          type: 'run.completed',
          summary:
            next.implementation?.githubChecks?.outcome === 'pass'
              ? `GitHub checks passed on ${next.implementation.githubChecks.headSha.slice(0, 12)}. Factory run completed without merge or approval.`
              : 'Factory run completed without merge or approval.',
          metadata: { ...base.metadata, ...criteriaMetadata(next), ...githubChecksMetadata(next) },
        },
      ];
    default:
      return [];
  }
}

function verificationFailed(
  base: Omit<FactoryEventInput, 'type' | 'summary' | 'stage'>,
  next: FactoryRun,
): FactoryEventInput[] {
  return [
    {
      ...base,
      stage: 'verifier',
      type: 'verification.completed',
      summary: next.failure ?? 'Verification failed.',
      metadata: { ...base.metadata, passed: false, commands: next.implementation?.commands },
    },
    failed(base, 'verifier', next.failure ?? 'Verification failed.'),
  ];
}

function started(
  base: Omit<FactoryEventInput, 'type' | 'summary' | 'stage'>,
  stage: FactoryStage,
  summary: string,
): FactoryEventInput {
  return { ...base, stage, type: 'stage.started', summary };
}

function completed(
  base: Omit<FactoryEventInput, 'type' | 'summary' | 'stage'>,
  stage: FactoryStage,
  summary: string,
): FactoryEventInput {
  return { ...base, stage, type: 'stage.completed', summary };
}

function failed(
  base: Omit<FactoryEventInput, 'type' | 'summary' | 'stage'>,
  stage: FactoryStage,
  summary: string,
): FactoryEventInput {
  return {
    ...base,
    stage,
    type: 'stage.failed',
    summary,
    metadata: { ...base.metadata, failure: summary },
  };
}

function criteriaMetadata(run: FactoryRun): { criteria: CriterionEvidence[]; verified: boolean } {
  const criteria = criterionEvidence(run);
  return { criteria, verified: criteriaVerified(criteria) };
}

/** The GitHub checks outcome (ADR 0029), which ends "time to PR" in metrics (ADR 0040). */
function githubChecksMetadata(run: FactoryRun): {
  githubChecks?: GitHubCheckObservation['outcome'];
} {
  const outcome = run.implementation?.githubChecks?.outcome;
  return outcome ? { githubChecks: outcome } : {};
}

function readCriterion(value: unknown, index: number): CriterionEvidence {
  const item = (value ?? {}) as Record<string, unknown>;
  const status = item.status === 'passed' || item.status === 'failed' ? item.status : 'unverified';
  return {
    number: optionalNumber(item.number) ?? index + 1,
    description: String(item.description ?? ''),
    status,
    evidence: Array.isArray(item.evidence) ? item.evidence.map(String) : [],
  };
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

function identifiers(run: FactoryRun): Record<string, unknown> {
  return {
    repository: run.task.repository,
    issueNumber: run.task.issueNumber,
    title: run.task.title,
    branch: run.branch,
    workspaceId: run.implementation?.workspaceId,
  };
}

function sanitizeMetadata(metadata: Record<string, unknown>): Record<string, unknown> {
  const sanitized: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(metadata)) {
    const normalizedKey = key.toLowerCase().replaceAll(/[^a-z]/g, '');
    if (
      FORBIDDEN_METADATA_KEYS.some(
        (forbidden) => forbidden.toLowerCase().replaceAll(/[^a-z]/g, '') === normalizedKey,
      )
    )
      continue;
    sanitized[key] = sanitizeMetadataValue(value);
  }
  return sanitized;
}

function sanitizeMetadataValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((item) => sanitizeMetadataValue(item));
  if (value && typeof value === 'object') {
    return sanitizeMetadata(value as Record<string, unknown>);
  }
  return value;
}

export function appendFactoryEvents(
  current: FactoryRunEvent[],
  inputs: FactoryEventInput[],
): FactoryRunEvent[] {
  let events = current;
  for (const input of inputs) events = ingestEvent(events, input).events;
  return events;
}

function ingestEvent(
  current: FactoryRunEvent[],
  event: FactoryEventInput,
): { events: FactoryRunEvent[]; event: FactoryRunEvent } {
  const nextSequence = (current.at(-1)?.sequence ?? 0) + 1;
  const sequence = event.sequence ?? nextSequence;
  const recorded: FactoryRunEvent = parseFactoryRunEvent({
    ...event,
    sequence,
    metadata: sanitizeMetadata(event.metadata ?? {}),
  });
  const existing = current.find((item) => item.sequence === sequence);
  if (existing) {
    if (sameEvent(existing, recorded)) return { events: current, event: existing };
    throw new Error(
      `Factory event ${event.runId}#${sequence} already exists with different payload.`,
    );
  }
  if (sequence !== nextSequence) {
    throw new Error(
      `Factory event ${event.runId} must use sequence ${nextSequence}, received ${sequence}.`,
    );
  }
  const events = [...current, recorded];
  return { events, event: recorded };
}

function sameEvent(left: FactoryRunEvent, right: FactoryRunEvent): boolean {
  return JSON.stringify(canonicalEvent(left)) === JSON.stringify(canonicalEvent(right));
}

function canonicalEvent(event: FactoryRunEvent): unknown {
  return {
    runId: event.runId,
    sequence: event.sequence,
    stage: event.stage ?? null,
    type: event.type,
    timestamp: event.timestamp,
    attempt: event.attempt,
    summary: event.summary,
    metadata: event.metadata,
    policyVersion: event.policyVersion ?? null,
  };
}

export function compareEvents(left: FactoryRunEvent, right: FactoryRunEvent): number {
  if (left.runId === right.runId) return left.sequence - right.sequence;
  return left.runId.localeCompare(right.runId) || left.timestamp - right.timestamp;
}

function upsertStage(
  stages: Map<string, FactoryStageProjection>,
  event: FactoryRunEvent,
  status: FactoryStageProjection['status'],
): void {
  const stage = event.stage ?? 'run';
  const key = `${stage}:${event.attempt}`;
  const current = stages.get(key) ?? { stage, status, attempt: event.attempt };
  if (status === 'started') current.startedAt = event.timestamp;
  if (status === 'completed' || status === 'failed') {
    current.endedAt = event.timestamp;
    if (current.startedAt !== undefined) current.durationMs = event.timestamp - current.startedAt;
  }
  current.status = status;
  stages.set(key, current);
}

function mergeIdentifiers(
  projection: FactoryRunProjection,
  metadata: Record<string, unknown>,
): void {
  projection.repository = optionalString(metadata.repository) ?? projection.repository;
  projection.issueNumber = optionalNumber(metadata.issueNumber) ?? projection.issueNumber;
  projection.title = optionalString(metadata.title) ?? projection.title;
  projection.branch = optionalString(metadata.branch) ?? projection.branch;
  projection.workspaceId = optionalString(metadata.workspaceId) ?? projection.workspaceId;
}

/** Each event holds the usage of the work it closes, so the run total is a sum. */
function mergeUsage(usage: FactoryUsage, value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const incoming = value as FactoryUsage;
  if (incoming.model) usage.model = incoming.model;
  for (const key of ['inputTokens', 'outputTokens', 'cacheTokens', 'durationMs', 'cost'] as const) {
    if (typeof incoming[key] === 'number') usage[key] = (usage[key] ?? 0) + incoming[key];
  }
  if (typeof incoming.inspectionBudgetUsed === 'number') {
    usage.inspectionBudgetUsed = incoming.inspectionBudgetUsed;
  }
  if (Array.isArray(incoming.unknown)) {
    usage.unknown = [...new Set([...usage.unknown, ...incoming.unknown.map(String)])];
  }
  return true;
}

function emptyUsage(): FactoryUsage {
  return { unknown: ['tokens', 'cost'] };
}

function formatUsage(usage: FactoryUsage): string | undefined {
  const known = [
    usage.model ? `model ${usage.model}` : undefined,
    usage.inputTokens !== undefined ? `${usage.inputTokens} input tokens` : undefined,
    usage.outputTokens !== undefined ? `${usage.outputTokens} output tokens` : undefined,
    usage.durationMs !== undefined ? `${usage.durationMs} ms` : undefined,
    usage.cost !== undefined ? `cost ${usage.cost}` : undefined,
  ].filter((item): item is string => Boolean(item));
  const unknown = usage.unknown.length > 0 ? `unknown: ${usage.unknown.join(', ')}` : undefined;
  const parts = [...known, unknown].filter((item): item is string => Boolean(item));
  return parts.length > 0 ? parts.join('; ') : undefined;
}

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function optionalNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function isVersionConflict(error: unknown): boolean {
  return error instanceof Error && error.message.includes('changed concurrently');
}
