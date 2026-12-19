import {
  intakeFactoryIssue,
  type FactoryClassifier,
  type FactoryProgressPublisher,
} from './intake.ts';
import {
  runControlledImplementation,
  type ControlledImplementationDependencies,
  type FactoryImplementer,
  type FactoryGitMutator,
  type FactoryVerifier,
} from './implementation.ts';
import type { FactoryOrchestrator } from './orchestrator.ts';
import { planFactoryIssue, type FactoryPlanner } from './plan.ts';
import {
  runIndependentReviewAndPublish,
  type IndependentReviewPipelineDependencies,
} from './pipeline.ts';
import type { FactoryDraftPrPublisher } from './publisher.ts';
import { factoryRunAttempt, type FactoryRun, type FactoryTask } from './types.ts';
import type { FactoryAutonomyPolicy, FactoryManualConfirmation } from './types.ts';
import { resolveFactoryCapabilityAudit, type FactoryCapabilityPolicy } from './capabilities.ts';
import { repairOrStop } from './repair.ts';
import type { FactoryRepositoryLearning } from '../memory/service.ts';
import {
  decideFactoryAutonomyGate,
  evaluateFactoryAutonomy,
  factoryAutonomyGateAllowed,
  factoryRunAttemptHistory,
} from './autonomy.ts';

export type FactoryPipelineDependencies = {
  orchestrator: FactoryOrchestrator;
  classifier: FactoryClassifier;
  planner: FactoryPlanner;
  progress: FactoryProgressPublisher;
  git: FactoryGitMutator;
  implementer: FactoryImplementer;
  verifier: FactoryVerifier;
  reviewer: IndependentReviewPipelineDependencies['reviewer'];
  publisher: FactoryDraftPrPublisher;
  readDiff: IndependentReviewPipelineDependencies['readDiff'];
  judgmentsFrom: IndependentReviewPipelineDependencies['judgmentsFrom'];
  baseRef?: string;
  commitMessage?: string;
  checkPolicy?: ControlledImplementationDependencies['checkPolicy'];
  autonomyPolicy?: FactoryAutonomyPolicy;
  capabilityPolicy?: FactoryCapabilityPolicy;
  manualConfirmation?: FactoryManualConfirmation;
  learning?: FactoryRepositoryLearning;
  /** Link to the job log of this delivery, such as the GitHub Actions run. */
  runUrl?: string;
  githubChecks?: IndependentReviewPipelineDependencies['githubChecks'];
  branches?: IndependentReviewPipelineDependencies['branches'];
};

/**
 * Runs Classifier → Analyst → Implementer → Reviewer → draft PR for one issue.
 * Duplicate deliveries reuse the existing run and continue from its current
 * stage. Non-actionable issues and failed verification stop without a PR.
 */
export async function runFactoryPipeline(
  task: FactoryTask,
  dependencies: FactoryPipelineDependencies,
): Promise<FactoryRun> {
  const { run } = await intakeFactoryIssue(task, {
    orchestrator: dependencies.orchestrator,
    classifier: dependencies.classifier,
    progress: dependencies.progress,
    capabilityAudit: resolveFactoryCapabilityAudit(dependencies.capabilityPolicy),
  });
  const result = await advanceFactoryRun(run, dependencies);
  await useRepositoryLearning(dependencies, task, undefined, async (learning) => {
    await learning.observeFactoryRuns(await dependencies.orchestrator.history(task.repository));
  });
  return result;
}

export async function advanceFactoryRun(
  run: FactoryRun,
  dependencies: FactoryPipelineDependencies,
): Promise<FactoryRun> {
  let current = await dependencies.orchestrator.get(run.id);
  if (!current.autonomy) {
    const history = [
      ...(await dependencies.orchestrator.history(current.task.repository, current.id)),
      // A retried run's earlier attempts count; its current attempt does not.
      ...factoryRunAttemptHistory(current).slice(0, -1),
    ];
    current = await dependencies.orchestrator.recordAutonomyAudit(
      current.id,
      evaluateFactoryAutonomy(dependencies.autonomyPolicy, history),
    );
  }
  if (!current.capabilities) {
    current = await dependencies.orchestrator.recordCapabilityAudit(
      current.id,
      resolveFactoryCapabilityAudit(dependencies.capabilityPolicy),
    );
  }
  if (
    current.state === 'needs-input' ||
    current.state === 'failed' ||
    current.state === 'completed'
  ) {
    return current;
  }
  if (current.state === 'classified' || current.state === 'planning') {
    current = await planFactoryIssue(current, {
      orchestrator: dependencies.orchestrator,
      planner: dependencies.planner,
      progress: dependencies.progress,
      repositoryInstincts: dependencies.learning
        ? async (paths) =>
            useRepositoryLearning(dependencies, current.task, '', (learning) =>
              learning.contextFor('planning', paths),
            )
        : undefined,
    });
  }
  // Each pass is one implementation round (ADR 0024). Only a new repair round
  // loops; an autonomy gate that stops the run at `planned` ends the delivery.
  for (;;) {
    const round = current.repair?.round ?? 0;
    current = await implementAndReview(current, dependencies);
    if ((current.repair?.round ?? 0) === round) return current;
  }
}

async function implementAndReview(
  run: FactoryRun,
  dependencies: FactoryPipelineDependencies,
): Promise<FactoryRun> {
  let current = run;
  if (
    current.state === 'planned' ||
    current.state === 'implementing' ||
    current.state === 'verifying'
  ) {
    current = await decideAndRecordGate(current, 'implementation', dependencies);
    if (!factoryAutonomyGateAllowed(current, 'implementation')) return current;
    const paths = current.plan?.relevantFiles ?? [];
    current = await runControlledImplementation(current, {
      ...implementationDependencies(dependencies),
      repositoryInstincts: await useRepositoryLearning(
        dependencies,
        current.task,
        undefined,
        (learning) => learning.contextFor('implementation', paths),
      ),
      additionalVerificationCommands: await useRepositoryLearning(
        dependencies,
        current.task,
        undefined,
        (learning) => learning.verificationCommandsFor(paths),
      ),
    });
    if (current.state === 'failed') {
      const repair = await repairOrStop(current, 'verification-failure', dependencies);
      if (repair.outcome === 'repair') return repair.run;
      const failed = await dependencies.orchestrator.applyAutonomyEvent(
        current.id,
        'verification-failure',
        dependencies.autonomyPolicy,
        undefined,
        'implementation',
      );
      await dependencies.progress.publish(
        failed.task,
        verificationFailureComment(failed, dependencies.runUrl, repair.outcome === 'stop'),
      );
      return failed;
    }
  }
  if (current.state === 'reviewing') {
    current = await decideAndRecordGate(current, 'publication', dependencies);
    if (!factoryAutonomyGateAllowed(current, 'publication')) return current;
  }
  // A published run waits for its GitHub checks again on a replayed delivery (ADR 0029).
  if (current.state === 'reviewing' || current.state === 'pr-created') {
    current = await runIndependentReviewAndPublish(current, {
      orchestrator: dependencies.orchestrator,
      reviewer: dependencies.reviewer,
      publisher: dependencies.publisher,
      readDiff: dependencies.readDiff,
      judgmentsFrom: dependencies.judgmentsFrom,
      autonomyPolicy: dependencies.autonomyPolicy,
      manualConfirmation: dependencies.manualConfirmation,
      progress: dependencies.progress,
      githubChecks: dependencies.githubChecks,
      branches: dependencies.branches,
      repositoryInstincts: await useRepositoryLearning(
        dependencies,
        current.task,
        undefined,
        (learning) => learning.contextFor('review', current.implementation?.changedFiles ?? []),
      ),
    });
  }
  return current;
}

/** A short issue comment that names the failed check and how to retry (ADR 0021). */
function verificationFailureComment(
  run: FactoryRun,
  runUrl?: string,
  repairStopped = false,
): string {
  const failedCheck = run.implementation?.commands.find((command) => command.exitCode !== 0);
  // Plan-written commands go in a code span, so they cannot add Markdown or mentions.
  const check = failedCheck
    ? `\`${failedCheck.command.replace(/[`\r\n]+/g, ' ')}\` exited with code ${failedCheck.exitCode}.`
    : (run.failure ?? 'Verification failed.');
  return [
    `Factory verification failed on attempt ${factoryRunAttempt(run)}: ${check}`,
    ...(repairStopped && run.failure ? [`${run.failure} No draft PR was published.`] : []),
    `Run \`${run.id}\`: \`npm run factory -- runs explain ${run.id}\`${runUrl ? `, log: ${runUrl}` : ''}.`,
    `To try again from a fresh clone, run \`npm run factory -- runs retry ${run.id}\`, then add the \`factory\` label again.`,
  ].join('\n');
}

async function useRepositoryLearning<T>(
  dependencies: FactoryPipelineDependencies,
  task: FactoryTask,
  fallback: T,
  operation: (learning: FactoryRepositoryLearning) => Promise<T>,
): Promise<T> {
  if (!dependencies.learning) return fallback;
  try {
    return await operation(dependencies.learning);
  } catch (error) {
    await publishLearningFailure(dependencies, task, error);
    return fallback;
  }
}

async function publishLearningFailure(
  dependencies: FactoryPipelineDependencies,
  task: FactoryTask,
  error: unknown,
): Promise<void> {
  try {
    await dependencies.progress.publish(
      task,
      `Repository learning was skipped without changing the factory run: ${error instanceof Error ? error.message : String(error)}`,
    );
  } catch {
    // An optional learning diagnostic must not change the factory outcome.
  }
}

async function decideAndRecordGate(
  run: FactoryRun,
  boundary: 'implementation' | 'publication',
  dependencies: FactoryPipelineDependencies,
): Promise<FactoryRun> {
  if (!run.autonomy) throw new Error(`Factory run ${run.id} has no autonomy audit.`);
  const updated = await dependencies.orchestrator.recordAutonomyGate(
    run.id,
    boundary,
    decideFactoryAutonomyGate(
      run.autonomy,
      boundary,
      run.autonomyEvents?.length ? undefined : dependencies.manualConfirmation,
    ),
  );
  const decision = updated.autonomy?.gateDecisions.find((item) => item.boundary === boundary);
  if (decision && !decision.allowed) {
    await dependencies.progress.publish(
      updated.task,
      `Factory autonomy gate stopped before ${boundary}: ${decision.reason} Human confirmation may advance this run by one boundary.`,
    );
  }
  return updated;
}

function implementationDependencies(
  dependencies: FactoryPipelineDependencies,
): ControlledImplementationDependencies {
  return {
    orchestrator: dependencies.orchestrator,
    git: dependencies.git,
    implementer: dependencies.implementer,
    verifier: dependencies.verifier,
    baseRef: dependencies.baseRef,
    commitMessage: dependencies.commitMessage,
    checkPolicy: dependencies.checkPolicy,
  };
}
