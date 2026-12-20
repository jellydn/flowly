import { execFile } from 'node:child_process';
import { access, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const FACTORY_BRANCH = /^factory\/[a-z0-9][a-z0-9._/-]*$/;

/**
 * Command-line config wins over every config file, so these turn off the Git
 * features that run a program named by config: hooks, fsmonitor, credential
 * helpers, and the `ext::` transport. System and global config are not read.
 */
const TRUSTED_GIT_CONFIG = [
  '-c',
  'core.hooksPath=/dev/null',
  '-c',
  'core.fsmonitor=false',
  '-c',
  'core.attributesFile=/dev/null',
  '-c',
  'credential.helper=',
  '-c',
  'protocol.ext.allow=never',
];

/** Only these variables of the host environment reach a trusted Git process. */
const TRUSTED_GIT_ENV = ['PATH', 'HOME', 'LANG', 'LC_ALL', 'TMPDIR'] as const;

export type GitEnvironment = Record<string, string>;

/**
 * Environment for a trusted Git process. `credentials` adds what only a push
 * needs: the operator's SSH agent and, for an HTTPS remote, a token header that
 * Git reads from the environment, so the token is not in the process arguments.
 */
export function trustedGitEnvironment(
  credentials?: { remoteUrl: string; token?: string },
  hostEnv: NodeJS.ProcessEnv = process.env,
): GitEnvironment {
  const env: GitEnvironment = {
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_TERMINAL_PROMPT: '0',
  };
  for (const name of TRUSTED_GIT_ENV) {
    const value = hostEnv[name];
    if (value !== undefined) env[name] = value;
  }
  if (!credentials) return env;
  if (hostEnv.SSH_AUTH_SOCK) env.SSH_AUTH_SOCK = hostEnv.SSH_AUTH_SOCK;
  const remote = URL.canParse(credentials.remoteUrl) ? new URL(credentials.remoteUrl) : undefined;
  if (credentials.token && remote?.protocol === 'https:') {
    const basic = Buffer.from(`x-access-token:${credentials.token}`).toString('base64');
    // Git applies `http.<url>.*` to every remote URL under that prefix, so the
    // origin (`https://github.com`) covers the repository URL.
    env.GIT_CONFIG_COUNT = '1';
    env.GIT_CONFIG_KEY_0 = `http.${remote.origin}/.extraheader`;
    env.GIT_CONFIG_VALUE_0 = `AUTHORIZATION: basic ${basic}`;
  }
  return env;
}

/** Run Git with the trusted config and environment, without credentials. */
export function runTrustedGit(
  args: string[],
  cwd: string,
  extraEnv: GitEnvironment = {},
): Promise<GitResult> {
  return execGitProcess('git', [...TRUSTED_GIT_CONFIG, ...args], cwd, {
    ...trustedGitEnvironment(),
    ...extraEnv,
  });
}

/**
 * The host and `owner/repo` of a GitHub remote URL in HTTPS, SSH, scp-like
 * (`git@host:owner/repo`), or `git://` form, with or without `.git`.
 * Undefined for any other URL, such as a local path.
 */
export function parseGitHubRemote(
  remoteUrl: string,
): { host: string; repository: string } | undefined {
  const scpLike = /^(?:[^@/:]+@)?([^/:]+):(?!\/\/)(.+)$/.exec(remoteUrl);
  let host: string;
  let repositoryPath: string;
  if (scpLike) {
    host = scpLike[1]!;
    repositoryPath = scpLike[2]!;
  } else if (URL.canParse(remoteUrl)) {
    const url = new URL(remoteUrl);
    if (!['https:', 'http:', 'ssh:', 'git:'].includes(url.protocol)) return undefined;
    host = url.hostname;
    repositoryPath = url.pathname;
  } else {
    return undefined;
  }
  const repository = /^\/?([A-Za-z0-9-]+\/[A-Za-z0-9._-]+?)(?:\.git)?\/?$/.exec(
    repositoryPath,
  )?.[1];
  return repository ? { host: host.toLowerCase(), repository } : undefined;
}

/**
 * Fails closed unless every fetch and push URL of the `origin` remote of
 * `repositoryPath` names `repository` on the GitHub host (`GITHUB_SERVER_URL`,
 * default github.com). Entrypoints call it before any other effect, because
 * the factory reads files from this checkout, clones it, and pushes to its
 * origin with the target's token. It reads only local Git config.
 */
export async function assertCheckoutOfRepository(
  repositoryPath: string,
  repository: string,
  hostEnv: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  const host = new URL(hostEnv.GITHUB_SERVER_URL || 'https://github.com').hostname;
  const expected = `${host}/${repository}`.toLowerCase();
  const problem = (detail: string) =>
    new Error(`REPOSITORY_PATH ${repositoryPath} is not a checkout of ${repository}: ${detail}`);
  const root = await realpath(repositoryPath);
  for (const kind of ['fetch', 'push'] as const) {
    let urls: string[];
    try {
      const { stdout } = await runTrustedGit(
        ['remote', 'get-url', ...(kind === 'push' ? ['--push'] : []), '--all', 'origin'],
        root,
        // Read only this directory's repository, never one in a parent folder.
        { GIT_CEILING_DIRECTORIES: path.dirname(root) },
      );
      urls = stdout.split('\n').filter((url) => url.trim() !== '');
    } catch (error) {
      const stderr = (error as { stderr?: string }).stderr?.trim();
      throw problem(`it has no readable origin remote (${stderr || String(error)}).`);
    }
    if (urls.length === 0) throw problem(`its origin remote has no ${kind} URL.`);
    for (const url of urls) {
      const remote = parseGitHubRemote(url);
      if (!remote || `${remote.host}/${remote.repository}`.toLowerCase() !== expected) {
        throw problem(
          `its origin ${kind} URL ${withoutCredentials(url)} points to ${remote ? `${remote.host}/${remote.repository}` : 'no GitHub repository'}, not ${expected}.`,
        );
      }
    }
  }
}

function withoutCredentials(remoteUrl: string): string {
  if (!URL.canParse(remoteUrl)) return remoteUrl;
  const url = new URL(remoteUrl);
  url.username = '';
  url.password = '';
  return url.toString();
}

function execGitProcess(
  gitBin: string,
  args: string[],
  cwd: string,
  env: GitEnvironment,
): Promise<GitResult> {
  return execFileAsync(gitBin, args, {
    cwd,
    env,
    encoding: 'utf8',
    maxBuffer: 10 * 1024 * 1024,
    timeout: 120_000,
  });
}

export type FactoryGitWorkspace = {
  id: string;
  path: string;
  branch: string;
  baseRef: string;
  /** The commit `baseRef` resolved to when the workspace was hydrated, when known. */
  baseSha?: string;
};

export type FactoryCommit = {
  commitSha: string;
  changedFiles: string[];
};

type GitResult = { stdout: string; stderr: string };

export type FactoryGitAdapterOptions = {
  sourceRepository: string;
  workspaceRoot: string;
  remote?: string;
  gitBin?: string;
  /** Token for an HTTPS push; no other Git operation receives it. */
  pushToken?: string;
  /** Receives the trusted config arguments and the explicit environment. */
  execGit?: (args: string[], cwd: string, env: GitEnvironment) => Promise<GitResult>;
};

/**
 * Trusted mutation boundary for factory implementations. Work happens in an
 * independent clone, and every branch-changing operation rechecks ownership.
 * Candidate code never runs in the clone, and every Git call uses the trusted
 * config and environment, so hooks, filters, and helpers do not run.
 */
export class FactoryGitAdapter {
  private readonly remote: string;
  private readonly runGit: (args: string[], cwd: string, env: GitEnvironment) => Promise<GitResult>;

  constructor(private readonly options: FactoryGitAdapterOptions) {
    this.remote = options.remote ?? 'origin';
    const gitBin = options.gitBin ?? 'git';
    this.runGit = options.execGit ?? ((args, cwd, env) => execGitProcess(gitBin, args, cwd, env));
  }

  private execGit(args: string[], cwd: string, env = trustedGitEnvironment()): Promise<GitResult> {
    return this.runGit([...TRUSTED_GIT_CONFIG, ...args], cwd, env);
  }

  async createWorkspace(
    id: string,
    branch: string,
    baseRef = `${this.remote}/main`,
  ): Promise<FactoryGitWorkspace> {
    assertWorkspaceId(id);
    assertFactoryBranch(branch);
    const sourceRepository = await realpath(this.options.sourceRepository);
    const intendedWorkspaceRoot = await resolveProspectivePath(this.options.workspaceRoot);
    assertSeparatePaths(sourceRepository, intendedWorkspaceRoot);

    await mkdir(intendedWorkspaceRoot, { recursive: true });
    const workspaceRoot = await realpath(intendedWorkspaceRoot);
    assertSeparatePaths(sourceRepository, workspaceRoot);

    const workspace: FactoryGitWorkspace = {
      id,
      path: path.join(workspaceRoot, id),
      branch,
      baseRef,
    };
    const sourceRemoteUrl = (
      await this.execGit(['remote', 'get-url', this.remote], sourceRepository)
    ).stdout.trim();

    if (await exists(workspace.path)) {
      await this.assertWorkspace(workspace, sourceRemoteUrl);
      return workspace;
    }

    await this.execGit(
      ['clone', '--no-hardlinks', '--origin', this.remote, sourceRepository, workspace.path],
      workspaceRoot,
    );
    await this.execGit(['remote', 'set-url', this.remote, sourceRemoteUrl], workspace.path);
    await this.execGit(['checkout', '--no-track', '-b', branch, baseRef], workspace.path);
    await this.assertWorkspace(workspace, sourceRemoteUrl);
    return workspace;
  }

  async commit(workspace: FactoryGitWorkspace, message: string): Promise<FactoryCommit> {
    if (!message.trim()) throw new Error('Factory commit message must not be empty.');
    const sourceRepository = await realpath(this.options.sourceRepository);
    const sourceRemoteUrl = (
      await this.execGit(['remote', 'get-url', this.remote], sourceRepository)
    ).stdout.trim();
    await this.assertWorkspace(workspace, sourceRemoteUrl);

    const status = await this.execGit(['status', '--porcelain=v1', '-z'], workspace.path);
    if (status.stdout) {
      await this.execGit(['add', '--all'], workspace.path);
      await this.execGit(
        [
          '-c',
          'user.name=Flowly Factory',
          '-c',
          'user.email=flowly-factory@users.noreply.github.com',
          'commit',
          '-m',
          message,
        ],
        workspace.path,
      );
    }

    const ahead = Number(
      (await this.execGit(['rev-list', '--count', `${workspace.baseRef}..HEAD`], workspace.path))
        .stdout,
    );
    if (!Number.isInteger(ahead) || ahead < 1) {
      throw new Error('Factory implementation has no commits to push.');
    }

    const commitSha = (await this.execGit(['rev-parse', 'HEAD'], workspace.path)).stdout.trim();
    const changedFiles = (
      await this.execGit(
        ['diff', '--name-only', '-z', `${workspace.baseRef}...HEAD`],
        workspace.path,
      )
    ).stdout
      .split('\0')
      .filter(Boolean)
      .sort();
    return { commitSha, changedFiles };
  }

  async push(workspace: FactoryGitWorkspace, commitSha: string): Promise<void> {
    assertCommitSha(commitSha);
    const sourceRepository = await realpath(this.options.sourceRepository);
    const sourceRemoteUrl = (
      await this.execGit(['remote', 'get-url', this.remote], sourceRepository)
    ).stdout.trim();
    await this.assertWorkspace(workspace, sourceRemoteUrl);
    await this.execGit(
      ['push', '--set-upstream', this.remote, `${commitSha}:refs/heads/${workspace.branch}`],
      workspace.path,
      trustedGitEnvironment({ remoteUrl: sourceRemoteUrl, token: this.options.pushToken }),
    );
  }

  async remoteBranchSha(workspace: FactoryGitWorkspace): Promise<string | null> {
    const sourceRepository = await realpath(this.options.sourceRepository);
    const sourceRemoteUrl = (
      await this.execGit(['remote', 'get-url', this.remote], sourceRepository)
    ).stdout.trim();
    await this.assertWorkspace(workspace, sourceRemoteUrl);
    return this.remoteHead(
      this.remote,
      workspace.branch,
      workspace.path,
      // Reconciling a push reads the remote, so it gets the push credentials.
      trustedGitEnvironment({ remoteUrl: sourceRemoteUrl, token: this.options.pushToken }),
    );
  }

  /** The commit at the head of a remote `factory/*` branch, or null when it does not exist. */
  async branchHead(branch: string): Promise<string | null> {
    assertFactoryBranch(branch);
    const { sourceRepository, remoteUrl, env } = await this.sourceRemote();
    return this.remoteHead(remoteUrl, branch, sourceRepository, env);
  }

  /**
   * `ls-remote` matches a pattern against the end of each ref name, so
   * `refs/heads/x/refs/heads/<branch>` would match too. Only the exact ref counts.
   */
  private async remoteHead(
    remote: string,
    branch: string,
    cwd: string,
    env: GitEnvironment,
  ): Promise<string | null> {
    const ref = `refs/heads/${branch}`;
    const { stdout } = await this.execGit(['ls-remote', '--heads', remote, ref], cwd, env);
    const line = stdout.split('\n').find((entry) => entry.split(/\s+/)[1] === ref);
    if (!line) return null;
    const sha = line.split(/\s/)[0]!;
    assertCommitSha(sha);
    return sha;
  }

  /**
   * Delete a remote `factory/*` branch only while it still points at
   * `expectedSha`. The lease makes the remote refuse the delete when anyone
   * pushed another commit to the branch, so a moved branch is never removed.
   */
  async deleteBranch(branch: string, expectedSha: string): Promise<void> {
    assertFactoryBranch(branch);
    assertCommitSha(expectedSha);
    const { sourceRepository, remoteUrl, env } = await this.sourceRemote();
    await this.execGit(
      [
        'push',
        `--force-with-lease=refs/heads/${branch}:${expectedSha}`,
        remoteUrl,
        `:refs/heads/${branch}`,
      ],
      sourceRepository,
      env,
    );
  }

  /** The source clone and its remote URL; the URL is used directly, so no `pushurl` applies. */
  private async sourceRemote(): Promise<{
    sourceRepository: string;
    remoteUrl: string;
    env: GitEnvironment;
  }> {
    const sourceRepository = await realpath(this.options.sourceRepository);
    const remoteUrl = (
      await this.execGit(['remote', 'get-url', this.remote], sourceRepository)
    ).stdout.trim();
    return {
      sourceRepository,
      remoteUrl,
      env: trustedGitEnvironment({ remoteUrl, token: this.options.pushToken }),
    };
  }

  async commitAndPush(workspace: FactoryGitWorkspace, message: string): Promise<FactoryCommit> {
    const commit = await this.commit(workspace, message);
    await this.push(workspace, commit.commitSha);
    return commit;
  }

  async resolveSha(workspace: FactoryGitWorkspace, rev = 'HEAD'): Promise<string> {
    const sourceRepository = await realpath(this.options.sourceRepository);
    const sourceRemoteUrl = (
      await this.execGit(['remote', 'get-url', this.remote], sourceRepository)
    ).stdout.trim();
    await this.assertWorkspace(workspace, sourceRemoteUrl);
    const sha = (
      await this.execGit(['rev-parse', `${rev}^{commit}`], workspace.path)
    ).stdout.trim();
    if (!/^[a-f0-9]{40}$/.test(sha)) {
      throw new Error(`Factory workspace ${workspace.id} could not resolve ${rev} to a commit.`);
    }
    return sha;
  }

  async isPristine(workspace: FactoryGitWorkspace, commitSha: string): Promise<boolean> {
    assertCommitSha(commitSha);
    const sourceRepository = await realpath(this.options.sourceRepository);
    const sourceRemoteUrl = (
      await this.execGit(['remote', 'get-url', this.remote], sourceRepository)
    ).stdout.trim();
    await this.assertWorkspace(workspace, sourceRemoteUrl);
    const head = (await this.execGit(['rev-parse', 'HEAD'], workspace.path)).stdout.trim();
    const status = await this.execGit(['status', '--porcelain=v1', '-z'], workspace.path);
    return head === commitSha && status.stdout === '';
  }

  /**
   * A Git bundle of `baseSha..candidateSha` on the workspace branch (ADR 0034).
   * It carries only the commits a push would publish: no config, hooks, index,
   * untracked or ignored files, and no other refs.
   */
  async bundleCandidate(
    workspace: FactoryGitWorkspace,
    baseSha: string,
    candidateSha: string,
  ): Promise<Buffer> {
    assertCommitSha(baseSha);
    assertCommitSha(candidateSha);
    if (!(await this.isPristine(workspace, candidateSha))) {
      throw new Error(`Factory workspace ${workspace.id} is not clean at ${candidateSha}.`);
    }
    return withTemporaryFile(async (file) => {
      await this.execGit(
        ['bundle', 'create', file, `refs/heads/${workspace.branch}`, `^${baseSha}`],
        workspace.path,
      );
      return readFile(file);
    });
  }

  /**
   * Put a saved candidate on the workspace branch of a fresh clone at its base.
   * The bundle must name exactly the candidate on the branch, and the result
   * must be the candidate commit with a clean tree.
   */
  async applyCandidateBundle(
    workspace: FactoryGitWorkspace,
    bundle: Buffer,
    candidate: { baseSha: string; candidateSha: string },
  ): Promise<void> {
    assertCommitSha(candidate.baseSha);
    assertCommitSha(candidate.candidateSha);
    if (!(await this.isPristine(workspace, candidate.baseSha))) {
      throw new Error(`Factory workspace ${workspace.id} is not a clean clone at its base.`);
    }
    await withTemporaryFile(async (file) => {
      await writeFile(file, bundle);
      const ref = `refs/heads/${workspace.branch}`;
      // `verify` fails when the clone lacks a prerequisite commit of the bundle.
      await this.execGit(['bundle', 'verify', '--quiet', file], workspace.path);
      const heads = (await this.execGit(['bundle', 'list-heads', file], workspace.path)).stdout
        .trim()
        .split('\n');
      if (heads.length !== 1 || heads[0] !== `${candidate.candidateSha} ${ref}`) {
        throw new Error(`Candidate bundle does not hold ${candidate.candidateSha} on ${ref}.`);
      }
      await this.execGit(
        ['fetch', '--no-tags', '--no-write-fetch-head', file, ref],
        workspace.path,
      );
      await this.execGit(
        ['merge-base', '--is-ancestor', candidate.baseSha, candidate.candidateSha],
        workspace.path,
      );
      await this.execGit(['reset', '--hard', candidate.candidateSha], workspace.path);
    });
    if (!(await this.isPristine(workspace, candidate.candidateSha))) {
      throw new Error(
        `Factory workspace ${workspace.id} did not restore ${candidate.candidateSha}.`,
      );
    }
  }

  /** Unified diff of the factory branch against its base, for independent review. */
  async readDiff(workspace: FactoryGitWorkspace): Promise<string> {
    const sourceRepository = await realpath(this.options.sourceRepository);
    const sourceRemoteUrl = (
      await this.execGit(['remote', 'get-url', this.remote], sourceRepository)
    ).stdout.trim();
    await this.assertWorkspace(workspace, sourceRemoteUrl);
    const diff = (
      await this.execGit(['diff', '--no-ext-diff', `${workspace.baseRef}...HEAD`], workspace.path)
    ).stdout;
    if (!diff.trim()) throw new Error('Factory review requires a non-empty git diff.');
    return diff;
  }

  private async assertWorkspace(
    workspace: FactoryGitWorkspace,
    expectedRemoteUrl: string,
  ): Promise<void> {
    assertWorkspaceId(workspace.id);
    assertFactoryBranch(workspace.branch);
    const workspaceRoot = await realpath(this.options.workspaceRoot);
    const expectedPath = path.join(workspaceRoot, workspace.id);
    const actualPath = await realpath(workspace.path);
    if (actualPath !== expectedPath || !isWithin(workspaceRoot, actualPath)) {
      throw new Error('Factory workspace path escapes the configured workspace root.');
    }
    const actualRemoteUrl = (
      await this.execGit(['remote', 'get-url', this.remote], actualPath)
    ).stdout.trim();
    if (actualRemoteUrl !== expectedRemoteUrl) {
      throw new Error(`Factory workspace ${workspace.id} has an unexpected ${this.remote} remote.`);
    }
    const pushUrls = (
      await this.execGit(['remote', 'get-url', '--push', '--all', this.remote], actualPath)
    ).stdout
      .trim()
      .split(/\r?\n/)
      .filter(Boolean);
    if (pushUrls.length !== 1 || pushUrls[0] !== expectedRemoteUrl) {
      throw new Error(
        `Factory workspace ${workspace.id} has an unexpected ${this.remote} push destination.`,
      );
    }
    await this.assertOwnedBranch(workspace);
  }

  private async assertOwnedBranch(workspace: FactoryGitWorkspace): Promise<void> {
    assertFactoryBranch(workspace.branch);
    const current = (
      await this.execGit(['branch', '--show-current'], workspace.path)
    ).stdout.trim();
    if (current !== workspace.branch) {
      throw new Error(
        `Factory workspace ${workspace.id} is on ${current || 'a detached HEAD'}, not ${workspace.branch}.`,
      );
    }
  }
}

export function assertFactoryBranch(branch: string): void {
  if (
    !FACTORY_BRANCH.test(branch) ||
    branch.endsWith('/') ||
    branch.includes('//') ||
    branch.includes('..') ||
    branch.includes('@{')
  ) {
    throw new Error(`Refusing Git mutation outside a factory-owned branch: ${branch}`);
  }
}

function assertCommitSha(commitSha: string): void {
  if (!/^[a-f0-9]{40}$/.test(commitSha)) {
    throw new Error(`Invalid factory commit SHA: ${commitSha}`);
  }
}

function assertWorkspaceId(id: string): void {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(id) || id.includes('..')) {
    throw new Error(`Invalid factory workspace id: ${id}`);
  }
}

/** A file outside every workspace, so a bundle never enters a clone's tree. */
async function withTemporaryFile<T>(work: (file: string) => Promise<T>): Promise<T> {
  const directory = await mkdtemp(path.join(tmpdir(), 'flowly-candidate-'));
  try {
    return await work(path.join(directory, 'candidate.bundle'));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

function isWithin(parent: string, child: string): boolean {
  const relative = path.relative(parent, child);
  return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
}

function assertSeparatePaths(sourceRepository: string, workspaceRoot: string): void {
  if (
    workspaceRoot === sourceRepository ||
    isWithin(sourceRepository, workspaceRoot) ||
    isWithin(workspaceRoot, sourceRepository)
  ) {
    throw new Error('Factory workspace root must be outside the source checkout.');
  }
}

async function resolveProspectivePath(filePath: string): Promise<string> {
  const resolved = path.resolve(filePath);
  try {
    return await realpath(resolved);
  } catch (error) {
    if (!(error instanceof Error) || !('code' in error) || error.code !== 'ENOENT') {
      throw error;
    }
    const parent = path.dirname(resolved);
    if (parent === resolved) throw error;
    return path.join(await resolveProspectivePath(parent), path.basename(resolved));
  }
}

async function exists(filePath: string): Promise<boolean> {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}
