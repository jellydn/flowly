import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { parse } from 'yaml';

// Structure of the reusable factory workflow and the caller example that a
// target repository copies (ADR 0036). actionlint checks syntax; this checks
// the contract that a live run depends on.
type Step = {
  uses?: string;
  run?: string;
  with?: Record<string, unknown>;
  env?: Record<string, string>;
  'working-directory'?: string;
};
type Job = {
  if?: string;
  uses?: string;
  with?: Record<string, unknown>;
  permissions?: Record<string, string>;
  concurrency?: { group: string; 'cancel-in-progress': boolean };
  steps?: Step[];
};
type Workflow = { on: Record<string, unknown>; jobs: Record<string, Job> };

const read = (file: string) =>
  parse(readFileSync(new URL(`../.github/workflows/${file}`, import.meta.url), 'utf8')) as Workflow;

const reusable = read('factory.yml');
const caller = read('factory-caller.example');
const job = reusable.jobs.factory;
const steps = job.steps ?? [];

test('the caller example runs the reusable workflow on issues.labeled in the target', () => {
  assert.deepEqual(caller.on, { issues: { types: ['labeled'] } });
  const callerJob = caller.jobs.factory;
  const [workflow, ref] = callerJob.uses!.split('@');
  assert.equal(workflow, 'jellydn/flowly/.github/workflows/factory.yml');
  // Flowly's checkout must run the same code as the workflow the caller pinned.
  assert.equal(callerJob.with?.['flowly-ref'], ref);
  // A called workflow can only lower the caller's token permissions.
  assert.deepEqual(callerJob.permissions, job.permissions);
  // The same group on the caller and the called job deadlocks.
  assert.equal(callerJob.concurrency, undefined);
  assert.ok('workflow_call' in reusable.on);
});

test('the reusable job keeps one writer per issue and least permissions', () => {
  assert.match(job.if!, /github\.event\.label\.name == 'factory'/);
  assert.deepEqual(job.concurrency, {
    group: 'factory-${{ github.repository }}-${{ github.event.issue.number }}',
    'cancel-in-progress': false,
  });
  assert.deepEqual(job.permissions, {
    contents: 'write',
    'pull-requests': 'write',
    issues: 'write',
    checks: 'read',
    statuses: 'read',
  });
});

test('the target and Flowly check out into separate directories', () => {
  const checkouts = steps.filter((step) => step.uses?.startsWith('actions/checkout@'));
  assert.deepEqual(
    checkouts.map((step) => step.with),
    [
      {
        path: 'target',
        ref: '${{ inputs.base-branch }}',
        'fetch-depth': 0,
        'persist-credentials': false,
      },
      {
        repository: 'jellydn/flowly',
        ref: '${{ inputs.flowly-ref }}',
        path: 'flowly',
        'persist-credentials': false,
      },
    ],
  );
});

test('run-factory runs from the Flowly directory against the target', () => {
  const run = steps.find((step) => step.run === 'npm run run-factory');
  assert.ok(run, 'the job runs npm run run-factory');
  assert.equal(run['working-directory'], 'flowly');
  const env = run.env ?? {};
  assert.equal(env.REPOSITORY_PATH, '${{ github.workspace }}/target');
  assert.equal(env.GITHUB_REPOSITORY, '${{ github.repository }}');
  assert.equal(env.FACTORY_BASE_BRANCH, '${{ inputs.base-branch }}');
  assert.match(
    env.FACTORY_AUTONOMY_POLICY,
    /'\{0\}\/target\/\{1\}', github\.workspace, inputs\.autonomy-policy/,
  );
  assert.match(env.GITHUB_TOKEN, /steps\.app-token\.outputs\.token \|\| secrets\.GITHUB_TOKEN/);
  assert.equal(env.FLOWLY_VERIFIER, 'sandbox');
  const install = steps.find((step) => step.run === 'npm ci');
  assert.equal(install?.['working-directory'], 'flowly');
});
