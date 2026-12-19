# 30. Trusted evidence for each acceptance criterion

Date: 2026-12-19

## Status

Proposed

## Context

Issue [#203](https://github.com/jellydn/flowly/issues/203) and goal fact F9
(ADR 0014): the draft PR body must show each acceptance criterion with its
evidence status: passed, failed, or unverified.

Before this change, the independent reviewer (a model) wrote `satisfied` and
a free-text `evidence` line for each criterion, and the draft PR body showed
that judgment as a checked box. Nothing tied the checked box to a check that
ran, to a file in the candidate, or to a person. A reviewer could mark a
criterion satisfied when its check failed.

[ADR 0023](./0023-trusted-candidate-checks.md) already records trusted
`CheckEvidence` for one exact candidate and blocks publication on missing,
failed, or stale evidence. It does not say which check proves which
criterion. [ADR 0024](./0024-factory-repair-loop.md) gives each repair round a
new candidate, so evidence from an earlier round must not count.

## Decision

1. **The plan maps each criterion to evidence.** An acceptance criterion
   keeps its `description` and gets three optional fields:

   | Field          | Meaning                                                             |
   | -------------- | ------------------------------------------------------------------- |
   | `checks`       | Plan verification commands whose trusted results prove it           |
   | `artifacts`    | Repository paths that the candidate must change, such as a new test |
   | `manualReview` | Only a person can pass it                                           |

   The planner prompt asks for the mapping. Every criterion is required: a
   plan cannot mark one optional. A criterion's description is its key for
   reviewer judgments and operator decisions, so the planner schema rejects a
   plan with two equal descriptions and empty `checks` or `artifacts` entries.

2. **Only trusted records decide the status.** `criterionEvidence` in
   `factory/criterion-evidence.ts` reads three sources for the run's current
   candidate (`implementation.commitSha`):
   - a check passes only when `CheckEvidence` names this candidate, the
     command ran, did not time out, and exited 0. Missing evidence, evidence
     for another candidate, and a command that did not run give
     `unverified`. A failed or timed-out command gives `failed`. When the
     candidate changed check definitions, a passing check gives
     `unverified` (ADR 0023, item 5);
   - an artifact passes when the path, or a file under it, is in the changed
     files that trusted Git recorded for the candidate;
   - a `manualReview` criterion stays `unverified` until a person decides.

   One failed part fails the criterion. Any other part that is not passed
   leaves it `unverified`. A criterion with no mapping is `unverified`. The
   reviewer's judgment and the implementer's commands never decide a
   status; the PR body shows the reviewer's judgment next to it.

3. **A person decides with an audited record.**
   `npm run factory -- runs decide <run-id> <n> passed|failed --note <text>`
   calls `FactoryOrchestrator.decideCriterion`. It accepts only a `completed`
   run, so it never writes while the factory job still writes the run
   (ADR 0013). The decision records the
   criterion, the candidate SHA, the operator (`GITHUB_ACTOR` or the local
   user), the note, and the time, and the event log gets one
   `operator.intervened` event with `kind: criterion-review`. A person can
   fail any criterion and can pass one that trusted evidence leaves
   unverified. A person cannot pass a criterion with a failed check; fix the
   candidate instead. A decision applies only to its candidate, so a repair
   round or retry makes it stale. `by` is an audit label, not authentication:
   the right to decide is the right to write the run store, which is the bot
   token in GitHub mode and file access for the local stores, the same as
   `runs retry`.

4. **Verified completion needs every criterion to pass.** The draft PR body
   and `runs explain` show one line, such as
   `1 passed, 1 failed, 1 unverified. Verified completion: no.`, and then each
   criterion with its status and evidence lines. `review.completed`,
   `run.completed`, and each decision event carry the criteria and a
   `verified` flag, so `runs explain` reads them from events. A run without
   criteria is not verified.

5. **Existing boundaries stay.** This decision adds no verification engine
   and no new gate: ADR 0023 still decides whether a candidate can publish,
   the draft PR stays a draft, and Flowly never merges or approves. An
   unverified completion still opens the draft PR, because the PR is where a
   person reviews it.

## Consequences

### 📋 Positive

- A reader of the draft PR sees which criteria trusted evidence proves and
  which need a person, without reading the logs.
- A reviewer's claim cannot turn a failed check into a pass.
- Repair rounds and retries cannot reuse evidence or decisions from an
  earlier candidate.

### 📋 Negative

- The planner chooses the mapping. A planner can map a criterion to a check
  that does not test it. Owner mandatory checks (ADR 0023) and the human
  review of the draft PR remain the defence.
- An artifact proves only that the candidate changed the path, not that the
  change is correct.
- The draft PR body shows the status at publication. A later decision
  updates `runs explain` and the event log, not the PR body.
- ADR 0025 metrics do not count `criterion-review` as an intervention. It is
  review, like the final approval that ADR 0025 reports separately.
- Plans made before this change have no mapping, so their criteria show as
  unverified until a person decides them.
