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
| 5   | Add a factory workflow to the repository                    | Routes `issues.labeled.factory` to a `factory` job.                            | **Gap for other repositories: no ready workflow** |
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

This is the biggest limit for real projects. Research proposes a separate,
restricted dependency step ([target and MVP](../research/software-factories/target-and-mvp.md));
it is not built. Also, an issue that adds a new dependency cannot pass checks.

### Step 5: add a factory workflow (gap for other repositories)

The checked-in [`event-router.yml`](../../.github/workflows/event-router.yml)
works only for jellydn/flowly, because it runs Flowly's npm scripts from the
checkout of the repository that received the event. There is no ready workflow
for another repository. You must write one that:

1. triggers on `issues: [labeled]` in the target repository;
2. checks out the target repository with full history (`fetch-depth: 0`) and
   keeps Git credentials so Flowly can push `factory/*` branches;
3. checks out Flowly into a separate directory and runs `npm ci` there;
4. runs `npm run run-factory` from the Flowly directory with
   `REPOSITORY_PATH` set to the target checkout and `GITHUB_REPOSITORY` set to the target;
5. grants `contents: write`, `pull-requests: write`, and `issues: write`;
6. uses one concurrency group per issue with `cancel-in-progress: false`
   (the GitHub run store needs one writer per issue, see [ADR 0013](../adr/0013-shared-state-store-concurrency.md)); and
7. installs the target's language tools on the runner so offline checks can run.

Nobody has tested such a workflow yet. Proposed [ADR 0011](../adr/0011-projects-and-runners.md)
and issue [#190](https://github.com/jellydn/flowly/issues/190) cover binding
a registered project identity to intake and publication.

### Step 6: configuration

Same as the [issues flow](./github-issues.md#one-time-configuration): the
`OPENROUTER_API_KEY` secret, the `FACTORY_MODEL` variable (change the free
default for private code), a label named `factory`, and an autonomy policy if
you want more than plans. Use `main` as the default branch.

## Greenfield: a repository with no code

The factory needs `origin/main` with at least one commit, and its plan needs at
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

- No ready workflow for repositories other than jellydn/flowly ([#227](https://github.com/jellydn/flowly/issues/227)).
- No dependency installation before checks ([#177](https://github.com/jellydn/flowly/issues/177)).
- No scaffolding from an empty repository.
- Default branch must be `main` ([#228](https://github.com/jellydn/flowly/issues/228)).
- No project registry: identity comes from `GITHUB_REPOSITORY` and the checkout
  ([ADR 0011](../adr/0011-projects-and-runners.md), proposed).
