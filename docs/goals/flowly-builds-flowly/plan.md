# Plan: Flowly builds Flowly

## Approach

Keep the existing pipeline (`factory/pipeline.ts`: intake → plan → implement →
verify → review → draft PR) and close the gaps in dependency order. Safety and
recovery land first, then the repair loop, then measurement. Each issue lands
as small PRs that keep new behavior off by default, so `main` stays releasable.
Dependent issues use stacked PRs (gh-stack). Nothing merges without the owner.

## Waves

| Wave  | Issues                       | Delivers                                                                                    | Starts when                               | Facts           |
| ----- | ---------------------------- | ------------------------------------------------------------------------------------------- | ----------------------------------------- | --------------- |
| 0     | #216–#218 (PR #219)          | Race fixes for the file stores; GitHub store keeps one writer per issue                     | Done                                      | F8 (partial)    |
| 1     | #177, #178, #179, #180, #188 | Isolated verification, trusted Git, run/effect journal, operator approval, project identity | Running now                               | F3, F6, F7, F8  |
| 2     | #181                         | Mandatory checks bound to the exact candidate                                               | #177 merged                               | F6              |
| 2     | #193                         | Risk-adaptive review and bounded repair; smolvm path can publish a draft                    | Wave 1 safety PRs merged                  | F1, F4, F5, F10 |
| 3     | #182                         | Candidate evidence survives worker loss                                                     | #178, #179, #181 merged                   | F2, F8          |
| 3     | #203                         | Acceptance-criterion evidence in the PR body                                                | #181 merged                               | F9              |
| 4     | #183                         | Outcome accounting, metrics command, held-out pilot                                         | Accounting: now. Pilot: #177–#182 merged  | F11–F14         |
| 4     | #184                         | Optional ChatGPT subscription route check                                                   | #177, #178 merged; owner authorizes trial | none            |
| Later | #186, #189, #190, #191       | VPS resources, local worktrees, VPS intake, connected runners                               | Done condition met                        | none            |

#188 is not on the core loop path, but it already runs and does not block
other work.

## Steps and checks

1. **Wave 1 (running).** Each thread ends with a draft PR that has a phased
   plan, What / Why / How, a babysit-pr pass, a code-quality-review pass, and a
   visual-pr comment. Check: `npm run check` and `prek run --all-files` pass;
   the issue's acceptance criteria have tests (canaries for #177 and #178,
   real-process races for #179).
2. **#181 trusted checks.** Owner policy at the pinned base lists mandatory
   checks; evidence records command, digests, exit, and duration. Files:
   `factory/plan.ts`, `factory/implementation.ts`, `factory/verification.ts`.
   Check: tests show a plan cannot drop a mandatory check and a changed
   candidate invalidates old evidence.
3. **#193 review and repair.** Add a repair stage between review and publish:
   findings and failed checks become isolated evidence for the implementer;
   each round is a new attempt on the same lease; round and spend limits come
   from policy (`factory/autonomy.ts`). Add `repair.started` and
   `repair.completed` to `FACTORY_RUN_EVENT_TYPES`. Files: `factory/pipeline.ts`,
   `factory/review.ts`, `factory/events.ts`, `factory/smolvm-factory.ts`.
   Check: deterministic pipeline tests for one repaired run, one run that hits
   the round limit and publishes nothing, and an idempotent retry that reuses
   the same draft PR.
4. **#182 and #203.** Restore candidate evidence on a second worker; render
   per-criterion evidence in the PR body. Check: worker-loss test with no
   original directory; tests for missing, failed, stale, and passing evidence.
5. **#183 accounting (can start before the pilot).** Add a
   `npm run factory -- metrics` subcommand in `scripts/factory.ts` that reads
   run events and PR state and prints the five measures from
   [ADR 0014](../../adr/0014-flowly-builds-flowly-milestone.md). Record human
   interventions as operator events. Add the post-merge defect signal (revert
   or `factory-defect` issue within 30 days) to #183's scope. Check: fixture
   tests with failed, cancelled, repaired, unknown-cost, and reverted runs,
   with expected values worked out by hand.
6. **#183 pilot.** Pick 10 held-out Flowly issues before any tuning, run 3
   attempts each, commit raw results and the report. Check: the report
   reproduces from the committed raw results. This step needs owner approval
   because it makes live provider calls.

## Targets

Proposed; the owner approves or changes them before step 6.

| Measure                      | Proposed target            |
| ---------------------------- | -------------------------- |
| Task success rate            | ≥ 50% of admitted tasks    |
| Cost per accepted PR         | ≤ 5 USD                    |
| Human interventions per task | ≤ 1                        |
| Time from issue to PR        | Median ≤ 60 min, p95 ≤ 3 h |
| Post-merge defect rate       | ≤ 10% within 30 days       |

## Risks and open questions

- **Targets need owner approval.** The numbers above are a starting proposal.
- **#183 scope change.** Post-merge defect rate is not in #183 today. The plan
  adds it there instead of opening a new issue.
- **ADR number clashes.** Wave 1 threads may also add ADRs. The second PR to
  merge must renumber its record.
- **Defect undercount.** The defect rate depends on people labeling
  `factory-defect` issues.
- **Free default model.** The default factory model is an OpenRouter free
  endpoint that can log prompts. Flowly is public, so this is acceptable for
  Flowly itself, but not for private repositories.
- **Small sample.** 30 attempts give raw counts, not strong statistics.
