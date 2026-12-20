# Flow: from a Sentry error to a verified draft PR

[All flows](./README.md) · Status: **works with setup; you host the receiver and the check timer** ([ADR 0033](../adr/0033-sentry-issue-intake.md), [ADR 0035](../adr/0035-post-deploy-error-check.md))

The factory starts only from a labeled GitHub issue. A Sentry error reaches
Flowly after it becomes a GitHub issue. Flowly's Sentry intake can write that
issue for you (Path 0), or Sentry's own GitHub integration can (Path A). Then
Flowly runs the [GitHub issues flow](./github-issues.md).

```text
Sentry issue ──► GitHub issue, label `sentry` ──► human triage ──► label `factory` ──► issues flow ──► draft PR
                 (Flowly intake or Sentry's       │
                  integration)                    └── adds expected behavior and criteria
```

Nobody has run either path end to end with a live Sentry project. The Sentry
features below come from
[Sentry's webhook docs](https://docs.sentry.io/organization/integrations/integration-platform/webhooks/)
and [GitHub integration docs](https://docs.sentry.io/organization/integrations/source-code-mgmt/github/).

## Path 0 (recommended): Flowly's Sentry intake writes the issue

| #   | You do                                                                                                                                                                                                               | Flowly does                                                                                                                                                                                                         |
| --- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Choose where `POST /webhooks/sentry` runs. ADR 0033 lists the options; Flowly does not deploy it.                                                                                                                    | Nothing.                                                                                                                                                                                                            |
| 2   | Run the node server (`npm run build`, then `node dist/server.mjs`) behind HTTPS with `SENTRY_CLIENT_SECRET`, `GITHUB_TOKEN` (push access), and `GITHUB_REPOSITORY`. Expose only `/webhooks/sentry`. Run one process. | Answers 503 until all three are set.                                                                                                                                                                                |
| 3   | In Sentry, create an internal integration with that webhook URL. Subscribe to **issue** webhooks. Add an issue alert rule for new and regressed issues whose action sends to the integration.                        | Rejects a delivery with a missing or wrong signature (401).                                                                                                                                                         |
| 4   | Nothing.                                                                                                                                                                                                             | Creates or updates **one** GitHub issue per Sentry issue, labeled `sentry`: link, new or regressed, level, release, event count, seen times, exception, and the top five in-app frames. Reopens it on a regression. |
| 5   | Write expected behavior and criteria below Flowly's section. Check that the exception text has no personal data. Add the `factory` label.                                                                            | Runs the [issues flow](./github-issues.md). Later Sentry deliveries rewrite only Flowly's section, so your text stays.                                                                                              |
| 6   | Review and merge the draft PR, and deploy it your usual way.                                                                                                                                                         | Nothing. Flowly does not deploy.                                                                                                                                                                                    |
| 7   | Run `npm run check-error-recovery` by hand or on a timer (see [After the fix deploys](#after-the-fix-deploys)).                                                                                                      | After the window ends, posts one comment on the issue: **stopped**, **still occurring**, or **unknown**.                                                                                                            |

What the intake copies, and what it drops:

- It copies ids, the title, the level, the link, the exception type and
  message, in-app frame file, line, and function, the release, the event count,
  and seen times.
- It never copies the user, the request (URL, cookies, headers, body),
  contexts, tags, breadcrumbs, extra data, absolute paths, source lines, or
  frame variables.
- It replaces e-mail and IP addresses in the copied text with `[email]` and
  `[ip]`. Other personal data inside a message, such as a name, can still get
  through, so step 5 asks you to check.
- It adds the `sentry` label only, never `factory`, and it never starts a run.

## After the fix deploys

`npm run check-error-recovery [-- --issue <n>]` reads the linked Sentry issue
after a factory PR for a `sentry` issue merges, and posts the result on that
issue ([ADR 0035](../adr/0035-post-deploy-error-check.md)). It is read-only:
it never reopens, reverts, or deploys. Its only write is one comment per
merged PR, so a timer can run it often.

| Setting                                | Default             | Meaning                                                              |
| -------------------------------------- | ------------------- | -------------------------------------------------------------------- |
| `SENTRY_AUTH_TOKEN`                    | required            | Sentry token with `event:read`.                                      |
| `SENTRY_ORG`                           | required            | Sentry organization slug.                                            |
| `SENTRY_ENVIRONMENT`                   | all environments    | Count only events from this environment, such as `production`.       |
| `SENTRY_API_URL`                       | `https://sentry.io` | Sentry host, for a self-hosted or regional Sentry.                   |
| `FLOWLY_RECOVERY_DEPLOY_DELAY_MINUTES` | `30`                | Your usual time from merge to deploy. The window starts after it.    |
| `FLOWLY_RECOVERY_WINDOW_HOURS`         | `24`                | How long to watch for the error.                                     |
| `GITHUB_TOKEN`, `GITHUB_REPOSITORY`    | required            | The repository with the issues; the token must write issue comments. |

- **Stopped:** Sentry has no events for the issue in the window.
- **Still occurring:** Sentry has one or more events in the window.
- **Unknown:** the issue has no link from Flowly's intake (Path A issues),
  the token has no access, Sentry does not know the issue, the request
  failed, or the window is older than 30 days.

Flowly does not know when you deploy. Set the delay to cover your slowest
deploy, or events from the old code count as still occurring. Zero events can
also come from sampling or filters, and a rare error can look stopped in one
day. Run one check at a time: two runs that overlap can both post. Where the
timer runs is not decided; ADR 0035 lists the options.

## Path A: a person creates the issue with Sentry's integration

| #   | You do                                                                                      | Flowly does                                 |
| --- | ------------------------------------------------------------------------------------------- | ------------------------------------------- |
| 1   | Install Sentry's GitHub integration for the repository (Sentry Team plan or higher).        | Nothing.                                    |
| 2   | Open the Sentry issue. Under linked issues, create a GitHub issue.                          | Nothing.                                    |
| 3   | Edit the GitHub issue body (see below). Remove personal data and secrets.                   | Nothing.                                    |
| 4   | Add the `factory` label.                                                                    | Runs the [issues flow](./github-issues.md). |
| 5   | Review and merge the draft PR. The PR body says `Closes #<issue>`.                          | Nothing after the draft PR.                 |
| 6   | Optional: turn on Sentry issue sync, so closing the GitHub issue resolves the Sentry issue. | Nothing.                                    |

### What the issue body must contain

Flowly's classifier and planner read **only the issue title and body**. They
cannot open the Sentry link, and the implementer has no network. Put the
evidence in the body as text:

- the exception type and message;
- the top stack frames that point into your code (file and line);
- the release or commit where it started, if Sentry shows it;
- what the code should do instead;
- acceptance criteria, for example "a test reproduces the error and passes after the fix"; and
- a check command that runs offline.

Without expected behavior, the classifier will likely return "needs input". That
run is then final for the issue, so add the details **before** you add the label.

## Path B (possible, not recommended): Sentry labels the issue

A Sentry issue alert (Business plan or higher) can use the action "Create a new
GitHub issue" and set labels. If that label is `factory`, each matching alert
starts a factory run with no person in between. Issues that Sentry's GitHub App
creates start workflows, unlike issues that the Actions `GITHUB_TOKEN` creates.

Use a triage label such as `sentry` instead, and let a person add `factory`.
If you do auto-label, keep the autonomy policy at `plan-only` so these runs stop
after the plan. Reasons:

- **Error text is untrusted input.** Anyone who can make your app throw can
  choose the message text that goes into the model's prompt.
- **Personal data.** Error events can contain user data, which then goes to the
  model provider.
- **Volume and duplicates.** One noisy alert can open many issues and spend
  model budget on each.
- **Thin issues.** An auto-created body has no expected behavior or criteria,
  so many runs will end as "needs input", with no retry on that issue.

## What Flowly does not do for errors

- **No hosted receiver or timer.** Flowly ships the webhook route and the
  check command, not a deployment. You run them (Path 0).
- **No reproduction against production data.** Checks run offline in a clone.
- **No deploy signal and no action on the result.** The check after deploy
  starts its window a set delay after the merge, and only posts a comment. It
  does not reopen the issue, revert, or deploy.
- **No Sentry reference in the PR.** The PR body says `Closes #<issue>` only.
  The issue that Path 0 writes keeps the Sentry link. Add the Sentry short ID
  to the PR yourself if you use Sentry's "resolve via PR".

## Why a person still adds `factory`

[ADR 0018](../adr/0018-usage-flows-and-issue-intake.md) keeps the GitHub issue
as the only factory intake, and [ADR 0033](../adr/0033-sentry-issue-intake.md)
keeps the intake to a triage label. Run identity, duplicate handling, progress
comments, and `Closes #<issue>` then work with no factory change. Sentry's own
Seer Autofix is another option for teams that want Sentry to propose fixes.
