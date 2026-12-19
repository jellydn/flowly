import assert from 'node:assert/strict';
import { access, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, test } from 'node:test';
import {
  FileCandidateArtifactStore,
  type CandidateArtifactStore,
} from '../factory/candidate-artifact.ts';
import type { FactoryGitWorkspace } from '../factory/git.ts';
import {
  FactoryWorkspaceFencedError,
  FactoryWorkspaceManager,
  type FactoryWorkspaceEvent,
  type FactoryWorkspaceGit,
} from '../factory/workspace-lifecycle.ts';
import {
  FileFactoryWorkspaceStore,
  MemoryFactoryWorkspaceStore,
} from '../factory/workspace-store.ts';

const SHA = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

describe('FactoryWorkspaceManager', () => {
  test('allocates a workspace once per run/attempt and records hydration', async () => {
    const { manager, store, events, root } = await createManager();
    const first = await manager.allocate({
      runId: 'run-141',
      attempt: 1,
      branch: 'factory/141-lifecycle',
      baseRef: 'origin/main',
    });
    const second = await manager.allocate({
      runId: 'run-141',
      attempt: 1,
      branch: 'factory/141-lifecycle',
      baseRef: 'origin/main',
    });

    assert.equal(first.id, 'run-141');
    assert.equal(first.path, path.join(root, 'run-141'));
    assert.equal(first.baseSha, SHA);
    assert.equal(first.state, 'active');
    assert.equal(second.id, first.id);
    assert.equal((await store.findByRunAttempt('run-141', 1))?.state, 'active');
    assert.deepEqual(
      events.map((event) => event.type),
      ['workspace.allocated', 'workspace.hydrated', 'workspace.activated'],
    );
  });

  test('prevents two runs from sharing a workspace identity', async () => {
    const { manager } = await createManager();
    await manager.allocate({
      runId: 'run-a',
      attempt: 1,
      branch: 'factory/a',
      baseRef: 'origin/main',
    });
    const other = await manager.allocate({
      runId: 'run-b',
      attempt: 1,
      branch: 'factory/b',
      baseRef: 'origin/main',
    });
    assert.equal(other.id, 'run-b');
    assert.notEqual(other.path.endsWith('run-a'), true);
  });

  test('refuses a retry that would silently change the hydrated base', async () => {
    const { manager } = await createManager();
    await manager.allocate({
      runId: 'run-141',
      attempt: 1,
      branch: 'factory/141-lifecycle',
      baseRef: 'origin/main',
    });
    await assert.rejects(
      () =>
        manager.allocate({
          runId: 'run-141',
          attempt: 1,
          branch: 'factory/141-lifecycle',
          baseRef: 'origin/develop',
        }),
      /cannot silently change base/,
    );
  });

  test('records a non-main base and refuses to rehydrate after that base moves', async () => {
    const { manager, git } = await createManager();
    const workspace = await manager.createWorkspace(
      'run-228',
      'factory/228-base',
      'origin/develop',
    );
    assert.equal(workspace.baseRef, 'origin/develop');
    assert.equal(workspace.baseSha, SHA);
    await manager.suspend(workspace.id);

    const moved = 'c'.repeat(40);
    git.resolveSha = async (_workspace, ref) => (ref === 'origin/develop' ? moved : SHA);
    await assert.rejects(
      () =>
        manager.resume(workspace.id, {
          runId: 'run-228',
          branch: 'factory/228-base',
          repositoryId: 'jellydn/flowly',
        }),
      new RegExp(`base moved from ${SHA} to ${moved}; refusing silent rehydrate`),
    );
    // Reusing the same attempt's clone checks the base too, so no stale base SHA is recorded.
    await assert.rejects(
      () => manager.createWorkspace('run-228', 'factory/228-base', 'origin/develop'),
      /refusing silent rehydrate/,
    );
  });

  test('concurrent allocation for the same attempt converges on one record', async () => {
    const { manager, store } = await createManager();
    const input = {
      runId: 'run-141',
      attempt: 1,
      branch: 'factory/141-lifecycle',
      baseRef: 'origin/main',
    };
    const [left, right] = await Promise.all([manager.allocate(input), manager.allocate(input)]);
    assert.equal(left.id, right.id);
    const listed = (await store.list()).filter((workspace) => workspace.runId === 'run-141');
    assert.equal(listed.length, 1);
    assert.equal(listed[0]?.state, 'active');
  });

  test('file store compare-and-swap rejects one concurrent writer', async () => {
    const directory = await tempDir();
    const store = new FileFactoryWorkspaceStore(directory);
    const workspace = {
      id: 'run-141',
      runId: 'run-141',
      attempt: 1,
      repositoryId: 'jellydn/flowly',
      path: '/tmp/run-141',
      baseRef: 'origin/main',
      baseSha: SHA,
      branch: 'factory/141-lifecycle',
      state: 'requested' as const,
      version: 1,
      createdAt: 1,
      lastUsedAt: 1,
    };

    const results = await Promise.allSettled([store.save(workspace, 0), store.save(workspace, 0)]);

    assert.equal(results.filter(({ status }) => status === 'fulfilled').length, 1);
    assert.equal(results.filter(({ status }) => status === 'rejected').length, 1);
  });

  test('suspend and resume revalidate ownership, branch, and repository', async () => {
    const { manager } = await createManager();
    const allocated = await manager.allocate({
      runId: 'run-141',
      attempt: 1,
      branch: 'factory/141-lifecycle',
      baseRef: 'origin/main',
    });
    await manager.suspend(allocated.id);
    await assert.rejects(
      () =>
        manager.resume(allocated.id, {
          runId: 'run-other',
          branch: 'factory/141-lifecycle',
          repositoryId: 'jellydn/flowly',
        }),
      /belongs to another run/,
    );
    await assert.rejects(
      () =>
        manager.resume(allocated.id, {
          runId: 'run-141',
          branch: 'factory/other',
          repositoryId: 'jellydn/flowly',
        }),
      /is on factory\/141-lifecycle/,
    );
    const resumed = await manager.resume(allocated.id, {
      runId: 'run-141',
      branch: 'factory/141-lifecycle',
      repositoryId: 'jellydn/flowly',
    });
    assert.equal(resumed.id, allocated.id);
  });

  test('a stale lease attempt cannot fail or complete a workspace a newer attempt uses', async () => {
    const { manager, store } = await createManager();
    const branch = 'factory/141-lifecycle';
    await manager.createWorkspace('run-141', branch, 'origin/main', 1);
    // Recovery: attempt 2 verifies the same recorded clone.
    await manager.createWorkspace('run-141', branch, 'origin/main', 2);

    await assert.rejects(manager.fail('run-141', 1), FactoryWorkspaceFencedError);
    await assert.rejects(manager.complete('run-141', 1), FactoryWorkspaceFencedError);
    await assert.rejects(manager.cancel('run-141', 1), FactoryWorkspaceFencedError);
    await assert.rejects(manager.suspend('run-141', 1), FactoryWorkspaceFencedError);
    await assert.rejects(manager.retainForDebugging('run-141', 1), FactoryWorkspaceFencedError);
    await assert.rejects(
      manager.createWorkspace('run-141', branch, 'origin/main', 1),
      FactoryWorkspaceFencedError,
    );
    assert.equal((await store.load('run-141'))?.state, 'active');
    await manager.complete('run-141', 2);
    assert.equal((await store.load('run-141'))?.state, 'completed');
  });

  test('a stale attempt cannot reactivate a workspace a newer attempt finished', async () => {
    const { manager, store } = await createManager();
    const branch = 'factory/141-lifecycle';
    await manager.createWorkspace('run-141', branch, 'origin/main', 1);
    await manager.createWorkspace('run-141', branch, 'origin/main', 2);
    await manager.fail('run-141', 2);

    await assert.rejects(
      manager.createWorkspace('run-141', branch, 'origin/main', 1),
      FactoryWorkspaceFencedError,
    );
    await assert.rejects(
      manager.resume('run-141', {
        runId: 'run-141',
        branch,
        repositoryId: 'jellydn/flowly',
        fence: 1,
      }),
      FactoryWorkspaceFencedError,
    );
    assert.equal((await store.load('run-141'))?.state, 'failed');
    // The current attempt may still reuse it.
    await manager.createWorkspace('run-141', branch, 'origin/main', 2);
    assert.equal((await store.load('run-141'))?.state, 'active');
  });

  test('a terminal write raises the stored fence', async () => {
    const { manager, store } = await createManager();
    const branch = 'factory/141-lifecycle';
    await manager.createWorkspace('run-141', branch, 'origin/main', 1);
    // Attempt 2 fails the clone without reusing it first, e.g. at the attempt limit.
    await manager.fail('run-141', 2);
    assert.equal((await store.load('run-141'))?.fence, 2);
    // A repeated terminal write by a newer attempt raises it too.
    await manager.fail('run-141', 3);
    assert.equal((await store.load('run-141'))?.fence, 3);
    await assert.rejects(manager.fail('run-141', 2), FactoryWorkspaceFencedError);
    await assert.rejects(
      manager.createWorkspace('run-141', branch, 'origin/main', 1),
      FactoryWorkspaceFencedError,
    );
    assert.equal((await store.load('run-141'))?.state, 'failed');
  });

  test('a fence raised between the read and the save of fail wins', async () => {
    const { manager, store } = await createManager();
    const branch = 'factory/141-lifecycle';
    await manager.createWorkspace('run-141', branch, 'origin/main', 1);
    const load = store.load.bind(store);
    let raced = false;
    store.load = async (id) => {
      const snapshot = await load(id);
      if (!raced) {
        // Attempt 2 takes over after attempt 1 read the record.
        raced = true;
        await manager.createWorkspace('run-141', branch, 'origin/main', 2);
      }
      return snapshot;
    };

    await assert.rejects(manager.fail('run-141', 1), FactoryWorkspaceFencedError);
    assert.equal((await load('run-141'))?.state, 'active');
    assert.equal((await load('run-141'))?.fence, 2);
  });

  test('resume fails after cleanup has begun', async () => {
    const { manager, store } = await createManager({ now: sequentialNow(1_000) });
    const allocated = await manager.allocate({
      runId: 'run-141',
      attempt: 1,
      branch: 'factory/141-lifecycle',
      baseRef: 'origin/main',
    });
    await manager.complete(allocated.id);
    const current = await store.load(allocated.id);
    await store.save(
      { ...current!, cleanupAttempt: 1, version: current!.version + 1 },
      current!.version,
    );
    await assert.rejects(
      () =>
        manager.resume(allocated.id, {
          runId: 'run-141',
          branch: 'factory/141-lifecycle',
          repositoryId: 'jellydn/flowly',
        }),
      /cleanup has already begun/,
    );
  });

  test('resume rejects a workspace whose HEAD changed outside the lifecycle manager', async () => {
    let headSha = SHA;
    const { manager, git } = await createManager();
    git.resolveSha = async (_workspace, rev) => (rev === 'HEAD' ? headSha : SHA);
    const allocated = await manager.allocate({
      runId: 'run-141',
      attempt: 1,
      branch: 'factory/141-lifecycle',
      baseRef: 'origin/main',
    });
    await manager.suspend(allocated.id);
    headSha = 'cccccccccccccccccccccccccccccccccccccccc';

    await assert.rejects(
      () =>
        manager.resume(allocated.id, {
          runId: 'run-141',
          branch: 'factory/141-lifecycle',
          repositoryId: 'jellydn/flowly',
        }),
      /HEAD moved/,
    );
  });

  test('garbage collection is deterministic, skips live workspaces, and is idempotent', async () => {
    let now = 1_000;
    const { manager, store, root } = await createManager({
      now: () => now,
      retention: {
        completedMs: 10,
        failedMs: 10,
        cancelledMs: 10,
        debugMs: 50,
      },
    });
    const live = await manager.allocate({
      runId: 'run-live',
      attempt: 1,
      branch: 'factory/live',
      baseRef: 'origin/main',
    });
    const done = await manager.allocate({
      runId: 'run-done',
      attempt: 1,
      branch: 'factory/done',
      baseRef: 'origin/main',
    });
    const failed = await manager.allocate({
      runId: 'run-failed',
      attempt: 1,
      branch: 'factory/failed',
      baseRef: 'origin/main',
    });
    const debug = await manager.allocate({
      runId: 'run-debug',
      attempt: 1,
      branch: 'factory/debug',
      baseRef: 'origin/main',
    });
    await manager.complete(done.id);
    await manager.fail(failed.id);
    await manager.retainForDebugging(debug.id);

    now = 1_020;
    const first = await manager.collectGarbage(now);
    assert.deepEqual(first.map((workspace) => workspace.id).sort(), ['run-done', 'run-failed']);
    assert.equal((await store.load(live.id))?.state, 'active');
    assert.equal((await store.load(debug.id))?.state, 'retained-for-debugging');
    await assert.rejects(() => access(path.join(root, 'run-done')), /ENOENT/);

    const second = await manager.collectGarbage(now);
    assert.deepEqual(second, []);
    assert.equal((await store.load(done.id))?.state, 'cleaned');

    now = 1_080;
    const third = await manager.collectGarbage(now);
    assert.deepEqual(
      third.map((workspace) => workspace.id),
      ['run-debug'],
    );
  });

  test('garbage collection never deletes a workspace owned by another active run', async () => {
    const { manager, store } = await createManager({
      now: () => 5_000,
      retention: { completedMs: 10, failedMs: 10, cancelledMs: 10, debugMs: 10 },
    });
    const done = await manager.allocate({
      runId: 'run-done',
      attempt: 1,
      branch: 'factory/done',
      baseRef: 'origin/main',
    });
    await manager.complete(done.id);
    const stale = await store.load(done.id);
    const hijack = {
      ...stale!,
      id: 'run-other',
      runId: 'run-other',
      state: 'active' as const,
      version: 1,
      cleanupAttempt: undefined,
      retentionUntil: undefined,
    };
    await store.save(hijack, 0);
    await assert.rejects(() => manager.collectGarbage(10_000), /shares a path with an active run/);
    assert.equal((await store.load(done.id))?.state, 'completed');
  });

  test('garbage collection removes expired candidate artifacts, keeps shared ones, and finishes an interrupted delete', async () => {
    let now = 1_000;
    const files = new FileCandidateArtifactStore(await tempDir());
    let failRemove = true;
    const artifacts = {
      put: (bundle: Buffer) => files.put(bundle),
      get: (digest: string) => files.get(digest),
      async remove(digest: string) {
        if (failRemove) {
          failRemove = false;
          throw new Error('disk busy');
        }
        await files.remove(digest);
      },
    };
    const { manager, store, git } = await createManager({
      artifacts,
      now: () => now,
      retention: { completedMs: 10, failedMs: 10, cancelledMs: 100, debugMs: 10 },
    });
    let bundle = '';
    git.bundleCandidate = async () => Buffer.from(bundle);
    const save = async (runId: string, content: string) => {
      const workspace = await manager.createWorkspace(runId, `factory/${runId}`);
      bundle = content;
      return (await manager.saveCandidate(workspace, SHA))!;
    };
    const live = await save('run-live', 'shared');
    const done = await save('run-done', 'done');
    const failed = await save('run-failed', 'shared');
    const cancelled = await save('run-cancelled', 'cancelled');
    await manager.complete('run-done');
    await manager.fail('run-failed');
    await manager.cancel('run-cancelled');

    now = 1_020;
    await assert.rejects(() => manager.collectGarbage(now), /disk busy/);
    assert.equal((await store.load('run-done'))?.state, 'completed');
    await files.get(done.digest);

    const cleaned = await manager.collectGarbage(now);
    assert.deepEqual(
      cleaned.map((workspace) => workspace.id),
      ['run-done', 'run-failed'],
    );
    await assert.rejects(() => files.get(done.digest), /is missing/);
    // The live workspace still references the bytes the failed one shared.
    assert.equal(failed.digest, live.digest);
    await files.get(live.digest);
    // A cancelled candidate stays until its retention ends, and every record keeps its identity.
    await files.get(cancelled.digest);
    assert.equal((await store.load('run-done'))?.artifact?.candidateSha, SHA);
    assert.deepEqual(await manager.collectGarbage(now), []);

    now = 1_200;
    await manager.collectGarbage(now);
    await assert.rejects(() => files.get(cancelled.digest), /is missing/);
    assert.equal((await store.load('run-live'))?.state, 'active');
  });

  test('use-time confinement rejects a path that escapes the workspace root', async () => {
    const { manager, root } = await createManager();
    const allocated = await manager.allocate({
      runId: 'run-141',
      attempt: 1,
      branch: 'factory/141-lifecycle',
      baseRef: 'origin/main',
    });
    const outside = path.join(path.dirname(root), 'outside.txt');
    await writeFile(outside, 'secret\n');
    await rm(allocated.path, { recursive: true, force: true });
    await symlink(path.dirname(outside), allocated.path, 'dir');
    await assert.rejects(
      () =>
        manager.commit(
          {
            id: allocated.id,
            path: allocated.path,
            branch: allocated.branch,
            baseRef: allocated.baseRef,
          },
          'feat: escape',
        ),
      /escapes the isolated workspace root/,
    );
  });

  test('stale missing clones are detected on resume', async () => {
    const git = fakeGit(await tempDir(), { missingAfterCreate: true });
    const { manager } = await createManager({ git });
    await assert.rejects(
      () =>
        manager.allocate({
          runId: 'run-stale',
          attempt: 1,
          branch: 'factory/stale',
          baseRef: 'origin/main',
        }),
      /is stale; its directory is missing/,
    );
  });
});

async function createManager(
  overrides: {
    git?: FactoryWorkspaceGit;
    artifacts?: CandidateArtifactStore;
    now?: () => number;
    retention?: {
      completedMs: number;
      failedMs: number;
      cancelledMs: number;
      debugMs: number;
    };
  } = {},
) {
  const root = await tempDir();
  const events: FactoryWorkspaceEvent[] = [];
  const store = new MemoryFactoryWorkspaceStore();
  const git = overrides.git ?? fakeGit(root);
  const manager = new FactoryWorkspaceManager({
    git,
    store,
    workspaceRoot: root,
    repositoryId: 'jellydn/flowly',
    events: {
      async emit(event) {
        events.push(event);
      },
    },
    artifacts: overrides.artifacts,
    now: overrides.now,
    retention: overrides.retention,
  });
  return { manager, store, events, root, git };
}

function fakeGit(
  root: string,
  options: { missingAfterCreate?: boolean; sha?: string } = {},
): FactoryWorkspaceGit {
  return {
    async createWorkspace(id, branch, baseRef = 'origin/main'): Promise<FactoryGitWorkspace> {
      const directory = path.join(root, id);
      if (!options.missingAfterCreate) await mkdir(directory, { recursive: true });
      return { id, path: directory, branch, baseRef };
    },
    async commit() {
      return { commitSha: SHA, changedFiles: ['README.md'] };
    },
    async push() {},
    async isPristine() {
      return true;
    },
    async remoteBranchSha() {
      return null;
    },
    async resolveSha() {
      return options.sha ?? SHA;
    },
  };
}

async function tempDir(): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), 'flowly-workspace-'));
  temporaryDirectories.push(root);
  return root;
}

function sequentialNow(start: number): () => number {
  let current = start;
  return () => {
    current += 1;
    return current;
  };
}
