import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { FileRepositoryMemoryStore } from '../memory/store.ts';
import {
  adoptLegacyState,
  projectContextFromEnv,
  registerProject,
  resolveProject,
  type ProjectBinding,
} from '../projects/registry.ts';
import { noFailureInjection } from '../reliability/failure-injection.ts';
import { createReliabilityLogger } from '../reliability/observability.ts';
import { createInspectionRegistry } from '../tools/inspection-registry.ts';
import {
  createDebugLogger,
  createRepositoryReaderSync,
  createStepBudget,
} from '../tools/repository.ts';
import { runTool } from './helpers.ts';

const retryConfig = { maxAttempts: 1, initialDelayMs: 0, maxDelayMs: 1, timeoutMs: 5_000 };
const CANARY = { a: 'CANARYALPHA7Q', b: 'CANARYBRAVO3Z' };

let base: string;
let home: string;
let a: ProjectBinding;
let b: ProjectBinding;

/** Same basename `app` and same file layout; only the synthetic canary differs. */
async function createProject(parent: string, canary: string, git: boolean): Promise<string> {
  const root = path.join(base, parent, 'app');
  await mkdir(path.join(root, 'src'), { recursive: true });
  await writeFile(path.join(root, 'src', 'marker.ts'), `export const marker = '${canary}';\n`);
  await writeFile(path.join(root, 'README.md'), `# app\n\nThe marker module exports ${canary}.\n`);
  if (git) execFileSync('git', ['init', '-q', root]);
  return root;
}

function envFor(project: ProjectBinding, extra: Record<string, string> = {}) {
  return { FLOWLY_HOME: home, FLOWLY_PROJECT: project.id, ...extra };
}

before(async () => {
  base = realpathSync(await mkdtemp(path.join(tmpdir(), 'flowly-projects-')));
  home = path.join(base, 'flowly-home');
  a = registerProject(home, await createProject('a', CANARY.a, true));
  b = registerProject(home, await createProject('b', CANARY.b, false));
});

after(async () => {
  await rm(base, { recursive: true, force: true });
});

describe('project registry', () => {
  test('assigns opaque IDs, not basenames, and records Git identity only for Git roots', () => {
    assert.notEqual(a.id, b.id);
    assert.ok(!a.id.includes('app') && !b.id.includes('app'));
    assert.equal(path.basename(a.root), path.basename(b.root));
    assert.ok(a.gitCommonDir?.endsWith(`${path.sep}.git`));
    assert.equal(b.gitCommonDir, undefined);
  });

  test('two same-named projects keep separate readers and indexes without switching cwd', async () => {
    const cwdBefore = process.cwd();
    const answers: Record<string, string> = {};
    for (const [name, project] of [
      ['a', a],
      ['b', b],
    ] as const) {
      const context = projectContextFromEnv(envFor(project));
      assert.ok(context);
      const tools = createInspectionRegistry({
        repository: createRepositoryReaderSync(context.cwd),
        budget: createStepBudget(4),
        debug: createDebugLogger(false),
        retryConfig,
        reliabilityLog: createReliabilityLogger(false),
        injector: noFailureInjection,
      });
      const retrieved = await runTool(tools.get('retrieve'), { query: 'marker module exports' });
      const searched = await runTool(tools.get('search_code'), {
        query: 'CANARY',
        path: '.',
        caseSensitive: false,
      });
      answers[name] = JSON.stringify([retrieved, searched]);
    }
    assert.match(answers.a, new RegExp(CANARY.a));
    assert.doesNotMatch(answers.a, new RegExp(CANARY.b));
    assert.match(answers.b, new RegExp(CANARY.b));
    assert.doesNotMatch(answers.b, new RegExp(CANARY.a));
    assert.equal(process.cwd(), cwdBefore);
    assert.equal(process.env.FLOWLY_PROJECT, undefined);
  });

  test('eval reports with the same suite and run layout stay in each project', () => {
    const env = Object.fromEntries(
      Object.entries(process.env).filter(
        ([name]) =>
          !/^(REPOSITORY_PATH|FLOWLY_EVAL_RESULTS_DIR|FLUE_EVAL_RESULTS_DIR|FLOWLY_MEMORY_STORE)$/.test(
            name,
          ),
      ),
    );
    const runIds: Record<string, string> = {};
    for (const project of [a, b]) {
      const result = spawnSync(
        'npx',
        ['tsx', 'scripts/flowly-eval.ts', 'run', 'eval/suites/sample.json', '--json'],
        { env: { ...env, ...envFor(project) }, encoding: 'utf8', timeout: 120_000 },
      );
      assert.equal(result.status, 0, result.stderr);
      runIds[project.id] = (JSON.parse(result.stdout) as Array<{ runId: string }>)[0].runId;
    }
    const report = (project: ProjectBinding, runId: string) =>
      spawnSync('npx', ['tsx', 'scripts/flowly-eval.ts', 'report', runId, '--json'], {
        env: { ...env, ...envFor(project) },
        encoding: 'utf8',
        timeout: 60_000,
      }).status;
    assert.equal(report(a, runIds[a.id]), 0);
    assert.equal(report(b, runIds[b.id]), 0);
    assert.notEqual(report(a, runIds[b.id]), 0, 'a project must not read another project report');
    assert.notEqual(report(b, runIds[a.id]), 0, 'a project must not read another project report');
  });

  test('legacy state is quarantined until explicitly adopted by one project', async () => {
    const legacy = path.join(base, 'legacy-instincts.json');
    await writeFile(
      legacy,
      JSON.stringify({ version: 1, repositoryId: 'legacy/CANARYLEGACY', instincts: [] }),
    );
    const storeFor = (project: ProjectBinding) =>
      new FileRepositoryMemoryStore(resolveProject(home, project.id).memoryStorePath);
    assert.equal(await storeFor(a).load(), null);

    adoptLegacyState(home, a.id, 'memory', legacy);
    assert.equal((await storeFor(a).load())?.repositoryId, 'legacy/CANARYLEGACY');
    assert.equal(await storeFor(b).load(), null);
    assert.throws(() => adoptLegacyState(home, a.id, 'memory', legacy), /already has memory/);
  });

  test('legacy eval results are adopted as a whole folder, never merged', async () => {
    const legacy = path.join(base, 'legacy-results');
    await mkdir(path.join(legacy, 'capstone'), { recursive: true });
    await writeFile(path.join(legacy, 'capstone', 'legacy-run.json'), '{"canary":"CANARYRESULTS"}');
    const fresh = registerProject(home, await createProject('fresh', 'CANARYFRESH', false));

    const target = adoptLegacyState(home, fresh.id, 'eval-results', legacy);
    assert.equal(target, resolveProject(home, fresh.id).evalResultsDir);
    assert.match(
      await readFile(path.join(target, 'capstone', 'legacy-run.json'), 'utf8'),
      /CANARYRESULTS/,
    );
    assert.deepEqual(await readdir(path.dirname(target)), ['eval-results']);

    // Project a already has reports from the eval test; adopting must not merge into them.
    const before = await readdir(path.join(resolveProject(home, a.id).evalResultsDir, 'capstone'));
    assert.throws(
      () => adoptLegacyState(home, a.id, 'eval-results', legacy),
      /already has eval-results/,
    );
    assert.deepEqual(
      await readdir(path.join(resolveProject(home, a.id).evalResultsDir, 'capstone')),
      before,
    );
  });
});

describe('project selection fails closed', () => {
  test('rejects unknown, malformed and legacy-mixed selections', () => {
    assert.throws(() => resolveProject(home, 'prj_0000000000000000'), /not registered/);
    assert.throws(() => resolveProject(home, '../app'), /not a valid project ID/);
    assert.throws(
      () => projectContextFromEnv(envFor(a, { REPOSITORY_PATH: b.root })),
      /cannot be combined with REPOSITORY_PATH/,
    );
    assert.equal(projectContextFromEnv({ FLOWLY_HOME: home }), undefined);
  });

  test('confines the explicit target cwd to the project root', async () => {
    await mkdir(path.join(base, 'a', 'app-2'), { recursive: true });
    await symlink(b.root, path.join(a.root, 'link-to-b'));
    assert.equal(resolveProject(home, a.id, 'src').cwd, path.join(a.root, 'src'));
    assert.throws(() => resolveProject(home, a.id, '../app-2'), /escapes/);
    assert.throws(() => resolveProject(home, a.id, '../../b/app'), /escapes/);
    assert.throws(() => resolveProject(home, a.id, b.root), /relative/);
    assert.throws(() => resolveProject(home, a.id, 'link-to-b'), /outside the project root/);
  });

  test('rejects overlapping roots but accepts a prefix-neighbor root', async () => {
    assert.throws(() => registerProject(home, path.join(a.root, 'src')), /overlaps/);
    assert.throws(() => registerProject(home, a.root), /overlaps/);
    assert.throws(() => registerProject(home, path.join(a.root, 'link-to-b')), /overlaps/);
    assert.throws(() => registerProject(path.join(b.root, '.flowly'), b.root), /FLOWLY_HOME/);
    const neighbor = registerProject(home, path.join(base, 'a', 'app-2'));
    assert.equal(neighbor.root, path.join(base, 'a', 'app-2'));
  });

  test('rejects a root replaced by a symlink or a changed Git identity', async () => {
    const moved = registerProject(home, await createProject('moved', 'CANARYMOVED', false));
    const original = moved.root;
    await rename(original, `${original}-real`);
    await symlink(`${original}-real`, original);
    assert.throws(() => resolveProject(home, moved.id), /no longer resolves/);

    await rm(original);
    assert.throws(() => resolveProject(home, moved.id), /missing/);

    await rename(`${original}-real`, original);
    execFileSync('git', ['init', '-q', original]);
    assert.throws(() => resolveProject(home, moved.id), /Git identity changed/);
  });
});
