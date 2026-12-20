import { stageCapabilitiesFromAudit, type NetworkCapability } from './capabilities.ts';
import {
  assertContextSource,
  assertRepositoryPathsUnrestricted,
  assertRepositoryRead,
  assertRepositoryWrite,
  assertToolAllowed,
  bindGitMutator,
  bindVerifier,
} from './capability-guard.ts';
import { CandidateRestoreError, type CandidateArtifact } from './candidate-artifact.ts';
import type { FactoryGitWorkspace } from './git.ts';
import {
  FactoryAttemptLimitError,
  FactoryEffectConflictError,
  FactoryLeaseHeldError,
  FactoryLeaseLostError,
  type FactoryOrchestrator,
} from './orchestrator.ts';
import {
  FactoryWorkspaceBaseMovedError,
  FactoryWorkspaceFencedError,
  workspaceIdFor,
} from './workspace-lifecycle.ts';
import type {
  FactoryRepairRequest,
  FactoryRun,
  FactoryRunExecution,
  FactoryTask,
  ImplementationPlan,
} from './types.ts';
import { failedCheckEvidence } from './repair.ts';
import type { VerificationCommandResult } from './verification.ts';
import { assertFactoryAutonomyGate } from './autonomy.ts';
import {
  buildCheckEvidence,
  checkEvidenceBlocker,
  missingMandatoryChecks,
  unpinnedCheckPolicy,
  type PinnedCheckPolicy,
} from './trusted-checks.ts';

export type FactoryImplementerInput = {
  task: FactoryTask;
  plan: ImplementationPlan;
  workspace: FactoryGitWorkspace;
  repositoryInstincts?: string;
  /** Findings and failed-check output of the round before, in a repair round (ADR 0024). */
  repair?: FactoryRepairRequest;
  /** Records where this attempt runs (executor, VM, base SHA) in the run store. */
  recordExecution?: (execution: Omit<FactoryRunExecution, 'attempt'>) => Promise<void>;
  /** Reports the spend of this attempt; the repair spend limit needs it. */
  reportUsage?: (usage: FactoryImplementerUsage) => void;
};

/**
 * Usage of one part of an implementation attempt. A report without a valid
 * cost makes the cost of the whole attempt unknown, so a spend limit stops.
 */
export type FactoryImplementerUsage = {
  costUsd?: number;
  inputTokens?: number;
  outputTokens?: number;
};

export type FactoryImplementer = {
  implement(input: FactoryImplementerInput): Promise<void>;
  /** Delete every executor resource of a run that stopped for good. Idempotent. */
  abandon?(runId: string): Promise<void>;
};

/**
 * `fence` is the caller's lease attempt, used as a fencing token. A workspace
 * that has seen a higher fence refuses a lower one, so a process that lost
 * its lease cannot change the state of a workspace a newer attempt uses.
 */
export type FactoryGitMutator = {
  createWorkspace(
    id: string,
    branch: string,
    baseRef?: string,
    fence?: number,
  ): Promise<FactoryGitWorkspace>;
  commit(
    workspace: FactoryGitWorkspace,
    message: string,
  ): Promise<{ commitSha: string; changedFiles: string[] }>;
  push(workspace: FactoryGitWorkspace, commitSha: string): Promise<void>;
  isPristine(workspace: FactoryGitWorkspace, commitSha: string): Promise<boolean>;
  /** The commit of the workspace branch on the remote, or null when the branch is absent. */
  remoteBranchSha(workspace: FactoryGitWorkspace): Promise<string | null>;
  complete?(id: string, fence?: number): Promise<void>;
  fail?(id: string, fence?: number): Promise<void>;
  /** Save the committed candidate for restore on another worker (ADR 0034). */
  saveCandidate?(
    workspace: FactoryGitWorkspace,
    candidateSha: string,
    fence?: number,
  ): Promise<CandidateArtifact | undefined>;
  /** Make the workspace hold the saved candidate, or fail closed. */
  restoreCandidate?(
    workspace: FactoryGitWorkspace,
    artifact: CandidateArtifact,
    fence?: number,
  ): Promise<void>;
};

/** Removes remote branches of earlier attempts after publication (ADR 0037). */
export type FactoryBranchCleaner = {
  /** The commit at the head of the remote branch, or null when it does not exist. */
  branchHead(branch: string): Promise<string | null>;
  /** Delete the remote branch only while it still points at `expectedSha`. */
  deleteBranch(branch: string, expectedSha: string): Promise<void>;
};

export type FactoryVerifier = {
  run(
    commands: string[],
    workspacePath: string,
    /**
     * `attempt` is the current lease attempt. A recovered run verifies the
     * recorded workspace of an earlier attempt, so executor resources are
     * keyed by this value, never by the workspace id.
     */
    options?: { network: NetworkCapability; attempt?: number },
  ): Promise<VerificationCommandResult[]>;
  /** Describes the backend, runtime, and limits; check evidence records its digest. */
  readonly environment?: string;
};

export type ControlledImplementationDependencies = {
  orchestrator: FactoryOrchestrator;
  git: FactoryGitMutator;
  implementer: FactoryImplementer;
  verifier: FactoryVerifier;
  baseRef?: string;
  commitMessage?: string;
  repositoryInstincts?: string;
  additionalVerificationCommands?: string[];
  /**
   * Reads the owner check policy at the workspace's pinned base. Production
   * wires `readPinnedCheckPolicy`; without it no check is mandatory.
   */
  checkPolicy?: (workspace: FactoryGitWorkspace) => Promise<PinnedCheckPolicy>;
};

/**
 * Runs the mutation stage through trusted workspace, Git, and verification
 * boundaries. Only structured command outcomes enter persisted factory state.
 */
export async function runControlledImplementation(
  plannedRun: FactoryRun,
  dependencies: ControlledImplementationDependencies,
): Promise<FactoryRun> {
  assertFactoryAutonomyGate(plannedRun, 'implementation');
  // The workspace this call allocated. On failure only it is failed: after a
  // lease expiry, the run's current workspace may belong to a newer attempt.
  const owned: OwnedWorkspace = {};
  try {
    if (plannedRun.state === 'verifying') {
      // Phase-boundary recovery: claim the run, then verify the committed tree again.
      const resumed = await dependencies.orchestrator.resumeVerification(plannedRun.id);
      return await resumeVerification(resumed, dependencies, owned);
    }
    return await implementAndVerify(plannedRun, dependencies, owned);
  } catch (error) {
    // The lease holder owns the workspace; a refused claim, or a process that
    // lost its lease or its workspace fence to a newer attempt, must not fail it.
    if (
      error instanceof FactoryLeaseHeldError ||
      error instanceof FactoryLeaseLostError ||
      error instanceof FactoryWorkspaceFencedError
    ) {
      throw error;
    }
    if (owned.id) {
      if (await ownsWorkspace(dependencies.orchestrator, plannedRun.id, owned)) {
        await markWorkspaceFailed(dependencies.git, owned.id, owned.attempt);
      }
    } else if (error instanceof FactoryAttemptLimitError) {
      // The run failed for good, so no newer attempt exists: fail the last one.
      const current = await dependencies.orchestrator.get(plannedRun.id).catch(() => plannedRun);
      await markWorkspaceFailed(
        dependencies.git,
        currentWorkspaceId(current),
        current.implementationLease?.attempt,
      );
    }
    if (error instanceof FactoryAttemptLimitError) {
      await dependencies.implementer.abandon?.(plannedRun.id);
    }
    throw error;
  }
}

/** `attempt` is the lease attempt that allocated the workspace `id`. */
type OwnedWorkspace = { id?: string; attempt?: number };

/**
 * A clone that is not the run's recorded workspace is exclusive to the attempt
 * that created it. Once recorded, a recovery may verify the same clone, so
 * this process fails it only after it renews its own lease attempt. A renewed
 * lease cannot be claimed for IMPLEMENTATION_LEASE_MS, which fences `git.fail`.
 */
async function ownsWorkspace(
  orchestrator: FactoryOrchestrator,
  runId: string,
  owned: OwnedWorkspace,
): Promise<boolean> {
  const run = await orchestrator.get(runId).catch(() => undefined);
  // Without the run, ownership is unknown: leave the workspace for its lease holder.
  if (!run) return false;
  if (run.implementation?.workspaceId !== owned.id) return true;
  try {
    const renewed = await orchestrator.renewImplementationLease(runId);
    return renewed.implementationLease?.attempt === owned.attempt;
  } catch {
    return false;
  }
}

/** How often a long verification extends the implementation lease. */
export const LEASE_HEARTBEAT_MS = 5 * 60_000;

async function implementAndVerify(
  plannedRun: FactoryRun,
  dependencies: ControlledImplementationDependencies,
  owned: OwnedWorkspace,
): Promise<FactoryRun> {
  const implementing = await dependencies.orchestrator.beginImplementation(plannedRun.id);
  if (!implementing.plan || !implementing.branch) {
    throw new Error(`Factory run ${implementing.id} is missing its plan or branch.`);
  }

  const implementerManifest = stageCapabilitiesFromAudit(implementing.capabilities, 'implementer');
  assertRepositoryRead(implementerManifest);
  assertRepositoryWrite(implementerManifest);
  assertRepositoryPathsUnrestricted(implementerManifest);
  for (const tool of ['list_files', 'read_file', 'write_file', 'search_code', 'bash']) {
    assertToolAllowed(implementerManifest, tool);
  }
  assertContextSource(implementerManifest, 'issue');
  assertContextSource(implementerManifest, 'approved-plan');
  if (dependencies.repositoryInstincts) {
    assertContextSource(implementerManifest, 'repository-instincts');
  }
  const git = bindGitMutator(dependencies.git, implementerManifest);
  // Each attempt gets a fresh clone (`<runId>-a<N>`); a dirty tree is never reused.
  owned.id = currentWorkspaceId(implementing);
  owned.attempt = implementing.implementationLease?.attempt;
  const workspace = await git.createWorkspace(
    owned.id,
    implementing.branch,
    dependencies.baseRef,
    owned.attempt,
  );
  // null: a report was negative or not finite, so the cost of this round is unknown.
  let costUsd: number | null | undefined;
  await dependencies.implementer.implement({
    task: implementing.task,
    plan: implementing.plan,
    workspace,
    repositoryInstincts: dependencies.repositoryInstincts,
    repair: implementing.repair,
    recordExecution: async (execution) => {
      await dependencies.orchestrator.recordExecution(implementing.id, execution);
    },
    reportUsage: (usage) => {
      if (costUsd === null) return;
      costUsd = validCostUsd(usage.costUsd) ? (costUsd ?? 0) + usage.costUsd : null;
    },
  });
  const commit = await git.commit(
    workspace,
    dependencies.commitMessage ?? `Implement issue #${implementing.task.issueNumber}`,
  );
  const artifact = await git.saveCandidate?.(workspace, commit.commitSha, owned.attempt);
  const verifying = await dependencies.orchestrator.recordImplementation(implementing.id, {
    workspaceId: workspace.id,
    baseRef: workspace.baseRef,
    ...(workspace.baseSha ? { baseSha: workspace.baseSha } : {}),
    ...(artifact ? { artifact } : {}),
    commitSha: commit.commitSha,
    changedFiles: commit.changedFiles,
    commands: [],
    ...(typeof costUsd === 'number' ? { costUsd } : {}),
  });
  return resumeVerification(verifying, dependencies, owned);
}

/** The recorded workspace, else the clone of the current lease attempt. */
function currentWorkspaceId(run: FactoryRun): string {
  return (
    run.implementation?.workspaceId ?? workspaceIdFor(run.id, run.implementationLease?.attempt ?? 1)
  );
}

async function withLeaseHeartbeat<T>(
  orchestrator: FactoryOrchestrator,
  id: string,
  work: () => Promise<T>,
): Promise<T> {
  let renewal = Promise.resolve();
  const timer = setInterval(() => {
    // A lost lease is detected by the fenced writes that follow verification.
    renewal = renewal.then(() => orchestrator.renewImplementationLease(id).then(() => undefined));
    renewal = renewal.catch(() => undefined);
  }, LEASE_HEARTBEAT_MS);
  timer.unref?.();
  try {
    return await work();
  } finally {
    clearInterval(timer);
    await renewal;
  }
}

async function markWorkspaceFailed(
  git: FactoryGitMutator,
  id: string,
  fence: number | undefined,
): Promise<void> {
  try {
    await git.fail?.(id, fence);
  } catch {
    // Preserve the stage error when allocation did not create a workspace or cleanup also fails.
  }
}

async function resumeVerification(
  verifying: FactoryRun,
  dependencies: ControlledImplementationDependencies,
  owned: OwnedWorkspace,
): Promise<FactoryRun> {
  if (!verifying.plan || !verifying.branch || !verifying.implementation) {
    throw new Error(`Factory run ${verifying.id} cannot resume verification.`);
  }
  const implementerManifest = stageCapabilitiesFromAudit(verifying.capabilities, 'implementer');
  const verifierManifest = stageCapabilitiesFromAudit(verifying.capabilities, 'verifier');
  assertRepositoryRead(verifierManifest);
  assertRepositoryPathsUnrestricted(verifierManifest);
  assertToolAllowed(verifierManifest, 'bash');
  assertContextSource(verifierManifest, 'workspace');
  assertContextSource(verifierManifest, 'verification-commands');
  const git = bindGitMutator(dependencies.git, implementerManifest);
  const verifier = bindVerifier(dependencies.verifier, verifierManifest);
  owned.id = verifying.implementation.workspaceId;
  owned.attempt = verifying.implementationLease?.attempt;
  // Raises the workspace fence to this attempt, so an older attempt that
  // verified the same clone can no longer fail or complete it.
  let workspace: FactoryGitWorkspace;
  try {
    workspace = await git.createWorkspace(
      owned.id,
      verifying.branch,
      dependencies.baseRef,
      owned.attempt,
    );
  } catch (error) {
    // A moved base never changes back, so fail the run and let `runs retry` start over.
    if (!(error instanceof FactoryWorkspaceBaseMovedError)) throw error;
    try {
      await git.fail?.(owned.id, owned.attempt);
    } catch (failError) {
      // A newer attempt owns the workspace now, so it also owns the run.
      if (failError instanceof FactoryWorkspaceFencedError) throw failError;
    }
    return dependencies.orchestrator.recordVerification(verifying.id, false, error.message);
  }
  const restoreFailure = await restoreRecordedCandidate(git, workspace, verifying, owned.attempt);
  if (restoreFailure) {
    await git.fail?.(workspace.id, owned.attempt);
    return dependencies.orchestrator.recordVerification(verifying.id, false, restoreFailure);
  }
  const policy = await (dependencies.checkPolicy ?? unpinnedCheckPolicy)(workspace);
  const dropped = missingMandatoryChecks(verifying.plan.verificationCommands, policy);
  if (dropped.length) {
    // The plan is judged before any candidate code runs, and its commit is never pushed.
    await git.fail?.(workspace.id, owned.attempt);
    return dependencies.orchestrator.recordVerification(
      verifying.id,
      false,
      `The plan drops mandatory checks of the owner policy at ${policy.baseSha}: ${dropped.join(', ')}`,
    );
  }
  const approvedCommands = new Set(verifying.plan.verificationCommands);
  const commands = [
    ...new Set([
      ...verifying.plan.verificationCommands,
      ...(dependencies.additionalVerificationCommands ?? []).filter((command) =>
        approvedCommands.has(command),
      ),
    ]),
  ];
  // A new lease period starts here, and a heartbeat keeps it live while the
  // commands run. The only other store write during verifier.run is a metered
  // verifier's usage event at its end; a renewal that loses that race is skipped.
  await dependencies.orchestrator.renewImplementationLease(verifying.id);
  const verification = await withLeaseHeartbeat(dependencies.orchestrator, verifying.id, () =>
    verifier.run(commands, workspace.path, {
      network: verifierManifest.network,
      attempt: verifying.implementationLease?.attempt,
    }),
  );
  const pristine = await bindGitMutator(dependencies.git, verifierManifest).isPristine(
    workspace,
    verifying.implementation.commitSha,
  );
  const failed = verification.find((result) => result.timedOut || result.exitCode !== 0);
  const evidence = buildCheckEvidence({
    policy,
    verifierEnvironment: dependencies.verifier.environment,
    candidateSha: verifying.implementation.commitSha,
    changedFiles: verifying.implementation.changedFiles,
    results: verification,
  });
  const recorded = {
    ...verifying.implementation,
    commands: verification.map(({ command, exitCode }) => ({ command, exitCode })),
    evidence,
  };
  // A restart verifies the same commit again; only this verification's failure counts.
  delete recorded.failedCheck;
  if (failed) recorded.failedCheck = failedCheckEvidence(failed);
  const verified = await dependencies.orchestrator.recordImplementation(verifying.id, recorded);

  const failure =
    checkEvidenceBlocker(verified) ??
    (pristine
      ? undefined
      : 'Verification commands modified the implementation or its commit history.');
  if (failure === undefined) {
    await pushJournaled(
      dependencies.orchestrator,
      git,
      verifying.id,
      workspace,
      verifying.implementation.commitSha,
    );
    await git.complete?.(workspace.id, owned.attempt);
  } else {
    await git.fail?.(workspace.id, owned.attempt);
  }
  const result = await dependencies.orchestrator.recordVerification(
    verifying.id,
    failure === undefined,
    failure,
  );
  return result;
}

/**
 * On another worker the recorded clone is gone and `createWorkspace` made a
 * fresh one at the base. The checks must run on the recorded candidate, so it
 * is restored from its artifact first. Returns why the candidate cannot be
 * restored; the run then fails without running or pushing anything.
 */
async function restoreRecordedCandidate(
  git: FactoryGitMutator,
  workspace: FactoryGitWorkspace,
  run: FactoryRun,
  fence: number | undefined,
): Promise<string | undefined> {
  const { artifact, commitSha } = run.implementation!;
  if (!artifact || !git.restoreCandidate) return undefined;
  if (artifact.candidateSha !== commitSha) {
    return `Candidate artifact ${artifact.digest} is for ${artifact.candidateSha}, not candidate ${commitSha}.`;
  }
  try {
    await git.restoreCandidate(workspace, artifact, fence);
    return undefined;
  } catch (error) {
    if (error instanceof CandidateRestoreError) return error.message;
    throw error;
  }
}

/**
 * Push through the run journal. An uncertain push is reconciled by the exact
 * commit on the remote branch: the same commit confirms it, an absent branch
 * allows the push, and any other commit stops the run.
 */
async function pushJournaled(
  orchestrator: FactoryOrchestrator,
  git: FactoryGitMutator,
  runId: string,
  workspace: FactoryGitWorkspace,
  commitSha: string,
): Promise<void> {
  await orchestrator.runEffect(
    runId,
    { kind: 'push', branch: workspace.branch, commitSha },
    {
      async perform() {
        await git.push(workspace, commitSha);
        return {};
      },
      async reconcile() {
        const remote = await git.remoteBranchSha(workspace);
        if (remote === null) return null;
        if (remote === commitSha) return {};
        throw new FactoryEffectConflictError(
          `Factory run ${runId} expects ${commitSha} on ${workspace.branch}, but the remote has ${remote}.`,
        );
      },
    },
  );
}

/** A reported spend the repair limit can use: a finite amount of zero or more USD. */
export function validCostUsd(value: number | undefined): value is number {
  return value !== undefined && Number.isFinite(value) && value >= 0;
}

/** Token counts the usage event can record: whole numbers of zero or more. */
export function validTokens(value: number | undefined): value is number {
  return Number.isInteger(value) && value! >= 0;
}
