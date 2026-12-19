#!/usr/bin/env node
/**
 * Run the owner's mandatory checks for one clone the way a factory run does
 * (ADR 0027), without a model, a token, or a push:
 *
 * 1. Trusted Git reads `.flowly/checks.json` from the clone's HEAD commit.
 * 2. The verifier that `FLOWLY_VERIFIER` selects runs the mandatory commands
 *    on a copy of the committed tree without `.git`. With
 *    `FLOWLY_VERIFIER=sandbox FLOWLY_VERIFIER_PREPARE=npm-ci`, dependencies
 *    install first and the checks then run offline in bubblewrap.
 * 3. `checkEvidenceBlocker`, which also gates the factory push and draft PR,
 *    decides the exit code.
 *
 * Usage: tsx scripts/verify-owner-checks.ts <clone>
 */

import { verifyInCandidateCopy } from '../factory/candidate-copy.ts';
import { runTrustedGit } from '../factory/git.ts';
import { createSandboxFactoryVerifier, parseFactoryVerifier } from '../factory/sandbox-verifier.ts';
import {
  buildCheckEvidence,
  checkEvidenceBlocker,
  readPinnedCheckPolicy,
} from '../factory/trusted-checks.ts';
import type { FactoryRun } from '../factory/types.ts';
import { FactoryVerificationRunner } from '../factory/verification.ts';

const clone = process.argv[2];
if (!clone) throw new Error('Usage: tsx scripts/verify-owner-checks.ts <clone>');

const policy = await readPinnedCheckPolicy({
  id: 'owner-checks',
  path: clone,
  branch: 'HEAD',
  baseRef: 'HEAD',
});
// An empty policy passes vacuously, which would prove nothing.
if (!policy.mandatory.length)
  throw new Error(`The policy at ${policy.baseSha} has no mandatory checks.`);

const verifier = verifyInCandidateCopy(
  parseFactoryVerifier(process.env) === 'sandbox'
    ? createSandboxFactoryVerifier(process.env)
    : new FactoryVerificationRunner(),
);
const results = await verifier.run(policy.mandatory, clone);
for (const result of results) {
  console.log(
    `${result.exitCode === 0 ? 'pass' : 'FAIL'} ${result.command} (exit ${result.exitCode}, ${result.durationMs} ms${result.timedOut ? ', timed out' : ''})`,
  );
  if (result.exitCode !== 0) console.log(result.stdout, result.stderr);
}

const candidateSha = (await runTrustedGit(['rev-parse', 'HEAD'], clone)).stdout.trim();
const evidence = buildCheckEvidence({
  policy,
  verifierEnvironment: verifier.environment,
  candidateSha,
  changedFiles: [],
  results,
});
// The blocker reads only the candidate and its evidence.
const blocker = checkEvidenceBlocker({
  implementation: { commitSha: candidateSha, evidence },
} as FactoryRun);
console.log(JSON.stringify(evidence, null, 2));
if (blocker) {
  console.error(`[verify-owner-checks] ${blocker}`);
  process.exitCode = 1;
}
