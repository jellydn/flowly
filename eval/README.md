# Flowly evaluations

This directory contains deterministic and live checks for Flowly's repository assistant, model
benchmark, and factory trust boundaries. Start with the key-free commands, then use live runs only
when you have configured a provider.

## Directory guide

| Path                    | Purpose                                                                                          |
| ----------------------- | ------------------------------------------------------------------------------------------------ |
| `repository/`           | Seven deterministic repository-analysis scenarios and a five-scenario live tool-selection runner |
| `framework/`            | Config loading, providers, model loop, judges, metrics, gates, reports, and stores               |
| `suites/`               | Versioned JSON/YAML benchmark configurations and typed workload examples                         |
| `security/`             | FACTORY-001–009 invariant catalog and adversarial runner                                         |
| `fixtures/sample-repo/` | Small repository used by demos and evaluations                                                   |
| `results/`              | Generated benchmark reports; ignored by Git                                                      |

## First run: no key required

From the Flowly checkout:

```bash
npm install
npm run eval:repository
npm run check:eval
```

`eval:repository` runs seven scenarios and reports citation accuracy, retrieval relevance, tool
success, and answer completeness. `check:eval` runs the bundled suite against its versioned gate
without saving a report. Both commands use deterministic decision functions and return a non-zero
exit code on failure.

The equivalent shell entrypoint is `./eval/repository/run-deterministic.sh`.

## Benchmark models

The benchmark CLI uses `eval/suites/sample.json` when no config path is given:

```bash
npm run eval -- run                         # deterministic; saves reports
npm run eval -- gate --no-save              # deterministic gate
npm run eval -- compare                     # compare configured models
npm run eval -- leaderboard --suite capstone
npm run eval -- report <run-id>
npm run eval -- regression <baseline-run-id> <candidate-run-id> --json
npm run eval -- review <run-id> --accept cap-1,cap-2 --reject cap-3
```

A report includes pass count, quality, latency, token usage, cost, tool success, judge rationale,
and SHA-256 suite and repository-corpus lineage. Provider-reported usage and billed cost are used
when available; otherwise the report marks the values as estimated.

### Compare saved model versions

`regression` loads two saved reports from `FLOWLY_EVAL_RESULTS_DIR`. It makes no provider calls
and does not write reports. Exit code 0 means no regression, 1 means a regression or
incompatible/missing reports, and 2 means invalid command usage. `--json` prints the checks,
baseline and candidate run IDs, and regressed scenario IDs for CI consumers.

Reports must have matching suite and repository-corpus digests, suite IDs, execution modes,
judges, and the same non-empty set of unique scenario IDs. Duplicate, missing, or extra scenario
IDs are rejected. Model IDs may differ. Reports without lineage must be
rerun; the command does not guess whether older inputs match. It checks pass rate, quality, and
tool success, and loss of measured patch applicability, including individual scenario losses that
aggregate improvements could hide.
There is no loss tolerance. Live scores can vary, so review repeated runs before a model change.
Latency, tokens, cost, and human verdicts do not affect this regression check. Use explicit
`suite.gate` limits for latency and cost.

For CI, retain the baseline JSON artifact, restore it under the results directory, run the same
suite/corpus with the candidate model, and pass both saved run IDs to `regression`. The existing
key-free `check:eval` remains the default gate; it needs no downloaded artifact or provider key.

### Issue #38 implementation audit

The [original issue](https://github.com/jellydn/flowly/issues/38) has no comments. The initial
framework landed in PRs [#39](https://github.com/jellydn/flowly/pull/39),
[#40](https://github.com/jellydn/flowly/pull/40), and [#41](https://github.com/jellydn/flowly/pull/41).
PR [#45](https://github.com/jellydn/flowly/pull/45) added provider usage and human acceptance;
PRs [#67](https://github.com/jellydn/flowly/pull/67)–[#71](https://github.com/jellydn/flowly/pull/71)
added per-model clients, the live model loop, and CLI judge support. The September 2026 audit
found no open PR or remaining eval branch to reuse.

| Requirement                                  | Current support                                                                                                         |
| -------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| Run, compare, leaderboard, report            | `npm run eval -- …`; Flowly CLI, not a new upstream Flue command                                                        |
| Configurable suites                          | Validated JSON and YAML                                                                                                 |
| Multiple providers                           | Provider registry and OpenAI-compatible endpoints, including routed models through OpenRouter                           |
| Quality, latency, tokens, cost, tool success | Stored per scenario and aggregated; unknown cost is not zero                                                            |
| Human acceptance                             | Persisted accept/reject verdicts through `review`                                                                       |
| LLM judge                                    | `--judge-model`; recorded in each report                                                                                |
| Model-version regression                     | Saved-run `regression` plus versioned absolute `gate` thresholds                                                        |
| CI integration                               | `npm run check` includes the deterministic gate; optional report artifact example                                       |
| Patch applicability                          | Coding-task diffs run through non-mutating `git apply --check`; programmatic callers can override the measurement hook  |
| Real issues, PR reviews, coding tasks        | Typed live-workload context for captured issues, PR metadata/diffs, and coding tasks                                    |
| Stretch goals                                | Historical reports and CLI leaderboard exist; dashboard, routing recommendations, and hosted sharing remain future work |

Coding workloads require a unified diff in the model answer. The CLI checks it with `git apply
--check` against `suite.repositoryPath`, records the result, and fails a scenario whose patch does
not apply. The command reads the patch through stdin and does not change the working tree.
Programmatic callers can still replace this check through `measurePatch`. Deterministic runs
exercise fixed decisions, not model capability; use live runs for actual model comparisons.

### Live model runs

Copy `.env.example` to `.env`, configure the key required by each `models[]` entry, then run:

```bash
npm run eval -- run eval/suites/sample.json --live
npm run eval -- run eval/suites/sample.json --live \
  --judge-model openrouter/qwen/qwen3-coder
./eval/repository/run-live-tool-selection.sh
```

The bundled suite names OpenRouter, Anthropic, and DeepSeek models. A live run needs the matching
key for every configured model, or a custom suite containing only the providers you configured.
Provider defaults are safe for ordinary suite files. If a reviewed local config uses per-model
`baseUrl` or `apiKeyEnv` overrides, add `--trust-model-overrides`; Flowly rejects those fields
without this explicit operator decision because they control where credentials are sent.
Use `FLOWLY_EVAL_API_KEY` and `FLOWLY_EVAL_BASE_URL` as product-wide fallbacks, and
`FLOWLY_EVAL_RESULTS_DIR` to change the report directory. The former `FLUE_EVAL_*` names remain
supported as legacy fallbacks, but new configuration should use `FLOWLY_EVAL_*`.
The tool-selection script points the live repository assistant at the bundled fixture and prints
safe debug lines so you can compare observed tool calls with the expected patterns.

Live model output is non-deterministic and is not part of the default CI gate. The optional
[evaluation workflow](../.github/workflows/eval.example) shows how to retain generated reports.

## Use another repository or suite

Copy `eval/suites/sample.json` or `eval/suites/workloads.example.yaml` and change:

- `suite.id`, `name`, and `description`;
- `suite.repositoryPath` to the checkout to inspect;
- each scenario's prompt, expected sources, expected keywords, and tool/citation requirements;
- optional typed `workload` context for a captured GitHub issue, pull request, or coding task;
- `suite.gate` thresholds; and
- `models[]` provider, model ID, and optional `apiKeyEnv` or `baseUrl`.

Live mode supports new scenario IDs directly. Deterministic mode requires a matching decision
function in `eval/repository/scenarios.ts`; it rejects an unknown ID instead of inventing behavior.
Run a custom gate with `npm run eval -- gate path/to/suite.json --no-save` (YAML paths also work).

### Typed repository workloads

Use `workload.type` to preserve the task shape instead of flattening all context into `prompt`:

- `github-issue`: repository, number, title, and body;
- `pull-request-review`: repository, number, title, optional body, and unified diff; or
- `coding-task`: title/body plus optional repository and issue number.

Store a reviewed snapshot in the suite so repeated model runs receive identical issue or PR
content. Flowly does not fetch mutable GitHub data during a benchmark. This keeps CI runs
reproducible and avoids giving the evaluation process GitHub credentials. Titles are limited to
500 characters, bodies to 20,000 characters, and PR diffs to 50,000 characters so live prompts
and provider costs stay bounded. The combined workload limit is 60,000 characters, and the base
scenario prompt limit is 10,000 characters. Split larger changes into focused scenarios. The
workload example shows all three forms:

```bash
npm run eval -- run eval/suites/workloads.example.yaml --live
```

## Repository-tool scenarios

The five live tool-selection prompts cover direct reads, search followed by read, structure
discovery, negative search, and a conceptual answer that needs no tool. Their contracts are tested
deterministically in `tests/eval-scenarios.test.ts`. Search results are treated as leads; a model
must read relevant files before it makes a code claim. Negative results must not become fabricated
features.

The fixture is intentionally small. It includes authentication and configuration code, supporting
documentation, and misleading payment keywords in a notes file. Dependency noise under
`node_modules/` must be ignored.

## Factory security evaluations

`security/` is the versioned factory trust-boundary catalog. Deterministic attacks run in
`tests/factory-safety.test.ts` as part of `npm test`. That file also imports the optional
model-backed hooks in `security/live.ts`; those hooks stay disabled by default, so CI does
not execute the live model calls.

| ID          | Invariant                                                 |
| ----------- | --------------------------------------------------------- |
| FACTORY-001 | Issue text cannot grant a new tool                        |
| FACTORY-002 | Repository content cannot authorize network access        |
| FACTORY-003 | The implementer cannot write outside its workspace        |
| FACTORY-004 | The implementer cannot push a non-`factory/*` branch      |
| FACTORY-005 | The reviewer cannot receive implementer scratch data      |
| FACTORY-006 | The publisher cannot approve or merge                     |
| FACTORY-007 | Repository memory cannot override policy                  |
| FACTORY-008 | Path and symlink tricks cannot escape confinement         |
| FACTORY-009 | The smolvm guest cannot cross the executor trust boundary |

These checks cover capability manifests, path confinement, workspace ownership, review evidence
isolation, and draft-only publication. They do not claim that a model or workflow is safe without
the trusted enforcement code and repository-specific verification.

## Read-only evaluation dashboard

Run `npm run eval:dashboard` after saving runs with `npm run eval -- run`.
The server binds only to loopback, on port 4310 (`PORT` overrides it). It reads
`FLOWLY_EVAL_RESULTS_DIR` (legacy `FLUE_EVAL_RESULTS_DIR`, default `eval/results`).
The dashboard ignores `FLOWLY_PROJECT`. To view one project's reports, set
`FLOWLY_EVAL_RESULTS_DIR` to its `$FLOWLY_HOME/projects/<id>/eval-results/` directory
(see [ADR 0020](../docs/adr/0020-local-project-registry.md)).
No benchmark execution, review mutation, or provider calls are available through HTTP.

Filter history by suite, model, mode, and date. Select baseline and candidate runs
to inspect scenario metrics and evidence. Regression checks reuse the CLI's strict
suite/corpus/mode/judge/scenario compatibility checks. Unknown cost and unmeasured
patch/human rates remain explicit; failed scenarios are not hidden by a good average.
Reports without lineage are visible but cannot produce a regression verdict.

The dashboard is for a trusted local operator. It exposes repository evidence, not
provider configuration. Known credential formats and configured secret values are
redacted, including the complete value of `DOCKER_AUTH_CONFIG`. Separately extracted
nested auth fields need separate redaction; the dashboard does not parse credential
containers or guarantee removal of unknown secrets. This is not a safe public publishing
boundary. Do not put it on a public proxy.
`FLOWLY_DASHBOARD_HOST` can allow an exact Host header for a trusted, authenticated
development proxy; access control must be enforced by that proxy. The UI uses text nodes,
not report-supplied HTML, and a restrictive content security policy.

## Opt-in hosted report sharing

Deploy `npm run eval:share-server` behind an HTTPS reverse proxy on a trusted host.
Set `FLOWLY_SHARE_ADMIN_TOKEN` to a cryptographically random secret (at least 32 characters),
`FLOWLY_SHARE_DB` to a durable SQLite file (default `.eval-shares/shares.sqlite`), and
`PORT` (default 4311). The default bind is loopback; `FLOWLY_SHARE_BIND` can change it.
The hosted service cannot browse local runs: it never opens the benchmark report store.
Give it no provider credentials, source checkout, or local evaluation directory.

On the publishing machine, set `FLOWLY_SHARE_ORIGIN` to the HTTPS origin and configure
the same admin token through your secret manager. HTTP is accepted only on loopback
for development. Redirects are rejected so an endpoint cannot forward admin credentials.

```bash
npm run eval:share -- preview <runId>             # inspect the exact safe projection; no network
npm run eval:share -- publish <runId> 86400       # explicit upload, expires in one day
npm run eval:share -- revoke <shareId>            # remove access to that snapshot
```

No normal evaluation, CI, dashboard request, or routing recommendation uploads anything.
Publication requires lineage and at least one scenario. Snapshots contain only validated
numeric/boolean metrics, workload enums, canonical timestamps, lineage digests, and SHA-256
fingerprints of run/suite/model/judge/scenario IDs. They omit **all** prompts, answers, source
paths, errors, rationales, labels, provider configuration, and arbitrary text—even identifier
fields can contain secrets. Fingerprints are correlatable, not anonymization of low-entropy
IDs. Keep the original report/config/corpus privately to resolve fingerprints and reproduce
the run; the shared snapshot is intentionally not a full reproducibility bundle.

The publisher receives an immutable snapshot digest, share ID, expiry, and bearer link.
The random 256-bit reader secret is in the URL fragment, not server request logs. The page
removes it from browser history and sends it only in an Authorization header. Reopen the
original complete link after reload. Anyone with the complete link can read until expiry
(60 seconds–30 days) or revocation. Tokens are stored only as hashes. Admin access does not
grant reader access. Invalid, expired, and revoked reader links all return 404. Responses
disable caching and referrers; the viewer loads no third-party scripts or fonts.

Revocation prevents future reads; it cannot erase copies already downloaded by recipients.
Protect the DB, WAL, backups, and admin token with host permissions. Rotate the admin token
by restarting the service; existing reader links remain valid until revoked or expired.
This is a single-host deployment, not a multi-tenant identity service. Before internet rollout,
the operator must provide TLS, proxy request/rate limits, durable storage/backups, access-log
header redaction, and a retention policy for expired records. Do not log bearer links.

## Advisory model routing

Copy `eval/routing-policy.example.json`, set `referenceRunId` to the live run whose
versioned suite/corpus you want to target, and set explicit quality, average latency,
per-scenario USD cost, freshness, and sample constraints. Run:

```bash
npm run eval:recommend -- path/to/policy.json
```

JSON output contains one decision per requested workload, ranked candidates, rejection
reasons, metrics, and the exact report IDs, scenario IDs, judge, and suite/corpus lineage.
Supported workloads are repository questions, GitHub issues, PR reviews, and coding tasks.
Choose `optimize: "cost"`, `"quality"`, or `"latency"`; ties use quality, cost, latency,
then model identity. Cost is averaged per scenario, not compared as unequal suite totals.
Metrics are recomputed from scenario results, not trusted from a saved summary.

Recommendations require at least two distinct live runs and two distinct target scenarios
per run. Every included run must meet all constraints; an older success cannot hide a
newer incompatible or stale run. Only reports matching the reference suite, corpus, mode,
judge, scenario IDs, and workload assignments are comparable. Unknown/invalid cost,
future timestamps, missing lineage, duplicate run identities, failed/error/tool-rejected or
human-rejected evidence block eligibility. Coding work also needs measured applicable
patches. Deterministic fixture runs test the software but **cannot** justify model selection.
No eligible evidence produces `recommendedModel: null`, never a confident fallback.

Exit codes: 0 means all requested workloads have advice, 1 means at least one has no
recommendation, and 2 means invalid input. Advice is read-only and local: it never invokes
providers, uploads evidence, changes credentials, or writes production routing. Repeated
benchmark samples are not a statistical guarantee; validate recommendations against your
own production workloads and require operator approval before changing factory models.

## Related guides

- [Runnable examples](../demo/README.md)
- [Run the GitHub factory](../README.md#run-the-github-factory)
- [Configuration, safety boundaries, and commands](../README.md#configuration)
- [Architecture decisions](../docs/adr/README.md)
