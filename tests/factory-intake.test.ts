import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, test } from 'node:test';
import { intakeFactoryIssue } from '../factory/intake.ts';
import { FactoryOrchestrator } from '../factory/orchestrator.ts';
import { FileFactoryRunStore, MemoryFactoryRunStore } from '../factory/store.ts';

const task = {
  issueNumber: 94,
  title: 'Add factory pipeline',
  body: 'Implement it.',
  repository: 'jellydn/flowly',
};

describe('factory issue intake', () => {
  test('classifies an issue and publishes bounded progress through the trusted boundary', async () => {
    const messages: string[] = [];
    const result = await intakeFactoryIssue(task, {
      orchestrator: new FactoryOrchestrator(new MemoryFactoryRunStore()),
      classifier: {
        async classify() {
          return {
            actionable: true,
            type: 'feature',
            priority: 'high',
            complexity: 'large',
            missingInformation: [],
          };
        },
      },
      progress: {
        async publish(_task, body) {
          messages.push(body);
        },
      },
    });

    assert.equal(result.run.state, 'classified');
    assert.deepEqual(messages, [
      'Factory run started: classifying the issue.',
      'Factory classification complete: ready for planning.',
    ]);
  });

  test('stops non-actionable issues and does not classify duplicate deliveries twice', async () => {
    let classifications = 0;
    const messages: string[] = [];
    const orchestrator = new FactoryOrchestrator(new MemoryFactoryRunStore());
    const dependencies = {
      orchestrator,
      classifier: {
        async classify() {
          classifications += 1;
          return {
            actionable: false,
            type: 'feature' as const,
            priority: 'medium' as const,
            complexity: 'small' as const,
            missingInformation: ['Describe the expected behavior.'],
          };
        },
      },
      progress: {
        async publish(_task: typeof task, body: string) {
          messages.push(body);
        },
      },
    };

    const first = await intakeFactoryIssue(task, dependencies);
    const duplicate = await intakeFactoryIssue(task, dependencies);

    assert.equal(first.run.state, 'needs-input');
    assert.equal(duplicate.duplicate, true);
    assert.equal(classifications, 1);
    assert.match(messages.at(-1) ?? '', /Describe the expected behavior/);
  });

  test('resumes classification when a previous delivery stopped at queued', async () => {
    const orchestrator = new FactoryOrchestrator(new MemoryFactoryRunStore());
    await orchestrator.start(task);
    let classifications = 0;
    const result = await intakeFactoryIssue(task, {
      orchestrator,
      classifier: {
        async classify() {
          classifications += 1;
          return {
            actionable: true,
            type: 'feature',
            priority: 'high',
            complexity: 'large',
            missingInformation: [],
          };
        },
      },
      progress: { async publish() {} },
    });

    assert.equal(result.duplicate, true);
    assert.equal(result.run.state, 'classified');
    assert.equal(classifications, 1);
  });

  test('a redelivery reaches classification after the first classifier call failed (#275)', async () => {
    // The file store round-trips the run through JSON, which drops undefined audit fields.
    const directory = await mkdtemp(path.join(tmpdir(), 'flowly-intake-'));
    try {
      const orchestrator = new FactoryOrchestrator(new FileFactoryRunStore(directory));
      let calls = 0;
      const dependencies = {
        orchestrator,
        classifier: {
          async classify() {
            calls += 1;
            if (calls === 1) throw new Error('Provider returned 404');
            return {
              actionable: true,
              type: 'feature' as const,
              priority: 'high' as const,
              complexity: 'large' as const,
              missingInformation: [],
            };
          },
        },
        progress: { async publish() {} },
      };

      await assert.rejects(intakeFactoryIssue(task, dependencies), /Provider returned 404/);
      const result = await intakeFactoryIssue(task, dependencies);

      assert.equal(result.run.state, 'classified');
      assert.equal(calls, 2);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
