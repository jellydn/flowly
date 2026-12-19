#!/usr/bin/env node
/**
 * `npm run check-error-recovery [-- --issue <n>]` — post the post-deploy
 * error result on Sentry-sourced issues (ADR 0035). Read-only apart from one
 * result comment per merged factory PR.
 */
import { parseArgs } from 'node:util';
import { GitHubClient } from '../github/client.ts';
import {
  DEFAULT_RECOVERY_TIMING,
  checkErrorRecovery,
  createSentryEventReader,
} from '../sentry/recovery.ts';

function wholeNumber(name: string, fallback: number, min: number, max: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  // `Number(' ')` is 0, so a blank value would silently start the window at the merge.
  const value = raw.trim() === '' ? Number.NaN : Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${name} must be a whole number from ${min} to ${max}.`);
  }
  return value;
}

// Strict parsing rejects unknown flags, so a typo cannot widen the run to every issue.
const { values } = parseArgs({ options: { issue: { type: 'string' } }, strict: true });
const issueNumber = values.issue === undefined ? undefined : Number(values.issue);
if (issueNumber !== undefined && !(Number.isInteger(issueNumber) && issueNumber > 0)) {
  throw new Error('Usage: check-error-recovery [--issue <number>]');
}

const token = process.env['SENTRY_AUTH_TOKEN'];
const org = process.env['SENTRY_ORG'];
if (!token || !org) throw new Error('SENTRY_AUTH_TOKEN and SENTRY_ORG are required.');

const outcomes = await checkErrorRecovery({
  github: GitHubClient.fromEnv(process.env),
  readEvents: createSentryEventReader({
    token,
    org,
    apiUrl: process.env['SENTRY_API_URL'],
    environment: process.env['SENTRY_ENVIRONMENT'],
  }),
  now: new Date(),
  issueNumber,
  timing: {
    deployDelayMinutes: wholeNumber(
      'FLOWLY_RECOVERY_DEPLOY_DELAY_MINUTES',
      DEFAULT_RECOVERY_TIMING.deployDelayMinutes,
      0,
      7 * 24 * 60,
    ),
    windowHours: wholeNumber(
      'FLOWLY_RECOVERY_WINDOW_HOURS',
      DEFAULT_RECOVERY_TIMING.windowHours,
      1,
      168,
    ),
  },
});
console.log(JSON.stringify(outcomes, null, 2));
if (outcomes.some((outcome) => 'failed' in outcome)) process.exitCode = 1;
