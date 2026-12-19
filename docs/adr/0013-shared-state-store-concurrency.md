# 13. Concurrency contract for shared state stores

Date: 2026-12-19

## Status

Accepted

## Context

Three stores keep state that more than one process can share:

- `FileFactoryRunStore` (`FACTORY_RUN_STORE`) holds factory runs and their
  implementation leases. The smolvm executor requires one directory that all
  local `run-factory` processes share.
- `createGitHubFactoryRunStore` holds the same runs in a hidden issue comment.
- `createFileDeliveryStore` (`EVENT_ROUTER_STORE`) holds dispatched delivery ids
  for the event router ([ADR 0001](./0001-event-router.md)).

A TLA-ts model check (issues #216, #217, #218) found that each store checked
its state and then wrote in a separate step. Two processes could both pass the
check. Two factory workers could then claim the same lease attempt and use the
same clone, and a late write could roll a run back. Two routers could dispatch
one delivery twice, or one router could erase an id that the other saved.
`FileFactoryRunStore` serialized saves only through an in-memory queue, so it
protected one store instance, not one directory.

## Decision

1. **A file store that processes share does its check and its write under one
   lock file.** It uses `withFileLock` from `workspace.ts`, which
   `FileFactoryWorkspaceStore` already uses. `FileFactoryRunStore.save` and
   `createFileDeliveryStore().remember` follow this rule. Writes go to a
   temporary file with a unique name and are then renamed, so a reader never
   sees a partial file.
2. **`DeliveryStore.remember(id)` returns `Promise<boolean>`.** It returns
   `true` when it recorded a new id and `false` when the id was already
   recorded. The router treats `false` as a duplicate. The early `has(id)`
   check stays, so the router still reports a duplicate before route matching.
3. **The GitHub run store needs one writer per issue.** GitHub has no
   conditional comment update, so `save` checks the version and updates the
   comment in two API calls. The `factory` job's per-issue concurrency group in
   `event-router.yml` provides the single writer. The run journal (#179) will
   replace this store; until then #216 stays open for it.
4. **Workspace writes that can come from a stale lease attempt take a fence.**
   `suspend` and `retainForDebugging` accept the same optional `fence` as
   `complete`, `fail`, and `cancel` ([ADR 0007](./0007-factory-workspace-lifecycle.md)).

## Consequences

### 📋 Positive

- Local factory processes and routers that share a directory or file cannot
  claim one lease twice, dispatch one delivery twice, or lose a saved id.
- One lock helper serves all file stores, so the rule is the same everywhere.
- A custom `DeliveryStore` must now say whether it recorded the id, so the
  router can detect a race at the moment it records the delivery.

### 📋 Negative

- `DeliveryStore.remember` changes from `Promise<void>` to `Promise<boolean>`.
  A custom store must return the new value.
- The file delivery store reads the file on every call instead of once, and
  each save waits for the lock.
- `withFileLock` detects a dead lock holder by process id, so the lock is
  reliable only when the processes share one host.
- Running two writers for one issue against the GitHub run store, outside the
  workflow's concurrency group, is still unsafe.
