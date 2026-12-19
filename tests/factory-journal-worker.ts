/**
 * Child process for tests/factory-journal.test.ts. Each call opens the shared
 * SQLite run journal in its own process, runs one operation, and prints a JSON
 * result, so the tests check real cross-process behavior, not an in-memory lock.
 */
import { existsSync, writeFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { FactoryOrchestrator } from '../factory/orchestrator.ts';
import { SqliteFactoryRunStore } from '../factory/sqlite-store.ts';

type Operation =
  | { op: 'race'; runId: string; name: string; barrier: string }
  | { op: 'claim' | 'resume-verification'; runId: string; holder: string; now: number }
  | { op: 'implement'; runId: string; holder: string; now: number; commitSha: string }
  | { op: 'push'; runId: string; holder: string; now: number; commitSha: string };

const [databasePath, input] = process.argv.slice(2);
const operation = JSON.parse(input!) as Operation;
const store = new SqliteFactoryRunStore(databasePath!);

try {
  process.stdout.write(JSON.stringify({ ok: true, value: await run(operation) }));
} catch (error) {
  process.stdout.write(
    JSON.stringify({ ok: false, error: error instanceof Error ? error.name : String(error) }),
  );
} finally {
  store.close();
}

async function run(operation: Operation): Promise<unknown> {
  if (operation.op === 'race') {
    // Read the version, then wait until every worker has read it before writing.
    const current = (await store.load(operation.runId))!;
    writeFileSync(`${operation.barrier}.ready-${operation.name}`, '');
    while (!existsSync(`${operation.barrier}.go`)) await delay(5);
    await store.save(
      { ...current, version: current.version + 1, failure: operation.name },
      current.version,
    );
    return operation.name;
  }
  const orchestrator = new FactoryOrchestrator(store, {
    holder: operation.holder,
    now: () => operation.now,
  });
  switch (operation.op) {
    case 'claim':
      return (await orchestrator.beginImplementation(operation.runId)).implementationLease?.attempt;
    case 'resume-verification':
      return (await orchestrator.resumeVerification(operation.runId)).implementationLease?.attempt;
    case 'implement':
      return (
        await orchestrator.recordImplementation(operation.runId, {
          workspaceId: `${operation.runId}-a1`,
          commitSha: operation.commitSha,
          changedFiles: ['factory/store.ts'],
          commands: [],
        })
      ).state;
    case 'push': {
      const run = await orchestrator.get(operation.runId);
      // The intent is journaled before perform, so a fenced worker never reaches it.
      await orchestrator.runEffect(
        operation.runId,
        { kind: 'push', branch: run.branch!, commitSha: operation.commitSha },
        { perform: async () => ({}), reconcile: async () => null },
      );
      return (await orchestrator.get(operation.runId)).effects?.[0]?.attempt;
    }
  }
}
