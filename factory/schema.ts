import * as v from 'valibot';
import { candidateArtifactSchema } from './candidate-artifact.ts';
import { FACTORY_STAGES } from './capabilities.ts';
import { factoryRunEventSchema } from './events.ts';
import {
  FACTORY_AUTONOMY_EVENTS,
  FACTORY_AUTONOMY_LEVELS,
  FACTORY_RUN_STATES,
  type FactoryRun,
  type FactoryRunState,
} from './types.ts';

/**
 * A branch name that Git accepts as `refs/heads/<name>` (`git check-ref-format`)
 * and that `git checkout` cannot read as an option or a revision range.
 */
export const FACTORY_BASE_BRANCH_PATTERN =
  // oxlint-disable-next-line no-control-regex -- Git rejects exactly these control bytes.
  /^(?!-)(?!\.)(?!.*(?:\.\.|\/\/|\/\.|@\{|\.lock\/))[^\x00-\x20\x7f~^:?*[\\]+(?<![/.]|\.lock)$/u;
const GIT_SHA_PATTERN = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;

const factoryRunStateSchema = v.picklist(
  FACTORY_RUN_STATES as unknown as [FactoryRunState, ...FactoryRunState[]],
);

const factoryTaskSchema = v.object({
  issueNumber: v.pipe(v.number(), v.integer(), v.minValue(1)),
  title: v.string(),
  body: v.string(),
  repository: v.pipe(v.string(), v.regex(/^.+\/.+$/)),
  campaign: v.optional(
    v.object({
      campaignId: v.pipe(v.string(), v.minLength(1)),
      batchId: v.pipe(v.string(), v.minLength(1)),
    }),
  ),
});

const classificationSchema = v.object({
  actionable: v.boolean(),
  type: v.picklist(['bug', 'feature', 'refactor', 'docs', 'maintenance']),
  priority: v.picklist(['low', 'medium', 'high']),
  complexity: v.picklist(['small', 'medium', 'large']),
  missingInformation: v.array(v.string()),
});

// ADR 0030: the trusted evidence that can decide each criterion.
const acceptanceCriterionSchema = v.object({
  description: v.string(),
  checks: v.optional(v.array(v.pipe(v.string(), v.minLength(1)))),
  artifacts: v.optional(v.array(v.pipe(v.string(), v.minLength(1)))),
  manualReview: v.optional(v.boolean()),
});

const implementationPlanSchema = v.object({
  summary: v.string(),
  steps: v.array(v.string()),
  acceptanceCriteria: v.array(acceptanceCriterionSchema),
  verificationCommands: v.array(v.string()),
  relevantFiles: v.optional(v.array(v.string())),
  risks: v.optional(v.array(v.string())),
});

const failedCheckSchema = v.object({
  command: v.string(),
  exitCode: v.pipe(v.number(), v.integer()),
  output: v.string(),
});

const implementationResultSchema = v.object({
  workspaceId: v.pipe(v.string(), v.minLength(1)),
  baseRef: v.optional(
    v.pipe(
      v.string(),
      v.check(
        (ref) => ref.startsWith('origin/') && FACTORY_BASE_BRANCH_PATTERN.test(ref.slice(7)),
        'baseRef must be origin/<branch>.',
      ),
    ),
  ),
  baseSha: v.optional(v.pipe(v.string(), v.regex(GIT_SHA_PATTERN))),
  commitSha: v.pipe(v.string(), v.minLength(1)),
  changedFiles: v.array(v.string()),
  commands: v.array(
    v.object({
      command: v.string(),
      exitCode: v.pipe(v.number(), v.integer()),
    }),
  ),
  evidence: v.optional(
    v.object({
      policyDigest: v.string(),
      imageDigest: v.string(),
      baseSha: v.string(),
      candidateSha: v.string(),
      mandatory: v.array(v.string()),
      changedDefinitions: v.array(v.string()),
      checks: v.array(
        v.object({
          command: v.string(),
          exitCode: v.pipe(v.number(), v.integer()),
          timedOut: v.boolean(),
          durationMs: v.pipe(v.number(), v.minValue(0)),
        }),
      ),
      github: v.optional(
        v.object({
          checks: v.array(v.string()),
          timeoutMinutes: v.pipe(v.number(), v.integer(), v.minValue(1)),
        }),
      ),
    }),
  ),
  artifact: v.optional(candidateArtifactSchema),
  costUsd: v.optional(v.pipe(v.number(), v.minValue(0))),
  failedCheck: v.optional(failedCheckSchema),
  githubChecks: v.optional(
    v.object({
      prNumber: v.pipe(v.number(), v.integer(), v.minValue(1)),
      headSha: v.pipe(v.string(), v.minLength(1)),
      outcome: v.picklist(['pass', 'fail', 'missing', 'timeout', 'moved'] as const),
      checks: v.array(
        v.object({
          name: v.string(),
          state: v.picklist(['success', 'failure', 'pending', 'missing'] as const),
        }),
      ),
      observedAt: v.pipe(v.number(), v.integer(), v.minValue(0)),
      movedTo: v.optional(v.pipe(v.string(), v.minLength(1))),
    }),
  ),
});

// The round counter bounds the repair loop, so a store must never drop it (ADR 0024).
const repairRequestSchema = v.object({
  round: v.pipe(v.number(), v.integer(), v.minValue(1)),
  reason: v.picklist(['review', 'verification'] as const),
  findings: v.array(v.string()),
  failedChecks: v.array(failedCheckSchema),
  spentUsd: v.optional(v.pipe(v.number(), v.minValue(0))),
});

const reviewVerdictSchema = v.object({
  readyForHumanReview: v.boolean(),
  acceptanceCriteria: v.array(
    v.object({
      description: v.string(),
      satisfied: v.boolean(),
      evidence: v.string(),
    }),
  ),
  summary: v.string(),
  unresolvedFindings: v.array(v.string()),
});

const autonomyEvidenceSchema = v.object({
  runsConsidered: v.pipe(v.number(), v.integer(), v.minValue(0)),
  verificationSamples: v.pipe(v.number(), v.integer(), v.minValue(0)),
  verificationSuccesses: v.pipe(v.number(), v.integer(), v.minValue(0)),
  verificationSuccessRate: v.pipe(v.number(), v.minValue(0), v.maxValue(1)),
  reviewSamples: v.pipe(v.number(), v.integer(), v.minValue(0)),
  reviewReady: v.pipe(v.number(), v.integer(), v.minValue(0)),
  reviewReadyRate: v.pipe(v.number(), v.minValue(0), v.maxValue(1)),
  publicationSamples: v.pipe(v.number(), v.integer(), v.minValue(0)),
  publicationSuccesses: v.pipe(v.number(), v.integer(), v.minValue(0)),
  publicationSuccessRate: v.pipe(v.number(), v.minValue(0), v.maxValue(1)),
  events: v.array(v.picklist(FACTORY_AUTONOMY_EVENTS)),
});

const capabilityManifestSchema = v.object({
  stage: v.picklist(FACTORY_STAGES),
  policyVersion: v.pipe(v.string(), v.minLength(1)),
  repository: v.object({
    read: v.boolean(),
    write: v.boolean(),
    allowedPaths: v.optional(v.array(v.string())),
  }),
  shell: v.object({
    enabled: v.boolean(),
    mode: v.optional(v.picklist(['read-only', 'bounded-write'] as const)),
    allowedCommands: v.optional(v.array(v.string())),
  }),
  git: v.object({
    read: v.boolean(),
    write: v.boolean(),
    allowedBranchPatterns: v.array(v.string()),
  }),
  github: v.object({
    allowedActions: v.array(v.string()),
  }),
  network: v.object({
    mode: v.picklist(['deny', 'allowlist'] as const),
    hosts: v.array(v.string()),
  }),
  tools: v.array(v.string()),
  contextSources: v.array(v.string()),
});

const capabilityAuditSchema = v.object({
  policyVersion: v.pipe(v.string(), v.minLength(1)),
  stages: v.object({
    classifier: v.optional(capabilityManifestSchema),
    planner: v.optional(capabilityManifestSchema),
    implementer: v.optional(capabilityManifestSchema),
    verifier: v.optional(capabilityManifestSchema),
    reviewer: v.optional(capabilityManifestSchema),
    publisher: v.optional(capabilityManifestSchema),
  }),
});

const implementationLeaseSchema = v.object({
  holder: v.pipe(v.string(), v.minLength(1)),
  attempt: v.pipe(v.number(), v.integer(), v.minValue(1)),
  startedAt: v.pipe(v.number(), v.integer(), v.minValue(0)),
});

const executionSchema = v.object({
  executor: v.picklist(['local', 'smolvm'] as const),
  attempt: v.pipe(v.number(), v.integer(), v.minValue(1)),
  baseSha: v.pipe(v.string(), v.regex(GIT_SHA_PATTERN)),
  vmName: v.optional(v.pipe(v.string(), v.minLength(1))),
});

const autonomyAuditSchema = v.object({
  policyVersion: v.pipe(v.string(), v.minLength(1)),
  evidence: autonomyEvidenceSchema,
  effectiveLevel: v.picklist(FACTORY_AUTONOMY_LEVELS),
  explanation: v.array(v.string()),
  gateDecisions: v.array(
    v.object({
      boundary: v.picklist(['implementation', 'publication']),
      allowed: v.boolean(),
      manualConfirmation: v.boolean(),
      reason: v.string(),
      decidedAt: v.pipe(v.number(), v.integer(), v.minValue(0)),
    }),
  ),
});

/** Persistence contract for a factory run snapshot. */
export const factoryRunSchema = v.object({
  id: v.pipe(v.string(), v.minLength(1)),
  task: factoryTaskSchema,
  state: factoryRunStateSchema,
  version: v.pipe(v.number(), v.integer(), v.minValue(0)),
  classification: v.optional(classificationSchema),
  plan: v.optional(implementationPlanSchema),
  branch: v.optional(v.pipe(v.string(), v.minLength(1))),
  implementation: v.optional(implementationResultSchema),
  review: v.optional(reviewVerdictSchema),
  autonomy: v.optional(autonomyAuditSchema),
  autonomyEvents: v.optional(v.array(v.picklist(FACTORY_AUTONOMY_EVENTS))),
  capabilities: v.optional(capabilityAuditSchema),
  prNumber: v.optional(v.pipe(v.number(), v.integer(), v.minValue(1))),
  failure: v.optional(v.string()),
  updatedAt: v.pipe(v.number(), v.integer(), v.minValue(0)),
  planningStartedAt: v.optional(v.pipe(v.number(), v.integer(), v.minValue(0))),
  implementationLease: v.optional(implementationLeaseSchema),
  execution: v.optional(executionSchema),
  effects: v.optional(
    v.array(
      v.object({
        kind: v.picklist(['push', 'draft-pr', 'delete-branch'] as const),
        branch: v.pipe(v.string(), v.minLength(1)),
        commitSha: v.optional(v.pipe(v.string(), v.minLength(1))),
        prNumber: v.optional(v.pipe(v.number(), v.integer(), v.minValue(1))),
        attempt: v.pipe(v.number(), v.integer(), v.minValue(1)),
        runAttempt: v.optional(v.pipe(v.number(), v.integer(), v.minValue(1))),
        status: v.picklist(['uncertain', 'confirmed'] as const),
      }),
    ),
  ),
  previousAttempts: v.optional(
    v.array(
      v.object({
        attempt: v.pipe(v.number(), v.integer(), v.minValue(1)),
        retriedAt: v.pipe(v.number(), v.integer(), v.minValue(0)),
        failure: v.optional(v.string()),
        branch: v.optional(v.pipe(v.string(), v.minLength(1))),
        implementation: v.optional(implementationResultSchema),
        review: v.optional(reviewVerdictSchema),
        autonomy: v.optional(autonomyAuditSchema),
        autonomyEvents: v.optional(v.array(v.picklist(FACTORY_AUTONOMY_EVENTS))),
        implementationLease: v.optional(implementationLeaseSchema),
        execution: v.optional(executionSchema),
        repair: v.optional(repairRequestSchema),
      }),
    ),
  ),
  repair: v.optional(repairRequestSchema),
  criterionDecisions: v.optional(
    v.array(
      v.object({
        criterion: v.string(),
        candidateSha: v.pipe(v.string(), v.minLength(1)),
        decision: v.picklist(['passed', 'failed'] as const),
        by: v.pipe(v.string(), v.minLength(1)),
        note: v.pipe(v.string(), v.minLength(1)),
        decidedAt: v.pipe(v.number(), v.integer(), v.minValue(0)),
      }),
    ),
  ),
  events: v.optional(v.array(factoryRunEventSchema)),
});

export function parseFactoryRun(value: unknown): FactoryRun {
  return v.parse(factoryRunSchema, value);
}
