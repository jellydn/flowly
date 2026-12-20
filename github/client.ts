/**
 * Thin GitHub REST API client using the global `fetch`. No heavyweight
 * dependency (@octokit) is introduced — the reviewer and factory publisher
 * share this client. The token is held only here and in trusted adapters; it
 * is never passed into the agent's sandbox or registered tools' input schemas.
 */

export type PrApiData = {
  number: number;
  title: string;
  body: string;
  user: { login: string };
  head: { sha: string; ref: string };
  base: { sha: string; ref: string };
  draft: boolean;
};

export type GitHubReviewComment = {
  path: string;
  /** Line in the new (right) side of the diff. */
  line: number;
  side: 'RIGHT' | 'LEFT';
  body: string;
};

export type GitHubReviewPayload = {
  event: 'REQUEST_CHANGES' | 'COMMENT' | 'APPROVE';
  body: string;
  comments: GitHubReviewComment[];
};

export type SubmitReviewResult = { id: number; html_url: string };

/** A GitHub pull request as returned by the REST API. */
export type GitHubPullRequest = {
  number: number;
  html_url: string;
  draft: boolean;
  state: 'open' | 'closed';
  head: { ref: string };
  base: { ref: string };
  body?: string | null;
};

/** A check run on a commit, as returned by the Checks API. */
export type GitHubCheckRun = {
  name: string;
  status: 'queued' | 'in_progress' | 'completed' | 'waiting' | 'requested' | 'pending';
  conclusion: string | null;
};

/** A commit status (the older Statuses API), as returned by the combined status. */
export type GitHubCommitStatus = {
  context: string;
  state: 'success' | 'pending' | 'failure' | 'error';
};

/** The PR fields outcome accounting reads (ADR 0025). */
export type GitHubPullRequestSummary = {
  number: number;
  title: string;
  body: string | null;
  head: { sha: string; ref: string };
  merged_at: string | null;
  merge_commit_sha: string | null;
};

export type GitHubPullRequestReview = {
  state: string;
  commit_id: string | null;
  submitted_at?: string | null;
  user: { login: string; type?: string } | null;
};

export type GitHubIssueSummary = {
  number: number;
  title: string;
  body: string | null;
  state: 'open' | 'closed';
  created_at: string;
};

/** A GitHub issue (PR) comment as returned by the REST API. */
export type IssueComment = {
  id: number;
  body: string;
  created_at: string;
  updated_at: string;
  user: { login: string } | null;
  /** Present on repository-wide issue-comment listings. */
  issue_url?: string;
};

/** Result of creating or updating an issue comment. */
export type IssueCommentResult = { id: number; html_url: string };

export class GitHubApiError extends Error {
  /**
   * True only when GitHub says this 403 or 429 is a rate limit: a server
   * delay header or a "rate limit" message. Other 403s are permission errors.
   */
  readonly rateLimited: boolean;

  constructor(
    message: string,
    readonly status: number,
    readonly responseBody: string,
    /** The delay GitHub asked for, from `retry-after` or `x-ratelimit-reset`. */
    readonly retryAfterMs?: number,
  ) {
    super(message);
    this.name = 'GitHubApiError';
    this.rateLimited =
      (status === 403 || status === 429) &&
      (retryAfterMs !== undefined || /rate limit/i.test(responseBody));
  }
}

/**
 * The delay GitHub asks for: `retry-after` (secondary rate limit), else the
 * time until `x-ratelimit-reset` when `x-ratelimit-remaining` is 0 (primary
 * rate limit). Undefined when GitHub sends neither signal.
 */
export function githubRetryAfterMs(headers: Headers, now = Date.now()): number | undefined {
  const retryAfter = headers.get('retry-after')?.trim();
  if (retryAfter) {
    const seconds = Number(retryAfter);
    const until = Number.isFinite(seconds) ? now + seconds * 1000 : Date.parse(retryAfter);
    if (!Number.isNaN(until)) return Math.max(0, until - now);
  }
  if (headers.get('x-ratelimit-remaining') !== '0') return undefined;
  const reset = Number(headers.get('x-ratelimit-reset'));
  return Number.isFinite(reset) ? Math.max(0, reset * 1000 - now) : 0;
}

export type GitHubClientOptions = {
  owner: string;
  repo: string;
  token: string;
  /** Override the REST API base URL (GHES / proxy). Defaults to api.github.com. */
  apiUrl?: string;
};

const DEFAULT_API_URL = 'https://api.github.com';

export class GitHubClient {
  readonly owner: string;
  readonly repo: string;
  private readonly token: string;
  private readonly apiUrl: string;

  constructor(options: GitHubClientOptions) {
    this.owner = options.owner;
    this.repo = options.repo;
    this.token = options.token;
    this.apiUrl = options.apiUrl ?? DEFAULT_API_URL;
  }

  /**
   * Build a client from GitHub Actions environment variables. `GITHUB_TOKEN`
   * and `GITHUB_REPOSITORY` (owner/repo) are required. `GITHUB_API_URL` is
   * optional and set automatically on GHES runners.
   */
  static fromEnv(env: Record<string, string | undefined>): GitHubClient {
    const token = env['GITHUB_TOKEN'];
    if (!token) throw new Error('GITHUB_TOKEN is required for the PR reviewer.');
    const repository = env['GITHUB_REPOSITORY'];
    if (!repository || !repository.includes('/')) {
      throw new Error('GITHUB_REPOSITORY must be set to "owner/repo" for the PR reviewer.');
    }
    const [owner, repo] = repository.split('/');
    return new GitHubClient({
      owner,
      repo,
      token,
      apiUrl: env['GITHUB_API_URL'] ?? DEFAULT_API_URL,
    });
  }

  /** GET /repos/{owner}/{repo}/pulls/{prNumber} */
  async getPr(prNumber: number): Promise<PrApiData> {
    return this.requestJson<PrApiData>(
      'GET',
      `/repos/${this.owner}/${this.repo}/pulls/${prNumber}`,
    );
  }

  /** POST /repos/{owner}/{repo}/pulls/{prNumber}/reviews */
  async submitReview(prNumber: number, payload: GitHubReviewPayload): Promise<SubmitReviewResult> {
    return this.requestJson<SubmitReviewResult>(
      'POST',
      `/repos/${this.owner}/${this.repo}/pulls/${prNumber}/reviews`,
      payload,
    );
  }

  /**
   * GET /repos/{owner}/{repo}/issues/{prNumber}/comments — list all PR-level
   * (issue) comments. Paginates through all pages, with a bounded default that
   * callers can override when they must find a hidden state comment anywhere
   * in a long thread.
   */
  async listIssueComments(
    prNumber: number,
    options: { maxPages?: number } = {},
  ): Promise<IssueComment[]> {
    const all: IssueComment[] = [];
    let page = 1;
    const perPage = 100;
    const maxPages = options.maxPages ?? 20;
    while (page <= maxPages) {
      const batch = await this.requestJson<IssueComment[]>(
        'GET',
        `/repos/${this.owner}/${this.repo}/issues/${prNumber}/comments?per_page=${perPage}&page=${page}`,
      );
      all.push(...batch);
      if (batch.length < perPage) break;
      page += 1;
    }
    return all;
  }

  /** GET /repos/{owner}/{repo}/issues/comments — bounded repository outcome history. */
  async listRepositoryIssueComments(): Promise<IssueComment[]> {
    const all: IssueComment[] = [];
    const perPage = 100;
    for (let page = 1; page <= 20; page += 1) {
      const batch = await this.requestJson<IssueComment[]>(
        'GET',
        `/repos/${this.owner}/${this.repo}/issues/comments?per_page=${perPage}&page=${page}`,
      );
      all.push(...batch);
      if (batch.length < perPage) break;
    }
    return all;
  }

  /** POST /repos/{owner}/{repo}/issues/{prNumber}/comments */
  async createIssueComment(prNumber: number, body: string): Promise<IssueCommentResult> {
    return this.requestJson<IssueCommentResult>(
      'POST',
      `/repos/${this.owner}/${this.repo}/issues/${prNumber}/comments`,
      { body },
    );
  }

  /** PATCH /repos/{owner}/{repo}/issues/comments/{commentId} */
  async updateIssueComment(
    commentId: number,
    body: string,
    expectedUpdatedAt?: string,
  ): Promise<IssueCommentResult> {
    return this.requestJson<IssueCommentResult>(
      'PATCH',
      `/repos/${this.owner}/${this.repo}/issues/comments/${commentId}`,
      { body },
      expectedUpdatedAt ? { 'If-Unmodified-Since': expectedUpdatedAt } : undefined,
    );
  }

  /**
   * POST /repos/{owner}/{repo}/pulls — always creates a draft. The factory
   * publisher is the only caller; it never auto-merges.
   */
  async createDraftPullRequest(input: {
    title: string;
    body: string;
    head: string;
    base: string;
  }): Promise<GitHubPullRequest> {
    return this.requestJson<GitHubPullRequest>('POST', `/repos/${this.owner}/${this.repo}/pulls`, {
      title: input.title,
      body: input.body,
      head: input.head,
      base: input.base,
      draft: true,
    });
  }

  /**
   * GET /repos/{owner}/{repo}/pulls?head={owner}:{ref} — open PRs only, so a
   * closed or merged factory PR does not block a later draft.
   */
  async findPullRequestsByHead(head: string): Promise<GitHubPullRequest[]> {
    const query = new URLSearchParams({
      head: `${this.owner}:${head}`,
      state: 'open',
      per_page: '100',
    });
    return this.requestJson<GitHubPullRequest[]>(
      'GET',
      `/repos/${this.owner}/${this.repo}/pulls?${query.toString()}`,
    );
  }

  /** GET /repos/{owner}/{repo}/commits/{sha}/check-runs — the latest run of each check. */
  async listCheckRuns(sha: string): Promise<GitHubCheckRun[]> {
    return this.listCommitPages(
      `commits/${encodeURIComponent(sha)}/check-runs?filter=latest`,
      (page) =>
        this.requestJson<{ check_runs: GitHubCheckRun[] }>('GET', page).then((r) => r.check_runs),
    );
  }

  /** GET /repos/{owner}/{repo}/commits/{sha}/status — the latest commit status per context. */
  async listCommitStatuses(sha: string): Promise<GitHubCommitStatus[]> {
    return this.listCommitPages(`commits/${encodeURIComponent(sha)}/status?`, (page) =>
      this.requestJson<{ statuses: GitHubCommitStatus[] }>('GET', page).then((r) => r.statuses),
    );
  }

  /** Follow 100-item pages of a commit listing until a page is not full, at most 10 pages. */
  private async listCommitPages<T>(
    path: string,
    read: (page: string) => Promise<T[]>,
  ): Promise<T[]> {
    const all: T[] = [];
    const separator = path.endsWith('?') ? '' : '&';
    for (let page = 1; page <= 10; page += 1) {
      const batch = await read(
        `/repos/${this.owner}/${this.repo}/${path}${separator}per_page=100&page=${page}`,
      );
      all.push(...batch);
      if (batch.length < 100) break;
    }
    return all;
  }

  /** GET /repos/{owner}/{repo}/pulls?state=all — newest first, at most `maxPages` pages. */
  async listPullRequests(maxPages = 30): Promise<GitHubPullRequestSummary[]> {
    return this.listPages(`/repos/${this.owner}/${this.repo}/pulls`, maxPages, {
      state: 'all',
      sort: 'created',
      direction: 'desc',
    });
  }

  /** GET /repos/{owner}/{repo}/pulls/{prNumber}/reviews */
  async listPullRequestReviews(prNumber: number): Promise<GitHubPullRequestReview[]> {
    return this.listPages(`/repos/${this.owner}/${this.repo}/pulls/${prNumber}/reviews`, 10);
  }

  /** POST /repos/{owner}/{repo}/issues — GitHub drops `labels` unless the token has push access. */
  async createIssue(input: {
    title: string;
    body: string;
    labels: string[];
  }): Promise<GitHubIssueSummary> {
    return this.requestJson<GitHubIssueSummary>(
      'POST',
      `/repos/${this.owner}/${this.repo}/issues`,
      input,
    );
  }

  /** PATCH /repos/{owner}/{repo}/issues/{issueNumber} */
  async updateIssue(
    issueNumber: number,
    input: { body: string; state?: 'open' },
  ): Promise<GitHubIssueSummary> {
    return this.requestJson<GitHubIssueSummary>(
      'PATCH',
      `/repos/${this.owner}/${this.repo}/issues/${issueNumber}`,
      input,
    );
  }

  /** GET /repos/{owner}/{repo}/issues?labels={label}&state=all — issues only, not PRs. */
  async listIssuesWithLabel(label: string, maxPages = 10): Promise<GitHubIssueSummary[]> {
    const items = await this.listPages<GitHubIssueSummary & { pull_request?: unknown }>(
      `/repos/${this.owner}/${this.repo}/issues`,
      maxPages,
      { state: 'all', labels: label },
    );
    return items.filter((item) => !item.pull_request);
  }

  private async listPages<T>(
    path: string,
    maxPages: number,
    query: Record<string, string> = {},
  ): Promise<T[]> {
    const all: T[] = [];
    for (let page = 1; page <= maxPages; page += 1) {
      const params = new URLSearchParams({ ...query, per_page: '100', page: String(page) });
      const batch = await this.requestJson<T[]>('GET', `${path}?${params.toString()}`);
      all.push(...batch);
      if (batch.length < 100) break;
    }
    return all;
  }

  private async requestJson<T>(
    method: string,
    path: string,
    body?: unknown,
    extraHeaders?: Record<string, string>,
  ): Promise<T> {
    const url = `${this.apiUrl}${path}`;
    const response = await fetch(url, {
      method,
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${this.token}`,
        'X-GitHub-Api-Version': '2022-11-28',
        ...extraHeaders,
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(30_000),
    });

    const text = await response.text();
    if (!response.ok) {
      throw new GitHubApiError(
        `GitHub API ${method} ${path} failed with ${response.status}`,
        response.status,
        text,
        githubRetryAfterMs(response.headers),
      );
    }

    return JSON.parse(text) as T;
  }
}
