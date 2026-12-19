import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { randomInt } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import net from 'node:net';
import os, { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import {
  assertLockedNpmTree,
  parseFactoryVerifier,
  SandboxFactoryVerifier,
} from '../factory/sandbox-verifier.ts';
import { readPinnedCheckPolicy } from '../factory/trusted-checks.ts';
import { FactoryVerificationRunner } from '../factory/verification.ts';

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true })),
  );
});

describe('FactoryVerificationRunner', () => {
  test('runs repository commands sequentially in the implementation workspace', async () => {
    const workspace = await temporaryWorkspace();
    const runner = new FactoryVerificationRunner({ env: { PATH: process.env.PATH } });

    const results = await runner.run(
      ['printf first > order.txt', 'test "$(cat order.txt)" = first && printf second'],
      workspace,
    );

    assert.deepEqual(
      results.map(({ command, exitCode, stdout, timedOut }) => ({
        command,
        exitCode,
        stdout,
        timedOut,
      })),
      [
        { command: 'printf first > order.txt', exitCode: 0, stdout: '', timedOut: false },
        {
          command: 'test "$(cat order.txt)" = first && printf second',
          exitCode: 0,
          stdout: 'second',
          timedOut: false,
        },
      ],
    );
  });

  test('records failures and bounds captured output', async () => {
    const workspace = await temporaryWorkspace();
    const runner = new FactoryVerificationRunner({ maxOutputBytes: 400 });

    // Test runners print the failure summary last, after output that fills the cap.
    // Each ✔ is 3 bytes, so both cuts fall inside a character.
    const [result] = await runner.run(
      [
        'printf START; yes ✔ | head -n 2000 | tr -d "\\n"; printf "not ok: last line"; printf failure >&2; exit 7',
      ],
      workspace,
    );
    const [tiny] = await new FactoryVerificationRunner({ maxOutputBytes: 5 }).run(
      ['printf 123456789'],
      workspace,
    );

    assert.equal(result.exitCode, 7);
    assert.match(
      result.stdout,
      /^START✔+\n\[\.\.\. \d+ bytes omitted \.\.\.\]\n✔+not ok: last line$/s,
    );
    assert.ok(Buffer.byteLength(result.stdout) <= 400, result.stdout);
    const omitted = Number(/(\d+) bytes omitted/.exec(result.stdout)![1]);
    const kept = Buffer.byteLength(
      result.stdout.replace(/\n\[\.\.\. \d+ bytes omitted \.\.\.\]\n/, ''),
    );
    assert.equal(kept + omitted, 5 + 6000 + 17);
    assert.equal(result.stderr, 'failure');
    assert.equal(result.timedOut, false);
    // A small limit keeps only the end.
    assert.equal(tiny.stdout, '56789');
  });

  test('terminates commands that exceed their configured timeout', async () => {
    const workspace = await temporaryWorkspace();
    const runner = new FactoryVerificationRunner({ timeoutMs: 20 });

    const [result] = await runner.run(['sleep 10'], workspace);

    assert.equal(result.exitCode, 124);
    assert.equal(result.timedOut, true);
  });

  test('requires a bounded, non-empty command list', async () => {
    const workspace = await temporaryWorkspace();
    const runner = new FactoryVerificationRunner();
    await assert.rejects(() => runner.run([], workspace), /between 1 and 20/);
    await assert.rejects(() => runner.run([''], workspace), /empty or exceeds/);
  });

  test('rejects denied-network verification on unsupported platforms', async () => {
    const workspace = await temporaryWorkspace();
    const runner = new FactoryVerificationRunner();
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;

    try {
      for (const value of ['darwin', 'win32', 'freebsd']) {
        Object.defineProperty(process, 'platform', { value });
        await assert.rejects(
          () =>
            runner.run(['printf executed'], workspace, { network: { mode: 'deny', hosts: [] } }),
          /Denied-network factory verification requires Linux network namespaces/,
        );
      }
    } finally {
      Object.defineProperty(process, 'platform', platform);
    }
  });

  test(
    'runs denied-network verification in a network namespace with no routes',
    {
      // The owner checks run this suite in the sandbox, where sudo cannot gain privileges.
      skip:
        (process.platform !== 'linux' ||
          spawnSync('sudo', ['--non-interactive', 'true']).status !== 0) &&
        'Requires Linux network namespaces, /proc, and passwordless sudo',
    },
    async () => {
      const workspace = await temporaryWorkspace();
      const runner = new FactoryVerificationRunner();

      const [result] = await runner.run(
        ['test "$(tail -n +2 /proc/net/route | wc -l)" -eq 0 && ! sudo --non-interactive true'],
        workspace,
        { network: { mode: 'deny', hosts: [] } },
      );

      assert.equal(result.exitCode, 0, result.stderr);
    },
  );
});

async function temporaryWorkspace(): Promise<string> {
  const directory = await mkdtemp(path.join(tmpdir(), 'flowly-factory-verification-'));
  temporaryDirectories.push(directory);
  return directory;
}

// Start an empty sandbox: the owner checks (ADR 0027) run this suite inside the
// sandbox, which blocks nested user namespaces (--disable-userns).
const sandboxSkip =
  (process.platform !== 'linux' ||
    spawnSync('bwrap', ['--ro-bind', '/', '/', '/bin/true']).status !== 0) &&
  'Requires Linux with bubblewrap and user namespaces';
// A broken sandbox can leave children that hold the output pipe open; fail instead of hanging.
const sandboxTest = { skip: sandboxSkip, timeout: 30_000 };

describe('SandboxFactoryVerifier', () => {
  test('fails closed when isolation is unavailable and never runs on the host', async () => {
    const workspace = await temporaryWorkspace();
    const verifier = new SandboxFactoryVerifier({ bwrapPath: '/nonexistent/bwrap' });

    await assert.rejects(
      () => verifier.run(['touch ran-on-host'], workspace),
      /requires Linux|is unavailable.*Install bubblewrap.*does not fall back/s,
    );
    assert.equal(existsSync(path.join(workspace, 'ran-on-host')), false);
  });

  test('rejects an unknown verifier backend', () => {
    assert.equal(parseFactoryVerifier({}), 'host');
    assert.equal(parseFactoryVerifier({ FLOWLY_VERIFIER: 'sandbox' }), 'sandbox');
    assert.throws(() => parseFactoryVerifier({ FLOWLY_VERIFIER: 'docker' }), /host, sandbox/);
  });

  test('runs a real offline test command in the candidate tree', sandboxTest, async () => {
    const workspace = await temporaryWorkspace();
    await writeFile(
      path.join(workspace, 'sum.test.mjs'),
      "import test from 'node:test';\nimport assert from 'node:assert';\ntest('sum', () => assert.equal(1 + 1, 2));\n",
    );

    const [result] = await new SandboxFactoryVerifier().run(
      ['node --test --test-reporter=tap sum.test.mjs && pwd'],
      workspace,
    );

    assert.equal(result.exitCode, 0, result.stderr);
    assert.match(result.stdout, /# pass 1/);
    assert.match(result.stdout, /^\/workspace$/m);
  });

  test(
    'hides host and sibling files, host credentials, and the host process tree',
    sandboxTest,
    async () => {
      const root = await temporaryWorkspace();
      const workspace = path.join(root, 'candidate');
      const sibling = path.join(root, 'sibling');
      await mkdir(path.join(workspace, '.git'), { recursive: true });
      await mkdir(sibling);
      const canary = path.join(sibling, 'canary.txt');
      await writeFile(canary, 'host-canary');
      await writeFile(path.join(workspace, '.git', 'config'), 'trusted');
      process.env.FLOWLY_TEST_SECRET = 'host-secret';

      try {
        const results = await new SandboxFactoryVerifier().run(
          [
            `cat ${canary}`,
            `printf changed > ${canary}`,
            `ls ${process.env.HOME} ${os.homedir()}`,
            'printf changed > .git/config',
            'test "$HOME" = /tmp/home && test -z "$(ls -A "$HOME")" && env',
            'test "$(cat /proc/1/comm)" = bwrap',
            'ls /run/docker.sock /var/run/docker.sock "$SSH_AUTH_SOCK"',
          ],
          workspace,
        );

        assert.deepEqual(
          results.map((result) => result.exitCode === 0),
          [false, false, false, false, true, true, false],
          JSON.stringify(results, null, 2),
        );
        assert.doesNotMatch(results[4].stdout, /host-secret/);
        assert.equal(await readFile(canary, 'utf8'), 'host-canary');
        assert.equal(await readFile(path.join(workspace, '.git', 'config'), 'utf8'), 'trusted');
      } finally {
        delete process.env.FLOWLY_TEST_SECRET;
      }
    },
  );

  test('denies DNS, TCP, and local host sockets', sandboxTest, async (t) => {
    const workspace = await temporaryWorkspace();
    const socketPath = path.join(await temporaryWorkspace(), 'host.sock');
    const servers = [net.createServer((socket) => socket.end('reached')), net.createServer()];
    await new Promise<void>((resolve) => servers[0].listen(0, '127.0.0.1', resolve));
    await new Promise<void>((resolve) => servers[1].listen(socketPath, resolve));
    t.after(() => servers.forEach((server) => server.close()));
    const port = (servers[0].address() as net.AddressInfo).port;
    const connect = (target: string) =>
      `node -e "require('net').connect(${target}).on('connect',()=>process.exit(0)).on('error',()=>process.exit(3))"`;

    const results = await new SandboxFactoryVerifier().run(
      [
        `node -e "require('dns').lookup('registry.npmjs.org',(e)=>process.exit(e?3:0))"`,
        connect(`${port},'127.0.0.1'`),
        connect(`'${socketPath}'`),
        connect(`443,'1.1.1.1'`),
      ],
      workspace,
    );

    assert.deepEqual(
      results.map((result) => result.exitCode),
      [3, 3, 3, 3],
      JSON.stringify(results, null, 2),
    );
  });

  test('timeout removes every child process', sandboxTest, async () => {
    const workspace = await temporaryWorkspace();
    const verifier = new SandboxFactoryVerifier({ limits: { timeoutMs: 1_000 } });

    const marker = uniqueSleep();

    const [result] = await verifier.run([`${marker} & ${marker} & wait`], workspace);

    assert.equal(result.timedOut, true);
    await waitForNoProcess(marker);
  });

  test('cancelling the orchestrator removes every child process', sandboxTest, async () => {
    const workspace = await temporaryWorkspace();
    const module = new URL('../factory/sandbox-verifier.ts', import.meta.url).href;
    const marker = uniqueSleep();
    const orchestrator = spawn(
      process.execPath,
      [
        '--import',
        'tsx',
        '--input-type=module',
        '-e',
        `const { SandboxFactoryVerifier } = await import(${JSON.stringify(module)});
await new SandboxFactoryVerifier().run([${JSON.stringify(`${marker} & ${marker} & wait`)}], ${JSON.stringify(workspace)});`,
      ],
      { stdio: 'ignore' },
    );
    await waitFor(() => processesMatching(marker) >= 2);

    orchestrator.kill('SIGKILL');

    await waitForNoProcess(marker);
  });

  test('enforces process, file size, and output limits', sandboxTest, async () => {
    const workspace = await temporaryWorkspace();
    const verifier = new SandboxFactoryVerifier({
      limits: { maxProcesses: 8, maxFileBytes: 4096, maxOutputBytes: 40 },
    });

    const [processes, fileSize, output] = await verifier.run(
      [
        'for i in 1 2 3 4 5 6 7 8 9 10 11 12; do sleep 5 & done',
        'head -c 8192 /dev/zero > big.bin; wc -c < big.bin',
        'printf %050d 0',
      ],
      workspace,
    );

    assert.match(processes.stderr, /fork/i);
    assert.equal(fileSize.stdout.trim(), '4096');
    assert.equal(output.stdout, '\n[... 38 bytes omitted ...]\n000000000000');
  });

  test(
    'npm test passes offline after preparation, which keeps its credentials from the checks',
    sandboxTest,
    async () => {
      const workspace = await temporaryWorkspace();
      const files = {
        'package.json': {
          name: 'candidate',
          version: '1.0.0',
          workspaces: ['packages/*'],
          scripts: { test: 'node --test --test-reporter=tap' },
        },
        'packages/lib/package.json': { name: 'lib', version: '1.0.0', main: 'index.js' },
        'package-lock.json': {
          name: 'candidate',
          version: '1.0.0',
          lockfileVersion: 3,
          requires: true,
          packages: {
            '': { name: 'candidate', version: '1.0.0', workspaces: ['packages/*'] },
            'node_modules/lib': { resolved: 'packages/lib', link: true },
            'packages/lib': { name: 'lib', version: '1.0.0' },
          },
        },
      };
      await mkdir(path.join(workspace, 'packages', 'lib'), { recursive: true });
      for (const [name, content] of Object.entries(files)) {
        await writeFile(path.join(workspace, name), JSON.stringify(content));
      }
      await writeFile(path.join(workspace, 'packages/lib/index.js'), 'exports.two = () => 2;');
      await writeFile(
        path.join(workspace, 'lib.test.js'),
        "const assert = require('node:assert');\nrequire('node:test')('lib', () => assert.equal(require('lib').two(), 2));\n",
      );

      const [withoutPreparation] = await new SandboxFactoryVerifier().run(['npm test'], workspace);
      const [preparation, check, environment] = await new SandboxFactoryVerifier({
        prepare: 'npm-ci',
        preparationEnv: { npm_config_flowly_canary: 'preparation-secret' },
      }).run(['npm test', 'env'], workspace);

      assert.notEqual(withoutPreparation.exitCode, 0);
      assert.match(preparation.command, /^npm ci --ignore-scripts/);
      assert.equal(preparation.exitCode, 0, preparation.stderr);
      assert.equal(check.exitCode, 0, check.stdout + check.stderr);
      assert.match(check.stdout, /# pass 1/);
      assert.doesNotMatch(environment.stdout, /preparation-secret/);
    },
  );

  test('refuses preparation that a candidate could redirect', async () => {
    const lockfile = (resolved: string) =>
      JSON.stringify({ lockfileVersion: 3, packages: { 'node_modules/x': { resolved } } });
    const cases = [
      { files: {}, error: /needs a package-lock.json/ },
      {
        files: {
          'package-lock.json': JSON.stringify({
            lockfileVersion: 1,
            dependencies: { x: { resolved: 'http://169.254.169.254/x.tgz' } },
          }),
        },
        error: /lockfileVersion 2 or 3/,
      },
      {
        files: {
          'package-lock.json': JSON.stringify({
            lockfileVersion: 3,
            packages: { 'node_modules/x': { resolved: '../outside', link: true } },
          }),
        },
        error: /node_modules\/x: it resolves outside/,
      },
      {
        files: { 'package-lock.json': lockfile('http://169.254.169.254/x.tgz') },
        error: /node_modules\/x: it resolves outside/,
      },
      {
        files: {
          'package-lock.json': lockfile('https://registry.npmjs.org/x/-/x-1.0.0.tgz'),
          '.npmrc': 'registry=http://169.254.169.254/',
        },
        error: /refuses a project .npmrc/,
      },
    ];
    for (const { files, error } of cases) {
      const workspace = await temporaryWorkspace();
      for (const [name, content] of Object.entries(files)) {
        await writeFile(path.join(workspace, name), content);
      }
      await assert.rejects(() => assertLockedNpmTree(workspace), error);
    }
  });
});

describe('readPinnedCheckPolicy', () => {
  test('reads the owner policy from the pinned base, not from the candidate', async () => {
    const repository = await temporaryWorkspace();
    const git = (...args: string[]) => {
      const result = spawnSync('git', ['-C', repository, ...args], { encoding: 'utf8' });
      assert.equal(result.status, 0, result.stderr);
      return result.stdout.trim();
    };
    const writePolicy = async (policy: unknown) => {
      await mkdir(path.join(repository, '.flowly'), { recursive: true });
      await writeFile(path.join(repository, '.flowly/checks.json'), JSON.stringify(policy));
      git('add', '.');
      git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'policy');
    };
    git('init', '-q', '-b', 'main');
    await writePolicy({ version: 1, mandatory: ['npm test'], definitions: ['package.json'] });
    const baseSha = git('rev-parse', 'HEAD');
    git('checkout', '-qb', 'factory/1-candidate');
    await writePolicy({ version: 1, mandatory: [] });
    const workspace = { id: 'w', path: repository, branch: 'factory/1-candidate', baseRef: 'main' };

    const policy = await readPinnedCheckPolicy(workspace);

    assert.equal(policy.baseSha, baseSha);
    assert.deepEqual(policy.mandatory, ['npm test']);
    assert.deepEqual(policy.definitions, ['package.json']);
    assert.match(policy.digest, /^sha256:[0-9a-f]{64}$/);

    git('checkout', '-q', 'main');
    await writePolicy({ version: 1, mandatory: ['npm test'], definitions: ['../outside'] });
    await assert.rejects(readPinnedCheckPolicy(workspace), /definitions\.0: must be a path inside/);
  });
});

/** A sleep command that no other test run on the machine shares, so process counts stay exact. */
function uniqueSleep(): string {
  return `sleep ${100_000 + randomInt(900_000)}`;
}

function processesMatching(token: string): number {
  let count = 0;
  for (const pid of readdirSync('/proc').filter((name) => /^\d+$/.test(name))) {
    try {
      if (readFileSync(`/proc/${pid}/cmdline`, 'utf8').replaceAll('\0', ' ').trim() === token) {
        count += 1;
      }
    } catch {
      // The process exited while it was listed.
    }
  }
  return count;
}

async function waitFor(condition: () => boolean): Promise<void> {
  for (let tries = 0; tries < 100 && !condition(); tries += 1) await delay(100);
  assert.ok(condition(), 'condition was not met within 10 seconds');
}

async function waitForNoProcess(token: string): Promise<void> {
  await waitFor(() => processesMatching(token) === 0);
}
