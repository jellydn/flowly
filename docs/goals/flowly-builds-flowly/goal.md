# Goal: Flowly builds Flowly

**Status:** Targets and #183 scope approved by the owner on 2026-12-19. The
facts and plan stay open to change through the Plannotator commands below.

## Goal

Make Flowly a reliable, self-hosted AI software factory. A `factory`-labeled
GitHub issue in `jellydn/flowly` goes through plan, implement, test, review,
and repair, and ends as one draft PR that waits for human approval. Five
measures show whether the loop is reliable: task success rate, cost per
accepted PR, human interventions per task, time from issue to PR, and
post-merge defect rate.

## Shared understanding

- [facts.md](./facts.md) lists the testable outcomes.
  [facts.meta.json](./facts.meta.json) records which facts need automated checks.
- [plan.md](./plan.md) is the execution plan: issue waves, checks, and risks.
- [ADR 0014](../../adr/0014-flowly-builds-flowly-milestone.md) records the
  milestone and the measure definitions.
- The interview ([interview.json](./interview.json)) and fact review
  ([facts-review.json](./facts-review.json)) carry the answers inferred from the
  owner's brief. Run them through Plannotator to change any answer:

  ```bash
  plannotator setup-goal interview docs/goals/flowly-builds-flowly/interview.json --json
  plannotator setup-goal facts docs/goals/flowly-builds-flowly/facts-review.json --json
  plannotator annotate docs/goals/flowly-builds-flowly/plan.md --gate
  ```

## Done condition

The goal is done when all of these are true:

1. Issues #177, #178, #179, #180, #181, #182, #193, #203, #223, #229, and #183 are
   merged, or the owner closed them as not needed.
2. The held-out pilot from #183 (10 Flowly issues, 3 attempts each) ran with
   the merged code, and its raw results and measure report are committed.
3. Each of the five measures meets the target the owner approved in
   [plan.md](./plan.md#targets), and every safety fact in [facts.md](./facts.md)
   has a passing check.
4. No factory run merged or approved its own PR.

Launch it with `/goal docs/goals/flowly-builds-flowly/goal.md`.
