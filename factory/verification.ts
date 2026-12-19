import { spawn } from 'node:child_process';
import type { NetworkCapability } from './capabilities.ts';

const DEFAULT_TIMEOUT_MS = 10 * 60_000;
const DEFAULT_MAX_OUTPUT_BYTES = 64 * 1024;
const MAX_COMMANDS = 20;
const MAX_COMMAND_LENGTH = 1_000;

export type VerificationCommandResult = {
  command: string;
  exitCode: number;
  stdout: string;
  stderr: string;
  durationMs: number;
  timedOut: boolean;
};

export type FactoryVerificationOptions = {
  timeoutMs?: number;
  maxOutputBytes?: number;
  env?: NodeJS.ProcessEnv;
};

/** Executes planner-selected repository checks sequentially in the isolated clone. */
export class FactoryVerificationRunner {
  private readonly timeoutMs: number;
  private readonly maxOutputBytes: number;
  private readonly env: NodeJS.ProcessEnv;
  readonly environment: string;

  constructor(options: FactoryVerificationOptions = {}) {
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.maxOutputBytes = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
    if (!Number.isInteger(this.timeoutMs) || this.timeoutMs < 1) {
      throw new Error('Factory verification timeout must be a positive integer.');
    }
    if (!Number.isInteger(this.maxOutputBytes) || this.maxOutputBytes < 1) {
      throw new Error('Factory verification output limit must be a positive integer.');
    }
    this.env = options.env ?? safeEnvironment();
    this.environment = JSON.stringify({
      backend: 'host',
      node: process.version,
      platform: `${process.platform}-${process.arch}`,
      timeoutMs: this.timeoutMs,
      maxOutputBytes: this.maxOutputBytes,
    });
  }

  async run(
    commands: string[],
    workspacePath: string,
    options?: { network: NetworkCapability },
  ): Promise<VerificationCommandResult[]> {
    assertVerificationCommands(commands);
    if (options?.network.mode === 'deny' && process.platform !== 'linux') {
      throw new Error('Denied-network factory verification requires Linux network namespaces.');
    }
    const results: VerificationCommandResult[] = [];
    for (const command of commands) {
      results.push(await this.runCommand(command, workspacePath, options?.network));
    }
    return results;
  }

  private runCommand(
    command: string,
    cwd: string,
    network: NetworkCapability | undefined,
  ): Promise<VerificationCommandResult> {
    const deny = network?.mode === 'deny';
    const executable = deny ? '/usr/bin/sudo' : '/bin/sh';
    const arguments_ = deny
      ? [
          '--non-interactive',
          '/usr/bin/unshare',
          '--net',
          '--setuid',
          String(process.getuid?.() ?? 65_534),
          '--setgid',
          String(process.getgid?.() ?? 65_534),
          '/usr/bin/setpriv',
          '--no-new-privs',
          '/bin/sh',
          '-c',
          command,
        ]
      : ['-c', command];
    return runBoundedProcess(command, executable, arguments_, {
      cwd,
      env: this.env,
      timeoutMs: this.timeoutMs,
      maxOutputBytes: this.maxOutputBytes,
    });
  }
}

export type BoundedProcessOptions = {
  cwd: string;
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
  maxOutputBytes: number;
};

/**
 * Runs one process in its own process group, bounds its captured output, and
 * kills the whole group when it exceeds its timeout.
 */
export function runBoundedProcess(
  command: string,
  executable: string,
  arguments_: string[],
  options: BoundedProcessOptions,
): Promise<VerificationCommandResult> {
  return new Promise((resolve, reject) => {
    const startedAt = Date.now();
    const child = spawn(executable, arguments_, {
      cwd: options.cwd,
      detached: true,
      env: options.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const stdout = createBoundedOutput(options.maxOutputBytes);
    const stderr = createBoundedOutput(options.maxOutputBytes);
    let timedOut = false;
    child.stdout.on('data', (chunk: Buffer) => stdout.append(chunk));
    child.stderr.on('data', (chunk: Buffer) => stderr.append(chunk));
    child.once('error', reject);
    const timer = setTimeout(() => {
      timedOut = true;
      terminateProcessGroup(child.pid);
    }, options.timeoutMs);
    child.once('close', (code) => {
      clearTimeout(timer);
      resolve({
        command,
        exitCode: timedOut ? 124 : (code ?? 1),
        stdout: stdout.toString(),
        stderr: stderr.toString(),
        durationMs: Date.now() - startedAt,
        timedOut,
      });
    });
  });
}

/** Shared plan-command bounds for every verification backend. */
export function assertVerificationCommands(commands: string[]): void {
  if (commands.length === 0 || commands.length > MAX_COMMANDS) {
    throw new Error(
      `Factory plans must contain between 1 and ${MAX_COMMANDS} verification commands.`,
    );
  }
  for (const command of commands) assertCommand(command);
}

function assertCommand(command: string): void {
  if (!command.trim() || command.length > MAX_COMMAND_LENGTH || command.includes('\0')) {
    throw new Error('Factory verification command is empty or exceeds its allowed size.');
  }
}

/**
 * Keeps at most `limit` bytes of a stream: its first quarter, then a marker
 * that counts the omitted bytes, then its end. Test runners and compilers
 * print the failure summary last, so the end must survive (#249). A limit
 * under 256 bytes has no room for a useful head and keeps no head; when the
 * marker does not fit either, only the end is kept.
 */
export function createBoundedOutput(limit: number): {
  append(chunk: Buffer): void;
  toString(): string;
} {
  const headLimit = limit < 256 ? 0 : Math.floor(limit / 4);
  let head = Buffer.alloc(0);
  let tail = Buffer.alloc(0);
  let total = 0;
  return {
    append(chunk) {
      total += chunk.length;
      const take = Math.max(0, headLimit - head.length);
      if (take) head = Buffer.concat([head, chunk.subarray(0, take)]);
      const rest = chunk.subarray(take);
      if (rest.length) tail = Buffer.concat([tail, rest]).subarray(-(limit - headLimit));
    },
    toString() {
      if (total === head.length + tail.length) return Buffer.concat([head, tail]).toString('utf8');
      // Sized for `total` digits, which is at least the omitted count, so the result fits.
      const markerBytes = Buffer.byteLength(`\n[... ${total} bytes omitted ...]\n`);
      const room = limit - head.length - markerBytes;
      if (room < 1) return withoutLeadingFragment(tail).toString('utf8');
      const keptHead = withoutTrailingFragment(head);
      const keptTail = withoutLeadingFragment(tail.subarray(-Math.min(tail.length, room)));
      const omitted = total - keptHead.length - keptTail.length;
      return `${keptHead.toString('utf8')}\n[... ${omitted} bytes omitted ...]\n${keptTail.toString('utf8')}`;
    },
  };
}

// A cut can split a UTF-8 character. Decoding the fragment adds U+FFFD bytes,
// which could push the output over its limit, so the cuts drop fragments.

function withoutLeadingFragment(bytes: Buffer): Buffer {
  let start = 0;
  while (start < Math.min(3, bytes.length) && (bytes[start] & 0xc0) === 0x80) start++;
  return bytes.subarray(start);
}

function withoutTrailingFragment(bytes: Buffer): Buffer {
  for (let index = bytes.length - 1; index >= Math.max(0, bytes.length - 4); index--) {
    const byte = bytes[index];
    if ((byte & 0xc0) === 0x80) continue;
    const length = byte >= 0xf0 ? 4 : byte >= 0xe0 ? 3 : byte >= 0xc0 ? 2 : 1;
    return index + length > bytes.length ? bytes.subarray(0, index) : bytes;
  }
  return bytes;
}

function terminateProcessGroup(pid: number | undefined): void {
  if (pid === undefined) return;
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    // The process may have exited between the timeout and signal delivery.
  }
}

function safeEnvironment(): NodeJS.ProcessEnv {
  return {
    CI: 'true',
    HOME: process.env.HOME,
    LANG: process.env.LANG,
    PATH: process.env.PATH,
    TMPDIR: process.env.TMPDIR,
  };
}
