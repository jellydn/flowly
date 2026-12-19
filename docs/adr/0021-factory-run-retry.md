# 21. Retry a failed factory run as a new attempt of the same run

Date: 2026-12-19

## Status

Accepted

## Context

A factory run that ends in `failed`, for example because a check command
failed, was final for its issue. A new `factory` label delivery returned the
stored run, and no command reset it, so the only way to try again was a new
issue. No issue comment said which check failed (issue #229).

Every run store keeps one run per issue: the SQLite journal has a unique
`(repository, issue_number)` key, the file store has one file per issue, and the
GitHub store has one comment per issue. Duplicate deliveries depend on that key
to reuse the run.

The effect journal ([ADR 0016](./0016-factory-run-effect-journal.md)) keeps one
entry per effect kind. A second push on the same branch would meet the first
attempt's commit and stop with `FactoryEffectConflictError`.

Autonomy history ([ADR 0019](./0019-factory-demotion-window.md)) reads the
outcome and the autonomy events of each run. A retry must not erase them, and
the pilot (#183) counts every attempt for cost and interventions.

## Decision

1. **A retry is a new attempt of the same run.** `FactoryOrchestrator.retry`
   accepts only a `failed` run. It moves the failed attempt's outcome (failure,
   branch, implementation, autonomy audit and events, lease, execution) to
   `previousAttempts` and starts the next attempt at `planned` with the same
   plan. The run id, the issue key, and the event log stay. The event log gets
   `run.resumed` with the next event attempt number.
2. **Operators start it with `npm run factory -- runs retry <run-id>`.** The
   command uses the same store as the worker (`FACTORY_RUN_DB`,
   `FACTORY_RUN_STORE`, or the issue comment). The next `factory` label delivery
   runs the attempt. A second retry of the same attempt fails, because the run is
   no longer `failed`. In GitHub mode, run it only while no factory job runs for
   the issue ([ADR 0013](./0013-shared-state-store-concurrency.md)). In journal
   mode, the issue mirror shows the new attempt after the worker's next save.
3. **Each attempt starts from a fresh clone on its own branch.** Attempt _N_ ≥ 2
   uses `<branch>-attempt-N`. The lease attempt keeps counting across retries,
   so the workspace id is new and the workspace fence only goes up. The attempt
   limit (`FLOWLY_MAX_ATTEMPTS`) applies to the lease claims of one run attempt.
4. **The journal key is the effect kind and the run attempt.** Each effect
   records `runAttempt`; an entry without it belongs to attempt 1. Within one
   key, the checks of ADR 0016 do not change: a replay of the same branch and
   commit reconciles or returns the confirmed result, and another branch or
   commit stops the run. Entries of earlier attempts stay in the journal.
5. **Autonomy history counts each attempt.** `evaluateFactoryAutonomy` expands a
   run into one history entry per attempt. An earlier attempt keeps its own
   autonomy events, policy version, and start time. The demotion window of ADR
   0019 therefore counts the last 10 run attempts. The new attempt gets a new
   autonomy audit and capability audit.
6. **A failed check comments on the issue.** After verification fails, the
   progress publisher posts one comment with the attempt, the failed command and
   its exit code, the run id, the `runs explain` command, the Actions run link
   when it exists, and the retry command.

A `needs-input` run does not retry this way; #193 covers that.

## Consequences

### 📋 Positive

- An operator can try a failed issue again without a new issue, and the earlier
  attempt stays in the run for audit, cost, and intervention counts.
- A replayed push or draft PR of the new attempt stays idempotent, and an
  earlier attempt's push cannot conflict with it.
- A failed attempt keeps demoting autonomy for as long as ADR 0019 says.

### 📋 Negative

- Each retry opens a new branch and, on success, a draft PR on that branch. The
  branch of the failed attempt stays on the remote until someone deletes it.
- A retry keeps the plan. To plan again, open a new issue.
- The run snapshot grows with each attempt. The GitHub comment store has a size
  limit, so many retries of one issue can fill it.
- Snapshots with `previousAttempts` or `runAttempt` lose these fields in older
  Flowly versions.
