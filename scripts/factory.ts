#!/usr/bin/env node
import { userInfo } from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { compareEvents, explainFactoryRun, projectFactoryRun } from '../factory/events.ts';
import { FactoryOrchestrator } from '../factory/orchestrator.ts';
import { createGitHubFactoryRunStore, parseFactoryRunComment } from '../factory/run-state-store.ts';
import { SqliteFactoryRunStore } from '../factory/sqlite-store.ts';
import { FileFactoryRunStore, type FactoryRunStore } from '../factory/store.ts';
import { factoryRunAttempt, type FactoryRun } from '../factory/types.ts';
import { GitHubClient } from '../github/client.ts';

const USAGE =
  'Usage: npm run factory -- runs list | show <run-id> | timeline <run-id> | explain <run-id> | retry <run-id> | decide <run-id> <criterion-number> passed|failed --note <text>';
const [command, subcommand, runId, ...rest] = process.argv.slice(2);
const repository = process.env.GITHUB_REPOSITORY;
if (!repository) throw new Error('GITHUB_REPOSITORY is required (owner/repo).');

async function main(): Promise<void> {
  if (command !== 'runs') {
    throw new Error(USAGE);
  }
  if (subcommand === 'list') {
    const events = eventsOf(await loadRuns());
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
    throw new Error('A run id is required for show, timeline, explain, retry, and decide.');
  }
  if (subcommand === 'decide') {
    const [number, decision, flag, ...note] = rest;
    if ((decision !== 'passed' && decision !== 'failed') || flag !== '--note' || !note.length) {
      throw new Error(USAGE);
    }
    const run = await updateRun(runId, (orchestrator) =>
      orchestrator.decideCriterion(runId, {
        number: Number(number),
        decision,
        by: process.env.GITHUB_ACTOR ?? userInfo().username,
        note: note.join(' '),
      }),
    );
    console.log(explainFactoryRun(run.events ?? []));
    return;
  }
  if (subcommand === 'retry') {
    const run = await updateRun(runId, (orchestrator) => orchestrator.retry(runId));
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
  const runs = await loadRuns(runId);
  const events = eventsOf(runs);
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
    // The stored audit, not the event log, holds why each demotion applies or expired (ADR 0022).
    const explanation = runs[0]?.autonomy?.explanation ?? [];
    if (explanation.length === 0) console.log('Autonomy explanation: not recorded.');
    else
      console.log(['Autonomy explanation:', ...explanation.map((line) => `- ${line}`)].join('\n'));
    return;
  }
  throw new Error(USAGE);
}

async function loadRuns(id?: string): Promise<FactoryRun[]> {
  if (process.env.FACTORY_RUN_DB) {
    const store = new SqliteFactoryRunStore(path.resolve(process.env.FACTORY_RUN_DB));
    try {
      return await readRuns(store, id);
    } finally {
      store.close();
    }
  }
  if (process.env.FACTORY_RUN_STORE) {
    return readRuns(new FileFactoryRunStore(path.resolve(process.env.FACTORY_RUN_STORE)), id);
  }
  return githubRuns(GitHubClient.fromEnv(process.env), id);
}

/**
 * Changes a run in the same store the worker uses: a retry (ADR 0021) or a
 * criterion decision (ADR 0030). In GitHub mode, run it only while no factory
 * job runs for the issue: the comment store is safe with one writer (ADR 0013).
 */
async function updateRun(
  id: string,
  change: (orchestrator: FactoryOrchestrator) => Promise<FactoryRun>,
): Promise<FactoryRun> {
  if (process.env.FACTORY_RUN_DB) {
    const journal = new SqliteFactoryRunStore(path.resolve(process.env.FACTORY_RUN_DB));
    try {
      return await change(new FactoryOrchestrator(journal));
    } finally {
      journal.close();
    }
  }
  if (process.env.FACTORY_RUN_STORE) {
    const store = new FileFactoryRunStore(path.resolve(process.env.FACTORY_RUN_STORE));
    return change(new FactoryOrchestrator(store));
  }
  const client = GitHubClient.fromEnv(process.env);
  const [run] = await githubRuns(client, id);
  if (!run) throw new Error(`Factory run ${id} does not exist.`);
  const store = createGitHubFactoryRunStore(client, run.task.issueNumber, botLogin());
  return change(new FactoryOrchestrator(store));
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

async function readRuns(store: FactoryRunStore, id?: string): Promise<FactoryRun[]> {
  if (!id) return store.listByRepository(repository!);
  const run = await store.load(id);
  return run ? [run] : [];
}

function eventsOf(runs: FactoryRun[]) {
  return runs.flatMap((run) => run.events ?? []).sort(compareEvents);
}

function botLogin(): string {
  return process.env.REVIEW_BOT_LOGIN ?? 'github-actions[bot]';
}

main().catch((error: unknown) => {
  console.error(`[flowly-factory] ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
