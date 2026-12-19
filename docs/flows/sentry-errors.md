# Flow: from a Sentry error to a verified draft PR

[All flows](./README.md) · Status: **gap in Flowly; a manual bridge through GitHub issues**

**Flowly has no Sentry code.** It does not receive Sentry webhooks, call the
Sentry API, or read stack traces from Sentry. The factory starts only from a
labeled GitHub issue. So a Sentry error reaches Flowly only after it becomes a
GitHub issue. Sentry can create that issue itself; Flowly then runs the
[GitHub issues flow](./github-issues.md).

```text
Sentry issue ──► GitHub issue (Sentry's integration) ──► human triage ──► label `factory` ──► issues flow ──► draft PR
                                                           │
                                                           └── adds expected behavior, criteria, removes personal data
```

Nobody has tested this bridge with Flowly. The Sentry features below come from
[Sentry's GitHub integration docs](https://docs.sentry.io/organization/integrations/source-code-mgmt/github/).

## Path A (recommended): a person creates and labels the issue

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

- **No direct Sentry intake** ([#230](https://github.com/jellydn/flowly/issues/230)). No webhook, API client, or event route.
- **No reproduction against production data.** Checks run offline in a clone.
- **No check after deploy** ([#232](https://github.com/jellydn/flowly/issues/232)). OpenAI's Performance Factory confirms that the
  problem stopped after a fix ships. Flowly ends at the draft PR and does not
  watch Sentry for the error to stop or come back.
- **No Sentry reference in the PR.** The PR body says `Closes #<issue>` only.
  Add the Sentry short ID yourself if you use Sentry's "resolve via PR".

## Proposed design if we build Sentry intake ([#230](https://github.com/jellydn/flowly/issues/230))

[ADR 0018](../adr/0018-usage-flows-and-issue-intake.md) (proposed) keeps the
GitHub issue as the only factory intake. A future Sentry adapter would:

1. receive a verified Sentry webhook for a new or regressed issue;
2. create or update **one** GitHub issue per Sentry issue, with a fixed template:
   exception, top in-app frames, release, event count, and a link;
3. strip known personal-data fields before the text leaves Sentry's data;
4. add a triage label, never `factory`; and
5. let a person add expected behavior and the `factory` label.

Run identity, duplicate handling, progress comments, and `Closes #<issue>` then
keep working with no factory change. Sentry's own Seer Autofix is another
option for teams that want Sentry to propose fixes.
