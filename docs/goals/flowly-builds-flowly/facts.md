# Facts: Flowly builds Flowly

- F1. A `factory` label on a `jellydn/flowly` issue starts one run that goes through intake, plan, implement, verify, review, repair, and publish, with no human edits in between.
- F2. A successful run ends with exactly one draft PR on a `factory/*` branch; a retried delivery reuses that PR and never opens a second one.
- F3. Flowly never merges, approves, or marks its own PR ready; a human approves every merge.
- F4. A `REQUEST_CHANGES` review or a failed mandatory check sends its findings back to the implementer for another round, up to a round limit set in policy.
- F5. A run that reaches the repair round limit or spend limit stops, records the reason, and publishes no PR.
- F6. Mandatory checks from the owner policy run on the exact candidate in an isolated backend with no host credentials and no network; a plan cannot remove them.
- F7. Candidate Git metadata (hooks, filters, config includes) never runs in trusted Git; only the validated diff enters a fresh trusted checkout.
- F8. A worker that stops mid-run is fenced: a second worker resumes from stored evidence or stops with a clear reason, and no duplicate PR appears.
- F9. The draft PR body shows each acceptance criterion with its evidence status: passed, failed, or unverified.
- F10. `npm run factory -- runs timeline <id>` shows every stage and every repair round of a run.
- F11. A metrics command computes task success rate, cost per accepted PR, human interventions per task, time from issue to PR, and post-merge defect rate from stored run events and GitHub PR state.
- F12. All five measures count failed and cancelled attempts and repair rounds; an unknown cost or time shows as unknown, not zero.
- F13. Post-merge defect rate counts merged factory PRs that are reverted, or named by a `factory-defect` issue, within 30 days of merge.
- F14. The #183 pilot runs 10 held-out Flowly issues with 3 attempts each, with pinned fixtures, and commits raw results next to the measure report.
- F15. `npm run check` stays deterministic: no test, eval gate, or CI job makes a live provider call or a deployment.
- F16. A mandatory check that needs installed dependencies (such as `npm test`) passes offline, because a separate bounded preparation step installs them from the lockfile before the check runs.
- F17. A demotion event lowers the autonomy level only while it appears in the last 10 runs of the repository, so one old failure does not cap every later run (#223).
- F18. A run that stops at `needs-input` resumes on the same run after a human answers, without a second draft PR.
