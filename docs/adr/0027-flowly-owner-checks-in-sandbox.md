# 27. Flowly's own owner checks run in the sandbox verifier

Date: 2026-12-19

## Status

Accepted

## Context

Issue [#245](https://github.com/jellydn/flowly/issues/245). ADR 0023 lets an
owner name mandatory checks in `.flowly/checks.json`, but Flowly itself had no
policy. The "Flowly builds Flowly" pilot (fact F16) needs a mandatory check
that covers typecheck and tests for Flowly's own factory runs.

The `factory` job in `.github/workflows/event-router.yml` used the default
host verifier. It runs checks offline in a fresh copy without `npm ci`, so a
dependency-based check such as `npm test` fails every run. ADR 0015 added the
sandbox verifier with a bounded `npm-ci` preparation step, but nothing on
Actions ran a real repository through it.

## Decision

1. **Policy.** `.flowly/checks.json` makes `npm run check` the one mandatory
   check. It is the command that CI runs and that `AGENTS.md` names as the
   gate: typecheck, tests, the deterministic eval gate, build, and the docs
   drift guard. A smaller set (`npm run typecheck` and `npm test`) would let
   a candidate pass that CI then fails. `definitions` lists the files that
   define those checks: `package.json`, `package-lock.json`, `tsconfig.json`,
   `vite.config.ts`, `scripts/check-doc-tree.ts`, `scripts/flowly-eval.ts`,
   `eval/suites/sample.json`, and `.github/workflows/`. Tests are not in the
   list, because new tests are normal factory output; the human reviewer
   reads them in the diff.
2. **Factory job.** The `factory` job installs bubblewrap and sets
   `FLOWLY_VERIFIER=sandbox` and `FLOWLY_VERIFIER_PREPARE=npm-ci`. Its
   permissions, concurrency group, timeout, and draft-only publication do
   not change.
3. **Proof without a provider.** A CI job, `owner-checks`, runs the sandbox
   verifier tests, then `scripts/verify-owner-checks.ts` on a disposable
   clone. The script reads the policy from the base commit (`HEAD^1` of
   the checked-out merge commit) with trusted Git, as a factory run does, so
   a pull request cannot weaken the policy that judges it. Only when the base
   has no policy, which is true only for the change that adds it, does it use
   the candidate's policy. It records the changed definitions, runs the mandatory commands through `createNativeFactoryVerifier`,
   which `scripts/run-factory.ts` also uses, and exits with
   `checkEvidenceBlocker`, the rule that gates the factory push and draft PR.
   The job has read-only contents, no secrets, and no model call. Only the
   preparation step has the network.
4. **Tests that need host isolation tools skip in the sandbox.** The sandbox
   blocks nested user namespaces and `sudo`, so the tests that start
   bubblewrap or `sudo unshare` probe that they can, and skip when they
   cannot. The `owner-checks` and `check` jobs still run them on the host.

## Consequences

### 📋 Positive

- Every Flowly factory run must pass the same gate as CI, on the exact
  candidate, offline after a locked install.
- Each pull request proves on Linux that Flowly's own policy passes in the
  sandbox, so a change that breaks the sandboxed path fails before a factory
  run finds it.

### 📋 Negative

- `npm run check` in the sandbox adds a few minutes to each factory run,
  inside the job's 30-minute limit.
- A candidate that changes CI workflows or check configuration always needs
  definition review, even for a small change.
- The `owner-checks` job installs dependencies twice: once on the host to run
  Flowly, and once in the sandbox for the candidate.
