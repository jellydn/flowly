# 19. Factory autonomy demotions expire after 10 runs

Date: 2026-12-19

## Status

Accepted

## Context

A repository autonomy policy (`FACTORY_AUTONOMY_POLICY`, `factory/autonomy.ts`)
demotes a run when a configured event (`verification-failure`, `review-failure`,
`security-failure`, `publication-failure`) appears in the repository's run
history. Before this record, `summarizeFactoryOutcomes` collected events from
every run the store held. One failure therefore capped the repository forever,
and promotion thresholds could never take effect again (issue #223).

The run stores return history in no fixed order: the memory store uses insertion
order, the file store uses file names (issue numbers), and the GitHub store uses
comment order. `FactoryRun` has no creation-time field.

## Decision

- A demotion event applies only while its run is one of the **10 most recently
  created** runs of the repository. Older events no longer demote.
- Creation time is the timestamp of the run's first event. The event log is
  append-only and always starts with `run.started` when the run is created. Runs
  without an event log fall back to `updatedAt`. Equal times sort by run id, so
  the window is deterministic.
- Promotion keeps its own sample rules: success rates still use every run in the
  history, and `minimumSamples` is unchanged.
- An event raised inside the current run (`applyFactoryAutonomyEvent`) still
  demotes that run immediately.
- The window size is a constant, not a policy field. A later record can make it
  configurable if a repository needs another size.

## Consequences

### 📋 Positive

- A repository recovers from a past failure after 10 newer runs, so promotion
  thresholds can apply again.
- The window does not depend on the store's list order or on issue numbers.

### 📋 Negative

- A repository with a serious past failure (for example `security-failure`)
  regains its promoted level after 10 runs without a human decision. Operators
  who want a permanent cap must lower `maximumLevel` in the policy.
- `evidence.events` in an autonomy audit now lists only the events in the
  window, not every event in the history.
