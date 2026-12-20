import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { PROVIDER_PRICING_VERSION, type ModelCallFn } from '../eval/framework/providers.ts';
import {
  StoredFactoryEventLog,
  projectFactoryRun,
  type FactoryRunEvent,
} from '../factory/events.ts';
import type { FactoryImplementer, FactoryVerifier } from '../factory/implementation.ts';
import { createModelFactoryClassifier } from '../factory/model-adapters.ts';
import { FactoryOrchestrator } from '../factory/orchestrator.ts';
import { MemoryFactoryRunStore } from '../factory/store.ts';
import type { FactoryTask, ImplementationPlan } from '../factory/types.ts';
import {
  meterImplementer,
  meterModelCall,
  meterVerifier,
  recordUsageInRun,
} from '../factory/usage.ts';

const task: FactoryTask = {
  issueNumber: 242,
  title: 'Record usage',
  body: 'Record model usage and cost.',
  repository: 'jellydn/flowly',
};
const CLASSIFICATION = JSON.stringify({
  actionable: true,
  type: 'feature',
  priority: 'high',
  complexity: 'medium',
  missingInformation: [],
});

async function setup() {
  const store = new MemoryFactoryRunStore();
  const { run } = await new FactoryOrchestrator(store).start(task);
  const sink = recordUsageInRun(store, new StoredFactoryEventLog(store, task.repository), task);
  let clock = 1_000;
  const now = () => (clock += 250);
  const usageEvents = async (): Promise<FactoryRunEvent[]> =>
    ((await store.load(run.id))?.events ?? []).filter((event) => event.type === 'usage.recorded');
  const allEvents = async () => (await store.load(run.id))?.events ?? [];
  return { sink, now, usageEvents, allEvents };
}

describe('factory usage events', () => {
  test('records provider-billed cost as reported and sums calls in the projection', async () => {
    const { sink, now, usageEvents, allEvents } = await setup();
    const usages = [
      { inputTokens: 1200, outputTokens: 300, billedCostUsd: 0.25 },
      { inputTokens: 800, outputTokens: 100, billedCostUsd: 0.5 },
    ];
    const provider: ModelCallFn = async () => ({
      content: CLASSIFICATION,
      usage: usages.shift(),
    });
    const classifier = createModelFactoryClassifier(
      meterModelCall(provider, { stage: 'classifier', model: 'openai/gpt-x', sink, now }),
    );

    await classifier.classify(task);
    await classifier.classify(task);

    const [first] = await usageEvents();
    assert.equal(first?.stage, 'classifier');
    assert.deepEqual(first?.metadata, {
      outcome: 'completed',
      usage: {
        model: 'openai/gpt-x',
        durationMs: 250,
        inputTokens: 1200,
        outputTokens: 300,
        cost: 0.25,
        costSource: 'reported',
        unknown: [],
      },
    });
    const usage = projectFactoryRun(await allEvents()).usage;
    assert.equal(usage.cost, 0.75);
    assert.equal(usage.inputTokens, 2000);
    assert.deepEqual(usage.unknown, []);
  });

  test('estimates cost from registry pricing and records the pricing version', async () => {
    const { sink, now, usageEvents } = await setup();
    const provider: ModelCallFn = async () => ({
      content: CLASSIFICATION,
      usage: { inputTokens: 2000, outputTokens: 500 },
    });
    // openai list price: 0.0025 USD per 1K input, 0.01 USD per 1K output tokens.
    await createModelFactoryClassifier(
      meterModelCall(provider, { stage: 'classifier', model: 'openai/gpt-x', sink, now }),
    ).classify(task);

    const usage = (await usageEvents())[0]?.metadata.usage as Record<string, unknown>;
    assert.equal(usage.costSource, 'estimated');
    assert.equal(usage.pricingVersion, PROVIDER_PRICING_VERSION);
    assert.ok(Math.abs((usage.cost as number) - 0.01) < 1e-12, `cost ${String(usage.cost)}`);
  });

  test('keeps cost unknown, never zero, without a bill or pricing', async () => {
    const { sink, now, usageEvents, allEvents } = await setup();
    const unpriced: ModelCallFn = async () => ({
      content: CLASSIFICATION,
      usage: { inputTokens: 10, outputTokens: 5 },
    });
    const silent: ModelCallFn = async () => ({ content: CLASSIFICATION });
    // Without `provider/`, "openaix" must not be read as the priced "openai".
    await createModelFactoryClassifier(
      meterModelCall(unpriced, { stage: 'classifier', model: 'openaix', sink, now }),
    ).classify(task);
    await createModelFactoryClassifier(
      meterModelCall(unpriced, { stage: 'classifier', model: 'acme/model', sink, now }),
    ).classify(task);
    await createModelFactoryClassifier(
      meterModelCall(silent, { stage: 'classifier', model: 'openai/gpt-x', sink, now }),
    ).classify(task);

    const [unpricedUsage, noProviderUsage, silentUsage] = (await usageEvents()).map(
      (event) => event.metadata.usage as Record<string, unknown>,
    );
    assert.equal(unpricedUsage?.costSource, 'unknown');
    assert.equal('cost' in unpricedUsage!, false);
    assert.deepEqual(unpricedUsage?.unknown, ['cost']);
    assert.equal(noProviderUsage?.costSource, 'unknown');
    assert.deepEqual(silentUsage?.unknown, ['tokens', 'cost']);
    const projected = projectFactoryRun(await allEvents()).usage;
    assert.equal(projected.cost, undefined);
    assert.ok(projected.unknown.includes('cost'));
  });

  test('failed and cancelled attempts keep their usage and their error', async () => {
    const { sink, now, usageEvents } = await setup();
    const prose: ModelCallFn = async () => ({
      content: `Result: ${CLASSIFICATION}`,
      usage: { inputTokens: 100, outputTokens: 20, billedCostUsd: 0.125 },
    });
    await assert.rejects(
      createModelFactoryClassifier(
        meterModelCall(prose, { stage: 'classifier', model: 'openai/gpt-x', sink, now }),
      ).classify(task),
      /no prose/,
    );
    const controller = new AbortController();
    const aborted: ModelCallFn = async () => {
      controller.abort();
      throw new Error('aborted by caller');
    };
    await assert.rejects(
      meterModelCall(aborted, { stage: 'planner', model: 'openai/gpt-x', sink, now })(
        'plan',
        controller.signal,
      ),
      /aborted by caller/,
    );
    const implementer: FactoryImplementer = {
      async implement() {
        throw new Error('implementer timed out');
      },
    };
    await assert.rejects(
      meterImplementer(implementer, {
        model: 'openai/gpt-x',
        executor: 'smolvm',
        sink,
        now,
      }).implement({
        task,
        plan: {} as ImplementationPlan,
        workspace: { id: 'w', path: '/tmp/w', branch: 'factory/242', baseRef: 'origin/main' },
      }),
      /implementer timed out/,
    );

    const [parseFailure, cancelled, implementerFailure] = (await usageEvents()).map(
      (event) => event.metadata,
    );
    const usageOf = (metadata: Record<string, unknown> | undefined) =>
      metadata?.usage as Record<string, unknown> | undefined;
    // The provider call completed and billed, though the stage then failed on its reply.
    assert.equal(usageOf(parseFailure)?.cost, 0.125);
    assert.equal(cancelled?.outcome, 'cancelled');
    assert.deepEqual(usageOf(cancelled)?.unknown, ['tokens', 'cost']);
    assert.equal(implementerFailure?.outcome, 'failed');
    assert.deepEqual(implementerFailure?.compute, { executor: 'smolvm', durationMs: 250 });
    assert.equal(usageOf(implementerFailure)?.costSource, 'unknown');
  });

  test('records a repair round cost the implementer reports and still passes it on', async () => {
    const { sink, now, usageEvents } = await setup();
    const implementer: FactoryImplementer = {
      async implement(input) {
        input.reportUsage?.({ costUsd: 0.25, inputTokens: 1000, outputTokens: 200 });
        input.reportUsage?.({ costUsd: 0.5, inputTokens: 500, outputTokens: 100 });
      },
    };
    const spent: number[] = [];
    await meterImplementer(implementer, {
      model: 'openai/gpt-x',
      executor: 'local',
      sink,
      now,
    }).implement({
      task,
      plan: {} as ImplementationPlan,
      workspace: { id: 'w', path: '/tmp/w', branch: 'factory/242', baseRef: 'origin/main' },
      repair: { round: 2, reason: 'review', findings: ['Fix it.'], failedChecks: [] },
      reportUsage: (usage) => spent.push(usage.costUsd!),
    });

    const [event] = await usageEvents();
    assert.deepEqual(spent, [0.25, 0.5]);
    assert.equal(event?.metadata.repairRound, 2);
    assert.deepEqual(event?.metadata.usage, {
      model: 'openai/gpt-x',
      inputTokens: 1500,
      outputTokens: 300,
      cost: 0.75,
      costSource: 'reported',
      unknown: [],
    });
  });

  test('a negative or non-finite reported cost makes the implementer cost unknown', async () => {
    const { sink, now, usageEvents } = await setup();
    for (const bad of [-1, Number.NaN]) {
      await meterImplementer(
        {
          async implement(input) {
            input.reportUsage?.({ costUsd: 0.5 });
            input.reportUsage?.({ costUsd: bad });
          },
        },
        { model: 'openai/gpt-x', executor: 'local', sink, now },
      ).implement({
        task,
        plan: {} as ImplementationPlan,
        workspace: { id: 'w', path: '/tmp/w', branch: 'factory/242', baseRef: 'origin/main' },
      });
    }
    for (const event of await usageEvents()) {
      const usage = event.metadata.usage as Record<string, unknown>;
      assert.equal(usage.costSource, 'unknown');
      assert.equal('cost' in usage, false);
    }
  });

  test('a failed usage write does not fail a successful call', async () => {
    const sink = async () => {
      throw new Error('run store unavailable');
    };
    const call = meterModelCall(async () => ({ content: 'ok' }), {
      stage: 'reviewer',
      model: 'openai/gpt-x',
      sink,
    });
    assert.equal((await call('review')).content, 'ok');
  });

  test('records verifier compute time without a model cost', async () => {
    const { sink, now, usageEvents } = await setup();
    const verifier: FactoryVerifier = {
      async run(commands) {
        return commands.map((command) => ({
          command,
          exitCode: 1,
          stdout: '',
          stderr: '',
          durationMs: 1,
          timedOut: false,
        }));
      },
    };
    await meterVerifier(verifier, { executor: 'local', sink, now }).run(['npm test'], '/tmp/w');

    const [event] = await usageEvents();
    assert.equal(event?.stage, 'verifier');
    assert.deepEqual(event?.metadata, {
      outcome: 'completed',
      compute: { executor: 'local', durationMs: 250 },
    });
  });
});
