/**
 * Production factory wiring shared by the operator entrypoints
 * (`run-factory.ts` and `campaign.ts`), so both run the same model adapters,
 * workspace manager, trusted checks, policies, and draft-only publisher.
 * The variables it reads are documented in `run-factory.ts`.
 */
import { readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { createAgentFactoryImplementer } from '../factory/agent-implementer.ts';
import { parseFactoryAutonomyPolicy } from '../factory/autonomy.ts';
import { parseFactoryCapabilityPolicy } from '../factory/capabilities.ts';
import { createIssueCommentProgress } from '../factory/defaults.ts';
import { FileCandidateArtifactStore } from '../factory/candidate-artifact.ts';
import { FactoryGitAdapter } from '../factory/git.ts';
import { createGitHubFactoryChecksClient } from '../factory/github-checks.ts';
import {
  createModelFactoryClassifier,
  createModelFactoryPlanner,
  createModelFactoryReview,
} from '../factory/model-adapters.ts';
import { createFactoryModelCall } from '../factory/model.ts';
import {
  FactoryDraftPrPublisher,
  createGitHubFactoryPullRequestClient,
} from '../factory/publisher.ts';
import type { FactoryPipelineDependencies } from '../factory/run.ts';
import { createNativeFactoryVerifier } from '../factory/sandbox-verifier.ts';
import type { FactoryExecutorDependencies } from '../factory/smolvm-factory.ts';
import { readPinnedCheckPolicy } from '../factory/trusted-checks.ts';
import type { FactoryManualConfirmation } from '../factory/types.ts';
import { meterModelCall, type FactoryUsageSink } from '../factory/usage.ts';
import {
  FactoryWorkspaceManager,
  type FactoryWorkspaceManagerOptions,
} from '../factory/workspace-lifecycle.ts';
import { FileFactoryWorkspaceStore } from '../factory/workspace-store.ts';
import type { GitHubClient } from '../github/client.ts';
import { createRepositoryLearningFromEnv } from '../memory/config.ts';
import { createRepositoryReader } from '../tools/repository.ts';

/** Pipeline parts that do not depend on the executor or the run store. */
export type FactoryStageDependencies = Omit<
  FactoryPipelineDependencies,
  keyof FactoryExecutorDependencies | 'runUrl'
>;

export async function createFactoryDependencies(
  env: NodeJS.ProcessEnv,
  options: {
    client: GitHubClient;
    /** The owner/repo the caller already checked; it names the workspace root and lifecycle records. */
    repository: string;
    /** Branch to clone, diff against, and target with the draft PR (ADR 0031). */
    baseBranch: string;
    workspaceEvents?: FactoryWorkspaceManagerOptions['events'];
    /** Records classifier, planner, and reviewer model usage in the run (ADR 0026). */
    usageSink?: FactoryUsageSink;
  },
) {
  const repositoryPath = env.REPOSITORY_PATH ?? process.cwd();
  const workspaceRoot =
    env.FACTORY_WORKSPACE_ROOT ??
    path.join(os.tmpdir(), 'flowly-factory', options.repository.replace('/', '-'));
  const model =
    env.FACTORY_MODEL ??
    env.REPO_ASSISTANT_MODEL ??
    'openrouter/nvidia/nemotron-3-ultra-550b-a55b:free';
  const baseRef = `origin/${options.baseBranch}`;
  const modelCall = createFactoryModelCall(model, env);
  const { usageSink } = options;
  const stageCall = (stage: 'classifier' | 'planner' | 'reviewer') =>
    usageSink ? meterModelCall(modelCall, { stage, model, sink: usageSink }) : modelCall;
  const repository = await createRepositoryReader(repositoryPath);
  const review = createModelFactoryReview(stageCall('reviewer'));
  const gitAdapter = new FactoryGitAdapter({
    sourceRepository: repositoryPath,
    workspaceRoot,
    pushToken: env.GITHUB_TOKEN,
  });
  const git = new FactoryWorkspaceManager({
    git: gitAdapter,
    store: new FileFactoryWorkspaceStore(
      env.FACTORY_WORKSPACE_STORE ?? path.join(workspaceRoot, '.lifecycle'),
    ),
    artifacts: new FileCandidateArtifactStore(
      env.FACTORY_CANDIDATE_STORE ?? path.join(workspaceRoot, '.candidates'),
    ),
    workspaceRoot,
    repositoryId: options.repository,
    events: options.workspaceEvents,
  });
  await git.collectGarbage();

  const stages: FactoryStageDependencies = {
    classifier: createModelFactoryClassifier(stageCall('classifier')),
    planner: createModelFactoryPlanner(stageCall('planner'), repository),
    reviewer: review.reviewer,
    readDiff: async (current) => {
      if (!current.branch || !current.implementation) {
        throw new Error(`Factory run ${current.id} has no branch or implementation to diff.`);
      }
      return gitAdapter.readDiff({
        id: current.implementation.workspaceId,
        path: path.join(workspaceRoot, current.implementation.workspaceId),
        branch: current.branch,
        baseRef: current.implementation.baseRef ?? baseRef,
      });
    },
    baseRef,
    judgmentsFrom: review.judgmentsFrom,
    checkPolicy: readPinnedCheckPolicy,
    githubChecks: { client: createGitHubFactoryChecksClient(options.client) },
    autonomyPolicy: env.FACTORY_AUTONOMY_POLICY
      ? parseFactoryAutonomyPolicy(
          JSON.parse(await readFile(env.FACTORY_AUTONOMY_POLICY, 'utf8')) as unknown,
        )
      : undefined,
    capabilityPolicy: env.FACTORY_CAPABILITY_POLICY
      ? parseFactoryCapabilityPolicy(
          JSON.parse(await readFile(env.FACTORY_CAPABILITY_POLICY, 'utf8')) as unknown,
        )
      : undefined,
    manualConfirmation: parseManualConfirmation(env.FACTORY_CONFIRM_BOUNDARY),
  };

  /**
   * The default local executor; its publisher only opens draft PRs. It is a
   * function so the smolvm path never builds these GitHub-writing parts.
   */
  const localExecutor = (): Omit<FactoryExecutorDependencies, 'orchestrator'> => ({
    progress: createIssueCommentProgress(options.client),
    git,
    implementer: createAgentFactoryImplementer(model),
    verifier: createNativeFactoryVerifier(env),
    learning: createRepositoryLearningFromEnv(env, options.client, repositoryPath),
    publisher: new FactoryDraftPrPublisher(createGitHubFactoryPullRequestClient(options.client), {
      baseBranch: options.baseBranch,
    }),
    // Only this executor pushes, so only it has earlier branches to delete (ADR 0037).
    branches: gitAdapter,
  });

  return { model, git, stages, localExecutor };
}

function parseManualConfirmation(value: string | undefined): FactoryManualConfirmation | undefined {
  if (value === undefined || value === '') return undefined;
  if (value === 'implementation' || value === 'publication') return value;
  throw new Error('FACTORY_CONFIRM_BOUNDARY must be implementation or publication.');
}
