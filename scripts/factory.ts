#!/usr/bin/env node
import path from 'node:path';
import process from 'node:process';
import {
  explainFactoryRun,
  projectFactoryRun,
  StoredFactoryEventLog,
  type FactoryRunEvent,
} from '../factory/events.ts';
import { FactoryOrchestrator } from '../factory/orchestrator.ts';
import { createGitHubFactoryRunStore, parseFactoryRunComment } from '../factory/run-state-store.ts';
import { SqliteFactoryRunStore } from '../factory/sqlite-store.ts';
import { FileFactoryRunStore } from '../factory/store.ts';
import { factoryRunAttempt, type FactoryRun } from '../factory/types.ts';
import { GitHubClient } from '../github/client.ts';

const USAGE =
  'Usage: npm run factory -- runs list | show <run-id> | timeline <run-id> | explain <run-id> | retry <run-id>';
const [command, subcommand, runId] = process.argv.slice(2);
const repository = process.env.GITHUB_REPOSITORY;
if (!repository) throw new Error('GITHUB_REPOSITORY is required (owner/repo).');

async function main(): Promise<void> {
  if (command !== 'runs') {
    throw new Error(USAGE);
  }
  if (subcommand === 'list') {
    const events = await loadEvents();
    const runIds = [...new Set(events.map((event) => event.runId))];
    const projections = [];
    for (const id of runIds) {
      projections.push(projectFactoryRun(events.filter((event) => event.runId === id)));
    }
    console.log(
      JSON.stringify(
        projections.map((projection) => ({
          runId: projection.runId,
          status: projection.status,
          currentStage: projection.currentStage,
          repository: projection.repository,
          issueNumber: projection.issueNumber,
          branch: projection.branch,
          workspaceId: projection.workspaceId,
        })),
        null,
        2,
      ),
    );
    return;
  }
  if (!runId) {
    throw new Error('A run id is required for show, timeline, explain, and retry.');
  }
  if (subcommand === 'retry') {
    const run = await retryRun(runId);
    console.log(
      JSON.stringify(
        { runId: run.id, state: run.state, attempt: factoryRunAttempt(run), branch: run.branch },
        null,
        2,
      ),
    );
    console.error(
      `[flowly-factory] Attempt ${factoryRunAttempt(run)} is ready. Add the factory label to issue #${run.task.issueNumber} again to start it.`,
    );
    return;
  }
  const events = await loadEvents(runId);
  if (events.length === 0) throw new Error(`Factory run ${runId} has no recorded events.`);
  if (subcommand === 'show') {
    console.log(JSON.stringify(projectFactoryRun(events), null, 2));
    return;
  }
  if (subcommand === 'timeline') {
    console.log(
      JSON.stringify(
        events.map((event) => ({
          sequence: event.sequence,
          type: event.type,
          stage: event.stage,
          attempt: event.attempt,
          timestamp: event.timestamp,
          summary: event.summary,
          policyVersion: event.policyVersion,
        })),
        null,
        2,
      ),
    );
    return;
  }
  if (subcommand === 'explain') {
    console.log(explainFactoryRun(events));
    return;
  }
  throw new Error(USAGE);
}

async function loadEvents(id?: string): Promise<FactoryRunEvent[]> {
  if (process.env.FACTORY_RUN_DB) {
    const journal = new SqliteFactoryRunStore(path.resolve(process.env.FACTORY_RUN_DB));
    try {
      return await new StoredFactoryEventLog(journal, repository!).list(id);
    } finally {
      journal.close();
    }
  }
  if (process.env.FACTORY_RUN_STORE) {
    return new StoredFactoryEventLog(
      new FileFactoryRunStore(path.resolve(process.env.FACTORY_RUN_STORE)),
      repository!,
    ).list(id);
  }
  return (await githubRuns(GitHubClient.fromEnv(process.env), id)).flatMap(
    (run) => run.events ?? [],
  );
}

/**
 * Starts the next attempt of a failed run in the same store the worker uses
 * (ADR 0021). In GitHub mode, run it only while no factory job runs for the
 * issue: the comment store is safe with one writer (ADR 0013).
 */
async function retryRun(id: string): Promise<FactoryRun> {
  if (process.env.FACTORY_RUN_DB) {
    const journal = new SqliteFactoryRunStore(path.resolve(process.env.FACTORY_RUN_DB));
    try {
      return await new FactoryOrchestrator(journal).retry(id);
    } finally {
      journal.close();
    }
  }
  if (process.env.FACTORY_RUN_STORE) {
    const store = new FileFactoryRunStore(path.resolve(process.env.FACTORY_RUN_STORE));
    return new FactoryOrchestrator(store).retry(id);
  }
  const client = GitHubClient.fromEnv(process.env);
  const [run] = await githubRuns(client, id);
  if (!run) throw new Error(`Factory run ${id} does not exist.`);
  const store = createGitHubFactoryRunStore(client, run.task.issueNumber, botLogin());
  return new FactoryOrchestrator(store).retry(id);
}

async function githubRuns(client: GitHubClient, id?: string): Promise<FactoryRun[]> {
  const runs = new Map<string, FactoryRun>();
  for (const comment of await client.listRepositoryIssueComments()) {
    if (comment.user?.login !== botLogin()) continue;
    const run = parseFactoryRunComment(comment.body);
    if (!run || run.task.repository !== repository || (id && run.id !== id)) continue;
    runs.set(run.id, run);
  }
  return [...runs.values()];
}

function botLogin(): string {
  return process.env.REVIEW_BOT_LOGIN ?? 'github-actions[bot]';
}

main().catch((error: unknown) => {
  console.error(`[flowly-factory] ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
