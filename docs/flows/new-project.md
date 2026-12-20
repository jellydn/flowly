# Flow: start a new project with Flowly

[All flows](./README.md) · Status: **works with setup; greenfield needs a skeleton first**

"New project" means one of two cases:

- **An existing repository that has never used Flowly.** You onboard it, then
  use the [GitHub issues flow](./github-issues.md).
- **A greenfield repository with no code yet.** Flowly cannot start from nothing.
  A person makes a small skeleton first.

Flowly is not a GitHub App and does not install itself. You run it from your
own workflow or machine.

## Steps

| #   | You do                                                      | Flowly does                                                                    | Works today?                                      |
| --- | ----------------------------------------------------------- | ------------------------------------------------------------------------------ | ------------------------------------------------- |
| 1   | Run the key-free demos (optional)                           | Shows planning, controls, and retrieval on a fixture. No GitHub, no model key. | Yes: `npm run demo:factory`                       |
| 2   | Ask Flowly about the repository                             | The read-only assistant reads the checkout and answers with file citations.    | Yes, locally (see below)                          |
| 3   | Add guidance files                                          | The planner can read them with its tools; the PR reviewer always reads them.   | Yes                                               |
| 4   | Make checks run offline on a fresh copy                     | Runs the plan's check commands with no network and no installed dependencies.  | **Only for checks that need no install step**     |
| 5   | Add the factory caller workflow to the repository           | Runs Flowly's reusable workflow on each `factory` label.                       | Yes; no live end-to-end run yet                   |
| 6   | Add the secret, model variable, `factory` label, and policy | Uses them on each run.                                                         | Yes                                               |
| 7   | Write a first small issue and label it                      | Runs the [GitHub issues flow](./github-issues.md).                             | Yes, after steps 4 to 6                           |

### Step 2: ask questions first

This is the safest first contact. Flowly only reads files; it has no shell,
write access, Git, or network. It still sends file content to your model
provider.

```bash
git clone https://github.com/jellydn/flowly.git && cd flowly
npm install && cp .env.example .env   # set OPENROUTER_API_KEY
REPOSITORY_PATH=/absolute/path/to/your-repo \
  npm start -- --input '{"message":"How do I run the tests? Cite the files."}'
```

If the answer is wrong or vague, the planner will struggle too. Fix that with
guidance files before you label issues.

### Step 3: add guidance files

| File                              | Who reads it                                         |
| --------------------------------- | ---------------------------------------------------- |
| `AGENTS.md`                       | PR reviewer always; planner when its search finds it |
| `CONTRIBUTING.md`                 | PR reviewer always; planner when its search finds it |
| `.flowly/review-instructions.md`  | PR reviewer                                          |
| `.flowly/repository-learnings.md` | PR reviewer                                          |

Put the exact check commands in `AGENTS.md`. The planner chooses check commands
from what it finds in the repository.

### Make checks run offline

The factory clones the repository, then runs checks on a copy of the committed
files only. Untracked files such as `node_modules` and other installed
dependencies are absent. Checks run in a Linux network
namespace with no network. Commands that download anything fail.

Checks that work: a test runner built into the language (`node --test` with no
dependencies, `go test` with vendored modules, `python -m unittest` with only the
standard library), or tools that the runner image already has on `PATH`.

Checks that fail: `npm test` that needs `npm ci`, `pip install -r ...`, `cargo
test` that fetches crates, Docker pulls.

This is the biggest limit for real projects. For npm projects, the reusable
workflow's `verifier-prepare: npm-ci` runs `npm ci` from the lockfile first;
only that step has the network ([ADR 0027](../adr/0027-flowly-owner-checks-in-sandbox.md)).
Other package managers have no preparation step. Also, an issue that adds a new
dependency cannot pass checks.

### Step 5: add the factory caller workflow

Copy [`factory-caller.example`](../../.github/workflows/factory-caller.example)
into the target repository as `.github/workflows/flowly-factory.yml`. It calls
Flowly's reusable workflow [`factory.yml`](../../.github/workflows/factory.yml)
([ADR 0036](../adr/0036-reusable-factory-workflow.md)), which:

1. runs on `issues: [labeled]` in the target, only for the `factory` label;
2. checks out the target into `target/` with full history, and Flowly into
   `flowly/` at `flowly-ref`;
3. runs `npm ci` and `npm run run-factory` in `flowly/` with `REPOSITORY_PATH`
   set to `target/` and `GITHUB_REPOSITORY` set to the target;
4. passes the autonomy policy file that `autonomy-policy` names in the target
   (default `.flowly/factory-autonomy.json`) as `FACTORY_AUTONOMY_POLICY`; and
5. uses one concurrency group per issue with `cancel-in-progress: false`
   ([ADR 0013](../adr/0013-shared-state-store-concurrency.md)). Do not add a
   group to the caller job.

Replace `main` in `uses:` and in `flowly-ref` with one Flowly commit SHA. The
caller job must grant `contents: write`, `pull-requests: write`,
`issues: write`, `checks: read`, and `statuses: read`; the example does.

| Input              | Default                         | Use                                                                         |
| ------------------ | ------------------------------- | --------------------------------------------------------------------------- |
| `flowly-ref`       | (required)                      | Flowly commit to run; the same SHA as the `uses:` line                      |
| `autonomy-policy`  | `.flowly/factory-autonomy.json` | Policy file in the target; `''` means `plan-only`; a missing file fails     |
| `base-branch`      | default branch                  | Branch to check out and target (`FACTORY_BASE_BRANCH`)                      |
| `model`            | free OpenRouter model           | `FACTORY_MODEL`; change it for private code                                 |
| `verifier-prepare` | `''`                            | `npm-ci` installs the target's lockfile before its checks                   |
| `app-client-id`    | `''`                            | GitHub App client ID; with the `FLOWLY_APP_PRIVATE_KEY` secret, see below   |

**Token.** By default the job uses the target's `GITHUB_TOKEN`. It can open the
draft PR only when the target allows it: Settings > Actions > General > "Allow
GitHub Actions to create and approve pull requests". GitHub starts no
workflow for a draft PR that this token opens, so a `github.checks` block in
`.flowly/checks.json` always ends as `missing` ([ADR 0029](../adr/0029-github-checks-on-draft-pr-head.md)).
To run CI on the draft PR, install a GitHub App on the target with the same five
permissions, set `app-client-id`, and pass its private key as the
`FLOWLY_APP_PRIVATE_KEY` secret. Do not use a personal access token.

**Tools.** Checks run on `ubuntu-latest` with what it has installed. A target
that needs other tools must copy the job and add a setup step.

No end-to-end run on a disposable repository has reached a draft PR yet
([#227](https://github.com/jellydn/flowly/issues/227)).

### Step 6: configuration

Same as the [issues flow](./github-issues.md#one-time-configuration): the
`OPENROUTER_API_KEY` secret, the `FACTORY_MODEL` variable (change the free
default for private code), a label named `factory`, and an autonomy policy if
you want more than plans. Flowly uses the repository's default branch as the
base; set `FACTORY_BASE_BRANCH` to use another one.

## Greenfield: a repository with no code

The factory needs a base branch with at least one commit, and its plan needs at
least one check command. The planner grounds its plan in existing files, so an
empty repository gives it nothing to work with. Flowly cannot create a
repository or scaffold a project.

Make this skeleton by hand, then use the issues flow for each next step:

- `README.md` with one paragraph about the product;
- `AGENTS.md` with the language, layout, and the exact check command;
- one source file and one passing test that run offline (step 4); and
- the factory workflow and configuration (steps 5 and 6).

Then write small issues, one feature each. Avoid issues that need a new
dependency until dependency preparation exists ([#177](https://github.com/jellydn/flowly/issues/177)).

## Gaps in this flow

- The reusable workflow has not reached a draft PR in a live run yet ([#227](https://github.com/jellydn/flowly/issues/227)).
- No dependency installation before checks ([#177](https://github.com/jellydn/flowly/issues/177)).
- No scaffolding from an empty repository.
- No project registry: identity comes from `GITHUB_REPOSITORY` and the checkout
  ([ADR 0011](../adr/0011-projects-and-runners.md), proposed).
