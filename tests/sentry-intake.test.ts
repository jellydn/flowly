import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  SENTRY_TRIAGE_LABEL,
  createSentryIntake,
  type SentryIssueTracker,
  type SentryTrackedIssue,
} from '../sentry/intake.ts';

const SECRET = 'test-client-secret';
const fixtures = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'sentry');

function fixture(name: string): string {
  return readFileSync(path.join(fixtures, name), 'utf8');
}

function delivery(resource: string, rawBody: string, secret = SECRET) {
  const signature = createHmac('sha256', secret).update(rawBody).digest('hex');
  const headers: Record<string, string> = {
    'sentry-hook-resource': resource,
    'sentry-hook-signature': signature,
  };
  return { rawBody, header: (name: string) => headers[name] };
}

/** In-memory GitHub issues; records every write. */
function fakeTracker() {
  const issues: Array<SentryTrackedIssue & { title: string; labels: string[] }> = [];
  const writes: string[] = [];
  const tracker: SentryIssueTracker = {
    async listIssuesWithLabel(label) {
      return issues.filter((issue) => issue.labels.includes(label));
    },
    async createIssue({ title, body, labels }) {
      // Simulate API latency so concurrent deliveries interleave.
      await new Promise((resolve) => setTimeout(resolve, 5));
      const issue = { number: 100 + issues.length, title, body, labels, state: 'open' as const };
      issues.push(issue);
      writes.push(`create #${issue.number}`);
      return issue;
    },
    async updateIssue(issueNumber, { body, state }) {
      const issue = issues.find((candidate) => candidate.number === issueNumber);
      assert.ok(issue, `issue #${issueNumber} exists`);
      issue.body = body;
      if (state) issue.state = state;
      writes.push(`update #${issueNumber}${state ? ` ${state}` : ''}`);
    },
  };
  return { tracker, issues, writes };
}

describe('Sentry intake', () => {
  test('rejects a missing or wrong signature before any GitHub call', async () => {
    const { tracker, writes } = fakeTracker();
    const handle = createSentryIntake({ secret: SECRET, tracker });
    const body = fixture('issue-created.json');

    const wrong = await handle(delivery('issue', body, 'other-secret'));
    const missing = await handle({ rawBody: body, header: () => undefined });
    const tampered = await handle({
      ...delivery('issue', body),
      rawBody: body.replace('"count": "3"', '"count": "4"'),
    });

    for (const result of [wrong, missing, tampered]) {
      assert.equal(result.httpStatus, 401);
      assert.equal(result.outcome, 'rejected');
    }
    assert.deepEqual(writes, []);
  });

  test('a new issue creates one GitHub issue with the template and only the triage label', async () => {
    const { tracker, issues } = fakeTracker();
    const handle = createSentryIntake({ secret: SECRET, tracker });

    const result = await handle(delivery('issue', fixture('issue-created.json')));

    assert.deepEqual(result, { httpStatus: 200, outcome: 'created', issueNumber: 100 });
    assert.equal(issues.length, 1);
    const [issue] = issues;
    assert.deepEqual(issue.labels, [SENTRY_TRIAGE_LABEL]);
    assert.ok(!issue.labels.includes('factory'));
    assert.match(issue.title, /^\[Sentry SHOP-API-3F\] TypeError: Cannot read properties/);
    assert.match(
      issue.body ?? '',
      /\[SHOP-API-3F\]\(https:\/\/acme\.sentry\.io\/issues\/4517823901\/\)/,
    );
    assert.match(issue.body ?? '', /- \*\*Status:\*\* new/);
    assert.match(issue.body ?? '', /- \*\*Event count:\*\* `3`/);
    assert.match(issue.body ?? '', /## Expected behavior/);
  });

  test('a duplicate delivery keeps one issue and writes nothing', async () => {
    const { tracker, issues, writes } = fakeTracker();
    const handle = createSentryIntake({ secret: SECRET, tracker });
    const created = delivery('issue', fixture('issue-created.json'));

    await handle(created);
    const again = await handle(created);

    assert.deepEqual(again, { httpStatus: 200, outcome: 'unchanged', issueNumber: 100 });
    assert.equal(issues.length, 1);
    assert.deepEqual(writes, ['create #100']);
  });

  test('issue and event alert deliveries that arrive together fill one issue', async () => {
    const { tracker, issues } = fakeTracker();
    const handle = createSentryIntake({ secret: SECRET, tracker });

    await Promise.all([
      handle(delivery('issue', fixture('issue-created.json'))),
      handle(delivery('event_alert', fixture('event-alert.json'))),
    ]);

    assert.equal(issues.length, 1);
    const body = issues[0].body ?? '';
    assert.match(body, /- \*\*Event count:\*\* `3`/);
    assert.match(body, /- \*\*Release:\*\* `shop-api@2\.14\.0`/);
    // The last chained exception is the one thrown; frames list the most recent call first.
    assert.match(body, /TypeError: Cannot read properties of undefined/);
    assert.match(
      body,
      /src\/billing\/invoice\.ts:42 in computeInvoice\nsrc\/routes\/checkout\.ts:88 in postCheckout\n```/,
    );
    assert.doesNotMatch(body, /processTicksAndRejections/);
  });

  test('personal data and secrets in the event never reach the issue', async () => {
    const { tracker, issues } = fakeTracker();
    const handle = createSentryIntake({ secret: SECRET, tracker });

    await handle(delivery('issue', fixture('issue-created.json')));
    await handle(delivery('event_alert', fixture('event-alert.json')));

    const text = `${issues[0].title}\n${issues[0].body}`;
    for (const leaked of [
      'jane.doe@example.com',
      'janedoe',
      'Jane Doe',
      '203.0.113.42',
      'hunter2',
      'fixture-api-key',
      'fixture-cookie-value',
      'fixture-auth-header',
      'Mozilla/5.0',
      '4242',
      'Infinite Loop',
      'ledger.internal',
      '/srv/app',
      'computeInvoice(cart, session.user)',
    ]) {
      assert.ok(!text.includes(leaked), `issue text leaks ${leaked}`);
    }
    assert.match(text, /for \[email\]/);
  });

  test('a regression reopens the same closed issue and keeps the edits a person made', async () => {
    const { tracker, issues, writes } = fakeTracker();
    const handle = createSentryIntake({ secret: SECRET, tracker });
    await handle(delivery('issue', fixture('issue-created.json')));
    await handle(delivery('event_alert', fixture('event-alert.json')));
    const issue = issues[0];
    issue.body = (issue.body ?? '').replace(
      '_A person writes what the code should do instead._',
      'An empty cart returns a zero invoice.',
    );
    issue.state = 'closed';

    const result = await handle(delivery('issue', fixture('issue-regressed.json')));

    assert.deepEqual(result, { httpStatus: 200, outcome: 'updated', issueNumber: 100 });
    assert.equal(issues.length, 1);
    assert.equal(issue.state, 'open');
    assert.equal(writes.at(-1), 'update #100 open');
    const body = issue.body ?? '';
    assert.match(body, /- \*\*Status:\*\* regressed/);
    assert.match(body, /- \*\*Event count:\*\* `57`/);
    assert.match(body, /- \*\*Release:\*\* `shop-api@2\.14\.0`/);
    assert.match(body, /src\/billing\/invoice\.ts:42 in computeInvoice/);
    assert.match(body, /An empty cart returns a zero invoice\./);
    assert.match(body, /https:\/\/acme\.sentry\.io\/issues\/4517823901\//);
    assert.deepEqual(issue.labels, [SENTRY_TRIAGE_LABEL]);
  });

  test('a failed GitHub call answers 502 and the next delivery still writes the issue', async () => {
    const { tracker, issues } = fakeTracker();
    const createIssue = tracker.createIssue;
    let failures = 1;
    tracker.createIssue = async (input) => {
      if (failures-- > 0) throw new Error('GitHub API POST /issues failed with 503');
      return createIssue(input);
    };
    const handle = createSentryIntake({ secret: SECRET, tracker });
    const created = delivery('issue', fixture('issue-created.json'));

    const [failed, retried] = await Promise.all([handle(created), handle(created)]);

    assert.deepEqual(failed, {
      httpStatus: 502,
      outcome: 'failed',
      reason: 'GitHub request failed',
    });
    assert.deepEqual(retried, { httpStatus: 200, outcome: 'created', issueNumber: 100 });
    assert.equal(issues.length, 1);
  });

  test('other actions and resources are ignored without GitHub calls', async () => {
    const { tracker, writes } = fakeTracker();
    const handle = createSentryIntake({ secret: SECRET, tracker });

    const resolved = await handle(delivery('issue', fixture('issue-resolved.json')));
    const metric = await handle(delivery('metric_alert', fixture('issue-created.json')));

    assert.equal(resolved.outcome, 'ignored');
    assert.equal(metric.outcome, 'ignored');
    assert.deepEqual(writes, []);
  });

  test('error text cannot forge the hidden markers or break out of the code block', async () => {
    const { tracker, issues } = fakeTracker();
    const handle = createSentryIntake({ secret: SECRET, tracker });
    const hostile = JSON.parse(fixture('issue-created.json'));
    hostile.data.issue.metadata.value =
      'boom <!-<!---->- flowly-sentry:end --<!---->> ``` @maintainer\n## Injected';
    await handle(delivery('issue', JSON.stringify(hostile)));
    const body = issues[0].body ?? '';

    assert.equal(body.split('<!-- flowly-sentry:end -->').length, 2);
    assert.match(body, /```text\nTypeError: boom .*'''.*## Injected\n```/);
  });
});
