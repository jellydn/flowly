/**
 * Sentry intake (ADR 0033): a verified Sentry webhook creates or updates one
 * GitHub issue per Sentry issue. It adds only the triage label and never
 * starts a factory run; a person adds expected behavior and the `factory`
 * label (ADR 0018).
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import {
  issueTitle,
  mergeReports,
  parseSentryDelivery,
  readReport,
  renderIssueBody,
  sentryIssueMarker,
  type SentryReport,
} from './report.ts';

/** The only label the intake adds. Never `factory`. */
export const SENTRY_TRIAGE_LABEL = 'sentry';

/**
 * Pages of 100 issues read to find the marker. A miss creates a duplicate, so
 * the bound is high; ADR 0033 records the limit.
 */
const MAX_LIST_PAGES = 100;

/** One GitHub issue as the intake reads it. */
export type SentryTrackedIssue = { number: number; body: string | null; state: 'open' | 'closed' };

/** The narrow GitHub surface the intake needs; `GitHubClient` implements it. */
export type SentryIssueTracker = {
  listIssuesWithLabel(label: string, maxPages: number): Promise<SentryTrackedIssue[]>;
  createIssue(input: {
    title: string;
    body: string;
    labels: string[];
  }): Promise<{ number: number }>;
  updateIssue(issueNumber: number, input: { body: string; state?: 'open' }): Promise<unknown>;
};

export type SentryWebhookRequest = {
  rawBody: string;
  /** Header lookup by lower-case name. */
  header(name: string): string | undefined;
};

export type SentryWebhookResult =
  | { httpStatus: 401; outcome: 'rejected'; reason: string }
  | { httpStatus: 400; outcome: 'invalid'; reason: string }
  | { httpStatus: 502; outcome: 'failed'; reason: string }
  | { httpStatus: 200; outcome: 'ignored'; reason: string }
  | { httpStatus: 200; outcome: 'created' | 'updated' | 'unchanged'; issueNumber: number };

/**
 * Sentry signs the raw request body with HMAC-SHA256 and the integration's
 * client secret, and sends the hex digest in `Sentry-Hook-Signature`.
 */
export function verifySentrySignature(
  rawBody: string,
  signature: string | undefined,
  secret: string,
): boolean {
  if (!signature || !secret) return false;
  const expected = createHmac('sha256', secret).update(rawBody, 'utf8').digest();
  const given = Buffer.from(signature.trim(), 'hex');
  return given.length === expected.length && timingSafeEqual(given, expected);
}

export type SentryIntakeOptions = { secret: string; tracker: SentryIssueTracker };

/**
 * Build the webhook handler. Deliveries for the same Sentry issue run one at
 * a time in this process, because Sentry sends the `issue` and `event_alert`
 * webhooks for a new issue at about the same time.
 */
export function createSentryIntake({ secret, tracker }: SentryIntakeOptions) {
  const queues = new Map<string, Promise<unknown>>();

  function serialize<T>(key: string, work: () => Promise<T>): Promise<T> {
    const run = (queues.get(key) ?? Promise.resolve()).then(work);
    const settled = run.catch(() => undefined);
    queues.set(key, settled);
    void settled.then(() => {
      if (queues.get(key) === settled) queues.delete(key);
    });
    return run;
  }

  return async function handleSentryWebhook(
    request: SentryWebhookRequest,
  ): Promise<SentryWebhookResult> {
    if (!verifySentrySignature(request.rawBody, request.header('sentry-hook-signature'), secret)) {
      return { httpStatus: 401, outcome: 'rejected', reason: 'invalid Sentry signature' };
    }

    let payload: unknown;
    try {
      payload = JSON.parse(request.rawBody);
    } catch {
      return { httpStatus: 400, outcome: 'invalid', reason: 'body is not JSON' };
    }

    const parsed = parseSentryDelivery(request.header('sentry-hook-resource'), payload);
    if ('ignored' in parsed) return { httpStatus: 200, outcome: 'ignored', reason: parsed.ignored };
    const delivery = parsed.report;

    // Each delivery reads current GitHub state, so Sentry's next delivery
    // repairs a failed write; the queue moves on after a failure.
    return serialize(delivery.issueId, () => writeIssue(delivery)).catch(
      (): SentryWebhookResult => ({
        httpStatus: 502,
        outcome: 'failed',
        reason: 'GitHub request failed',
      }),
    );
  };

  async function writeIssue(delivery: SentryReport): Promise<SentryWebhookResult> {
    const marker = sentryIssueMarker(delivery.issueId);
    const issues = await tracker.listIssuesWithLabel(SENTRY_TRIAGE_LABEL, MAX_LIST_PAGES);
    const existing = issues.find((issue) => issue.body?.includes(marker));

    if (!existing) {
      const created = await tracker.createIssue({
        title: issueTitle(delivery),
        body: renderIssueBody(delivery),
        labels: [SENTRY_TRIAGE_LABEL],
      });
      return { httpStatus: 200, outcome: 'created', issueNumber: created.number };
    }

    const previousBody = existing.body ?? '';
    const report = mergeReports(readReport(previousBody), delivery);
    const body = renderIssueBody(report, previousBody);
    const reopen = delivery.kind === 'regressed' && existing.state === 'closed';
    if (body === previousBody && !reopen) {
      return { httpStatus: 200, outcome: 'unchanged', issueNumber: existing.number };
    }
    await tracker.updateIssue(existing.number, { body, ...(reopen ? { state: 'open' } : {}) });
    return { httpStatus: 200, outcome: 'updated', issueNumber: existing.number };
  }
}
