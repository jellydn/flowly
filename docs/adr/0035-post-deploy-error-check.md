# 35. A read-only check posts whether a fixed Sentry error stopped

Date: 2026-12-19

## Status

Proposed

## Context

The factory ends at a draft PR. Nothing checks whether the error that started
the work stops after the fix ships, or comes back. Issue
[#232](https://github.com/jellydn/flowly/issues/232) asks for that check:
after a factory PR from an error-sourced issue merges and deploys, read the
source signal for a set window and post stopped, still occurring, or unknown
on the source issue, with no reopen, revert, or deploy action.

[ADR 0033](./0033-sentry-issue-intake.md) gives the link. The intake writes a
hidden `flowly-sentry-issue:<id>` marker and the stored report, with the
Sentry issue id, short id, and link, into every issue it creates, and labels
it `sentry`. The factory names its branches `factory/<issue>-<slug>`
(`factory/types.ts`) and writes `Closes #<issue>` in the PR body.

Flowly does not deploy target projects and has no record of a deploy. Target
projects deploy in many ways, and many do not report deploys to GitHub.

## Decision

1. **`npm run check-error-recovery [-- --issue <n>]`** runs
   `checkErrorRecovery` (`sentry/recovery.ts`). It lists `sentry`-labeled
   issues, and for each one finds the newest merged PR whose head branch is
   `factory/<issue>-…`. An issue without one is skipped.
2. **"Merged and deployed" is the merge time plus a delay the owner sets.**
   `FLOWLY_RECOVERY_DEPLOY_DELAY_MINUTES` (default 30, 0 to 10,080) is the
   time the owner expects from merge to production. Flowly reads no deploy
   signal and starts no deploy. The result comment says the window starts at
   the delay, not at a confirmed deploy.
3. **The window is 24 hours by default.** `FLOWLY_RECOVERY_WINDOW_HOURS` (1 to 168) changes it. One day covers daily traffic cycles and scheduled jobs.
   The check runs only after the window ends, so a run before then is a skip
   that writes nothing.
4. **Read Sentry's issue events for the window.** The trusted client calls
   `GET /api/0/organizations/{SENTRY_ORG}/issues/{id}/events/` with `start`,
   `end`, and `per_page=100`, and with `environment` when
   `SENTRY_ENVIRONMENT` is set. `SENTRY_AUTH_TOKEN` needs the `event:read`
   scope. `SENTRY_API_URL` sets the host (default `https://sentry.io`). It
   counts the events on the first page and keeps nothing else, because event
   bodies hold personal data.
5. **Three results.**
   - `stopped`: Sentry returned no events in the window.
   - `still occurring`: one or more events (the comment says "100 or more"
     at the page size).
   - `unknown`: Flowly cannot tell. That covers a missing link (the issue has
     no intake report, for example an issue that Sentry's own integration
     wrote), missing access (401 or 403), an issue Sentry does not know (404,
     for example after a merge in Sentry), any other failed request or
     response that is not an event list, and a window that started more
     than 30 days ago, Sentry's shortest event retention, where part of the
     window may be gone. A stored id that is not a number counts as a
     missing link, because it goes into the request path.
6. **One comment per merged PR, and no other write.** The comment starts with
   the hidden marker `<!-- flowly-error-recovery:pr-<n> -->`. A later run
   that finds the marker skips the issue, so a timer can run the command
   often. A new merged factory PR for the same issue gets its own result. The
   check never reopens, closes, relabels, or edits an issue, and never
   reverts, retries, or deploys. It reads up to 2,000 comments; on an issue
   with more, it cannot prove there is no result yet, so it skips the issue.
   A GitHub failure on one issue is reported for that issue, and the run
   goes on with the others and exits non-zero.
7. **One run at a time.** The marker check and the comment are two GitHub
   calls, so two runs that overlap can both post. Whatever runs the timer
   must not start a run while another one runs, for example with an Actions
   `concurrency` group that the manual trigger shares. Like the intake's
   one-writer rule ([ADR 0013](./0013-shared-state-store-concurrency.md)), the
   command adds no lock of its own.
8. **The command needs a person or a timer to run it.** It refuses to start
   without `SENTRY_AUTH_TOKEN` and `SENTRY_ORG`, and needs `GITHUB_TOKEN` with
   issue write access and `GITHUB_REPOSITORY`. `SENTRY_API_URL` must use
   HTTPS, because the request carries the token. Unknown flags stop it, so
   a mistyped `--issue` cannot widen the run to every issue.

### Running it on a timer is not decided

This ADR does not choose where the timer runs. The options:

| Option                                                                                                        | For                                                                        | Against                                                                                                                  |
| ------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| A. A scheduled GitHub Actions workflow (for example hourly) with a `SENTRY_AUTH_TOKEN` secret                 | No server. Actions gives the token and a concurrency group for one writer. | Adds a Sentry secret to the repository. Scheduled workflows pause after 60 days without activity on public repositories. |
| B. Cron on the owner's VPS ([ADR 0010](./0010-vps-pilot-and-provider-policy.md)), next to the Sentry receiver | Same host and secrets as the intake (ADR 0033, option A).                  | Needs a GitHub token on the host and a supervised cron.                                                                  |
| C. A person runs it by hand                                                                                   | No setup.                                                                  | Results come late or not at all.                                                                                         |

## Alternatives

- **Start the window at a GitHub deployment.** Rejected for now. It is the
  better signal when a project reports deployments with `deployment_status`,
  but many projects do not, and it adds two API reads and a configured
  environment name. It can replace item 2 later without a change to the
  result contract.
- **Start the window at the first event of a new Sentry release.** Rejected.
  It needs the release that holds the merge commit, which only some projects
  configure, and an error that stopped has no event to point at it.
- **Read Sentry's issue stats or `lastSeen`.** Rejected. Stats come in fixed
  buckets that do not line up with the window, and `lastSeen` ignores the
  environment filter.
- **Post `unknown` before the window ends.** Rejected. The marker would then
  block the real result.
- **Reopen the issue when the error still occurs.** Rejected by the issue's
  read-only rule. Sentry's intake already reopens the GitHub issue on a
  Sentry regression (ADR 0033).

## Consequences

### 📋 Positive

- The person who merged the fix learns, on the issue they already watch,
  whether the error stopped.
- The check reuses the intake's link and the factory's branch name; the
  factory and the intake do not change.
- Tests replay recorded Sentry responses with a fake GitHub client.

### 📋 Negative

- The delay is a guess. A deploy later than the delay counts events from the
  old code as still occurring; a project that deploys rarely needs a long
  delay.
- `stopped` means no events in the environment and window that Sentry kept.
  Sampling, rate limits, inbound filters, or a broken SDK in the new release
  can also give zero events.
- An error that occurs only weekly or under rare input can look stopped in a
  24-hour window.
- The issue body chooses which Sentry issue the token reads. A person who
  can edit a Flowly-written issue (triage access or more, because the bot
  authors it) can point the stored id at another Sentry issue that the token
  can read, and the result then describes that issue. Flowly cannot check the
  binding without a signature on the stored block.
- The fix is found by its `factory/<issue>-` branch name, not by the run
  record. A maintainer who merges another PR from such a branch, for example
  from a fork, makes that PR the fix the check measures.
- Anyone who can comment on the issue can post the marker and suppress the
  result. That hides only a read-only comment. To check again, delete the
  result comment.
- A merged PR that fixes the error but is not on a `factory/<issue>-` branch
  is not found.
- The scan reads up to 100 pages of `sentry` issues and 30 pages of pull
  requests per run.
