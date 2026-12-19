/**
 * Sentry webhook payload → redacted report → GitHub issue text.
 *
 * Only allow-listed fields are copied out of a Sentry payload. User, request,
 * contexts, tags, breadcrumbs, extra data, and frame variables never leave
 * it. Copied free text is also scrubbed of e-mail and IP addresses, because
 * exception messages often embed them.
 */

/** Why Flowly hears about the Sentry issue. `undefined` keeps the earlier kind. */
export type SentryIssueKind = 'new' | 'regressed';

/** The redacted fields Flowly keeps for one Sentry issue. */
export type SentryReport = {
  issueId: string;
  kind?: SentryIssueKind;
  shortId?: string;
  title?: string;
  link?: string;
  level?: string;
  exception?: string;
  frames?: string[];
  release?: string;
  eventCount?: string;
  firstSeen?: string;
  lastSeen?: string;
};

export type ParsedDelivery = { report: SentryReport } | { ignored: string };

const MAX_FRAMES = 5;
const MAX_TEXT = 300;
const MAX_TITLE = 120;

// The TLD must be letters so a release such as `web@1.4.0` is not an address.
const EMAIL = /[\w.+-]+@(?:[\w-]+\.)+[a-z]{2,}\b/gi;
const IPV4 = /\b(?:\d{1,3}\.){3}\d{1,3}\b/g;
// Four or more groups, so a `12:30:45` time is not an address.
const IPV6 = /\b(?:[0-9a-f]{1,4}:){3,7}[0-9a-f]{1,4}\b/gi;

/**
 * Make untrusted Sentry text safe to place in the issue: one line, no
 * backticks (so inline code and fences hold), and no HTML comment delimiters
 * (so it cannot forge Flowly's hidden markers).
 */
function plainText(value: unknown, max: number): string | undefined {
  if (typeof value !== 'string' && typeof value !== 'number') return undefined;
  let text = String(value)
    .replace(/`/g, "'")
    .replace(/\p{Cc}+/gu, ' ');
  // Repeat: removing one delimiter can join the halves of another.
  while (/<!--|-->/.test(text)) text = text.replace(/<!--|-->/g, '');
  text = text.trim();
  if (!text) return undefined;
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** `plainText` for free text that can carry personal data, such as messages. */
export function cleanText(value: unknown, max = MAX_TEXT): string | undefined {
  if (typeof value !== 'string') return plainText(value, max);
  return plainText(
    value.replace(EMAIL, '[email]').replace(IPV6, '[ip]').replace(IPV4, '[ip]'),
    max,
  );
}

/** Sentry issue ids are numeric; anything else cannot key a GitHub issue. */
function sentryIssueId(value: unknown): string | undefined {
  const id = typeof value === 'number' ? String(value) : value;
  return typeof id === 'string' && /^\d{1,20}$/.test(id) ? id : undefined;
}

function httpsUrl(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' ? url.toString() : undefined;
  } catch {
    return undefined;
  }
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function exceptionLine(type: unknown, value: unknown): string | undefined {
  const parts = [cleanText(type, 80), cleanText(value)].filter(Boolean);
  return parts.length > 0 ? parts.join(': ') : undefined;
}

/** `resource: issue` — a Sentry issue was created or changed state. */
function parseIssue(action: unknown, data: Record<string, unknown>): ParsedDelivery {
  const issue = record(data['issue']);
  const issueId = sentryIssueId(issue['id']);
  if (!issueId) return { ignored: 'issue payload has no id' };

  let kind: SentryIssueKind;
  if (action === 'created') kind = 'new';
  else if (action === 'unresolved' && issue['substatus'] === 'regressed') kind = 'regressed';
  else return { ignored: `issue action ${String(action)} is not new or regressed` };

  const metadata = record(issue['metadata']);
  return {
    report: {
      issueId,
      kind,
      shortId: plainText(issue['shortId'], 60),
      title: cleanText(issue['title'], MAX_TITLE),
      link: httpsUrl(issue['web_url']) ?? httpsUrl(issue['permalink']),
      level: plainText(issue['level'], 20),
      exception: exceptionLine(metadata['type'], metadata['value']),
      eventCount: plainText(issue['count'], 20),
      firstSeen: plainText(issue['firstSeen'], 40),
      lastSeen: plainText(issue['lastSeen'], 40),
    },
  };
}

/** Top in-app frames, most recent call first, as `file:line in function`. */
function inAppFrames(exception: Record<string, unknown>): string[] | undefined {
  const frames = record(exception['stacktrace'])['frames'];
  if (!Array.isArray(frames)) return undefined;
  const lines = frames
    .map(record)
    .filter((frame) => frame['in_app'] === true)
    .reverse()
    .slice(0, MAX_FRAMES)
    .map((frame) => {
      const file = cleanText(frame['filename'] ?? frame['module'], 120) ?? '<unknown>';
      const line = typeof frame['lineno'] === 'number' ? `:${frame['lineno']}` : '';
      const fn = cleanText(frame['function'], 80);
      return `${file}${line}${fn ? ` in ${fn}` : ''}`;
    });
  return lines.length > 0 ? lines : undefined;
}

/** Turn an event web URL (`…/issues/<id>/events/<event>/`) into the issue URL. */
function issueLinkFromEvent(value: unknown): string | undefined {
  const url = httpsUrl(value);
  return url?.replace(/events\/[^/]+\/?$/, '');
}

/** `resource: event_alert` — an issue alert rule fired for one event. */
function parseEventAlert(data: Record<string, unknown>): ParsedDelivery {
  const event = record(data['event']);
  const issueId = sentryIssueId(event['issue_id']);
  if (!issueId) return { ignored: 'event alert has no issue id' };

  const values = record(event['exception'])['values'];
  // Sentry lists chained exceptions oldest first; the last one was thrown last.
  const top = Array.isArray(values) ? record(values.at(-1)) : {};
  return {
    report: {
      issueId,
      title: cleanText(event['title'], MAX_TITLE),
      link: issueLinkFromEvent(event['web_url']),
      level: plainText(event['level'], 20),
      exception: exceptionLine(top['type'], top['value']),
      frames: inAppFrames(top),
      release: plainText(event['release'], 80),
    },
  };
}

/** Parse a verified Sentry delivery. Unknown resources and actions are ignored. */
export function parseSentryDelivery(
  resource: string | undefined,
  payload: unknown,
): ParsedDelivery {
  const body = record(payload);
  const data = record(body['data']);
  if (resource === 'issue') return parseIssue(body['action'], data);
  if (resource === 'event_alert') return parseEventAlert(data);
  return { ignored: `resource ${String(resource)} is not handled` };
}

/** Newer defined fields win; fields a delivery does not carry keep their old value. */
export function mergeReports(previous: SentryReport | undefined, next: SentryReport): SentryReport {
  const merged: SentryReport = { ...previous, issueId: next.issueId };
  for (const [key, value] of Object.entries(next)) {
    if (value !== undefined) (merged as Record<string, unknown>)[key] = value;
  }
  return merged;
}

const BLOCK_START = '<!-- flowly-sentry:start -->';
const BLOCK_END = '<!-- flowly-sentry:end -->';
const STATE_PREFIX = '<!-- flowly-sentry-state ';

/** The marker that ties one GitHub issue to one Sentry issue. */
export function sentryIssueMarker(issueId: string): string {
  return `<!-- flowly-sentry-issue:${issueId} -->`;
}

export function issueTitle(report: SentryReport): string {
  const label = report.shortId ?? report.issueId;
  return `[Sentry ${label}] ${report.title ?? report.exception ?? 'Error'}`;
}

function renderBlock(report: SentryReport): string {
  const value = (text: string | undefined) => (text ? `\`${text}\`` : 'not reported yet');
  const link = report.link
    ? `[${report.shortId ?? report.issueId}](${report.link})`
    : value(report.shortId);
  return [
    BLOCK_START,
    sentryIssueMarker(report.issueId),
    `${STATE_PREFIX}${JSON.stringify(report)} -->`,
    '## Sentry error',
    '',
    `- **Sentry issue:** ${link}`,
    `- **Status:** ${report.kind ?? 'not reported yet'}`,
    `- **Level:** ${value(report.level)}`,
    `- **Release:** ${value(report.release)}`,
    `- **Event count:** ${value(report.eventCount)}`,
    `- **First seen:** ${value(report.firstSeen)}`,
    `- **Last seen:** ${value(report.lastSeen)}`,
    '',
    '### Exception',
    '',
    '```text',
    report.exception ?? 'not reported yet',
    '```',
    '',
    '### Top in-app frames',
    '',
    '```text',
    ...(report.frames ?? ['not reported yet']),
    '```',
    '',
    '_Flowly rewrites this section on each Sentry delivery. It removes personal-data fields. Edit below this section._',
    BLOCK_END,
  ].join('\n');
}

const HUMAN_SECTIONS = [
  '',
  '## Expected behavior',
  '',
  '_A person writes what the code should do instead._',
  '',
  '## Acceptance criteria',
  '',
  '- [ ] A test reproduces the error and passes after the fix.',
  '',
  '_Flowly does not start a factory run from Sentry. After you fill in the sections above, add the `factory` label._',
].join('\n');

/** Read the stored report from a Flowly-written issue body. */
export function readReport(body: string): SentryReport | undefined {
  const start = body.indexOf(STATE_PREFIX);
  if (start < 0) return undefined;
  const end = body.indexOf(' -->', start + STATE_PREFIX.length);
  if (end < 0) return undefined;
  try {
    const parsed = JSON.parse(body.slice(start + STATE_PREFIX.length, end)) as SentryReport;
    return typeof parsed.issueId === 'string' ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Render the full body for a new issue, or replace only Flowly's block in an
 * existing body so a person's edits outside it stay.
 */
export function renderIssueBody(report: SentryReport, existingBody?: string): string {
  const block = renderBlock(report);
  if (existingBody === undefined) return `${block}\n${HUMAN_SECTIONS}`;
  const start = existingBody.indexOf(BLOCK_START);
  const end = existingBody.indexOf(BLOCK_END);
  if (start < 0 || end < start) return `${block}\n\n${existingBody}`;
  return existingBody.slice(0, start) + block + existingBody.slice(end + BLOCK_END.length);
}
