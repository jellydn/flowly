import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, test } from 'node:test';
import { promisify } from 'node:util';
import {
  CandidateRestoreError,
  FileCandidateArtifactStore,
  type CandidateArtifact,
} from '../factory/candidate-artifact.ts';
import { FactoryGitAdapter } from '../factory/git.ts';
import { runControlledImplementation } from '../factory/implementation.ts';
import { FactoryOrchestrator, IMPLEMENTATION_LEASE_MS } from '../factory/orchestrator.ts';
import { MemoryFactoryRunStore } from '../factory/store.ts';
import {
  FactoryWorkspaceFencedError,
  FactoryWorkspaceManager,
} from '../factory/workspace-lifecycle.ts';
import { MemoryFactoryWorkspaceStore } from '../factory/workspace-store.ts';

const execFileAsync = promisify(execFile);
const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

describe('candidate restore after worker loss (ADR 0034)', () => {
  test('a second worker with no original directory verifies and pushes the same candidate', async () => {
    const fixture = await createFixture();
    const runs = new MemoryFactoryRunStore();
    const { orchestrator, run } = await plannedRun(runs);
    const first = worker(fixture, 'worker-1');
    await assert.rejects(
      runControlledImplementation(run, {
        orchestrator,
        git: first.manager,
        implementer: {
          implement: ({ workspace }) =>
            writeFile(path.join(workspace.path, 'feature.txt'), 'candidate\n'),
        },
        verifier: {
          run: async () => {
            throw new Error('worker lost');
          },
        },
      }),
      /worker lost/,
    );
    const lost = await orchestrator.get(run.id);
    const artifact = lost.implementation?.artifact;
    assert.equal(lost.state, 'verifying');
    assert.equal(artifact?.candidateSha, lost.implementation?.commitSha);
    await rm(first.root, { recursive: true, force: true });

    const second = worker(fixture, 'worker-2');
    const restarted = new FactoryOrchestrator(runs, {
      now: () => Date.now() + IMPLEMENTATION_LEASE_MS,
    });
    const checked: string[] = [];
    const result = await runControlledImplementation(lost, {
      orchestrator: restarted,
      git: second.manager,
      implementer: { implement: async () => assert.fail('the candidate is not implemented again') },
      verifier: {
        run: async (commands, workspacePath) => {
          checked.push(await readFile(path.join(workspacePath, 'feature.txt'), 'utf8'));
          return commands.map((command) => passed(command));
        },
      },
    });

    assert.equal(result.state, 'reviewing');
    assert.deepEqual(checked, ['candidate\n']);
    assert.equal(result.implementation?.evidence?.candidateSha, artifact?.candidateSha);
    assert.equal(
      await git(['rev-parse', `refs/heads/${result.branch}`], fixture.remote),
      artifact?.candidateSha,
    );
  });

  test('workers that share workspace records but not a clone root restore, or fail on a moved base', async () => {
    for (const moveBase of [false, true]) {
      const fixture = await createFixture();
      const runs = new MemoryFactoryRunStore();
      const records = new MemoryFactoryWorkspaceStore();
      const { orchestrator, run } = await plannedRun(runs);
      const first = worker(fixture, 'worker-1', records);
      await assert.rejects(
        runControlledImplementation(run, {
          orchestrator,
          git: first.manager,
          implementer: {
            implement: ({ workspace }) =>
              writeFile(path.join(workspace.path, 'feature.txt'), 'candidate\n'),
          },
          verifier: {
            run: async () => {
              throw new Error('worker lost');
            },
          },
        }),
        /worker lost/,
      );
      await rm(first.root, { recursive: true, force: true });
      if (moveBase) {
        await writeFile(path.join(fixture.source, 'README.md'), '# Moved\n');
        await git(['commit', '-am', 'move main'], fixture.source);
      }

      const result = await runControlledImplementation(await orchestrator.get(run.id), {
        orchestrator: new FactoryOrchestrator(runs, {
          now: () => Date.now() + IMPLEMENTATION_LEASE_MS,
        }),
        git: worker(fixture, 'worker-2', records).manager,
        implementer: { implement: async () => assert.fail('no implementation') },
        verifier: { run: async (commands) => commands.map((command) => passed(command)) },
      });

      if (moveBase) {
        // Failed, not stuck in verifying, so `runs retry` can start the next attempt.
        assert.equal(result.state, 'failed');
        assert.match(result.failure ?? '', /base moved from/);
        assert.equal(await remoteHas(fixture, result.branch!), false);
      } else {
        assert.equal(result.state, 'reviewing');
        assert.equal(
          await git(['rev-parse', `refs/heads/${result.branch}`], fixture.remote),
          result.implementation?.commitSha,
        );
      }
    }
  });

  test('a corrupt artifact fails the run without running checks or pushing', async () => {
    const fixture = await createFixture();
    const runs = new MemoryFactoryRunStore();
    const { orchestrator, run } = await plannedRun(runs);
    await assert.rejects(
      runControlledImplementation(run, {
        orchestrator,
        git: worker(fixture, 'worker-1').manager,
        implementer: {
          implement: ({ workspace }) =>
            writeFile(path.join(workspace.path, 'feature.txt'), 'candidate\n'),
        },
        verifier: {
          run: async () => {
            throw new Error('worker lost');
          },
        },
      }),
      /worker lost/,
    );
    const lost = await orchestrator.get(run.id);
    await writeFile(bundlePath(fixture, lost.implementation!.artifact!), 'tampered');

    const result = await runControlledImplementation(lost, {
      orchestrator: new FactoryOrchestrator(runs, {
        now: () => Date.now() + IMPLEMENTATION_LEASE_MS,
      }),
      git: worker(fixture, 'worker-2').manager,
      implementer: { implement: async () => assert.fail('no implementation') },
      verifier: { run: async () => assert.fail('no check runs on an unrestored candidate') },
    });

    assert.equal(result.state, 'failed');
    assert.match(result.failure ?? '', /Candidate artifact sha256:[a-f0-9]{64} is corrupt/);
    assert.equal(await remoteHas(fixture, result.branch!), false);
  });

  test('the artifact holds no untracked files, hooks, or Git config of the lost clone', async () => {
    const fixture = await createFixture();
    const first = worker(fixture, 'worker-1');
    const workspace = await first.manager.createWorkspace('run-1', 'factory/run-1');
    await writeFile(path.join(workspace.path, 'feature.txt'), 'candidate\n');
    const { commitSha } = await first.manager.commit(workspace, 'feat: candidate');
    // The bundle is saved from a pristine clone, so place the canaries outside the tree.
    await git(['config', 'flowly.canary', 'CONFIG-CANARY'], workspace.path);
    await writeFile(path.join(workspace.path, '.git/hooks/post-checkout'), '#!/bin/sh\n# HOOK\n');
    await writeFile(path.join(workspace.path, '.git/info/exclude'), 'secret.env\n');
    await writeFile(path.join(workspace.path, 'secret.env'), 'TOKEN=UNTRACKED-CANARY\n');
    const artifact = (await first.manager.saveCandidate(workspace, commitSha))!;

    const bundle = await readFile(bundlePath(fixture, artifact));
    for (const canary of ['CONFIG-CANARY', 'HOOK', 'UNTRACKED-CANARY']) {
      assert.equal(bundle.includes(canary), false, canary);
    }
    const restored = await restoreOn(worker(fixture, 'worker-2').manager, artifact);
    assert.equal(await read(restored.path, 'feature.txt'), 'candidate\n');
    await assert.rejects(access(path.join(restored.path, 'secret.env')), /ENOENT/);
    await assert.rejects(access(path.join(restored.path, '.git/hooks/post-checkout')), /ENOENT/);
  });

  test('a missing or corrupt artifact fails closed and leaves the clone at its base', async () => {
    const fixture = await createFixture();
    const artifact = await saveCandidate(worker(fixture, 'worker-1').manager, 'run-1', 'one');
    const file = bundlePath(fixture, artifact);
    const bytes = await readFile(file);
    bytes[bytes.length - 1] ^= 1;
    await writeFile(file, bytes);
    const second = worker(fixture, 'worker-2').manager;
    await assert.rejects(restoreOn(second, artifact), /is corrupt/);

    await rm(file);
    await assert.rejects(restoreOn(second, artifact), CandidateRestoreError);
    await assert.rejects(restoreOn(second, artifact), /is missing/);
    const workspace = await second.createWorkspace(artifact.workspaceId, 'factory/run-1');
    assert.equal(await git(['rev-parse', 'HEAD'], workspace.path), artifact.baseSha);
  });

  test('a moved base fails closed', async () => {
    const fixture = await createFixture();
    const artifact = await saveCandidate(worker(fixture, 'worker-1').manager, 'run-1', 'one');
    await writeFile(path.join(fixture.source, 'README.md'), '# Moved\n');
    await git(['commit', '-am', 'move main'], fixture.source);

    await assert.rejects(
      restoreOn(worker(fixture, 'worker-2').manager, artifact),
      new RegExp(`Base origin/main moved from ${artifact.baseSha}`),
    );
  });

  test('a stale lease attempt cannot restore into a workspace a newer attempt holds', async () => {
    const fixture = await createFixture();
    const artifact = await saveCandidate(worker(fixture, 'worker-1').manager, 'run-1', 'one');
    const second = worker(fixture, 'worker-2').manager;
    const workspace = await second.createWorkspace(
      artifact.workspaceId,
      'factory/run-1',
      'origin/main',
      3,
    );

    await assert.rejects(
      second.restoreCandidate(workspace, artifact, 2),
      FactoryWorkspaceFencedError,
    );
    assert.equal(await git(['rev-parse', 'HEAD'], workspace.path), artifact.baseSha);
    await second.restoreCandidate(workspace, artifact, 3);
    assert.equal(await read(workspace.path, 'feature.txt'), 'one\n');
  });

  test('concurrent restores each get their own run candidate and never another run artifact', async () => {
    const fixture = await createFixture();
    const first = worker(fixture, 'worker-1').manager;
    const one = await saveCandidate(first, 'run-1', 'one');
    const two = await saveCandidate(first, 'run-2', 'two');
    const second = worker(fixture, 'worker-2').manager;

    const [restoredOne, restoredTwo] = await Promise.all([
      restoreOn(second, one),
      restoreOn(second, two),
    ]);
    assert.equal(await read(restoredOne.path, 'feature.txt'), 'one\n');
    assert.equal(await read(restoredTwo.path, 'feature.txt'), 'two\n');

    const third = worker(fixture, 'worker-3').manager;
    const workspace = await third.createWorkspace('run-2', 'factory/run-2');
    await assert.rejects(
      third.restoreCandidate(workspace, one),
      /belongs to jellydn\/flowly workspace run-1, not run-2/,
    );
    assert.equal(await git(['rev-parse', 'HEAD'], workspace.path), two.baseSha);
  });
});

type Fixture = { root: string; remote: string; source: string; candidates: string };

async function createFixture(): Promise<Fixture> {
  const root = await mkdtemp(path.join(tmpdir(), 'flowly-candidate-restore-'));
  temporaryDirectories.push(root);
  const remote = path.join(root, 'remote.git');
  const source = path.join(root, 'source');
  await git(['init', '--bare', '--initial-branch=main', remote], root);
  await git(['clone', remote, source], root);
  await git(['checkout', '-B', 'main'], source);
  await writeFile(path.join(source, 'README.md'), '# Fixture\n');
  await git(['add', 'README.md'], source);
  await git(['commit', '-m', 'Initial commit'], source);
  await git(['push', '--set-upstream', 'origin', 'main'], source);
  return { root, remote, source, candidates: path.join(root, 'candidates') };
}

/** A worker with its own clone root; by default it also has its own workspace records. */
function worker(fixture: Fixture, name: string, store = new MemoryFactoryWorkspaceStore()) {
  const root = path.join(fixture.root, name);
  const manager = new FactoryWorkspaceManager({
    git: new FactoryGitAdapter({ sourceRepository: fixture.source, workspaceRoot: root }),
    store,
    artifacts: new FileCandidateArtifactStore(fixture.candidates),
    workspaceRoot: root,
    repositoryId: 'jellydn/flowly',
  });
  return { root, manager };
}

async function saveCandidate(
  manager: FactoryWorkspaceManager,
  id: string,
  content: string,
): Promise<CandidateArtifact> {
  const workspace = await manager.createWorkspace(id, `factory/${id}`);
  await writeFile(path.join(workspace.path, 'feature.txt'), `${content}\n`);
  const { commitSha } = await manager.commit(workspace, `feat: ${content}`);
  return (await manager.saveCandidate(workspace, commitSha))!;
}

async function restoreOn(manager: FactoryWorkspaceManager, artifact: CandidateArtifact) {
  const workspace = await manager.createWorkspace(
    artifact.workspaceId,
    `factory/${artifact.workspaceId}`,
  );
  await manager.restoreCandidate(workspace, artifact);
  return workspace;
}

function bundlePath(fixture: Fixture, artifact: CandidateArtifact): string {
  return path.join(fixture.candidates, `${artifact.digest.slice('sha256:'.length)}.bundle`);
}

async function remoteHas(fixture: Fixture, branch: string): Promise<boolean> {
  return (await git(['ls-remote', '--heads', fixture.remote, branch], fixture.root)) !== '';
}

function read(directory: string, file: string): Promise<string> {
  return readFile(path.join(directory, file), 'utf8');
}

function passed(command: string) {
  return { command, exitCode: 0, stdout: '', stderr: '', durationMs: 1, timedOut: false };
}

async function plannedRun(store: MemoryFactoryRunStore) {
  const orchestrator = new FactoryOrchestrator(store);
  const { run } = await orchestrator.start({
    issueNumber: 182,
    title: 'Restore candidate evidence',
    body: 'Restore the candidate on a second worker.',
    repository: 'jellydn/flowly',
  });
  await orchestrator.classify(run.id, {
    actionable: true,
    type: 'feature',
    priority: 'high',
    complexity: 'medium',
    missingInformation: [],
  });
  await orchestrator.plan(run.id, {
    summary: 'Add a feature file',
    steps: ['Write feature.txt'],
    acceptanceCriteria: [{ description: 'Checks pass.' }],
    verificationCommands: ['npm test'],
  });
  await orchestrator.recordAutonomyAudit(run.id, {
    policyVersion: 'test-v1',
    evidence: {
      runsConsidered: 0,
      verificationSamples: 0,
      verificationSuccesses: 0,
      verificationSuccessRate: 0,
      reviewSamples: 0,
      reviewReady: 0,
      reviewReadyRate: 0,
      publicationSamples: 0,
      publicationSuccesses: 0,
      publicationSuccessRate: 0,
      events: [],
    },
    effectiveLevel: 'implement-and-verify',
    explanation: ['Test policy.'],
    gateDecisions: [],
  });
  const planned = await orchestrator.recordAutonomyGate(run.id, 'implementation', {
    allowed: true,
    manualConfirmation: false,
    reason: 'Test policy allows implementation.',
  });
  return { orchestrator, run: planned };
}

async function git(args: string[], cwd: string): Promise<string> {
  const { stdout } = await execFileAsync(
    'git',
    ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.com', ...args],
    { cwd, encoding: 'utf8' },
  );
  return stdout.trim();
}
