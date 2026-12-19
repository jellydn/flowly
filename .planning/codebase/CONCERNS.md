# Codebase Concerns

**Analysis Date:** 2026-09-12

## Tech Debt

**Documentation has several manual sources of truth:**

- Issue: `README.md`, `AGENTS.md`, `.planning/codebase/`, `.env.example`, and the static pages in `docs/` repeat architecture and operating details.
- Files: `README.md`, `AGENTS.md`, `.planning/codebase/*.md`, `.env.example`, `docs/index.html`
- Impact: workflow names, tool counts, environment variables, and current factory behavior can drift after a feature merge.
- Direction: keep `npm run check:docs` for structural checks and refresh this map after architecture changes. Generate repeated command and environment-variable tables if drift becomes frequent.

**Large orchestration and parsing modules:**

- Issue: several modules combine many policies or parsing cases.
- Files: `eval/repository/scenarios.ts`, `index/repository-relationship-index.ts`, `eval/framework/runner.ts`, `scripts/flowly-eval.ts`, `review/pr-data.ts`, `reliability/validation.ts`
- Impact: changes have a wide review surface and can couple unrelated behavior.
- Direction: split only at stable domain seams. Good candidates are relationship extractors by source type and benchmark CLI subcommands by command.

## Resolved in This Stack

**Migration campaigns had no entry point — RESOLVED:**

- Previous behavior: campaign planning, approval, storage, and execution existed, but only tests called them.
- Resolution: `npm run campaign -- create|approve|run|inspect` calls the engine and keeps the digest-bound approval; no workflow starts a campaign yet (ADR 0032).
- Files: `scripts/campaign.ts`, `factory/campaign-command.ts`, `scripts/factory-dependencies.ts`, `docs/flows/campaign.md`
- Verification: `tests/factory-campaign.test.ts` drives the command with deterministic fakes.

**Repository roots through a parent symlink — RESOLVED:**

- Previous behavior: a valid repository reached through a symlinked parent path could fail with `Symbolic link escapes the configured repository`.
- Resolution: `RepositoryReader` now canonicalizes its root before containment checks and retains child symlink-escape protection.
- Files: `tools/repository.ts`, `tests/repository.test.ts`
- Verification: the dedicated symlink regression and full repository check pass.

**Local format and lint gate — RESOLVED:**

- Previous behavior: `prek run --all-files` reported unused imports, unnecessary escapes, and repository-wide format differences.
- Resolution: remove the stale imports and escapes, then normalize every file reported by oxfmt.
- Files: `workspace.ts`, `eval/repository/scenarios.ts`, `tests/fallback-tool.test.ts`, and the files in the dedicated format commit
- Verification: both `oxfmt` and `oxlint` hooks pass.

**Transitive dependency advisories — RESOLVED:**

- Previous behavior: `npm audit` reported moderate Hono advisories and a high-severity nanoid advisory.
- Resolution: update `hono` from 4.12.33 to 4.13.7 and `nanoid` from 3.3.16 to 3.3.18 within the existing dependency ranges.
- Files: `package-lock.json`
- Verification: `npm audit` reports zero vulnerabilities.

## Operational Constraints

**Production factory defaults to plan-only:**

- Behavior: without `FACTORY_AUTONOMY_POLICY` or a one-run confirmation, the factory stops before implementation. The checked-in workflow does not set either variable.
- Files: `factory/autonomy.ts`, `scripts/run-factory.ts`, `.github/workflows/event-router.yml`, `.env.example`
- Impact: a `factory` label does not, by itself, create a draft PR. This is a safe default but can surprise an operator who expects full automation.
- Direction: document and configure the intended repository policy in the workflow after the team approves its thresholds and maximum autonomy.

**Live services are outside deterministic CI:**

- Behavior: CI does not call a real LLM provider or GitHub API and does not run the actual Flue agent loop.
- Files: `agents/*.ts`, `factory/model-adapters.ts`, `eval/framework/providers.ts`, `github/client.ts`
- Impact: provider response changes, authentication, rate limits, and runtime integration can fail only in live use.
- Direction: retain deterministic contract tests and add a scheduled, low-cost smoke workflow if production usage requires stronger detection.

**Workspace cleanup runs only when the factory starts:**

- Behavior: `scripts/run-factory.ts` calls `collectGarbage()` before each run; there is no separate scheduled cleanup command.
- Files: `scripts/run-factory.ts`, `factory/workspace-lifecycle.ts`
- Impact: a repository with no new factory runs can retain expired workspace directories indefinitely.
- Direction: add a scheduled cleanup entrypoint only if retained disk usage becomes material.

## Security Considerations

**Two different capability boundaries must stay separate:**

- Risk: the repository assistant is read-only, while the factory implementer can edit and execute commands in an isolated clone.
- Files: `sandbox.ts`, `agents/factory-implementer.ts`, `factory/agent-implementer.ts`, `factory/git.ts`, `factory/capabilities.ts`, `factory/capability-guard.ts`
- Current mitigation: the assistant receives no filesystem or shell tools; each factory stage resolves a least-capability manifest and trusted adapters deny undeclared tools, network, git writes, and GitHub mutations. The implementer uses root-confined `ReadWriteFs` and cannot publish. Trusted orchestration commits, pushes, and opens only draft PRs after verification and review.
- Recommendation: do not reuse the writable sandbox in the assistant or reviewer. Keep GitHub credentials out of model-facing tools. Do not add a connector to the built-in profiles unless that stage requires it.

**Repository and event content is untrusted:**

- Risk: source files, issue bodies, PR text, and event payloads can contain prompt-injection instructions or malformed paths.
- Files: `agents/factory-implementer.ts`, `review/pr-data.ts`, `github/events/payloads.ts`, `tools/repository.ts`
- Current mitigation: prompts identify repository content as untrusted; payloads and schemas validate edges; realpath and symlink checks confine reads; publication is trusted code.
- Recommendation: keep authorization in code and policy state. Never make a model statement sufficient to pass an autonomy or publication gate.

**Persistent GitHub comments require author filtering:**

- Risk: an untrusted participant could post text that looks like hidden review or factory state.
- Files: `review/review-state-store.ts`, `factory/run-state-store.ts`
- Current mitigation: stores accept state only from the configured bot identity.
- Recommendation: preserve the author check whenever state formats change.

## Performance and Scaling

**Repository indexes scan the tree on first use:**

- Problem: `retrieve` builds a TF-IDF chunk index and `related_context` builds a separate relationship graph. Each scans repository files and caches only for the process lifetime.
- Files: `index/repository-indexer.ts`, `index/repository-relationship-index.ts`, `tools/retrieve.ts`, `tools/related-context.ts`
- Impact: first-call latency and memory grow with repository size; two tools duplicate file reads.
- Direction: acceptable for current bounded use. For large repositories, share an inventory/cache or persist content digests before raising current limits.

**Relationship extraction is intentionally heuristic:**

- Problem: regular expressions parse JavaScript/TypeScript imports, Markdown links, package manifests, CODEOWNERS, and issue references.
- Files: `index/repository-relationship-index.ts`
- Impact: dynamic imports, aliases, non-JavaScript manifests, and complex syntax can be missed. Diagnostics are capped at 50.
- Direction: keep results evidence-cited and best-effort. Add language-aware extractors only for demonstrated repository needs.

**File-backed report listing is linear:**

- Problem: benchmark leaderboard/report operations parse saved result files on demand.
- Files: `eval/framework/store.ts`
- Impact: command latency grows with retained benchmark runs.
- Direction: add a suite index or retention policy if result volume becomes material.

## Fragile Areas

**Factory state transitions and retries:**

- Why fragile: GitHub Actions retries can resume `queued` or expired `planning` runs; later side effects must remain idempotent.
- Files: `factory/orchestrator.ts`, `factory/run.ts`, `factory/store.ts`, `factory/run-state-store.ts`, `factory/events.ts`, `factory/publisher.ts`
- Safe change rule: add transitions through the orchestrator, retain optimistic versions, and reuse branches/PRs instead of creating duplicates.
- Test coverage: `factory-orchestrator.test.ts`, `factory-run.test.ts`, `factory-store.test.ts`, `factory-events.test.ts`, `factory-publisher.test.ts`

**Factory workspace ownership and cleanup:**

- Why fragile: retries must reuse the same run attempt, while GC must not remove active or retained workspaces or follow escaped paths.
- Files: `factory/workspace-lifecycle.ts`, `factory/workspace-store.ts`, `factory/git.ts`, `factory/capability-guard.ts`
- Safe change rule: preserve ownership and SHA checks, optimistic versions, deterministic candidate ordering, and idempotent cleanup.
- Test coverage: `factory-workspace.test.ts`, `factory-safety.test.ts`

**Campaign ordering and plan approval:**

- Why fragile: file selection, glob matching, topological ordering, batch dependencies, and the plan digest define what a human approved.
- Files: `factory/campaign.ts`, `factory/campaign-digest.ts`, `factory/campaign-run.ts`
- Safe change rule: any semantic plan change must change the digest; execution must reject unapproved plans and block batches after failed dependencies.
- Test coverage: `factory-campaign.test.ts`

**Benchmark scenario lineage:**

- Why fragile: deterministic scenarios need matching deciders, and gate reports depend on suite and corpus digests.
- Files: `eval/repository/scenarios.ts`, `eval/framework/runner.ts`, `eval/suites/sample.json`
- Safe change rule: update deciders and expected lineage together; do not bypass the deterministic gate.
- Test coverage: `capstone-eval.test.ts`, `bench-runner.test.ts`, `flowly-eval-cli.test.ts`

## Test Coverage Gaps

**No enforced coverage percentage:**

- Files: `package.json`, `tests/`
- Risk: The test files cover core behavior, but no statement or branch threshold detects untested additions.
- Priority: Medium. Add coverage only with reviewed exclusions so generated fixtures and integration adapters do not distort the signal.

**No real provider, GitHub, or hosted Actions E2E test:**

- Files: `agents/*.ts`, `factory/agent-implementer.ts`, `factory/model-adapters.ts`, `github/client.ts`
- Risk: local contracts can pass while credentials, network behavior, or workflow permissions fail.
- Priority: Medium for production factory use; low for local deterministic evaluation.

---

_Concerns audit: 2026-09-12_
