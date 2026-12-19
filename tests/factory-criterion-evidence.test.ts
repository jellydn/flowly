import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  criteriaVerified,
  criterionEvidence,
  type CriterionStatus,
} from '../factory/criterion-evidence.ts';
import { explainFactoryRun } from '../factory/events.ts';
import { FactoryOrchestrator } from '../factory/orchestrator.ts';
import { renderFactoryPrBody } from '../factory/publisher.ts';
import { MemoryFactoryRunStore } from '../factory/store.ts';
import type { CheckEvidence } from '../factory/trusted-checks.ts';
import type { AcceptanceCriterion, FactoryRun } from '../factory/types.ts';

const CANDIDATE = 'c'.repeat(40);
const OLDER = 'b'.repeat(40);

function evidence(overrides: Partial<CheckEvidence> = {}): CheckEvidence {
  return {
    policyDigest: 'none',
    imageDigest: 'sha256:image',
    baseSha: 'a'.repeat(40),
    candidateSha: CANDIDATE,
    mandatory: [],
    changedDefinitions: [],
    checks: [
      { command: 'npm test', exitCode: 0, timedOut: false, durationMs: 10 },
      { command: 'npm run lint', exitCode: 1, timedOut: false, durationMs: 10 },
      { command: 'npm run e2e', exitCode: 0, timedOut: true, durationMs: 10 },
    ],
    ...overrides,
  };
}

function statusOf(criterion: AcceptanceCriterion, checkEvidence?: CheckEvidence): CriterionStatus {
  const run: FactoryRun = {
    id: 'run',
    task: { issueNumber: 1, title: 't', body: 'b', repository: 'jellydn/flowly' },
    state: 'reviewing',
    version: 1,
    updatedAt: 0,
    plan: { summary: 's', steps: [], acceptanceCriteria: [criterion], verificationCommands: [] },
    implementation: {
      workspaceId: 'w',
      commitSha: CANDIDATE,
      changedFiles: ['tests/new.test.ts', 'docs/guide/intro.md'],
      commands: [],
      ...(checkEvidence ? { evidence: checkEvidence } : {}),
    },
  };
  return criterionEvidence(run)[0]!.status;
}

describe('acceptance-criterion evidence', () => {
  test('only trusted evidence for the exact candidate passes a criterion', () => {
    const cases: Array<[string, AcceptanceCriterion, CheckEvidence | undefined, CriterionStatus]> =
      [
        ['passing check', { description: 'd', checks: ['npm test'] }, evidence(), 'passed'],
        ['missing evidence', { description: 'd', checks: ['npm test'] }, undefined, 'unverified'],
        ['failed check', { description: 'd', checks: ['npm run lint'] }, evidence(), 'failed'],
        // A timeout fails even with exit code 0 (ADR 0023).
        ['timed-out check', { description: 'd', checks: ['npm run e2e'] }, evidence(), 'failed'],
        [
          'stale evidence for an older candidate',
          { description: 'd', checks: ['npm test'] },
          evidence({ candidateSha: OLDER }),
          'unverified',
        ],
        [
          'check that did not run',
          { description: 'd', checks: ['npm run build'] },
          evidence(),
          'unverified',
        ],
        [
          'passing check whose definition changed',
          { description: 'd', checks: ['npm test'] },
          evidence({ changedDefinitions: ['package.json'] }),
          'unverified',
        ],
        // One failed part fails the criterion even when another part passes.
        [
          'pass and fail',
          { description: 'd', checks: ['npm test', 'npm run lint'] },
          evidence(),
          'failed',
        ],
        [
          'changed artifact',
          { description: 'd', artifacts: ['tests/new.test.ts'] },
          evidence(),
          'passed',
        ],
        [
          'changed artifact directory',
          { description: 'd', artifacts: ['docs/guide'] },
          evidence(),
          'passed',
        ],
        [
          'artifact not in the candidate',
          { description: 'd', artifacts: ['tests/new'] },
          evidence(),
          'unverified',
        ],
        [
          'passing check that also needs a person',
          { description: 'd', checks: ['npm test'], manualReview: true },
          evidence(),
          'unverified',
        ],
        // The reviewer's opinion never counts, so an unmapped criterion stays unverified.
        ['no mapped evidence', { description: 'd' }, evidence(), 'unverified'],
      ];
    for (const [name, criterion, checkEvidence, expected] of cases) {
      assert.equal(statusOf(criterion, checkEvidence), expected, name);
    }
  });

  test('a required unresolved criterion prevents verified completion', () => {
    const passed = { number: 1, description: 'a', status: 'passed' as const, evidence: [] };
    assert.equal(criteriaVerified([passed]), true);
    assert.equal(criteriaVerified([passed, { ...passed, number: 2, status: 'unverified' }]), false);
    assert.equal(criteriaVerified([]), false);
  });

  test('an audited manual decision resolves a criterion only for its candidate', async () => {
    const store = new MemoryFactoryRunStore();
    const orchestrator = new FactoryOrchestrator(store, { now: () => 1_000 });
    const run = await reviewingRun(orchestrator);
    const decision = { number: 3, decision: 'passed' as const, by: 'owner', note: 'Read it.' };
    // While the factory job can still write the run, a decision would race it.
    await assert.rejects(
      orchestrator.decideCriterion(run.id, decision),
      /is reviewing; expected completed/,
    );
    const before = renderFactoryPrBody(await reviewed(orchestrator, run.id));
    await orchestrator.recordDraftPr(run.id, 255);
    await orchestrator.complete(run.id);

    await assert.rejects(
      orchestrator.decideCriterion(run.id, {
        number: 2,
        decision: 'passed',
        by: 'owner',
        note: 'Looks fine.',
      }),
      /failed trusted evidence; a manual decision cannot pass it/,
    );
    assert.match(before, /1 passed, 1 failed, 1 unverified\. Verified completion: no\./);
    assert.match(before, /- \*\*unverified\*\* The docs explain the change\./);
    assert.match(before, /Reviewer: satisfied\. Docs updated\./);

    const decided = await orchestrator.decideCriterion(run.id, {
      number: 3,
      decision: 'passed',
      by: 'owner',
      note: 'Read the new guide.',
    });
    assert.deepEqual(
      criterionEvidence(decided).map((criterion) => criterion.status),
      ['passed', 'failed', 'passed'],
    );
    const intervention = decided.events!.at(-1)!;
    assert.equal(intervention.type, 'operator.intervened');
    assert.equal(intervention.metadata.kind, 'criterion-review');
    assert.equal(intervention.metadata.candidateSha, CANDIDATE);
    assert.equal(intervention.metadata.verified, false);
    const explained = explainFactoryRun(decided.events!);
    assert.match(explained, /^Acceptance criteria: 2 passed, 1 failed, 0 unverified\./m);
    assert.match(explained, /^Criterion 3 passed: The docs explain the change\.$/m);
    assert.match(
      explained,
      /^ {2}Evidence: Manual decision by owner: passed\. Read the new guide\.$/m,
    );

    // A new candidate makes the decision stale; it no longer resolves the criterion.
    const changed = {
      ...decided,
      implementation: { ...decided.implementation!, commitSha: OLDER },
    };
    const [, , docs] = criterionEvidence(changed);
    assert.equal(docs!.status, 'unverified');
    assert.match(docs!.evidence.join('\n'), /Stale manual decision by owner/);
  });
});

async function reviewingRun(orchestrator: FactoryOrchestrator): Promise<FactoryRun> {
  const { run } = await orchestrator.start({
    issueNumber: 203,
    title: 'Criterion evidence',
    body: 'Show it.',
    repository: 'jellydn/flowly',
  });
  await orchestrator.classify(run.id, {
    actionable: true,
    type: 'feature',
    priority: 'medium',
    complexity: 'small',
    missingInformation: [],
  });
  await orchestrator.plan(run.id, {
    summary: 'Show criterion evidence',
    steps: ['Render it'],
    acceptanceCriteria: [
      { description: 'Tests pass.', checks: ['npm test'] },
      { description: 'Lint passes.', checks: ['npm run lint'] },
      { description: 'The docs explain the change.', manualReview: true },
    ],
    verificationCommands: ['npm test', 'npm run lint'],
  });
  await orchestrator.beginImplementation(run.id);
  await orchestrator.recordImplementation(run.id, {
    workspaceId: 'factory-run-203',
    commitSha: CANDIDATE,
    changedFiles: ['factory/publisher.ts'],
    commands: [{ command: 'npm test', exitCode: 0 }],
    evidence: evidence(),
  });
  return orchestrator.recordVerification(run.id, true);
}

function reviewed(orchestrator: FactoryOrchestrator, id: string): Promise<FactoryRun> {
  return orchestrator.recordReview(id, {
    readyForHumanReview: true,
    acceptanceCriteria: [
      { description: 'Tests pass.', satisfied: true, evidence: 'Tests ran.' },
      // The reviewer's claim does not turn a failed check into a pass.
      { description: 'Lint passes.', satisfied: true, evidence: 'Lint is clean.' },
      { description: 'The docs explain the change.', satisfied: true, evidence: 'Docs updated.' },
    ],
    summary: 'Ready.',
    unresolvedFindings: [],
  });
}
