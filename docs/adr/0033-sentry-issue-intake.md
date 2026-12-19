# 33. Sentry intake writes one GitHub issue per Sentry issue

Date: 2026-12-19

## Status

Proposed

## Context

[ADR 0018](./0018-usage-flows-and-issue-intake.md) makes a labeled GitHub issue
the only factory intake. It says new sources create or update a GitHub issue,
add a triage label and never `factory`, and treat error text as untrusted.
Issue [#230](https://github.com/jellydn/flowly/issues/230) asks for that
adapter for Sentry.

Flowly has one HTTP surface: the Hono route map in `app.ts`, built by
`vite build` into the Flue node server (`dist/server.mjs`). GitHub events reach
Flowly through Actions, not through an HTTP receiver, and nothing in the
repository deploys the node server. Sentry can only call an HTTPS URL.

Sentry sends two webhooks that matter, and neither has all the data:

| Sentry resource | When it is sent                                    | Has                                                       | Does not have                 |
| --------------- | -------------------------------------------------- | --------------------------------------------------------- | ----------------------------- |
| `issue`         | `created`; `unresolved` with substatus `regressed` | issue id, short id, link, event count, seen times         | frames, release               |
| `event_alert`   | an issue alert rule fires for one event            | issue id, exception chain, frames, release, user, request | event count, new or regressed |

Both are signed with HMAC-SHA256 of the body and the integration's client
secret, in `Sentry-Hook-Signature`. The signature does not cover
`Sentry-Hook-Timestamp`.

## Decision

1. **`POST /webhooks/sentry` in `app.ts`** calls `createSentryIntake`
   (`sentry/intake.ts`). It needs `SENTRY_CLIENT_SECRET`, `GITHUB_TOKEN`, and
   `GITHUB_REPOSITORY`; without any of them it answers 503 and does nothing.
2. **Verify first.** The handler checks the signature over the raw body with a
   constant-time compare before it parses JSON. A missing or wrong signature
   gets 401 and no GitHub call.
3. **Accept both resources and merge them.** `issue` `created` is a new issue;
   `issue` `unresolved` with substatus `regressed` is a regression; every
   `event_alert` adds the exception, frames, and release. Other actions and
   resources get 200 `ignored`. A newer delivery replaces only the fields it
   carries, so the count from `issue` and the frames from `event_alert` both
   stay.
4. **Copy an allow-list, not the event.** `sentry/report.ts` copies only ids,
   title, level, link, exception type and message, in-app frame file, line,
   and function, release, count, and seen times. User, request, cookies,
   headers, contexts, tags, breadcrumbs, extra data, absolute paths, source
   lines, and frame variables never leave the payload. Free text is also
   scrubbed of e-mail and IP addresses, made one line, and stripped of
   backticks and HTML comment delimiters.
5. **One GitHub issue per Sentry issue.** A hidden marker
   `<!-- flowly-sentry-issue:<id> -->` in the body keys the issue. The handler
   finds it among issues with the `sentry` label (all states, up to 10,000). It creates the
   issue when none has the marker, updates it otherwise, writes nothing when
   the body would not change, and reopens a closed issue on a regression.
6. **Flowly owns one block of the body.** The block between
   `<!-- flowly-sentry:start -->` and `<!-- flowly-sentry:end -->` holds the
   fixed template (link, status, level, release, event count, seen times,
   exception, top five in-app frames) and the stored report as hidden JSON.
   An update replaces only that block, so the expected behavior and criteria a
   person writes below it stay.
7. **Triage label only.** The intake adds `sentry` when it creates the issue
   and never adds or removes other labels. It never calls the factory. A person
   adds expected behavior and the `factory` label (ADR 0018).
8. **One process, one writer.** Deliveries for the same Sentry issue run one at
   a time in the process, because Sentry sends `issue` and `event_alert` for a
   new issue at about the same time. Run one receiver process per repository,
   like the one-writer rule in [ADR 0013](./0013-shared-state-store-concurrency.md).
9. **Keep the Sentry link** on the issue. The post-deploy check
   ([#232](https://github.com/jellydn/flowly/issues/232)) reads it from the
   block and the marker.

### Hosting is not decided

This ADR does not choose where the receiver runs. The options:

| Option                                                                                                         | For                                                                       | Against                                                                                    |
| -------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| A. Run `dist/server.mjs` on the owner's VPS ([ADR 0010](./0010-vps-pilot-and-provider-policy.md)) behind HTTPS | No new code. One long-running process fits the one-writer rule.           | The agent routes are on the same server; the operator must expose only `/webhooks/sentry`. |
| B. A small serverless function that imports `createSentryIntake`                                               | No server to run. Scales to zero.                                         | New deploy target and secret store. Parallel instances break the one-writer rule.          |
| C. A relay that turns the Sentry webhook into a GitHub `repository_dispatch`, then an Actions job              | GitHub runs the write with a workflow concurrency group per Sentry issue. | Needs a relay that Sentry can reach anyway, adds minutes of delay, and a new workflow.     |

## Alternatives

- **Search issues with the GitHub search API.** Rejected. The search index is
  late by seconds to minutes, so a duplicate delivery could create a second
  issue. Listing the `sentry` label reads current state.
- **Accept `issue` webhooks only and fetch the latest event from the Sentry
  API.** Rejected for now. It needs a Sentry API token and a second client, and
  the event alert already brings the frames.
- **Rewrite the whole issue body on each delivery.** Rejected. It would erase
  the expected behavior that a person must add before the `factory` label.
- **Post each delivery as a comment.** Rejected. Noisy alerts would bury the
  issue, and the factory reads only the title and body.

## Consequences

### 📋 Positive

- A Sentry error reaches the issues flow with no manual copy, and with no
  personal-data fields.
- Duplicate and regressed deliveries change the same issue; the factory's run
  identity and `Closes #<issue>` keep working with no factory change.
- The handler is pure apart from its GitHub port, so tests replay recorded
  payloads with a fake client.

### 📋 Negative

- Nothing runs until an owner picks a hosting option and configures the
  Sentry integration.
- The token must have push access to the repository: GitHub drops labels on a
  new issue otherwise, and an issue without the `sentry` label is not found
  again, so the next delivery creates another one.
- A person who removes the `sentry` label or the marker breaks the link; the
  next delivery opens a new issue. So does a repository with more than 10,000
  `sentry` issues, because the lookup reads at most 100 pages.
- A failed GitHub call answers 502 and is not retried in the process. The next
  Sentry delivery for the issue reads GitHub again and writes the current
  report.
- The route reads the secret and the token once; changing them needs a
  restart.
- The signature does not cover the timestamp, so a captured delivery can be
  replayed. A replay only writes the same issue again.
- The e-mail and IP scrub is a pattern match. Other personal data inside an
  exception message, such as a name, can still reach the issue.
- An `event_alert` cannot tell new from regressed. Only the `issue` webhook
  sets the status.
