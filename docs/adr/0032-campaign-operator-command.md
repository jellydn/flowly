# 32. An operator command runs migration campaigns

Date: 2026-12-19

## Status

Proposed

## Context

`factory/campaign*.ts` plans a migration into bounded, ordered batches, binds a
human approval to the plan's SHA-256 digest, and runs each approved batch
through `runFactoryPipeline`, so every batch gets the factory's checks,
independent review, and draft-only publication. Only
`tests/factory-campaign.test.ts` called this code. No npm script, CLI, or
workflow started a campaign ([ADR 0018](./0018-usage-flows-and-issue-intake.md),
issue #231).

ADR 0018 makes a labeled GitHub issue the only factory intake. A campaign is a
second way to start factory runs, for an operator with repository credentials.
It stays close to that rule: each manifest names one issue, and every batch run
uses that issue's number for its task, progress comments, and a
`Part of #<issue>` link in its draft PR. It does not need the `factory` label, because the digest-bound approval
is the human step.

`scripts/run-factory.ts` assembled the production model adapters, workspace
manager, trusted check policy, autonomy and capability policies, and the
`FactoryDraftPrPublisher` inline. A second entrypoint that copied this wiring
could drift from it on a security boundary.

## Decision

1. **`npm run campaign` is the operator surface**, with four subcommands:
   `create <manifest.json>`, `approve <id> --digest <sha256> --by <name>`,
   `run <id>`, and `inspect <id>`. Each write calls the existing engine
   function (`createMigrationCampaign`, `approveMigrationCampaign`,
   `runMigrationCampaign`), so the command adds no second path around the
   approval or the batch bounds. Output is the campaign as JSON on stdout and
   the next step on stderr. `run` exits with 1 unless the campaign completes.
2. **`run` checks the approval before it builds any factory dependency.** An
   unapproved campaign stops with the exact `approve` command; no model, Git,
   or GitHub call happens.
3. **One shared production wiring.** `scripts/factory-dependencies.ts` builds
   the stage and local-executor dependencies for both `run-factory` and
   `campaign`. Campaign batches therefore publish through the same
   `FactoryDraftPrPublisher`, which sends only drafts and has no merge path.
4. **Local executor and matching repository only.** `run` requires
   `GITHUB_REPOSITORY` to equal the manifest's `repository` and refuses
   `FLOWLY_EXECUTOR=smolvm`, which makes no GitHub writes.
5. **Campaign state is a local JSON directory**, `FACTORY_CAMPAIGN_STORE`
   (default `.flowly-campaigns/`, ignored by Git). Batch runs stay inside the
   campaign file, as the engine already stores them.
6. **No workflow in this change.** A workflow can wrap the same command later.

## Alternatives

- **A `campaign` subcommand of `npm run factory`.** Rejected. That CLI reads
  factory run stores and requires `GITHUB_REPOSITORY` for every command;
  campaigns have their own store and need no GitHub access until `run`.
- **A GitHub Actions workflow first.** Rejected for now. A campaign runs many
  batches, which is longer than the factory job's 30-minute limit, and the
  approval needs a person to read the plan before `run`.
- **Copy the factory wiring into the campaign script.** Rejected. Two copies
  of the publisher and check-policy wiring can drift.

## Consequences

### 📋 Positive

- An operator can create, approve, run, and inspect a campaign without code.
- The command keeps the digest-bound approval, `maxFilesPerBatch`, dependency
  blocking, and draft-only publication, because it only calls the engine.
- `run-factory` and `campaign` share one production wiring.

### 📋 Negative

- Batch PRs say `Part of #<issue>`, not `Closes`, so merging a batch leaves the
  campaign issue open; the operator closes it after the last batch (#258).
- Batch runs are not in the factory run stores, so `npm run factory -- runs`
  does not list them; `campaign inspect` does.
- Workspace lifecycle events and model usage and cost events
  ([ADR 0026](./0026-factory-usage-and-cost-events.md)) are not recorded for
  campaign batches, because there is no run store when the wiring is built.
- The command is tested with deterministic fakes only. No campaign has run
  against a live repository.
