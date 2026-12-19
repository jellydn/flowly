# Architecture Decision Records

This directory records significant architecture decisions for **Flowly**
using the [ADR](https://github.com/joelparkerhenderson/architecture-decision-record)
format. Each record captures the context, the decision, and the consequences.

## Index

| ADR                                               | Title                                                         | Status   |
| ------------------------------------------------- | ------------------------------------------------------------- | -------- |
| [0001](./0001-event-router.md)                    | GitHub event router for agent dispatch                        | Accepted |
| [0002](./0002-model-eval-benchmark.md)            | Model evaluation benchmark framework                          | Accepted |
| [0003](./0003-tool-composition-seam.md)           | Tool composition seam for the inspection tool set             | Accepted |
| [0004](./0004-live-eval-provider-seam.md)         | Live-eval provider seam                                       | Accepted |
| [0005](./0005-transcript-based-showcase.md)       | Transcript-based static showcase and Pages asset conventions  | Accepted |
| [0006](./0006-factory-capability-profiles.md)     | Least-capability profiles per factory stage                   | Accepted |
| [0007](./0007-factory-workspace-lifecycle.md)     | Isolated factory workspace lifecycle                          | Accepted |
| [0008](./0008-factory-operator-control-plane.md)  | Factory operator control plane                                | Accepted |
| [0009](./0009-factory-safety-evals.md)            | Adversarial factory safety evals                              | Accepted |
| [0010](./0010-vps-pilot-and-provider-policy.md)   | User-owned VPS pilot, simple approval and provider policy     | Accepted |
| [0011](./0011-projects-and-runners.md)            | Project identity and risk-based local and VPS runners         | Accepted |
| [0012](./0012-experimental-sprite-executor.md)    | Experimental opt-in Fly.io Sprite executor                    | Rejected |
| [0013](./0013-shared-state-store-concurrency.md)  | Concurrency contract for shared state stores                  | Accepted |
| [0014](./0014-flowly-builds-flowly-milestone.md)  | "Flowly builds Flowly" milestone and factory outcome measures | Proposed |
| [0015](./0015-sandboxed-native-verification.md)   | Sandboxed native verification                                 | Accepted |
| [0016](./0016-factory-run-effect-journal.md)      | Transactional run and effect journal for one worker           | Accepted |
| [0017](./0017-candidate-git-metadata-boundary.md) | Candidate Git metadata boundary                               | Accepted |
| [0018](./0018-usage-flows-and-issue-intake.md)    | Usage flows converge on one labeled-issue intake              | Accepted |
| [0019](./0019-factory-demotion-window.md)         | Factory autonomy demotions expire after 10 runs               | Accepted |
| [0020](./0020-local-project-registry.md)          | Local project registry and project-scoped state               | Accepted |
| [0021](./0021-factory-run-retry.md)               | Retry a failed factory run as a new attempt                   | Accepted |
| [0022](./0022-runs-explain-autonomy-audit.md)     | `runs explain` reads the stored autonomy audit                | Accepted |
| [0023](./0023-trusted-candidate-checks.md)        | Trusted checks for the exact candidate                        | Accepted |
| [0024](./0024-factory-repair-loop.md)             | Bounded review-and-repair loop inside one factory run         | Accepted |
| [0025](./0025-factory-outcome-metrics.md)         | Factory outcome metrics command                               | Proposed |
| [0029](./0029-github-checks-on-draft-pr-head.md)  | GitHub checks on the exact draft PR head before human-ready   | Accepted |

## Codebase map

ADR records capture _why_ a decision was made. For the _current_ state of the
codebase — layers, data flow, entry points, conventions, and concerns — see the
[codebase map](../../.planning/codebase/), especially the Decisions section of
[ARCHITECTURE.md](../../.planning/codebase/ARCHITECTURE.md). When a decision
changes the architecture, update both the ADR and the map so the two
documentation systems stay consistent.

## Conventions

- Number ADRs sequentially; never reuse or renumber.
- Status values: `Proposed`, `Accepted`, `Rejected`, `Deprecated`, `Superseded by ADR-N`.
- Add a row to the index above for every new record.
- Records are immutable once `Accepted` — record later changes in a new ADR.
- Cross-link with the codebase map: record the decision here and reflect it in
  `.planning/codebase/` (ARCHITECTURE.md Decisions section).

## Creating a new ADR

```bash
cp docs/adr/template.md docs/adr/0030-your-title.md
# fill in Context / Decision / Consequences, then add it to the index
# and cross-link it from .planning/codebase/ARCHITECTURE.md
```
