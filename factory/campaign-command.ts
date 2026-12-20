import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { createRepositoryReader } from '../tools/repository.ts';
import { approveMigrationCampaign, createMigrationCampaign } from './campaign.ts';
import { runMigrationCampaign, type MigrationBatchExecutor } from './campaign-run.ts';
import { parseMigrationCampaignManifest } from './campaign-schema.ts';
import type { MigrationCampaignStore } from './campaign-store.ts';
import type { MigrationCampaign } from './campaign-types.ts';
import { assertCheckoutOfRepository } from './git.ts';

export const CAMPAIGN_USAGE =
  'Usage: npm run campaign -- create <manifest.json> | approve <id> --digest <sha256> --by <name> | run <id> | inspect <id>';

export type CampaignCommandDependencies = {
  store: MigrationCampaignStore;
  /** The checkout that `create` lists and `run` clones; its origin must be the manifest's repository. */
  repositoryPath: string;
  /** Called by `run` only after the stored plan is approved. */
  createBatchExecutor(campaign: MigrationCampaign): Promise<MigrationBatchExecutor>;
};

export type CampaignCommandResult = {
  /** JSON summary of the stored campaign, for stdout. */
  output: string;
  /** What the operator does next, for stderr. */
  next?: string;
  ok: boolean;
};

/**
 * The operator surface over the campaign engine (ADR 0032). Every write goes
 * through `createMigrationCampaign`, `approveMigrationCampaign`, or
 * `runMigrationCampaign`, so the digest-bound approval, the batch bounds, and
 * the factory's draft-only publication stay the only paths.
 */
export async function runCampaignCommand(
  args: string[],
  dependencies: CampaignCommandDependencies,
): Promise<CampaignCommandResult> {
  const { positionals, values } = parseArgs({
    args,
    allowPositionals: true,
    options: { digest: { type: 'string' }, by: { type: 'string' } },
  });
  const [command, target] = positionals;
  if (!target || positionals.length > 2) throw new Error(CAMPAIGN_USAGE);
  if (command !== 'approve' && (values.digest !== undefined || values.by !== undefined)) {
    throw new Error('--digest and --by apply only to approve.');
  }
  const { store } = dependencies;

  if (command === 'create') {
    const manifest = parseMigrationCampaignManifest(
      JSON.parse(await readFile(target, 'utf8')) as unknown,
    );
    await assertCheckoutOfRepository(dependencies.repositoryPath, manifest.repository);
    const repository = await createRepositoryReader(dependencies.repositoryPath);
    const { campaign, created } = await createMigrationCampaign(manifest, repository, store);
    return {
      output: summarize(campaign),
      next: `${created ? 'Created' : 'Campaign already exists; showing the stored plan for'} ${campaign.id}. Review the batches, then approve this exact plan: ${approveCommand(campaign)}`,
      ok: true,
    };
  }
  if (command === 'approve') {
    if (!values.digest || !values.by) {
      throw new Error('approve requires --digest <sha256> from create and --by <name>.');
    }
    const campaign = await approveMigrationCampaign(store, target, values.digest, values.by);
    return {
      output: summarize(campaign),
      next: `Campaign ${campaign.id} is ${campaign.state}. Start it with: npm run campaign -- run ${campaign.id}`,
      ok: true,
    };
  }
  if (command === 'run') {
    const planned = await requireCampaign(store, target);
    if (planned.state === 'planned') {
      throw new Error(
        `Campaign ${planned.id} is not approved. Review it, then run: ${approveCommand(planned)}`,
      );
    }
    await assertCheckoutOfRepository(dependencies.repositoryPath, planned.manifest.repository);
    // A finished campaign has nothing to run, so a re-run needs no credentials and has no side effects.
    const finished = planned.state === 'completed' || planned.state === 'completed-with-failures';
    const campaign = finished
      ? planned
      : await runMigrationCampaign(store, target, await dependencies.createBatchExecutor(planned));
    return {
      output: summarize(campaign),
      next: runNextStep(campaign),
      ok: campaign.state === 'completed',
    };
  }
  if (command === 'inspect') {
    return { output: summarize(await requireCampaign(store, target)), ok: true };
  }
  throw new Error(CAMPAIGN_USAGE);
}

function summarize(campaign: MigrationCampaign): string {
  return JSON.stringify(
    {
      id: campaign.id,
      state: campaign.state,
      repository: campaign.manifest.repository,
      issueNumber: campaign.manifest.issueNumber,
      planDigest: campaign.planDigest,
      maxFilesPerBatch: campaign.manifest.maxFilesPerBatch,
      approvedBy: campaign.approvedBy,
      approvedAt: campaign.approvedAt && new Date(campaign.approvedAt).toISOString(),
      batches: campaign.batches.map((batch) => ({
        id: batch.id,
        state: batch.state,
        files: batch.files,
        dependsOn: batch.dependsOn,
        runId: batch.factoryRun?.id,
        runState: batch.factoryRun?.state,
        prNumber: batch.prNumber,
        failureEvidence: batch.failureEvidence,
        lastError: batch.lastError,
      })),
    },
    null,
    2,
  );
}

function runNextStep(campaign: MigrationCampaign): string {
  if (campaign.state === 'completed') {
    return `Campaign ${campaign.id} completed. Review and merge each draft PR yourself.`;
  }
  if (campaign.state === 'completed-with-failures') {
    return `Campaign ${campaign.id} finished with failed or blocked batches; read failureEvidence. Successful batches opened draft PRs only.`;
  }
  return `Campaign ${campaign.id} has unfinished batches; read lastError, clear its cause, then run again. Finished batches are not repeated.`;
}

function approveCommand(campaign: MigrationCampaign): string {
  return `npm run campaign -- approve ${campaign.id} --digest ${campaign.planDigest} --by <your-name>`;
}

async function requireCampaign(
  store: MigrationCampaignStore,
  id: string,
): Promise<MigrationCampaign> {
  const campaign = await store.load(id);
  if (!campaign) throw new Error(`Migration campaign ${id} does not exist.`);
  return campaign;
}
