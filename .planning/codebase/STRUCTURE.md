# Codebase Structure

**Analysis Date:** 2026-09-12

## Directory Layout

```
flowly/
├── agents/            # Flue agent definitions (repo assistant, PR reviewer, factory implementer)
├── tools/             # Read-only inspection tool factories + repository reader
├── investigation/     # Deterministic evidence-collection loop
├── planner/           # Plan → execute → reflect meta-tools
├── reliability/       # Retry / timeout / validation / failure-injection wrappers
├── review/            # PR review tools, schema, filters, limits, state
├── factory/           # Gated runs, capabilities, workspaces, events, and campaigns
├── github/            # Trusted GitHub client/adapter + event router
├── sentry/            # Sentry webhook intake that writes GitHub issues (ADR 0033)
├── index/             # TF-IDF and relationship repository indexes
├── memory/            # Repository-instinct schema, evidence engine, stores, and stage context
├── projects/          # Operator-owned local project registry and project-scoped state paths
├── ops-digest/        # Bounded Slack collection, frozen SQLite approval state, separate publisher
├── scripts/           # CI and operator CLI entrypoints
├── eval/              # Repository, model, and factory-security evaluations
├── demo/              # Feature-oriented runnable examples
├── docs/              # Hand-maintained docs page + ADRs
├── skills/            # Flue skills (analyzing-repositories)
├── tests/             # Node test-runner tests + helpers
├── .planning/         # Codebase map + internal planning docs
├── .github/workflows/ # CI + event-router/review/factory workflow + examples
├── sandbox.ts         # Empty toolset replacing default FS/shell tools
├── app.ts             # Flue 2 route map
├── flue.config.ts     # Flue config (target: node)
└── vite.config.ts     # @flue/vite build integration
```

## Directory Purposes

**`agents/`:**

- Purpose: Model-facing agents
- Contains: `repo-assistant.ts`, `pr-reviewer.ts`, `factory-implementer.ts`
- Key files: all three agent factories

**`tools/`:**

- Purpose: Read-only inspection tools and the repository boundary
- Contains: `list-files.ts`, `read-file.ts`, `search-code.ts`, `search-docs.ts`, `retrieve.ts`, `related-context.ts`, `search.ts` (scope-parameterized search factory), `repository.ts`, `contracts.ts`, `inspection-registry.ts`, `repository-search.ts`, `search-utils.ts`, `result-stats.ts`
- Key files: `repository.ts` (`RepositoryReader`, `StepBudget`), `contracts.ts` (`TOOL_LIMITS`)

**`investigation/`:**

- Purpose: Deterministic bounded loop with evidence, dedup, citations
- Contains: `loop.ts`, `types.ts`, `evidence.ts`, `answer.ts`, `call-tracker.ts`, `tool-execution.ts`, `tool-call.ts`
- Key files: `loop.ts` (`runInvestigation`), `types.ts`

**`planner/`:**

- Purpose: Plan/execute/reflect workflow, budget-free meta-tools
- Contains: `planner.ts`, `plan-run.ts`, `plan-store.ts`, `reflection.ts`, `types.ts`
- Key files: `planner.ts` (`create_plan`), `plan-run.ts` (programmatic executor + replan lifecycle)

**`reliability/`:**

- Purpose: Cross-cutting resilience and observability
- Contains: `resilient-tool.ts`, `retry.ts`, `fallback.ts`, `fallback-tool.ts` (search→read fallback seam), `errors.ts`, `validation.ts`, `observability.ts`, `failure-injection.ts`, `tool-invocation.ts`
- Key files: `resilient-tool.ts`, `errors.ts`

**`review/`:**

- Purpose: PR review domain (tools, schema, state, filters, limits)
- Contains: `review-tools.ts`, `schema.ts`, `pr-data.ts`, `diff.ts`, `filters.ts`, `limits.ts`, `review-state.ts`, `review-state-store.ts`, `specialists.ts`, `advisor.ts`, `model-runners.ts`, `pipeline.ts`
- Key files: `schema.ts` (ReviewResult), `pipeline.ts` (specialist/advisor orchestration), `review-tools.ts`

**`factory/`:**

- Purpose: Typed issue-to-PR state, trusted implementation/review/publication boundaries, autonomy policy, and multi-batch migration campaigns
- Contains: `types.ts`, `schema.ts`, `store.ts`, `run-state-store.ts`, `sqlite-store.ts`, `orchestrator.ts`, `autonomy.ts`, `capabilities.ts`, `capability-guard.ts`, `workspace-lifecycle.ts`, `workspace-store.ts`, `events.ts`, `metrics.ts`, `usage.ts`, `criterion-evidence.ts`, `campaign-types.ts`, `campaign-schema.ts`, `campaign-store.ts`, `campaign.ts`, `campaign-run.ts`, `campaign-command.ts`, `intake.ts`, `plan.ts`, `run.ts`, `dispatch.ts`, `defaults.ts`, `model.ts`, `model-adapters.ts`, `agent-implementer.ts`, `candidate-copy.ts`, `git.ts`, `implementation.ts`, `verification.ts`, `sandbox-verifier.ts`, `trusted-checks.ts`, `github-checks.ts`, `execution.ts`, `smolvm.ts`, `smolvm-sandbox.ts`, `smolvm-verifier.ts`, `smolvm-implementer.ts`, `tree-import.ts`, `review.ts`, `publisher.ts`, `pipeline.ts`
- Key files: `orchestrator.ts` (monotonic transitions + atomic event append), `autonomy.ts` (evidence-based gates), `capabilities.ts` and `capability-guard.ts` (least-capability manifests), `workspace-lifecycle.ts` and `workspace-store.ts` (run-owned workspace persistence/GC), `events.ts` (append-only events and projections), `run.ts` (pipeline), `git.ts` (trusted Git mutation), `campaign.ts` and `campaign-run.ts` (approved migration batches)

**`github/`:**

- Purpose: Trusted GitHub boundary — client, adapter, and event router
- Contains: `client.ts`, `adapter.ts`, `events/` (types, config, payloads, router, dedupe, logger, index)
- Key files: `adapter.ts` (trusted publisher), `events/config.ts`, `events/router.ts`

**`sentry/`:**

- Purpose: Sentry intake — verified webhook to one GitHub issue per Sentry issue, never a factory run; read-only post-deploy error check (ADR 0035)
- Contains: `intake.ts`, `report.ts`, `recovery.ts`
- Key files: `intake.ts` (signature check, create/update/reopen through a narrow GitHub port), `report.ts` (allow-listed fields, scrub, template), `recovery.ts` (window after a merged factory PR, Sentry events read, one result comment)

**`index/`:**

- Purpose: Repository-local indexes for semantic retrieval and explicit relationships
- Contains: `repository-indexer.ts`, `repository-relationship-index.ts`
- Key files: both index implementations

**`scripts/`:**

- Purpose: CI entrypoints and local operator CLIs
- Contains: `review-pr.ts`, `run-factory.ts`, `factory-dependencies.ts`, `smolvm-e2e.ts`, `factory.ts`, `campaign.ts`, `route-event.ts`, `flowly-eval.ts`, `flue-eval.ts` (compatibility), `eval-dashboard.ts`, `eval-share.ts`, `eval-share-server.ts`, `eval-recommend.ts`, `memory.ts`, `project.ts`, `ops-digest.ts`, `publish-ops-digest.ts`, `check-error-recovery.ts`, `check-doc-tree.ts`, `verify-owner-checks.ts`, `adr-index.ts`
- Key files: `review-pr.ts`, `route-event.ts`, `run-factory.ts`, `flowly-eval.ts`, `memory.ts`

**`ops-digest/`:**

- Purpose: Operator-run operations digest with no model or deployment dependency
- Contains: `config.ts`, `slack.ts`, `collect.ts`, `store.ts`, `publisher.ts`
- Key files: `store.ts` (immutable hash-bound approvals and send intent), `publisher.ts` (separate publication and reconciliation)

**`eval/`:**

- Purpose: Feature-oriented repository, model, and factory-security evaluation
- Contains: `repository/` (scenarios, run-deterministic.sh, run-live-tool-selection.sh), `framework/` (types, schema, config, metrics, store, runner, judge, providers, model-loop, patch, index, dashboard.ts, dashboard.html, dashboard.css, dashboard.js, sharing.ts, shared.html, shared.js, routing.ts), `security/` (invariants, fixtures, runner, live), `suites/sample.json`, `suites/workloads.example.yaml`, `routing-policy.example.json`, `fixtures/sample-repo/`, `README.md`
- Key files: `repository/scenarios.ts`, `framework/runner.ts`, `framework/schema.ts`, `security/invariants.ts`

**`demo/`:**

- Purpose: Runnable examples organized by Flowly capability
- Contains: `repository-analysis.ts/.sh`, `factory-controls.ts/.sh`, `end-to-end.ts/.sh`, `reliability.sh`, `README.md`
- Key files: `README.md`, `repository-analysis.ts`, `factory-controls.ts`, `end-to-end.ts`

**`docs/`:**

- Purpose: Hand-maintained docs
- Contains: `index.html`, `ops-digest.md`, `factory-run-journal.md`, `flows/` (usage flows by starting point: new project, GitHub issues, Sentry errors, local checkout), `research/` (software factory comparison, current-state audit, security analysis, target/MVP, roadmap, VPS/provider evidence, and pinned upstream evidence), `adr/` (numbered records, README, template), `goals/` (goal packages with goal, facts, plan, and Plannotator interview and fact-review JSON), `showcase/` (three-page product showcase: `showcase/index.html`, `showcase/features.html`, `showcase/how-it-works.html`, `showcase/styles.css`, `showcase/favicon.svg`), favicon package (`favicon.svg`, `favicon.ico`, `apple-touch-icon.png`, `icon-192.png`, `icon-512.png`, `site.webmanifest`)
- Key files: `index.html`, `adr/README.md`; `npm run adr:list` prints the ADR index

**`tests/`:**

- Purpose: All automated tests (single directory, not co-located)
- Contains: `.test.ts` files + `helpers.ts` (fixture builders, tool invocation) + `factory-journal-worker.ts` (child process for the run journal race tests)
- Key files: `helpers.ts`, `event-router.test.ts`, `bench-runner.test.ts`

## Key File Locations

**Entry Points:**

- `agents/repo-assistant.ts`: general repo assistant agent
- `agents/pr-reviewer.ts`: PR review agent
- `agents/factory-implementer.ts`: isolated writable factory implementation agent
- `scripts/review-pr.ts`: CI review entrypoint
- `scripts/route-event.ts`: CI event-router entrypoint
- `scripts/run-factory.ts`: production issue-to-draft-PR pipeline entrypoint
- `scripts/factory-dependencies.ts`: production factory wiring shared by `run-factory.ts` and `campaign.ts` (model adapters, workspace manager, trusted checks, policies, draft-only publisher)
- `scripts/verify-owner-checks.ts`: runs the owner mandatory checks of a clone through the factory verifier, without a model or token (CI `owner-checks` job)
- `scripts/factory.ts`: factory run list/show/timeline/explain CLI, operator `retry` and criterion `decide`, outcome `metrics`, and operator `intervention` events
- `scripts/campaign.ts`: migration campaign operator CLI (`npm run campaign`)
- `scripts/smolvm-e2e.ts`: manual end-to-end check of `FLOWLY_EXECUTOR=smolvm` on a Mac (demo repository, stops before push)
- `scripts/flowly-eval.ts`: benchmark CLI; `scripts/flue-eval.ts` is the legacy entrypoint
- `scripts/memory.ts`: local repository-instinct inspection and trusted status mutation CLI
- `scripts/project.ts`: operator CLI to register, list, show and adopt legacy state for local projects
- `projects/registry.ts`: `FLOWLY_PROJECT` resolution, root/cwd validation and project-scoped state paths
- `eval/repository/scenarios.ts`: deterministic repository-evaluation entrypoint
- `app.ts`: Flue route map and `POST /webhooks/sentry`

**Configuration:**

- `flue.config.ts`: Flue target
- `vite.config.ts`: build
- `tsconfig.json`: strict TS config
- `prek.toml` + `.oxlintrc.json` + `.oxfmtrc.json`: lint/format contract
- `package.json`: scripts/deps
- `.env.example`: all environment variables

**Core Logic:**

- `tools/repository.ts`: repository boundary + budget
- `investigation/loop.ts`: investigation loop
- `reliability/resilient-tool.ts`: resilience wrapper
- `factory/implementation.ts`: controlled implementation stage
- `factory/autonomy.ts`: implementation and publication policy gates
- `factory/capabilities.ts`: built-in stage profiles and restrict-only overlays
- `factory/workspace-lifecycle.ts`: allocation, resume checks, retention, and GC
- `factory/events.ts`: append-only run events, projections, and explanations
- `factory/metrics.ts`: pure outcome accounting for the five milestone measures
- `factory/usage.ts`: per-call model usage, cost source, and executor compute events
- `factory/criterion-evidence.ts`: passed / failed / unverified status of each acceptance criterion from trusted evidence for the exact candidate
- `factory/campaign.ts`: migration inventory, ordering, batching, and plan approval
- `factory/campaign-run.ts`: resumable batch execution through the factory pipeline
- `factory/campaign-command.ts`: create/approve/run/inspect operator command over the campaign engine
- `factory/git.ts`: trusted factory Git mutation boundary
- `factory/candidate-copy.ts`: metadata-free tree copies for the implementer and native verification
- `factory/pipeline.ts`: independent review + draft PR stage
- `github/adapter.ts`: trusted review publisher
- `eval/framework/runner.ts`: benchmark execution

**Testing:**

- `tests/` (all), `tests/helpers.ts` (fixtures)

## Naming Conventions

**Files:**

- kebab-case for modules (`list-files.ts`, `search-code.ts`, `review-tools.ts`)
- `*.test.ts` for tests, co-located under `tests/`
- Factories named `createXxx.ts` pattern inside files, not file names

**Directories:**

- Singular lowercase (`tools/`, `agents/`, `review/`); `github/events/` nests the event-router subdomain; `eval/framework/`, `eval/repository/`, and `eval/security/` separate evaluation concerns

## Where to Add New Code

**New Feature:**

- Primary code: a new factory module under the relevant domain dir (e.g. `tools/`, `review/`, `github/events/`), exported from its `index.ts` barrel where one exists
- Tests: `tests/<feature>.test.ts` using `tests/helpers.ts`

**New Component/Module:**

- Implementation: its own directory with an `index.ts` barrel (e.g. `github/events/`, `eval/framework/`) or a single file in the matching domain dir

**Utilities:**

- Shared helpers: `tools/search-utils.ts`, `reliability/`, or a new module in the owning domain; `tests/helpers.ts` for test utilities

## Special Directories

**`.planning/`:**

- Purpose: Codebase map (this file set) and internal planning docs
- Generated: Yes (by the codemap skill / manual refresh)
- Committed: Yes

**`eval/fixtures/`:**

- Purpose: Bundled deterministic fixture repository (sample-repo) with intentional noise (node_modules/ignored.js) that tools must skip
- Generated: No
- Committed: Yes (kept unformatted; lint hooks exclude it)

**`dist/`:**

- Purpose: Vite build output
- Generated: Yes
- Committed: No (gitignored)

**`.github/workflows/`:**

- Purpose: `ci.yml` runs the complete check; `event-router.yml` routes events and runs review/factory jobs. `factory.yml` is the reusable factory workflow for other repositories (`workflow_call` only, ADR 0036), and `factory-caller.example` is the caller they copy. `event-router.example` and `eval.example` are inactive examples.
- Generated: No
- Committed: Yes

---

_Structure analysis: 2026-09-12_
