# 39. REPOSITORY_PATH must be a checkout of the target repository

Date: 2026-12-20

## Status

Proposed

## Context

`npm run run-factory` and `npm run campaign` read files from
`REPOSITORY_PATH`, clone it, and push `factory/*` branches to its `origin`
remote with the target's token. The draft PR and the issue comments go to a
different source: `GITHUB_REPOSITORY` for `run-factory`, and the manifest's
`repository` for a campaign ([ADR 0032](./0032-campaign-operator-command.md)).
Nothing checked that these name the same repository.

With the wrong checkout, the planner read the wrong tree, a campaign planned
files that the target may not have, and the run failed late at push or at
draft-PR creation with a confusing error (issue #263, from the Pullfrog review
of #256). The push token header goes to the host of the checkout's remote, so a
checkout with a remote on another host would also send the token there.

[ADR 0020](./0020-local-project-registry.md) already makes project resolution
fail closed on a moved or changed checkout. [ADR 0031](./0031-configurable-factory-base-branch.md)
requires the base branch to be a local branch of `REPOSITORY_PATH`; it does not
say which repository that checkout is.

## Decision

1. **The checkout must name the target.** Every fetch URL and every push URL
   of the `origin` remote of `REPOSITORY_PATH` must parse to
   `<host>/<owner>/<repo>` and equal the target, compared without case. The
   host is the host of `GITHUB_SERVER_URL`, default `github.com`. The target
   is `GITHUB_REPOSITORY` for `run-factory` and the manifest's `repository`
   for `campaign create` and `campaign run`.
2. **Accepted URL forms:** `https://`, `http://`, `ssh://` (with or without a
   port), `git://`, and scp-like `git@host:owner/repo`, each with or without
   `.git` and a trailing slash. A local path, a `file://` URL, or a URL with
   more than `owner/repo` fails.
3. **Only local Git.** `factory/git.ts` reads the URLs with
   `git remote get-url --all origin` and `--push --all`, through the trusted
   Git configuration, with `GIT_CEILING_DIRECTORIES` so Git never reads a
   repository in a parent folder. No network call runs.
4. **Fail closed, before any effect.** `run-factory` checks before it creates a
   run store, a GitHub client, or the factory dependencies. `campaign create`
   checks before it lists the checkout, and `campaign run` before it builds the
   factory dependencies. The error names the expected repository, the URL kind,
   the URL without credentials, and what it points to.

## Alternatives

- **Check only in `scripts/factory-dependencies.ts`, as the issue proposed.**
  Rejected: `run-factory` opens its run store, which can create a SQLite file,
  before it builds those dependencies, and `campaign create` does not use them.
- **Compare only `owner/repo`.** Rejected: a remote on another host with the
  same path would get the push token.
- **Resolve the repository through the GitHub API.** Rejected: the check must
  work offline and before any credentialed call.

## Consequences

### 📋 Positive

- A wrong `REPOSITORY_PATH` stops at once with a clear error, before any model
  spend, clone, push, or GitHub write.
- The push token cannot reach a host other than the configured GitHub server.
- The reusable workflow ([ADR 0036](./0036-reusable-factory-workflow.md)) and
  Flowly's own workflow pass unchanged, because `actions/checkout` sets `origin`
  to the target's HTTPS URL.

### 📋 Negative

- A checkout whose `origin` is a local mirror or another remote name cannot run
  the factory. Point `origin` at the GitHub repository, or use a separate clone.
- An SSH host alias (for example `git@github-work:owner/repo`) or
  `ssh.github.com` does not match `github.com`. Use the canonical host in
  `origin`. Git expands `insteadOf` and `pushInsteadOf` rules in the
  checkout's own config before the check, so a rule that sends the push to
  another host fails it too.
