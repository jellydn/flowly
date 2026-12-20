# 38. GitHub rate limits are retryable and keep the server delay

Date: 2026-12-20

## Status

Proposed

## Context

GitHub answers its primary rate limit with **403**, not only 429, with
`x-ratelimit-remaining: 0`, `x-ratelimit-reset`, and a body such as
`{"message":"API rate limit exceeded …"}`. A secondary rate limit sends
`retry-after` in seconds.

`GitHubClient.requestJson` (`github/client.ts`) threw a `GitHubApiError` with
the status and body only, so the delay headers were lost. The shared
`classifyError` (`reliability/errors.ts`) maps any message with `403` to a
`PermissionError`, which is not retryable. So the GitHub checks wait of
[ADR 0029](./0029-github-checks-on-draft-pr-head.md), which retries transient
reads, stopped the run at the first rate-limited poll. When it did retry a
429, it polled on its own 30-second interval, which can be before GitHub
allows the next call.

`classifyError` is also used by the inspection tools
(`reliability/resilient-tool.ts`, `reliability/fallback.ts`), so a 403 must
not become retryable in general: a missing permission must still fail at once.

## Decision

1. **The GitHub client keeps the server delay.** On a failed response,
   `githubRetryAfterMs` reads `retry-after` (seconds or an HTTP date). Without
   it, when `x-ratelimit-remaining` is `0`, it uses the time until
   `x-ratelimit-reset`. `GitHubApiError.retryAfterMs` holds the result, or
   `undefined` when GitHub sent neither header.
2. **Only GitHub's own signal makes a 403 a rate limit.** `GitHubApiError`
   sets `rateLimited` for a 403 or 429 that has a server delay or a
   "rate limit" message in its body. `classifyError` checks `rateLimited`
   before its status rules and returns a `RateLimitError` with the delay. Any
   other 403 stays a `PermissionError`.
3. **Callers wait at least the server delay, within their own bound.**
   `observeGitHubChecks` sleeps the larger of its poll interval and the
   delay, and never past its deadline. `runWithRetry` waits the larger of its
   backoff and the delay, and never more than `maxDelayMs`.

This changes point 2 of ADR 0029: a transient read error still skips the
poll, but a rate limit now waits for GitHub's delay instead of the normal
interval.

## Consequences

### 📋 Positive

- A rate-limited read during the checks wait no longer fails the run, and
  the next read comes when GitHub allows it, so it does not waste quota.
- The inspection tools keep failing at once on a 403 without a rate-limit
  signal.

### 📋 Negative

- A primary-limit reset can be up to an hour away. The checks wait still
  ends at its deadline (at most 60 minutes), so a long reset can end the run
  as `timeout` or with the 403.
- `runWithRetry` caps the delay at `maxDelayMs` (default 5 seconds), so a
  longer server delay can still make it retry too early and fail. Callers
  that need the full delay must use their own deadline, as the checks wait
  does.
- The body match on "rate limit" depends on GitHub's message text. The
  headers are the main signal; the text covers a response without them.
