# 40. Time to PR ends when the run is human-ready

Date: 2026-12-20

## Status

Proposed

## Context

[ADR 0014](./0014-flowly-builds-flowly-milestone.md) measures time from
admission until the draft PR is ready for human review.
[ADR 0025](./0025-factory-outcome-metrics.md) ends that interval at the first
published draft PR. Since [ADR 0029](./0029-github-checks-on-draft-pr-head.md),
a run with a `github` block in `.flowly/checks.json` is human-ready only when
its configured GitHub checks pass on the exact PR head, which can take minutes
and can start repair rounds. The metric did not count that time, and a run
whose checks failed still counted as a fast PR (#264).

With the default Actions `GITHUB_TOKEN`, GitHub starts no workflow on a PR the
factory opens, so the checks end as `missing`. That says nothing about the
change, and such a run never reaches human-ready until the factory publishes
with an App token.

## Decision

1. **Events carry the check outcome.** `run.completed` and the `stage.failed`
   event that stops a run at `pr-created` get `metadata.githubChecks`, the
   outcome of the run's GitHub checks observation (`pass`, `fail`, `missing`,
   `timeout`, or `moved`). A run without a `github` block has no such field.
2. **The end point depends on what the task observed.** One task is one issue,
   as in ADR 0025.

   | Task                                                        | Time to PR                                            |
   | ----------------------------------------------------------- | ----------------------------------------------------- |
   | A `run.completed` with `githubChecks: pass`                 | Ends at the first such event (`checks-passed`)        |
   | No GitHub checks observation                                | Ends at the first published draft (`draft-published`) |
   | Latest observation `missing`                                | Pending: no sample, and the status stays `unknown`    |
   | Latest observation `fail`, `timeout`, or `moved`, no `pass` | Not human-ready: no sample, listed by task            |

   Approval wait starts at the same end point.

3. **The report says which end each sample used.** `timeToPr.sampleEnds`
   lists each sample with its task, minutes, and end point, and
   `timeToPr.pending` and `timeToPr.notHumanReady` list the other tasks. The
   text report prints the counts and one line per sample.

## Consequences

### 📋 Positive

- Time to PR includes the wait for GitHub checks and the repair rounds they
  start, as ADR 0014 defines it.
- A draft PR with red checks no longer counts as a fast PR.
- A run on the default token stays visible as pending instead of counting as
  a failure or disappearing.

### 📋 Negative

- Events written before this change have no `githubChecks` field, so their
  samples still end at draft publication.
- While a run waits for its checks, nothing yet records that it has a
  `github` block, so a report taken during the wait ends that task at its
  draft. The next report, after the outcome, corrects it.
- A task whose checks failed and whose repair round is still running counts
  as not human-ready until a later round passes.
