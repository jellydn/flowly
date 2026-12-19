import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { after, describe, test } from 'node:test';
import { evaluateFactoryAutonomy } from '../factory/autonomy.ts';
import { encodeFactoryRunComment } from '../factory/run-state-store.ts';
import { SqliteFactoryRunStore } from '../factory/sqlite-store.ts';
import { FileFactoryRunStore } from '../factory/store.ts';
import type { FactoryAutonomyEvent, FactoryAutonomyPolicy, FactoryRun } from '../factory/types.ts';

const repository = 'jellydn/flowly';
const policy: FactoryAutonomyPolicy = {
  version: 'repo-policy-v2',
  promotionEnabled: false,
  defaultLevel: 'publish-draft-pr',
  maximumLevel: 'publish-draft-pr',
  minimumSamples: { implementAndVerify: 1, publishDraftPr: 1 },
  promotionThresholds: {
    verificationSuccessRate: 1,
    reviewReadyRate: 1,
    publicationSuccessRate: 1,
  },
  demotions: {
    'verification-failure': 'plan-only',
    'review-failure': 'implement-and-verify',
    'security-failure': 'plan-only',
  },
};
const directory = await mkdtemp(path.join(tmpdir(), 'flowly-factory-cli-'));
const servers: Server[] = [];

after(async () => {
  for (const server of servers) server.close();
  await rm(directory, { recursive: true, force: true });
});

describe('factory runs explain CLI', () => {
  test('prints the stored autonomy explanation from every run store', async () => {
    // Created at 1 is outside the last 10 runs; created at 2 was audited under the old policy.
    const history = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11].map((createdAt) => {
      const events: Partial<Record<number, FactoryAutonomyEvent>> = {
        1: 'review-failure',
        2: 'security-failure',
        3: 'verification-failure',
      };
      const run = storedRun(`history-${createdAt}`, 100 + createdAt);
      const event = events[createdAt];
      if (event) run.autonomyEvents = [event];
      if (createdAt === 2) {
        run.autonomy = { ...evaluateFactoryAutonomy(policy, []), policyVersion: 'repo-policy-v1' };
      }
      run.events![0]!.timestamp = createdAt;
      return run;
    });
    const current = storedRun('run-current', 236);
    current.autonomy = evaluateFactoryAutonomy(policy, history);
    const old = storedRun('run-old', 35);
    const runs = [current, old];

    const fileStore = path.join(directory, 'runs');
    for (const run of runs) await new FileFactoryRunStore(fileStore).createOrGet(run);
    const database = path.join(directory, 'runs.db');
    const sqlite = new SqliteFactoryRunStore(database);
    for (const run of runs) await sqlite.createOrGet(run);
    sqlite.close();
    const githubUrl = await serveRunComments(runs);

    for (const env of [
      { FACTORY_RUN_STORE: fileStore },
      { FACTORY_RUN_DB: database },
      { GITHUB_API_URL: githubUrl, GITHUB_TOKEN: 'test-token' },
    ]) {
      const explained = await explain('run-current', env);
      assert.match(explained, /^Run run-current is /m);
      assert.match(
        explained,
        /^- verification-failure immediately demoted the run to at most plan-only\.$/m,
      );
      assert.match(
        explained,
        // The CLI prints the stored text, whether the window counts runs or run attempts.
        /^- review-failure no longer demotes: it appears only in .+ older than the last 10\.$/m,
      );
      assert.match(
        explained,
        /^- security-failure no longer demotes: it was recorded under policy repo-policy-v1, and changing the policy version to repo-policy-v2 reset it\.$/m,
      );

      const oldExplained = await explain('run-old', env);
      assert.match(oldExplained, /^Autonomy explanation: not recorded\.$/m);
      assert.doesNotMatch(oldExplained, /^- /m);
    }
  });
});

function storedRun(id: string, issueNumber: number): FactoryRun {
  return {
    id,
    task: { issueNumber, title: `Issue ${issueNumber}`, body: 'Body.', repository },
    state: 'completed',
    version: 1,
    updatedAt: 1_700_000_000_000,
    events: [
      {
        runId: id,
        sequence: 1,
        stage: 'run',
        type: 'run.started',
        timestamp: 1,
        attempt: 1,
        summary: 'Factory run started.',
        metadata: { repository, issueNumber },
      },
    ],
  };
}

async function serveRunComments(runs: FactoryRun[]): Promise<string> {
  const comments = runs.map((run, index) => ({
    id: index + 1,
    body: encodeFactoryRunComment(run),
    user: { login: 'github-actions[bot]' },
  }));
  const server = createServer((request, response) => {
    response.setHeader('content-type', 'application/json');
    response.end(JSON.stringify(request.url?.includes('page=1') ? comments : []));
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function explain(runId: string, env: NodeJS.ProcessEnv): Promise<string> {
  const { stdout } = await promisify(execFile)(
    process.execPath,
    ['--import', 'tsx', 'scripts/factory.ts', 'runs', 'explain', runId],
    {
      env: {
        PATH: process.env.PATH,
        GITHUB_REPOSITORY: repository,
        ...env,
      },
    },
  );
  return stdout;
}
