import { FactoryOrchestrator } from './orchestrator.ts';
import type { FactoryRun, FactoryTask, TaskClassification } from './types.ts';
import type { FactoryCapabilityAudit } from './capabilities.ts';
import { resolveFactoryCapabilityAudit, stageCapabilitiesFromAudit } from './capabilities.ts';
import { assertContextSource } from './capability-guard.ts';

/** Read-only classifier boundary. Implementations must not mutate a repository. */
export type FactoryClassifier = {
  classify(task: FactoryTask): Promise<TaskClassification>;
};

/** Trusted GitHub-comment boundary; stage code cannot call GitHub directly. */
export type FactoryProgressPublisher = {
  publish(task: FactoryTask, body: string): Promise<void>;
};

export type FactoryIntakeResult = {
  run: FactoryRun;
  duplicate: boolean;
};

/**
 * Ensures a factory issue is classified. Runs already past `queued` return as-is.
 * A leftover `queued` snapshot continues classification.
 */
export async function intakeFactoryIssue(
  task: FactoryTask,
  dependencies: {
    orchestrator: FactoryOrchestrator;
    classifier: FactoryClassifier;
    progress: FactoryProgressPublisher;
    capabilityAudit?: FactoryCapabilityAudit;
  },
): Promise<FactoryIntakeResult> {
  const started = await dependencies.orchestrator.start(task);
  // A person answers a `needs-input` run by editing the issue and adding the label again (F18).
  const answered =
    started.run.state === 'needs-input' &&
    (started.run.task.title !== task.title || started.run.task.body !== task.body);
  if (answered) started.run = await dependencies.orchestrator.answer(started.run.id, task);
  if (started.run.state !== 'queued') return started;

  const audited = await dependencies.orchestrator.recordCapabilityAudit(
    started.run.id,
    dependencies.capabilityAudit ?? resolveFactoryCapabilityAudit(),
  );
  assertContextSource(stageCapabilitiesFromAudit(audited.capabilities, 'classifier'), 'issue');

  if (answered) {
    await dependencies.progress.publish(
      task,
      'Factory run resumed after an answer: classifying the issue again.',
    );
  } else if (!started.duplicate) {
    await dependencies.progress.publish(task, 'Factory run started: classifying the issue.');
  }
  const classification = await dependencies.classifier.classify(task);
  const run = await dependencies.orchestrator.classify(audited.id, classification);

  if (!classification.actionable) {
    const missing = classification.missingInformation.map((item) => `- ${item}`).join('\n');
    await dependencies.progress.publish(
      task,
      `Factory run needs input before planning:\n${missing || '- Clarify the requested change.'}\nTo answer, edit the issue, then add the \`factory\` label again.`,
    );
    return { run, duplicate: started.duplicate };
  }

  await dependencies.progress.publish(task, 'Factory classification complete: ready for planning.');
  return { run, duplicate: started.duplicate };
}
