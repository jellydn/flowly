#!/usr/bin/env node
/**
 * Factory pipeline entrypoint for GitHub Actions.
 *
 * Parses an `issues.labeled` payload and runs Classifier → Analyst →
 * Implementer → Reviewer → draft PR through trusted adapters. The script
 * never merges or approves.
 *
 * Required environment:
 *   GITHUB_TOKEN       – repository-scoped token
 *   GITHUB_REPOSITORY  – owner/repo
 *   GITHUB_EVENT_NAME  – must be "issues"
 *   GITHUB_EVENT_PATH  – path to the event payload JSON
 * Optional:
 *   REPOSITORY_PATH    – checkout root (defaults to cwd)
 *   FACTORY_BASE_BRANCH – base branch for clone, diff, and draft PR (defaults to the payload's
 *                        repository.default_branch, else main; ADR 0031). REPOSITORY_PATH
 *                        must have it as a local branch, because the clone copies local branches.
 *   FACTORY_WORKSPACE_ROOT – isolated clone root (defaults to <cwd>/.factory-workspaces)
 *   FACTORY_WORKSPACE_STORE – optional JSON directory for workspace lifecycle records
 *   FACTORY_CANDIDATE_STORE – directory of saved candidate bundles (defaults to
 *                            <FACTORY_WORKSPACE_ROOT>/.candidates); another worker that shares it
 *                            restores a lost clone's candidate (ADR 0034)
 *   FACTORY_RUN_STORE      – local JSON directory (dev only; Actions uses an issue comment)
 *   FACTORY_RUN_DB         – SQLite run journal for one supervised worker (ADR 0016); the
 *                            issue comment becomes a mirror, except with smolvm (no GitHub writes)
 *   REVIEW_BOT_LOGIN       – expected author of the factory-run comment (default github-actions[bot])
 *   FACTORY_AUTONOMY_POLICY – path to a repository autonomy-policy JSON file
 *   FACTORY_CAPABILITY_POLICY – optional restrict-only capability overlay JSON file
 *   FACTORY_CONFIRM_BOUNDARY – one-run confirmation: implementation or publication
 *   FLOWLY_LEARNING_POLICY – repository-relative learning-policy JSON file
 *   FLOWLY_MEMORY_ISSUE    – issue that holds the bot-authored memory snapshot
 *   FLOWLY_MEMORY_STORE    – local JSON memory file (development only)
 *   FLOWLY_EXECUTOR        – local (default) or smolvm (experimental; needs FACTORY_RUN_STORE or FACTORY_RUN_DB;
 *                            implementer tools and checks run in offline microVMs; the run
 *                            makes no GitHub writes and stops before push)
 *   FLOWLY_VM_IMAGE / FLOWLY_VM_BASE_PACK – smolvm guest source (exactly one)
 *   FLOWLY_VM_PREFIX, FLOWLY_VM_CPUS, FLOWLY_VM_MEMORY_MB, FLOWLY_RUN_TIMEOUT, FLOWLY_MAX_ATTEMPTS
 *   FLOWLY_VERIFIER        – host (default) or sandbox (local executor only; Linux bubblewrap
 *                            sandbox per check, ADR 0015)
 *   FLOWLY_VERIFIER_PREPARE – npm-ci: install the lockfile before sandbox checks; only that step
 *                            gets the network and the variables FLOWLY_VERIFIER_PREPARE_ENV names
 */

import { readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { createAgentFactoryImplementer, runFlueImplementer } from '../factory/agent-implementer.ts';
import { createIssueCommentProgress } from '../factory/defaults.ts';
import {
  dispatchFactoryLabeledIssue,
  factoryTaskFromIssuesEvent,
  resolveFactoryBaseBranch,
} from '../factory/dispatch.ts';
import { FactoryGitAdapter } from '../factory/git.ts';
import { StoredFactoryEventLog, workspaceEventsToLog } from '../factory/events.ts';
import { FactoryWorkspaceManager } from '../factory/workspace-lifecycle.ts';
import { FileFactoryWorkspaceStore } from '../factory/workspace-store.ts';
import { FileCandidateArtifactStore } from '../factory/candidate-artifact.ts';
import {
  createModelFactoryClassifier,
  createModelFactoryPlanner,
  createModelFactoryReview,
} from '../factory/model-adapters.ts';
import { createFactoryModelCall } from '../factory/model.ts';
import {
  meterImplementer,
  meterModelCall,
  meterVerifier,
  recordUsageInRun,
} from '../factory/usage.ts';
import { FactoryOrchestrator } from '../factory/orchestrator.ts';
import {
  FactoryDraftPrPublisher,
  createGitHubFactoryPullRequestClient,
} from '../factory/publisher.ts';
import { createGitHubFactoryRunStore, withGitHubRunMirror } from '../factory/run-state-store.ts';
import { SqliteFactoryRunStore } from '../factory/sqlite-store.ts';
import { FileFactoryRunStore, type FactoryRunStore } from '../factory/store.ts';
import { createNativeFactoryVerifier, parseFactoryVerifier } from '../factory/sandbox-verifier.ts';
import { GitHubClient } from '../github/client.ts';
import { createRepositoryReader } from '../tools/repository.ts';
import { parseFactoryAutonomyPolicy } from '../factory/autonomy.ts';
import { parseFactoryCapabilityPolicy } from '../factory/capabilities.ts';
import type { FactoryManualConfirmation } from '../factory/types.ts';
import { readPinnedCheckPolicy } from '../factory/trusted-checks.ts';
import { createGitHubFactoryChecksClient } from '../factory/github-checks.ts';
import { createRepositoryLearningFromEnv } from '../memory/config.ts';
import { parseFactoryExecutor } from '../factory/execution.ts';
import { parseSmolvmConfig } from '../factory/smolvm.ts';
import {
  createSmolvmFactoryDependencies,
  type FactoryExecutorDependencies,
} from '../factory/smolvm-factory.ts';

function fail(message: string): never {
  console.error(`[flowly-factory] ${message}`);
  process.exit(1);
}

const REQUIRED_ENV = [
  'GITHUB_TOKEN',
  'GITHUB_REPOSITORY',
  'GITHUB_EVENT_NAME',
  'GITHUB_EVENT_PATH',
] as const;

for (const name of REQUIRED_ENV) {
  if (!process.env[name]) fail(`Missing required environment variable: ${name}`);
}

async function main(): Promise<void> {
  const executor = parseFactoryExecutor(process.env);
  const smolvmConfig = executor === 'smolvm' ? parseSmolvmConfig(process.env) : undefined;
  const verifierBackend = parseFactoryVerifier(process.env);
  if (smolvmConfig && verifierBackend !== 'host') {
    fail(
      'FLOWLY_VERIFIER applies to the local executor; smolvm already verifies in an offline VM.',
    );
  }
  if (process.env.FACTORY_RUN_STORE && process.env.FACTORY_RUN_DB) {
    fail('Set FACTORY_RUN_STORE or FACTORY_RUN_DB, not both.');
  }
  if (smolvmConfig && !process.env.FACTORY_RUN_STORE && !process.env.FACTORY_RUN_DB) {
    fail(
      'FLOWLY_EXECUTOR=smolvm requires FACTORY_RUN_STORE or FACTORY_RUN_DB, so the orphan VM sweep sees every run.',
    );
  }
  const eventName = process.env.GITHUB_EVENT_NAME!;
  const eventPath = process.env.GITHUB_EVENT_PATH!;
  let payload: unknown;
  try {
    payload = JSON.parse(await readFile(eventPath, 'utf8')) as unknown;
  } catch (error) {
    fail(
      `Cannot read event payload at "${eventPath}": ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  const client = GitHubClient.fromEnv(process.env);
  const repositoryPath = process.env.REPOSITORY_PATH ?? process.cwd();
  const workspaceRoot =
    process.env.FACTORY_WORKSPACE_ROOT ??
    path.join(os.tmpdir(), 'flowly-factory', process.env.GITHUB_REPOSITORY!.replace('/', '-'));
  const model =
    process.env.FACTORY_MODEL ??
    process.env.REPO_ASSISTANT_MODEL ??
    'openrouter/nvidia/nemotron-3-ultra-550b-a55b:free';
  const task = factoryTaskFromIssuesEvent(eventName, payload);
  const baseBranch = resolveFactoryBaseBranch(process.env, payload);
  const baseRef = `origin/${baseBranch}`;
  const store = createFactoryRunStore(client, task.issueNumber, !smolvmConfig);
  const events = new StoredFactoryEventLog(store, task.repository);
  const sink = recordUsageInRun(store, events, task);
  const modelCall = createFactoryModelCall(model, process.env);
  const stageCall = (stage: 'classifier' | 'planner' | 'reviewer') =>
    meterModelCall(modelCall, { stage, model, sink });
  const repository = await createRepositoryReader(repositoryPath);
  const review = createModelFactoryReview(stageCall('reviewer'));
  const gitAdapter = new FactoryGitAdapter({
    sourceRepository: repositoryPath,
    workspaceRoot,
    pushToken: process.env.GITHUB_TOKEN,
  });
  const git = new FactoryWorkspaceManager({
    git: gitAdapter,
    store: new FileFactoryWorkspaceStore(
      process.env.FACTORY_WORKSPACE_STORE ?? path.join(workspaceRoot, '.lifecycle'),
    ),
    artifacts: new FileCandidateArtifactStore(
      process.env.FACTORY_CANDIDATE_STORE ?? path.join(workspaceRoot, '.candidates'),
    ),
    workspaceRoot,
    repositoryId: process.env.GITHUB_REPOSITORY!,
    events: workspaceEventsToLog(events),
  });
  await git.collectGarbage();
  const autonomyPolicy = process.env.FACTORY_AUTONOMY_POLICY
    ? parseFactoryAutonomyPolicy(
        JSON.parse(await readFile(process.env.FACTORY_AUTONOMY_POLICY, 'utf8')) as unknown,
      )
    : undefined;
  const capabilityPolicy = process.env.FACTORY_CAPABILITY_POLICY
    ? parseFactoryCapabilityPolicy(
        JSON.parse(await readFile(process.env.FACTORY_CAPABILITY_POLICY, 'utf8')) as unknown,
      )
    : undefined;
  const manualConfirmation = parseManualConfirmation(process.env.FACTORY_CONFIRM_BOUNDARY);
  const executorDependencies: FactoryExecutorDependencies = smolvmConfig
    ? await createSmolvmFactoryDependencies({
        config: smolvmConfig,
        store,
        repository: task.repository,
        git,
        runAgent: runFlueImplementer(model),
      })
    : {
        orchestrator: new FactoryOrchestrator(store),
        progress: createIssueCommentProgress(client),
        git,
        implementer: createAgentFactoryImplementer(model),
        verifier: createNativeFactoryVerifier(process.env),
        learning: createRepositoryLearningFromEnv(process.env, client, repositoryPath),
        publisher: new FactoryDraftPrPublisher(createGitHubFactoryPullRequestClient(client), {
          baseBranch,
        }),
        // Only this executor pushes, so only it has earlier branches to delete (ADR 0037).
        branches: gitAdapter,
      };

  const run = await dispatchFactoryLabeledIssue(eventName, payload, {
    ...executorDependencies,
    implementer: meterImplementer(executorDependencies.implementer, { model, executor, sink }),
    verifier: meterVerifier(executorDependencies.verifier, { executor, sink }),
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
    autonomyPolicy,
    capabilityPolicy,
    manualConfirmation,
    runUrl: actionsRunUrl(),
    githubChecks: { client: createGitHubFactoryChecksClient(client) },
  });

  console.error(`[flowly-factory] run ${run.id} ended in state ${run.state}`);
  if (run.state === 'failed' || run.state === 'needs-input') {
    process.exitCode = 1;
  }
}

function actionsRunUrl(): string | undefined {
  const { GITHUB_SERVER_URL, GITHUB_REPOSITORY, GITHUB_RUN_ID } = process.env;
  if (!GITHUB_SERVER_URL || !GITHUB_RUN_ID) return undefined;
  return `${GITHUB_SERVER_URL}/${GITHUB_REPOSITORY}/actions/runs/${GITHUB_RUN_ID}`;
}

function parseManualConfirmation(value: string | undefined): FactoryManualConfirmation | undefined {
  if (value === undefined || value === '') return undefined;
  if (value === 'implementation' || value === 'publication') return value;
  throw new Error('FACTORY_CONFIRM_BOUNDARY must be implementation or publication.');
}

function createFactoryRunStore(
  client: GitHubClient,
  issueNumber: number,
  mirrorToGitHub: boolean,
): FactoryRunStore {
  const botLogin = process.env.REVIEW_BOT_LOGIN ?? 'github-actions[bot]';
  if (process.env.FACTORY_RUN_DB) {
    const journal = new SqliteFactoryRunStore(process.env.FACTORY_RUN_DB);
    return mirrorToGitHub ? withGitHubRunMirror(journal, client, issueNumber, botLogin) : journal;
  }
  if (process.env.FACTORY_RUN_STORE) {
    return new FileFactoryRunStore(process.env.FACTORY_RUN_STORE);
  }
  return createGitHubFactoryRunStore(client, issueNumber, botLogin);
}

main().catch((error: unknown) => {
  fail(error instanceof Error ? error.message : String(error));
});
