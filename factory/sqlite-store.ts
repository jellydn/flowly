import { DatabaseSync } from 'node:sqlite';
import { parseFactoryRun } from './schema.ts';
import { assertRunVersion, type FactoryRunStore } from './store.ts';
import type { FactoryRun } from './types.ts';

/** Raise this and add a step to `migrate` when the tables change. */
export const FACTORY_RUN_DB_SCHEMA_VERSION = 1;

/**
 * Opt-in run journal for one supervised worker on a persistent disk (ADR 0014).
 * Each save is one SQLite transaction: it checks the version, adds a row to the
 * revision journal, and replaces the snapshot together with its events. The
 * `(run_id, version)` key lets only one writer create a revision, also when
 * several processes open the same file. The snapshot JSON is the same as in the
 * other stores, so existing readers parse it unchanged.
 */
export class SqliteFactoryRunStore implements FactoryRunStore {
  private readonly db: DatabaseSync;

  constructor(filePath: string) {
    this.db = new DatabaseSync(filePath);
    // busy_timeout comes first: another process may hold the lock while this one opens.
    this.db.exec(`
      PRAGMA busy_timeout=5000;
      PRAGMA journal_mode=WAL;
      PRAGMA synchronous=FULL;
      PRAGMA foreign_keys=ON;
    `);
    migrate(this.db);
  }

  close(): void {
    this.db.close();
  }

  async load(id: string): Promise<FactoryRun | null> {
    return this.readOne('SELECT data FROM factory_runs WHERE id = ?', id);
  }

  async findByIssue(repository: string, issueNumber: number): Promise<FactoryRun | null> {
    return this.readOne(
      'SELECT data FROM factory_runs WHERE repository = ? AND issue_number = ?',
      repository,
      issueNumber,
    );
  }

  async listByRepository(repository: string): Promise<FactoryRun[]> {
    return this.db
      .prepare('SELECT data FROM factory_runs WHERE repository = ? ORDER BY issue_number')
      .all(repository)
      .map((row) => parseFactoryRun(JSON.parse(String(row.data))));
  }

  async createOrGet(run: FactoryRun): Promise<{ run: FactoryRun; created: boolean }> {
    return this.transaction(() => {
      const existing = this.findByIssueSync(run.task.repository, run.task.issueNumber);
      if (existing) return { run: existing, created: false };
      this.insertRevision(parseFactoryRun(run), true);
      return { run: structuredClone(run), created: true };
    });
  }

  async save(run: FactoryRun, expectedVersion: number): Promise<void> {
    const next = parseFactoryRun(run);
    this.transaction(() => {
      const current = this.findByIssueSync(next.task.repository, next.task.issueNumber);
      if (current && current.id !== next.id) {
        throw new Error(`Factory run ${next.id} does not own issue ${next.task.issueNumber}.`);
      }
      assertRunVersion(next, expectedVersion, current?.version ?? 0);
      this.insertRevision(next, !current);
    });
  }

  /** The snapshot of every saved version of a run, oldest first. */
  revisions(runId: string): FactoryRun[] {
    return this.db
      .prepare('SELECT data FROM factory_run_revisions WHERE run_id = ? ORDER BY version')
      .all(runId)
      .map((row) => parseFactoryRun(JSON.parse(String(row.data))));
  }

  private insertRevision(run: FactoryRun, isNew: boolean): void {
    const data = JSON.stringify(run);
    if (isNew) {
      this.db
        .prepare(
          'INSERT INTO factory_runs (id, repository, issue_number, version, data) VALUES (?, ?, ?, ?, ?)',
        )
        .run(run.id, run.task.repository, run.task.issueNumber, run.version, data);
    } else {
      this.db
        .prepare('UPDATE factory_runs SET version = ?, data = ? WHERE id = ?')
        .run(run.version, data, run.id);
    }
    this.db
      .prepare('INSERT INTO factory_run_revisions (run_id, version, data) VALUES (?, ?, ?)')
      .run(run.id, run.version, data);
  }

  private findByIssueSync(repository: string, issueNumber: number): FactoryRun | null {
    const row = this.db
      .prepare('SELECT data FROM factory_runs WHERE repository = ? AND issue_number = ?')
      .get(repository, issueNumber);
    return row ? parseFactoryRun(JSON.parse(String(row.data))) : null;
  }

  private readOne(sql: string, ...params: Array<string | number>): FactoryRun | null {
    const row = this.db.prepare(sql).get(...params);
    return row ? parseFactoryRun(JSON.parse(String(row.data))) : null;
  }

  /** `BEGIN IMMEDIATE` takes the write lock before the read, so check and write are one step. */
  private transaction<T>(work: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = work();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
}

function migrate(db: DatabaseSync): void {
  const row = db.prepare('PRAGMA user_version').get();
  const version = Number(row?.user_version ?? 0);
  if (version > FACTORY_RUN_DB_SCHEMA_VERSION) {
    throw new Error(
      `Factory run database has schema version ${version}; this Flowly supports ${FACTORY_RUN_DB_SCHEMA_VERSION}. Upgrade Flowly before you open it.`,
    );
  }
  if (version === FACTORY_RUN_DB_SCHEMA_VERSION) return;
  db.exec('BEGIN IMMEDIATE');
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS factory_runs (
        id TEXT PRIMARY KEY,
        repository TEXT NOT NULL,
        issue_number INTEGER NOT NULL,
        version INTEGER NOT NULL,
        data TEXT NOT NULL,
        UNIQUE (repository, issue_number)
      );
      CREATE TABLE IF NOT EXISTS factory_run_revisions (
        run_id TEXT NOT NULL REFERENCES factory_runs (id),
        version INTEGER NOT NULL,
        data TEXT NOT NULL,
        PRIMARY KEY (run_id, version)
      );
      PRAGMA user_version = ${FACTORY_RUN_DB_SCHEMA_VERSION};
    `);
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}
