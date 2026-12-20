# 36. A reusable workflow runs the factory for other repositories

Date: 2026-12-19

## Status

Proposed

## Context

`.github/workflows/event-router.yml` runs Flowly's npm scripts in the checkout of
the repository that received the event, so the factory works only for
jellydn/flowly. [ADR 0018](./0018-usage-flows-and-issue-intake.md) recorded this
gap (#227). The README listed steps for another repository, but nobody had
written or tested such a workflow.

Main already has the parts that a target repository needs: the base branch
comes from the event or `FACTORY_BASE_BRANCH` ([ADR 0031](./0031-configurable-factory-base-branch.md)),
the owner policy `.flowly/checks.json` is read at the target's pinned base and
runs in the bubblewrap sandbox, with optional `npm-ci` preparation
([ADR 0023](./0023-trusted-candidate-checks.md), [ADR 0027](./0027-flowly-owner-checks-in-sandbox.md)),
and GitHub checks can gate the draft PR head ([ADR 0029](./0029-github-checks-on-draft-pr-head.md)).
What was missing is the job that puts the target and Flowly side by side.

## Decision

1. **Flowly ships a reusable workflow**, `.github/workflows/factory.yml`
   (`on: workflow_call`), and a caller example, `.github/workflows/factory-caller.example`.
   The target copies the example, which triggers on `issues: [labeled]`. The
   reusable job runs only for the `factory` label. A called workflow sees the
   caller's `github` context, so `github.repository` and the event are the
   target's.
2. **Two checkouts in separate directories.** The target goes to `target/` with
   full history (`fetch-depth: 0`) at `base-branch` (empty means the default
   branch). Flowly goes to `flowly/` at `flowly-ref`, which the caller sets to
   the same commit SHA as its `uses:` line. `npm ci` and `npm run run-factory`
   run in `flowly/` with `REPOSITORY_PATH=<workspace>/target` and
   `GITHUB_REPOSITORY=github.repository`. The planner therefore never reads
   Flowly's files as target files.
3. **One writer per issue.** The reusable job owns the concurrency group
   `factory-<repository>-<issue>` with `cancel-in-progress: false`
   ([ADR 0013](./0013-shared-state-store-concurrency.md)). The caller sets no
   group, because the same group on both levels deadlocks.
4. **The autonomy policy is a file in the target.** `autonomy-policy` (default
   `.flowly/factory-autonomy.json`) is resolved inside `target/` and passed as
   `FACTORY_AUTONOMY_POLICY`. A missing file fails the run before the first
   issue comment. An empty input means `plan-only`.
5. **Token: the target's `GITHUB_TOKEN` by default; a GitHub App installation
   token when the owner sets `app-client-id`.** Both get the same least
   permissions, which the caller job must also grant:

   | Permission      | Why                                                          |
   | --------------- | ------------------------------------------------------------ |
   | `contents`      | write: push `factory/*` branches                             |
   | `pull-requests` | write: create or reuse one draft PR                          |
   | `issues`        | write: run-store and progress comments on the source issue   |
   | `checks`        | read: observe check runs on the draft PR head (ADR 0029)     |
   | `statuses`      | read: observe commit statuses on the draft PR head (ADR 0029) |

   The App token is minted for the target repository only, expires within an
   hour, and is needed when the owner policy names `github.checks`: GitHub
   starts no workflow for a PR that `GITHUB_TOKEN` opens. The run store then
   trusts the App bot account (`REVIEW_BOT_LOGIN=<app-slug>[bot]`). No personal
   access token: it outlives the job and acts as a person. The App action is
   pinned to a commit SHA because its step holds the private key.
6. **Push credentials reach only the push.** Both checkouts use
   `persist-credentials: false`. The factory clones `target/` locally and gives
   the token to `git push` alone ([ADR 0017](./0017-candidate-git-metadata-boundary.md)),
   so a token stored in `target/.git/config` would add exposure and no function.
7. **Identity comes from GitHub, not a registry.** The job does not use
   `FLOWLY_PROJECT` ([ADR 0020](./0020-local-project-registry.md)): registration
   grants read-only inspection, and a hosted runner has no operator registry.
   The run identity stays `github.repository` and the issue number.

## Alternatives

- **A copyable example only.** Rejected as the main path: each target would copy
  a job body that drifts from Flowly's environment variables. The example stays
  as the caller.
- **Move Flowly's own `event-router.yml` factory job onto the reusable workflow.**
  Deferred. It changes the dogfooding path, which checks out Flowly once, in the
  same change that adds the external path.
- **Persist the checkout credentials, as the issue text says.** Rejected for
  item 6.

## Consequences

### 📋 Positive

- A repository other than Flowly can run the factory with one small workflow
  file, a policy file, a secret, and a label.
- The job contract is tested (`tests/factory-workflow.test.ts`) and linted with
  actionlint.
- CI on the draft PR works with an App, with no long-lived token.

### 📋 Negative

- A reusable workflow cannot take extra steps. The target's checks get only the
  tools on `ubuntu-latest` and, with `verifier-prepare: npm-ci`, its npm
  dependencies. A target that needs other tools must copy the job.
- With `GITHUB_TOKEN`, the target must allow GitHub Actions to create pull
  requests (a repository setting), or the draft PR step fails.
- Only `OPENROUTER_API_KEY` is passed. Other providers need a new secret input.
- The caller must keep `uses:` and `flowly-ref` on the same commit. The test
  checks the example, not copies in target repositories.
- No end-to-end run on a disposable repository has reached a draft PR yet. The
  owner runs it before #227 closes.
