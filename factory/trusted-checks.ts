import { createHash } from 'node:crypto';
import * as v from 'valibot';
import { runTrustedGit, type FactoryGitWorkspace } from './git.ts';
import type { FactoryRun, ReviewVerdict } from './types.ts';
import type { VerificationCommandResult } from './verification.ts';

/** The owner check policy, read only from the pinned base commit (ADR 0023). */
export const CHECK_POLICY_PATH = '.flowly/checks.json';

/**
 * The owner policy at the pinned base. `mandatory` commands must appear,
 * unchanged, in every plan. A change to a `definitions` path (or to the
 * policy file) needs explicit human review, because it can change what a
 * passing check means.
 */
export type PinnedCheckPolicy = {
  baseSha: string;
  digest: string;
  mandatory: string[];
  definitions: string[];
  /** GitHub checks that must pass on the draft PR head before the run is human-ready (ADR 0029). */
  github?: GitHubCheckPolicy;
};

export type GitHubCheckPolicy = { checks: string[]; timeoutMinutes: number };

/**
 * Trusted record that the checks of one verification ran on one exact
 * candidate. It is valid only for the identity it records: a change to the
 * policy, the verifier environment, the base, or the candidate commit needs
 * new evidence. Persisted with the implementation result.
 */
export type CheckEvidence = {
  /** sha256 of the policy file at the base, or `none` when the base has no policy. */
  policyDigest: string;
  /** sha256 of the verifier environment description (backend, runtime, limits). */
  imageDigest: string;
  baseSha: string;
  /** The commit the checks ran on and that Flowly pushes. */
  candidateSha: string;
  /** Commands that the owner policy requires. */
  mandatory: string[];
  /** Changed files that define checks; non-empty means a human must review them. */
  changedDefinitions: string[];
  checks: Array<{ command: string; exitCode: number; timedOut: boolean; durationMs: number }>;
  /** The policy's GitHub checks for the draft PR head; absent when it names none. */
  github?: GitHubCheckPolicy;
};

/** Fits inside the 30-minute `factory` job together with implementation and review. */
const DEFAULT_GITHUB_TIMEOUT_MINUTES = 10;

const policySchema = v.strictObject({
  version: v.literal(1),
  mandatory: v.pipe(
    v.array(v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(1_000))),
    v.maxLength(20),
  ),
  definitions: v.optional(
    v.array(
      v.pipe(
        v.string(),
        v.minLength(1),
        v.check(
          (file) => !file.startsWith('/') && !file.split('/').includes('..'),
          'must be a path inside the repository',
        ),
      ),
    ),
    [],
  ),
  github: v.optional(
    v.strictObject({
      checks: v.pipe(
        v.array(v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(200))),
        v.minLength(1),
        v.maxLength(20),
      ),
      timeoutMinutes: v.optional(
        v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(60)),
        DEFAULT_GITHUB_TIMEOUT_MINUTES,
      ),
    }),
  ),
});

/** Used when no trusted policy source is wired, such as in unit tests. */
const UNPINNED_POLICY: PinnedCheckPolicy = {
  baseSha: 'unpinned',
  digest: 'none',
  mandatory: [],
  definitions: [],
};

export function unpinnedCheckPolicy(): Promise<PinnedCheckPolicy> {
  return Promise.resolve(UNPINNED_POLICY);
}

export function parseCheckPolicy(content: string, baseSha: string): PinnedCheckPolicy {
  let json: unknown;
  try {
    json = JSON.parse(content);
  } catch (error) {
    throw new Error(`${CHECK_POLICY_PATH} at ${baseSha} is not JSON: ${(error as Error).message}`);
  }
  const result = v.safeParse(policySchema, json);
  if (!result.success) {
    const issue = result.issues[0];
    throw new Error(
      `${CHECK_POLICY_PATH} at ${baseSha} is invalid: ${v.getDotPath(issue) ?? 'root'}: ${issue.message}`,
    );
  }
  return {
    baseSha,
    digest: sha256(content),
    mandatory: result.output.mandatory,
    definitions: result.output.definitions,
    ...(result.output.github ? { github: result.output.github } : {}),
  };
}

/**
 * Read the owner policy from the base commit of the clone with trusted Git.
 * The candidate never writes the clone's refs, so its changes to the policy
 * file cannot change the policy that judges it.
 */
export async function readPinnedCheckPolicy(
  workspace: FactoryGitWorkspace,
): Promise<PinnedCheckPolicy> {
  const baseSha = (
    await runTrustedGit(['rev-parse', '--verify', `${workspace.baseRef}^{commit}`], workspace.path)
  ).stdout.trim();
  const listed = await runTrustedGit(['ls-tree', baseSha, '--', CHECK_POLICY_PATH], workspace.path);
  if (!listed.stdout.trim()) return { ...UNPINNED_POLICY, baseSha };
  const content = (
    await runTrustedGit(['cat-file', 'blob', `${baseSha}:${CHECK_POLICY_PATH}`], workspace.path)
  ).stdout;
  return parseCheckPolicy(content, baseSha);
}

/** Mandatory commands that a plan leaves out. Identity is the exact command text. */
export function missingMandatoryChecks(commands: string[], policy: PinnedCheckPolicy): string[] {
  return policy.mandatory.filter((command) => !commands.includes(command));
}

export function buildCheckEvidence(input: {
  policy: PinnedCheckPolicy;
  verifierEnvironment: string | undefined;
  candidateSha: string;
  changedFiles: string[];
  results: VerificationCommandResult[];
}): CheckEvidence {
  const { policy } = input;
  return {
    policyDigest: policy.digest,
    imageDigest: sha256(input.verifierEnvironment ?? 'unspecified'),
    baseSha: policy.baseSha,
    candidateSha: input.candidateSha,
    mandatory: [...policy.mandatory],
    changedDefinitions: input.changedFiles.filter((file) =>
      [CHECK_POLICY_PATH, ...policy.definitions].some(
        (definition) => file === definition || file.startsWith(`${definition.replace(/\/$/, '')}/`),
      ),
    ),
    checks: input.results.map(({ command, exitCode, timedOut, durationMs }) => ({
      command,
      exitCode,
      timedOut,
      durationMs,
    })),
    ...(policy.github ? { github: policy.github } : {}),
  };
}

/**
 * Why the recorded evidence cannot support publishing the run's candidate, or
 * undefined when it can. Missing, failed, timed-out, and stale evidence block.
 */
export function checkEvidenceBlocker(run: FactoryRun): string | undefined {
  const candidateSha = run.implementation?.commitSha;
  const evidence = run.implementation?.evidence;
  if (!evidence) return `No trusted check evidence was recorded for candidate ${candidateSha}.`;
  if (evidence.candidateSha !== candidateSha) {
    return `Check evidence is for ${evidence.candidateSha}, not candidate ${candidateSha}.`;
  }
  for (const check of evidence.checks) {
    if (check.timedOut) return `Verification command timed out: ${check.command}`;
    if (check.exitCode !== 0) {
      return `Verification command failed with exit code ${check.exitCode}: ${check.command}`;
    }
  }
  const ran = new Set(evidence.checks.map((check) => check.command));
  const missing = evidence.mandatory.filter((command) => !ran.has(command));
  if (missing.length) return `Mandatory checks did not run: ${missing.join(', ')}`;
  return undefined;
}

/**
 * Passing checks cannot vouch for a candidate that changed what they check,
 * so the verdict cannot be human-ready until a human reviews the definitions.
 */
export function requireDefinitionReview(verdict: ReviewVerdict, run: FactoryRun): ReviewVerdict {
  const changed = run.implementation?.evidence?.changedDefinitions ?? [];
  if (!changed.length) return verdict;
  return {
    ...verdict,
    readyForHumanReview: false,
    unresolvedFindings: [
      ...verdict.unresolvedFindings,
      `Check definitions changed: ${changed.join(', ')}. A human must review them; passing checks do not prove the acceptance criteria.`,
    ],
  };
}

function sha256(content: string): string {
  return `sha256:${createHash('sha256').update(content).digest('hex')}`;
}
