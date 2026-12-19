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

- `verification-failure`, `review-failure`, and `publication-failure` apply
  only while their run is one of the **10 most recently created** runs of the
  repository. Older events no longer demote.
- `security-failure` does not expire with the window. It demotes until a human
  resets it: a `security-failure` from an earlier run demotes only while that
  run's recorded `autonomy.policyVersion` equals the current policy `version`.
  The owner resets it by changing the policy version on purpose. A run with no
  recorded policy version still counts, so the check fails closed.
- Creation time is the timestamp of the run's first event. The event log is
  append-only and always starts with `run.started` when the run is created. Runs
  without an event log fall back to `updatedAt`. Equal times sort by run id, so
  the window is deterministic.
- When a configured event in the history no longer demotes, the audit
  explanation says why: the event is older than the last 10 runs, or a policy
  version change reset the `security-failure`.
- Promotion keeps its own sample rules: success rates still use every run in the
  history, and `minimumSamples` is unchanged.
- An event raised inside the current run (`applyFactoryAutonomyEvent`) still
  demotes that run immediately.
- The window size is a constant, not a policy field. A later record can make it
  configurable if a repository needs another size.

## Consequences

### 📋 Positive

- A repository recovers from a past verification, review, or publication
  failure after 10 newer runs, so promotion thresholds can apply again.
- A security failure keeps the repository demoted until a human decides to
  reset it.
- The window does not depend on the store's list order or on issue numbers.

### 📋 Negative

- The reset is coarse: changing the policy version resets every earlier
  `security-failure`, not one of them. There is no separate reset command.
- A policy version change made for another reason also resets security
  failures. Owners must check the history before they change the version.
- `evidence.events` in an autonomy audit lists only the events that still
  demote, not every event in the history.
- `npm run factory -- runs explain` does not print the audit explanation; the
  reason is in the run's stored `autonomy.explanation`.
