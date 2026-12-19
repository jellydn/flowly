/**
 * Bounded review-and-repair loop inside one factory run (ADR 0024). A failed
 * check or a review that is not ready for human review sends isolated
 * evidence back to the implementer as a new run attempt, until the round or
 * spend limit of the autonomy policy stops the run without a PR.
 */

import type { FactoryProgressPublisher } from './intake.ts';
import type { FactoryOrchestrator } from './orchestrator.ts';
import type { VerificationCommandResult } from './verification.ts';
import type {
  FactoryAutonomyEvent,
  FactoryAutonomyPolicy,
  FactoryFailedCheck,
  FactoryRepairRequest,
  FactoryRun,
} from './types.ts';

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
