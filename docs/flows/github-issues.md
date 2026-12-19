# Flow: from an open GitHub issue to a verified draft PR

[All flows](./README.md) · Status: **works with setup**

This is Flowly's main flow. The other flows feed into it. You label an issue
`factory`; Flowly plans the change, implements it in an isolated clone, runs
checks, reviews the diff independently, and opens a draft PR.

**The checked-in workflow stops at a plan.** `.github/workflows/event-router.yml`
does not set an autonomy policy or a confirmation, so the default `plan-only`
level applies. You must add one of them to get a draft PR (step 2 below).

No issue in jellydn/flowly has run this flow end to end yet. The steps below
come from the source code and its tests.

## Before you start

- The repository runs Flowly's event router workflow. For jellydn/flowly it is
  checked in. For another repository, do the [new project flow](./new-project.md) first;
  it adds the caller of the reusable workflow ([ADR 0036](../adr/0036-reusable-factory-workflow.md)).
- Flowly clones, diffs, and opens PRs against the repository's default branch
  from the event. Set `FACTORY_BASE_BRANCH` to use another branch. The branch
  must exist as a local branch of the checkout ([ADR 0031](../adr/0031-configurable-factory-base-branch.md)).
- The plan's check commands can run **offline on a fresh copy of the code**. Flowly does
  not install dependencies, and checks have no network. A check such as
  `npm test` fails when it needs `npm ci` first. See
  [new project](./new-project.md#make-checks-run-offline).

## One-time configuration

| What                   | Where                                           | Value                                                                                       |
| ---------------------- | ----------------------------------------------- | ------------------------------------------------------------------------------------------- |
| Model key              | Repository secret `OPENROUTER_API_KEY`          | Your OpenRouter key, or configure another provider.                                         |
| Factory model          | Repository variable `FACTORY_MODEL`             | Default is a free OpenRouter endpoint that can log prompts. **Change it for private code.** |
| Trigger label          | Repository labels                               | Create a label named exactly `factory`.                                                     |
| Autonomy policy        | A JSON file + `FACTORY_AUTONOMY_POLICY`         | See step 2. Without it, every run stops after the plan.                                     |
| Optional: memory       | `FLOWLY_LEARNING_POLICY`, `FLOWLY_MEMORY_ISSUE` | Opt-in repository instincts from past runs. See `repository-learning.example.json`.         |
| Optional: capabilities | `FACTORY_CAPABILITY_POLICY`                     | A restrict-only overlay. It can remove tools or hosts; it cannot add them.                  |

## Steps

| #   | You do                                                                    | Flowly does                                                                                                                                                                | You see                                                                                     |
| --- | ------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| 1   | Write the issue (see [a good factory issue](#a-good-factory-issue))       | Nothing yet.                                                                                                                                                               |                                                                                             |
| 2   | Choose how far runs may go (see [autonomy](#autonomy-how-far-a-run-goes)) | Reads the policy when a run starts and records it on the run. A later policy change does not change that run.                                                              |                                                                                             |
| 3   | Add the `factory` label                                                   | The event router matches `issues.labeled.factory`. The `factory` job starts, one at a time per issue.                                                                      | Comment: "Factory run started: classifying the issue."                                      |
| 4   |                                                                           | **Classify.** A model reads only the title and body. If it is not actionable, the run ends.                                                                                | "Factory classification complete" or "Factory run needs input before planning:" with a list |
| 5   |                                                                           | **Plan.** A read-only planner inspects the repository with bounded tools. It records steps, acceptance criteria, files, risks, and check commands.                         | "Factory plan recorded: <summary>"                                                          |
| 6   | (If the gate stops) add a confirmation and relabel                        | **Implementation gate.** Continues only if the policy level is `implement-and-verify` or higher, or the run has a one-run confirmation.                                    | "Factory autonomy gate stopped before implementation: ..." when it stops                    |
| 7   |                                                                           | **Implement.** Clones the base branch to a workspace outside the checkout. The implementer edits files there, with no network and no shell outside the clone.              |                                                                                             |
| 8   |                                                                           | **Check.** Commits the change, then runs the plan's commands on a copy of that commit's files, with no Git metadata and no network (Linux only). Any failure ends the run. | The job fails with a non-zero exit when a check fails                                       |
| 9   |                                                                           | Pushes the `factory/<issue>-<title>` branch.                                                                                                                               | A new branch                                                                                |
| 10  | (If the gate stops) add a confirmation and relabel                        | **Publication gate.** Continues only at level `publish-draft-pr` or with a `publication` confirmation.                                                                     | "Factory autonomy gate stopped before publication: ..." when it stops                       |
| 11  |                                                                           | **Independent review.** A separate model call reads the issue, criteria, real diff, and check results.                                                                     | "Factory independent review recorded: <summary>"                                            |
| 12  |                                                                           | **Draft PR.** Creates or reuses one draft PR. It never approves or merges.                                                                                                 | "Factory draft PR #N created. Flowly will not merge or approve it."                         |
| 13  | Review, start CI, mark ready, merge                                       | The PR reviewer runs when you mark the PR ready.                                                                                                                           | See [after the draft PR](./README.md#after-the-draft-pr-every-flow)                         |

To relabel, remove the `factory` label and add it again. GitHub sends a
`labeled` event only when a label is added. The run continues from its saved
stage; it does not plan again.

## Autonomy: how far a run goes

A run checks two gates: before implementation and before publication. Each gate
opens when the policy level is high enough **or** the run has a one-run
confirmation for that gate.

| Level                  | Run stops after            |
| ---------------------- | -------------------------- |
| `plan-only` (default)  | The plan                   |
| `implement-and-verify` | Checks pass; branch pushed |
| `publish-draft-pr`     | The draft PR               |

**To get draft PRs for every labeled issue**, commit a static policy and point
the `factory` job at it. This policy has no promotion and no demotions:

```json
{
  "version": "drafts-v1",
  "promotionEnabled": false,
  "defaultLevel": "publish-draft-pr",
  "maximumLevel": "publish-draft-pr",
  "minimumSamples": { "implementAndVerify": 5, "publishDraftPr": 10 },
  "promotionThresholds": {
    "verificationSuccessRate": 0.95,
    "reviewReadyRate": 0.9,
    "publicationSuccessRate": 0.95
  }
}
```

Then add `FACTORY_AUTONOMY_POLICY: .flowly/autonomy-policy.json` (or your path)
to the `Run factory pipeline` step's `env`. The workflow reads the file from the
checkout of the default branch.

**To approve one issue at a time**, keep `plan-only` and give a confirmation.
`FACTORY_CONFIRM_BOUNDARY` accepts one value per delivery: `implementation` or
`publication`. So a plan-only run needs two relabels to reach a draft PR. The
workflow does not pass this variable today. If you wire it from a repository
variable, it applies to **every** delivery while it is set, so clear it after use.

Cautions:

- **Demotions last for the next 10 runs.** A `demotions` entry applies to later
  runs while the run that recorded the event is one of the 10 newest runs in the
  repository ([ADR 0019](../adr/0019-factory-demotion-window.md)). A
  `security-failure` does not expire: it demotes until you change the policy
  `version`, which resets every earlier `security-failure`.
- **Promotion counts all runs in the repository**, from the bot's hidden run
  comments. See `factory-autonomy.example.json`.

## A good factory issue

The classifier and planner see only the issue title and body. They do not read
comments, linked issues, images, or external links. Write the issue so that a
new teammate could finish it without asking:

- the behavior you want, and the behavior you see now;
- acceptance criteria as a list;
- the check command that proves it, if you know it (it must run offline);
- the files or modules, if you know them; and
- what is out of scope.

Keep it small: one change that fits in one PR and in the 30-minute job limit.

## Gaps in this flow

- **No retry on the same issue** after "needs input" ([#193](https://github.com/jellydn/flowly/issues/193)) or a failed
  check ([#229](https://github.com/jellydn/flowly/issues/229)). Open a new issue.
- **No reaction to comments.** Answering the classifier's questions in a comment does nothing.
- **Checks cannot install dependencies** ([#177](https://github.com/jellydn/flowly/issues/177)). See [new project](./new-project.md#make-checks-run-offline).
- **Check commands come from the model's plan**, not from a trusted
  repository list ([#181](https://github.com/jellydn/flowly/issues/181)).
- **No issue comment explains a failed check** ([#229](https://github.com/jellydn/flowly/issues/229)). Read the Actions log or `npm run factory -- runs explain <id>`.
