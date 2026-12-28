---
title: Jira Software Factory Lifecycle Sync Verification (Plan 4)
description: Plan 4 transactional outbox, durable state-to-Jira mapping, safe writes, retry/recovery, console visibility, rollout controls, automated evidence, residual risks, and operator-only live acceptance.
outline: deep
---

# Plan 4 verification — Jira lifecycle synchronization and rollout

This report records the Plan 4 implementation built on the accepted Plans 1–3 in this worktree.
All automated verification uses local fake Jira/GitHub services, fake Pi, disposable Git/bare
repositories, and temporary PostgreSQL databases. No real Jira transition/webhook/comment, real
GitHub dispatch/publication, paid model call, or live acceptance was executed in this session.
Post-plan live staged rollout and production cutover are recorded in
[Production Readiness Phase 4](production-readiness-phase-4-jira-rollout.md).

## Implemented contract

### Transactional outbox

- Migration **6** (`jira_lifecycle_outbox_sync`) adds `jira_work_item_sync_states` and
  `jira_outbox_operations` with site/work-item/run/issue correlation, operation kind (`state_sync`),
  desired category/version, deterministic dedupe key, bounded non-secret payload + SHA-256 payload
  hash, attempts/max attempts, lease owner/expiry, next retry, last error category/code, external
  result JSON (transition/comment IDs, markers, verified receipt reference), dry-run/simulated
  state, and timestamps. Indexes support worker claims, per-work-item ordering, and site/state
  visibility.
- PostgreSQL AFTER triggers on `work_items`, `runs`, `run_orchestration`,
  `publication_requests`, `publication_receipts`, and `checkpoints` call
  `jira_sync_compute_desired`/`jira_sync_recompute` in the same transaction as the causative update,
  including queue/dispatch/withdrawal/closure changes made through repository methods without
  runner events. Newer desired state increments the per-work-item version and supersedes older
  pending rows; stale processing rows are superseded before any Jira write. Migration backfills
  existing work items.
- `JiraSyncService` uses bounded concurrency, PostgreSQL `FOR UPDATE SKIP LOCKED` claims, leases,
  per-work-item ordering, exponential backoff+jitter, Jira `Retry-After` (up to a hard one-hour
  bound), retry ceilings/dead-letter state, expired-lease startup recovery, and simulated-operation
  reactivation when enabling after dry-run. Different work items/issues proceed while one retries;
  Jira outages never mutate authoritative run/publication state.

### Durable-state-to-Jira mapping

`packages/protocol/src/jira.ts` exports the pure `mapJiraSyncState` policy; the SQL mirror in
migration 6 drives transactional trigger enqueue. Every category/transition is unit-tested and
covered through real triggers/outbox in integration tests:

| Durable source state | Jira category | Comment/behavior |
|---|---|---|
| Intake accepted / queued / dispatching capacity wait | `queued` | One bounded linkage comment with console link. |
| Dispatched run, runner/bootstrap/execution/review active | `in_progress` | No comment spam; in-place progress. |
| Pending dialog/ordinary question or design/plan/finish approval | `waiting_for_human` | Bounded console deep-link comment. |
| Checkpointed/Agent Paused | `checkpointed` | Console link comment; never auto-resume. |
| Cancelled (pre-dispatch withdrawal/admin cancel) | `cancelled` | Bounded comment; never auto-requeue. |
| Dispatch/bootstrap/policy/verification/publication failure | `failed` | Fixed bounded reason category/code comment; no raw error body. |
| Non-publishing `keep_branch` completion | `completed` | Branch/commit if available; never PR link/In Review. |
| Correlated verified `publication_receipts` entry | `in_review` | Exact GitHub-verified HTTPS PR URL + console run link. |

Only a verified receipt matching run/repository/branch/head/candidate/PR URL (and
`work_items.publication_ref`) triggers In Review; provisional transport completion/stopped, prompt
acceptance, agent `complete`, and agent-reported PR URLs never produce final states. Terminal
failed/cancelled/checkpointed states never become In Review. Never auto-merge, mark Jira Done/
resolved, or iterate PR review.

### Safe Jira writes and loop/conflict policy

- `JiraClient` extends bounded reads with available transitions, issue transition POST, ADF comment
  POST, comment list, current-state reads, status/Retry-After error classification, and no arbitrary
  redirects. Per-project/global configured targets specify exact status names/ids and optional
  transition IDs; otherwise exactly one available transition matching the target is selected.
  Missing/ambiguous/invalid transition/status config fails visibly as a dead letter without forcing
  an invalid transition or creating statuses. Current issue status is re-read before retry; an
  already-desired status is success. 409 conflict re-reads state.
- Bounded metadata-only comments contain only state category/reason, site/project/issue key, run/
  console link, branch/commit, verified PR link (In Review only), optional post-dispatch withdrawal
  conflict note, and a deterministic marker. Read-before-create plus stored external comment IDs
  prevents duplicate comments after uncertain responses. External transition/comment IDs and
  outcomes are audited with correlation metadata only.
- Service-account transitions/comments never create work or withdraw Ready work; automation-managed
  configured target statuses are not interpreted as human Ready withdrawals. Webhook parsing
  recognizes human departure from Ready or an automation-managed status to an unmanaged status;
  automation-to-automation transitions are ignored events. Pre-dispatch Ready withdrawal cancels
  queued work with one appropriate sync operation; post-dispatch withdrawal records conflict/
  comment without auto-cancellation or terminal-result overwrite. Reentry follows Plan 3 newer
  transition/revision rules and never bypasses active runs/checkpoints/verified PR conflicts.

### Console, admin, rollout, metrics, and retention

- Run list/detail expose server-derived Jira source plus `jiraSync`: issue/site link, work-item
  state/revision, desired/applied category + version, latest outbox operation/state/attempts/next
  retry/error category/code, dead-letter count, last successful transition/comment, verified PR
  receipt evidence, and rollout mode. Run list supports `jiraIssueId`, `jiraIssueKey`, and
  `jiraSiteKey` lookup filtered by repository authorization; UI adds Jira key/id filter and
  `RolloutBadge`.
- `JiraSyncCard` renders sync states/errors/verified evidence text-only with HTTPS-only links and
  shows the retry button only to admins for dead-letter operations. `POST
  /api/runs/:id/jira-sync/retry` requires per-repository admin, requeues only the latest dead-letter
  operation through durable idempotency with actor audit, and accepts no arbitrary transition/comment
  payload. Viewer/operator roles receive 403 (audited by the shared authorization path).
- Rollout controls: `JIRA_DRY_RUN=true` validates intake (`dry_run_validated` receipt) with no work
  item/GitHub dispatch/publication/Jira write; `JIRA_SYNC_MODE=disabled|dry_run|enabled` stages
  outbox delivery (`disabled` retains durable metadata with no writes, `dry_run` simulates with no
  Jira calls, enabling reactivates simulated unapplied operations). `/api/session`/`/healthz` expose
  safe rollout flags and UI `RolloutBadge` visibly distinguishes dry-run/staged mode. Production
  fails closed when sync is enabled with incomplete/insecure config or incomplete targets.
  Disabling sync never cancels active runs; disabling intake preserves persisted outbox metadata.
- Content-free metrics: outbox pending/processing/dead-letter/simulated/oldest-age gauges,
  attempts/completions/retries/dead-letter/dry-run/transition/comment counters, operation latency,
  and verified-PR-to-Jira-In-Review lag; no issue keys/descriptions/user labels. Audit
  `jira_sync_*` actions carry correlation/codes/counts/IDs only.
- Retention: terminal outbox payloads are cleared after run retention while dedupe key/payload
  hash/external transition or comment metadata remain until work-item retention; aged inactive
  work items delete their sync state/outbox with them; active work is preserved; audit retention
  remains 365 days default. Backups include PostgreSQL outbox/sync state; restore relies on normal
  migrations/startup recovery/idempotent markers.

## Automated verification evidence

All automated gates were run with Node 22.23.1, local PostgreSQL temporary databases, fake Pi, and
local fake Jira/GitHub fixtures only. Commit not created (per request).

| Gate | Result | Notes |
|---|---|---|
| `pnpm lint` | pass | ESLint across protocol/control-plane/web/tests/fixtures/docs; no issues. |
| `pnpm typecheck` | pass | Protocol/runner-bridge/control-plane build + pi-extension/web/tests/docs no-emit checks. |
| `pnpm test` | pass | 66 files, 329 passed, 1 skipped (existing optional pinned-Pi contract). Includes new `jira-sync.test.ts` and `JiraSyncCard.test.tsx`. |
| `pnpm build` | pass | Packages + Vite dashboard build. |
| `pnpm docs:test` | pass | VitePress build + 7 preview smoke tests + 1 dev-server regression. |
| `pnpm test:integration` | pass | 9 files, 42 passed (includes `jira-lifecycle.test.ts` 8 tests and updated `jira-intake.test.ts` 10 tests). |
| `pnpm --filter @agent-actions-console/web test:e2e` | pass | 5 Playwright specs passed (existing local/bridge/control-plane/Phase 3 + new `jira-sync.spec.ts` 2 tests). |
| `pnpm --filter control-plane test` | pass | 11 files, 70 passed. |
| `pnpm --filter control-plane test:security` | pass | 3 files, 14 passed. |
| `pnpm --filter runner-bridge test:remote` | pass | 5 files, 24 passed. |
| `pnpm --filter runner-bridge test:security` | pass | 6 files, 29 passed. |
| `pnpm --filter runner-bridge test:superpowers` | pass | 6 files, 33 passed. |
| `pnpm --filter pi-extension test` | pass | 5 files, 23 passed, 1 skipped (existing optional pinned-Pi contract). |
| `pnpm test:integration -- security` | pass | 9 files, 42 passed (command executed; suite included full integration file set). |
| `pnpm test:integration -- resume` | pass | 9 files, 42 passed (command executed; suite included full integration file set). |

Plan 4 focused coverage added:

- `packages/protocol` / `apps/control-plane/test/jira-sync.test.ts`: pure mapping policy across all
  categories/terminal/provisional/unverified/verified transitions and reason sanitization; strict
  config complete targets/per-project overrides/invalid targets/dry-run/env parsing/admin-only role;
  Jira write client transition/comment/list/error+Retry-After classification; deterministic bounded
  metadata-only comment builder/marker/HTTPS-only PR link; safe rollout badge rendering.
- `tests/integration/jira-lifecycle.test.ts`: real PostgreSQL triggers/outbox + fake Jira/GitHub +
  fake Pi vertical scenarios: queued capacity wait → queued sync/comment → dispatch → in progress;
  To Do → Ready signed webhook → one work item/dispatch/automatic bootstrap objective → waiting
  human/approval → durable approvals → disposable Git bundle upload/push → fake GitHub PR
  independently GET-verified receipt → Jira In Review with exact verified PR URL, run finalization,
  service-account echo loop prevention, no merge/Done, no duplicate transitions/comments/ops, and
  DB/audit/outbox/comment secret/content scans; transient 500 isolation/retry exhaustion/dead
  letter/admin retry; Retry-After 429 timing; 401/403/404/409/422/429/500/network permanent-vs-retry
  matrix with admin retry; uncertain transition/comment apply-then-500 dedupe via current state and
  markers; duplicate deliveries and stale/out-of-order operation superseding; validation dry-run and
  disabled → dry_run simulated → intake-disabled metadata preservation → enabled/reactivation →
  restart recovery; Ready withdrawal before/after dispatch, admin cancel, checkpoint, unverified
  agent-reported PR, publication failure, keep-branch completion, workflow failure, and
  service-account leave loop; deterministic unique transition resolution and invalid/ambiguous
  transition dead letter; retention payload cleanup/metadata preservation.
- `tests/integration/jira-intake.test.ts`: existing Plan 3 suite preserved, plus retention assertions
  for outbox payload clearing and sync metadata preservation.
- `apps/web/src/components/JiraSyncCard.test.tsx`: Jira sync card states/errors/verified PR display,
  HTTPS-only link handling, admin-only retry visibility/click, dry-run mode and rollout badge.
- `apps/web/e2e/jira-sync.spec.ts` + `tests/fixtures/e2e-jira.ts`: Playwright against built app and
  real control plane/PostgreSQL with fake Jira/GitHub OAuth on port 4320 covering Jira-linked run
  list/detail, waiting/factory/sync/dead-letter states, Jira key filter, server-verified PR evidence
  vs reported URL, OAuth admin retry through fake Jira transition, OAuth viewer read access with
  hidden retry and 403 mutation denial, anonymous denial, and no Jira secrets in UI.
- Prior Plan 1/2 suites remain unchanged and green for automatic bootstrap, approval enforcement,
  publication candidate-bound approval/upload/push/PR/verification/receipts, keep-branch, changed
  candidate failure, and crash/lease restart recovery across publication states.

## Operator-only live acceptance runbook (not executed in the Plan 4 implementation session)

> Do not run this in automated/CI/test sessions. Do not use real business Jira projects or valuable
> repositories. Use a disposable Jira Cloud project/site test and a private disposable GitHub
> repository allowlisted only for this drill. Paid model calls may occur when the runner runs Pi.

1. **Prepare disposable resources:** disposable Jira Cloud site/project with issue types and a
   workflow containing exact statuses for queued/in-progress/waiting/paused/cancelled/failed/
   completed/in-review and explicit transitions to them; acceptance criteria custom field id;
   restricted group for Ready transitions; dedicated service account with browse + configured
   transition/comment permissions only; signed admin webhook; disposable private GitHub repo with
   the trusted workflow installed, allowlisted repository id/ref/model, a branch-like base ref, and
   a separate Publisher App if hosted publication is in scope; dedicated control-plane database and
   encrypted artifact volume.
2. **Configure pre-live (no writes):** `JIRA_ENABLED=true`, `JIRA_DRY_RUN=true`, `PUBLISHING_ENABLED=false`;
   verify startup config, `/healthz`/`/api/session` rollout shows dry-run, signed webhook validates
   a disposable issue Ready transition into `dry_run_validated` with no work item/dispatch/Jira
   write.
3. **Enable live intake without sync writes:** `JIRA_DRY_RUN=false`, `JIRA_SYNC_MODE=disabled`,
   `PUBLISHING_ENABLED=false`; move one disposable issue To Do → Ready via authorized human. Verify
   one work item/run/dispatch/bootstrap objective, one pending outbox operation, no Jira
   transition/comment yet, and admin metric/outbox visibility.
4. **Rehearse dry-run sync:** switch `JIRA_SYNC_MODE=dry_run`; verify outbox becomes simulated with
   target status plan, no Jira HTTP write/comment, and UI shows dry-run.
5. **Enable sync and optionally hosted publishing:** set complete `JIRA_SYNC_TARGETS` with actual
   numeric status/transition ids, `JIRA_SYNC_MODE=enabled`, and `PUBLISHING_ENABLED=true` with the
   separate Publisher App on the disposable repo; confirm production config validation (HTTPS
   public URL, complete credentials/targets, no shared tokens).
6. **Observe vertical path:** watch Jira queue/in-progress/waiting-for-human transitions and bounded
   console-link comments as approval dialogs wait; approve design/plan/finish explicitly as an
   authorized approver; confirm runner uploads bundle, Publisher creates one open PR, control plane
   independently GET-verifies and persists the receipt, then Jira moves to In Review with the exact
   verified PR URL and console link. Confirm PR is not merged, no Done/resolved transition exists,
   no duplicate comments/transitions/runs/branches/PRs occur on webhook replay/control-plane
   restart, and DB/audit/metrics/UI contain no credentials or raw objective/issue content.
7. **Exercise policy/ops checks:** force a temporary Jira error/workflow conflict on a second issue
   and verify retry/dead-letter visibility and admin retry after fix; verify a viewer cannot retry;
   verify service-account webhooks do not create/withdraw work; verify Ready withdrawal before/after
   dispatch and explicit admin cancellation/keep-branch/failure cases never produce false In Review;
   verify disabling sync/ intake preserves runs/outbox metadata and re-enabling recovers.
8. **Cleanup/rollback:** disable Jira sync/intake and publishing, restore Jira/repo state, rotate the
   disposable webhook/API/App/OAuth secrets, remove disposable resources/DB/artifact backups, and
   record evidence + any residual cleanup/runbook notes privately. Never commit secrets.

## Residual risks and limits

- **Prompt injection is not a sandbox.** Jira issue content remains untrusted prompt data inside a
  fixed delimiting template; mapped repositories/refs/workflows must be trusted. Jira content never
  selects infrastructure/repository/ref/model/workflow/credentials.
- **Jira service-account write capability is sensitive.** With sync enabled, the service account can
  transition/comment in mapped projects; protect `JIRA_API_TOKEN`/`JIRA_WEBHOOK_SECRET`, keep scope
  minimal, restrict workflow groups, and rotate on suspected compromise. Best-effort redaction is
  not complete secret detection.
- **Workflow/config drift.** Jira workflows/statuses/transition ids can change independently;
  misconfiguration surfaces as dead-letter `transition_not_available`/`transition_ambiguous` or
  mismatch validation, requiring operator correction and retry. External human status edits can
  conflict with automation state; durable terminal results remain authoritative and post-dispatch
  withdrawal is recorded/commended rather than auto-cancelled.
- **Single Jira site and single-node deployment.** Configuration validates one site initially
  (identity is site-keyed for future expansion). Single-node control plane/PostgreSQL has no HA;
  Jira outage/retry is eventual synchronization, bounded by retry/dead-letter policy. Reconciliation
  depends on Jira Cloud API/changelog visibility and bounded polling.
- **Provisional/ambiguous facts.** Mapping deliberately withholds final Jira states from
  provisional transport completion/agent-reported PRs; only correlated verified publication
  receipts move In Review, so Jira may lag while publication/approval is pending. Retention clears
  payloads and eventually deletes aged work items/outbox/sync metadata (active preserved); minimal
  external linkage persists only within configured retention windows.
- **No auto-merge/Done/PR-review automation** is intentional and not a defect. Real live acceptance
  with paid model calls and real Jira/GitHub resources was not executed in this Plan 4
  implementation session; it was subsequently executed as Production Readiness Phase 4
  (`docs/verification/production-readiness-phase-4-jira-rollout.md`): Stages A–F passed, disposable
  `ACAST4-4` reached In Review via verified receipt `b95880ad-2c69-4a8e-907a-2d040b2bdea7`, and
  production `LM-1` reached In Review via verified receipt `a0776f88-abe5-41a4-876b-9bb835547aad`
  with human-only approvals and no merge/Done. Operator-only runbook below remains for future
  disposable validation.
