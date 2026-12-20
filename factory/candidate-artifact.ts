import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import * as v from 'valibot';

/** Larger candidates are not saved; a factory change of this size is not a bounded task. */
export const MAX_CANDIDATE_ARTIFACT_BYTES = 16 * 1024 * 1024;

const DIGEST = /^sha256:[a-f0-9]{64}$/;
const SHA = /^[a-f0-9]{40}$/;

/**
 * Identity of a saved candidate (ADR 0034): a Git bundle of `baseSha..candidateSha`,
 * addressed by the sha256 of its bytes. The run and the workspace record keep
 * it, so a second worker can restore the exact candidate after the clone is lost.
 */
export type CandidateArtifact = {
  digest: string;
  sizeBytes: number;
  repositoryId: string;
  /** The workspace that produced the candidate; only it may restore the artifact. */
  workspaceId: string;
  baseRef: string;
  baseSha: string;
  candidateSha: string;
};

export const candidateArtifactSchema = v.object({
  digest: v.pipe(v.string(), v.regex(DIGEST)),
  sizeBytes: v.pipe(v.number(), v.integer(), v.minValue(1)),
  repositoryId: v.pipe(v.string(), v.minLength(1)),
  workspaceId: v.pipe(v.string(), v.minLength(1)),
  baseRef: v.pipe(v.string(), v.minLength(1)),
  baseSha: v.pipe(v.string(), v.regex(SHA)),
  candidateSha: v.pipe(v.string(), v.regex(SHA)),
});

/** The candidate cannot be restored as recorded; the run must not use another tree. */
export class CandidateRestoreError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CandidateRestoreError';
  }
}

/** Content-addressed bundle bytes. `get` returns only bytes that match the digest. */
export type CandidateArtifactStore = {
  put(bundle: Buffer): Promise<string>;
  get(digest: string): Promise<Buffer>;
  /** Idempotent: removing a missing artifact succeeds. */
  remove(digest: string): Promise<void>;
};

export function candidateDigest(bundle: Buffer): string {
  return `sha256:${createHash('sha256').update(bundle).digest('hex')}`;
}

/** One file per digest in a directory that every worker of the repository can read. */
export class FileCandidateArtifactStore implements CandidateArtifactStore {
  constructor(
    private readonly directory: string,
    private readonly maxBytes = MAX_CANDIDATE_ARTIFACT_BYTES,
  ) {}

  async put(bundle: Buffer): Promise<string> {
    if (bundle.length > this.maxBytes) {
      throw new Error(
        `Candidate artifact is ${bundle.length} bytes; the limit is ${this.maxBytes}.`,
      );
    }
    const digest = candidateDigest(bundle);
    await mkdir(this.directory, { recursive: true });
    // Same digest, same bytes: a concurrent put of the same candidate replaces it harmlessly.
    const temporaryPath = path.join(this.directory, `.${randomUUID()}.tmp`);
    try {
      await writeFile(temporaryPath, bundle);
      await rename(temporaryPath, this.filePath(digest));
    } catch (error) {
      await rm(temporaryPath, { force: true });
      throw error;
    }
    return digest;
  }

  async get(digest: string): Promise<Buffer> {
    let bundle: Buffer;
    try {
      bundle = await readFile(this.filePath(digest));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        throw new CandidateRestoreError(`Candidate artifact ${digest} is missing.`);
      }
      throw error;
    }
    if (bundle.length > this.maxBytes || candidateDigest(bundle) !== digest) {
      throw new CandidateRestoreError(`Candidate artifact ${digest} is corrupt.`);
    }
    return bundle;
  }

  async remove(digest: string): Promise<void> {
    await rm(this.filePath(digest), { force: true });
  }

  private filePath(digest: string): string {
    if (!DIGEST.test(digest)) throw new CandidateRestoreError(`Invalid artifact digest ${digest}.`);
    return path.join(this.directory, `${digest.slice('sha256:'.length)}.bundle`);
  }
}
