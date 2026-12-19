#!/usr/bin/env node
import path from 'node:path';
import process from 'node:process';
import {
  explainFactoryRun,
  projectFactoryRun,
  StoredFactoryEventLog,
  type FactoryRunEvent,
} from '../factory/events.ts';
import {
  computeFactoryMetrics,
  FACTORY_INTERVENTION_KINDS,
  factoryPullRequestNumbers,
  formatFactoryMetrics,
  type FactoryPullRequestState,
} from '../factory/metrics.ts';
import { createGitHubFactoryRunStore, parseFactoryRunComment } from '../factory/run-state-store.ts';
import { SqliteFactoryRunStore } from '../factory/sqlite-store.ts';
import { FileFactoryRunStore } from '../factory/store.ts';
import type { FactoryRun } from '../factory/types.ts';
import { GitHubClient } from '../github/client.ts';

const [command, subcommand, runId] = process.argv.slice(2);
const repository = process.env.GITHUB_REPOSITORY;
if (!repository) throw new Error('GITHUB_REPOSITORY is required (owner/repo).');

async function main(): Promise<void> {
  if (command === 'metrics') return printMetrics(process.argv.slice(3));
  if (command === 'intervention') return recordIntervention(process.argv.slice(3));
  if (command !== 'runs') {
    throw new Error(
      'Usage: npm run factory -- runs list | show <run-id> | timeline <run-id> | explain <run-id>',
    );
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
    throw new Error('A run id is required for show, timeline, and explain.');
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
  throw new Error(
    'Usage: npm run factory -- runs list | show <run-id> | timeline <run-id> | explain <run-id>',
  );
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
  const expectedBotLogin = process.env.REVIEW_BOT_LOGIN ?? 'github-actions[bot]';
  const runs = new Map<string, FactoryRun>();
  for (const comment of await GitHubClient.fromEnv(process.env).listRepositoryIssueComments()) {
    if (comment.user?.login !== expectedBotLogin) continue;
    const run = parseFactoryRunComment(comment.body);
    if (!run || run.task.repository !== repository || (id && run.id !== id)) continue;
    runs.set(run.id, run);
  }
  return [...runs.values()].flatMap((run) => run.events ?? []);
}

/** `metrics [--json] [--as-of <ISO date>]`: run events plus PR and `factory-defect` state (ADR 0025). */
async function printMetrics(args: string[]): Promise<void> {
  const asOf = args.indexOf('--as-of');
  const now = asOf >= 0 ? Date.parse(args[asOf + 1] ?? '') : Date.now();
  if (Number.isNaN(now)) throw new Error('--as-of needs an ISO date, such as 2026-12-19.');
  const events = await loadEvents();
  const client = GitHubClient.fromEnv(process.env);
  const factoryPrs = new Set(factoryPullRequestNumbers(events));
  const pullRequests: FactoryPullRequestState[] = [];
  for (const pr of await client.listPullRequests()) {
    if (!factoryPrs.has(pr.number) && !pr.merged_at) continue;
    const reviews = factoryPrs.has(pr.number)
      ? await client.listPullRequestReviews(pr.number)
      : undefined;
    pullRequests.push({
      number: pr.number,
      title: pr.title,
      body: pr.body ?? '',
      headSha: pr.head.sha,
      mergedAt: pr.merged_at ?? undefined,
      mergeCommitSha: pr.merge_commit_sha ?? undefined,
      reviews: reviews?.map((review) => ({
        state: review.state,
        commitId: review.commit_id ?? undefined,
        submittedAt: review.submitted_at ?? undefined,
        bot: review.user?.type === 'Bot' || Boolean(review.user?.login.endsWith('[bot]')),
      })),
    });
  }
  const defectIssues = (await client.listIssuesWithLabel('factory-defect')).map((issue) => ({
    number: issue.number,
    title: issue.title,
    body: issue.body ?? '',
    createdAt: issue.created_at,
  }));
  const report = computeFactoryMetrics({ now, events, pullRequests, defectIssues });
  console.log(
    args.includes('--json') ? JSON.stringify(report, null, 2) : formatFactoryMetrics(report),
  );
}

/**
 * `intervention <run-id> <kind> [note]` appends an `operator.intervened` event to
 * the run's store. In GitHub mode, run it only while no factory job runs for the
 * issue: the comment store is safe with one writer (ADR 0013).
 */
async function recordIntervention([id, kind, ...note]: string[]): Promise<void> {
  if (!id || !FACTORY_INTERVENTION_KINDS.some((known) => known === kind)) {
    throw new Error(
      `Usage: npm run factory -- intervention <run-id> <${FACTORY_INTERVENTION_KINDS.join('|')}> [note]`,
    );
  }
  const events = await loadEvents(id);
  const issueNumber = events.map((event) => event.metadata.issueNumber).find(Number.isInteger);
  if (events.length === 0 || typeof issueNumber !== 'number') {
    throw new Error(`Factory run ${id} has no recorded events.`);
  }
  const event = {
    runId: id,
    stage: 'run' as const,
    type: 'operator.intervened' as const,
    timestamp: Date.now(),
    attempt: Math.max(...events.map((item) => item.attempt)),
    summary: `Operator ${kind}${note.length > 0 ? `: ${note.join(' ')}` : '.'}`,
    metadata: { repository, issueNumber, kind },
  };
  if (process.env.FACTORY_RUN_DB) {
    const journal = new SqliteFactoryRunStore(path.resolve(process.env.FACTORY_RUN_DB));
    try {
      await new StoredFactoryEventLog(journal, repository!).append(event);
    } finally {
      journal.close();
    }
  } else {
    const store = process.env.FACTORY_RUN_STORE
      ? new FileFactoryRunStore(path.resolve(process.env.FACTORY_RUN_STORE))
      : createGitHubFactoryRunStore(
          GitHubClient.fromEnv(process.env),
          issueNumber,
          process.env.REVIEW_BOT_LOGIN ?? 'github-actions[bot]',
        );
    await new StoredFactoryEventLog(store, repository!).append(event);
  }
  console.log(`Recorded ${kind} on run ${id}.`);
}

main().catch((error: unknown) => {
  console.error(`[flowly-factory] ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
