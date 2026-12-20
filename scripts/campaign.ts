#!/usr/bin/env node
/**
 * Operator CLI for migration campaigns (ADR 0032, docs/flows/campaign.md).
 *
 *   npm run campaign -- create <manifest.json>
 *   npm run campaign -- approve <id> --digest <sha256> --by <name>
 *   npm run campaign -- run <id>
 *   npm run campaign -- inspect <id>
 *
 * Environment:
 *   FACTORY_CAMPAIGN_STORE – campaign JSON directory (default ./.flowly-campaigns)
 *   REPOSITORY_PATH        – checkout to list and clone (default cwd); its origin must be
 *                            the manifest's repository, checked before `create` and `run`
 * `run` also needs GITHUB_TOKEN, GITHUB_REPOSITORY (the manifest's repository),
 * and the model and policy variables that `run-factory.ts` documents. It uses
 * the local executor only; FLOWLY_EXECUTOR=smolvm makes no GitHub writes.
 */
import path from 'node:path';
import process from 'node:process';
import { runCampaignCommand } from '../factory/campaign-command.ts';
import { createFactoryMigrationBatchExecutor } from '../factory/campaign-run.ts';
import { FileMigrationCampaignStore } from '../factory/campaign-store.ts';
import { resolveFactoryBaseBranch } from '../factory/dispatch.ts';
import { parseFactoryExecutor } from '../factory/execution.ts';
import { assertCheckoutOfRepository } from '../factory/git.ts';
import { GitHubClient } from '../github/client.ts';
import { createFactoryDependencies } from './factory-dependencies.ts';

async function main(): Promise<void> {
  const store = new FileMigrationCampaignStore(
    path.resolve(process.env.FACTORY_CAMPAIGN_STORE ?? '.flowly-campaigns'),
  );
  const repositoryPath = process.env.REPOSITORY_PATH ?? process.cwd();
  const result = await runCampaignCommand(process.argv.slice(2), {
    store,
    repositoryPath,
    async createBatchExecutor(campaign) {
      for (const name of ['GITHUB_TOKEN', 'GITHUB_REPOSITORY']) {
        if (!process.env[name]) throw new Error(`campaign run requires ${name}.`);
      }
      if (process.env.GITHUB_REPOSITORY !== campaign.manifest.repository) {
        throw new Error(
          `GITHUB_REPOSITORY must be ${campaign.manifest.repository}, the campaign's repository.`,
        );
      }
      if (parseFactoryExecutor(process.env) !== 'local') {
        throw new Error('campaign run supports only the local executor.');
      }
      await assertCheckoutOfRepository(repositoryPath, campaign.manifest.repository);
      const factory = await createFactoryDependencies(process.env, {
        client: GitHubClient.fromEnv(process.env),
        repository: campaign.manifest.repository,
        // No issue payload here, so the base is FACTORY_BASE_BRANCH or main.
        baseBranch: resolveFactoryBaseBranch(process.env, undefined),
      });
      return createFactoryMigrationBatchExecutor(store, {
        ...factory.stages,
        ...factory.localExecutor(),
      });
    },
  });
  console.log(result.output);
  if (result.next) console.error(`[flowly-campaign] ${result.next}`);
  if (!result.ok) process.exitCode = 1;
}

main().catch((error: unknown) => {
  console.error(`[flowly-campaign] ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
