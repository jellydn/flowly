/**
 * Trusted draft-PR publisher for factory runs. It posts structured issue,
 * verification, and independent-review data — never implementer scratch —
 * and it cannot approve or merge.
 */

import type { GitHubClient, GitHubPullRequest } from '../github/client.ts';
import { criterionEvidence, summarizeCriteria } from './criterion-evidence.ts';
import { assertFactoryBranch } from './git.ts';
import { FactoryEffectConflictError } from './orchestrator.ts';
import type { FactoryRun } from './types.ts';

export type FactoryPullRequestRecord = {
  number: number;
  htmlUrl: string;
  draft: boolean;
  head: string;
  base: string;
  /** GitHub issue-state. Closed/merged PRs must not be reused. */
  state: 'open' | 'closed';
  /** PR description; carries the run marker that makes publication idempotent. */
  body?: string | null;
};

/** Hidden idempotency key: one draft PR per factory run. */
export function factoryRunMarker(runId: string): string {
  return `<!-- flowly-factory-run: ${runId} -->`;
}

export type FactoryPullRequestClient = {
  owner: string;
  repo: string;
  createDraftPullRequest(input: {
    title: string;
    body: string;
    head: string;
    base: string;
  }): Promise<FactoryPullRequestRecord>;
  findPullRequestsByHead(head: string): Promise<FactoryPullRequestRecord[]>;
};

export type FactoryDraftPrPublisherOptions = {
  baseBranch?: string;
};

/** Map the GitHub REST client onto the factory publisher's record shape. */
export function createGitHubFactoryPullRequestClient(
  client: GitHubClient,
): FactoryPullRequestClient {
  return {
    owner: client.owner,
    repo: client.repo,
    async createDraftPullRequest(input) {
      return toRecord(await client.createDraftPullRequest(input));
    },
    async findPullRequestsByHead(head) {
      return (await client.findPullRequestsByHead(head)).map(toRecord);
    },
  };
}

/**
 * Creates or reuses one draft PR for a reviewed factory run. Duplicate
 * deliveries for the same factory branch return the existing PR.
 */
export class FactoryDraftPrPublisher {
  constructor(
    private readonly client: FactoryPullRequestClient,
    private readonly options: FactoryDraftPrPublisherOptions = {},
  ) {}

  async publish(run: FactoryRun): Promise<FactoryPullRequestRecord> {
    if (!run.review) {
      throw new Error(`Factory run ${run.id} must be independently reviewed first.`);
    }
    const ours = await this.find(run);
    if (ours) return ours;

    const created = await this.client.createDraftPullRequest({
      title: `[factory] ${run.task.title}`,
      body: renderFactoryPrBody(run),
      head: run.branch!,
      base: this.base(run),
    });
    if (!isReusableDraft(created)) {
      throw new Error('Factory publisher refused a non-draft pull request.');
    }
    return created;
  }

  /**
   * The open draft PR that carries this run's marker, or null when there is
   * none. It throws when the branch has a PR that this run cannot own, so a
   * caller can reconcile an uncertain publication before it creates one.
   */
  async find(run: FactoryRun): Promise<FactoryPullRequestRecord | null> {
    if (!run.branch) throw new Error(`Factory run ${run.id} has no factory-owned branch.`);
    assertFactoryBranch(run.branch);
    const expectedRepository = `${this.client.owner}/${this.client.repo}`;
    if (run.task.repository !== expectedRepository) {
      throw new Error(
        `Factory run ${run.id} targets ${run.task.repository}, not ${expectedRepository}.`,
      );
    }

    const existing = (await this.client.findPullRequestsByHead(run.branch))
      .slice()
      .sort((left, right) => left.number - right.number);
    const reusable = existing.filter((pullRequest) => isReusableDraft(pullRequest));
    const openNonDraft = existing.find(
      (pullRequest) => pullRequest.state === 'open' && !pullRequest.draft,
    );
    // The branch has a PR that this run cannot own: a retry could not make it a draft of this run.
    if (openNonDraft) {
      throw new FactoryEffectConflictError('Factory publisher refused a non-draft pull request.');
    }
    const marker = factoryRunMarker(run.id);
    const ours = reusable.find((pullRequest) => pullRequest.body?.includes(marker));
    if (ours && ours.base !== this.base(run)) {
      throw new FactoryEffectConflictError(
        `Factory publisher refused: draft PR #${ours.number} targets ${ours.base}, but run ${run.id} was reviewed against ${this.base(run)}.`,
      );
    }
    if (ours) return ours;
    // A draft without this run's marker belongs to another run or predates
    // markers; Flowly cannot prove it is this run's PR, so it fails closed.
    const unowned = reusable[0];
    if (unowned) {
      throw new FactoryEffectConflictError(
        `Factory publisher refused: draft PR #${unowned.number} on ${run.branch} has no marker for factory run ${run.id}.`,
      );
    }
    return null;
  }

  /** The base the attempt was cloned from and reviewed against (ADR 0031); older runs use the option. */
  private base(run: FactoryRun): string {
    return (
      run.implementation?.baseRef?.replace(/^origin\//, '') ?? this.options.baseBranch ?? 'main'
    );
  }
}

/** Render the human-facing draft PR body from persisted factory state. */
export function renderFactoryPrBody(run: FactoryRun): string {
  if (!run.review || !run.implementation || !run.plan) {
    throw new Error(`Factory run ${run.id} is missing review, implementation, or plan data.`);
  }

  // Status comes from trusted evidence (ADR 0030); the reviewer's judgment is shown, not counted.
  const judgments = run.review.acceptanceCriteria;
  const evidence = criterionEvidence(run);
  const criteria = evidence
    .map((criterion) => {
      const judgment = judgments.find((item) => item.description === criterion.description);
      return [
        `- **${criterion.status}** ${criterion.description}`,
        ...criterion.evidence.map((line) => `  - ${line}`),
        ...(judgment
          ? [
              `  - Reviewer: ${judgment.satisfied ? 'satisfied' : 'not satisfied'}. ${judgment.evidence}`,
            ]
          : []),
      ].join('\n');
    })
    .join('\n');
  const commands = run.implementation.commands
    .map((command) => `- \`${command.command}\` → exit ${command.exitCode}`)
    .join('\n');
  const findings =
    run.review.unresolvedFindings.length === 0
      ? '- none'
      : run.review.unresolvedFindings.map((finding) => `- ${finding}`).join('\n');
  const files = run.implementation.changedFiles.map((file) => `- ${file}`).join('\n');

  // A campaign batch is one of many PRs for its issue, so merging it must not close the issue.
  const { campaign, issueNumber } = run.task;
  return [
    campaign
      ? `Part of #${issueNumber} (migration campaign ${campaign.campaignId}, ${campaign.batchId})`
      : `Closes #${issueNumber}`,
    '',
    '## Implementation summary',
    '',
    run.plan.summary,
    '',
    'Changed files:',
    files || '- none',
    '',
    '## Acceptance criteria',
    '',
    summarizeCriteria(evidence),
    '',
    criteria || '- none',
    '',
    '## Verification',
    '',
    commands || '- none',
    '',
    '## Independent review',
    '',
    `Ready for human review: ${run.review.readyForHumanReview ? 'yes' : 'no'}`,
    '',
    run.review.summary,
    '',
    '### Unresolved findings',
    '',
    findings,
    '',
    '---',
    "This is a **draft** pull request created by Flowly's software factory.",
    'Flowly never auto-merges or auto-approves its own implementation.',
    factoryRunMarker(run.id),
  ].join('\n');
}

function isReusableDraft(pullRequest: FactoryPullRequestRecord): boolean {
  return pullRequest.state === 'open' && pullRequest.draft;
}

function toRecord(pullRequest: GitHubPullRequest): FactoryPullRequestRecord {
  return {
    number: pullRequest.number,
    htmlUrl: pullRequest.html_url,
    draft: pullRequest.draft,
    head: pullRequest.head.ref,
    base: pullRequest.base.ref,
    state: pullRequest.state,
    body: pullRequest.body,
  };
}
