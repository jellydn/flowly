# 20. Local project registry and project-scoped state

Date: 2026-12-19

## Status

Accepted

## Context

[ADR 0011](./0011-projects-and-runners.md) chooses an operator-owned registry
that binds opaque project IDs to canonical runner-local roots, and requires
project-scoped state. Before this record, Flowly selected a target only through
`REPOSITORY_PATH`. Eval reports defaulted to the cwd-relative `eval/results`, and
the memory CLI defaulted to the cwd-relative `.flowly/repository-instincts.json`.
Two projects with the same basename and the same suite IDs therefore shared
reports and memory. Issue #188 asks for the first local slice: no daemon, no
writes, no new UI.

## Decision

1. The registry is the file `$FLOWLY_HOME/projects.json` (default `~/.flowly`).
   Only the operator CLI `npm run project -- register <path>` adds an entry. Each
   entry records a random `prj_<16 hex>` ID, the canonical root and, for a Git
   root, the canonical common Git directory. Non-Git folders are supported.
2. `FLOWLY_PROJECT=<id>` selects a project in the repo assistant, the eval CLI and
   the memory CLI. Model output and job text never supply a path. Combining it
   with `REPOSITORY_PATH`, `FLOWLY_EVAL_RESULTS_DIR`, `FLUE_EVAL_RESULTS_DIR` or
   `FLOWLY_MEMORY_STORE` is an error. Without `FLOWLY_PROJECT`, legacy behavior is
   unchanged.
3. Resolution fails closed. These are errors: an unknown or malformed ID, a missing
   root, a root that no longer resolves to itself (for example, it is now a
   symlink), a changed Git common directory, roots that contain each other,
   `FLOWLY_HOME` inside a root (or a root inside it), and a `FLOWLY_PROJECT_CWD`
   that is absolute, traverses out, or resolves outside the root through a
   symlink. Containment compares whole path segments, so `/a/app-2` is not
   inside `/a/app`.
4. State for a project lives in `$FLOWLY_HOME/projects/<id>/` (`eval-results/`,
   `repository-instincts.json`). Readers and indexes are built for each call from
   the resolved root. No code changes the process cwd or environment to switch
   projects.
5. Legacy unscoped state is quarantined: project mode never reads it, including
   the `.flue/` memory fallback. `npm run project -- adopt <id> eval-results|memory
   <path>` copies it into one project. It never overwrites, and it never infers
   ownership from a suite or repository name.
6. Registration grants read-only inspection only. It grants no host execution, no
   Git writes and no publication. The selected model provider still receives the
   source text that the tools read.

## Consequences

### 📋 Positive

- Two same-named projects keep separate readers, indexes, reports and memory.
  Disposable tests prove this with synthetic canaries and no provider key.
- `REPOSITORY_PATH` and its defaults keep working for existing users and CI.
- Later slices (#189 worktrees, #190 VPS intake) can key their state by the same
  project ID instead of a flattened `owner-repo` name.

### 📋 Negative

- Realpath checks run at selection time. A concurrent hostile change to the
  filesystem after selection needs OS isolation, as ADR 0011 says.
- The registry is a plain JSON file without a lock. It suits one operator who
  registers projects by hand, not concurrent registration.
- The PR reviewer and factory entrypoints still use `REPOSITORY_PATH`; they move to
  project IDs with the write and VPS slices.
