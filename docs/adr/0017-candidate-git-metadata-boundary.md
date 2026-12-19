# 17. Candidate Git metadata boundary

Date: 2026-12-19

## Status

Accepted

## Context

The factory commits and pushes from an isolated clone
([ADR 0007](./0007-factory-workspace-lifecycle.md)). On the default local
executor, the implementer's `ReadWriteFs` and native verification both used the
whole clone as their root, `.git` included. Candidate code could therefore write
hooks, `core.fsmonitor`, config includes, or credential helpers into the clone.
Trusted Git then read that metadata during `commit`, `status`, and `push`, with
the inherited environment, `GITHUB_TOKEN` included. The implementer process also
received the whole `process.env`. This is finding S2 of the software factory
research (`docs/research/software-factories/security.md`), issue #178.

The smolvm executor already avoided this: the guest gets a committed tree, and
`tree-import.ts` validates the returned archive before it writes the clone.

## Decision

1. **Candidate code never gets the clone's Git metadata.** The local implementer
   and native verification each run on a copy of the committed tree in a new
   temporary directory (`factory/candidate-copy.ts`). Trusted Git writes the copy
   through a temporary index, so the copy has no `.git`.
2. **A candidate enters the clone only through the tree import rules.**
   `readTree` reads the implementer's copy with the archive rules: no `.git`
   entry at any depth, no symlink that leaves the tree, only files, directories,
   and symlinks. `importTree` then refuses protected paths (`.gitattributes`,
   `.gitmodules`, CI and agent configuration) and new or changed symlinks, as it
   does for smolvm. Verification changes to its copy are discarded; the pushed
   commit is the one that verification checked out.
3. **Trusted Git runs with explicit config and environment.** Every
   `FactoryGitAdapter` call adds command-line config that turns off hooks,
   `core.fsmonitor`, global attributes, credential helpers, and the `ext::`
   transport. It does not read system or global config, and it receives only
   `PATH`, `HOME`, `LANG`, `LC_ALL`, and `TMPDIR`.
4. **Only publication receives credentials.** `push`, and the `ls-remote` that
   reconciles a push (`remoteBranchSha`, ADR 0016), add the SSH agent socket and,
   for an HTTPS remote, an `http.<origin>.extraheader` built from the adapter's
   `pushToken` (`GITHUB_TOKEN` in `run-factory`). Git reads it from
   `GIT_CONFIG_*` variables, so the token is not in the process arguments.
5. **The implementer process gets an allowlisted environment.** It receives the
   base variables, the key of its model's provider, and the smolvm settings. Flue
   gets `--env /dev/null`, so it does not load the project `.env`.

The branch and remote checks do not change: every mutation still rechecks the
clone path, the `origin` fetch and push URLs, and the `factory/*` branch, and
fails closed.

## Consequences

### 📋 Positive

- Harmless hook, fsmonitor, include, filter, and symlink canaries in the tests do
  not run during trusted commit, status, or push.
- The local and smolvm executors apply the same candidate path rules.
- `GITHUB_TOKEN` reaches only the final push, and other provider keys stay out
  of the implementer.

### 📋 Negative

- The local implementer can no longer change protected paths or add symlinks.
  Such changes now fail the attempt, as they already did on smolvm.
- Native verification still runs on the host with the operator's user. It
  cannot reach the clone by its working directory, but it is not a sandbox. Host
  isolation of verification is a separate decision (issue #177).
- Each implementation and verification copies the committed tree once.
- The `pushToken` header is the only push credential for an HTTPS remote. The
  clone never inherited the header that `actions/checkout` stores in the source
  checkout, so the first live Actions run is the first end-to-end check of this
  path. It needs `GITHUB_TOKEN` with `contents: write`, which the `factory` job
  sets.
