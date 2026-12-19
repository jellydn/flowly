# Flow: work from a checkout on your own machine

[All flows](./README.md) · Status: **questions work; local factory runs make no draft PR**

Use this flow when you want Flowly on your laptop instead of in GitHub Actions.
Today a local run can answer questions and can implement and check a change.
**It cannot open a draft PR from a Mac.**

| Goal                                   | Command                                             | Result                                                          |
| -------------------------------------- | --------------------------------------------------- | --------------------------------------------------------------- |
| Ask about any local folder             | `npm start` with `REPOSITORY_PATH`                  | Works on any OS. Read-only answers with citations.              |
| Review a PR from your machine          | `npm run review-pr` with PR variables               | Works. Posts one review comment or request for changes.         |
| Implement and check an issue on a Mac  | `npm run run-factory` with `FLOWLY_EXECUTOR=smolvm` | Works (experimental). **Stops after checks, before push.**      |
| Implement, check, and publish on a Mac | `npm run run-factory` with the default executor     | **Fails closed.** Offline checks need Linux network namespaces. |
| Implement, check, and publish on Linux | `npm run run-factory` with the default executor     | Same as Actions. Needs `sudo` for `unshare` without a password. |
| Work on a local project with no GitHub | none                                                | **Gap.** The factory needs a GitHub issue and repository.       |

## Steps on a Mac (smolvm executor)

| #   | You do                                                           | Flowly does                                                                                        |
| --- | ---------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| 1   | Install smolvm 1.37+ and run `npm ci` in the Flowly checkout.    | Nothing.                                                                                           |
| 2   | Write an `issues.labeled` payload file for a real issue (below). | Nothing.                                                                                           |
| 3   | Write an autonomy policy that allows `implement-and-verify`.     | Nothing. Without it the run stops after the plan, before any VM starts.                            |
| 4   | Run `run-factory` with the variables below.                      | Classifies, plans, implements in an offline microVM, commits on the host, runs checks in a new VM. |
| 5   | Read the result with `npm run factory -- runs show <id>`.        | The run ends in `verifying` with the commit and check results in `FACTORY_RUN_STORE`.              |
| 6   | Push the branch and open a PR yourself, if you want one.         | Nothing. The smolvm path makes no GitHub writes.                                                   |

```json
{
  "action": "labeled",
  "label": { "name": "factory" },
  "repository": { "full_name": "owner/repo" },
  "issue": { "number": 42, "title": "Issue title", "body": "Issue body", "labels": [] }
}
```

```bash
FLOWLY_EXECUTOR=smolvm FLOWLY_VM_IMAGE=node:24-alpine \
FACTORY_RUN_STORE=$HOME/.flowly/runs \
FACTORY_AUTONOMY_POLICY=./autonomy-policy.json \
GITHUB_TOKEN=... GITHUB_REPOSITORY=owner/repo \
GITHUB_EVENT_NAME=issues GITHUB_EVENT_PATH=./event.json \
REPOSITORY_PATH=/path/to/target-checkout OPENROUTER_API_KEY=... \
npm run run-factory
```

The issue text comes from the payload file, not from GitHub, so copy the real
title and body into it. Keep the Mac awake during the run. The
[README smolvm section](../../README.md#run-the-factory-in-smolvm-vms-experimental)
has the full limits and security model.

## Gaps in this flow

- **No draft PR from a Mac.** The smolvm path stops before push by design until
  a later change is approved. The default executor refuses offline checks on macOS.
- **No local-only projects.** A folder with no GitHub repository can use the
  read-only assistant only. Proposed [ADR 0011](../adr/0011-projects-and-runners.md)
  and issue [#188](https://github.com/jellydn/flowly/issues/188) cover local
  project identity and owned worktrees.
- **Hand-written event payloads.** There is no `flowly run --issue 42` command.
