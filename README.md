# Flowly

> AI-native engineering automation for GitHub repositories.

[![CI](https://github.com/jellydn/flowly/actions/workflows/ci.yml/badge.svg)](https://github.com/jellydn/flowly/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](./LICENSE)

Flowly is a [Flue](https://flueframework.com/) application with three jobs:

- answer questions about a local repository with file citations;
- review pull requests without approving them; and
- turn labeled GitHub issues into independently reviewed **draft** pull requests.

Flowly runs in your own environment. It is not a hosted service or a one-click GitHub App.

## Choose a path

| Goal                                              | Start here                                                                    |
| ------------------------------------------------- | ----------------------------------------------------------------------------- |
| See the flow for your starting point              | [Usage flows](./docs/flows/README.md)                                         |
| Try Flowly without credentials                    | [Run the demos](#try-it-without-credentials)                                  |
| Ask questions about a local checkout              | [Analyze a repository](#analyze-a-repository)                                 |
| Automate issue-to-draft-PR work                   | [Run the GitHub factory](#run-the-github-factory)                             |
| Run the factory in offline VMs on your Mac        | [smolvm executor (experimental)](#run-the-factory-in-smolvm-vms-experimental) |
| Review pull requests                              | [Run the PR reviewer](#run-the-pr-reviewer)                                   |
| Benchmark models or inspect safety controls       | [Read the evaluation guide](./eval/README.md)                                 |
| Prepare an approval-gated Slack operations digest | [Ops digest pilot](./docs/ops-digest.md)                                      |

## What Flowly does

### Repository assistant

The repository assistant uses six read-only tools:

- `list_files` — discover repository structure;
- `read_file` — read a bounded line range;
- `search_code` — search source files;
- `search_docs` — search documentation;
- `retrieve` — semantic retrieval over a lazy TF-IDF index; and
- `related_context` — find cited imports, owners, dependencies, linked docs, and issue references.

It collects evidence within a shared inspection budget, then answers with file and line citations. It is not given a shell, write access, Git access, or network access.

### PR reviewer

The PR reviewer reads the diff and relevant repository context, validates findings against changed lines, and posts one GitHub review. It can comment or request changes, but it cannot approve, merge, or modify code.

### GitHub factory

The factory handles this flow:

```text
labeled issue
  → classify
  → plan
  → implement in an isolated clone
  → run repository checks
  → independent review
  → open a draft PR
```

It stops when an issue is not actionable or verification fails. It never auto-approves, auto-merges, deploys, or writes to the source checkout. Factory branches use the `factory/*` prefix.

## Try it without credentials

Requirements: Node.js `>=22.19.0` and npm.

```bash
npm install
npm run demo:repository -- auth
npm run demo:factory
npm run demo:end-to-end
```

These deterministic demos use the bundled fixture. They do not call GitHub, change a repository, or require a model key.

See [demo/README.md](./demo/README.md) for the examples and their shell entrypoints.

## Analyze a repository

Install Flowly and create a local environment file:

```bash
git clone https://github.com/jellydn/flowly.git
cd flowly
npm install
cp .env.example .env
```

Set `OPENROUTER_API_KEY` in `.env`, then point `REPOSITORY_PATH` at the checkout you want to inspect:

```bash
REPOSITORY_PATH=/absolute/path/to/repository \
  npm start -- --input '{"message":"Explain the architecture and cite the files you used."}'
```

The default model is `openrouter/qwen/qwen3-coder`. Set `REPO_ASSISTANT_MODEL` to another model from [Flue's model catalog](https://flueframework.com/models.json).

For a direct Flue invocation:

```bash
npx flue run agents/repo-assistant.ts \
  -m "Find the main application entry point and explain how it starts."
```

`REPOSITORY_PATH` defaults to `../oak` for the example configuration. The assistant only reads the configured checkout.

### Select a registered project

Install Flowly in its own checkout and register each target folder once. Git and non-Git folders both work:

```bash
npm run project -- register /absolute/path/to/app   # prints {"id":"prj_…","root":…}
FLOWLY_PROJECT=prj_… npm start -- --input '{"message":"Explain the entry points."}'
```

- Only the operator registers projects. The registry is `$FLOWLY_HOME/projects.json` (default `~/.flowly`), outside every project. Model output and job text cannot add a project or supply a path.
- `FLOWLY_PROJECT_CWD` limits the assistant to a subdirectory, given relative to the root. Absolute paths, `..` and symlinks out of the root are refused.
- Flowly stops with an error when the ID is unknown, the root is missing or moved, the root is now a symlink, or the Git repository at the root changed. It does not fall back to `REPOSITORY_PATH`, and it refuses `FLOWLY_PROJECT` together with `REPOSITORY_PATH`, `FLOWLY_EVAL_RESULTS_DIR` or `FLOWLY_MEMORY_STORE`.
- Eval reports and repository memory for the project are kept in `$FLOWLY_HOME/projects/<id>/`. Older unscoped state is not read until you assign it: `npm run project -- adopt <id> eval-results|memory <path>` copies it into one project.
- **Registration only allows read-only inspection.** It does not allow running commands on the host, Git writes, or publication.
- **The configured model provider receives the source text that the tools read.** Choose a provider with suitable data protection for private code.

See [ADR 0020](./docs/adr/0020-local-project-registry.md).

## Run the GitHub factory

The checked-in workflow is configured for this repository. To use Flowly in another repository, call Flowly's reusable workflow [`.github/workflows/factory.yml`](./.github/workflows/factory.yml) ([ADR 0036](./docs/adr/0036-reusable-factory-workflow.md)):

1. Copy [`.github/workflows/factory-caller.example`](./.github/workflows/factory-caller.example) into the target repository as `.github/workflows/flowly-factory.yml`, and pin `uses:` and `flowly-ref` to the same Flowly commit SHA.
2. Commit an autonomy policy at `.flowly/factory-autonomy.json` in the target (copy [`factory-autonomy.example.json`](./factory-autonomy.example.json)), or set `autonomy-policy: ''` for `plan-only`.
3. Add the `OPENROUTER_API_KEY` secret and a label named `factory`.
4. Optional: add `.flowly/checks.json` for mandatory owner checks, and `verifier-prepare: npm-ci` when they need npm dependencies.
5. Optional: for CI on the draft PR, install a GitHub App on the target and set `app-client-id` and the `FLOWLY_APP_PRIVATE_KEY` secret ([ADR 0029](./docs/adr/0029-github-checks-on-draft-pr-head.md)).
6. Label an actionable issue `factory`.

The reusable job checks out the target into `target/` with full history and Flowly into `flowly/`, and runs `npm run run-factory` from `flowly/` with `REPOSITORY_PATH` and `GITHUB_REPOSITORY` set to the target. `run-factory` stops before any other step unless every `origin` fetch and push URL of `REPOSITORY_PATH` names `GITHUB_REPOSITORY` ([ADR 0039](./docs/adr/0039-repository-path-checkout-check.md)). It uses one concurrency group per issue and the least permissions: `contents: write`, `pull-requests: write`, `issues: write`, `checks: read`, and `statuses: read`. The factory creates an isolated clone for implementation, runs the planner's repository-native checks, and publishes a draft PR only after verification and independent review pass. See the [new project flow](./docs/flows/new-project.md#step-5-add-the-factory-caller-workflow) for every input.

Important limits:

- the factory base branch is `FACTORY_BASE_BRANCH`, else the repository's default branch from the event, and it must exist as a local branch of the target checkout ([ADR 0031](./docs/adr/0031-configurable-factory-base-branch.md));
- Flowly does not install itself into the target repository;
- Flowly does not provision toolchains or production credentials; and
- Flowly never approves, merges, or deploys.

The factory autonomy defaults to `plan-only` and only proceeds on explicit policy evidence or confirmation (see `.planning/codebase/ARCHITECTURE.md`); repository memory and graduated autonomy are implemented in the factory code and covered by the deterministic safety tests, with design rationale in the [ADRs](./docs/adr/README.md).

To change many files in reviewed steps, run a migration campaign: `npm run campaign -- create <manifest.json>` plans batches of at most `maxFilesPerBatch` files, `approve <id> --digest <sha256> --by <name>` approves that exact plan, `run <id>` sends each batch through the factory to its own draft PR, and `inspect <id>` shows each batch's state and PR. `run` refuses an unapproved campaign. See the [campaign flow](./docs/flows/campaign.md) and [ADR 0032](./docs/adr/0032-campaign-operator-command.md).

### Operator approval

Approval is simple on purpose. [ADR 0010](./docs/adr/0010-vps-pilot-and-provider-policy.md) records the decision for the single-owner VPS pilot.

- **The default is `plan-only`.** Without `FACTORY_AUTONOMY_POLICY`, the run records a plan and stops before implementation.
- **Only the operator grants authority.** The operator sets the policy file and `FACTORY_CONFIRM_BOUNDARY` (`implementation` or `publication`) on their own VPS. A confirmation advances one run past one boundary. A failure event on the run cancels it. Issue text, labels, repository content, and model output cannot set either value.
- **Checks come before push. Review comes before the draft.** Flowly pushes the `factory/*` branch only after the verification commands pass. An independent reviewer then reads the diff before the draft PR opens. There is no review-before-push step and no approval for each commit.
- **A red review can still open a draft.** When the policy allows publication, a review with findings still publishes a draft PR. The PR body lists the findings and says "Ready for human review: no".
- **Flowly never approves, merges, or deploys.** Human GitHub review stays the final step.

Use `npm run factory -- runs explain <run-id>` to see the evidence. It shows the last gate and its decision reason, the policy version, the effective autonomy level, the review summary, and each unresolved review finding. It also prints the run's stored autonomy explanation: which demotions apply, and which events no longer demote and why. A run saved without one shows `Autonomy explanation: not recorded.` ([ADR 0022](./docs/adr/0022-runs-explain-autonomy-audit.md)).

Use `npm run factory -- metrics` to report the five "Flowly builds Flowly" measures (task success rate, cost per accepted PR, human interventions per task, time from issue to PR, and post-merge defect rate) against their targets. Add `--json` for the raw report and `--as-of <date>` to fix the report time. It reads PR, review, and `factory-defect` issue state, so it needs `GITHUB_TOKEN` in every store mode. An unknown cost or time shows as unknown, never as zero. Time to PR ends when the run is ready for a human: at `run.completed` after the configured GitHub checks pass, or at the draft PR when the run has no GitHub checks. A run whose checks fail counts as not human-ready, and one whose checks never report (the default Actions token starts no workflow) stays pending; the report names the end point of each sample ([ADR 0040](./docs/adr/0040-time-to-pr-ends-when-human-ready.md)). Record a human action that no event records, such as a manual repair, with `npm run factory -- intervention <run-id> <clarification|manual-repair|retry|policy-exception> [note]`. See [ADR 0025](./docs/adr/0025-factory-outcome-metrics.md).

The draft PR body and `runs explain` show each acceptance criterion as passed, failed, or unverified, then one line such as `2 passed, 0 failed, 1 unverified. Verified completion: no.` Only trusted evidence for the exact candidate counts: a plan check that passed, a file the candidate changed, or a person's decision. The reviewer's opinion is shown but never counts. When a criterion needs a person, record the decision on the completed run with `npm run factory -- runs decide <run-id> <criterion-number> passed|failed --note <text>`. A decision cannot pass a criterion whose check failed, and a new candidate makes it stale. See [ADR 0030](./docs/adr/0030-acceptance-criterion-evidence.md).

Residual risks:

- The branch is on the remote before the review runs. A failed review does not remove pushed content, so keep secrets out of candidates and use branch protection.
- Operator confirmation trusts whoever controls the VPS environment. It is not a multi-user identity or approval service. Revisit ADR 0010 before shared use.

### Run state on a VPS (opt-in run journal)

In GitHub Actions the run state lives in a hidden comment on the source issue, and the workflow's per-issue concurrency group keeps one writer. A supervised worker with a persistent disk can set `FACTORY_RUN_DB` instead. Flowly then keeps runs in a local SQLite journal, where each save is one transaction and only one process can create each revision. The worker records each push and draft PR before the call. After a crash, a replay reads the remote result before it calls again, so it does not create a second draft PR. `npm run factory -- runs explain <id>` shows an effect without a confirmed result as `uncertain`. The issue comment becomes a mirror. See [ADR 0016](./docs/adr/0016-factory-run-effect-journal.md) and the [run journal runbook](./docs/factory-run-journal.md) for mounts, backups, and restore.

### Retry a failed run

When a check fails, the factory comments on the issue with the command, its exit code, and the run id. A new `factory` label alone does not start the run again. To try again, run `npm run factory -- runs retry <run-id>` against the same store as the worker, then add the `factory` label again. The next attempt keeps the plan, starts from a fresh clone of the base, and pushes to its own `…-attempt-N` branch. The run keeps the failed attempt, so `runs explain`, cost counts, and autonomy history still see it ([ADR 0021](./docs/adr/0021-factory-run-retry.md)).

### Repair rounds

Add a `repair` block to the autonomy policy to let a run fix itself. With `"repair": { "maxRounds": 2 }`, a failed check or a review that requests changes sends the findings and the failed-check output back to the implementer, and the run tries again as a new attempt on its own `…-attempt-N` branch. After the last round, the run stops as `failed` with the reason and publishes no draft PR. An optional `maxSpendUsd` also stops the loop once the implementer's reported spend reaches it. The Flue implementer reports the tokens and catalog cost of each response; the run stops when a round's cost is unknown, which includes a cost of 0 with tokens, as from a free model, so use `maxRounds` alone with a free model. After the draft PR opens, the run deletes the branches of its earlier rounds and retries that it pushed and that have no draft PR ([ADR 0037](./docs/adr/0037-repair-cost-and-branch-cleanup.md)). `npm run factory -- runs timeline <id>` shows each round as `repair.started` and `repair.completed` ([ADR 0024](./docs/adr/0024-factory-repair-loop.md)).

When the factory asks for more input, edit the issue to answer, then add the `factory` label again. The same run continues, and the event log counts the answer as one human intervention.

## Verify in a bubblewrap sandbox (opt-in)

By default, the local executor runs plan checks as the orchestrator's user, with only the network removed. Set `FLOWLY_VERIFIER=sandbox` to run each check in a disposable [bubblewrap](https://github.com/containers/bubblewrap) sandbox instead ([ADR 0015](./docs/adr/0015-sandboxed-native-verification.md)):

- only the candidate tree (at `/workspace`; the factory passes a copy without `.git`, [ADR 0017](./docs/adr/0017-candidate-git-metadata-boundary.md)), read-only system directories, and the Node install that runs Flowly are mounted;
- `HOME` and `/tmp` are private and empty, and no host credentials or sockets are visible;
- each check has its own PID namespace, no network, and process, file size, memory, output, and time limits.

| Variable                      | Default | Purpose                                                                                                                                                                                                                    |
| ----------------------------- | ------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `FLOWLY_VERIFIER`             | `host`  | `sandbox` selects the sandbox verifier. Other values fail. Not used with `FLOWLY_EXECUTOR=smolvm`.                                                                                                                         |
| `FLOWLY_VERIFIER_PREPARE`     | unset   | `npm-ci` runs `npm ci --ignore-scripts` from `package-lock.json` before the checks. Only that step gets the network and the variables that `FLOWLY_VERIFIER_PREPARE_ENV` names, so checks such as `npm test` pass offline. |
| `FLOWLY_VERIFIER_PREPARE_ENV` | unset   | Comma-separated names of orchestrator variables, such as registry credentials, that only the preparation step receives.                                                                                                    |

It needs Linux with bubblewrap 0.8 or later, util-linux `prlimit`, and unprivileged user namespaces (`sudo apt-get install bubblewrap` on Ubuntu). If the sandbox cannot start, the run fails with the reason. It never falls back to host execution. Preparation refuses a project `.npmrc` and lockfile entries outside the public npm registry. Block cloud metadata with a host firewall, because the preparation step shares the host network.

## Require owner checks for every candidate

A repository owner can name checks that every factory run must pass ([ADR 0023](./docs/adr/0023-trusted-candidate-checks.md)). Commit `.flowly/checks.json` to the base branch:

```json
{ "version": 1, "mandatory": ["npm test"], "definitions": ["package.json"] }
```

- Flowly reads the file from the base commit, so a candidate that edits it does not change the rules for its own run.
- A plan may add checks. If it leaves out a mandatory command or changes its text, such as `npm test || true`, the run fails before any check runs.
- The run records the policy, verifier, base, and candidate digests with the exit code, timeout, and duration of each check. Flowly pushes and publishes only when this evidence is for the exact commit and every check passed in time.
- If the candidate changes a `definitions` path or the policy file, the draft PR is not marked ready for human review, and the review names the files.

A mandatory `npm test` needs installed dependencies, so use it with `FLOWLY_VERIFIER=sandbox` and `FLOWLY_VERIFIER_PREPARE=npm-ci`.

Flowly's own policy makes `npm run check` mandatory, and the `factory` job in `event-router.yml` uses the sandbox verifier with `npm-ci` preparation ([ADR 0027](./docs/adr/0027-flowly-owner-checks-in-sandbox.md)). To run a clone's mandatory checks the same way, without a model or token, run `FLOWLY_VERIFIER=sandbox FLOWLY_VERIFIER_PREPARE=npm-ci npx tsx scripts/verify-owner-checks.ts <clone> <base-ref>`. The CI `owner-checks` job does this for every pull request.

To also wait for the repository's own GitHub checks on the draft PR, add a `github` block ([ADR 0029](./docs/adr/0029-github-checks-on-draft-pr-head.md)):

> **Needs a GitHub App or personal access token.** GitHub does not start workflows for a PR that the Actions `GITHUB_TOKEN` opened, so with the default token the named checks never appear and every run ends as `missing`. Add this block only when the `factory` job publishes with an App or personal access token.

```json
{ "version": 1, "mandatory": ["npm test"], "github": { "checks": ["check"], "timeoutMinutes": 10 } }
```

- After it opens the draft PR, Flowly reads the named check runs and commit statuses on the exact commit it pushed, every 30 seconds, until they pass, one fails, or `timeoutMinutes` (default 10, at most 60) ends. A rate limit or 5xx answer only skips that poll; after a rate limit, the next poll waits for GitHub's `retry-after` or `x-ratelimit-reset` delay, and a delay that ends after the timeout stops the wait (ADR 0038). It only reads; it never merges, approves, or marks the PR ready for review.
- The run completes only when every named check passed. A failed, missing, or timed-out check fails the run and records which check; with a `repair` policy, the next repair round starts.
- If someone pushes to the PR branch during the wait, the observation no longer applies and the run stops without a repair.

## Run the factory in smolvm VMs (experimental)

> **Experimental and opt-in.** The default executor is `local`. Flowly uses smolvm only when you set `FLOWLY_EXECUTOR=smolvm`. If smolvm is not available, the run stops. It never falls back to `local`.

### What it is and when to use it

The smolvm executor runs the factory implementer tools and the verification commands in [smolvm](https://github.com/smol-machines/smolvm) microVMs on your own Mac. Use it when you run Flowly on a repository or an issue that you trust less, and you want:

- **a fixed cost**: the VMs run on hardware that you already have; there is no usage billing;
- **VM isolation**: each attempt gets a new microVM with its own kernel;
- **no network in the VM**: Flowly never passes `--net` and mounts no host directory; and
- **no tokens in the VM**: the model key, the GitHub token, the agent loop, and Git stay on the host.

[ADR 0010](./docs/adr/0010-vps-pilot-and-provider-policy.md) (VPS pilot) does not change. [ADR 0012](./docs/adr/0012-experimental-sprite-executor.md) records why Flowly does not use Fly.io Sprites: usage billing has no fixed cost limit.

### Requirements

- macOS on Apple silicon (arm64);
- smolvm 1.37.0 or later: `brew install smol-machines/tap/smolvm`;
- Node.js >= 22.19.0 and `npm ci` in the Flowly checkout; and
- a model key on the host, for example `OPENROUTER_API_KEY`.

The guest image needs only `sh` and `tar`. It does not need Git. `node:24-alpine` works.

### Quick start

```bash
brew install smol-machines/tap/smolvm
npm ci
export OPENROUTER_API_KEY=...            # stays on the host
FLOWLY_EXECUTOR=smolvm \
FLOWLY_VM_IMAGE=node:24-alpine \
FACTORY_RUN_STORE=$HOME/.flowly/runs \
FACTORY_AUTONOMY_POLICY=./autonomy-policy.json \
GITHUB_TOKEN=... GITHUB_REPOSITORY=owner/repo \
GITHUB_EVENT_NAME=issues GITHUB_EVENT_PATH=./event.json \
REPOSITORY_PATH=/path/to/target-checkout \
npm run run-factory
```

The autonomy policy must allow `implement-and-verify`. Without a policy, the run stops at `plan-only`, before any VM starts. See [`factory-autonomy.example.json`](./factory-autonomy.example.json) for the format. A configured demotion applies only while its event appears in the repository's last 10 factory run attempts. A `security-failure` demotes until you change the policy `version` to reset it ([ADR 0019](./docs/adr/0019-factory-demotion-window.md)).

### Configuration

| Variable                                  | Default                                             | Purpose                                                                   |
| ----------------------------------------- | --------------------------------------------------- | ------------------------------------------------------------------------- |
| `FLOWLY_EXECUTOR`                         | `local`                                             | `smolvm` selects the VM executor. Other values fail.                      |
| `FLOWLY_VM_IMAGE` / `FLOWLY_VM_BASE_PACK` | unset                                               | Guest source: an OCI image or a `.smolmachine` pack. Set exactly one.     |
| `FLOWLY_VM_PREFIX`                        | `flowly`                                            | Prefix. VM names are `<prefix>-<repo hash>-<run-id>-a<attempt>`.          |
| `FLOWLY_VM_CPUS`                          | `2`                                                 | vCPUs for each VM (1–8).                                                  |
| `FLOWLY_VM_MEMORY_MB`                     | `4096`                                              | Memory for each VM in MiB (512–16384).                                    |
| `FLOWLY_RUN_TIMEOUT`                      | `1800`                                              | Timeout in seconds for each command in the VM (1–7200).                   |
| `FLOWLY_MAX_ATTEMPTS`                     | `3`                                                 | Maximum attempts for each run (1–10).                                     |
| `FACTORY_RUN_STORE` or `FACTORY_RUN_DB`   | required (one)                                      | Local run state. The orphan VM sweep reads it at startup.                 |
| `FACTORY_AUTONOMY_POLICY`                 | unset (`plan-only`)                                 | Policy file. It must allow `implement-and-verify` for the VMs to run.     |
| `FACTORY_MODEL`                           | `openrouter/nvidia/nemotron-3-ultra-550b-a55b:free` | Model for classification, planning, implementation, and review (on host). |
| `OPENROUTER_API_KEY`                      | unset                                               | Model key. It stays on the host and never goes into a VM.                 |

### Security model

- The model loop runs on the host. Only the tool calls (read, write, shell) go into the VM, through a Flue `SandboxDriver` that is confined to `/work`.
- The VM gets the committed tree as a `git archive` tar. It never gets the `.git` directory, host mounts, or credentials. Flowly refuses to pass environment variables with secret-like names into the VM.
- Before Flowly imports the result, it parses the tar from the VM on the host and fails closed. It refuses absolute paths, `..`, `.git`, hard links, devices, symlinks that leave the tree, new or changed symlinks, macOS AppleDouble entries, and protected paths (`.github/`, `.flowly/`, `.flue/`, `.agents/`, `.gitmodules`, `.gitattributes`).
- Verification runs in a new offline VM, made from the commit that Flowly made on the host.
- Git reads `.gitattributes` and `.gitmodules` in every directory, so Flowly protects them at any depth. The base tree goes into the VM without `export-ignore` or `export-subst` changes.
- The `FACTORY-009` safety evals in `npm test` check these boundaries. See [eval/README.md](./eval/README.md).

### The stop before push

The smolvm path **stops after verification, before `git push` and before PR creation**. It makes no GitHub writes: progress goes to stderr, repository learning is off, and the draft PR publisher refuses, also for a stored run that already reached review. The run ends in `verifying` with the commit and the verification results in the run store. A later PR will remove this stop, but only after approval.

### Recovery and attempt limit

- An implementation lease (30 minutes) makes sure that only one process implements a run at a time. The holder renews it before verification and every 5 minutes while the checks run. A lease that expired cannot be renewed. A process that lost its lease cannot write results or push, does not fail the workspace, and deletes only its own attempt's VMs, never a later attempt's VM. Verification VMs are named by the lease attempt, so a recovered run never shares a VM with a stale process. The lease attempt is also a fencing token for the workspace: a recovery raises it on the clone it reuses, and the workspace then refuses to be failed or completed by an older attempt.
- After a restart, Flowly reclaims a run only after its lease expires, and only at a phase boundary. It never resumes in the middle of a command.
  - A run in `implementing` starts again with a new clone and a new VM, `-a<N+1>`. Flowly deletes the VMs of earlier attempts first.
  - A run in `verifying` runs verification again. The implementer does not run again.
- When a reclaim goes above `FLOWLY_MAX_ATTEMPTS`, the run goes to `failed` and Flowly deletes its VMs.
- At startup, Flowly deletes the VMs with its prefix that belong to no run with a live lease. It deletes only VMs whose names match `<prefix>-<repo hash>-<UUID>-a<N>`, so it does not touch other tools' VMs or another repository's VMs on the same host. It reads each run again before it deletes its VM.
- Each run has one `factory/*` branch, and each draft PR body has a hidden run marker. The publisher refuses a draft PR without the marker of the run.

### Limits

- Plan for about 4 GB of memory for each VM. One VM runs at a time for each run; use 1–2 VMs on a 32 GB Mac.
- The Mac must stay awake while a run is active (for example, use `caffeinate`).
- You start runs manually. There is no hosted trigger for the smolvm path yet.
- smolvm pulls the image on the host when the VM starts, so the first run takes longer.

### Check it end to end

`scripts/smolvm-e2e.ts` makes a small demo repository with no dependencies and runs the real `run-factory` with `FLOWLY_EXECUTOR=smolvm`. It uses a random dummy `GITHUB_TOKEN`, so no GitHub write is possible. It runs 8 checks: the run stops before push, the run is in `verifying` with a commit, all verification commands pass, the VM of attempt 1 is recorded, no protected path changed, nothing was pushed, no VM of this e2e run remains, and the model key is not in the output. The script uses its own random VM prefix, so it never touches the VMs of other runs.

```bash
OPENROUTER_API_KEY=... FLOWLY_VM_IMAGE=node:24-alpine npx tsx scripts/smolvm-e2e.ts
smolvm machine ls --json | grep -c '"name": *"flowly-' || true   # expect 0
```

Set `KEEP_SMOLVM_E2E=1` to keep the temporary directory.

## Run the PR reviewer

GitHub Actions supplies these variables in the routed `review` job:

```text
GITHUB_TOKEN
GITHUB_REPOSITORY
PR_NUMBER
BASE_SHA
HEAD_SHA
REPOSITORY_PATH
```

To run it locally:

```bash
GITHUB_TOKEN=... GITHUB_REPOSITORY=owner/repo PR_NUMBER=42 \
BASE_SHA=... HEAD_SHA=... REPOSITORY_PATH=. OPENROUTER_API_KEY=... \
  npm run review-pr
```

The reviewer supports full reviews and incremental reviews after new commits. It reads repository guidance from these files when present:

- `AGENTS.md`
- `CONTRIBUTING.md`
- `.github/pull_request_template.md`
- `.flowly/review-instructions.md`
- `.flowly/repository-learnings.md`

The agent may propose repository learnings, but it never writes them automatically.

## GitHub event router

The event router maps GitHub events to configured agent IDs. It decides what should run; the workflow performs the dispatch.

```bash
GITHUB_EVENT_NAME=... \
GITHUB_EVENT_PATH=... \
EVENT_ROUTER_CONFIG=event-router.config.json \
  npm run route-event
```

It supports pull requests, issues, issue comments, pull request reviews, pull request review comments, and workflow runs. Duplicate deliveries can be deduplicated in memory or through `EVENT_ROUTER_STORE`. Routers that share one store file record each delivery under a lock file, so only one of them dispatches it ([ADR 0013](./docs/adr/0013-shared-state-store-concurrency.md)).

The default configuration routes:

- pull request open/reopen/sync/ready-for-review events to `review` (the workflow review job additionally skips drafts, so drafts never trigger review); and
- `issues.labeled.factory` to `factory`.

## Sentry intake

`POST /webhooks/sentry` on the Flowly node server (`npm run build`, then `node dist/server.mjs`) turns a signed Sentry webhook into one GitHub issue per Sentry issue. It accepts the `issue` webhook (new and regressed) and the `event_alert` webhook (exception, frames, and release), copies only allow-listed fields, adds the `sentry` label, and never adds `factory` or starts a run. A person adds expected behavior and the `factory` label. Set `SENTRY_CLIENT_SECRET`, `GITHUB_TOKEN` (push access, so the label sticks), and `GITHUB_REPOSITORY`. Where to host the receiver is not decided; see [ADR 0033](./docs/adr/0033-sentry-issue-intake.md) and the [Sentry flow](./docs/flows/sentry-errors.md).

`npm run check-error-recovery` checks the error after the fix. For a `sentry` issue with a merged factory PR, the window starts `FLOWLY_RECOVERY_DEPLOY_DELAY_MINUTES` (default 30) after the merge and lasts `FLOWLY_RECOVERY_WINDOW_HOURS` (default 24). A run after the window ends reads the linked Sentry issue's events for it and posts one comment on the issue: stopped, still occurring, or unknown. A run before then posts nothing. It is read-only and needs `SENTRY_AUTH_TOKEN` and `SENTRY_ORG`. See [ADR 0035](./docs/adr/0035-post-deploy-error-check.md).

## Configuration

The most common settings are:

| Variable                         | Default                       | Purpose                                        |
| -------------------------------- | ----------------------------- | ---------------------------------------------- |
| `REPOSITORY_PATH`                | `../oak`                      | Checkout the assistant may inspect             |
| `FLOWLY_PROJECT`                 | unset                         | Registered project ID; replaces the path above |
| `FLOWLY_HOME`                    | `~/.flowly`                   | Project registry and project-scoped state      |
| `REPO_ASSISTANT_MODEL`           | `openrouter/qwen/qwen3-coder` | Flue model specifier                           |
| `REPO_ASSISTANT_MAX_STEPS`       | `8`                           | Shared inspection-call limit, from 1 to 20     |
| `REPO_ASSISTANT_DEBUG`           | `false`                       | Log safe tool-call summaries                   |
| `REPO_ASSISTANT_SEARCH_FALLBACK` | `false`                       | Fall back from search to a known-path read     |
| `GITHUB_TOKEN`                   | unset                         | GitHub access for review and factory workflows |
| `GITHUB_REPOSITORY`              | unset                         | Target repository in `owner/repo` form         |
| `SENTRY_CLIENT_SECRET`           | unset                         | Verifies Sentry webhooks for the Sentry intake |
| `PR_NUMBER`                      | unset                         | Pull request to review                         |
| `BASE_SHA` / `HEAD_SHA`          | unset                         | Commits that define the PR diff                |

PR review limits are separate from the assistant budget:

- `PR_REVIEW_MAX_FILES` — default `30`;
- `PR_REVIEW_MAX_DIFF_LINES` — default `4000`;
- `PR_REVIEW_MAX_CONTEXT_READS` — default `20`; and
- `PR_REVIEW_MAX_FINDINGS` — default `10`.

Reliability settings include `REPO_ASSISTANT_MAX_ATTEMPTS`, `REPO_ASSISTANT_INITIAL_DELAY_MS`, `REPO_ASSISTANT_MAX_DELAY_MS`, and `REPO_ASSISTANT_TIMEOUT_MS`.

Copy `.env.example` to `.env` for the provider configuration. Do not commit `.env` or credentials.

## Safety boundaries

Flowly keeps model decisions separate from trusted mutation code:

- repository inspection is read-only and path-confined;
- files, symlinks, dependencies, generated output, and oversized reads are bounded or skipped;
- factory implementation runs in an isolated clone with no network access;
- trusted adapters control Git and GitHub mutations;
- verification runs have timeouts, bounded output (64 KB per stream; a longer stream keeps its start and its end, where test runners print failures), and command limits;
- factory branches must be `factory/*`;
- independent review receives the issue, acceptance criteria, diff, and verification results, not implementer scratch data; and
- draft publication has no approval or merge path.

Deterministic adversarial checks cover these boundaries. Run them with:

```bash
npm test
```

See [eval/README.md](./eval/README.md) for the `FACTORY-001` through `FACTORY-009` safety catalog and model-evaluation commands.

## Useful commands

| Command                        | Purpose                                                           |
| ------------------------------ | ----------------------------------------------------------------- |
| `npm run check`                | Typecheck, test, evaluation gate, build, and documentation checks |
| `npm run typecheck`            | Run TypeScript checks                                             |
| `npm test`                     | Run Node's built-in test suite                                    |
| `npm run build`                | Build with Vite                                                   |
| `npm run eval:repository`      | Run seven deterministic repository scenarios                      |
| `npm run demo:repository`      | Run repository-analysis demos                                     |
| `npm run demo:factory`         | Inspect factory controls without side effects                     |
| `npm run demo:end-to-end`      | Run indexing, retrieval, citation, and evaluation demo            |
| `npm run factory -- runs list` | Inspect persisted factory runs                                    |
| `npm run campaign -- inspect`  | Inspect a migration campaign (also `create`, `approve`, `run`)    |
| `npm run factory -- metrics`   | Report factory outcome measures against their targets             |
| `npm run memory -- list`       | Inspect repository instincts                                      |
| `npm run project -- list`      | List registered local projects                                    |
| `prek run --all-files`         | Run the local oxlint and oxfmt hooks                              |

## Project structure

```text
agents/       Repository assistant, PR reviewer, and factory implementer
factory/      Issue pipeline, capability guards, workspaces, and publisher
github/       GitHub client, review adapter, and event router
sentry/       Sentry webhook intake that writes GitHub issues
review/       Diff parsing, review limits, state, and specialist pipeline
memory/       Opt-in repository instincts from structured outcomes
planner/      Plan, execute, replan, and reflect helpers
reliability/  Retry, timeout, validation, fallback, and safe errors
tools/        Confined repository inspection tools and TF-IDF retrieval
eval/         Deterministic/live benchmarks and security evaluations
demo/         Key-free examples
docs/         Architecture decision records and the static site
  adr/          # architecture decision records
```

## Development

```bash
npm install
npm run check
```

`npm run check` runs these checks in order:

1. TypeScript typecheck
2. tests
3. deterministic evaluation gate
4. Vite build
5. documentation check: the layout docs match the tree, and every ADR record has a readable number, title, and status

Linting and formatting are managed separately by `prek` and use `oxlint`/`oxfmt` from `PATH`.

## More documentation

- [Usage flows by starting point](./docs/flows/README.md)
- [Runnable examples](./demo/README.md)
- [Evaluation and safety guide](./eval/README.md)
- [Architecture decisions](./docs/adr/README.md); `npm run adr:list` prints the index
- [Software factory research and roadmap](./docs/research/software-factories/README.md)
- [Flue quick start](https://flueframework.com/docs/getting-started/quickstart/)
- [Flue tools](https://flueframework.com/docs/guide/tools/)

## License

MIT
