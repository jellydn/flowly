import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { runTrustedGit } from './git.ts';
import type { FactoryVerifier } from './implementation.ts';

/**
 * Run candidate work on a copy of the clone's committed tree that has no Git
 * metadata. Trusted Git writes the copy through a temporary index, so the
 * clone's own index and `.git` directory never enter a writable candidate
 * root. The copy is deleted afterwards, also on failure. A SIGKILL or crash
 * skips that cleanup; the copy then stays in the OS temp directory, which the
 * OS clears. It holds only the committed tree: no Git metadata or credentials.
 */
export async function withCandidateCopy<T>(
  workspacePath: string,
  work: (copyPath: string) => Promise<T>,
): Promise<T> {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'flowly-candidate-'));
  try {
    const copyPath = path.join(directory, 'tree');
    await mkdir(copyPath);
    const env = { GIT_INDEX_FILE: path.join(directory, 'index') };
    await runTrustedGit(['read-tree', 'HEAD'], workspacePath, env);
    await runTrustedGit(['checkout-index', '--all', `--prefix=${copyPath}/`], workspacePath, env);
    return await work(copyPath);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

/**
 * Native verification runs candidate code. It gets a metadata-free copy of
 * the committed tree, so it cannot change the clone that trusted Git commits
 * and pushes from.
 */
export function verifyInCandidateCopy(verifier: FactoryVerifier): FactoryVerifier {
  return {
    run: (commands, workspacePath, options) =>
      withCandidateCopy(workspacePath, (copyPath) => verifier.run(commands, copyPath, options)),
    environment: verifier.environment,
  };
}
