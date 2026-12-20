/**
 * Bounded review-and-repair loop inside one factory run (ADR 0024). A failed
 * check or a review that is not ready for human review sends isolated
 * evidence back to the implementer as a new run attempt, until the round or
 * spend limit of the autonomy policy stops the run without a PR.
 */

import { stageCapabilitiesFromAudit } from './capabilities.ts';
import { assertGitMutation } from './capability-guard.ts';
import type { FactoryBranchCleaner } from './implementation.ts';
import type { FactoryProgressPublisher } from './intake.ts';
import { FactoryEffectConflictError, type FactoryOrchestrator } from './orchestrator.ts';
import type { VerificationCommandResult } from './verification.ts';
import type {
  FactoryAutonomyEvent,
  FactoryAutonomyPolicy,
  FactoryFailedCheck,
  FactoryRepairRequest,
  FactoryRun,
} from './types.ts';
import { sameFactoryEffect } from './types.ts';

/** Enough check output to locate a failure without flooding the run record. */
const MAX_CHECK_OUTPUT = 2_000;

export type FactoryRepairDecision =
  | { action: 'none' }
  | { action: 'repair'; request: FactoryRepairRequest }
  | { action: 'stop'; reason: string };

/**
 * Decide the next step for a run whose check failed (`failed` with recorded
 * commands) or whose review is not ready (`reviewing`). Without a repair
 * policy the run keeps its earlier behavior.
 */
export function decideFactoryRepair(
  run: FactoryRun,
  policy: FactoryAutonomyPolicy | undefined,
): FactoryRepairDecision {
  const limits = policy?.repair;
  if (!limits) return { action: 'none' };
  const request = repairRequest(run);
  if (!request) return { action: 'none' };
  const finished = request.round - 1;
  if (request.round > limits.maxRounds) {
    return {
      action: 'stop',
      reason: `Repair round limit reached: ${finished} of ${limits.maxRounds} rounds used, and the ${request.reason} still fails.`,
    };
  }
  if (limits.maxSpendUsd !== undefined) {
    if (request.spentUsd === undefined) {
      return {
        action: 'stop',
        reason: `Repair spend limit cannot be checked: the implementer cost of a round is unknown (limit ${limits.maxSpendUsd} USD).`,
      };
    }
    if (request.spentUsd >= limits.maxSpendUsd) {
      return {
        action: 'stop',
        reason: `Repair spend limit reached: ${request.spentUsd} of ${limits.maxSpendUsd} USD used.`,
      };
    }
  }
  return { action: 'repair', request };
}

/**
 * Start the next repair round, or stop the run at its limit. A stopped run is
 * `failed` with the limit as its failure, so nothing publishes it.
 */
export async function repairOrStop(
  run: FactoryRun,
  event: Extract<FactoryAutonomyEvent, 'verification-failure' | 'review-failure'>,
  dependencies: {
    orchestrator: FactoryOrchestrator;
    autonomyPolicy?: FactoryAutonomyPolicy;
    progress?: FactoryProgressPublisher;
  },
): Promise<{ outcome: FactoryRepairDecision['action']; run: FactoryRun }> {
  const decision = decideFactoryRepair(run, dependencies.autonomyPolicy);
  if (decision.action === 'none') return { outcome: 'none', run };
  if (decision.action === 'stop') {
    const stopped = await dependencies.orchestrator.stopRepair(run.id, decision.reason);
    return { outcome: 'stop', run: stopped };
  }
  const repaired = await dependencies.orchestrator.repair(run.id, decision.request, event);
  await dependencies.progress?.publish(
    repaired.task,
    `Factory repair round ${decision.request.round} started after the ${decision.request.reason} failed.`,
  );
  return { outcome: 'repair', run: repaired };
}

/**
 * The branches of earlier attempts and repair rounds that a published run
 * may delete (ADR 0037): the run journaled a confirmed push of the exact
 * commit, and no draft PR uses the branch. The published branch is never one.
 */
export function earlierBranchesToDelete(
  run: FactoryRun,
): Array<{ runAttempt: number; branch: string; commitSha: string }> {
  const effects = run.effects ?? [];
  const published = new Set([
    ...(run.branch ? [run.branch] : []),
    ...effects.filter((effect) => effect.kind === 'draft-pr').map((effect) => effect.branch),
  ]);
  return (run.previousAttempts ?? []).flatMap(({ attempt, branch }) => {
    const push = effects.find(
      (effect) =>
        effect.kind === 'push' &&
        effect.status === 'confirmed' &&
        (effect.runAttempt ?? 1) === attempt &&
        effect.branch === branch,
    );
    if (!push?.commitSha || published.has(push.branch)) return [];
    return [{ runAttempt: attempt, branch: push.branch, commitSha: push.commitSha }];
  });
}

/**
 * Delete the branches of earlier attempts after publication, each through the
 * effect journal, so a replay reconciles instead of deleting twice. A branch
 * that moved to another commit is not the run's any more: it stays, and the
 * run goes on. Cleanup never fails a published run.
 */
export async function deleteEarlierBranches(
  run: FactoryRun,
  dependencies: {
    orchestrator: FactoryOrchestrator;
    branches?: FactoryBranchCleaner;
    progress?: FactoryProgressPublisher;
  },
): Promise<void> {
  const branches = dependencies.branches;
  if (!branches) return;
  // Deleting a branch is a git mutation: it needs the implementer's `factory/*` capability.
  const manifest = stageCapabilitiesFromAudit(run.capabilities, 'implementer');
  // A skipped branch is told on the issue, so a lasting failure (such as a token
  // that cannot delete) is visible, not only in the job log. A replay whose
  // intent is already journaled was told before, so it only logs. The notice
  // is best-effort: it must not keep the run from its checks.
  const skipped = async (branch: string, error: unknown, notify: boolean) => {
    const reason = redactUrlCredentials(error instanceof Error ? error.message : String(error));
    console.error(`[flowly-factory] earlier branch ${branch} not deleted: ${reason}`);
    if (!notify) return;
    try {
      await dependencies.progress?.publish(
        run.task,
        `Factory kept the earlier branch \`${branch}\`: ${reason}`,
      );
    } catch (publishError) {
      const failure = publishError instanceof Error ? publishError.message : String(publishError);
      console.error(`[flowly-factory] kept-branch notice not posted: ${failure}`);
    }
  };
  // A remote refusal skips the branch; a run-store error still fails the
  // delivery, so the next delivery reconciles the journaled intent.
  const remoteErrors = new Set<unknown>();
  const remote = async <T>(call: () => Promise<T>): Promise<T> => {
    try {
      return await call();
    } catch (error) {
      remoteErrors.add(error);
      throw error;
    }
  };
  for (const { runAttempt, branch, commitSha } of earlierBranchesToDelete(run)) {
    try {
      // Checked before the intent, so a denied branch leaves no journal entry (ADR 0016).
      assertGitMutation(manifest, branch);
    } catch (error) {
      await skipped(branch, error, true);
      continue;
    }
    const journaled = (run.effects ?? []).some((effect) =>
      sameFactoryEffect(effect, { kind: 'delete-branch', runAttempt }),
    );
    try {
      await dependencies.orchestrator.runEffect(
        run.id,
        { kind: 'delete-branch', branch, commitSha, runAttempt },
        {
          async perform() {
            await remote(() => branches.deleteBranch(branch, commitSha));
            return {};
          },
          async reconcile() {
            const head = await remote(() => branches.branchHead(branch));
            if (head === null) return {};
            if (head === commitSha) return null;
            throw new FactoryEffectConflictError(
              `Factory run ${run.id} pushed ${commitSha} to ${branch}, but the remote has ${head}.`,
            );
          },
        },
      );
    } catch (error) {
      if (!(error instanceof FactoryEffectConflictError) && !remoteErrors.has(error)) throw error;
      await skipped(branch, error, !journaled);
    }
  }
}

/** Hide the user and password of each URL, such as a remote URL in a Git error. */
export function redactUrlCredentials(text: string): string {
  return text.replaceAll(/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi, '$1***@');
}

/** The first failed check, with the tail of its output, as repair evidence. */
export function failedCheckEvidence(result: VerificationCommandResult): FactoryFailedCheck {
  const output = [result.stdout, result.stderr].filter(Boolean).join('\n').trim();
  return {
    command: result.command,
    exitCode: result.exitCode,
    output: output.length > MAX_CHECK_OUTPUT ? output.slice(-MAX_CHECK_OUTPUT) : output,
  };
}

function repairRequest(run: FactoryRun): FactoryRepairRequest | undefined {
  const implementation = run.implementation;
  if (!implementation) return undefined;
  const spentUsd = spentAfter(run);
  const base = {
    round: (run.repair?.round ?? 0) + 1,
    ...(spentUsd === undefined ? {} : { spentUsd }),
  };
  if (run.state === 'failed' && implementation.commands.length > 0) {
    return {
      ...base,
      reason: 'verification',
      findings: [run.failure ?? 'Verification failed.'],
      failedChecks: implementation.failedCheck ? [implementation.failedCheck] : [],
    };
  }
  if (run.state === 'reviewing' && run.review && !run.review.readyForHumanReview) {
    return {
      ...base,
      reason: 'review',
      findings: [
        ...run.review.unresolvedFindings,
        ...run.review.acceptanceCriteria
          .filter((criterion) => !criterion.satisfied)
          .map(
            (criterion) =>
              `Unmet acceptance criterion: ${criterion.description} (${criterion.evidence})`,
          ),
      ],
      failedChecks: [],
    };
  }
  return undefined;
}

/** Known spend of every round so far; unknown when any round did not report its cost. */
function spentAfter(run: FactoryRun): number | undefined {
  const earlier = run.repair ? run.repair.spentUsd : 0;
  const cost = run.implementation?.costUsd;
  return earlier === undefined || cost === undefined ? undefined : earlier + cost;
}
