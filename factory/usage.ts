/**
 * Usage metering for factory stages (ADR 0026). Each model call and executor
 * run becomes one `usage.recorded` event, written when the call ends, so a
 * failed or cancelled stage keeps the usage it consumed.
 */

import { estimateCost } from '../eval/framework/metrics.ts';
import {
  PROVIDER_PRICING_VERSION,
  pricingForProvider,
  type ModelCallFn,
  type ModelUsage,
} from '../eval/framework/providers.ts';
import type { FactoryStage } from './capabilities.ts';
import type { FactoryEventLog, FactoryUsage } from './events.ts';
import type { FactoryExecutor } from './execution.ts';
import {
  validCostUsd,
  validTokens,
  type FactoryImplementer,
  type FactoryVerifier,
} from './implementation.ts';
import type { FactoryRunStore } from './store.ts';
import type { FactoryTask } from './types.ts';

/** Executor wall time. Kept apart from `usage` because no compute price exists yet. */
export type FactoryCompute = { executor: FactoryExecutor; durationMs: number };

export type FactoryUsageRecord = {
  stage: FactoryStage;
  outcome: 'completed' | 'failed' | 'cancelled';
  usage?: FactoryUsage;
  compute?: FactoryCompute;
  /** Set on an implementer run that is a repair round (ADR 0024). */
  repairRound?: number;
};

export type FactoryUsageSink = (record: FactoryUsageRecord) => Promise<void>;

type MeterOptions = { sink: FactoryUsageSink; now?: () => number };

/**
 * Convert one provider reply into usage. A provider-billed cost is
 * `reported`; otherwise known tokens and registry pricing give an `estimated`
 * cost with its pricing version; otherwise the cost is `unknown`, not zero.
 */
export function modelCallUsage(
  model: string,
  reported: ModelUsage | undefined,
  durationMs?: number,
): FactoryUsage {
  const usage: FactoryUsage = { model, unknown: [] };
  if (durationMs !== undefined) usage.durationMs = durationMs;
  const { inputTokens, outputTokens, billedCostUsd } = reported ?? {};
  if (inputTokens !== undefined) usage.inputTokens = inputTokens;
  if (outputTokens !== undefined) usage.outputTokens = outputTokens;
  if (inputTokens === undefined || outputTokens === undefined) usage.unknown.push('tokens');
  // A model without `provider/` has no registry price, so its cost is not estimated.
  const separator = model.indexOf('/');
  const pricing = separator > 0 ? pricingForProvider(model.slice(0, separator)) : undefined;
  if (billedCostUsd !== undefined && Number.isFinite(billedCostUsd)) {
    usage.cost = billedCostUsd;
    usage.costSource = 'reported';
  } else if (pricing && inputTokens !== undefined && outputTokens !== undefined) {
    usage.cost = estimateCost(inputTokens, outputTokens, pricing);
    usage.costSource = 'estimated';
    usage.pricingVersion = PROVIDER_PRICING_VERSION;
  } else {
    usage.costSource = 'unknown';
    usage.unknown.push('cost');
  }
  return usage;
}

/** Record the usage of every call through `call`, including calls that throw. */
export function meterModelCall(
  call: ModelCallFn,
  options: MeterOptions & { stage: FactoryStage; model: string },
): ModelCallFn {
  return (prompt, signal) =>
    measure(
      options,
      options.stage,
      () => call(prompt, signal),
      (result, durationMs) => ({ usage: modelCallUsage(options.model, result?.usage, durationMs) }),
      signal,
    );
}

/**
 * Record executor time of each implementation attempt, also of a repair round
 * (ADR 0024). Tokens and cost are `reported` when the implementer reports
 * them through `reportUsage` (ADR 0037); a report without a valid value makes
 * that value unknown for the whole attempt.
 */
export function meterImplementer(
  implementer: FactoryImplementer,
  options: MeterOptions & { model: string; executor: FactoryExecutor },
): FactoryImplementer {
  return {
    implement: (input) => {
      // null: a report had no valid value, so the attempt's value is unknown.
      let costUsd: number | null | undefined;
      let tokens: { input: number; output: number } | null | undefined;
      return measure(
        options,
        'implementer',
        () =>
          implementer.implement({
            ...input,
            reportUsage: (usage) => {
              if (costUsd !== null) {
                costUsd = validCostUsd(usage.costUsd) ? (costUsd ?? 0) + usage.costUsd : null;
              }
              if (tokens !== null) {
                tokens =
                  validTokens(usage.inputTokens) && validTokens(usage.outputTokens)
                    ? {
                        input: (tokens?.input ?? 0) + usage.inputTokens,
                        output: (tokens?.output ?? 0) + usage.outputTokens,
                      }
                    : null;
              }
              input.reportUsage?.(usage);
            },
          }),
        (_result, durationMs) => {
          const usage: FactoryUsage = { model: options.model, unknown: [] };
          if (tokens) {
            usage.inputTokens = tokens.input;
            usage.outputTokens = tokens.output;
          } else usage.unknown.push('tokens');
          if (typeof costUsd === 'number') {
            usage.cost = costUsd;
            usage.costSource = 'reported';
          } else {
            usage.costSource = 'unknown';
            usage.unknown.push('cost');
          }
          return {
            usage,
            compute: { executor: options.executor, durationMs },
            ...(input.repair ? { repairRound: input.repair.round } : {}),
          };
        },
      );
    },
    abandon: implementer.abandon && ((runId) => implementer.abandon!(runId)),
  };
}

/** Record executor time of each verification run. Checks use no model. */
export function meterVerifier(
  verifier: FactoryVerifier,
  options: MeterOptions & { executor: FactoryExecutor },
): FactoryVerifier {
  return {
    run: (commands, workspacePath, runOptions) =>
      measure(
        options,
        'verifier',
        () => verifier.run(commands, workspacePath, runOptions),
        (_result, durationMs) => ({ compute: { executor: options.executor, durationMs } }),
      ),
  };
}

/**
 * Append usage records to the factory run of `task`, labeled with the run's
 * current attempt. The event log retries on a concurrent run write.
 */
export function recordUsageInRun(
  store: FactoryRunStore,
  log: FactoryEventLog,
  task: Pick<FactoryTask, 'repository' | 'issueNumber'>,
  now: () => number = Date.now,
): FactoryUsageSink {
  return async (record) => {
    const run = await store.findByIssue(task.repository, task.issueNumber);
    if (!run) {
      throw new Error(`No factory run for ${task.repository}#${task.issueNumber} to record usage.`);
    }
    const { stage, ...metadata } = record;
    await log.append({
      runId: run.id,
      stage,
      type: 'usage.recorded',
      timestamp: now(),
      attempt: Math.max(1, ...(run.events ?? []).map((event) => event.attempt)),
      summary: usageSummary(record),
      metadata,
    });
  };
}

async function measure<T>(
  options: MeterOptions,
  stage: FactoryStage,
  work: () => Promise<T>,
  describe: (
    result: T | undefined,
    durationMs: number,
  ) => Pick<FactoryUsageRecord, 'usage' | 'compute' | 'repairRound'>,
  signal?: AbortSignal,
): Promise<T> {
  const now = options.now ?? Date.now;
  const startedAt = now();
  // Usage is best-effort: a failed write must not change the stage outcome. A
  // missing record makes that attempt's cost unknown in the metrics, not zero.
  const record = (outcome: FactoryUsageRecord['outcome'], result: T | undefined) =>
    options.sink({ stage, outcome, ...describe(result, now() - startedAt) }).catch((error) => {
      const reason = error instanceof Error ? error.message : String(error);
      console.error(`[flowly-factory] ${stage} usage not recorded: ${reason}`);
    });
  let result: T;
  try {
    result = await work();
  } catch (error) {
    await record(signal?.aborted ? 'cancelled' : 'failed', undefined);
    throw error;
  }
  await record('completed', result);
  return result;
}

function usageSummary(record: FactoryUsageRecord): string {
  const parts = [`${record.stage} ${record.outcome}`];
  const usage = record.usage;
  if (usage?.cost !== undefined) parts.push(`${usage.costSource} cost ${usage.cost} USD`);
  else if (usage) parts.push('unknown cost');
  if (record.compute) {
    parts.push(`${record.compute.executor} compute ${record.compute.durationMs} ms`);
  }
  return `Usage: ${parts.join(', ')}.`;
}
