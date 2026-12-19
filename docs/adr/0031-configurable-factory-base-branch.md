# 31. Configurable factory base branch

Date: 2026-12-19

## Status

Accepted

## Context

The factory cloned `origin/main`, diffed against `origin/main`, and opened draft
PRs against `main`. These values were in three places: the `readDiff` callback
in `scripts/run-factory.ts`, the default of `FactoryWorkspaceManager.createWorkspace`,
and the default of `FactoryDraftPrPublisher`. A repository with another default
branch could not use the factory ([#228](https://github.com/jellydn/flowly/issues/228),
a gap that [ADR 0018](./0018-usage-flows-and-issue-intake.md) recorded).

The pipeline already passed an optional `baseRef` to workspace creation, and the
workspace lifecycle ([ADR 0007](./0007-factory-workspace-lifecycle.md)) already
records the base SHA of each clone. It refuses to resume a clone when the base
moved and refuses to reuse a clone with another base. The entrypoint did not set
the base, and the run did not record which base it used. Only the smolvm
executor recorded a base SHA, in `execution`.

## Decision

1. **Resolve the base branch once, at the entrypoint.** `resolveFactoryBaseBranch`
   in `factory/dispatch.ts` takes `FACTORY_BASE_BRANCH`, else
   `repository.default_branch` from the `issues.labeled` payload, else `main`.
   It rejects a name that Git could read as an option or a revision range.
2. **One value feeds clone, diff, and PR.** `scripts/run-factory.ts` passes
   `origin/<branch>` as the pipeline `baseRef` and `<branch>` as the publisher's
   `baseBranch`. The diff reads the base that the run recorded, and the resolved
   ref only for older runs without one.
3. **The run records its base.** `ImplementationResult` gets optional `baseRef`
   and `baseSha`. `runControlledImplementation` copies them from the workspace
   that the lifecycle hydrated, for every executor. Earlier attempts keep their
   own values in `previousAttempts`.
4. **The base rules of the workspace lifecycle do not change.** A moved base
   still refuses a silent rehydrate, and a different base for the same attempt
   still fails.

The clone copies the local branches of `REPOSITORY_PATH` as `origin/*`, so the
base branch must exist there as a local branch. A GitHub Actions checkout of the
default branch has it.

## Alternatives

- **Fail when no base is configured.** Rejected. GitHub sends
  `repository.default_branch` in every `issues` payload, so the `main` fallback
  only applies to hand-written payloads and tests. A failure would break them
  with no gain.
- **Store the base branch on `FactoryTask`.** Rejected for now. The task is the
  issue as the user wrote it, and its schema is the run identity input. The base
  is a property of an attempt, so it goes on the implementation result.
- **Read the default branch from the GitHub API.** Rejected. The payload already
  has it, and an API call adds a failure mode before the run starts.

## Consequences

### 📋 Positive

- Repositories whose default branch is not `main` can use the factory with no
  configuration.
- `FACTORY_BASE_BRANCH` can point the factory at a release or integration branch.
- The stored run record shows the base ref and SHA of each attempt, which later
  work on candidate restore (#182) can use.
- Flowly itself keeps `main`, so its runs behave as before.

### 📋 Negative

- A changed `FACTORY_BASE_BRANCH` does not move an attempt that already has a
  clone: the lifecycle refuses the new base for that attempt.
- A base branch that is not a local branch of `REPOSITORY_PATH` fails at clone
  time with a Git error, not at configuration time.
