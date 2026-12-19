import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { describe, test } from 'node:test';
import { promisify } from 'node:util';
import { FactoryOrchestrator, IMPLEMENTATION_LEASE_MS } from '../factory/orchestrator.ts';
import { FACTORY_RUN_DB_SCHEMA_VERSION, SqliteFactoryRunStore } from '../factory/sqlite-store.ts';
import type { FactoryRun } from '../factory/types.ts';

const execFileAsync = promisify(execFile);
const WORKER = path.join(import.meta.dirname, 'factory-journal-worker.ts');
const COMMIT = 'a'.repeat(40);
const task = {
  issueNumber: 179,
  title: 'Add a run journal',
  body: 'Journal runs and effects.',
  repository: 'jellydn/flowly',
};

describe('SqliteFactoryRunStore', () => {
  test('four processes that race one expected version produce one winner', async () => {
    await withDatabase(async (databasePath, directory) => {
      const store = new SqliteFactoryRunStore(databasePath);
      const { run } = await new FactoryOrchestrator(store).start(task);
      store.close();
      const barrier = path.join(directory, 'barrier');
      const names = ['a', 'b', 'c', 'd'];

      const results = names.map((name) =>
        worker(databasePath, { op: 'race', runId: run.id, name, barrier }),
      );
      // Every process has read version 1 before any process writes.
      while (!names.every((name) => existsSync(`${barrier}.ready-${name}`))) await delay(10);
      await writeFile(`${barrier}.go`, '');
      const outcomes = await Promise.all(results);

      const winners = outcomes.filter((outcome) => outcome.ok);
      assert.equal(winners.length, 1, JSON.stringify(outcomes));
      assert.ok(outcomes.filter((outcome) => !outcome.ok).every((o) => o.error === 'Error'));
      const reopened = new SqliteFactoryRunStore(databasePath);
      const saved = await reopened.load(run.id);
      assert.equal(saved?.version, 2);
      assert.equal(saved?.failure, winners[0]!.value);
      assert.deepEqual(
        reopened.revisions(run.id).map((revision) => revision.version),
        [1, 2],
      );
      reopened.close();
    });
  });

  test('an expired lease fences the old worker process out of a push', async () => {
    await withDatabase(async (databasePath) => {
      const store = new SqliteFactoryRunStore(databasePath);
      const run = await plannedRun(store);
      store.close();
      const start = Date.now();
      const later = start + IMPLEMENTATION_LEASE_MS;
      const old = { runId: run.id, holder: 'old', commitSha: COMMIT };

      assert.deepEqual(await worker(databasePath, { op: 'claim', ...old, now: start }), {
        ok: true,
        value: 1,
      });
      assert.equal(
        (await worker(databasePath, { op: 'implement', ...old, now: start })).value,
        'verifying',
      );
      // The old lease expired; no other process has claimed the run yet.
      assert.deepEqual(await worker(databasePath, { op: 'push-intent', ...old, now: later }), {
        ok: false,
        error: 'FactoryLeaseLostError',
      });
      const fresh = { runId: run.id, holder: 'new', now: later };
      assert.deepEqual(await worker(databasePath, { op: 'resume-verification', ...fresh }), {
        ok: true,
        value: 2,
      });
      // By its own clock the old lease is still live, but the journal has the new holder.
      assert.deepEqual(await worker(databasePath, { op: 'push-intent', ...old, now: start + 1 }), {
        ok: false,
        error: 'FactoryLeaseLostError',
      });
      assert.deepEqual(
        await worker(databasePath, { op: 'push-intent', ...fresh, commitSha: COMMIT }),
        { ok: true, value: 2 },
      );
    });
  });

  test('a backup restores runs, revisions, and later saves in a new location', async () => {
    await withDatabase(async (databasePath, directory) => {
      const store = new SqliteFactoryRunStore(databasePath);
      const run = await plannedRun(store);
      // The documented online backup: a consistent copy while the worker may run.
      const backupPath = path.join(directory, 'backup.db');
      const source = new DatabaseSync(databasePath);
      source.prepare('VACUUM INTO ?').run(backupPath);
      source.close();
      store.close();
      await rm(databasePath);
      await rm(`${databasePath}-wal`, { force: true });
      await rm(`${databasePath}-shm`, { force: true });

      const restoredPath = path.join(directory, 'restored', 'runs.db');
      await mkdir(path.dirname(restoredPath));
      await copyFile(backupPath, restoredPath);
      const restored = new SqliteFactoryRunStore(restoredPath);
      const loaded = await restored.load(run.id);
      assert.deepEqual(loaded, JSON.parse(JSON.stringify(run)));
      assert.equal(restored.revisions(run.id).length, run.version);

      const next = await new FactoryOrchestrator(restored).beginImplementation(run.id);
      assert.equal(next.version, run.version + 1);
      assert.equal(next.events?.at(-1)?.type, 'stage.started');
      restored.close();
    });
  });

  test('refuses a database from a newer schema version', async () => {
    await withDatabase(async (databasePath) => {
      new SqliteFactoryRunStore(databasePath).close();
      const db = new DatabaseSync(databasePath);
      db.exec(`PRAGMA user_version = ${FACTORY_RUN_DB_SCHEMA_VERSION + 1}`);
      db.close();
      assert.throws(() => new SqliteFactoryRunStore(databasePath), /Upgrade Flowly/);
    });
  });
});

async function plannedRun(store: SqliteFactoryRunStore): Promise<FactoryRun> {
  const orchestrator = new FactoryOrchestrator(store);
  const { run } = await orchestrator.start(task);
  await orchestrator.classify(run.id, {
    actionable: true,
    type: 'feature',
    priority: 'high',
    complexity: 'large',
    missingInformation: [],
  });
  return orchestrator.plan(run.id, {
    summary: 'Journal runs',
    steps: ['Add the store'],
    acceptanceCriteria: [{ description: 'One writer wins.' }],
    verificationCommands: ['npm test'],
  });
}

async function worker(
  databasePath: string,
  operation: Record<string, unknown>,
): Promise<{ ok: boolean; value?: unknown; error?: string }> {
  const { stdout } = await execFileAsync(
    process.execPath,
    ['--import', 'tsx', WORKER, databasePath, JSON.stringify(operation)],
    { encoding: 'utf8' },
  );
  return JSON.parse(stdout);
}

async function withDatabase(
  work: (databasePath: string, directory: string) => Promise<void>,
): Promise<void> {
  const directory = await mkdtemp(path.join(tmpdir(), 'flowly-journal-'));
  try {
    await work(path.join(directory, 'runs.db'), directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
