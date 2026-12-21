import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { applyFactoryAutonomyEvent, decideFactoryAutonomyGate } from './autonomy.ts';
import type { FactoryCapabilityAudit } from './capabilities.ts';
import { criterionEvidence } from './criterion-evidence.ts';
import {
  describeObservation,
  githubChecksBlocker,
  githubFailedCheck,
  type GitHubCheckObservation,
} from './github-checks.ts';
import { appendFactoryEvents, eventsForRunTransition } from './events.ts';
import type { FactoryRunStore } from './store.ts';
import {
  factoryBranch,
  factoryRunAttempt,
  sameFactoryEffect,
  type FactoryRun,
  type FactoryRunAttempt,
  type FactoryTask,
  type ImplementationResult,
  type ImplementationPlan,
  type ReviewVerdict,
  type TaskClassification,
  type FactoryAutonomyAudit,
  type FactoryAutonomyBoundary,
  type FactoryAutonomyEvent,
  type FactoryAutonomyPolicy,
  type FactoryManualConfirmation,
  type FactoryRepairRequest,
  type FactoryRunEffect,
  type FactoryRunExecution,
} from './types.ts';

/** A lease reclaim would exceed the attempt limit; the run is now `failed`. */
export class FactoryAttemptLimitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FactoryAttemptLimitError';
  }
}

/** Another live process holds the implementation lease. Callers must not touch its workspace. */
export class FactoryLeaseHeldError extends Error {
  constructor(id: string, until: number) {
    super(
      `Factory run ${id} is being implemented by another process until ${new Date(until).toISOString()}.`,
    );
    this.name = 'FactoryLeaseHeldError';
  }
}

/** This process no longer holds the implementation lease; another attempt owns the run. */
export class FactoryLeaseLostError extends Error {
  constructor(id: string) {
    super(`Factory run ${id} lost its implementation lease to another process.`);
    this.name = 'FactoryLeaseLostError';
  }
}

/**
 * The journal or the remote shows a different result for an effect than this
 * run expects. Retrying could overwrite or duplicate it, so the run stops.
 */
export class FactoryEffectConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FactoryEffectConflictError';
  }
}

/** A push or draft PR belongs to the current attempt; a `delete-branch` names an earlier one. */
export type FactoryEffectIntent =
  | { kind: 'push' | 'draft-pr'; branch: string; commitSha?: string }
  | { kind: 'delete-branch'; branch: string; commitSha: string; runAttempt: number };

/** What `perform` or `reconcile` found on the remote. */
export type FactoryEffectResult = { prNumber?: number };

/** The remote calls of one journaled effect. */
export type FactoryEffectSteps = {
  /** Make the remote call and return its result. */
  perform(): Promise<FactoryEffectResult>;
  /**
   * Read the exact remote result: null when the effect did not happen. Throw
   * FactoryEffectConflictError when the remote has a result this run does not own.
   */
  reconcile(): Promise<FactoryEffectResult | null>;
};

/**
 * Trusted factory state boundary. It creates one run per issue and permits only
 * monotonic stage transitions, preventing duplicate deliveries from creating
 * another branch or PR.
 */
export class FactoryOrchestrator {
  /** Identifies this process as an implementation lease holder. */
  readonly holder: string;
  private readonly now: () => number;
  /** Total lease claims a run may use; unset means no limit (the local default). */
  private readonly maxAttempts: number | undefined;

  constructor(
    private readonly store: FactoryRunStore,
    options: { holder?: string; now?: () => number; maxAttempts?: number } = {},
  ) {
    this.holder = options.holder ?? randomUUID();
    this.now = options.now ?? Date.now;
    this.maxAttempts = options.maxAttempts;
  }

  /** Load the persisted run. Callers must not treat a stale snapshot as current. */
  async get(id: string): Promise<FactoryRun> {
    const run = await this.store.load(id);
    if (!run) throw new Error(`Factory run ${id} does not exist.`);
    return run;
  }

  async start(task: FactoryTask): Promise<{ run: FactoryRun; duplicate: boolean }> {
    const now = Date.now();
    const run: FactoryRun = {
      id: randomUUID(),
      task,
      state: 'queued',
      version: 1,
      updatedAt: now,
    };
    run.events = appendFactoryEvents([], eventsForRunTransition(undefined, run));
    const created = await this.store.createOrGet(run);
    return { run: created.run, duplicate: !created.created };
  }

  /**
   * Operator retry of a failed run (ADR 0021). The failed attempt moves to
   * `previousAttempts` with its outcome and autonomy events, and the next
   * attempt starts at `planned` with the same plan, a new branch, and a fresh
   * clone (the lease attempt, and so the workspace id, keeps counting). Autonomy
   * and capabilities are evaluated again. The effect journal keeps every entry.
   */
  async retry(id: string): Promise<FactoryRun> {
    const run = await this.requireState(id, ['failed'], []);
    const attempt = factoryRunAttempt(run);
    const previous: FactoryRunAttempt = {
      attempt,
      retriedAt: this.now(),
      failure: run.failure,
      branch: run.branch,
      implementation: run.implementation,
      review: run.review,
      autonomy: run.autonomy,
      autonomyEvents: run.autonomyEvents,
      implementationLease: run.implementationLease,
      execution: run.execution,
      repair: run.repair,
    };
    return this.save({
      ...run,
      state: 'planned',
      branch: factoryBranch(run.task.issueNumber, run.task.title, run.task.campaign, attempt + 1),
      previousAttempts: [...(run.previousAttempts ?? []), previous],
      failure: undefined,
      implementation: undefined,
      // A run stopped by the repair limit after review must be reviewed again.
      review: undefined,
      autonomy: undefined,
      autonomyEvents: undefined,
      capabilities: undefined,
      execution: undefined,
      // An operator retry starts a new repair budget.
      repair: undefined,
    });
  }

  /**
   * Start a repair round on the same run (ADR 0024). The round that failed its
   * check or review moves to `previousAttempts` with its outcome and `event`,
   * so later runs count it (ADR 0019). The next attempt starts at `planned` on
   * its own branch, under the same autonomy audit and lease rules, and the
   * implementer gets only `request` as new evidence.
   */
  async repair(
    id: string,
    request: FactoryRepairRequest,
    event: FactoryAutonomyEvent,
  ): Promise<FactoryRun> {
    const run = await this.requireState(id, ['failed', 'reviewing'], []);
    if (request.round !== (run.repair?.round ?? 0) + 1) {
      throw new Error(`Factory run ${id} cannot start repair round ${request.round}.`);
    }
    const attempt = factoryRunAttempt(run);
    const previous: FactoryRunAttempt = {
      attempt,
      retriedAt: this.now(),
      failure: run.failure,
      branch: run.branch,
      implementation: run.implementation,
      review: run.review,
      autonomy: run.autonomy,
      autonomyEvents: [...new Set([...(run.autonomyEvents ?? []), event])],
      implementationLease: run.implementationLease,
      execution: run.execution,
      repair: run.repair,
    };
    return this.save({
      ...run,
      state: 'planned',
      branch: factoryBranch(run.task.issueNumber, run.task.title, run.task.campaign, attempt + 1),
      previousAttempts: [...(run.previousAttempts ?? []), previous],
      repair: request,
      failure: undefined,
      implementation: undefined,
      review: undefined,
      autonomyEvents: undefined,
      execution: undefined,
    });
  }

  /** Stop the repair loop at its round or spend limit: the run fails and publishes nothing. */
  async stopRepair(id: string, reason: string): Promise<FactoryRun> {
    const run = await this.requireState(id, ['failed', 'reviewing'], []);
    if (run.state === 'failed' && run.failure === reason) return run;
    return this.save({ ...run, state: 'failed', failure: reason });
  }

  /**
   * Continue a `needs-input` run after a person answered by editing the issue
   * (goal fact F18). The same run goes back to `queued` with the new issue
   * text, so classification runs again and no second run or PR appears.
   */
  async answer(id: string, task: Pick<FactoryTask, 'title' | 'body'>): Promise<FactoryRun> {
    const run = await this.requireState(id, ['needs-input'], []);
    return this.save({
      ...run,
      task: { ...run.task, title: task.title, body: task.body },
      state: 'queued',
      classification: undefined,
    });
  }

  async history(repository: string, excludingRunId?: string): Promise<FactoryRun[]> {
    return (await this.store.listByRepository(repository)).filter(
      (run) => run.id !== excludingRunId,
    );
  }

  async recordAutonomyAudit(id: string, audit: FactoryAutonomyAudit): Promise<FactoryRun> {
    const run = await this.get(id);
    if (run.autonomy) return run;
    return this.save({ ...run, autonomy: audit });
  }

  async recordCapabilityAudit(id: string, audit: FactoryCapabilityAudit): Promise<FactoryRun> {
    const run = await this.get(id);
    // Persistent stores keep runs as JSON, which drops undefined fields. Record and compare
    // that form, so a redelivery matches the audit an earlier delivery saved.
    const recorded = JSON.parse(JSON.stringify(audit)) as FactoryCapabilityAudit;
    if (run.capabilities) {
      if (isDeepStrictEqual(run.capabilities, recorded)) return run;
      throw new Error(`Factory run ${id} already has a capability audit.`);
    }
    return this.save({ ...run, capabilities: recorded });
  }

  async recordAutonomyGate(
    id: string,
    boundary: FactoryAutonomyBoundary,
    decision: { allowed: boolean; manualConfirmation: boolean; reason: string },
  ): Promise<FactoryRun> {
    const run = await this.get(id);
    if (!run.autonomy) throw new Error(`Factory run ${id} has no autonomy audit.`);
    const existing = run.autonomy.gateDecisions.find((item) => item.boundary === boundary);
    // One-run confirmation remains valid on retry. Failure events revoke it through applyAutonomyEvent.
    if (existing?.allowed || (existing && !decision.allowed)) return run;
    const gateDecisions = run.autonomy.gateDecisions.filter((item) => item.boundary !== boundary);
    gateDecisions.push({ ...decision, boundary, decidedAt: Date.now() });
    return this.save({ ...run, autonomy: { ...run.autonomy, gateDecisions } });
  }

  async applyAutonomyEvent(
    id: string,
    event: FactoryAutonomyEvent,
    policy: FactoryAutonomyPolicy | undefined,
    confirmation: FactoryManualConfirmation | undefined,
    boundary?: FactoryAutonomyBoundary,
  ): Promise<FactoryRun> {
    const run = await this.get(id);
    if (!run.autonomy) throw new Error(`Factory run ${id} has no autonomy audit.`);
    if (run.autonomyEvents?.includes(event) && run.autonomy.evidence.events.includes(event)) {
      return run;
    }

    let autonomy = applyFactoryAutonomyEvent(run.autonomy, policy, event);
    if (boundary) {
      const decision = decideFactoryAutonomyGate(autonomy, boundary, confirmation);
      const existing = autonomy.gateDecisions.find((item) => item.boundary === boundary);
      const decidedAt =
        existing &&
        existing.allowed === decision.allowed &&
        existing.manualConfirmation === decision.manualConfirmation &&
        existing.reason === decision.reason
          ? existing.decidedAt
          : Date.now();
      autonomy = {
        ...autonomy,
        gateDecisions: [
          ...autonomy.gateDecisions.filter((item) => item.boundary !== boundary),
          { ...decision, boundary, decidedAt },
        ],
      };
    }
    return this.save({
      ...run,
      autonomy,
      autonomyEvents: [...new Set([...(run.autonomyEvents ?? []), event])],
    });
  }

  async classify(id: string, classification: TaskClassification): Promise<FactoryRun> {
    const run = await this.requireState(id, ['queued'], ['classified', 'needs-input']);
    if (run.state !== 'queued') return run;
    return this.save({
      ...run,
      classification,
      state: classification.actionable ? 'classified' : 'needs-input',
    });
  }

  /**
   * Atomically claims classified → planning. A live lease is not stolen.
   * An expired `planning` snapshot (dead worker / retried job) can be reclaimed.
   */
  async beginPlanning(id: string): Promise<{ run: FactoryRun; claimed: boolean }> {
    const run = await this.requireState(id, ['classified', 'planning'], ['planned']);
    if (run.state === 'planned') return { run, claimed: false };
    if (run.state === 'planning' && !planningLeaseExpired(run)) {
      return { run, claimed: false };
    }
    try {
      const saved = await this.save({
        ...run,
        state: 'planning',
        planningStartedAt: Date.now(),
      });
      return { run: saved, claimed: true };
    } catch (error) {
      if (!isVersionConflict(error)) throw error;
      const current = await this.get(id);
      if (current.state === 'planned') return { run: current, claimed: false };
      if (current.state === 'planning' && !planningLeaseExpired(current)) {
        return { run: current, claimed: false };
      }
      throw error;
    }
  }

  async plan(id: string, plan: ImplementationPlan): Promise<FactoryRun> {
    const run = await this.requireState(id, ['classified', 'planning'], ['planned']);
    if (run.state === 'planned') return run;
    return this.save({ ...run, plan, state: 'planned' });
  }

  /**
   * Claims planned → implementing with an exclusive lease. The holder may call
   * it again. Another process gets FactoryLeaseHeldError while the lease is
   * live; after expiry it reclaims the run with the next attempt number. A
   * reclaim beyond the attempt limit fails the run (FactoryAttemptLimitError).
   */
  async beginImplementation(id: string): Promise<FactoryRun> {
    const run = await this.requireState(id, ['planned', 'implementing'], []);
    return this.claimLease(run, 'implementing');
  }

  /**
   * Phase-boundary recovery of a run found in `verifying` after a restart.
   * Verification restarts from the committed tree, so only the lease moves.
   * The same holder, expiry, and attempt-limit rules as implementation apply.
   */
  async resumeVerification(id: string): Promise<FactoryRun> {
    const run = await this.requireState(id, ['verifying'], []);
    return this.claimLease(run, 'verifying');
  }

  private async claimLease(
    run: FactoryRun,
    state: 'implementing' | 'verifying',
  ): Promise<FactoryRun> {
    // The holder may call it again while its lease is live; after expiry it
    // claims a new attempt like any other process.
    if (
      run.implementationLease?.holder === this.holder &&
      run.state === state &&
      implementationLeaseLive(run, this.now())
    ) {
      return run;
    }
    this.assertImplementationLeaseFree(run);
    const attempt = (run.implementationLease?.attempt ?? 0) + 1;
    // The limit applies to each run attempt; lease attempts keep counting across retries.
    const earlierClaims = run.previousAttempts?.at(-1)?.implementationLease?.attempt ?? 0;
    if (this.maxAttempts !== undefined && attempt - earlierClaims > this.maxAttempts) {
      const failure = `Factory run ${run.id} reached its attempt limit (${this.maxAttempts}) in ${run.state}.`;
      await this.save({ ...run, state: 'failed', failure });
      throw new FactoryAttemptLimitError(failure);
    }
    try {
      return await this.save({
        ...run,
        state,
        branch:
          run.branch ??
          factoryBranch(
            run.task.issueNumber,
            run.task.title,
            run.task.campaign,
            factoryRunAttempt(run),
          ),
        implementationLease: { holder: this.holder, attempt, startedAt: this.now() },
      });
    } catch (error) {
      if (!isVersionConflict(error)) throw error;
      this.assertImplementationLeaseFree(await this.get(run.id));
      throw error;
    }
  }

  /** Record the executor environment of the current implementation attempt. Lease holder only. */
  async recordExecution(
    id: string,
    execution: Omit<FactoryRunExecution, 'attempt'>,
  ): Promise<FactoryRun> {
    const run = await this.requireState(id, ['implementing'], []);
    const lease = run.implementationLease;
    if (lease?.holder !== this.holder) {
      throw new Error(
        `Factory run ${id} cannot record execution without its implementation lease.`,
      );
    }
    const next: FactoryRunExecution = { ...execution, attempt: lease.attempt };
    if (isDeepStrictEqual(run.execution, next)) return run;
    return this.save({ ...run, execution: next });
  }

  /**
   * Extend the current lease at a phase boundary or during a long phase. Only
   * the holder of a live lease may renew; a process that lost the lease, or
   * let it expire, gets FactoryLeaseLostError. After expiry another process
   * may already treat the run as free, so the holder must stop.
   */
  async renewImplementationLease(id: string): Promise<FactoryRun> {
    const run = await this.requireState(id, ['implementing', 'verifying'], []);
    this.assertLeaseHolder(run);
    if (!run.implementationLease) return run;
    return this.save({
      ...run,
      implementationLease: { ...run.implementationLease, startedAt: this.now() },
    });
  }

  /**
   * Fence: a write of an implementation-stage result needs this process's live
   * lease. After expiry the run is free to reclaim, even before anyone does.
   */
  private assertLeaseHolder(run: FactoryRun): void {
    const lease = run.implementationLease;
    if (lease && (lease.holder !== this.holder || !implementationLeaseLive(run, this.now()))) {
      throw new FactoryLeaseLostError(run.id);
    }
  }

  private assertImplementationLeaseFree(run: FactoryRun): void {
    const lease = run.implementationLease;
    if (!lease || lease.holder === this.holder || !implementationLeaseLive(run, this.now())) return;
    throw new FactoryLeaseHeldError(run.id, lease.startedAt + IMPLEMENTATION_LEASE_MS);
  }

  async recordImplementation(
    id: string,
    implementation: ImplementationResult,
  ): Promise<FactoryRun> {
    const run = await this.requireState(id, ['implementing'], ['verifying']);
    // Fence before the idempotent return too: the caller pushes after this call.
    this.assertLeaseHolder(run);
    if (run.state === 'verifying') {
      if (isDeepStrictEqual(run.implementation, implementation)) return run;
      // The same commit may be verified again after a restart, with new results.
      if (
        run.implementation &&
        isDeepStrictEqual(committedPart(run.implementation), committedPart(implementation))
      ) {
        return this.save({ ...run, implementation });
      }
      throw new Error(`Factory run ${id} already has an implementation result.`);
    }
    if (!run.branch) throw new Error(`Factory run ${id} has no factory-owned branch.`);
    return this.save({ ...run, implementation, state: 'verifying' });
  }

  /**
   * Runs one remote effect through the run journal: an `uncertain` intent
   * before the call, then `confirmed` with the remote result. After a failed
   * call, and on a replay of an `uncertain` intent, `reconcile` reads the exact
   * remote result before any retry. A confirmed effect is not run again.
   * A push needs this process's live lease (FactoryLeaseLostError otherwise).
   */
  async runEffect(
    id: string,
    intent: FactoryEffectIntent,
    steps: FactoryEffectSteps,
  ): Promise<FactoryEffectResult> {
    const { effect, replay } = await this.recordEffectIntent(id, intent);
    const key = { kind: effect.kind, runAttempt: effect.runAttempt };
    if (effect.status === 'confirmed') return { prNumber: effect.prNumber };
    let result = replay ? await steps.reconcile() : null;
    if (!result) {
      try {
        result = await steps.perform();
      } catch (error) {
        // The call may have reached the remote before it failed.
        result = await steps.reconcile().catch((reconcileError: unknown) => {
          if (reconcileError instanceof FactoryEffectConflictError) throw reconcileError;
          throw error;
        });
        if (!result) throw error;
      }
    }
    await this.confirmEffect(id, key, result);
    return result;
  }

  /**
   * The journal key is the effect kind and the run attempt (ADR 0021). Within
   * one key, a journaled effect with a different branch or commit stops the run.
   */
  private async recordEffectIntent(
    id: string,
    intent: FactoryEffectIntent,
  ): Promise<{ effect: FactoryRunEffect; replay: boolean }> {
    const run = await this.requireState(id, [EFFECT_STATE[intent.kind]], []);
    if (intent.kind === 'push') this.assertLeaseHolder(run);
    const runAttempt = intent.kind === 'delete-branch' ? intent.runAttempt : factoryRunAttempt(run);
    if (!Number.isInteger(runAttempt) || runAttempt < 1 || runAttempt > factoryRunAttempt(run)) {
      throw new Error(`Factory run ${id} has no attempt ${runAttempt}.`);
    }
    if (intent.kind === 'delete-branch' && runAttempt === factoryRunAttempt(run)) {
      throw new Error(`Factory run ${id} may delete only the branch of an earlier attempt.`);
    }
    const existing = run.effects?.find((effect) =>
      sameFactoryEffect(effect, { kind: intent.kind, runAttempt }),
    );
    if (existing) {
      if (existing.branch !== intent.branch || existing.commitSha !== intent.commitSha) {
        throw new FactoryEffectConflictError(
          `Factory run ${id} already journaled a ${intent.kind} to ${existing.branch}${existing.commitSha ? ` at ${existing.commitSha}` : ''}.`,
        );
      }
      return { effect: existing, replay: true };
    }
    const effect: FactoryRunEffect = {
      kind: intent.kind,
      branch: intent.branch,
      ...(intent.commitSha ? { commitSha: intent.commitSha } : {}),
      attempt: run.implementationLease?.attempt ?? 1,
      runAttempt,
      status: 'uncertain',
    };
    await this.save({ ...run, effects: [...(run.effects ?? []), effect] });
    return { effect, replay: false };
  }

  private async confirmEffect(
    id: string,
    key: Pick<FactoryRunEffect, 'kind' | 'runAttempt'>,
    result: FactoryEffectResult,
  ): Promise<FactoryRun> {
    const run = await this.get(id);
    const { kind } = key;
    const effect = run.effects?.find((item) => sameFactoryEffect(item, key));
    if (!effect) throw new Error(`Factory run ${id} has no ${kind} intent to confirm.`);
    if (effect.status === 'confirmed') {
      if (effect.prNumber !== result.prNumber) {
        throw new FactoryEffectConflictError(
          `Factory run ${id} already confirmed its ${kind} as PR #${effect.prNumber}.`,
        );
      }
      return run;
    }
    const confirmed: FactoryRunEffect = {
      ...effect,
      ...(result.prNumber ? { prNumber: result.prNumber } : {}),
      status: 'confirmed',
    };
    return this.save({
      ...run,
      effects: run.effects!.map((item) => (sameFactoryEffect(item, key) ? confirmed : item)),
    });
  }

  async recordVerification(id: string, passed: boolean, failure?: string): Promise<FactoryRun> {
    const run = await this.requireState(id, ['verifying'], ['reviewing', 'failed']);
    const normalizedFailure = failure ?? 'Repository verification failed.';
    if (run.state !== 'verifying') {
      const matches =
        (run.state === 'reviewing' && passed) ||
        (run.state === 'failed' && !passed && run.failure === normalizedFailure);
      if (!matches) throw new Error(`Factory run ${id} already has a verification result.`);
      return run;
    }
    this.assertLeaseHolder(run);
    return this.save({
      ...run,
      state: passed ? 'reviewing' : 'failed',
      ...(passed ? {} : { failure: normalizedFailure }),
    });
  }

  async recordReview(id: string, review: ReviewVerdict): Promise<FactoryRun> {
    const run = await this.requireState(id, ['reviewing'], ['pr-created']);
    if (run.review) {
      if (!isDeepStrictEqual(run.review, review)) {
        throw new Error(`Factory run ${id} already has an independent review verdict.`);
      }
      return run;
    }
    if (run.state === 'pr-created') return run;
    return this.save({ ...run, review });
  }

  /**
   * Record an audited operator decision on one acceptance criterion
   * (ADR 0030) on a completed run. It binds to the current candidate, so a later candidate makes
   * it stale. A person may fail any criterion or pass one that trusted
   * evidence leaves unverified, but cannot pass over a failed check.
   */
  async decideCriterion(
    id: string,
    input: { number: number; decision: 'passed' | 'failed'; by: string; note: string },
  ): Promise<FactoryRun> {
    // Only a completed run: the factory job no longer writes it, so this second writer cannot race it.
    const run = await this.requireState(id, ['completed'], []);
    const candidateSha = run.implementation?.commitSha;
    if (!candidateSha) throw new Error(`Factory run ${id} has no candidate to decide on.`);
    const criterion = criterionEvidence(run).find((item) => item.number === input.number);
    if (!criterion) {
      throw new Error(`Factory run ${id} has no acceptance criterion ${input.number}.`);
    }
    const note = input.note.trim();
    const by = input.by.trim();
    if (!note || !by) throw new Error('A criterion decision needs a reviewer and a note.');
    if (input.decision === 'passed' && criterion.status === 'failed') {
      throw new Error(
        `Acceptance criterion ${input.number} has failed trusted evidence; a manual decision cannot pass it.`,
      );
    }
    return this.save({
      ...run,
      criterionDecisions: [
        ...(run.criterionDecisions ?? []),
        {
          criterion: criterion.description,
          candidateSha,
          decision: input.decision,
          by,
          note,
          decidedAt: this.now(),
        },
      ],
    });
  }

  async recordDraftPr(id: string, prNumber: number): Promise<FactoryRun> {
    if (!Number.isInteger(prNumber) || prNumber <= 0) {
      throw new Error('Draft PR number must be a positive integer.');
    }
    const run = await this.requireState(id, ['reviewing'], ['pr-created']);
    if (run.state === 'pr-created') {
      if (run.prNumber !== prNumber) {
        throw new Error(`Factory run ${id} already owns draft PR #${run.prNumber}.`);
      }
      return run;
    }
    if (!run.review) throw new Error(`Factory run ${id} must be independently reviewed first.`);
    return this.save({ ...run, prNumber, state: 'pr-created' });
  }

  /**
   * Record the GitHub checks observed on the draft PR head (ADR 0029). A pass
   * keeps the run at `pr-created` for `complete`. Any other outcome fails the
   * run; a failed, missing, or timed-out check becomes repair evidence.
   */
  async recordGitHubChecks(id: string, observation: GitHubCheckObservation): Promise<FactoryRun> {
    const run = await this.requireState(id, ['pr-created'], ['completed', 'failed']);
    if (run.state !== 'pr-created') return run;
    const implementation = run.implementation!;
    if (observation.prNumber !== run.prNumber || observation.headSha !== implementation.commitSha) {
      throw new Error(
        `Factory run ${id} cannot record GitHub checks of PR #${observation.prNumber} at ${observation.headSha}.`,
      );
    }
    const failure = describeObservation(observation);
    const repairable = failure !== undefined && observation.outcome !== 'moved';
    return this.save({
      ...run,
      implementation: {
        ...implementation,
        githubChecks: observation,
        ...(repairable ? { failedCheck: githubFailedCheck(observation) } : {}),
      },
      ...(failure === undefined ? {} : { state: 'failed', failure }),
    });
  }

  /** Human-ready: the draft PR exists and its configured GitHub checks passed on the candidate. */
  async complete(id: string): Promise<FactoryRun> {
    const run = await this.requireState(id, ['pr-created'], ['completed']);
    if (run.state === 'completed') return run;
    const blocker = githubChecksBlocker(run);
    if (blocker) throw new Error(`Factory run ${id} cannot complete: ${blocker}`);
    return this.save({ ...run, state: 'completed' });
  }

  private async requireState(
    id: string,
    expected: FactoryRun['state'][],
    completed: FactoryRun['state'][],
  ): Promise<FactoryRun> {
    const run = await this.store.load(id);
    if (!run) throw new Error(`Factory run ${id} does not exist.`);
    if (!expected.includes(run.state) && !completed.includes(run.state)) {
      throw new Error(`Factory run ${id} is ${run.state}; expected ${expected.join(' or ')}.`);
    }
    return run;
  }

  private async save(run: FactoryRun): Promise<FactoryRun> {
    const previous = await this.store.load(run.id);
    if (!previous) throw new Error(`Factory run ${run.id} does not exist.`);
    const next = { ...run, version: run.version + 1, updatedAt: Date.now() };
    next.events = appendFactoryEvents(
      previous.events ?? [],
      eventsForRunTransition(previous, next),
    );
    await this.store.save(next, run.version);
    return next;
  }
}

/** The run state in which each effect happens. */
const EFFECT_STATE: Record<FactoryRunEffect['kind'], FactoryRun['state']> = {
  push: 'verifying',
  'draft-pr': 'reviewing',
  'delete-branch': 'pr-created',
};

/**
 * How long an `implementing` claim is exclusive. It exceeds the implementer's
 * 20-minute timeout, so a live attempt is never taken over.
 */
export const IMPLEMENTATION_LEASE_MS = 30 * 60_000;

/**
 * True while a process holds the lease of a run in `implementing` or
 * `verifying`. Only such runs may own executor resources at startup.
 */
export function implementationLeaseLive(run: FactoryRun, now = Date.now()): boolean {
  if (run.state !== 'implementing' && run.state !== 'verifying') return false;
  const lease = run.implementationLease;
  return lease !== undefined && now < lease.startedAt + IMPLEMENTATION_LEASE_MS;
}

/** How long a `planning` claim is exclusive before a retried worker may take over. */
export const PLANNING_LEASE_MS = 15 * 60_000;

export function planningLeaseExpired(run: FactoryRun, now = Date.now()): boolean {
  if (run.state !== 'planning') return false;
  const startedAt = run.planningStartedAt ?? 0;
  return now - startedAt >= PLANNING_LEASE_MS;
}

/** The part of an implementation result that a new verification cannot change. */
function committedPart(implementation: ImplementationResult): Partial<ImplementationResult> {
  return {
    workspaceId: implementation.workspaceId,
    commitSha: implementation.commitSha,
    changedFiles: implementation.changedFiles,
    costUsd: implementation.costUsd,
  };
}

function isVersionConflict(error: unknown): boolean {
  return error instanceof Error && error.message.includes('changed concurrently');
}
