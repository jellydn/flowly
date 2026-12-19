# 18. Usage flows converge on one labeled-issue intake

Date: 2026-12-19

## Status

Proposed

## Context

Users cannot tell how to use Flowly from where they start. The maintainer asked
for one documented flow per starting point: a new project, open GitHub issues,
and Sentry error reports. The README describes features, not starting points.

The source supports one factory trigger. `event-router.config.json` routes
`issues.labeled.factory` to the `factory` job, and `factory/dispatch.ts` rejects
every other event. Run identity, duplicate handling, progress comments, and the
draft PR's `Closes #<issue>` all use the repository and issue number. Flowly has
no Sentry, Linear, Jira, or CI-failure intake. Campaign code exists but no
command starts it.

A source audit for the flows also found limits that each flow must state:

- The checked-in workflow sets no autonomy policy, so runs stop after the plan.
- A run that ends in `needs-input` or `failed` is final for its issue.
- Checks run offline on a copy of the committed files, with no installed
  dependencies.
- Offline checks need Linux; the smolvm path on macOS stops before push.
- The base branch is fixed to `main`, and no workflow exists for other repositories.
- No issue in jellydn/flowly has run the factory end to end.

Other factories in [awesome-software-factories](https://github.com/jellydn/awesome-software-factories)
use the same shape. ProPR and Tessl start from labeled GitHub issues. Warp's
Factory Blueprints keep triggers apart from stages. OpenAI's Performance Factory
turns an alert into a diagnosis and a proposed fix before a human approves a
deploy, and then confirms recovery.

## Decision

1. **Document usage by starting point** in `docs/flows/`: new project, GitHub
   issues, Sentry errors, local checkout, and a table of other entry points.
   Each flow shows what the user configures, what Flowly does at each step, and
   a status: works, works with setup, or gap. A gap is never written as a
   working step.
2. **A labeled GitHub issue in the target repository is the only factory
   intake.** New sources (Sentry, CI failures, Linear) create or update a GitHub
   issue. They do not start factory runs directly and do not get their own
   pipelines. Run identity, deduplication, and the `Closes #<issue>` link stay as
   they are.
3. **Error signals are untrusted input.** A source adapter may add a triage
   label, not `factory`. A person adds expected behavior and the `factory`
   label. Automatic labeling is acceptable only with the `plan-only` level.
4. **"Verified draft PR" has one definition** for all flows: actionable issue,
   grounded plan, offline checks passed on the exact commit, independent review
   recorded, and one draft PR on a `factory/*` branch. It does not include
   GitHub CI or human acceptance.
5. **Record the gaps as follow-up work**, not as features: a workflow for other
   repositories (#227), dependency preparation before checks (#177), continuing
   a `needs-input` run (#193), retrying a failed run (#229), a configurable base
   branch (#228), Sentry intake per item 2 (#230), a campaign entry point (#231),
   and post-deploy recovery checks (#232).

## Alternatives

- **Direct Sentry webhook to a factory run.** Rejected for now. It needs a new
  run identity and duplicate key, sends untrusted error text straight to the
  planner, and has no place for a person to add expected behavior.
- **A declarative per-source pipeline format, like Warp's Factory Blueprints.**
  Too early. Flowly has one pipeline; a format adds configuration without a
  second pipeline to describe.
- **Extend the README only.** Rejected. The README is already long, and the
  flows need per-step tables that would bury its quick start.

## Consequences

### 📋 Positive

- Users pick a flow by their starting point and see what works today.
- New sources reuse the factory's run identity, safety gates, and draft-only
  publication with no factory change.
- The gaps are visible in one place and can become issues.

### 📋 Negative

- Sentry and CI users do one manual step (create or edit the issue) until an
  adapter exists, and even then a person adds the label.
- The flow documents must change when the gaps close. Each gap names the code
  that owns it, so a change there should update the flow.
- The flows rest on source reading and tests, not on a live end-to-end run.
