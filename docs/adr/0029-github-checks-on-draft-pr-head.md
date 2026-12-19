# 29. GitHub checks on the exact draft PR head before human-ready

Date: 2026-12-19

## Status

Accepted

## Context

[ADR 0023](./0023-trusted-candidate-checks.md) makes the factory run the
owner's mandatory checks on the exact candidate before it pushes. It left one
part of #181 for later
([#241](https://github.com/jellydn/flowly/issues/241)): the repository's own
GitHub checks, such as a CI workflow, run only after the draft PR exists, and
the run completed as soon as the PR was published. A run could look finished
while CI on its head was still running or had failed, and a later push to the
PR branch had nothing to invalidate.

The milestone measure "time from issue to PR" counts until the draft PR is
ready for human review ([ADR 0014](./0014-flowly-builds-flowly-milestone.md)),
so "ready" needs a definition that includes those checks.

## Decision

1. **The owner names the GitHub checks.** `.flowly/checks.json` at the pinned
   base gets an optional `github` block:

   ```json
   {
     "version": 1,
     "mandatory": ["npm run check"],
     "github": { "checks": ["check"], "timeoutMinutes": 10 }
   }
   ```

   `checks` holds 1 to 20 check run names or commit status contexts.
   `timeoutMinutes` is 1 to 60 and defaults to 10. Flowly does not read branch
   protection: that needs admin access and can change without a commit. The
   block is copied into the run's `CheckEvidence`, so the policy digest covers
   it. Without the block, a run completes as before.

2. **A bounded, read-only wait after publication.** After the draft PR is
   recorded, `observeGitHubChecks` (`factory/github-checks.ts`) polls every 30
   seconds until each named check passed or one failed on the candidate
   commit, or until the timeout. It reads the check runs and commit statuses
   for the candidate SHA, then the PR head. These are its only GitHub calls.
   `success`, `neutral`, and `skipped` pass, as for a required check. A
   transient read error (rate limit, 5xx, network timeout) skips that poll;
   any other error, or a transient one after the timeout, stops the run.

3. **Five outcomes, recorded on the candidate.** The observation is stored as
   `implementation.githubChecks` with the PR number, the candidate SHA, each
   check's state, and the time:

   | Outcome   | Meaning                                         | Run                                       |
   | --------- | ----------------------------------------------- | ----------------------------------------- |
   | `pass`    | every named check passed on the candidate       | `completed` (human-ready)                 |
   | `fail`    | a named check failed (returns at once)          | `failed`; repair evidence; repair round   |
   | `missing` | a named check never reported before the timeout | `failed`; repair evidence; repair round   |
   | `timeout` | a named check was still pending at the timeout  | `failed`; repair evidence; repair round   |
   | `moved`   | the PR head is no longer the candidate          | `failed`; no repair, no autonomy demotion |

   A failed, missing, or timed-out check is a `verification-failure`: it sets
   `failedCheck` (`GitHub check: <name>` with each check's state), and with a
   `repair` policy the repair loop starts the next round
   ([ADR 0024](./0024-factory-repair-loop.md)). Without one, the run stops
   with the reason, and `runs retry` can start a new attempt.

4. **A moved head invalidates the observation.** Each poll reads the PR head
   after the checks, so a push that lands during the read ends the wait as
   `moved`. `FactoryOrchestrator.complete` refuses a run whose observation is
   missing, failed, or for another PR or commit, so no earlier pass carries
   over. A replayed delivery of a `pr-created` run observes the checks again.
   A push from someone else is not a factory failure, so it starts no repair
   and applies no autonomy event.

5. **Read-only toward GitHub.** The observer client has two read methods. It
   cannot merge, approve, or mark the PR ready for review.

## Consequences

### 📋 Positive

- "Human-ready" now means the draft PR exists and the owner's CI passed on
  the exact commit Flowly pushed, which is what a reviewer expects.
- A red CI run on the draft PR feeds the same repair loop as a failed local
  check, with no new loop.

### 📋 Negative

- GitHub does not start workflows for pull requests or pushes made with the
  Actions `GITHUB_TOKEN`. With the default token, a configured check never
  appears and the run ends as `missing`. Configure `github.checks` only when
  the `factory` job publishes with a GitHub App or personal access token.
- The wait runs inside the `factory` job, which has a 30-minute limit that
  also covers implementation and review. Keep `timeoutMinutes` small.
- The repair evidence names the check and its state, not its log. The
  implementer must find the cause from the check name.
- Each repair round opens its own draft PR; the draft PR of a failed round
  stays open until someone closes it.
- `npm run factory -- metrics` (ADR 0025) still ends "time from issue to PR"
  at the first published draft PR, not at `run.completed` after the checks
  pass. With GitHub checks configured, it reports a time that is too short.
- The observer reads at most 10 pages of 100 check runs and statuses per
  commit.
