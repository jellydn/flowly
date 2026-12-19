# 14. "Flowly builds Flowly" milestone and factory outcome measures

Date: 2026-12-19

## Status

Proposed

## Context

Flowly can already take a `factory`-labeled issue through intake, plan,
implementation, verification, independent review, and one draft PR
([ADR 0006](./0006-factory-capability-profiles.md),
[ADR 0007](./0007-factory-workspace-lifecycle.md),
[ADR 0010](./0010-vps-pilot-and-provider-policy.md)). Two parts of a reliable
software factory are still missing:

- **Repair.** A `REQUEST_CHANGES` review or a failed check ends the run. No
  stage feeds the findings back to the implementer for another bounded attempt.
- **Shared measures.** The MVP research
  ([target and MVP](../research/software-factories/target-and-mvp.md)) defines
  delivery, acceptance, interventions, cost per accepted task, elapsed time, and
  recovery. It does not define a post-merge defect rate, and no command computes
  the measures from stored runs.

The roadmap issues (#177–#184, #193, #203) each improve one boundary. Without
one milestone and one set of measures, we cannot tell when the core loop is
reliable enough to start the deferred work (#186, #189, #190, #191).

## Decision

1. **The milestone is "Flowly builds Flowly".** A `factory`-labeled issue in
   `jellydn/flowly` goes through plan, implement, test, review, and repair, and
   ends as one draft PR that waits for human approval. Flowly never merges or
   approves its own PR. The goal package is
   [docs/goals/flowly-builds-flowly](../goals/flowly-builds-flowly/goal.md).
2. **Repair is a bounded loop inside one run.** Review findings and failed
   mandatory checks go back to the implementer as isolated evidence. Each round
   is a new attempt on the same run with the same lease rules. After the round
   limit, the run stops with a recorded reason. #193 owns this.
3. **Five measures decide progress.** All denominators include failed and
   cancelled attempts. An unknown value is reported as unknown, never as zero.

   | Measure                      | Definition                                                                                                                           |
   | ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
   | Task success rate            | Tasks whose draft PR a human accepts (merged or explicitly approved for the exact head), divided by all admitted tasks               |
   | Cost per accepted PR         | Model charges plus priced compute for every attempt and repair round of every admitted task, divided by accepted PRs; undefined at 0 |
   | Human interventions per task | Clarification, manual repair, retry, and policy-exception actions, divided by admitted tasks; routine final approval is separate     |
   | Time from issue to PR        | Admission (the `factory` label) to the draft PR being ready for review; report median and p95, and approval wait separately          |
   | Post-merge defect rate       | Merged factory PRs that are reverted or named by a `factory-defect` issue within 30 days of merge, divided by merged factory PRs     |

4. **Measures come from stored evidence.** Run events
   (`factory/events.ts`) and GitHub PR state are the only inputs. #183 adds the
   accounting and a deterministic command that computes the table from fixtures.
5. **Numeric targets are set before the first live pilot**, as the MVP research
   requires. The goal package proposes targets; the owner approves them.

## Consequences

### 📋 Positive

- Every roadmap PR can say which measure or safety gate it moves.
- Repair turns some failed runs into accepted PRs without hiding the extra
  cost, because repair rounds stay in the cost and intervention counts.
- The deferred project and runner work (#186, #189–#191) has a clear entry
  condition.

### 📋 Negative

- Post-merge defects depend on humans labeling `factory-defect` issues. A
  missing label undercounts defects.
- Ten held-out tasks with three attempts each are too few for strong
  statistical claims; the report shows raw counts.
- A repair loop adds model spend per task. The round limit and spend limit must
  stay small until the measures show it pays off.
