/**
 * The usage line the implementer agent writes for one Flue response (ADR
 * 0037). It has no runner dependencies, so the agent can import it.
 */

import type { PromptUsage } from '@flue/runtime';
import type { FactoryImplementerUsage } from './implementation.ts';

/**
 * Cached prompt tokens count as input tokens. Flue prices a model from its
 * catalog and reads $0 for a model it does not know, so a zero cost with
 * tokens is left out: the cost is then unknown, and a repair spend limit stops
 * instead of counting it as free.
 */
export function implementerUsageReport(usage: PromptUsage): FactoryImplementerUsage {
  const unpriced = usage.cost.total === 0 && usage.totalTokens > 0;
  return {
    inputTokens: usage.input + usage.cacheRead + usage.cacheWrite,
    outputTokens: usage.output,
    ...(unpriced ? {} : { costUsd: usage.cost.total }),
  };
}
