# 24. Bounded review-and-repair loop inside one factory run

Date: 2026-12-19

## Status

Accepted

## Context

A factory run that fails a check ends as `failed`, and an independent review
that requests changes only records a `review-failure` autonomy event. If the
autonomy gate still allows publication, the run publishes the draft PR anyway.
No stage sends the findings back to the implementer. The "Flowly builds Flowly"
milestone (ADR 0014, goal facts F1, F4, F5, F10) needs a bounded repair loop
inside one run, and #193 asks for a cap of three rounds with escalation to a
person after that.

A run that stops at `needs-input` is final: a new `factory` label delivery
returns the stored run and does nothing (goal fact F18).

[ADR 0021](./0021-factory-run-retry.md) already gives a run more than one
attempt: an operator retry moves the failed attempt to `previousAttempts`,
starts the next attempt at `planned` on a `…-attempt-N` branch and a fresh
clone, keys the effect journal by effect kind and run attempt, and counts each
attempt in autonomy history ([ADR 0019](./0019-factory-demotion-window.md)).

## Decision

1. **Repair is opt-in through the autonomy policy.** The policy file gets an
   optional `repair` block: `maxRounds` (0 to 3) and an optional `maxSpendUsd`.
   Without the block, a run behaves as before.
2. **A repair round is a new run attempt, started by the pipeline.** A failed
   check, or a review that is not ready for human review, calls
   `FactoryOrchestrator.repair`. It moves the round to `previousAttempts` with
   its implementation, review, and the autonomy event of its failure
   (`verification-failure` or `review-failure`), and starts the next attempt at
   `planned` on its own branch. The same plan, lease rules, attempt limit, and
   journal key of ADR 0021 apply. The run keeps its autonomy audit and gate
   decisions, so an event of an earlier round does not stop the next round of
   the same run. Later runs count each round as its own attempt, so no event is
   lost.
3. **The implementer gets isolated evidence only.** The repair request holds
   the round number, the reason, the reviewer findings and unmet acceptance
   criteria, and the failed check with the last 2,000 characters of its output.
   It never holds implementer scratch. Each round starts from a fresh clone of
   the base, and the reviewer sees the full diff of the new round.
4. **Limits stop the run without a PR.** When the next round would exceed
   `maxRounds`, or the known implementer spend has reached `maxSpendUsd`, the
   run becomes `failed` with the reason as its failure, and nothing publishes.
   Spend counts only the cost that the implementer reports. When `maxSpendUsd`
   is set and a round's cost is unknown, the run stops, because an unknown cost
   is not zero. An operator retry starts a new repair budget.
5. **The timeline shows every round.** `repair.started` records the round,
   reason, findings, and failed commands. `repair.completed` records the outcome
   of the round: `review-ready`, `changes-requested`, or `check-failed`. A stop
   records `stage.failed` with the reason. `runs explain` lists the rounds.
6. **A person answers `needs-input` on the issue.** When a delivery for a
   `needs-input` run has a changed issue title or body, the same run goes back
   to `queued` with the new text and is classified again. The event log records
   one `operator.intervened` event with `kind: clarification`, the human
   intervention that the #183 measures count, and `run.resumed`. A repair round
   is not an intervention: it is a new attempt, so its cost and time count. A
   delivery with an unchanged issue keeps the run as it is.

## Consequences

### 📋 Positive

- A run that fails a check or a review can still end as one draft PR, without a
  person and within a limit that the owner sets.
- Every round stays in the run for audit, cost, and intervention counts, and
  the draft PR stays idempotent per round.
- A run that needs input no longer needs a new issue.

### 📋 Negative

- Each round pushes to its own branch after its checks pass. The branches of
  earlier rounds stay on the remote until someone deletes them.
- Each round implements the full plan again from the base, because the clone
  cannot start from the commit of the round before. A round costs about as much
  as the first one.
- No production implementer reports its cost yet, so a policy with
  `maxSpendUsd` stops at the first repair. Use `maxRounds` alone until cost
  accounting (#183) exists.
- A run that stopped at a limit after review keeps `failed`; `runs retry` starts
  it again with a new review.
- The smolvm executor still makes no GitHub writes, so it does not publish a
  repaired run.
