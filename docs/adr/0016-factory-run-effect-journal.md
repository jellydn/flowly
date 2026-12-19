# 16. Transactional run and effect journal for one supervised worker

Date: 2026-12-19

## Status

Accepted

## Context

`FactoryOrchestrator` needs `store.save(next, expectedVersion)` to be an atomic
compare-and-set. The implementation lease depends on it: a stale worker must
not claim an attempt that another worker holds, and a late write must not roll
the run back.

The GitHub comment store checks the version and writes the comment in two API
calls. GitHub has no conditional comment update, so the store is safe only with
one writer per issue ([ADR 0013](./0013-shared-state-store-concurrency.md),
issue #216). In Actions, the `factory` job's per-issue concurrency group gives
that one writer.

The accepted host for unattended runs is the user's VPS with one supervised
worker ([ADR 0010](./0010-vps-pilot-and-provider-policy.md)). That host has a
persistent disk, so a local transactional store is possible there.

The run also had no record of its remote side effects. A process that pushed
the branch or created the draft PR, and then died before its next save, left no
evidence of the call. A replay could not tell "not done" from "done but not
recorded".

## Decision

1. **An opt-in SQLite store is the run journal.** `SqliteFactoryRunStore`
   (`factory/sqlite-store.ts`) implements `FactoryRunStore`. `FACTORY_RUN_DB`
   selects it in `npm run run-factory` and `npm run factory -- runs …`. Each
   save is one `BEGIN IMMEDIATE` transaction. It checks the version, adds a row
   to `factory_run_revisions` with the unique key `(run_id, version)`, and
   replaces the snapshot together with its events. The snapshot JSON is the
   same as in the other stores, so existing readers parse it unchanged.
2. **Expired leases fence the old worker through the journal.** The orchestrator
   checks the lease on the snapshot at `expectedVersion`. A reclaim changes the
   version, so a stale worker's save fails. A push intent also needs the
   caller's live lease, so an attempt whose lease expired cannot start a push.
3. **Remote effects go through the journal.** `FactoryOrchestrator.runEffect` records an
   `uncertain` intent before the call and a `confirmed` result after it. The
   push intent names the branch and the exact commit. The draft-PR intent names
   the branch, and the run marker in the PR body identifies the PR. After a
   failed call, and on a replay of an `uncertain` intent, the run reads the
   exact remote result first:
   - The same commit on the branch, or a draft PR with this run's marker,
     confirms the effect. The run does not call the remote again.
   - No result allows the call.
   - Any other result, such as another commit on the branch or an unowned
     draft, stops the run with `FactoryEffectConflictError`.

   `runEffect(id, intent, { perform, reconcile })` is the only entry point, so
   a caller cannot journal an intent without the confirm step. The journal keeps
   one entry per effect kind. A later stage that needs a second effect of one
   kind, such as a repair push of a new commit, must extend that key first.
   A capability check that does not depend on the remote runs before the intent,
   so a denied call leaves no `uncertain` entry.

4. **The GitHub comment is a mirror in journal mode.** `withGitHubRunMirror`
   copies each saved snapshot to the issue comment so people can see the run on
   GitHub. The comment is not a lock, and nothing reads it back in this mode. A
   failed mirror write is reported and does not fail the run. The smolvm
   executor makes no GitHub writes, so it uses the journal without the mirror.
5. **Actions keeps the GitHub comment store.** A runner disk does not survive a
   new job, so Actions cannot use the journal. The one-writer rule of ADR 0013
   still applies there.

Operations (mounts, backups, secrets, retention, and schema migration) are in
the [run journal runbook](../factory-run-journal.md).

## Consequences

### 📋 Positive

- On the VPS, two processes that race one expected version produce one winner.
  A test runs this with real processes.
- A crash between a remote call and the next save leaves an `uncertain` effect.
  `npm run factory -- runs explain <id>` shows it, and a replay reconciles it.
  A replay does not create a second draft PR or lose the publication event.
- The journal keeps every revision, so an operator can see how a run changed.

### 📋 Negative

- The journal is safe for processes on one host only. It is not a distributed
  database, and it does not make effects exactly-once. A remote result that
  changes between the reconcile read and the next call is still possible.
- The operator owns the database file: its mount, backups, and retention.
- Actions mode still depends on the workflow concurrency group. This ADR
  accepts that as the documented one-writer rule and closes #216: the journal
  is the fix where more than one writer can exist.
- Snapshots that carry the new `effects` field and `effect.*` events do not
  parse in older Flowly versions.
