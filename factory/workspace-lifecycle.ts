import { realpath, rm } from 'node:fs/promises';
import path from 'node:path';
import {
  candidateDigest,
  CandidateRestoreError,
  type CandidateArtifact,
  type CandidateArtifactStore,
} from './candidate-artifact.ts';
import { resolveStageCapabilities } from './capabilities.ts';
import { assertWorkspacePath } from './capability-guard.ts';
import { assertFactoryBranch, type FactoryGitWorkspace } from './git.ts';
import type { FactoryGitMutator } from './implementation.ts';
import {
  FACTORY_WORKSPACE_STATES,
  type FactoryWorkspace,
  type FactoryWorkspaceState,
  type FactoryWorkspaceStore,
} from './workspace-store.ts';

export { FACTORY_WORKSPACE_STATES, type FactoryWorkspace, type FactoryWorkspaceState };

const ACTIVE_STATES = new Set<FactoryWorkspaceState>([
  'requested',
  'allocated',
  'hydrated',
  'active',
  'suspended',
]);

const TERMINAL_STATES = new Set<FactoryWorkspaceState>([
  'completed',
  'failed',
  'cancelled',
  'retained-for-debugging',
]);

export type FactoryWorkspaceRetentionPolicy = {
  completedMs: number;
  failedMs: number;
  cancelledMs: number;
  debugMs: number;
};

export const DEFAULT_WORKSPACE_RETENTION: FactoryWorkspaceRetentionPolicy = {
  completedMs: 60 * 60_000,
  failedMs: 24 * 60 * 60_000,
  cancelledMs: 60 * 60_000,
  debugMs: 7 * 24 * 60 * 60_000,
};

export type FactoryWorkspaceEventType =
  | 'workspace.allocated'
  | 'workspace.hydrated'
  | 'workspace.activated'
  | 'workspace.suspended'
  | 'workspace.resumed'
  | 'workspace.completed'
  | 'workspace.failed'
  | 'workspace.cancelled'
  | 'workspace.retained'
  | 'workspace.cleaned';

export type FactoryWorkspaceEvent = {
  type: FactoryWorkspaceEventType;
  workspaceId: string;
  runId: string;
  timestamp: number;
  summary: string;
  metadata: Record<string, unknown>;
};

export type FactoryWorkspaceEventSink = {
  emit(event: FactoryWorkspaceEvent): Promise<void>;
};

export type FactoryWorkspaceGit = FactoryGitMutator & {
  resolveSha?(workspace: FactoryGitWorkspace, rev?: string): Promise<string>;
  bundleCandidate?(
    workspace: FactoryGitWorkspace,
    baseSha: string,
    candidateSha: string,
  ): Promise<Buffer>;
  applyCandidateBundle?(
    workspace: FactoryGitWorkspace,
    bundle: Buffer,
    candidate: { baseSha: string; candidateSha: string },
  ): Promise<void>;
};

export type FactoryWorkspaceManagerOptions = {
  git: FactoryWorkspaceGit;
  store: FactoryWorkspaceStore;
  /** Where candidates are saved for restore on another worker (ADR 0034); off when absent. */
  artifacts?: CandidateArtifactStore;
  workspaceRoot: string;
  repositoryId: string;
  retention?: FactoryWorkspaceRetentionPolicy;
  events?: FactoryWorkspaceEventSink;
  now?: () => number;
  removePath?: (directory: string) => Promise<void>;
};

/** A process with an older lease attempt tried to use a workspace a newer attempt owns. */
export class FactoryWorkspaceFencedError extends Error {
  constructor(id: string, fence: number, current: number) {
    super(`Factory workspace ${id} is fenced at attempt ${current}; attempt ${fence} is stale.`);
    this.name = 'FactoryWorkspaceFencedError';
  }
}

/** The base ref of a recorded workspace no longer resolves to its recorded base SHA. */
export class FactoryWorkspaceBaseMovedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FactoryWorkspaceBaseMovedError';
  }
}

export function workspaceIdFor(runId: string, attempt: number): string {
  return attempt <= 1 ? runId : `${runId}-a${attempt}`;
}

/**
 * Trusted allocation and GC boundary for isolated factory clones. Writable
 * workspaces are created only here, owned by exactly one run/attempt, and
 * revalidated before mutation.
 */
export class FactoryWorkspaceManager implements FactoryGitMutator {
  private readonly git: FactoryWorkspaceGit;
  private readonly store: FactoryWorkspaceStore;
  private readonly artifacts?: CandidateArtifactStore;
  private readonly workspaceRoot: string;
  private readonly repositoryId: string;
  private readonly retention: FactoryWorkspaceRetentionPolicy;
  private readonly events: FactoryWorkspaceEventSink;
  private readonly now: () => number;
  private readonly removePath: (directory: string) => Promise<void>;
  private readonly allocations = new Map<string, Promise<FactoryWorkspace>>();

  constructor(options: FactoryWorkspaceManagerOptions) {
    this.git = options.git;
    this.store = options.store;
    this.artifacts = options.artifacts;
    this.workspaceRoot = options.workspaceRoot;
    this.repositoryId = options.repositoryId;
    this.retention = options.retention ?? DEFAULT_WORKSPACE_RETENTION;
    this.events = options.events ?? { async emit() {} };
    this.now = options.now ?? Date.now;
    this.removePath =
      options.removePath ?? ((directory) => rm(directory, { recursive: true, force: true }));
  }

  async createWorkspace(
    id: string,
    branch: string,
    baseRef?: string,
    fence?: number,
  ): Promise<FactoryGitWorkspace> {
    const record = await this.allocate({
      runId: id,
      attempt: 1,
      branch,
      baseRef: baseRef ?? 'origin/main',
      fence,
    });
    return this.toGitWorkspace(record);
  }

  async commit(
    workspace: FactoryGitWorkspace,
    message: string,
  ): Promise<{ commitSha: string; changedFiles: string[] }> {
    await this.assertUsable(workspace);
    const commit = await this.git.commit(workspace, message);
    await this.updateHead(workspace.id, commit.commitSha);
    return commit;
  }

  async push(workspace: FactoryGitWorkspace, commitSha: string): Promise<void> {
    await this.assertUsable(workspace);
    await this.git.push(workspace, commitSha);
  }

  async isPristine(workspace: FactoryGitWorkspace, commitSha: string): Promise<boolean> {
    await this.assertUsable(workspace);
    return this.git.isPristine(workspace, commitSha);
  }

  async remoteBranchSha(workspace: FactoryGitWorkspace): Promise<string | null> {
    await this.assertUsable(workspace);
    return this.git.remoteBranchSha(workspace);
  }

  /**
   * Save the committed candidate as a digest-addressed bundle (ADR 0034).
   * Returns undefined when no artifact store is configured.
   */
  async saveCandidate(
    workspace: FactoryGitWorkspace,
    candidateSha: string,
    fence?: number,
  ): Promise<CandidateArtifact | undefined> {
    if (!this.artifacts || !this.git.bundleCandidate) return undefined;
    const current = await this.require(workspace.id);
    assertFence(current, fence);
    await this.assertUsable(workspace, current);
    const bundle = await this.git.bundleCandidate(workspace, current.baseSha, candidateSha);
    const artifact: CandidateArtifact = {
      digest: candidateDigest(bundle),
      sizeBytes: bundle.length,
      repositoryId: this.repositoryId,
      workspaceId: current.id,
      baseRef: current.baseRef,
      baseSha: current.baseSha,
      candidateSha,
    };
    await this.update(workspace.id, fence, (latest) => ({
      ...latest,
      headSha: candidateSha,
      artifact,
    }));
    // Recorded first, so GC knows the bundle even when this process stops here.
    await this.artifacts.put(bundle);
    return artifact;
  }

  /**
   * Make the workspace hold the saved candidate. A clone that still has it is
   * left as is; a fresh clone at the recorded base gets it from the artifact.
   * Another workspace's artifact, a moved base, a stale fence, and a missing or
   * corrupt artifact fail before any file of the candidate is written.
   */
  async restoreCandidate(
    workspace: FactoryGitWorkspace,
    artifact: CandidateArtifact,
    fence?: number,
  ): Promise<void> {
    if (artifact.workspaceId !== workspace.id || artifact.repositoryId !== this.repositoryId) {
      throw new CandidateRestoreError(
        `Candidate artifact ${artifact.digest} belongs to ${artifact.repositoryId} workspace ${artifact.workspaceId}, not ${workspace.id}.`,
      );
    }
    if (artifact.baseRef !== workspace.baseRef) {
      throw new CandidateRestoreError(
        `Candidate artifact ${artifact.digest} is based on ${artifact.baseRef}, but the workspace is on ${workspace.baseRef}.`,
      );
    }
    const current = await this.require(workspace.id);
    assertFence(current, fence);
    await this.assertUsable(workspace, current);
    if (!this.git.resolveSha) throw new Error('Candidate restore needs Git SHA resolution.');
    if ((await this.git.resolveSha(workspace, 'HEAD')) === artifact.candidateSha) return;
    const baseSha = await this.git.resolveSha(workspace, artifact.baseRef);
    if (baseSha !== artifact.baseSha) {
      throw new CandidateRestoreError(
        `Base ${artifact.baseRef} moved from ${artifact.baseSha} to ${baseSha}; refusing to restore candidate ${artifact.candidateSha}.`,
      );
    }
    if (!this.artifacts || !this.git.applyCandidateBundle) {
      throw new CandidateRestoreError(
        `Workspace ${workspace.id} lost candidate ${artifact.candidateSha}, and no artifact store is configured.`,
      );
    }
    const bundle = await this.artifacts.get(artifact.digest);
    await this.git.applyCandidateBundle(workspace, bundle, artifact);
    const restored = await this.update(workspace.id, fence, (latest) => ({
      ...latest,
      headSha: artifact.candidateSha,
      artifact,
    }));
    await this.emit(
      'workspace.resumed',
      restored,
      `Candidate ${artifact.candidateSha} restored from ${artifact.digest}.`,
    );
  }

  async complete(id: string, fence?: number): Promise<void> {
    await this.finish(id, 'completed', this.retention.completedMs, 'workspace.completed', fence);
  }

  async fail(id: string, fence?: number): Promise<void> {
    await this.finish(id, 'failed', this.retention.failedMs, 'workspace.failed', fence);
  }

  async cancel(id: string, fence?: number): Promise<void> {
    await this.finish(id, 'cancelled', this.retention.cancelledMs, 'workspace.cancelled', fence);
  }

  async suspend(id: string, fence?: number): Promise<FactoryWorkspace> {
    const current = await this.require(id);
    assertFence(current, fence);
    this.assertNotCleaning(current);
    if (current.state === 'suspended') return current;
    this.assertTransition(current, ['allocated', 'hydrated', 'active']);
    const next = await this.save({
      ...current,
      state: 'suspended',
      lastUsedAt: this.now(),
      fence: raisedFence(current, fence),
    });
    await this.emit('workspace.suspended', next, 'Workspace suspended for later resume.');
    return next;
  }

  async resume(
    id: string,
    expected: { runId: string; branch: string; repositoryId: string; fence?: number },
  ) {
    const current = await this.require(id);
    assertFence(current, expected.fence);
    this.assertNotCleaning(current);
    if (current.runId !== expected.runId || current.repositoryId !== expected.repositoryId) {
      throw new Error(`Factory workspace ${id} belongs to another run or repository.`);
    }
    if (current.branch !== expected.branch) {
      throw new Error(`Factory workspace ${id} is on ${current.branch}, not ${expected.branch}.`);
    }
    if (current.state === 'cleaned') {
      throw new Error(`Factory workspace ${id} has already been cleaned.`);
    }
    const gitWorkspace = await this.git.createWorkspace(
      current.id,
      current.branch,
      current.baseRef,
    );
    await this.assertUsable(gitWorkspace, current);
    await this.assertBaseUnmoved(gitWorkspace, current);
    if (current.headSha) {
      const headSha = await this.git.resolveSha?.(gitWorkspace, 'HEAD');
      if (headSha && headSha !== current.headSha) {
        throw new Error(
          `Factory workspace ${id} HEAD moved from ${current.headSha} to ${headSha}; refusing unsafe resume.`,
        );
      }
    }
    const next = await this.save({
      ...current,
      state: 'active',
      lastUsedAt: this.now(),
      fence: raisedFence(current, expected.fence),
    });
    await this.emit('workspace.resumed', next, 'Workspace resumed after ownership checks.');
    return this.toGitWorkspace(next);
  }

  async retainForDebugging(id: string, fence?: number): Promise<FactoryWorkspace> {
    const current = await this.require(id);
    assertFence(current, fence);
    this.assertNotCleaning(current);
    this.assertTransition(current, ['completed', 'failed', 'cancelled', 'active', 'suspended']);
    const now = this.now();
    const next = await this.save({
      ...current,
      state: 'retained-for-debugging',
      lastUsedAt: now,
      retentionUntil: now + this.retention.debugMs,
      fence: raisedFence(current, fence),
    });
    await this.emit('workspace.retained', next, 'Workspace retained for debugging.');
    return next;
  }

  async allocate(input: {
    runId: string;
    attempt: number;
    branch: string;
    baseRef: string;
    /** Lease attempt of the caller; checked and raised in the save that activates the clone. */
    fence?: number;
  }): Promise<FactoryWorkspace> {
    const key = `${input.runId}:${input.attempt}:${input.fence ?? ''}`;
    const existing = this.allocations.get(key);
    if (existing) return existing;
    const allocation = this.allocateOnce(input).finally(() => {
      if (this.allocations.get(key) === allocation) this.allocations.delete(key);
    });
    this.allocations.set(key, allocation);
    return allocation;
  }

  private async allocateOnce(input: {
    runId: string;
    attempt: number;
    branch: string;
    baseRef: string;
    fence?: number;
  }): Promise<FactoryWorkspace> {
    assertFactoryBranch(input.branch);
    const existing = await this.store.findByRunAttempt(input.runId, input.attempt);
    if (existing && existing.state !== 'cleaned') {
      // Before any reuse: a stale attempt must not reactivate a newer attempt's clone.
      assertFence(existing, input.fence);
      if (existing.repositoryId !== this.repositoryId) {
        throw new Error(`Factory workspace ${existing.id} belongs to another repository.`);
      }
      if (existing.branch !== input.branch) {
        throw new Error(
          `Factory workspace ${existing.id} already owns ${existing.branch}, not ${input.branch}.`,
        );
      }
      if (existing.baseRef !== input.baseRef && existing.baseSha) {
        throw new Error(
          `Factory workspace ${existing.id} is hydrated from ${existing.baseRef} and cannot silently change base.`,
        );
      }
      try {
        const gitWorkspace = await this.git.createWorkspace(
          existing.id,
          existing.branch,
          existing.baseRef,
        );
        await this.assertUsable(gitWorkspace, existing);
        await this.assertBaseUnmoved(gitWorkspace, existing);
        // One versioned save checks the fence (above), raises it, and activates the clone.
        // A fence raised meanwhile makes it conflict, and the retry checks again.
        const next = await this.save({
          ...existing,
          // Another worker that shares the records clones under its own root.
          path: gitWorkspace.path,
          state: 'active',
          lastUsedAt: this.now(),
          fence: raisedFence(existing, input.fence),
        });
        if (existing.state !== 'active') {
          await this.emit(
            'workspace.resumed',
            next,
            'Existing workspace reused for the same attempt.',
          );
        }
        return next;
      } catch (error) {
        if (isVersionConflict(error)) return this.allocateOnce(input);
        throw error;
      }
    }

    const id = workspaceIdFor(input.runId, input.attempt);
    const claimed = await this.store.findByRunAttempt(input.runId, input.attempt);
    if (claimed && claimed.id !== id && ACTIVE_STATES.has(claimed.state)) {
      throw new Error(`Factory run ${input.runId} already has an active workspace.`);
    }

    const now = this.now();
    let record: FactoryWorkspace = {
      id,
      runId: input.runId,
      attempt: input.attempt,
      repositoryId: this.repositoryId,
      path: path.join(this.workspaceRoot, id),
      baseRef: input.baseRef,
      baseSha: '',
      branch: input.branch,
      state: 'requested',
      version: 1,
      createdAt: now,
      lastUsedAt: now,
      ...(input.fence === undefined ? {} : { fence: input.fence }),
    };
    try {
      await this.store.save(record, 0);
    } catch (error) {
      const raced = await this.store.findByRunAttempt(input.runId, input.attempt);
      if (raced) return this.allocateOnce(input);
      throw error;
    }
    record = await this.save({ ...record, state: 'allocated' });
    await this.emit('workspace.allocated', record, 'Workspace path allocated.');

    const gitWorkspace = await this.git.createWorkspace(record.id, record.branch, record.baseRef);
    const baseSha =
      (await this.git.resolveSha?.(gitWorkspace, record.baseRef)) ??
      (await this.git.resolveSha?.(gitWorkspace, 'HEAD')) ??
      '';
    record = await this.save({
      ...record,
      path: gitWorkspace.path,
      baseSha,
      headSha: baseSha,
      state: 'hydrated',
      lastUsedAt: this.now(),
    });
    await this.emit('workspace.hydrated', record, `Workspace hydrated from ${record.baseRef}.`);
    await this.assertUsable(gitWorkspace, record);
    record = await this.save({ ...record, state: 'active', lastUsedAt: this.now() });
    await this.emit('workspace.activated', record, 'Workspace is active for implementation.');
    return record;
  }

  private async updateHead(id: string, headSha: string): Promise<void> {
    await this.update(id, undefined, (current) => ({ ...current, headSha }));
  }

  /** A versioned save that rereads and rechecks the fence after a concurrent write. */
  private async update(
    id: string,
    fence: number | undefined,
    change: (current: FactoryWorkspace) => FactoryWorkspace,
  ): Promise<FactoryWorkspace> {
    for (;;) {
      const current = await this.require(id);
      assertFence(current, fence);
      this.assertNotCleaning(current);
      try {
        return await this.save({
          ...change(current),
          lastUsedAt: this.now(),
          fence: raisedFence(current, fence),
        });
      } catch (error) {
        if (!isVersionConflict(error)) throw error;
      }
    }
  }

  async collectGarbage(now = this.now()): Promise<FactoryWorkspace[]> {
    const candidates = (await this.store.list())
      .filter((workspace) => this.isGcCandidate(workspace, now))
      .sort((left, right) => left.createdAt - right.createdAt || left.id.localeCompare(right.id));
    const cleaned: FactoryWorkspace[] = [];
    for (const candidate of candidates) {
      const latest = await this.store.load(candidate.id);
      if (!latest || !this.isGcCandidate(latest, now)) continue;
      cleaned.push(await this.clean(latest));
    }
    return cleaned;
  }

  private isGcCandidate(workspace: FactoryWorkspace, now: number): boolean {
    if (ACTIVE_STATES.has(workspace.state)) return false;
    if (workspace.state === 'cleaned') return false;
    if (!TERMINAL_STATES.has(workspace.state)) return false;
    const until = workspace.retentionUntil ?? workspace.lastUsedAt;
    return until <= now;
  }

  private async clean(workspace: FactoryWorkspace): Promise<FactoryWorkspace> {
    const owners = (await this.store.list()).filter(
      (item) =>
        item.path === workspace.path && item.id !== workspace.id && ACTIVE_STATES.has(item.state),
    );
    if (owners.length > 0) {
      throw new Error(`Factory workspace ${workspace.id} shares a path with an active run.`);
    }
    const cleaning = await this.save({
      ...workspace,
      cleanupAttempt: (workspace.cleanupAttempt ?? 0) + 1,
      lastUsedAt: this.now(),
    });
    await this.removePath(cleaning.path);
    await this.removeArtifact(cleaning);
    const cleaned = await this.save({ ...cleaning, state: 'cleaned', lastUsedAt: this.now() });
    await this.emit('workspace.cleaned', cleaned, 'Expired workspace removed.');
    return cleaned;
  }

  /** Keeps an artifact that another workspace that is not cleaned still references. */
  private async removeArtifact(workspace: FactoryWorkspace): Promise<void> {
    const digest = workspace.artifact?.digest;
    if (!digest || !this.artifacts) return;
    const shared = (await this.store.list()).some(
      (item) =>
        item.id !== workspace.id && item.state !== 'cleaned' && item.artifact?.digest === digest,
    );
    if (!shared) await this.artifacts.remove(digest);
  }

  private async finish(
    id: string,
    state: 'completed' | 'failed' | 'cancelled',
    retentionMs: number,
    type: FactoryWorkspaceEventType,
    fence?: number,
  ): Promise<FactoryWorkspace> {
    for (;;) {
      const current = await this.require(id);
      // Checked in the same versioned save: a fence raised meanwhile makes it conflict and retry.
      assertFence(current, fence);
      const fenceAfter = raisedFence(current, fence);
      if (current.state === state && current.fence === fenceAfter) return current;
      this.assertNotCleaning(current);
      this.assertTransition(current, ['active', 'suspended', 'hydrated', 'allocated', state]);
      const now = this.now();
      let next: FactoryWorkspace;
      try {
        // A repeated terminal write by a newer attempt still raises the fence.
        if (current.state === state) {
          return await this.save({ ...current, fence: fenceAfter });
        }
        next = await this.save({
          ...current,
          state,
          lastUsedAt: now,
          retentionUntil: now + retentionMs,
          // Keep the highest fence seen, so an older attempt cannot reactivate the clone.
          fence: fenceAfter,
        });
      } catch (error) {
        if (isVersionConflict(error)) continue;
        throw error;
      }
      await this.emit(type, next, `Workspace marked ${state}.`);
      return next;
    }
  }

  private async assertUsable(
    workspace: FactoryGitWorkspace,
    record?: FactoryWorkspace,
  ): Promise<void> {
    const current = record ?? (await this.require(workspace.id));
    if (current.repositoryId !== this.repositoryId) {
      throw new Error(`Factory workspace ${current.id} belongs to another repository.`);
    }
    this.assertNotCleaning(current);
    assertFactoryBranch(workspace.branch);
    if (workspace.branch !== current.branch) {
      throw new Error(
        `Factory workspace ${current.id} is on ${workspace.branch}, not ${current.branch}.`,
      );
    }
    const root = await realpath(this.workspaceRoot);
    if (current.state !== 'requested' && current.state !== 'allocated') {
      try {
        await realpath(workspace.path);
      } catch {
        throw new Error(`Factory workspace ${current.id} is stale; its directory is missing.`);
      }
    }
    await assertWorkspacePath(resolveStageCapabilities('implementer'), root, workspace.path);
  }

  private assertNotCleaning(workspace: FactoryWorkspace): void {
    if (workspace.state === 'cleaned') {
      throw new Error(`Factory workspace ${workspace.id} has already been cleaned.`);
    }
    if ((workspace.cleanupAttempt ?? 0) > 0) {
      throw new Error(`Factory workspace ${workspace.id} cleanup has already begun.`);
    }
  }

  private assertTransition(workspace: FactoryWorkspace, allowed: FactoryWorkspaceState[]): void {
    if (!allowed.includes(workspace.state)) {
      throw new Error(
        `Factory workspace ${workspace.id} is ${workspace.state}; expected ${allowed.join(' or ')}.`,
      );
    }
  }

  private async require(id: string): Promise<FactoryWorkspace> {
    const workspace = await this.store.load(id);
    if (!workspace) throw new Error(`Factory workspace ${id} does not exist.`);
    return workspace;
  }

  private async assertBaseUnmoved(
    gitWorkspace: FactoryGitWorkspace,
    record: FactoryWorkspace,
  ): Promise<void> {
    if (!record.baseSha) return;
    const sha = await this.git.resolveSha?.(gitWorkspace, record.baseRef);
    if (sha && sha !== record.baseSha) {
      throw new FactoryWorkspaceBaseMovedError(
        `Factory workspace ${record.id} base moved from ${record.baseSha} to ${sha}; refusing silent rehydrate.`,
      );
    }
  }

  private async save(workspace: FactoryWorkspace): Promise<FactoryWorkspace> {
    const next = { ...workspace, version: workspace.version + 1 };
    await this.store.save(next, workspace.version);
    return next;
  }

  private toGitWorkspace(workspace: FactoryWorkspace): FactoryGitWorkspace {
    return {
      id: workspace.id,
      path: workspace.path,
      branch: workspace.branch,
      baseRef: workspace.baseRef,
      ...(workspace.baseSha ? { baseSha: workspace.baseSha } : {}),
    };
  }

  private async emit(
    type: FactoryWorkspaceEventType,
    workspace: FactoryWorkspace,
    summary: string,
  ): Promise<void> {
    await this.events.emit({
      type,
      workspaceId: workspace.id,
      runId: workspace.runId,
      timestamp: this.now(),
      summary,
      metadata: {
        state: workspace.state,
        attempt: workspace.attempt,
        branch: workspace.branch,
        baseRef: workspace.baseRef,
        baseSha: workspace.baseSha,
        path: workspace.path,
        retentionUntil: workspace.retentionUntil,
      },
    });
  }
}

function assertFence(workspace: FactoryWorkspace, fence: number | undefined): void {
  if (fence !== undefined && workspace.fence !== undefined && fence < workspace.fence) {
    throw new FactoryWorkspaceFencedError(workspace.id, fence, workspace.fence);
  }
}

function raisedFence(workspace: FactoryWorkspace, fence: number | undefined): number | undefined {
  return fence === undefined ? workspace.fence : Math.max(fence, workspace.fence ?? fence);
}

function isVersionConflict(error: unknown): boolean {
  return error instanceof Error && error.message.includes('changed concurrently');
}
