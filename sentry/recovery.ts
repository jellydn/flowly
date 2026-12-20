/**
 * Post-deploy error check (ADR 0035): after a factory PR for a Sentry-sourced
 * issue merges, read the linked Sentry issue for one window and post the
 * result on the source issue. Read-only: it never reopens, reverts, or
 * deploys. Its only write is one result comment per merged PR.
 */
import { SENTRY_TRIAGE_LABEL, type SentryTrackedIssue } from './intake.ts';
import { readReport, type SentryReport } from './report.ts';

export type RecoveryResult = 'stopped' | 'still-occurring' | 'unknown';

/** A deploy is assumed `deployDelayMinutes` after the merge; the window follows it. */
export type RecoveryTiming = { deployDelayMinutes: number; windowHours: number };

export const DEFAULT_RECOVERY_TIMING: RecoveryTiming = { deployDelayMinutes: 30, windowHours: 24 };

/** Sentry's shortest event retention; an older window has no data to read. */
const RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const EVENT_PAGE = 100;
/** Comment pages read to find an earlier result; a full read cannot prove there is none. */
const COMMENT_PAGES = 20;

export type EventCount = { events: number } | { unknown: string };

/** Counts a Sentry issue's events in a time window. */
export type SentryEventReader = (issueId: string, start: Date, end: Date) => Promise<EventCount>;

export type SentryReaderOptions = {
  token: string;
  org: string;
  apiUrl?: string;
  /** Count only events from this environment, such as `production`. */
  environment?: string;
  fetch?: typeof fetch;
};

/**
 * Read the first page of the issue's events in the window. One event is
 * enough to say the error still occurs, so the count stops at one page.
 * Event bodies hold personal data and are never kept.
 */
export function createSentryEventReader(options: SentryReaderOptions): SentryEventReader {
  const apiUrl = (options.apiUrl ?? 'https://sentry.io').replace(/\/$/, '');
  // The request carries the token, so it must not cross the network in clear text.
  if (new URL(apiUrl).protocol !== 'https:') throw new Error('SENTRY_API_URL must use https.');
  const doFetch = options.fetch ?? fetch;
  return async (issueId, start, end) => {
    const params = new URLSearchParams({
      start: start.toISOString(),
      end: end.toISOString(),
      per_page: String(EVENT_PAGE),
    });
    if (options.environment) params.set('environment', options.environment);
    const url = `${apiUrl}/api/0/organizations/${encodeURIComponent(options.org)}/issues/${issueId}/events/?${params}`;
    let response: Response;
    try {
      response = await doFetch(url, {
        headers: { Authorization: `Bearer ${options.token}` },
        signal: AbortSignal.timeout(30_000),
      });
    } catch {
      return { unknown: 'the Sentry request failed' };
    }
    if (response.status === 401 || response.status === 403) {
      return { unknown: 'the Sentry token has no access to this issue' };
    }
    if (response.status === 404) return { unknown: 'Sentry does not know this issue' };
    if (!response.ok) return { unknown: `Sentry answered ${response.status}` };
    const body: unknown = await response.json().catch(() => undefined);
    if (!Array.isArray(body)) return { unknown: 'Sentry sent no event list' };
    return { events: body.length };
  };
}

export type RecoveryPullRequest = {
  number: number;
  merged_at: string | null;
  head: { ref: string };
};

/** The GitHub surface the check needs; `GitHubClient` implements it. */
export type RecoveryGitHub = {
  listIssuesWithLabel(label: string, maxPages: number): Promise<SentryTrackedIssue[]>;
  listPullRequests(): Promise<RecoveryPullRequest[]>;
  listIssueComments(
    issueNumber: number,
    options: { maxPages: number },
  ): Promise<Array<{ body: string }>>;
  createIssueComment(issueNumber: number, body: string): Promise<unknown>;
};

export type RecoveryOutcome =
  | { issueNumber: number; posted: RecoveryResult; prNumber: number; reason: string }
  | { issueNumber: number; skipped: string }
  | { issueNumber: number; failed: string };

export type RecoveryCheckOptions = {
  github: RecoveryGitHub;
  readEvents: SentryEventReader;
  now: Date;
  timing?: RecoveryTiming;
  /** Check only this issue. */
  issueNumber?: number;
};

/** The hidden marker that makes the result comment once per merged PR. */
export function recoveryMarker(prNumber: number): string {
  return `<!-- flowly-error-recovery:pr-${prNumber} -->`;
}

/**
 * Check every `sentry`-labeled issue (or one) that has a merged factory PR
 * whose window has ended and no result yet.
 */
export async function checkErrorRecovery(
  options: RecoveryCheckOptions,
): Promise<RecoveryOutcome[]> {
  const { github } = options;
  const timing = options.timing ?? DEFAULT_RECOVERY_TIMING;
  // The same 100-page bound the intake uses to find its marker.
  const issues = (await github.listIssuesWithLabel(SENTRY_TRIAGE_LABEL, 100)).filter(
    (issue) => options.issueNumber === undefined || issue.number === options.issueNumber,
  );
  if (issues.length === 0) return [];
  const pulls = await github.listPullRequests();

  const outcomes: RecoveryOutcome[] = [];
  for (const issue of issues) {
    // One issue's GitHub failure must not stop the checks of the others.
    try {
      outcomes.push(await checkIssue(issue, pulls, timing, options));
    } catch {
      outcomes.push({ issueNumber: issue.number, failed: 'GitHub request failed' });
    }
  }
  return outcomes;
}

async function checkIssue(
  issue: SentryTrackedIssue,
  pulls: RecoveryPullRequest[],
  timing: RecoveryTiming,
  { github, now, readEvents }: RecoveryCheckOptions,
): Promise<RecoveryOutcome> {
  // Factory branches are `factory/<issue>-…` (factory/types.ts); the newest merge wins.
  const merged = pulls
    .flatMap((pr) =>
      pr.merged_at && pr.head.ref.startsWith(`factory/${issue.number}-`)
        ? [{ number: pr.number, mergedAt: Date.parse(pr.merged_at) }]
        : [],
    )
    .sort((left, right) => right.mergedAt - left.mergedAt)[0];
  if (!merged) {
    return { issueNumber: issue.number, skipped: 'no merged factory PR' };
  }
  const start = new Date(merged.mergedAt + timing.deployDelayMinutes * 60_000);
  const end = new Date(start.getTime() + timing.windowHours * 3_600_000);
  if (end > now) {
    return { issueNumber: issue.number, skipped: 'window has not ended' };
  }
  const marker = recoveryMarker(merged.number);
  const comments = await github.listIssueComments(issue.number, { maxPages: COMMENT_PAGES });
  if (comments.some((comment) => comment.body.includes(marker))) {
    return { issueNumber: issue.number, skipped: 'result already posted' };
  }
  if (comments.length >= COMMENT_PAGES * 100) {
    return { issueNumber: issue.number, skipped: 'too many comments to find an earlier result' };
  }

  const report = readReport(issue.body ?? '');
  const { result, reason } = await classify(report, start, end, now, readEvents);
  const body = renderResult({
    marker,
    result,
    reason,
    report,
    prNumber: merged.number,
    start,
    end,
  });
  await github.createIssueComment(issue.number, body);
  return { issueNumber: issue.number, posted: result, prNumber: merged.number, reason };
}

async function classify(
  report: SentryReport | undefined,
  start: Date,
  end: Date,
  now: Date,
  readEvents: SentryEventReader,
): Promise<{ result: RecoveryResult; reason: string }> {
  // Anyone who can edit the issue can edit the stored id, and it goes into the request path.
  if (!report || !/^\d{1,20}$/.test(report.issueId)) {
    return { result: 'unknown', reason: 'the issue has no Sentry link from the intake' };
  }
  // The whole window must still be kept, or an empty answer proves nothing.
  if (now.getTime() - start.getTime() > RETENTION_MS) {
    return { result: 'unknown', reason: 'the window is older than Sentry keeps events' };
  }
  const count = await readEvents(report.issueId, start, end);
  if ('unknown' in count) return { result: 'unknown', reason: count.unknown };
  if (count.events === 0) return { result: 'stopped', reason: 'no events in the window' };
  const events =
    count.events >= EVENT_PAGE
      ? `${EVENT_PAGE} or more events`
      : `${count.events} event${count.events === 1 ? '' : 's'}`;
  return { result: 'still-occurring', reason: `${events} in the window` };
}

const HEADLINE: Record<RecoveryResult, string> = {
  stopped: 'stopped',
  'still-occurring': 'still occurring',
  unknown: 'unknown',
};

function renderResult(input: {
  marker: string;
  result: RecoveryResult;
  reason: string;
  report: SentryReport | undefined;
  prNumber: number;
  start: Date;
  end: Date;
}): string {
  const { report } = input;
  const label = report ? (report.shortId ?? report.issueId) : undefined;
  const source = report?.link ? `[${label}](${report.link})` : (label ?? 'not linked');
  return [
    input.marker,
    `## Error after deploy: ${HEADLINE[input.result]}`,
    '',
    `- **Sentry issue:** ${source}`,
    `- **Fix:** #${input.prNumber}`,
    `- **Window:** ${input.start.toISOString()} to ${input.end.toISOString()}`,
    `- **Reason:** ${input.reason}`,
    '',
    '_Read-only check (ADR 0035). The window starts a set delay after the merge, not at a confirmed deploy. Flowly does not reopen, revert, or deploy._',
  ].join('\n');
}
