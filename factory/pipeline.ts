/**
 * Independent review + draft-PR stage. Runs only after verification has
 * passed, feeds isolated evidence to the reviewer, then publishes a draft
 * PR through the trusted GitHub adapter.
 */

import type { FactoryProgressPublisher } from './intake.ts';
import type { FactoryOrchestrator } from './orchestrator.ts';
import type { FactoryBranchCleaner } from './implementation.ts';
import type { FactoryDraftPrPublisher } from './publisher.ts';
import {
  type CriterionJudgment,
  type FactoryIndependentReviewer,
  type IndependentReviewOutput,
  type IsolatedFactoryReviewEvidence,
  reviewFactoryImplementation,
} from './review.ts';
import type { FactoryAutonomyPolicy, FactoryManualConfirmation, FactoryRun } from './types.ts';
import { assertFactoryAutonomyGate, factoryAutonomyGateAllowed } from './autonomy.ts';
import { stageCapabilitiesFromAudit } from './capabilities.ts';
import { bindDraftPublisher } from './capability-guard.ts';
import { deleteEarlierBranches, repairOrStop } from './repair.ts';
import { checkEvidenceBlocker, requireDefinitionReview } from './trusted-checks.ts';
import { observeGitHubChecks, type GitHubChecksObserverOptions } from './github-checks.ts';

export type IndependentReviewPipelineDependencies = {
  orchestrator: FactoryOrchestrator;
  reviewer: FactoryIndependentReviewer;
  publisher: FactoryDraftPrPublisher;
  readDiff: (run: FactoryRun) => Promise<string>;
  judgmentsFrom: (
    evidence: IsolatedFactoryReviewEvidence,
    output: IndependentReviewOutput,
  ) => CriterionJudgment[];
  autonomyPolicy?: FactoryAutonomyPolicy;
  manualConfirmation?: FactoryManualConfirmation;
  progress?: FactoryProgressPublisher;
  repositoryInstincts?: string;
  /** Reads the configured GitHub checks on the draft PR head (ADR 0029). */
  githubChecks?: GitHubChecksObserverOptions;
  /** Deletes the branches of earlier attempts after publication (ADR 0037). */
  branches?: FactoryBranchCleaner;
};

/**
 * Record an independent review and open (or reuse) the draft PR, then wait for
 * the configured GitHub checks on its head. Already published runs observe the
 * checks again without creating another PR. A persisted verdict is reused so a
 * later publish failure can retry without re-reviewing.
 */
export async function runIndependentReviewAndPublish(
  reviewingRun: FactoryRun,
  dependencies: IndependentReviewPipelineDependencies,
): Promise<FactoryRun> {
  const current = await dependencies.orchestrator.get(reviewingRun.id);
  if (current.state === 'completed') return current;
  if (current.state === 'pr-created') return observeChecksAndComplete(current, dependencies);
  if (current.state !== 'reviewing') {
    throw new Error(`Factory run ${current.id} is ${current.state}; expected reviewing.`);
  }
  assertFactoryAutonomyGate(current, 'publication');
  const blocker = checkEvidenceBlocker(current);
  if (blocker) throw new Error(`Factory run ${current.id} cannot publish: ${blocker}`);

  let reviewed = current.review ? current : await recordIndependentReview(current, dependencies);
  if (!reviewed.review?.readyForHumanReview) {
    // With a repair policy, changes requested start a repair round; at the limit nothing publishes.
    const repair = await repairOrStop(reviewed, 'review-failure', dependencies);
    if (repair.outcome === 'repair') return repair.run;
    if (repair.outcome === 'stop') {
      const stopped = await dependencies.orchestrator.applyAutonomyEvent(
        reviewed.id,
        'review-failure',
        dependencies.autonomyPolicy,
        undefined,
      );
      await dependencies.progress?.publish(
        stopped.task,
        `Factory run stopped without a draft PR. ${stopped.failure}`,
      );
      return stopped;
    }
    reviewed = await dependencies.orchestrator.applyAutonomyEvent(
      reviewed.id,
      'review-failure',
      dependencies.autonomyPolicy,
      undefined,
      'publication',
    );
    if (!factoryAutonomyGateAllowed(reviewed, 'publication')) return reviewed;
  }
  let prNumber: number;
  try {
    if (!reviewed.branch) {
      throw new Error(`Factory run ${reviewed.id} has no factory-owned branch.`);
    }
    const publisher = bindDraftPublisher(
      dependencies.publisher,
      stageCapabilitiesFromAudit(reviewed.capabilities, 'publisher'),
    );
    // An uncertain publication is reconciled by this run's marker on the branch's draft PRs.
    const result = await dependencies.orchestrator.runEffect(
      reviewed.id,
      { kind: 'draft-pr', branch: reviewed.branch },
      {
        async perform() {
          const pullRequest = await publisher.publish(reviewed);
          if (pullRequest.state !== 'open' || !pullRequest.draft) {
            throw new Error('Factory publisher refused a non-draft pull request.');
          }
          return { prNumber: pullRequest.number };
        },
        async reconcile() {
          const pullRequest = await publisher.find(reviewed);
          return pullRequest ? { prNumber: pullRequest.number } : null;
        },
      },
    );
    prNumber = result.prNumber!;
  } catch (error) {
    await dependencies.orchestrator.applyAutonomyEvent(
      reviewed.id,
      'publication-failure',
      dependencies.autonomyPolicy,
      undefined,
      'publication',
    );
    throw error;
  }
  const published = await dependencies.orchestrator.recordDraftPr(reviewed.id, prNumber);
  await dependencies.progress?.publish(
    published.task,
    `Factory draft PR #${prNumber} created. Flowly will not merge or approve it.`,
  );
  return observeChecksAndComplete(published, dependencies);
}

/**
 * Complete the run only when the configured GitHub checks pass on the exact
 * candidate at the draft PR head. A failed, missing, or timed-out check starts
 * a repair round when the policy allows one; a moved head only stops the run.
 */
async function observeChecksAndComplete(
  published: FactoryRun,
  dependencies: IndependentReviewPipelineDependencies,
): Promise<FactoryRun> {
  // Also on a replayed delivery, so an interrupted cleanup reconciles (ADR 0037).
  await deleteEarlierBranches(published, dependencies);
  const github = published.implementation?.evidence?.github;
  if (!github?.checks.length) return dependencies.orchestrator.complete(published.id);
  if (!dependencies.githubChecks) {
    throw new Error(
      `Factory run ${published.id} needs GitHub checks ${github.checks.join(', ')}, but no GitHub checks reader is configured.`,
    );
  }
  const observation = await observeGitHubChecks({
    ...dependencies.githubChecks,
    prNumber: published.prNumber!,
    headSha: published.implementation!.commitSha,
    required: github.checks,
    timeoutMs: github.timeoutMinutes * 60_000,
  });
  const observed = await dependencies.orchestrator.recordGitHubChecks(published.id, observation);
  if (observed.state !== 'failed') return dependencies.orchestrator.complete(observed.id);
  let failed = observed;
  // A push to the PR head comes from someone else, so it is not a factory failure.
  if (observation.outcome !== 'moved') {
    const repair = await repairOrStop(observed, 'verification-failure', dependencies);
    if (repair.outcome === 'repair') return repair.run;
    failed = await dependencies.orchestrator.applyAutonomyEvent(
      observed.id,
      'verification-failure',
      dependencies.autonomyPolicy,
      undefined,
    );
  }
  await dependencies.progress?.publish(
    failed.task,
    `Factory draft PR #${failed.prNumber} is not ready for human review. ${failed.failure}`,
  );
  return failed;
}

async function recordIndependentReview(
  reviewingRun: FactoryRun,
  dependencies: IndependentReviewPipelineDependencies,
): Promise<FactoryRun> {
  const diff = await dependencies.readDiff(reviewingRun);
  const review = await reviewFactoryImplementation(
    reviewingRun,
    diff,
    dependencies.reviewer,
    dependencies.judgmentsFrom,
    dependencies.repositoryInstincts,
  );
  const verdict = requireDefinitionReview(review, reviewingRun);
  const reviewed = await dependencies.orchestrator.recordReview(reviewingRun.id, verdict);
  await dependencies.progress?.publish(
    reviewed.task,
    `Factory independent review recorded: ${verdict.summary}`,
  );
  return reviewed;
}
