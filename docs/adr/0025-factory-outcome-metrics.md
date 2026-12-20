# 25. Factory outcome metrics command

Date: 2026-12-19

## Status

Proposed

## Context

[ADR 0014](./0014-flowly-builds-flowly-milestone.md) defines five measures for the "Flowly builds Flowly"
milestone, and the owner approved their targets on 2026-12-19. Issue #183 must
report the held-out pilot against them. No command computes the measures today.
Run events (`factory/events.ts`) hold the run history, and GitHub holds PR,
review, revert, and `factory-defect` issue state.

Some inputs do not exist yet. No stage records model usage or cost on its
events, so every cost is unknown on `main`. A retry (#229, PR #237) and a
`needs-input` answer or repair round (#193) are still in progress. A manual
repair, such as a human push to a factory PR, has no event at all.

## Decision

1. **`npm run factory -- metrics [--json] [--as-of <date>]`** reads run events
   from the same store as `runs` (GitHub comments, `FACTORY_RUN_DB`, or
   `FACTORY_RUN_STORE`) and reads PRs, reviews, and `factory-defect` issues
   through `github/client.ts`. It prints a table with each target and
   `pass`, `fail`, or `unknown`, or the report as JSON.
2. **One pure function computes the report.** `computeFactoryMetrics` in
   `factory/metrics.ts` takes events, PR state, defect issues, and the report
   time, and returns the same report for the same input. Tests call it with
   fixtures.
3. **A task is one issue.** All runs, attempts, and repair rounds of an issue
   belong to one admitted task. Every run with an event is admitted, so failed
   and cancelled runs stay in every denominator.

   | Measure                      | Rule                                                                                                                                                                                                                                                                                                                                                                |
   | ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
   | Task success rate            | Accepted tasks / admitted tasks. A task is accepted when one of its draft PRs is merged, or has an `APPROVED` review by a human (not a bot) on the PR's current head commit.                                                                                                                                                                                        |
   | Cost per accepted PR         | Sum of `usage.cost` on every event of every attempt / accepted PRs. Undefined at 0 accepted PRs. Reported and estimated (`usage.costSource`) USD are summed separately. A usage record without a cost, and an attempt without any usage record, are each one unknown value.                                                                                         |
   | Human interventions per task | Interventions / admitted tasks. Final approvals are reported separately, one per accepted PR.                                                                                                                                                                                                                                                                       |
   | Time from issue to PR        | First `run.started` of the task to its first published draft PR (`publication.completed`, or a confirmed `draft-pr` effect); [ADR 0040](./0040-time-to-pr-ends-when-human-ready.md) ends it at `run.completed` when the run observed GitHub checks. Median averages the two middle values; p95 is the nearest rank. Approval wait runs from PR ready to acceptance. |
   | Post-merge defect rate       | Defective merged factory PRs / merged factory PRs whose result is known. A PR is defective when a merged PR reverts it, or a `factory-defect` issue names it, within 30 days of its merge. A clean PR merged less than 30 days ago is pending and stays out of the rate.                                                                                            |

4. **Unknown is never zero.** While any cost value is unknown, the cost
   measure shows the known total as a lower bound (`≥`) and its status is
   `unknown`, unless the lower bound already fails the target. A task with a
   PR but no admission or PR time is one unknown time value, and the time
   status stays `unknown`. The report gives each unknown count.
5. **Interventions come from events.** The command counts these today:

   | Kind               | Event                                                                                                               |
   | ------------------ | ------------------------------------------------------------------------------------------------------------------- |
   | `policy-exception` | `gate.evaluated` with `manualConfirmation: true` (now recorded on gate events)                                      |
   | `retry`            | `run.resumed` with `metadata.runAttempt`, which #229 writes. A lease resume has no `runAttempt` and does not count. |
   | any kind           | `operator.intervened` with `metadata.kind`                                                                          |

   `npm run factory -- intervention <run-id> <kind> [note]` appends an
   `operator.intervened` event for an action no other event records, such as a
   manual repair. In GitHub mode, run it only while no factory job runs for the
   issue, because the comment store is safe with one writer (ADR 0013).

6. **How later work counts.** #193 records a human answer to `needs-input` as
   `operator.intervened` with kind `clarification`, so it needs no new metric
   code. Its automatic repair rounds are not interventions: each round is a new
   `attempt` on the run, so its cost and time stay in the totals. A retry from
   #229 must not also be recorded as an operator event, or it counts twice.
7. **Revert detection.** A merged PR reverts a factory PR when its title or
   body says `Reverts owner/repo#N` (GitHub's revert button) or
   `This reverts commit <sha>` for the factory PR's merge commit. A
   `factory-defect` issue names a PR with `#N` or a `/pull/N` link.

## Consequences

### 📋 Positive

- The pilot report reproduces from stored evidence with one command.
- Failed, cancelled, retried, and repaired work stays in the totals.
- #193 and #229 add interventions without changing the metrics code.

### 📋 Negative

- Cost stays unknown until the model adapters and executors write
  `usage.cost` on their events. That is a separate change.
- The command reads at most 3,000 PRs. A factory PR older than that counts as
  not accepted.
- A revert pushed straight to `main` without a PR is not seen.
- Defects still depend on people labeling `factory-defect` issues (ADR 0014).
