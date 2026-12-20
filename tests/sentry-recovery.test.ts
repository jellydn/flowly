import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { SentryTrackedIssue } from '../sentry/intake.ts';
import {
  checkErrorRecovery,
  createSentryEventReader,
  type RecoveryGitHub,
} from '../sentry/recovery.ts';
import { parseSentryDelivery, renderIssueBody } from '../sentry/report.ts';

const fixtures = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'sentry');
const fixture = (name: string) => readFileSync(path.join(fixtures, name), 'utf8');

const MERGED_AT = '2026-12-10T08:00:00Z';
// Merge + 30 min delay + 24 h window ends at 2026-12-11T08:30:00Z.
const AFTER_WINDOW = new Date('2026-12-11T09:00:00Z');

/** The issue body the intake writes for the recorded `issue.created` delivery. */
function intakeBody(): string {
  const parsed = parseSentryDelivery('issue', JSON.parse(fixture('issue-created.json')));
  assert.ok('report' in parsed);
  return renderIssueBody(parsed.report);
}

/** GitHub with one `sentry` issue and its merged factory PR; records every write. */
function fakeGitHub(issueBody: string | null) {
  const issues: SentryTrackedIssue[] = [{ number: 42, body: issueBody, state: 'closed' }];
  const comments: Array<{ issue: number; body: string }> = [];
  const github: RecoveryGitHub = {
    async listIssuesWithLabel(label) {
      return label === 'sentry' ? issues : [];
    },
    async listPullRequests() {
      return [
        { number: 7, merged_at: '2026-12-10T12:00:00Z', head: { ref: 'feat/42-by-hand' } },
        { number: 5, merged_at: MERGED_AT, head: { ref: 'factory/42-fix-invoice-total' } },
        { number: 6, merged_at: null, head: { ref: 'factory/42-fix-invoice-total-attempt-2' } },
      ];
    },
    async listIssueComments(issueNumber) {
      return comments.filter((comment) => comment.issue === issueNumber);
    },
    async createIssueComment(issueNumber, body) {
      comments.push({ issue: issueNumber, body });
    },
  };
  return { github, comments };
}

/** A Sentry API that answers every request with one recorded response. */
function fakeSentry(status: number, body: string) {
  const urls: URL[] = [];
  const readEvents = createSentryEventReader({
    token: 'test-token',
    org: 'acme',
    environment: 'production',
    fetch: async (input) => {
      urls.push(new URL(String(input)));
      return new Response(body, { status });
    },
  });
  return { readEvents, urls };
}

describe('post-deploy error check', () => {
  test('stopped: no events in the window after the merge plus the deploy delay', async () => {
    const { github, comments } = fakeGitHub(intakeBody());
    const sentry = fakeSentry(200, '[]');

    const outcomes = await checkErrorRecovery({
      github,
      readEvents: sentry.readEvents,
      now: AFTER_WINDOW,
    });

    assert.deepEqual(outcomes, [
      { issueNumber: 42, posted: 'stopped', prNumber: 5, reason: 'no events in the window' },
    ]);
    const [url] = sentry.urls;
    assert.equal(url.pathname, '/api/0/organizations/acme/issues/4517823901/events/');
    assert.equal(url.searchParams.get('start'), '2026-12-10T08:30:00.000Z');
    assert.equal(url.searchParams.get('end'), '2026-12-11T08:30:00.000Z');
    assert.equal(url.searchParams.get('environment'), 'production');
    assert.equal(comments.length, 1);
    assert.match(comments[0].body, /^<!-- flowly-error-recovery:pr-5 -->/);
    assert.match(comments[0].body, /## Error after deploy: stopped/);
    assert.match(
      comments[0].body,
      /\[SHOP-API-3F\]\(https:\/\/acme\.sentry\.io\/issues\/4517823901\/\)/,
    );
  });

  test('still occurring: counts recorded events and copies none of their data', async () => {
    const { github, comments } = fakeGitHub(intakeBody());
    const sentry = fakeSentry(200, fixture('issue-events.json'));

    const [outcome] = await checkErrorRecovery({
      github,
      readEvents: sentry.readEvents,
      now: AFTER_WINDOW,
    });

    assert.deepEqual(outcome, {
      issueNumber: 42,
      posted: 'still-occurring',
      prNumber: 5,
      reason: '2 events in the window',
    });
    assert.match(comments[0].body, /## Error after deploy: still occurring/);
    assert.doesNotMatch(comments[0].body, /jane|203\.0\.113|shop-api@/i);
  });

  test('unknown: the Sentry token has no access', async () => {
    const { github, comments } = fakeGitHub(intakeBody());
    const sentry = fakeSentry(403, '{"detail":"You do not have permission"}');

    const [outcome] = await checkErrorRecovery({
      github,
      readEvents: sentry.readEvents,
      now: AFTER_WINDOW,
    });

    assert.equal('posted' in outcome && outcome.posted, 'unknown');
    assert.match(comments[0].body, /## Error after deploy: unknown/);
    assert.match(comments[0].body, /no access/);
    assert.throws(
      () => createSentryEventReader({ token: 't', org: 'acme', apiUrl: 'http://sentry.example' }),
      /https/,
    );
  });

  test('unknown when the window started before Sentry retention, even if it ended inside', async () => {
    const { github, comments } = fakeGitHub(intakeBody());
    const sentry = fakeSentry(200, '[]');

    // The window runs 2026-12-10T08:30Z to 12-11T08:30Z; its start is now over 30 days old.
    const [outcome] = await checkErrorRecovery({
      github,
      readEvents: sentry.readEvents,
      now: new Date('2027-01-09T20:00:00Z'),
    });

    assert.equal('posted' in outcome && outcome.posted, 'unknown');
    assert.equal(sentry.urls.length, 0);
    assert.match(comments[0].body, /older than Sentry keeps/);
  });

  test('a GitHub failure on one issue does not stop the others', async () => {
    const { github, comments } = fakeGitHub(intakeBody());
    const listIssues = github.listIssuesWithLabel;
    const listPulls = github.listPullRequests;
    const listComments = github.listIssueComments;
    github.listIssuesWithLabel = async (label, pages) => [
      { number: 41, body: intakeBody(), state: 'closed' },
      ...(await listIssues(label, pages)),
    ];
    github.listPullRequests = async () => [
      { number: 4, merged_at: MERGED_AT, head: { ref: 'factory/41-other-fix' } },
      ...(await listPulls()),
    ];
    github.listIssueComments = async (issueNumber, options) => {
      if (issueNumber === 41) throw new Error('GitHub API failed with 403');
      return listComments(issueNumber, options);
    };

    const outcomes = await checkErrorRecovery({
      github,
      readEvents: fakeSentry(200, '[]').readEvents,
      now: AFTER_WINDOW,
    });

    assert.deepEqual(
      outcomes.map((outcome) =>
        'failed' in outcome ? 'failed' : 'posted' in outcome && outcome.posted,
      ),
      ['failed', 'stopped'],
    );
    assert.equal(comments.length, 1);
  });

  test('unknown without a Sentry call when the issue has no valid Sentry link', async () => {
    const edited = intakeBody().replace('"issueId":"4517823901"', '"issueId":"../../projects"');
    for (const body of ['TypeError in invoice.ts, see Sentry.', edited]) {
      const { github, comments } = fakeGitHub(body);
      const sentry = fakeSentry(200, fixture('issue-events.json'));

      const [outcome] = await checkErrorRecovery({
        github,
        readEvents: sentry.readEvents,
        now: AFTER_WINDOW,
      });

      assert.deepEqual(outcome, {
        issueNumber: 42,
        posted: 'unknown',
        prNumber: 5,
        reason: 'the issue has no Sentry link from the intake',
      });
      assert.equal(sentry.urls.length, 0);
      assert.equal(comments.length, 1);
    }
  });

  test('posts nothing before the window ends, then exactly once', async () => {
    const { github, comments } = fakeGitHub(intakeBody());
    const sentry = fakeSentry(200, '[]');
    const check = (now: Date) => checkErrorRecovery({ github, readEvents: sentry.readEvents, now });

    assert.deepEqual(await check(new Date('2026-12-11T08:29:00Z')), [
      { issueNumber: 42, skipped: 'window has not ended' },
    ]);
    assert.equal(sentry.urls.length, 0);

    await check(AFTER_WINDOW);
    assert.deepEqual(await check(AFTER_WINDOW), [
      { issueNumber: 42, skipped: 'result already posted' },
    ]);
    assert.equal(comments.length, 1);
    assert.equal(sentry.urls.length, 1);
  });
});
