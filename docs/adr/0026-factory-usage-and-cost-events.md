# 0026. Factory usage and cost events

Date: 2026-12-19

## Status

Accepted

## Context

ADR 0014 sets a target of 5 USD or less per accepted factory PR, and ADR 0025
(#183) computes that measure from run events. On main no factory stage writes
usage into run events, so every run reports its cost as unknown. The repair
loop (ADR 0024) reads its `maxSpendUsd` limit from the implementer's
`reportUsage` callback, which no production implementer calls yet.

The data exists at the call sites. The provider client returns
`ModelCallResult.usage` with tokens and, for some providers, a billed cost.
The eval provider registry (`eval/framework/providers.ts`) has list prices
per provider. The classifier, planner, and reviewer adapters drop the usage.
The implementer runs the Flue agent in a subprocess that reports no usage.

Run events are append-only and derived from run-state transitions. A model
call does not change the run state, and a call can fail after the provider
billed it, for example when the reply is not valid JSON.

## Decision

Each model call and each executor run writes one `usage.recorded` event when
it ends, with `metadata.outcome` set to `completed`, `failed`, or
`cancelled`. The event holds the usage of that call only, never a running
total.

- `metadata.usage` is a `FactoryUsage`: model, tokens, duration, and cost.
  `usage.costSource` says where the cost came from:
  - `reported`: the provider billed it (`billedCostUsd`).
  - `estimated`: known tokens times the registry price. `usage.pricingVersion`
    records `PROVIDER_PRICING_VERSION`, which changes with the price table.
  - `unknown`: no bill and no price or tokens. `cost` stays unset and
    `unknown` lists `cost`. It is never zero.
- `metadata.compute` holds executor wall time (`executor`, `durationMs`) for
  implementer and verifier runs on the local or smolvm executor. It is kept
  out of `usage` because there is no compute price yet, so it does not count
  as an unknown model cost.
- The implementer event, also for a repair round (`metadata.repairRound`),
  has a `reported` cost when the implementer calls `reportUsage`, which still
  reaches the repair loop. The Flue subprocess reports no tokens, so its cost
  is `unknown`. Cost per accepted PR is a lower bound until it reports usage.

`factory/usage.ts` wraps the stage seams: `meterModelCall` wraps the
`ModelCallFn` of each model stage, and `meterImplementer` and
`meterVerifier` wrap the executor's implementer and verifier.
`recordUsageInRun` appends the events through the run's
`StoredFactoryEventLog`, which retries on a concurrent run write. The
pipeline code does not change.

The run projection sums the usage records. It reports tokens and cost as
unknown when a run has no usage record.

## Consequences

### 📋 Positive

- Cost per accepted PR (ADR 0025) and a spend limit can read real values.
- A failed or cancelled attempt keeps the usage it consumed.
- One price table serves the eval framework and the factory, and each
  estimate names the price version it used.

### 📋 Negative

- Usage writes are best-effort. A failed write does not change the stage
  outcome; that attempt's cost then reads as unknown in the metrics.
- Each model call adds one run write. With the GitHub run store that is one
  more comment update per call.
- The verifier's usage event is written while the lease heartbeat runs. A
  renewal that loses that race is skipped; the next renewal or the fenced
  writes after verification still hold.
- Implementer model cost stays unknown until the Flue agent reports usage, so
  a repair `maxSpendUsd` limit still stops the run as unchecked.
