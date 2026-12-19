/**
 * Acceptance-criterion evidence for the completion summary (ADR 0030). A
 * status comes only from trusted records for the run's exact candidate: the
 * check evidence of ADR 0023, the changed files that trusted Git recorded, and
 * audited operator decisions. The reviewer's judgment and implementer claims
 * never decide a status.
 */

import type { AcceptanceCriterion, FactoryRun } from './types.ts';

export type CriterionStatus = 'passed' | 'failed' | 'unverified';

export type CriterionEvidence = {
  /** 1-based position in the plan, as `runs decide` takes it. */
  number: number;
  description: string;
  status: CriterionStatus;
  /** One line for each piece of evidence or each reason it is missing. */
  evidence: string[];
};

type Part = { status: CriterionStatus; line: string };

/** The status of each plan criterion for the run's current candidate. */
export function criterionEvidence(run: FactoryRun): CriterionEvidence[] {
  return (run.plan?.acceptanceCriteria ?? []).map((criterion, index) => ({
    number: index + 1,
    description: criterion.description,
    ...decide(run, criterion),
  }));
}

/**
 * Verified completion needs every criterion to pass. Every criterion is
 * required, and a run without criteria is not verified.
 */
export function criteriaVerified(criteria: CriterionEvidence[]): boolean {
  return criteria.length > 0 && criteria.every((criterion) => criterion.status === 'passed');
}

/** One line such as "2 passed, 1 failed, 0 unverified. Verified completion: no." */
export function summarizeCriteria(criteria: CriterionEvidence[]): string {
  const count = (status: CriterionStatus) =>
    criteria.filter((criterion) => criterion.status === status).length;
  return `${count('passed')} passed, ${count('failed')} failed, ${count('unverified')} unverified. Verified completion: ${criteriaVerified(criteria) ? 'yes' : 'no'}.`;
}

function decide(
  run: FactoryRun,
  criterion: AcceptanceCriterion,
): Pick<CriterionEvidence, 'status' | 'evidence'> {
  const candidate = run.implementation?.commitSha;
  const parts: Part[] = [
    ...(criterion.checks ?? []).map((command) => checkPart(run, command)),
    ...(criterion.artifacts ?? []).map((artifact) => artifactPart(run, artifact)),
  ];
  if (criterion.manualReview) {
    parts.push({ status: 'unverified', line: 'Needs a manual review decision.' });
  }
  if (parts.length === 0) {
    parts.push({ status: 'unverified', line: 'No trusted evidence is mapped to this criterion.' });
  }
  const trusted = combine(parts);
  const decisions = (run.criterionDecisions ?? []).filter(
    (decision) => decision.criterion === criterion.description,
  );
  const decision = decisions.findLast((item) => item.candidateSha === candidate);
  const lines = parts.map((part) => part.line);
  for (const stale of decisions.filter((item) => item.candidateSha !== candidate)) {
    lines.push(
      `Stale manual decision by ${stale.by} for ${short(stale.candidateSha)}; it does not apply to ${short(candidate)}.`,
    );
  }
  if (!decision) return { status: trusted, evidence: lines };
  lines.push(`Manual decision by ${decision.by}: ${decision.decision}. ${decision.note}`);
  // A person can resolve missing evidence or fail a criterion, but not pass over a failed check.
  const status = trusted === 'failed' || decision.decision === 'failed' ? 'failed' : 'passed';
  return { status, evidence: lines };
}

function checkPart(run: FactoryRun, command: string): Part {
  const candidate = run.implementation?.commitSha;
  const evidence = run.implementation?.evidence;
  const label = `Check \`${command}\``;
  if (!evidence) {
    return { status: 'unverified', line: `${label}: no trusted check evidence was recorded.` };
  }
  if (evidence.candidateSha !== candidate) {
    return {
      status: 'unverified',
      line: `${label}: evidence is stale; it is for ${short(evidence.candidateSha)}, not candidate ${short(candidate)}.`,
    };
  }
  const result = evidence.checks.find((check) => check.command === command);
  if (!result) {
    return { status: 'unverified', line: `${label} did not run on ${short(candidate)}.` };
  }
  if (result.timedOut) {
    return { status: 'failed', line: `${label} timed out on ${short(candidate)}.` };
  }
  if (result.exitCode !== 0) {
    return {
      status: 'failed',
      line: `${label} failed with exit code ${result.exitCode} on ${short(candidate)}.`,
    };
  }
  // ADR 0023: passing checks cannot prove a criterion when the candidate changed them.
  if (evidence.changedDefinitions.length) {
    return {
      status: 'unverified',
      line: `${label} passed on ${short(candidate)}, but the candidate changed check definitions: ${evidence.changedDefinitions.join(', ')}.`,
    };
  }
  return { status: 'passed', line: `${label} passed on ${short(candidate)}.` };
}

function artifactPart(run: FactoryRun, artifact: string): Part {
  const candidate = run.implementation?.commitSha;
  const directory = `${artifact.replace(/\/$/, '')}/`;
  const changed = (run.implementation?.changedFiles ?? []).some(
    (file) => file === artifact || file.startsWith(directory),
  );
  return changed
    ? { status: 'passed', line: `Artifact \`${artifact}\` changed in ${short(candidate)}.` }
    : {
        status: 'unverified',
        line: `Artifact \`${artifact}\` is not in the changes of ${short(candidate)}.`,
      };
}

function combine(parts: Part[]): CriterionStatus {
  if (parts.some((part) => part.status === 'failed')) return 'failed';
  if (parts.some((part) => part.status === 'unverified')) return 'unverified';
  return 'passed';
}

function short(sha: string | undefined): string {
  return sha ? sha.slice(0, 12) : 'no candidate';
}
