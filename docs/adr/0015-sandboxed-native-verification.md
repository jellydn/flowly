# 15. Sandboxed native verification

Date: 2026-12-19

## Status

Accepted

## Context

Security finding S1 (`docs/research/software-factories/security.md`) and roadmap
item R1 ([#177](https://github.com/jellydn/flowly/issues/177)): the default
`FactoryVerificationRunner` runs plan checks with `/bin/sh -c` in the clone. With
a denied network it adds `unshare --net`, but the checks still see the host
filesystem, the host `HOME` and `TMPDIR`, and the host process tree. A generated
test or a dependency script can read or change same-user host files, such as
credentials or a sibling workspace, and a clean Git worktree check cannot detect
writes outside the clone.

The smolvm executor (`FLOWLY_EXECUTOR=smolvm`) already runs checks in an offline
VM. It needs a VM host and also moves the implementer. The pilot needs a native
option that isolates only verification, keeps network denial, and adds no cloud
vendor.

Checks that need dependencies, such as `npm test`, also fail in an offline clone
today, because nothing installs the lockfile.

## Decision

1. **Opt-in backend.** `FLOWLY_VERIFIER=sandbox` selects
   `SandboxFactoryVerifier` (`factory/sandbox-verifier.ts`) for the local
   executor. `host` stays the default, plan-only stays unchanged, and an
   unknown value fails at startup. With `FLOWLY_EXECUTOR=smolvm` the setting is
   refused, because the VM already isolates checks.
2. **bubblewrap per command.** Each check runs in a new `bwrap` sandbox with new
   user, PID, network, IPC and UTS namespaces, `--disable-userns`,
   `--die-with-parent` and `--new-session`. Only read-only system directories,
   a short list of `/etc` files, the Node install that runs Flowly, and the
   candidate tree at `/workspace` are mounted. The factory passes the
   metadata-free copy of the committed tree from ADR 0017; if a tree has a
   `.git`, it is mounted read-only, because trusted host Git reads it. `HOME` and `/tmp` are a new tmpfs.
   No host `HOME`, credential, Docker socket, or other socket is mounted, and
   the environment is an explicit list.
3. **Limits.** Wall-clock timeout and output bytes as in the host runner, plus
   `prlimit` values for processes, open files, file size, data memory, and no
   core dumps. A timeout kills the process group; the PID namespace then ends
   every child. If the orchestrator dies, `--die-with-parent` ends the sandbox.
4. **Fail closed.** Before any command, a probe starts an empty sandbox. If the
   host is not Linux, bubblewrap is missing, or user namespaces are disabled,
   the run fails with an error that names the fix. Flowly never falls back to
   host execution.
5. **Separate dependency preparation.** `FLOWLY_VERIFIER_PREPARE=npm-ci` adds one
   bounded step before the checks: `npm ci --ignore-scripts` against the public
   registry, in its own sandbox. Only this step shares the network and receives
   the orchestrator variables that `FLOWLY_VERIFIER_PREPARE_ENV` names. Lifecycle scripts are off, so no
   candidate code runs while the network and credentials are present. Because
   the candidate controls the tree, preparation refuses a tree without
   `package-lock.json`, a project `.npmrc`, and any lockfile entry that resolves
   outside the registry, except npm workspace links inside the tree. The checks
   then run offline with the base environment only.

## Consequences

### 📋 Positive

- Checks cannot read or write host or sibling files, see host credentials or
  sockets, or reach DNS, TCP, or local services. Tests prove this with
  disposable canaries, not only with the capability manifest.
- Dependency-based checks such as `npm test` can pass offline after preparation.
- No new runtime dependency in `package.json` and no cloud vendor.

### 📋 Negative

- Linux only, and it needs bubblewrap 0.8 or later, util-linux `prlimit`, and
  unprivileged user namespaces. Containers with a masked `/proc` (default Docker) cannot run it.
- The preparation step shares the host network namespace. Lockfile and
  `.npmrc` checks keep npm on the registry, but they are not a firewall: use a
  host egress policy to block cloud metadata on a VPS.
- `prlimit` process and data limits are coarse, not cgroups. CPU time is
  bounded only by the wall-clock timeout.
- Preparation supports only npm. Other package managers need a later decision.
