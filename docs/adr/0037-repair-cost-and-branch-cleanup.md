# 37. Implementer cost reports and cleanup of earlier branches

Date: 2026-12-19

## Status

Proposed

## Context

The repair loop ([ADR 0024](./0024-factory-repair-loop.md)) can stop at a
spend limit, `maxSpendUsd`. It counts only the cost that the implementer
reports through `reportUsage`, and it stops when a round's cost is unknown.
Usage events ([ADR 0026](./0026-factory-usage-and-cost-events.md)) record the
same report. The Flue implementer runs `flue run` in a subprocess that prints
no usage, so every round's cost is unknown and a policy with `maxSpendUsd`
stops at the first repair.

The Flue runtime has the data: `useResponseFinish` gives the agent the usage
of each response, with tokens and a cost from the model's catalog price. For a
model that is not in its catalog, Flue makes a model with a price of 0, and
agent code cannot tell it from a free model.

Each repair round and each operator retry ([ADR 0021](./0021-factory-run-retry.md))
pushes its own `…-attempt-N` branch after its checks pass. After publication,
the branches of the earlier attempts stay on the remote until a person deletes
them.

## Decision

1. **The implementer agent writes its usage to a file that the trusted side
   gives it.** `runFlueImplementer` makes a temporary file outside the clone
   and sets `FACTORY_USAGE_PATH`. The agent's `useResponseFinish` hook writes
   one line per response: input tokens (cached prompt tokens included), output
   tokens, and the cost in USD.
   After the subprocess ends, also when it fails, the runner calls
   `reportUsage` once for each line. `reportUsage` now takes tokens as well as
   the cost, and the `usage.recorded` event of the implementer records both.
2. **An unknown cost still stops a limited loop.** A response with tokens and
   a cost of 0 has no cost in its line, because the model can be outside
   Flue's catalog. A line that does not parse, a negative or non-finite cost,
   and a missing file also leave the cost unknown. With `maxSpendUsd` set, the
   run then stops as before. The limit is checked only when a failed check or
   review would start another repair round, and it compares the spend so far,
   not a forecast. It prevents that next round; a round that passes still
   publishes, even when its cost reaches or passes the limit.
3. **A published run deletes the branches of its earlier attempts.** When the
   run is at `pr-created`, before it waits for GitHub checks, it deletes the
   branch of each earlier attempt that:
   - the run pushed, shown by a confirmed `push` effect of that attempt with
     the exact branch and commit;
   - has no draft PR of the run, so the published branch is never one;
   - is a `factory/*` branch that the implementer capability may mutate,
     checked before the journal records an intent.
4. **Each delete goes through the effect journal.** The new effect kind
   `delete-branch` is keyed by the earlier attempt it deletes, so each branch
   has its own entry ([ADR 0016](./0016-factory-run-effect-journal.md)). The
   delete is a Git push with `--force-with-lease=<ref>:<pushed commit>`, so the
   remote refuses it when the branch has another commit. On a replay, the run
   reads the branch: no branch confirms the delete, the pushed commit allows
   the call, and another commit means the run does not own the branch any
   more, so it stays.
5. **Cleanup does not fail a published run.** A remote error, a moved branch,
   or a denied capability keeps the branch: the run logs it, comments on the
   issue with the branch and the reason, and goes on to its checks. The
   comment hides the user and password of any URL in the reason. It is
   best-effort: a failed comment is logged and does not stop the run. A replay
   whose intent is already journaled was told before, so it only logs; a crash
   between the intent and the comment therefore drops that comment, which the
   job log still has. A run-store failure still fails the delivery, so the next
   delivery reconciles the intent. The `runs explain` projection shows each
   `delete-branch` entry, and its events keep the run's own branch in `branch`
   and the deleted branch in `effectBranch`.

This changes two consequences of earlier records: the implementer cost is
reported where Flue knows it (ADR 0024, ADR 0026), and the branches of earlier
rounds and retries no longer stay after publication (ADR 0021, ADR 0024).

## Consequences

### 📋 Positive

- A repair policy with `maxSpendUsd` works with a priced model, and cost per
  accepted PR (ADR 0025) counts implementer tokens and cost.
- The remote keeps one branch per published run, plus earlier branches that
  have a draft PR or that someone else changed.
- A replay does not delete a branch twice, and never deletes a branch that
  another push moved.

### 📋 Negative

- Flue's cost is a catalog price, not a provider bill, and its unit is the
  catalog's unit (USD for the built-in providers). It is still recorded as
  `reported`.
- A free model reports 0 with tokens, so its cost is unknown and a
  `maxSpendUsd` limit stops it. Use `maxRounds` alone with a free model.
- A run that completes while the remote still refuses an earlier branch keeps
  that branch, and its journal entry stays `uncertain`; the issue comment is
  the signal to delete it by hand. A branch that the capability denies gets no
  journal entry at all, because the check runs before the intent, and its
  comment repeats on each delivery that reaches cleanup.
- The smolvm executor does not push, so it has no branches to delete.
- Snapshots with a `delete-branch` effect do not parse in older Flowly
  versions. An older worker on the GitHub comment store skips an unreadable
  snapshot and would start a second run for the issue, and older file and
  SQLite readers fail on it. Update the worker and the `factory` CLI together
  and do not run an older worker against the same store afterwards, as with the
  schema additions of ADR 0016 and ADR 0021.
