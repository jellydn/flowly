/**
 * Read-only observation of the owner's configured GitHub checks on the exact
 * head of a factory draft PR (ADR 0029). The run is human-ready only when
 * every configured check passed on the candidate that Flowly pushed.
 */

import type { GitHubCheckRun, GitHubClient, GitHubCommitStatus } from '../github/client.ts';
import { classifyError, RateLimitError } from '../reliability/errors.ts';
import type { FactoryFailedCheck, FactoryRun } from './types.ts';

export type GitHubCheckState = 'success' | 'failure' | 'pending';

/** One observation of the configured checks, bound to one PR and one head commit. */
export type GitHubCheckObservation = {
  prNumber: number;
  /** The candidate commit that the checks were read for. */
  headSha: string;
  outcome: 'pass' | 'fail' | 'missing' | 'timeout' | 'moved';
  checks: Array<{ name: string; state: GitHubCheckState | 'missing' }>;
  observedAt: number;
  /** The PR head that replaced the candidate, when `outcome` is `moved`. */
  movedTo?: string;
};

/** The only GitHub calls the observer can make. Both are reads. */
export type FactoryGitHubChecksClient = {
  pullRequestHeadSha(prNumber: number): Promise<string>;
  /** One entry per check name, as `githubCheckStates` returns. */
  checkStates(sha: string): Promise<Array<{ name: string; state: GitHubCheckState }>>;
};

export type GitHubChecksObserverOptions = {
  client: FactoryGitHubChecksClient;
  /** Time between polls. Default 30 seconds. */
  pollMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
};

const DEFAULT_POLL_MS = 30_000;

/** Map the GitHub REST client onto the observer's read-only client. */
export function createGitHubFactoryChecksClient(client: GitHubClient): FactoryGitHubChecksClient {
  return {
    async pullRequestHeadSha(prNumber) {
      return (await client.getPr(prNumber)).head.sha;
    },
    async checkStates(sha) {
      const [runs, statuses] = await Promise.all([
        client.listCheckRuns(sha),
        client.listCommitStatuses(sha),
      ]);
      return githubCheckStates(runs, statuses);
    },
  };
}

/**
 * One state per check name, the worst of its check runs and commit statuses.
 * GitHub treats a `neutral` or `skipped` conclusion as passing for a required
 * check, so Flowly does too.
 */
export function githubCheckStates(
  runs: GitHubCheckRun[],
  statuses: GitHubCommitStatus[],
): Array<{ name: string; state: GitHubCheckState }> {
  const worst = new Map<string, GitHubCheckState>();
  const add = (name: string, state: GitHubCheckState) => {
    const earlier = worst.get(name);
    if (earlier === 'failure' || (earlier === 'pending' && state === 'success')) return;
    worst.set(name, state);
  };
  for (const run of runs) {
    const passed = ['success', 'neutral', 'skipped'].includes(run.conclusion ?? '');
    add(run.name, run.status !== 'completed' ? 'pending' : passed ? 'success' : 'failure');
  }
  for (const status of statuses) {
    add(
      status.context,
      status.state === 'success' ? 'success' : status.state === 'pending' ? 'pending' : 'failure',
    );
  }
  return [...worst].map(([name, state]) => ({ name, state }));
}

/**
 * Poll until every required check passed or one failed on `headSha`, or until
 * `timeoutMs` ends. Each poll reads the checks first and the PR head second,
 * so a push that lands while the checks are read ends the observation as
 * `moved`, and an earlier result never carries over to a new head.
 */
export async function observeGitHubChecks(
  input: GitHubChecksObserverOptions & {
    prNumber: number;
    headSha: string;
    required: string[];
    timeoutMs: number;
  },
): Promise<GitHubCheckObservation> {
  const now = input.now ?? Date.now;
  const sleep = input.sleep ?? ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)));
  const deadline = now() + input.timeoutMs;
  const poll = (serverDelayMs = 0) =>
    sleep(Math.min(Math.max(input.pollMs ?? DEFAULT_POLL_MS, serverDelayMs), deadline - now()));
  for (;;) {
    let states: Array<{ name: string; state: GitHubCheckState }>;
    let head: string;
    try {
      states = await input.client.checkStates(input.headSha);
      head = await input.client.pullRequestHeadSha(input.prNumber);
    } catch (error) {
      // A rate limit or 5xx during a minutes-long wait should not end the run; the deadline still bounds it.
      const classified = classifyError(error);
      // Polling before GitHub's rate-limit delay ends only wastes quota, so a
      // delay that ends after the deadline stops the wait now.
      const serverDelayMs =
        classified instanceof RateLimitError ? (classified.retryAfterMs ?? 0) : 0;
      if (!classified.retryable || now() >= deadline || now() + serverDelayMs > deadline)
        throw error;
      await poll(serverDelayMs);
      continue;
    }
    const checks = input.required.map((name) => ({ name, state: stateOf(name, states) }));
    const observe = (
      outcome: GitHubCheckObservation['outcome'],
      movedTo?: string,
    ): GitHubCheckObservation => ({
      prNumber: input.prNumber,
      headSha: input.headSha,
      outcome,
      checks,
      observedAt: now(),
      ...(movedTo ? { movedTo } : {}),
    });
    if (head !== input.headSha) return observe('moved', head);
    if (checks.some((check) => check.state === 'failure')) return observe('fail');
    if (checks.every((check) => check.state === 'success')) return observe('pass');
    if (now() >= deadline) {
      return observe(checks.some((check) => check.state === 'missing') ? 'missing' : 'timeout');
    }
    await poll();
  }
}

/**
 * Why the run cannot be human-ready on its GitHub checks, or undefined when
 * it can. A run without configured GitHub checks is not blocked.
 */
export function githubChecksBlocker(run: FactoryRun): string | undefined {
  const required = run.implementation?.evidence?.github?.checks ?? [];
  if (!required.length) return undefined;
  const candidate = run.implementation?.commitSha;
  const observation = run.implementation?.githubChecks;
  if (!observation) return `GitHub checks were not observed on candidate ${candidate}.`;
  if (observation.headSha !== candidate || observation.prNumber !== run.prNumber) {
    return `GitHub checks were observed on PR #${observation.prNumber} at ${observation.headSha}, not PR #${run.prNumber} at candidate ${candidate}.`;
  }
  return describeObservation(observation);
}

/** A short reason for a non-passing observation, or undefined on `pass`. */
export function describeObservation(observation: GitHubCheckObservation): string | undefined {
  const named = (state: string) =>
    observation.checks
      .filter((check) => check.state === state)
      .map((check) => check.name)
      .join(', ');
  const at = `on ${observation.headSha.slice(0, 12)} of draft PR #${observation.prNumber}`;
  switch (observation.outcome) {
    case 'pass':
      return undefined;
    case 'fail':
      return `GitHub checks failed ${at}: ${named('failure')}.`;
    case 'missing':
      return `GitHub checks never reported ${at}: ${named('missing')}.`;
    case 'timeout':
      return `GitHub checks did not finish in time ${at}: ${named('pending')}.`;
    case 'moved':
      return `The head of draft PR #${observation.prNumber} moved from ${observation.headSha.slice(0, 12)} to ${observation.movedTo?.slice(0, 12)}; the observation no longer applies.`;
  }
}

/** Repair evidence for a failed, missing, or timed-out check (ADR 0024). */
export function githubFailedCheck(observation: GitHubCheckObservation): FactoryFailedCheck {
  const first = observation.checks.find((check) => check.state !== 'success');
  return {
    command: `GitHub check: ${first?.name ?? 'unknown'}`,
    exitCode: 1,
    output: observation.checks.map((check) => `${check.name}: ${check.state}`).join('\n'),
  };
}

function stateOf(
  name: string,
  states: Array<{ name: string; state: GitHubCheckState }>,
): GitHubCheckState | 'missing' {
  return states.find((state) => state.name === name)?.state ?? 'missing';
}
