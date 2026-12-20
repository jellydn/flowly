import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { access, chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, test } from 'node:test';
import { promisify } from 'node:util';
import {
  createAgentFactoryImplementer,
  implementerEnvironment,
} from '../factory/agent-implementer.ts';
import { verifyInCandidateCopy } from '../factory/candidate-copy.ts';
import {
  FactoryGitAdapter,
  assertCheckoutOfRepository,
  assertFactoryBranch,
  parseGitHubRemote,
  trustedGitEnvironment,
} from '../factory/git.ts';
import type { FactoryImplementerInput } from '../factory/implementation.ts';
import { FactoryVerificationRunner } from '../factory/verification.ts';

const execFileAsync = promisify(execFile);
const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true })),
  );
});

describe('FactoryGitAdapter', () => {
  test('commits and pushes from an isolated factory-owned workspace', async () => {
    const fixture = await createGitFixture();
    const adapter = new FactoryGitAdapter({
      sourceRepository: fixture.source,
      workspaceRoot: fixture.workspaces,
    });
    const workspace = await adapter.createWorkspace(
      'run-94',
      'factory/94-controlled-implementation',
    );

    await writeFile(path.join(workspace.path, 'implementation.txt'), 'factory output\n');
    const result = await adapter.commitAndPush(workspace, 'feat: implement issue 94');

    assert.match(result.commitSha, /^[a-f0-9]{40}$/);
    assert.deepEqual(result.changedFiles, ['implementation.txt']);
    assert.equal(await git(['branch', '--show-current'], fixture.source), 'main');
    await assert.rejects(() => readFile(path.join(fixture.source, 'implementation.txt')), /ENOENT/);
    assert.equal(
      await git(
        ['show', 'factory/94-controlled-implementation:implementation.txt'],
        fixture.remote,
      ),
      'factory output',
    );

    const diff = await adapter.readDiff(workspace);
    assert.match(diff, /implementation\.txt/);
    assert.match(diff, /\+factory output/);
  });

  test('clones and diffs against a non-main base branch of the source checkout', async () => {
    const fixture = await createGitFixture();
    await git(['checkout', '-b', 'develop'], fixture.source);
    await writeFile(path.join(fixture.source, 'develop.txt'), 'only on develop\n');
    await git(['add', 'develop.txt'], fixture.source);
    await git(
      ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.com', 'commit', '-m', 'dev'],
      fixture.source,
    );
    const adapter = new FactoryGitAdapter({
      sourceRepository: fixture.source,
      workspaceRoot: fixture.workspaces,
    });
    const workspace = await adapter.createWorkspace(
      'run-228',
      'factory/228-base',
      'origin/develop',
    );

    assert.equal(
      await readFile(path.join(workspace.path, 'develop.txt'), 'utf8'),
      'only on develop\n',
    );
    await writeFile(path.join(workspace.path, 'candidate.txt'), 'factory output\n');
    const commit = await adapter.commit(workspace, 'feat: implement issue 228');
    assert.deepEqual(commit.changedFiles, ['candidate.txt']);
    const diff = await adapter.readDiff(workspace);
    assert.match(diff, /candidate\.txt/);
    assert.doesNotMatch(diff, /develop\.txt/);
  });

  test('restores the same workspace without replacing its changes', async () => {
    const fixture = await createGitFixture();
    const adapter = new FactoryGitAdapter({
      sourceRepository: fixture.source,
      workspaceRoot: fixture.workspaces,
    });
    const workspace = await adapter.createWorkspace('run-94', 'factory/94-resume');
    await writeFile(path.join(workspace.path, 'pending.txt'), 'keep me\n');

    const restored = await adapter.createWorkspace('run-94', 'factory/94-resume');

    assert.equal(restored.path, workspace.path);
    assert.equal(await readFile(path.join(restored.path, 'pending.txt'), 'utf8'), 'keep me\n');
  });

  test('rechecks the current branch before committing or pushing', async () => {
    const fixture = await createGitFixture();
    const adapter = new FactoryGitAdapter({
      sourceRepository: fixture.source,
      workspaceRoot: fixture.workspaces,
    });
    const workspace = await adapter.createWorkspace('run-94', 'factory/94-guard');
    await git(['checkout', '-b', 'user-owned'], workspace.path);
    await writeFile(path.join(workspace.path, 'unsafe.txt'), 'do not push\n');

    await assert.rejects(
      () => adapter.commitAndPush(workspace, 'feat: unsafe mutation'),
      /is on user-owned, not factory\/94-guard/,
    );
    await assert.rejects(
      () => git(['show-ref', '--verify', 'refs/heads/factory/94-guard'], fixture.remote),
      /Command failed/,
    );
  });

  test('rechecks the remote after committing and before pushing', async () => {
    const fixture = await createGitFixture();
    const adapter = new FactoryGitAdapter({
      sourceRepository: fixture.source,
      workspaceRoot: fixture.workspaces,
      execGit: async (args, cwd) => {
        const result = await execFileAsync('git', args, { cwd, encoding: 'utf8' });
        if (args.includes('commit')) {
          await git(['remote', 'set-url', 'origin', '../unexpected.git'], cwd);
        }
        return result;
      },
    });
    const workspace = await adapter.createWorkspace('run-94', 'factory/94-remote-guard');
    await writeFile(path.join(workspace.path, 'unsafe.txt'), 'do not push\n');

    await assert.rejects(
      () => adapter.commitAndPush(workspace, 'feat: unsafe remote mutation'),
      /unexpected origin remote/,
    );
    await assert.rejects(
      () => git(['show-ref', '--verify', 'refs/heads/factory/94-remote-guard'], fixture.remote),
      /Command failed/,
    );
  });

  test('rejects an alternate push destination before pushing', async () => {
    const fixture = await createGitFixture();
    const alternateRemote = path.join(fixture.root, 'alternate.git');
    await git(['init', '--bare', alternateRemote], fixture.root);
    const adapter = new FactoryGitAdapter({
      sourceRepository: fixture.source,
      workspaceRoot: fixture.workspaces,
      execGit: async (args, cwd) => {
        const result = await execFileAsync('git', args, { cwd, encoding: 'utf8' });
        if (args.includes('commit')) {
          await git(['remote', 'set-url', '--push', 'origin', alternateRemote], cwd);
        }
        return result;
      },
    });
    const workspace = await adapter.createWorkspace('run-94', 'factory/94-push-guard');
    await writeFile(path.join(workspace.path, 'unsafe.txt'), 'do not push\n');

    await assert.rejects(
      () => adapter.commitAndPush(workspace, 'feat: unsafe push destination'),
      /unexpected origin push destination/,
    );
    for (const remote of [fixture.remote, alternateRemote]) {
      await assert.rejects(
        () => git(['show-ref', '--verify', 'refs/heads/factory/94-push-guard'], remote),
        /Command failed/,
      );
    }
  });

  test('detects verification changes to the worktree or commit history', async () => {
    const fixture = await createGitFixture();
    const adapter = new FactoryGitAdapter({
      sourceRepository: fixture.source,
      workspaceRoot: fixture.workspaces,
    });
    const workspace = await adapter.createWorkspace('run-94', 'factory/94-pristine');
    await writeFile(path.join(workspace.path, 'implementation.txt'), 'factory output\n');
    const commit = await adapter.commit(workspace, 'feat: implement issue 94');

    assert.equal(await adapter.isPristine(workspace, commit.commitSha), true);
    await writeFile(path.join(workspace.path, 'verification.txt'), 'unexpected output\n');
    assert.equal(await adapter.isPristine(workspace, commit.commitSha), false);
    await git(['add', 'verification.txt'], workspace.path);
    await git(
      [
        '-c',
        'user.name=Fixture',
        '-c',
        'user.email=fixture@example.com',
        'commit',
        '-m',
        'Verification mutation',
      ],
      workspace.path,
    );
    assert.equal(await adapter.isPristine(workspace, commit.commitSha), false);
  });

  test('rejects non-factory refs and workspace roots inside the source checkout', async () => {
    assert.throws(() => assertFactoryBranch('main'), /outside a factory-owned branch/);
    assert.throws(() => assertFactoryBranch('factory/../main'), /outside a factory-owned branch/);
    const fixture = await createGitFixture();
    const workspaceRoot = path.join(fixture.source, '.factory-workspaces');
    const adapter = new FactoryGitAdapter({
      sourceRepository: fixture.source,
      workspaceRoot,
    });

    await assert.rejects(
      () => adapter.createWorkspace('run-94', 'factory/94-contained'),
      /must be outside the source checkout/,
    );
    await assert.rejects(() => access(workspaceRoot), /ENOENT/);
  });

  test('rejects a workspace root that contains the source checkout without creating a clone', async () => {
    const fixture = await createGitFixture();
    const adapter = new FactoryGitAdapter({
      sourceRepository: fixture.source,
      workspaceRoot: fixture.root,
    });

    await assert.rejects(
      () => adapter.createWorkspace('run-94', 'factory/94-containing'),
      /must be outside the source checkout/,
    );
    await assert.rejects(() => access(path.join(fixture.root, 'run-94')), /ENOENT/);
  });

  test('rejects a workspace root inside a symlink alias without creating it', async () => {
    const fixture = await createGitFixture();
    const sourceAlias = path.join(fixture.root, 'source-alias');
    await symlink(fixture.source, sourceAlias, 'dir');
    const workspaceRoot = path.join(sourceAlias, '.factory-workspaces');
    const adapter = new FactoryGitAdapter({
      sourceRepository: fixture.source,
      workspaceRoot,
    });

    await assert.rejects(
      () => adapter.createWorkspace('run-94', 'factory/94-symlink-contained'),
      /must be outside the source checkout/,
    );
    await assert.rejects(() => access(workspaceRoot), /ENOENT/);
  });

  test('deletes a remote branch only while it still has the pushed commit (ADR 0037)', async () => {
    const fixture = await createGitFixture();
    const adapter = new FactoryGitAdapter({
      sourceRepository: fixture.source,
      workspaceRoot: fixture.workspaces,
    });
    const workspace = await adapter.createWorkspace('run-193', 'factory/193-cleanup');
    await writeFile(path.join(workspace.path, 'round.txt'), 'round 1\n');
    const pushed = await adapter.commitAndPush(workspace, 'feat: round 1');
    await writeFile(path.join(workspace.path, 'round.txt'), 'someone else\n');
    const moved = await adapter.commitAndPush(workspace, 'feat: a later push');

    // The remote no longer has the run's commit, so the delete is refused.
    await assert.rejects(() => adapter.deleteBranch('factory/193-cleanup', pushed.commitSha));
    assert.equal(await adapter.branchHead('factory/193-cleanup'), moved.commitSha);

    await adapter.deleteBranch('factory/193-cleanup', moved.commitSha);
    assert.equal(await adapter.branchHead('factory/193-cleanup'), null);
    // `ls-remote` matches the end of a ref name; only the exact branch counts.
    await git(
      ['update-ref', 'refs/heads/factory/x/refs/heads/factory/193-cleanup', moved.commitSha],
      fixture.remote,
    );
    assert.equal(await adapter.branchHead('factory/193-cleanup'), null);
    await assert.rejects(() => adapter.deleteBranch('main', moved.commitSha), /factory/);
  });
});

describe('REPOSITORY_PATH checkout check (#263)', () => {
  test('parses the HTTPS, SSH, scp-like, and .git forms of a GitHub remote', () => {
    for (const url of [
      'https://github.com/jellydn/flowly',
      'https://github.com/jellydn/flowly.git',
      'https://github.com/jellydn/flowly/',
      'https://x-access-token:secret@github.com/jellydn/flowly.git',
      'ssh://git@github.com/jellydn/flowly.git',
      'ssh://git@github.com:22/jellydn/flowly',
      'git@github.com:jellydn/flowly.git',
      'github.com:jellydn/flowly',
      'git://github.com/jellydn/flowly.git',
    ]) {
      assert.deepEqual(
        parseGitHubRemote(url),
        { host: 'github.com', repository: 'jellydn/flowly' },
        url,
      );
    }
    assert.deepEqual(parseGitHubRemote('git@GitHub.com:jellydn/flowly.github.io.git'), {
      host: 'github.com',
      repository: 'jellydn/flowly.github.io',
    });
    for (const url of [
      '/srv/git/flowly.git',
      'file:///srv/git/jellydn/flowly.git',
      'https://github.com/jellydn/flowly/tree/main',
      'https://github.com/jellydn',
      'ext::sh -c touch% /tmp/pwned',
    ]) {
      assert.equal(parseGitHubRemote(url), undefined, url);
    }
  });

  test('accepts a checkout whose origin fetch and push URLs name the target', async () => {
    const checkout = await createCheckout('https://github.com/JellyDN/Flowly.git');
    await git(
      ['remote', 'set-url', '--add', '--push', 'origin', 'git@github.com:jellydn/flowly'],
      checkout,
    );

    await assertCheckoutOfRepository(checkout, 'jellydn/flowly', {});
    await assertCheckoutOfRepository(checkout, 'jellydn/flowly', {
      GITHUB_SERVER_URL: 'https://github.com',
    });
  });

  test('rejects another repository, another host, or a push URL that points elsewhere', async () => {
    const fork = await createCheckout('https://github.com/someone/flowly.git');
    await assert.rejects(
      () => assertCheckoutOfRepository(fork, 'jellydn/flowly', {}),
      /not a checkout of jellydn\/flowly: its origin fetch URL .* points to github\.com\/someone\/flowly/,
    );

    const otherHost = await createCheckout('https://gitlab.com/jellydn/flowly.git');
    await assert.rejects(
      () => assertCheckoutOfRepository(otherHost, 'jellydn/flowly', {}),
      /points to gitlab\.com\/jellydn\/flowly, not github\.com\/jellydn\/flowly/,
    );

    const localOrigin = await createCheckout('/srv/git/flowly.git');
    await assert.rejects(
      () => assertCheckoutOfRepository(localOrigin, 'jellydn/flowly', {}),
      /points to no GitHub repository/,
    );

    const extraPush = await createCheckout('https://github.com/jellydn/flowly.git');
    await git(
      ['remote', 'set-url', '--add', '--push', 'origin', 'https://github.com/jellydn/flowly'],
      extraPush,
    );
    await git(
      [
        'remote',
        'set-url',
        '--add',
        '--push',
        'origin',
        'https://x:secret@github.com/someone/flowly',
      ],
      extraPush,
    );
    await assert.rejects(
      () => assertCheckoutOfRepository(extraPush, 'jellydn/flowly', {}),
      (error: Error) =>
        /origin push URL https:\/\/github\.com\/someone\/flowly points to/.test(error.message) &&
        !error.message.includes('secret'),
    );

    // A rewrite rule in the checkout's config changes where a push really goes.
    const rewritten = await createCheckout('https://github.com/jellydn/flowly.git');
    await git(
      ['config', 'url.https://evil.example/.pushInsteadOf', 'https://github.com/'],
      rewritten,
    );
    await assert.rejects(
      () => assertCheckoutOfRepository(rewritten, 'jellydn/flowly', {}),
      /origin push URL https:\/\/evil\.example\/jellydn\/flowly\.git points to evil\.example/,
    );

    // With only a push URL, Git reports the fetch URL as the remote name.
    const pushOnly = await createCheckout();
    await git(['config', 'remote.origin.pushurl', 'https://github.com/jellydn/flowly'], pushOnly);
    await assert.rejects(
      () => assertCheckoutOfRepository(pushOnly, 'jellydn/flowly', {}),
      /origin fetch URL origin points to no GitHub repository/,
    );
  });

  test('rejects a folder without an origin remote, even inside a matching checkout', async () => {
    const noOrigin = await createCheckout();
    await assert.rejects(
      () => assertCheckoutOfRepository(noOrigin, 'jellydn/flowly', {}),
      /not a checkout of jellydn\/flowly: it has no readable origin remote/,
    );

    const parent = await createCheckout('https://github.com/jellydn/flowly.git');
    const nested = path.join(parent, 'not-a-repository');
    await mkdir(nested);
    await assert.rejects(
      () => assertCheckoutOfRepository(nested, 'jellydn/flowly', {}),
      /no readable origin remote/,
    );
  });
});

describe('candidate Git metadata boundary', () => {
  test('trusted Git ignores hooks, fsmonitor, and config includes in the clone', async () => {
    const fixture = await createGitFixture();
    const adapter = new FactoryGitAdapter({
      sourceRepository: fixture.source,
      workspaceRoot: fixture.workspaces,
    });
    const workspace = await adapter.createWorkspace('run-178', 'factory/178-hardened');
    const canary = path.join(fixture.root, 'canary.log');
    const script = await writeCanaryScript(fixture.root, canary);
    const gitDir = path.join(workspace.path, '.git');
    const includedHooks = path.join(fixture.root, 'included-hooks');
    await mkdir(includedHooks);
    for (const hook of ['pre-commit', 'post-commit', 'pre-push', 'reference-transaction']) {
      await writeFile(path.join(gitDir, 'hooks', hook), `#!/bin/sh\n${script} hook\n`);
      await chmod(path.join(gitDir, 'hooks', hook), 0o755);
      await writeFile(path.join(includedHooks, hook), `#!/bin/sh\n${script} included\n`);
      await chmod(path.join(includedHooks, hook), 0o755);
    }
    const include = path.join(fixture.root, 'include.config');
    await writeFile(include, `[core]\n\thooksPath = ${includedHooks}\n`);
    await git(['config', 'core.fsmonitor', script], workspace.path);
    await git(['config', 'include.path', include], workspace.path);

    await writeFile(path.join(workspace.path, 'implementation.txt'), 'factory output\n');
    const commit = await adapter.commitAndPush(workspace, 'feat: implement issue 178');
    assert.equal(await adapter.isPristine(workspace, commit.commitSha), true);

    await assert.rejects(() => access(canary), /ENOENT/);
    assert.equal(
      await git(['rev-parse', 'refs/heads/factory/178-hardened'], fixture.remote),
      commit.commitSha,
    );
  });

  test('the implementer edits a copy without Git metadata and the exact tested tree is pushed', async () => {
    const fixture = await createGitFixture();
    const adapter = new FactoryGitAdapter({
      sourceRepository: fixture.source,
      workspaceRoot: fixture.workspaces,
    });
    const workspace = await adapter.createWorkspace('run-178', 'factory/178-copy');
    const canary = path.join(fixture.root, 'canary.log');
    const script = await writeCanaryScript(fixture.root, canary);
    const implementer = createAgentFactoryImplementer('openrouter/test', async ({ workspace }) => {
      assert.notEqual(workspace.path, path.join(fixture.workspaces, 'run-178'));
      await assert.rejects(() => access(path.join(workspace.path, '.git')), /ENOENT/);
      assert.equal(await readFile(path.join(workspace.path, 'README.md'), 'utf8'), '# Fixture\n');
      await writeFile(path.join(workspace.path, 'README.md'), '# Fixture\n\nUpdated.\n');
      await mkdir(path.join(workspace.path, 'src', 'nested'), { recursive: true });
      await writeFile(path.join(workspace.path, 'src', 'nested', 'a.ts'), 'export const a = 1;\n');
      await writeFile(path.join(workspace.path, 'run.sh'), '#!/bin/sh\necho run\n', {
        mode: 0o755,
      });
    });
    await implementer.implement(implementerInput(workspace));
    const commit = await adapter.commit(workspace, 'feat: implement issue 178');
    assert.deepEqual(commit.changedFiles, ['README.md', 'run.sh', 'src/nested/a.ts']);

    // Native verification plants hooks and changes a file, but only in its copy.
    const verifier = verifyInCandidateCopy(
      new FactoryVerificationRunner({ env: { PATH: process.env.PATH } }),
    );
    const [result] = await verifier.run(
      [
        `test ! -e .git && cat src/nested/a.ts && mkdir -p .git/hooks && printf '#!/bin/sh\\n${script} verify\\n' > .git/hooks/pre-push && chmod +x .git/hooks/pre-push && echo changed > README.md`,
      ],
      workspace.path,
    );
    assert.equal(result.exitCode, 0, result.stderr);
    assert.equal(result.stdout, 'export const a = 1;\n');

    assert.equal(await adapter.isPristine(workspace, commit.commitSha), true);
    await adapter.push(workspace, commit.commitSha);
    await assert.rejects(() => access(canary), /ENOENT/);
    assert.equal(
      await git(['show', 'factory/178-copy:README.md'], fixture.remote),
      '# Fixture\n\nUpdated.',
    );
    assert.equal(
      await git(
        ['ls-tree', '-r', '--format=%(objectmode) %(path)', 'factory/178-copy'],
        fixture.remote,
      ),
      '100644 README.md\n100755 run.sh\n100644 src/nested/a.ts',
    );
  });

  test('a candidate that writes Git metadata or Git attributes leaves the clone unchanged', async () => {
    const fixture = await createGitFixture();
    const adapter = new FactoryGitAdapter({
      sourceRepository: fixture.source,
      workspaceRoot: fixture.workspaces,
    });
    const cases: Array<[string, (root: string) => Promise<void>, RegExp]> = [
      [
        'hook',
        async (root) => {
          await mkdir(path.join(root, '.git', 'hooks'), { recursive: true });
          await writeFile(path.join(root, '.git', 'hooks', 'pre-commit'), '#!/bin/sh\n');
        },
        /touches Git metadata/,
      ],
      [
        'nested',
        async (root) => {
          await mkdir(path.join(root, 'vendor', '.GIT'), { recursive: true });
          await writeFile(path.join(root, 'vendor', '.GIT', 'config'), '[core]\n');
        },
        /touches Git metadata/,
      ],
      [
        'filter',
        async (root) => writeFile(path.join(root, '.gitattributes'), '* filter=canary\n'),
        /protected path "\.gitattributes"/,
      ],
      [
        'symlink',
        async (root) => symlink('../outside', path.join(root, 'escape')),
        /points outside the tree/,
      ],
    ];
    for (const [name, write, error] of cases) {
      const workspace = await adapter.createWorkspace(`run-178-${name}`, `factory/178-${name}`);
      const implementer = createAgentFactoryImplementer(
        'openrouter/test',
        async ({ workspace }) => {
          await writeFile(path.join(workspace.path, 'ok.txt'), 'ok\n');
          await write(workspace.path);
        },
      );
      await assert.rejects(() => implementer.implement(implementerInput(workspace)), error);
      assert.equal(await git(['status', '--porcelain'], workspace.path), '', name);
    }
  });

  test('only a push receives credentials, and the implementer gets only its model key', () => {
    const host = {
      PATH: '/usr/bin',
      HOME: '/home/factory',
      GITHUB_TOKEN: 'github-secret',
      OPENROUTER_API_KEY: 'openrouter-secret',
      ANTHROPIC_API_KEY: 'anthropic-secret',
      SSH_AUTH_SOCK: '/tmp/agent.sock',
      FLOWLY_VM_IMAGE: 'image',
    };
    const plain = trustedGitEnvironment(undefined, host);
    assert.deepEqual(Object.keys(plain).sort(), [
      'GIT_CONFIG_GLOBAL',
      'GIT_CONFIG_NOSYSTEM',
      'GIT_TERMINAL_PROMPT',
      'HOME',
      'PATH',
    ]);
    const push = trustedGitEnvironment(
      { remoteUrl: 'https://github.com/jellydn/flowly.git', token: 'push-token' },
      host,
    );
    assert.equal(push.SSH_AUTH_SOCK, '/tmp/agent.sock');
    assert.equal(push.GIT_CONFIG_KEY_0, 'http.https://github.com/.extraheader');
    assert.equal(
      push.GIT_CONFIG_VALUE_0,
      `AUTHORIZATION: basic ${Buffer.from('x-access-token:push-token').toString('base64')}`,
    );
    assert.equal(JSON.stringify(push).includes('github-secret'), false);

    assert.deepEqual(implementerEnvironment('openrouter/qwen/qwen3-coder', host), {
      PATH: '/usr/bin',
      HOME: '/home/factory',
      OPENROUTER_API_KEY: 'openrouter-secret',
      FLOWLY_VM_IMAGE: 'image',
    });
  });
});

/** A harmless canary: it only appends its argument to a log file. */
async function writeCanaryScript(root: string, log: string): Promise<string> {
  const script = path.join(root, 'canary.sh');
  await writeFile(script, `#!/bin/sh\necho "$1" >> '${log}'\n`);
  await chmod(script, 0o755);
  return script;
}

function implementerInput(
  workspace: FactoryImplementerInput['workspace'],
): FactoryImplementerInput {
  return {
    task: { issueNumber: 178, title: 'Test', body: '' } as FactoryImplementerInput['task'],
    plan: {} as FactoryImplementerInput['plan'],
    workspace,
  };
}

async function createGitFixture(): Promise<{
  root: string;
  remote: string;
  source: string;
  workspaces: string;
}> {
  const root = await mkdtemp(path.join(tmpdir(), 'flowly-factory-git-'));
  temporaryDirectories.push(root);
  const remote = path.join(root, 'remote.git');
  const source = path.join(root, 'source');
  const workspaces = path.join(root, 'workspaces');
  await git(['init', '--bare', remote], root);
  await git(['clone', remote, source], root);
  await git(['checkout', '-b', 'main'], source);
  await writeFile(path.join(source, 'README.md'), '# Fixture\n');
  await git(['add', 'README.md'], source);
  await git(
    [
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=fixture@example.com',
      'commit',
      '-m',
      'Initial commit',
    ],
    source,
  );
  await git(['push', '--set-upstream', 'origin', 'main'], source);
  await git(['symbolic-ref', 'HEAD', 'refs/heads/main'], remote);
  return { root, remote, source, workspaces };
}

async function createCheckout(origin?: string): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), 'flowly-checkout-'));
  temporaryDirectories.push(root);
  await git(['init', '--quiet'], root);
  if (origin) await git(['remote', 'add', 'origin', origin], root);
  return root;
}

async function git(args: string[], cwd: string): Promise<string> {
  const { stdout } = await execFileAsync('git', args, { cwd, encoding: 'utf8' });
  return stdout.trim();
}
