# Architecture

**Analysis Date:** 2026-09-12

## Pattern Overview

**Overall:** A bounded repository assistant and a gated issue-to-draft-PR software factory built on Flue 2.0. Model-facing agents make decisions inside narrow capability boundaries; trusted application code owns credentials, Git, GitHub publication, policy gates, and persistence.

**Key Characteristics:**

- Model never holds credentials or a shell — sandbox replaces Flue's default filesystem/shell tools with an empty toolset (`sandbox.ts`)
- Repository-assistant access exists only through six custom read-only inspection tools (path confinement + shared `StepBudget`)
- Trusted boundary: GitHub token, git diff, and review posting live in application code (`github/`, `review/pr-data.ts`), never in sandbox tools
- Factory writes occur only in an isolated clone through a root-confined `just-bash` sandbox; trusted orchestration verifies, commits, pushes, and opens a draft PR
- Factory autonomy defaults to `plan-only`; policy evidence or an explicit one-run confirmation must open implementation and publication gates
- Every factory stage receives a built-in least-capability manifest; optional policy overlays can only remove access
- Factory workspace identity and append-only run events persist across retries; projections and explanations are derived from those events
- Deterministic, key-free evaluation paths for CI alongside live provider-backed paths
- FACTORY-001–009 adversarial tests exercise trusted factory boundaries without a live model or GitHub mutation
- Factory-function composition everywhere (`createXxx`) with Valibot schema validation at the edges

## Decisions

Significant architecture decisions are recorded as ADRs in [`docs/adr/`](../../docs/adr/README.md)
and indexed there. When a decision changes the architecture described in this
map, record an ADR and keep both documents in sync:

| ADR                                                                                            | Decision                                                                                                                                                                                                                                                                                                                    | Status   |
| ---------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------- |
| [0001 – Event router](../../docs/adr/0001-event-router.md)                                     | Declarative Valibot route config, normalized event model, first-match routing with AND-ed filters, duplicate-delivery stores, decision-only dispatch (agent execution wired by workflows)                                                                                                                                   | Accepted |
| [0002 – Model evaluation benchmark](../../docs/adr/0002-model-eval-benchmark.md)               | `eval/framework/` with deterministic + live runner modes, versioned quality gates and input-lineage digests, keyword judge with an LLM-as-a-judge seam, provider pricing, `npm run eval` CLI                                                                                                                                | Accepted |
| [0003 – Tool composition seam](../../docs/adr/0003-tool-composition-seam.md)                   | Pure `(repository) => ToolDefinition` factories composed by one seam: `withInspectionBudget` / `wrapToolWithReliability` in `reliability/resilient-tool.ts`, scope-parameterized `createSearchTool`, shared `createLineLogger` sink, `inspection-registry.ts` as the single tool-set source of truth                        | Accepted |
| [0004 – Live-eval provider seam](../../docs/adr/0004-live-eval-provider-seam.md)               | Per-model provider registry (`createProviderClient`) resolving each config model's own provider/key/base URL, `createModelDecider` driving the live investigation loop, LLM-as-a-judge wired via `--judge-model`                                                                                                            | Accepted |
| [0005 – Transcript-based showcase](../../docs/adr/0005-transcript-based-showcase.md)           | `showcase/` is plain static HTML/CSS whose "screenshots" are verbatim output of the deterministic key-free demos (no build step, no fabricated UI); all assets under `docs/` use relative paths because Pages serves a project subpath                                                                                      | Accepted |
| [0006 – Factory capability profiles](../../docs/adr/0006-factory-capability-profiles.md)       | Built-in least-capability manifests per factory stage, optional restrict-only policy overlays, trusted adapter enforcement, persisted `FactoryCapabilityAudit`                                                                                                                                                              | Accepted |
| [0007 – Factory workspace lifecycle](../../docs/adr/0007-factory-workspace-lifecycle.md)       | Persisted workspace resources with idempotent allocation, recorded hydration, resume checks, and deterministic GC                                                                                                                                                                                                           | Accepted |
| [0008 – Factory operator control plane](../../docs/adr/0008-factory-operator-control-plane.md) | Append-only factory run events, deterministic projections, and `npm run factory` inspection without merge or privilege expansion                                                                                                                                                                                            | Accepted |
| [0009 – Factory safety evals](../../docs/adr/0009-factory-safety-evals.md)                     | Versioned FACTORY-001–008 invariants with deterministic adapter attacks in CI                                                                                                                                                                                                                                               | Accepted |
| [0010 – VPS pilot and providers](../../docs/adr/0010-vps-pilot-and-provider-policy.md)         | User-owned VPS, simple operator approval, BYOK plus technically/contractually valid ChatGPT subscription access; no mandatory review-before-push or exact-commit human receipt; no auto-merge/deploy                                                                                                                        | Accepted |
| [0013 – Shared store concurrency](../../docs/adr/0013-shared-state-store-concurrency.md)       | File stores that processes share check and write under one `withFileLock` lock file; `DeliveryStore.remember` returns whether it recorded the id; the GitHub run store needs one writer per issue (the `factory` concurrency group)                                                                                         | Accepted |
| [0015 – Sandboxed native verification](../../docs/adr/0015-sandboxed-native-verification.md)   | Opt-in `FLOWLY_VERIFIER=sandbox` runs each check in a fresh bubblewrap sandbox (private HOME/tmp/PID, no network, only the candidate tree mounted, limits), fails closed without fallback, and installs `npm ci --ignore-scripts` in a separate networked step                                                              | Accepted |
| [0016 – Run and effect journal](../../docs/adr/0016-factory-run-effect-journal.md)             | Opt-in SQLite `FACTORY_RUN_DB` journal for one supervised worker: each save is one transaction with a unique `(run_id, version)` revision; push and draft PR are journaled as `uncertain` before the call and reconciled against the exact remote result; the issue comment is a mirror                                     | Accepted |
| [0017 – Candidate Git metadata](../../docs/adr/0017-candidate-git-metadata-boundary.md)        | The local implementer and native verification use metadata-free copies of the committed tree; `readTree`/`importTree` validate the candidate; trusted Git turns off hooks, fsmonitor and helpers with an allowlisted env; only `push` gets the token                                                                        | Accepted |
| [0018 – Usage flows and issue intake](../../docs/adr/0018-usage-flows-and-issue-intake.md)     | A labeled GitHub issue is the only factory intake; Sentry and other sources create or update an issue with a triage label, and a person adds `factory`; [`docs/flows/`](../../docs/flows/README.md) documents each starting point and its gaps                                                                              | Accepted |
| [0019 – Factory demotion window](../../docs/adr/0019-factory-demotion-window.md)               | A demotion event applies only while its run is one of the 10 most recently created runs, except `security-failure`, which demotes until the policy version changes; promotion samples still use all history; current-run events still demote at once                                                                        | Accepted |
| [0020 – Local project registry](../../docs/adr/0020-local-project-registry.md)                 | `FLOWLY_PROJECT` selects an operator-registered opaque ID bound to a canonical root; selection fails closed; eval and memory state live under `$FLOWLY_HOME/projects/<id>/`; legacy state is adopted only explicitly                                                                                                        | Accepted |
| [0021 – Factory run retry](../../docs/adr/0021-factory-run-retry.md)                           | `runs retry` starts a new attempt of a `failed` run: the failed attempt moves to `previousAttempts`, the next attempt starts at `planned` on a `…-attempt-N` branch and a fresh clone; journal entries are keyed by effect kind and run attempt; autonomy history counts each attempt; a failed check comments on the issue | Accepted |
| [0022 – Explain demotions](../../docs/adr/0022-runs-explain-autonomy-audit.md)                 | `npm run factory -- runs explain` loads the run snapshot and prints its stored `autonomy.explanation`; a run without one shows "not recorded"                                                                                                                                                                               | Accepted |
| [0023 – Trusted candidate checks](../../docs/adr/0023-trusted-candidate-checks.md)             | Owner `.flowly/checks.json` at the pinned base names mandatory checks; a plan that drops one fails; `CheckEvidence` binds results to policy, image, base, and candidate digests; bad or stale evidence blocks push and draft PR                                                                                             | Accepted |
| [0024 – Factory repair loop](../../docs/adr/0024-factory-repair-loop.md)                       | With a policy `repair` block, a failed check or a change request starts a repair round as a new run attempt with isolated findings; the round or spend limit stops the run without a PR; `repair.started`/`repair.completed` events; an edited issue continues a `needs-input` run as one intervention                      | Accepted |
| [0025 – Factory outcome metrics](../../docs/adr/0025-factory-outcome-metrics.md)               | `npm run factory -- metrics` computes success rate, cost per accepted PR, interventions, time to PR, and post-merge defects from run events and GitHub state in one pure function; unknown cost or time stays unknown; `operator.intervened` records human actions no other event records                                   | Proposed |
| [0032 – Campaign operator command](../../docs/adr/0032-campaign-operator-command.md)           | `npm run campaign -- create                                                                                                                                                                                                                                                                                                 | approve  | run | inspect`calls the existing campaign engine only;`run`checks the digest-bound approval before it builds dependencies;`scripts/factory-dependencies.ts`is the one production wiring for`run-factory`and`campaign`, so batches publish draft PRs only | Proposed |

Accepted [ADR 0011](../../docs/adr/0011-projects-and-runners.md) extends this design
with project identity, risk-based local/VPS execution and connected local runners.
Only its first local slice is implemented ([ADR 0020](../../docs/adr/0020-local-project-registry.md)):
`FLOWLY_PROJECT` selects a registered read-only project for the repo assistant, eval
CLI and memory CLI. Worktrees, VPS intake and connected runners are not implemented.

Proposed [ADR 0014](../../docs/adr/0014-flowly-builds-flowly-milestone.md) sets the
"Flowly builds Flowly" milestone: an issue goes through plan, implement, test, review,
and a bounded repair loop to one draft PR, measured by task success, cost per accepted
PR, interventions, issue-to-PR time, and post-merge defects. The repair loop and the
metrics command are not implemented yet; the goal package is
[`docs/goals/flowly-builds-flowly/`](../../docs/goals/flowly-builds-flowly/goal.md).

[ADR 0012](../../docs/adr/0012-experimental-sprite-executor.md) records a rejected
proposal for a Fly.io Sprite executor. Usage-based billing has no fixed cost limit,
so Flowly does not implement it. `FLOWLY_EXECUTOR` selects `local` (default) or the
experimental fixed-cost `smolvm` executor (`factory/execution.ts`, `factory/smolvm.ts`):
one offline microVM per run attempt. `smolvm-sandbox.ts` is the Flue `SandboxDriver` that
runs the implementer's tool calls in that VM, and `smolvm-verifier.ts` runs plan checks in a
fresh VM built from the committed tree. `smolvm-implementer.ts` brings the candidate back as a
tar that `tree-import.ts` parses in memory and validates (no `.git`, `..`, absolute paths,
hard links, devices, or symlinks out of the tree). The import then refuses, before any write,
a candidate that adds, changes or deletes a protected path (`.github/`, `.flowly/`, `.flue/`,
`.agents/`, `.gitmodules`, `.gitattributes`) or adds or changes a symlink, and writes the
trusted clone without following symlinks. An implementation lease (`implementationLease`,
30 minutes, renewed before and during verification; results and cleanup are fenced to the holder's attempt) keeps one process per run in `implementing`, and `run.execution` records the
executor, attempt, base SHA and VM name. After a restart, a run in `implementing` or
`verifying` is reclaimed only after its lease expires, with the next attempt number:
implementation restarts in a fresh `<runId>-a<N>` clone and VM (earlier VMs are deleted),
and verification reruns on the recorded commit. With `FLOWLY_MAX_ATTEMPTS`, a reclaim
beyond the limit fails the run and deletes its VMs. Draft PR bodies carry a hidden
`flowly-factory-run` marker, and the publisher reuses only the draft with this run's marker;
it refuses any other draft on the branch, also one with no marker (fail closed). The smolvm path makes no GitHub writes yet (its publisher refuses; VM names carry a repository hash): it
logs progress to stderr and stops after verification, before `git push`.

See [`docs/adr/README.md`](../../docs/adr/README.md) for conventions and how to add a new record.

## Layers

**Agents:**

- Purpose: Model-facing entrypoints that decide what to do
- Location: `agents/`
- Contains: `RepoAssistant()` (`repo-assistant.ts`), `PrReviewer()` (`pr-reviewer.ts`), and the isolated writable `FactoryImplementer()` (`factory-implementer.ts`) — all use the `'use agent'` directive and synchronous render functions
- Depends on: tools, planner, skills, and the configured sandbox boundary
- Used by: `app.ts`, `npm start`, `npm run review-pr`, and the factory implementer adapter

**Tools:**

- Purpose: The only repository-inspection capabilities the repo assistant and PR reviewer can exercise
- Location: `tools/`
- Contains: `list_files`, `read_file`, `search_code`, `search_docs`, `retrieve`, and `related_context` factories; `repository.ts` holds `RepositoryReader` (path confinement, limits) and `StepBudget`; `contracts.ts` centralizes `TOOL_LIMITS` and names; `inspection-registry.ts` composes the tool list
- Depends on: `reliability/` wrappers, `index/` (retrieval)
- Used by: agents, `investigation/`, `eval/`

**Investigation loop:**

- Purpose: Deterministic evidence-collection loop (dedup, bounds, early stop)
- Location: `investigation/`
- Contains: `loop.ts` (`runInvestigation`, `buildToolMap`), `types.ts` (`DecisionFn`, `InvestigationResult`), `evidence.ts`, `call-tracker.ts`, `answer.ts`, `tool-execution.ts`, `tool-call.ts`
- Depends on: tools, `reliability/tool-invocation.ts`
- Used by: `demo/`, `eval/`, tests — and conceptually by the live agent

**Planner:**

- Purpose: Plan → execute → reflect meta-tools (`create_plan`, `replan`, `reflect_plan`) that do not consume inspection budget
- Location: `planner/`
- Contains: `planner.ts`, `plan-run.ts`, `plan-store.ts`, `reflection.ts`, `types.ts`
- Depends on: tools (for execution)
- Used by: the repo assistant; deterministic functions used by tests

**Reliability:**

- Purpose: Cross-cutting resilience — retry (transient only), timeout via `AbortController`, output validation, failure injection
- Location: `reliability/`
- Contains: `resilient-tool.ts`, `retry.ts`, `fallback.ts`, `fallback-tool.ts` (search→read fallback seam), `errors.ts`, `validation.ts`, `observability.ts`, `failure-injection.ts`, `tool-invocation.ts`
- Depends on: tools contracts
- Used by: every inspection tool wrapper

**PR Review:**

- Purpose: Review pull requests with trusted GitHub access, incremental state, and repository memory
- Location: `review/`, `github/`
- Contains: `review/review-tools.ts` (get_pr_metadata/diff/hunks/review_state/context/submit), `review/pr-data.ts` (git+GitHub data), `review/schema.ts` (ReviewResult Valibot), `review/filters.ts` (skip lockfiles/generated), `review/limits.ts`, `review/review-state.ts` + `review-state-store.ts` (hidden-comment state), `github/client.ts` (REST), `github/adapter.ts` (trusted publisher)
- Depends on: tools (read/search), local Git, GitHub REST
- Used by: `scripts/review-pr.ts` (CI entrypoint)

**Factory pipeline:**

- Purpose: Take an actionable GitHub issue through policy-gated planning, isolated implementation, verification, independent review, and a reviewed draft PR; also coordinate approved multi-batch migration campaigns
- Location: `factory/`
- Contains: run/state and append-only event stores, deterministic event projections, orchestrator, autonomy gates, per-stage capability manifests and adapter guards, persisted workspace lifecycle, classifier/planner/reviewer model adapters, isolated agent implementer, trusted Git mutation, verification, independent review evidence, draft-PR publisher, and migration-campaign planning/execution/storage
- Depends on: `github/client.ts` for draft PRs; never auto-merges or auto-approves
- Used by: `scripts/run-factory.ts`; `issues.labeled.factory` is the event-router entrypoint

**Event router:**

- Purpose: Map GitHub events to agent IDs. The router is decision-only; the workflow owns execution.
- Location: `github/events/`
- Contains: `types.ts`, `config.ts` (Valibot route schema + loading), `payloads.ts` (normalization), `router.ts` (first-match + filters), `dedupe.ts` (memory/file stores), `logger.ts`, `index.ts`
- Used by: `scripts/route-event.ts` (CI entrypoint)

**Evaluation:**

- Purpose: Benchmark models on repo-assistant workloads
- Location: `eval/`
- Contains: `repository/` (deterministic scenarios and live tool-selection runner), `framework/` (model benchmark framework), `security/` (versioned factory invariant catalog and adversarial runner), JSON/YAML suites under `suites/`, `fixtures/sample-repo/`
- Depends on: investigation, tools, index
- Used by: `scripts/flowly-eval.ts` (CLI), `demo/`, CI, and the optional evaluation workflow

## Data Flow

**Repo question (assistant):**

1. User question → Flue harness → agent
2. Agent declares a plan (`create_plan`, budget-free)
3. Agent calls inspection tools (`search_docs`, `search_code`, `retrieve`, `related_context`, and targeted reads/listing) within the shared `StepBudget`
4. Investigation evidence is collected, deduplicated, size-limited
5. Agent reflects (`reflect_plan`) and answers with file/line citations and confidence
6. Harness validates tool inputs via Valibot; reliability wrapper retries/timeouts/validates outputs

**PR review:**

1. The `review` job in `event-router.yml` runs on routed, non-draft PR events with `GITHUB_TOKEN`, `PR_NUMBER`, `BASE_SHA`, and `HEAD_SHA`
2. Reviewer loads metadata/diff, reads context (`get_review_context`, repository memory), classifies prior findings (incremental)
3. Emits structured `ReviewResult` → `github/adapter.ts` re-validates (paths in diff, lines clamped to hunks, verdict never `APPROVE`) → posts one review
4. State comment persisted for incremental reviews

**Factory issue:**

1. `event-router.yml` routes `issues.labeled.factory` to the factory job
2. `scripts/run-factory.ts` loads or resumes the hidden-comment run state and computes the autonomy audit
3. Provider-backed adapters classify and plan against read-only repository evidence
4. Trusted code records least-capability manifests; the implementation gate either stops the run or allocates/reuses the run-owned isolated workspace
5. The writable Flue implementer changes that workspace; trusted code commits, verifies the exact commit, then pushes the `factory/*` branch only after checks pass
6. An independent reviewer sees only the issue, plan criteria, diff, and verification evidence
7. The publication gate either stops the run or lets trusted code create or reuse one draft PR
8. State and workspace transitions append sanitized events to the durable run snapshot; startup garbage collection removes only expired terminal workspaces

**Migration campaign:**

1. `npm run campaign -- create` reads a validated manifest that selects repository paths and ordering constraints
2. The campaign planner creates stable, dependency-ordered batches and a plan digest
3. A human explicitly approves that exact digest with `campaign approve`; `campaign run` refuses anything else
4. Each ready batch runs through the normal factory pipeline; failed dependencies block downstream batches
5. Optimistic version checks and the campaign store make execution resumable

**Event routing:**

1. Actions sets `GITHUB_EVENT_NAME`/`GITHUB_EVENT_PATH`; `npm run route-event` runs
2. `loadConfigFromFile` validates routes; `parseEventPayload` normalizes the event
3. `router` first-match on event + AND-ed filters; dedupe store blocks redeliveries
4. On dispatch: prints JSON decision and writes `agent=<id>` to `$GITHUB_OUTPUT`

**Benchmark eval:**

1. `npm run eval -- run` loads a JSON/YAML suite config, builds deciders (deterministic) or a `modelCall` (live)
2. Each scenario runs through the investigation pipeline with optional typed issue/PR/coding context; judge scores 0..1 (keyword default, LLM seam)
3. Metrics: quality, latency, tokens, cost (provider usage or pricing table), tool success, and coding-task patch applicability through `git apply --check`
4. Reports persist as JSON under `eval/results/` with suite and repository-corpus digests; `compare`/`leaderboard`/`report` read them
5. `npm run eval -- gate` applies the suite's versioned thresholds; the bundled deterministic gate runs in `npm run check`

**State Management:**

- No application database. Persistent state: PR review and production factory runs (including events) in bot-authored hidden GitHub comments; local factory run, workspace, campaign, memory, and dedupe JSON stores; benchmark reports as JSON files

## Key Abstractions

**`RepositoryReader`:**

- Purpose: Read-only, path-confined access to one repository
- Examples: `tools/repository.ts`
- Pattern: Factory (`createRepositoryReader` / `createRepositoryReaderSync`), realpath + symlink confinement, ignored dirs, size/line limits

**`StepBudget`:**

- Purpose: Shared inspection budget (1–20, default 8) consumed by inspection tools only
- Examples: `tools/repository.ts`, `tools/contracts.ts`
- Pattern: Snapshot object `{ used, remaining, limit }` surfaced in every tool result

**`DecisionFn`:**

- Purpose: Given investigation state, choose next tool call or stop
- Examples: `investigation/types.ts`; mock deciders in `eval/repository/scenarios.ts` and `eval/framework/runner.ts`
- Pattern: Deterministic function; enables key-free testing and CI evaluation

**`FactoryOrchestrator` and autonomy audit:**

- Purpose: Enforce monotonic run transitions, resumability, optimistic version checks, and trusted implementation/publication gates
- Examples: `factory/orchestrator.ts`, `factory/store.ts`, `factory/autonomy.ts`
- Pattern: persisted state machine plus evidence-based policy capped by a configured maximum level

**Factory capability and workspace boundaries:**

- Purpose: Make each stage's maximum authority explicit and bind writable work to one run attempt
- Examples: `factory/capabilities.ts`, `factory/capability-guard.ts`, `factory/workspace-lifecycle.ts`, `factory/workspace-store.ts`
- Pattern: immutable built-in maximum + restrict-only overlay; optimistic workspace records with ownership, SHA, path, and retention checks

**Factory event log and projection:**

- Purpose: Explain run state without exposing model scratch or adding a mutation path
- Examples: `factory/events.ts`, `scripts/factory.ts`
- Pattern: schema-validated append-only events stored atomically with snapshots; deterministic `list`, `show`, `timeline`, and `explain` views

**`Valibot` schemas:**

- Purpose: Validate everything at the edges (tool input/output, review result, event config, benchmark suites, factory policy/state)
- Examples: `tools/contracts.ts`, `reliability/validation.ts`, `review/schema.ts`, `github/events/config.ts`, `eval/framework/schema.ts`, `factory/schema.ts`
- Pattern: `safeParse` with field-path error messages

## Entry Points

**`app.ts`:**

- Location: `app.ts`
- Triggers: `vite build` (route map), Flue dev server
- Responsibilities: mounts `/agents/repo-assistant` and `/agents/pr-reviewer` via `createAgentRouter`; serves `/api/ping`

**`scripts/review-pr.ts`:**

- Location: `scripts/review-pr.ts`
- Triggers: the `review` job in `.github/workflows/event-router.yml`; `npm run review-pr`
- Responsibilities: end-to-end PR review with trusted publishing

**`scripts/route-event.ts`:**

- Location: `scripts/route-event.ts`
- Triggers: Actions event-routing step; `npm run route-event`
- Responsibilities: route a GitHub event to an agent id, write `$GITHUB_OUTPUT`

**`scripts/run-factory.ts`:**

- Location: `scripts/run-factory.ts`
- Triggers: the `factory` job in `.github/workflows/event-router.yml`; `npm run run-factory`
- Responsibilities: compose production stages, capability policy, workspace manager and GC, event log, run store, autonomy policy, repository learning, and draft-PR publisher

**`scripts/factory.ts`:**

- Location: `scripts/factory.ts`
- Triggers: `npm run factory -- runs list|show|timeline|explain`, `metrics`, `intervention`
- Responsibilities: read stored factory events and print run projections or explanations; compute outcome metrics with `factory/metrics.ts`; append only `operator.intervened` events, never another run change

**`scripts/flowly-eval.ts`:**

- Location: `scripts/flowly-eval.ts`
- Triggers: `npm run eval` (run/compare/leaderboard/report)
- Responsibilities: benchmark execution and reporting

**`eval/repository/scenarios.ts`:**

- Location: `eval/repository/scenarios.ts`
- Triggers: `npm run eval:repository`, `eval/repository/run-deterministic.sh`
- Responsibilities: deterministic repository evaluation suite; entrypoint guarded by an is-main check so imports do not run it

## Error Handling

**Strategy:** Typed, categorized errors with user-safe messages; permanent vs transient classification; controlled results instead of crashes for negative outcomes (empty searches, unsupported events)

**Patterns:**

- `SafeToolError` with stable `category` + `retryable` flag (`reliability/errors.ts`)
- Retry only transient (408/429/5xx/resets/timeouts); never retry auth/permission/not-found
- `{ ok: true } | { ok: false; issues: string[] }` result types for config/payload loading (event router, benchmark config)
- Failed tool calls become error entries in the investigation loop, never crash it

## Cross-Cutting Concerns

**Logging:** Debug-gated structured logs (`REPO_ASSISTANT_DEBUG`, `EVENT_ROUTER_DEBUG`) — one safe line per tool call; never secrets, file contents, or payloads

**Validation:** Valibot at every edge: tool inputs, tool outputs, review results, event-router config, benchmark suites, factory state/events/capability policy, autonomy policy, and migration manifests

**Authentication:** API keys in env; GitHub token held only by trusted `github/` code; model never sees it

**Security:** Read-only assistant access, path and symlink confinement, empty assistant sandbox, isolated factory clone, stage-specific least-capability manifests, root-confined factory filesystem, network deny-by-default, sanitized event metadata, and trusted draft-only publication gates

---

_Architecture analysis: 2026-09-12_
