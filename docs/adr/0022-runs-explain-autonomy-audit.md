# 22. `runs explain` reads the stored autonomy audit

Date: 2026-12-19

## Status

Accepted

## Context

ADR 0019 added explanation lines to a run's autonomy audit. They say which
configured events demote the run and why an event in the history no longer
demotes: it is older than the demotion window, or a policy version change reset
a `security-failure`. The lines are stored in the run snapshot as
`autonomy.explanation`.

`npm run factory -- runs explain <id>` (ADR 0008) read only the append-only
event log. The log records each gate decision, its reason, and the policy
version, but not the audit explanation. An operator could not see why a
demotion applied or stopped (issue #236).

Two sources can carry the lines to the command:

- Copy the explanation into a `gate.evaluated` event. This changes the event
  schema, and runs saved before the change still have no lines.
- Read the run snapshot that the command already loads from each store. The
  GitHub store, `FACTORY_RUN_STORE`, and `FACTORY_RUN_DB` all keep the audit in
  the snapshot.

## Decision

- `runs explain` loads the whole run snapshot from the selected store and
  prints its `autonomy.explanation` lines after the event-derived explanation,
  under `Autonomy explanation:`.
- When a run has no autonomy audit, or its explanation is empty, the command
  prints `Autonomy explanation: not recorded.` It does not print an empty
  list and does not fail.
- The event log and its schema do not change. `explainFactoryRun` keeps its
  signature; the CLI adds the audit lines.
- The command prints the stored lines as they are, so it follows any change to
  the audit wording without a change of its own.
- The command stays read-only. It does not change autonomy decisions, gates,
  or publication.

## Consequences

### 📋 Positive

- An operator sees each active demotion and each expired or reset demotion
  with its reason, from every run store.
- Runs saved before ADR 0019 still explain.

### 📋 Negative

- The audit lines show the autonomy evaluation stored with the run. They do
  not recompute it against the current history or policy.
- The explanation lives in the snapshot, not the append-only log, so another
  consumer of the event log alone still does not see it.
