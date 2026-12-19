import { execFile } from 'node:child_process';
import { access, readFile, realpath } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { verifyInCandidateCopy } from './candidate-copy.ts';
import type { FactoryVerifier } from './implementation.ts';
import {
  assertVerificationCommands,
  FactoryVerificationRunner,
  runBoundedProcess,
  type VerificationCommandResult,
} from './verification.ts';

const execFileAsync = promisify(execFile);

/** Where the candidate tree appears inside the sandbox. */
const SANDBOX_WORKDIR = '/workspace';
const SANDBOX_HOME = '/tmp/home';
const NPM_REGISTRY = 'https://registry.npmjs.org/';
/** Host `/etc` entries that tools need for users, libraries, time zones, and TLS. */
const ETC_FILES = `alternatives group hosts ld.so.cache ld.so.conf ld.so.conf.d
  localtime nsswitch.conf passwd resolv.conf ssl`.split(/\s+/);

export const FACTORY_VERIFIERS = ['host', 'sandbox'] as const;
export type FactoryVerifierBackend = (typeof FACTORY_VERIFIERS)[number];

/** Select the verifier backend. An unknown value fails; there is no silent fallback. */
export function parseFactoryVerifier(
  env: Record<string, string | undefined>,
): FactoryVerifierBackend {
  const value = env.FLOWLY_VERIFIER;
  if (value === undefined || value === '') return 'host';
  if ((FACTORY_VERIFIERS as readonly string[]).includes(value)) {
    return value as FactoryVerifierBackend;
  }
  throw new Error(
    `FLOWLY_VERIFIER must be one of ${FACTORY_VERIFIERS.join(', ')}; got "${value}".`,
  );
}

/**
 * The native verifier that `FLOWLY_VERIFIER` selects, run on a copy of the
 * committed tree without `.git` (ADR 0017). Factory runs and the owner-checks
 * script (ADR 0027) share it, so both verify the same way.
 */
export function createNativeFactoryVerifier(
  env: Record<string, string | undefined>,
): FactoryVerifier {
  return verifyInCandidateCopy(
    parseFactoryVerifier(env) === 'sandbox'
      ? createSandboxFactoryVerifier(env)
      : new FactoryVerificationRunner(),
  );
}

/**
 * Build the sandbox verifier from `FLOWLY_VERIFIER_PREPARE` and
 * `FLOWLY_VERIFIER_PREPARE_ENV`, a comma-separated list of orchestrator
 * variables that only the preparation step receives. An explicit list keeps
 * variables that npm itself sets, such as host cache paths, out of the sandbox.
 */
export function createSandboxFactoryVerifier(
  env: Record<string, string | undefined>,
): SandboxFactoryVerifier {
  const prepare = env.FLOWLY_VERIFIER_PREPARE;
  if (prepare !== undefined && prepare !== '' && prepare !== 'npm-ci') {
    throw new Error(`FLOWLY_VERIFIER_PREPARE must be npm-ci or empty; got "${prepare}".`);
  }
  const preparationEnv: Record<string, string> = {};
  for (const name of (env.FLOWLY_VERIFIER_PREPARE_ENV ?? '').split(',').map((n) => n.trim())) {
    if (!name) continue;
    const value = env[name];
    if (value === undefined) throw new Error(`FLOWLY_VERIFIER_PREPARE_ENV names unset ${name}.`);
    preparationEnv[name] = value;
  }
  return new SandboxFactoryVerifier({ prepare: prepare ? 'npm-ci' : undefined, preparationEnv });
}

export type SandboxLimits = {
  timeoutMs: number;
  maxOutputBytes: number;
  maxProcesses: number;
  maxOpenFiles: number;
  maxFileBytes: number;
  maxMemoryBytes: number;
};

const DEFAULT_SANDBOX_LIMITS: SandboxLimits = {
  timeoutMs: 10 * 60_000,
  maxOutputBytes: 64 * 1024,
  maxProcesses: 512,
  maxOpenFiles: 1024,
  maxFileBytes: 1024 ** 3,
  maxMemoryBytes: 8 * 1024 ** 3,
};

export type SandboxVerifierOptions = {
  limits?: Partial<SandboxLimits>;
  /**
   * `npm-ci` installs the locked dependencies in a separate step before the
   * checks. Only that step gets the network and `preparationEnv`.
   */
  prepare?: 'npm-ci';
  /** Registry credentials and settings for the preparation step only. */
  preparationEnv?: Record<string, string>;
  bwrapPath?: string;
};

/**
 * Runs plan checks in a disposable bubblewrap sandbox on Linux (ADR 0014).
 * Each command gets new user, PID, network, IPC, and UTS namespaces, a private
 * HOME and /tmp, read-only system directories, and only the candidate tree
 * mounted, with its `.git` read-only. No host HOME, credentials, or sockets
 * are mounted. Missing isolation support fails closed; it never falls back to
 * host execution.
 */
export class SandboxFactoryVerifier implements FactoryVerifier {
  private readonly limits: SandboxLimits;
  private readonly bwrapPath: string;
  readonly environment: string;

  constructor(private readonly options: SandboxVerifierOptions = {}) {
    this.limits = { ...DEFAULT_SANDBOX_LIMITS, ...options.limits };
    for (const [name, value] of Object.entries(this.limits)) {
      if (!Number.isInteger(value) || value < 1) {
        throw new Error(`Sandbox verification limit ${name} must be a positive integer.`);
      }
    }
    this.bwrapPath = options.bwrapPath ?? 'bwrap';
    // Variable names only: preparation credentials must not enter persisted evidence.
    this.environment = JSON.stringify({
      backend: 'sandbox',
      node: process.version,
      platform: `${process.platform}-${process.arch}`,
      prepare: options.prepare ?? null,
      preparationEnv: Object.keys(options.preparationEnv ?? {}).sort(),
      limits: this.limits,
    });
  }

  async run(commands: string[], workspacePath: string): Promise<VerificationCommandResult[]> {
    assertVerificationCommands(commands);
    const workspace = await realpath(workspacePath);
    const runtimePrefix = await nodeRuntimePrefix();
    await this.assertSandboxAvailable(workspace, runtimePrefix);
    const results: VerificationCommandResult[] = [];
    if (this.options.prepare === 'npm-ci') {
      const preparation = await this.prepareNpm(workspace, runtimePrefix);
      results.push(preparation);
      if (preparation.exitCode !== 0) return results;
    }
    for (const command of commands) {
      results.push(await this.execute(command, workspace, runtimePrefix, { network: false }));
    }
    return results;
  }

  /**
   * Install exactly the lockfile with lifecycle scripts off, so no candidate
   * code runs while the network and registry credentials are present.
   */
  private async prepareNpm(
    workspace: string,
    runtimePrefix: string,
  ): Promise<VerificationCommandResult> {
    await assertLockedNpmTree(workspace);
    return this.execute(
      `npm ci --ignore-scripts --no-audit --no-fund --registry=${NPM_REGISTRY}`,
      workspace,
      runtimePrefix,
      { network: true, env: { ...this.options.preparationEnv, npm_config_ignore_scripts: 'true' } },
    );
  }

  private execute(
    command: string,
    workspace: string,
    runtimePrefix: string,
    mode: { network: boolean; env?: Record<string, string> },
  ): Promise<VerificationCommandResult> {
    return runBoundedProcess(
      command,
      this.bwrapPath,
      [
        ...sandboxArguments(workspace, runtimePrefix, mode.network),
        ...limitArguments(this.limits),
        '/bin/sh',
        '-c',
        command,
      ],
      {
        cwd: '/',
        env: { ...sandboxEnvironment(runtimePrefix), ...mode.env },
        timeoutMs: this.limits.timeoutMs,
        maxOutputBytes: this.limits.maxOutputBytes,
      },
    );
  }

  private async assertSandboxAvailable(workspace: string, runtimePrefix: string): Promise<void> {
    const remedy =
      'Install bubblewrap 0.8 or later and util-linux, and allow unprivileged user namespaces, or unset FLOWLY_VERIFIER. Flowly does not fall back to host execution.';
    if (process.platform !== 'linux') {
      throw new Error(`Sandbox factory verification requires Linux. ${remedy}`);
    }
    try {
      await execFileAsync(
        this.bwrapPath,
        [
          ...sandboxArguments(workspace, runtimePrefix, false),
          ...limitArguments(this.limits),
          '/bin/true',
        ],
        { env: sandboxEnvironment(runtimePrefix), timeout: 30_000 },
      );
    } catch (error) {
      const detail = (error as { stderr?: string }).stderr?.trim() || (error as Error).message;
      throw new Error(`Sandbox factory verification is unavailable: ${detail}. ${remedy}`);
    }
  }
}

/** The Node install that runs Flowly, mounted read-only so checks can run `node` and `npm`. */
async function nodeRuntimePrefix(): Promise<string> {
  const prefix = path.dirname(path.dirname(await realpath(process.execPath)));
  if (!path.relative(prefix, os.homedir()).startsWith('..')) {
    throw new Error(
      `Sandbox factory verification will not mount the Node install at ${prefix}: it contains the host HOME (${os.homedir()}). Use a Node install whose prefix does not contain HOME.`,
    );
  }
  return prefix;
}

function sandboxArguments(workspace: string, runtimePrefix: string, network: boolean): string[] {
  const readOnly = (source: string, target = source) => ['--ro-bind-try', source, target];
  return [
    '--unshare-all',
    '--unshare-user',
    ...(network ? ['--share-net'] : []),
    '--disable-userns',
    '--die-with-parent',
    '--new-session',
    '--cap-drop',
    'ALL',
    ...['/usr', '/bin', '/sbin', '/lib', '/lib64', '/lib32'].flatMap((dir) => readOnly(dir)),
    ...ETC_FILES.flatMap((name) => readOnly(`/etc/${name}`)),
    ...readOnly(runtimePrefix),
    '--proc',
    '/proc',
    '--dev',
    '/dev',
    '--tmpfs',
    '/tmp',
    '--dir',
    SANDBOX_HOME,
    '--bind',
    workspace,
    SANDBOX_WORKDIR,
    // The factory passes a copy without .git (ADR 0017); a direct caller's .git stays read-only.
    ...readOnly(path.join(workspace, '.git'), `${SANDBOX_WORKDIR}/.git`),
    '--chdir',
    SANDBOX_WORKDIR,
  ];
}

function sandboxEnvironment(runtimePrefix: string): NodeJS.ProcessEnv {
  return {
    CI: 'true',
    HOME: SANDBOX_HOME,
    LANG: 'C.UTF-8',
    PATH: `${runtimePrefix}/bin:/usr/local/bin:/usr/bin:/bin`,
    TMPDIR: '/tmp',
  };
}

/** util-linux `prlimit` sets the same limits on every distribution, unlike shell `ulimit` flags. */
function limitArguments(limits: SandboxLimits): string[] {
  return [
    'prlimit',
    '--core=0',
    `--nproc=${limits.maxProcesses}`,
    `--nofile=${limits.maxOpenFiles}`,
    `--fsize=${limits.maxFileBytes}`,
    `--data=${limits.maxMemoryBytes}`,
    '--',
  ];
}

/**
 * The candidate controls the tree, so preparation refuses project npm config
 * and any lockfile entry that resolves outside the public registry.
 */
export async function assertLockedNpmTree(workspace: string): Promise<void> {
  const lockfile = path.join(workspace, 'package-lock.json');
  const content = await readFile(lockfile, 'utf8').catch(() => undefined);
  if (content === undefined) {
    throw new Error('npm-ci preparation needs a package-lock.json in the candidate tree.');
  }
  if (
    await access(path.join(workspace, '.npmrc')).then(
      () => true,
      () => false,
    )
  ) {
    throw new Error('npm-ci preparation refuses a project .npmrc; pass settings by environment.');
  }
  const lock = JSON.parse(content) as {
    lockfileVersion?: number;
    packages?: Record<string, { resolved?: string; link?: boolean }>;
  };
  // Only v2 and v3 lockfiles list every package with its resolved URL in `packages`.
  if ((lock.lockfileVersion !== 2 && lock.lockfileVersion !== 3) || !isRecord(lock.packages)) {
    throw new Error(
      'npm-ci preparation needs a lockfileVersion 2 or 3 package-lock.json with a packages map.',
    );
  }
  for (const [name, entry] of Object.entries(lock.packages)) {
    if (entry.link && entry.resolved && isInTreePath(entry.resolved)) continue;
    if (entry.resolved && !entry.resolved.startsWith(NPM_REGISTRY)) {
      throw new Error(`npm-ci preparation refuses ${name}: it resolves outside ${NPM_REGISTRY}.`);
    }
  }
}

/** npm workspace links point at a folder of the same tree and need no network. */
function isInTreePath(resolved: string): boolean {
  return (
    !resolved.includes(':') && !path.isAbsolute(resolved) && !resolved.split('/').includes('..')
  );
}

function isRecord(value: unknown): value is Record<string, { resolved?: string; link?: boolean }> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
