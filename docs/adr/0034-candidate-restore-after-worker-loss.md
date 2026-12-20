# 34. Restore the candidate after worker loss

Date: 2026-12-19

## Status

Accepted

## Context

Roadmap item R6 ([#182](https://github.com/jellydn/flowly/issues/182)). The run
journal ([ADR 0016](./0016-factory-run-effect-journal.md)) survives a crash, and
a recovered worker claims the run in `verifying` with a fenced lease. The
candidate itself lived only in the clone directory. The workspace lifecycle
([ADR 0007](./0007-factory-workspace-lifecycle.md)) said so: "resume still depends
on the local directory remaining on the same runner".

When the directory was gone, `createWorkspace` made a fresh clone at the base.
The checks then ran on the base tree, and only the pristine check after them
stopped the push, with a misleading reason. Trusted check evidence
([ADR 0023](./0023-trusted-candidate-checks.md)) must describe the exact
candidate, so a second worker must get the exact candidate back or stop.

## Decision

1. **Save the candidate as a Git bundle, addressed by its digest.** After the
   trusted commit, `FactoryWorkspaceManager.saveCandidate` asks
   `FactoryGitAdapter.bundleCandidate` for a bundle of the workspace branch minus
   the recorded base SHA. It holds only the commits a push would publish. It
   holds no Git config, credentials, hooks, index, untracked or ignored files,
   and no implementer scratch, which never enters the clone
   (`factory/candidate-copy.ts`). The adapter refuses a clone that is not clean
   at the candidate. `FileCandidateArtifactStore` keeps one file per sha256 digest
   and refuses a bundle over 16 MiB. The workspace record gets the digest before the
   bundle is written, so GC can remove a bundle even when the worker stops between
   the two writes.
2. **Record the identity in the run and the workspace.** `CandidateArtifact`
   holds the digest, size, repository, producing workspace, base ref, base SHA,
   and candidate SHA. The implementation result and the workspace record keep it.
   The run journal is the trusted source: restore uses the run's record, never a
   file next to the bundle.
3. **Restore before the checks, or fail closed.** `resumeVerification` calls
   `restoreCandidate` on the workspace it claimed. A clone that is already at the
   candidate is used as is. Otherwise the manager checks, in this order, before
   it writes a file: the artifact belongs to this repository and workspace and
   has the workspace's base ref, the caller's fence is not stale, the base ref
   still resolves to the recorded base SHA, and the bytes match the digest. The
   adapter then requires a clean clone at the base, a bundle whose only head is
   the candidate on the workspace branch, a base that is an ancestor of the
   candidate, and a clean tree at the candidate afterwards. A missing or corrupt
   artifact, another workspace's artifact, or a moved or different base fails the
   run with the reason, without checks, push, or PR. A stale fence throws
   `FactoryWorkspaceFencedError`, as before, so the newer attempt keeps the run.
4. **Rerun the checks on the restored candidate.** Evidence from the lost worker
   is not reused. The checks run again on the restored tree and replace it, so
   the evidence always comes from the worker that pushes.
5. **Collect artifacts with their workspace.** GC removes a workspace's bundle
   when it cleans the workspace, after the same retention. A bundle that another
   workspace that is not cleaned still references stays, so GC never removes the
   candidate of an active lease. Deletion is idempotent: an interrupted clean
   runs again on the next GC. The cleaned record and the run keep the artifact
   identity, so a cancelled or failed run can still be explained.
6. **Configuration.** `scripts/run-factory.ts` saves bundles in
   `FACTORY_CANDIDATE_STORE`, by default `<FACTORY_WORKSPACE_ROOT>/.candidates`.

### Persistent and ephemeral workers

A persistent worker, such as the supervised VPS worker of
[ADR 0010](./0010-vps-pilot-and-provider-policy.md), keeps the workspace root,
the workspace records, and the candidate store on its disk. When a clone is lost
or a second worker process shares that disk, the next attempt restores the
candidate. Put `FACTORY_CANDIDATE_STORE` and `FACTORY_WORKSPACE_STORE` on the
same persistent mount: GC decides what to keep from the workspace records. The
workers can use different clone roots; a reused record takes the new clone path.
A moved base fails the run, so `runs retry` can start a new attempt.

An ephemeral worker, such as a GitHub Actions job, loses its temporary directory
with the runner, and no artifact transport between jobs is wired. A later job
finds no bundle and fails the run closed. Flowly makes no claim of Actions
recovery until such a transport is wired and tested.

## Consequences

### 📋 Positive

- A second worker with no original directory verifies and pushes the same
  candidate commit, or fails with the reason before it runs any check.
- Checks never run on a base tree in place of a lost candidate.
- The artifact carries no credentials or local Git state, so sharing the store
  does not share secrets beyond the candidate's own content.

### 📋 Negative

- Each candidate writes one bundle to disk until its workspace is collected.
- A moved base stops the recovery even when the candidate would still apply; the
  operator retries the run, which implements again on the new base.
- The candidate store must be on storage that every recovering worker can read,
  and that the workspace records describe.
- GC follows the workspace retention, not the run state. If a worker stops after
  it marks the workspace completed or failed but before the run leaves
  `verifying`, and the retention ends first, the next attempt finds no bundle
  and fails the run closed. The clone had the same window before this change.
