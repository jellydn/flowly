# Factory run journal runbook

The run journal is an opt-in SQLite database for **one supervised factory worker
on the user's VPS** ([ADR 0016](./adr/0016-factory-run-effect-journal.md),
[ADR 0010](./adr/0010-vps-pilot-and-provider-policy.md)). It holds every factory
run, every revision of each run, and the journal of remote effects (push, draft PR,
and the delete of an earlier attempt's branch). This runbook does not assume that a VPS backup exists already.

Set `FACTORY_RUN_DB` to the database path. Do not set `FACTORY_RUN_STORE` too.

```bash
FACTORY_RUN_DB=/srv/flowly/state/factory-runs.db npm run run-factory
FACTORY_RUN_DB=/srv/flowly/state/factory-runs.db npm run factory -- runs explain <run-id>
```

## The journal is the authority; the issue comment is a mirror

In this mode the worker writes each run snapshot to the journal first. It then
copies the snapshot to the hidden comment on the source issue, so people can see
the run on GitHub. The comment is not a lock, and the worker never reads it back.
If GitHub rejects a mirror write, the worker logs it and continues. With
`FLOWLY_EXECUTOR=smolvm` the worker makes no GitHub writes, so there is no mirror.

GitHub Actions does not use the journal: a runner disk does not survive a new job.
Actions keeps the comment store and the one-writer concurrency group
([ADR 0013](./adr/0013-shared-state-store-concurrency.md)).

## Persistent mount

- Put the database on a disk that survives a restart and a redeploy, such as
  `/srv/flowly/state`. Do not put it in a container layer, `/tmp`, or a factory
  workspace root.
- SQLite runs in WAL mode, so the directory also holds `factory-runs.db-wal` and
  `factory-runs.db-shm`. Keep all three files on the same local file system. Do
  not use a network file system: SQLite locks are reliable only on one host.
- Give the directory to the worker's service user only (`chmod 700`). Anyone who
  can write the file can change run state.
- Run one supervised worker. Other processes on the same host, such as
  `npm run factory -- runs …`, can open the file at the same time safely.
- Put the candidate store (`FACTORY_CANDIDATE_STORE`) and the workspace records
  (`FACTORY_WORKSPACE_STORE`) on the same persistent mount. When a clone is lost,
  the next attempt restores its candidate from there before the checks run
  ([ADR 0034](./adr/0034-candidate-restore-after-worker-loss.md)).

## Encrypted off-host backups

Take a consistent copy while the worker runs with `VACUUM INTO`, then encrypt it
before it leaves the host. The example uses [age](https://age-encryption.org);
any tool with public-key encryption works.

```bash
set -euo pipefail
stamp=$(date -u +%Y%m%dT%H%M%SZ)
copy=/srv/flowly/backup/factory-runs-$stamp.db
sqlite3 /srv/flowly/state/factory-runs.db "VACUUM INTO '$copy'"
age -r "$FLOWLY_BACKUP_RECIPIENT" -o "$copy.age" "$copy"
rm "$copy"
# Then copy $copy.age to off-host storage, such as an object store bucket.
```

- Use the public recipient key on the VPS. Keep the private identity key off the
  VPS, so a compromised host cannot read old backups.
- Run the backup on a timer, for example every hour, and after every release.
- Check each backup: decrypt one copy on another machine and run
  `sqlite3 <copy> "PRAGMA integrity_check"`.

## Secret recovery is separate

The journal holds run state only. It does not hold `GITHUB_TOKEN`, model keys,
or the backup identity key, and a backup does not restore them. Keep these
secrets in a separate store, such as a password manager, with their own recovery
procedure. Recover them before you restart the worker. Rotate any secret that was
on a host you think is compromised.

## Restore

1. Stop the worker.
2. Decrypt the latest backup on the host: `age -d -i <identity> -o factory-runs.db <copy>.age`.
3. Move the existing `factory-runs.db`, `-wal`, and `-shm` files out of the state
   directory. Do not delete them until the restore works.
4. Put the decrypted file at the `FACTORY_RUN_DB` path, owned by the service user.
5. Run `npm run factory -- runs list` and check the latest runs.
6. Start the worker. A run that was in progress replays from its last saved
   revision. An effect that shows `uncertain` is reconciled against GitHub before
   any new push or draft PR.

`tests/factory-journal.test.ts` runs this procedure on a disposable database: it
backs up with `VACUUM INTO`, deletes the original, restores the copy at a new
path, and saves the next revision.

## Retention

The journal keeps every revision of every run. One run adds a few dozen
revisions, so the file grows slowly. To remove old history, first take a backup,
then delete revisions of finished runs that you no longer need. Keep the latest
revision of each run: `factory_runs` holds it, so the run itself stays readable.

```sql
DELETE FROM factory_run_revisions
WHERE run_id IN (
  SELECT id FROM factory_runs
  WHERE json_extract(data, '$.state') IN ('completed', 'failed', 'needs-input')
    AND json_extract(data, '$.updatedAt') < (strftime('%s', 'now', '-90 days') * 1000)
)
AND version < (SELECT version FROM factory_runs WHERE id = run_id);
VACUUM;
```

A run can hold more than one attempt: `npm run factory -- runs retry <run-id>`
starts the next attempt of a failed run ([ADR 0021](./adr/0021-factory-run-retry.md)), and each
repair round of a policy with a `repair` block is one more attempt ([ADR 0024](./adr/0024-factory-repair-loop.md)).
Its effects carry `runAttempt`, so the push and draft PR of each attempt have
their own journal entries. After publication, a `delete-branch` entry records the
delete of an earlier attempt's branch, with that attempt as its `runAttempt`
([ADR 0037](./adr/0037-repair-cost-and-branch-cleanup.md)). Only a branch with a
confirmed push of that attempt gets one: an attempt that failed its checks
pushed nothing, and a branch that has a draft PR of the run is never deleted. A
branch that the capability denies is skipped before any entry is written. An `uncertain` one
whose branch has another commit stays `uncertain`: the run does not delete a
branch that someone else moved. The command writes the journal only; the issue mirror
shows the new attempt after the worker's next save.

Keep encrypted backups for as long as your policy requires, for example 30 days
of hourly copies and one copy each month for a year.

## Schema migration

The database records its schema version in `PRAGMA user_version`. Flowly creates
the tables on first open and refuses a database with a newer version than it
supports, so an old release cannot damage a newer file.

When a release changes the tables, it raises `FACTORY_RUN_DB_SCHEMA_VERSION` and
adds a migration step in `factory/sqlite-store.ts`. The step runs in one
transaction when the new release first opens the file. To upgrade:

1. Stop the worker and take a backup.
2. Deploy the new release and start the worker. It migrates the file.
3. If the release fails, stop it and restore the backup. Do not open a migrated
   file with the older release.
