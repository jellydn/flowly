# Flow: migrate many files in approved batches

[All flows](./README.md) · [ADR 0032](../adr/0032-campaign-operator-command.md) · Status: **works with setup**

Use this flow when one change must reach many files, such as an API rename
across `src/`. You write a manifest, Flowly splits the files into small
batches, you approve that exact plan, and each batch goes through the normal
factory pipeline to its own draft PR.

`npm run campaign` is an operator command. It runs on your Linux machine or
worker, not in GitHub Actions. No campaign has run against a live repository
yet; the steps below come from the source code and its tests.

## Steps

| #   | You do                                                                     | Flowly does                                                                                                                                                        |
| --- | -------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 1   | Open one GitHub issue for the migration. Write a manifest (below).         | Nothing.                                                                                                                                                           |
| 2   | `npm run campaign -- create manifest.json`                                 | Lists the files in scope, orders them by `orderingDependencies`, cuts batches of at most `maxFilesPerBatch` files, and stores the plan with its SHA-256 digest.    |
| 3   | Read the printed batches. Run the `approve` command that `create` printed. | Approves only that digest. A changed plan, a wrong digest, or no `--by` name fails. Batches move from `planned` to `ready`.                                        |
| 4   | `npm run campaign -- run <id>` with the variables below.                   | Runs each ready batch in order through the factory: plan, implement in a clone of the base branch, offline checks, independent review, and one draft PR per batch. |
| 5   | `npm run campaign -- inspect <id>`                                         | Prints the campaign and each batch: state, files, run id, PR number, and failure evidence. It changes nothing.                                                     |
| 6   | Review and merge each draft PR yourself.                                   | Nothing. Flowly never approves, merges, or deploys.                                                                                                                |

When the owner check policy names GitHub checks, each batch also waits for them
on its draft PR head, as every factory run does ([ADR 0029](../adr/0029-github-checks-on-draft-pr-head.md)).

`run` refuses a campaign that is not approved before it starts any model or Git
work. It is safe to run again: finished batches are not repeated, and a batch
that stopped continues from its stored run.

## The manifest

```json
{
  "version": "1",
  "id": "typescript-api-migration",
  "repository": "owner/repo",
  "issueNumber": 119,
  "goal": "Migrate the TypeScript API to the v2 client",
  "constraints": ["Keep public behavior stable.", "Do not merge or deploy."],
  "includePaths": ["src/**"],
  "excludePaths": ["src/generated/**"],
  "maxFilesPerBatch": 5,
  "orderingDependencies": [{ "before": "src/models/**", "after": "src/api/**" }],
  "verificationCommands": ["npm test", "npm run typecheck"]
}
```

- `maxFilesPerBatch` is 1 to 100. Each batch's plan lists only its own files
  and runs the manifest's `verificationCommands`, whatever the planner proposes.
- `orderingDependencies` make the `after` batches wait. When a `before` batch
  fails, its `after` batches become `blocked` and do not run. A cycle fails `create`.
- Paths are relative to the repository. `..` and absolute paths fail validation.

## Configuration

| Variable                  | Used by         | Value                                                                                                       |
| ------------------------- | --------------- | ----------------------------------------------------------------------------------------------------------- |
| `FACTORY_CAMPAIGN_STORE`  | all             | Campaign JSON directory. Default `./.flowly-campaigns` (ignored by Git).                                    |
| `REPOSITORY_PATH`         | `create`, `run` | Checkout of the manifest's `repository` at the base branch; `origin` must name it (ADR 0039). Default: cwd. |
| `GITHUB_TOKEN`            | `run`           | Token that can push `factory/*` branches and open PRs in the target repository.                             |
| `GITHUB_REPOSITORY`       | `run`           | Must equal the manifest's `repository`, or `run` stops.                                                     |
| `FACTORY_BASE_BRANCH`     | `run`           | Base branch to clone and target with draft PRs (ADR 0031). Default `main`.                                  |
| `FACTORY_AUTONOMY_POLICY` | `run`           | Policy that allows `publish-draft-pr`. Without it every batch stops after its plan (see below).             |
| Model variables           | `run`           | `FACTORY_MODEL` and its provider key, as for `npm run run-factory`.                                         |

`run` also reads the other `run-factory` variables, such as
`FACTORY_CAPABILITY_POLICY`, `FACTORY_CONFIRM_BOUNDARY`, `FLOWLY_VERIFIER`, and
`FACTORY_WORKSPACE_ROOT`. It supports only the default local executor, so it
needs Linux for offline checks. `FLOWLY_EXECUTOR=smolvm` stops it.

```bash
GITHUB_TOKEN=... GITHUB_REPOSITORY=owner/repo \
REPOSITORY_PATH=/path/to/target-checkout \
FACTORY_AUTONOMY_POLICY=./autonomy-policy.json \
FACTORY_MODEL=... OPENROUTER_API_KEY=... \
npm run campaign -- run typescript-api-migration
```

## Where a campaign stops

| Stop                        | What `inspect` shows                                               | What to do                                                                                       |
| --------------------------- | ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------ |
| Not approved                | `state: planned`                                                   | Run the `approve` command with the digest that `create` printed.                                 |
| Autonomy gate (the default) | Batch `ready`, `lastError: Factory run stopped at planned; ...`    | Set `FACTORY_AUTONOMY_POLICY` or `FACTORY_CONFIRM_BOUNDARY`, then `run` again.                   |
| Model or network error      | Batch `ready` with `lastError`                                     | Fix the cause, then `run` again.                                                                 |
| Check or review failed      | Batch `failed` with `failureEvidence`; dependent batches `blocked` | The campaign ends as `completed-with-failures`. Fix those files by hand or start a new campaign. |
| All batches published       | `state: completed`, a `prNumber` on every batch                    | Review each draft PR.                                                                            |

`run` exits with 1 unless the campaign is `completed`.

## Gaps in this flow

- **One issue for all batches.** Every batch PR says `Part of #<issue>`, so
  merging a batch does not close the campaign issue. Close it yourself after
  the last batch merges. Progress comments from all batches go to that issue too.
- **Batch runs live in the campaign file.** `npm run factory -- runs show` does
  not see them; use `campaign inspect`. Batch runs record no model usage or cost
  events, so `npm run factory -- metrics` does not count them.
- **The inventory comes from the working tree** of `REPOSITORY_PATH`, while
  batches run on a fresh clone of the base branch. Keep the checkout clean and
  current. The listing skips symlinks, dependency and build folders, and files
  over 1 MB.
- **No workflow, no smolvm.** There is no GitHub Actions trigger, and the smolvm
  executor (which makes no GitHub writes) is not supported.
