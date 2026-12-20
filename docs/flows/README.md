# Flowly usage flows: pick your starting point

[Main README](../../README.md) · [ADR 0018](../adr/0018-usage-flows-and-issue-intake.md)

Every Flowly flow ends at the same place: **a verified draft pull request that a
human reviews and merges**. The flows differ only in how work gets to a GitHub
issue with the `factory` label. Flowly starts factory runs from that label and
from nothing else.

Each flow below says what works today, what you must set up, and where the code
stops. A flow marked "gap" is a design, not a feature. Do not expect it to run.

```text
 New project ──────┐
 (onboard a repo)  │
                   │
 Open GitHub ──────┼──► GitHub issue ──► label `factory` ──► factory run ──► verified draft PR ──► human review + merge
 issues            │    (the one intake)                     (plan, implement,
                   │                                          check, review)
 Sentry error ─────┤
 (Sentry intake)   │
                   │
 Local checkout ───┘  (questions work; local runs stop before push)
```

## Choose a flow

| You start with                                 | Flow                                      | Status today                                                                                           |
| ---------------------------------------------- | ----------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| A repository that has never used Flowly        | [New project](./new-project.md)           | Works with setup. Greenfield (empty) repositories need a skeleton first.                               |
| Open GitHub issues                             | [GitHub issues](./github-issues.md)       | Works with setup. The checked-in workflow stops at a plan until you add an autonomy policy.            |
| Sentry error reports                           | [Sentry errors](./sentry-errors.md)       | Works with setup. You host the Sentry intake; it writes a `sentry` issue, and a person adds `factory`. |
| A checkout on your own machine                 | [Local checkout](./local-checkout.md)     | Questions work. Local factory runs stop before push, so they make no draft PR.                         |
| Other sources (PRs, CI failures, Linear, bulk) | [Other entry points](#other-entry-points) | PR review works. The others are gaps.                                                                  |

## What "verified draft PR" means

A factory draft PR has passed these gates, in this order:

1. **Classified.** A model read the issue title and body and found it actionable.
2. **Planned.** A read-only planner inspected the repository and recorded steps,
   acceptance criteria, relevant files, risks, and 1 to 20 check commands.
3. **Checked.** The implementer changed an isolated clone of the base branch. Flowly
   committed the change and ran the plan's check commands on that exact commit,
   with no network. Every command exited with 0.
4. **Reviewed.** An independent reviewer read the issue, the acceptance criteria,
   the real diff, and the check results. It did not see the implementer's notes.
5. **Published as a draft.** Flowly opened one draft PR on a `factory/*` branch.
   The body says `Closes #<issue>` and lists changed files, criteria, check
   results, and unresolved review findings.

"Verified" does **not** mean:

- **GitHub CI passed.** Flowly does not wait for CI. On GitHub.com, a PR that
  the Actions `GITHUB_TOKEN` opens gets `pull_request` runs that **wait for
  approval**: a person with write access selects **Approve workflows to run** in
  the merge box. This is GitHub's documented rule; no factory PR has tested it yet.
- **The reviewer approved.** If review finds problems and your autonomy policy
  still allows publication, the draft opens with "Ready for human review: no".
- **A human accepted it.** Flowly never approves, merges, marks ready, or deploys.

## Where every flow stops

These stops are the same for all flows. Read them before you choose one.

| Stop                         | What you see on the issue                                    | What to do                                                                                                                                                                                                      |
| ---------------------------- | ------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Issue is not actionable      | "Factory run needs input before planning:" and a list        | **Open a new issue.** The run for this issue is final; editing it and relabeling does not start a new run.                                                                                                      |
| Autonomy gate (the default)  | "Factory autonomy gate stopped before implementation: ..."   | Add an autonomy policy or a one-run confirmation, then remove and add the `factory` label again.                                                                                                                |
| A check command failed       | No new comment after the plan; the job log shows the failure | **Open a new issue.** A failed run is final for its issue. There is no reset command.                                                                                                                           |
| Publication gate             | "Factory autonomy gate stopped before publication: ..."      | Same as the implementation gate, with the `publication` boundary.                                                                                                                                               |
| Job timeout or a lost runner | The Actions job stops (limit: 30 minutes)                    | Relabel. A run that stopped before implementation continues. A new runner does not have the old clone, so an interrupted implementation may not recover ([#182](https://github.com/jellydn/flowly/issues/182)). |

To see a run's full record, use `npm run factory -- runs show <id>`, `timeline
<id>`, or `explain <id>` with `GITHUB_TOKEN` and `GITHUB_REPOSITORY` set.

## After the draft PR (every flow)

1. Read the draft PR body: criteria, checks, and unresolved findings.
2. Start CI: select **Approve workflows to run** in the merge box. Pushing a
   commit yourself also starts it.
3. Click **Ready for review**. The event router then runs the Flowly PR reviewer.
   It skips draft PRs, so it does not run before this step.
4. Fix problems yourself on the `factory/*` branch. **Flowly does not act on PR
   review comments or issue comments.** There is no "fix this finding" loop.
5. Merge. `Closes #<issue>` closes the source issue.

## Other entry points

| Starting point                | Status            | What exists                                                                                                                                                                                       |
| ----------------------------- | ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A PR that a person wrote      | Works             | The PR reviewer runs on non-draft PR open, reopen, sync, and ready-for-review events. It comments or requests changes. It does not write code.                                                    |
| A failed CI run on `main`     | Gap               | The event router parses `workflow_run` events, but no route sends them to an agent. Open an issue with the failure log, then use the issues flow.                                                 |
| A Linear or Jira ticket       | Gap               | No intake code. Copy the ticket to a GitHub issue, then use the issues flow.                                                                                                                      |
| A migration across many files | Gap               | Campaign code in `factory/campaign*.ts` plans and runs approved batches, but no command or workflow starts a campaign ([#231](https://github.com/jellydn/flowly/issues/231)). Only tests call it. |
| A backlog of many issues      | Works, one by one | Label each issue. Each issue gets its own run and concurrency group. There is no queue, priority order, or shared budget.                                                                         |

## Patterns we took from other factories

[awesome-software-factories](https://github.com/jellydn/awesome-software-factories)
lists the factories we compared. Three patterns shaped these flows:

- **One trigger, many sources.** ProPR and Tessl start from a labeled GitHub
  issue. Warp's Factory Blueprints keep triggers separate from stages. Flowly
  keeps one intake (the labeled issue) and adds sources in front of it.
- **Alerts become tasks before code changes.** OpenAI's Performance Factory goes
  from an alert to a diagnosis and a proposed fix, with human approval before
  deploy and a check that the problem stopped after deploy. The Sentry flow does
  both: after the fix merges, a read-only check posts whether the error stopped
  ([ADR 0035](../adr/0035-post-deploy-error-check.md)).
- **A human approves the plan before work.** Factory's Missions ask a human to
  approve the plan. Flowly's default plan-only gate does the same.
