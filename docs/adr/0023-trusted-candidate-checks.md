# 23. Trusted checks for the exact candidate

Date: 2026-12-19

## Status

Accepted

## Context

Security finding S5 and roadmap item R5
([#181](https://github.com/jellydn/flowly/issues/181)). The planner chooses the
verification commands, and the factory records only each command and its exit
code. Three gaps follow:

- A plan can leave out a check that the repository owner needs, or replace it
  with a weaker command such as `npm test || true`.
- A candidate can change what a check means, for example by changing the
  `test` script in `package.json`. The changed check then passes, and nothing
  tells the human reviewer.
- The recorded results name no candidate. A later commit, such as one from a
  repair loop, could be published with results from an earlier commit.

ADR 0015 isolates where checks run. This record decides which checks must run
and what evidence proves that they passed.

## Decision

1. **Owner policy at the pinned base.** The owner writes
   `.flowly/checks.json`:

   ```json
   { "version": 1, "mandatory": ["npm test"], "definitions": ["package.json"] }
   ```

   Trusted Git reads it from the base commit of the clone (`baseRef`, fixed
   when the clone is made), not from the candidate tree
   (`readPinnedCheckPolicy` in `factory/trusted-checks.ts`). The candidate
   cannot write the clone's refs, so a candidate change to the policy does
   not change the policy that judges it. Without the file, no check is
   mandatory. An invalid file fails the run.

2. **Plans keep every mandatory check.** A plan may add checks. It must list
   each mandatory command with the exact same text. Before any check runs,
   verification fails the run if a mandatory command is missing. Identity is
   the command text, so a weaker variant does not count. Repository memory
   still cannot add commands that the plan did not approve, and it cannot
   change the policy.
3. **Evidence for one candidate.** Each verification records one
   `CheckEvidence` with the implementation result:

   | Field                | Meaning                                                                   |
   | -------------------- | ------------------------------------------------------------------------- |
   | `policyDigest`       | sha256 of the policy file at the base, or `none`                          |
   | `imageDigest`        | sha256 of the verifier environment: backend, Node version, limits         |
   | `baseSha`            | the pinned base commit                                                    |
   | `candidateSha`       | the commit the checks ran on and that Flowly pushes                       |
   | `mandatory`          | the policy's mandatory commands                                           |
   | `changedDefinitions` | changed files that are policy `definitions` or the policy file            |
   | `checks[]`           | `command`, `exitCode`, `timedOut`, `durationMs` for each command that ran |

   Evidence is valid only for the identity that it records. A change to the
   policy, the verifier environment, the base, or the candidate needs new
   evidence. Code that reuses evidence later, such as recovery after worker
   loss (#182), must compare all four.

4. **Failed, missing, or stale checks block publication.** One function,
   `checkEvidenceBlocker`, decides for both the push and the draft PR. It
   blocks when evidence is missing, names another candidate, has a failed or
   timed-out check, or lacks a mandatory command. A timeout blocks even when
   a backend reports exit code 0.
5. **Changed check definitions need a human.** When `changedDefinitions` is
   not empty, the review verdict cannot be ready for human review, and its
   findings name the files. Passing checks alone cannot satisfy an acceptance
   criterion when the candidate changed those checks.

## Consequences

### 📋 Positive

- The owner, not the planner, decides the minimum checks, and the decision
  comes from a commit that the candidate cannot change.
- Downstream work has one small record to build on: per-criterion evidence
  in the PR body (#203), recovery after worker loss (#182), and the repair
  loop (#193).
- The model planner sees the policy file and is told to copy its mandatory
  commands, so normal plans pass the check.

### 📋 Negative

- A plan that drops a mandatory check is rejected at verification, after the
  implementer has run. The planner has no pinned base, so it cannot be
  checked earlier.
- Runs that reached review before this change have no evidence and cannot
  publish. Start a new run for them.
- `imageDigest` describes the verifier configuration that Flowly knows. It
  does not hash the bubblewrap or system binaries.
- Flowly does not yet read GitHub check results for the draft PR head before
  it reports a run as ready. That needs a wait after publication and is left
  for a later decision.
- A mandatory check that needs dependencies, such as `npm test`, passes only
  with `FLOWLY_VERIFIER=sandbox` and `FLOWLY_VERIFIER_PREPARE=npm-ci`
  (ADR 0015). The host verifier does not install dependencies.
