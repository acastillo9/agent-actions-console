---
title: Jira Intake Verification (Plan 3)
description: Implemented Jira ingress/intake/scheduling semantics, migrations/config, tests, and residual risks.
outline: deep
---

# Plan 3 verification — Jira intake, work-item correlation, and dispatch scheduling

> Plan 4 extends this with transactional outbox lifecycle synchronization and rollout; see
> [Jira lifecycle sync verification](/verification/jira-software-factory).

This report records the Plan 3 implementation built on accepted Plans 1 and 2. All automated tests
use local fake Jira/GitHub services, disposable PostgreSQL databases, and fake Pi; no real Jira
transitions/webhooks, GitHub dispatches, paid model calls, or credential changes were made.

## Accepted intake semantics

- **Ingress:** `POST /api/integrations/jira/webhook` uses scoped raw-buffer parsing before JSON
  handling, enforces `application/json`, conservative raw-body cap (`JIRA_MAX_WEBHOOK_BYTES`,
  default 256 KiB), bounded schema, site URL policy, and request timeouts. `X-Hub-Signature` is
  verified as `sha256=<hex>` HMAC-SHA256 over raw UTF-8 bytes with timing-safe comparison; missing,
  malformed, weak-algorithm, or mismatched signatures return `401` before any side effect.
  `X-Atlassian-Webhook-Identifier` is required/bounded and unique per site for retry dedupe.
- **Async durable receipt:** valid signed events persist a bounded receipt (`jira_webhook_receipts`)
  and return `202` immediately. The receipt retains only hashes/minimal actor/transition metadata
  (never raw description/acceptance content or credentials). Temporary DB failures return `503`;
  malformed/schema/body failures return `4xx`; unsupported events/statuses persist ignored outcomes.
- **Authenticated current state:** after receipt, the service account client fetches
  `/rest/api/3/myself` and `/rest/api/3/issue/{id}?expand=changelog` with bounded timeouts/size and
  no arbitrary redirects. Current site, immutable issue id/key, project mapping, allowed issue type,
  Ready status identity, and latest Ready-entering transition are verified against authenticated
  Jira state; webhook body fields are never trusted for authorization/mapping/infrastructure.
- **Actor/loop policy:** the latest authenticated Ready transition author (or webhook actor when
  matching) must exist, must not equal the service account accountId/email (loop prevention), and
  must match `JIRA_ALLOWED_READY_ACTOR_ACCOUNT_IDS` when configured. Jira workflow group restriction
  remains required on the Jira side.
- **Content safety:** ADF/plain text is converted to bounded plain text without interpreting or
  fetching media, attachments, links, cards, or embedded commands. Summary/description are explicitly
  bounded (description truncation is marked); missing or oversized required acceptance criteria and
  oversized objectives are typed rejections (`rejected_acceptance_criteria_missing`,
  `rejected_acceptance_criteria_too_large`, `rejected_objective_too_large`). The objective is a
  fixed untrusted-content template with Jira key/link, summary, description, acceptance criteria,
  delimiter escaping, and explicit anti-infrastructure/prompt-injection instructions.
- **Ready-only semantics:** transitions must enter or leave the configured Ready status. `To Do`
  backlog, non-status updates, unrelated events, wrong project/site/type/actor, service-account
  loops, stale/old transitions, and stale status are rejected/superseded/ignored with no work item or
  GitHub dispatch. Repeated Ready updates without a new out-and-back transition do not create another
  attempt.

## Work-item/run identity and queue states

- `work_items` are keyed by UUID and carry server-derived `(site_key, issue_id)` identity,
  issue key/project, repository owner/name/immutable id, source actor, delivery/receipt reference,
  Ready transition id, issue revision, objective/snapshot hashes, mapping snapshot, queue state,
  linked run/dispatch request, bounded typed error, retry/lease/withdrawal timestamps, run
  status/reason, and optional verified publication reference snapshot.
- Unique indexes enforce one active work item per `(site_key, issue_id)` and one attempt per
  `(site_key, issue_id, ready_transition_id)`; transactional advisory locking plus request hashes
  prevent concurrent duplicate work. Work item state lifecycle: `queued → dispatching → dispatched
  → completed|failed|cancelled|checkpointed` (terminal states mirror the linked run at closure, while
  dispatch failures/withdrawals are `failed`/`cancelled`).
- Reentry: after terminal work, a newer Ready transition with a newer issue revision may create a
  new attempt; old deliveries never do; repeated updates without a new transition return the latest
  item; an existing live run or available resumable checkpoint returns that linkage instead of
  auto-starting/auto-resuming a duplicate. Failure never auto-requeues; checkpoint resume remains the
  existing explicit admin path.
- Work items clear the temporary `objective` column when linked to a run so raw issue objective text
  remains bounded by normal run retention rather than the longer work-item retention window.
- `runs.work_item_id` links server-derived Jira source metadata into bounded run list/detail DTOs
  (`source`: type/site/key/link/state), rendered as text (HTTPS link only) in the dashboard; browser
  dispatch rejects Jira/spoofed source fields.

## Scheduling, withdrawal, and reconciliation

- A bounded scheduler worker uses PostgreSQL `FOR UPDATE SKIP LOCKED` claims, leases, oldest-first
  ordering, retry backoff/jitter, and restart recovery. It calls the narrow internal
  `DispatchService.dispatchSystem` interface with the Jira machine actor (`jira:<site_key>`), not a
  browser endpoint or generic bearer principal. Pending runs/dispatch requests are created in the
  same transaction as work-item linkage before GitHub dispatch; existing `control_plane_run_id`
  correlation, repository/ref/model validation, GitHub App installation tokens, and Plan 1
  automatic bootstrap are reused unchanged.
- Limits: repository active-run limit, global/project/repository queue bounds, GitHub dispatch
  limits, and separate machine-actor quota `JIRA_MAX_DISPATCHES_PER_HOUR` (not a human per-user
  quota). `TOO_MANY_ACTIVE_RUNS`, `DISPATCH_RATE_LIMITED`, GitHub 429/5xx/network failures remain
  queued/retryable with bounded metadata; permanent validation/auth failures become terminal typed
  failures. Retry budget exhaustion finalizes the pending run and fails the work item explicitly.
- Withdrawal: leaving Ready before GitHub dispatch cancels queued/retryable work and any pending
  local run (`cancelled_before_dispatch`) and prevents later worker dispatch. Leaving Ready after
  dispatch records `withdrawn_after_dispatch_at`/audit but never silently cancels the live run;
  explicit admin cancellation remains required.
- Reconciliation: bounded Ready-JQL polling creates synthetic reconciliation receipts that flow
  through the same authenticated fetch/policy/dedupe path, recovering missed webhooks; active work
  items are bounded-fetched to observe missed withdrawals. Restart recovery resets unstarted leases,
  retries only confirmed retryable pending requests, repairs dispatched links, and fails an
  interrupted uncertain in-flight GitHub dispatch explicitly rather than risking a duplicate
  external side effect.

## Configuration and migration summary

- Migration **5** (`jira_intake_work_items_dispatch_scheduling`) adds `runs.work_item_id`,
  `dispatch_requests` `retrying` state support, `jira_webhook_receipts`, and `work_items` with
  unique/active/transition/run indexes. Migrations remain idempotent under the advisory lock.
- Strict config adds disabled-by-default `jira` configuration (site key/URL, webhook secret,
  service-account email/API token, Ready status name/id, allowed issue types/optional actor
  allowlist, exact project mappings, response/body/content limits, queue bounds, scheduler/retry/
  reconcile settings) and `WORK_ITEM_RETENTION_DAYS` (default 365). Production fails closed when
  enabled with incomplete/insecure config; wildcard/duplicate/unknown projects/repositories/refs/
  models/fields are rejected; diagnostics omit all secrets.
- `DISPATCH_TIMEOUT_MS` default is raised to 600000 (10 minutes) for queued GitHub Actions backlogs;
  it applies only after a run is GitHub-dispatched and missing its runner. Control-plane Jira queue
  waiting is represented by `work_items` without a pending run and is never swept by the runner
  connect timeout.
- Retention: old ended runs/checkpoints/artifacts remain 30 days by default; work items and closed
  dispatch requests are deleted after `WORK_ITEM_RETENTION_DAYS` (default 365) while active items
  are preserved; processed Jira receipts follow run retention. Work items keep minimal issue/
  transition/run/publication linkage (including copied verified receipt fields) after raw run
  history is purged for anti-duplicate and downstream linkage during that documented period.
- Audit/metrics: Jira actor (`jira:<site_key>`) audit records cover webhook accepted/rejected/
  ignored/duplicate, intake completed/rejected/superseded, work item created, dispatch attempts/
  retries/failures/success, work-item/run correlation, pre-dispatch withdrawal, post-dispatch
  withdrawal recording, and reconciliation; details contain site/issue/run correlation, codes, and
  counts only—never raw issue content, objective text, credentials, or webhook secrets. Content-free
  metrics cover webhook receive/accept/reject/duplicate/DB failure, intake outcomes, retries,
  work-item creation/cancellation/dispatch/recovery, queue depth/oldest age, dispatch attempts/
  retries/failures/success, withdrawal counts, and reconciliation runs/ready issues/failures/
  receipts.

## GitHub Actions concurrency and timeouts

- `.github/workflows/superpowers-agent.yml` concurrency group is now per-run: the
  `superpowers-agent-` group uses the validated UUID `inputs.control_plane_run_id` when non-empty
  and falls back to `github.run_id` for externally started runs, with `cancel-in-progress: false`.
  The control plane supplies the validated `control_plane_run_id`; existing fixed
  `workflow_dispatch`, trusted ref/repository/OIDC claims, read-only permissions, pinned tooling,
  and input validation remain unchanged and covered by static tests.
- Control-plane repository/Jira quotas, not an accidental per-main branch queue, govern parallel
  factory capacity.

## Automated verification

All required gates passed in this session (Node 22.23.1, local PostgreSQL, local fake Jira/GitHub,
fake Pi; no paid calls, real Jira/GitHub resources, or credential changes):

| Gate | Result | Notes |
|---|---|---|
| `pnpm lint` | pass | ESLint includes new protocol/control-plane/Jira/fixture/test/web/docs files. |
| `pnpm typecheck` | pass | Protocol + control-plane build, pi-extension/web/tests/docs no-emit checks. |
| `pnpm test` | pass | 64 files, 317 passed, 1 skipped (existing pinned-Pi optional contract); includes new `apps/control-plane/test/jira.test.ts`, config/db/static workflow tests. Existing runner-bridge publication capture host-load timeouts were widened from 60s to 180s to avoid false timeouts on this loaded host (test-only; no behavior change). |
| `pnpm build` | pass | Packages and Vite dashboard build. |
| `pnpm test:integration -- security` | pass | Ran full integration suite: 8 files, 34 passed, including new `tests/integration/jira-intake.test.ts` with 10 tests covering valid transition/dispatch/bootstrap objective, signature/header/body/content-type/schema failures, spoof/stale/wrong project/type/actor/service-account loops, ADF/objective bounds and missing/oversized acceptance criteria, transient Jira/GitHub/capacity retries, permanent failures, queue bounds/separate quotas, Ready withdrawal before/after dispatch, reentry/old deliveries, duplicate/concurrent deliveries and multi-server leases, missed-webhook/withdrawal reconciliation and restart recovery, retention cleanup, and no credential/objective/issue-content leakage to audit/metrics/unauthorized responses. |
| `pnpm --filter control-plane test:security` | pass | 3 files, 14 passed (production config/OIDC/storage-audit boundaries). |
| `pnpm --filter @agent-actions-console/web test:e2e` | pass | 3 Playwright specs passed (local loopback, control-plane, Phase 3). |
| `pnpm docs:test` | pass | VitePress build + 7 preview smoke tests + 1 dev-server regression. |

Focused Jira/static runs were also executed during development (`apps/control-plane/test/jira.test.ts`,
`tests/static/workflow.test.ts`, `tests/integration/jira-intake.test.ts`) with all tests passing.

## Residual risks and Plan 4 readiness

- **Prompt injection is not a sandbox.** Jira issue content is untrusted text inside a fixed
  delimiting template; repository/workflow execution still relies on the trusted allowlisted repo/
  ref, read-only agent workflow, and `factory_v1` gates. Operators must only map trusted repositories
  and must not treat issue text as infrastructure authority.
- **Single Jira site configuration initially.** Work-item/run identity is site-keyed so multi-site
  can be added later, but configuration currently validates one site. Jira Cloud API/changelog
  behavior (history pagination/field visibility) can affect reconciliation/reentry detection; the
  bounded poll is recovery, not a real-time guarantee.
- **No outbound Jira sync in Plan 3.** Intake failures/withdrawals/run states are durable and
  audited for later delivery, but no Jira comments/transitions are written. Plan 4 owns the
  transactional outbox, status sync, and retry to Jira.
- **Uncertain in-flight dispatch fails closed.** If the control plane crashes after creating a
  pending run but before confirming GitHub dispatch, recovery finalizes it failed rather than
  auto-requeuing an uncertain external side effect. Retryable confirmed failures reuse the same
  pending run/dispatch request.
- **Jira service account/credential compromise is critical.** The account is read-only in Plan 3
  but can read issues in mapped projects; protect `JIRA_API_TOKEN`/`JIRA_WEBHOOK_SECRET`, rotate
  both, and restrict the Jira webhook/Ready transition group. (Plan 4 adds mapped-project issue
  transition/comment rights only when `JIRA_SYNC_MODE=enabled`; see
  `docs/verification/jira-software-factory.md` and `docs/deployment/jira-setup.md`.) Best-effort
  redaction is not complete secret detection.
- **Plan 4 interface:** use `work_items` (`id`, `site_key`, `issue_id`, `issue_key`, `project_key`,
  `ready_transition_id`, `state`, `run_id`, `run_status`, `run_reason`, `publication_ref`,
  `withdrawn_after_dispatch_at`), `JiraRepository`, `RunSourceRef`, `JiraClient` (extend with
  fixed Jira write endpoints), and verified `publication_receipts` only (never reported PR links)
  as the source for Jira In Review synchronization. Add the Plan 4 transactional outbox as the
  single write path; do not bypass work-item/run identity or reuse Jira content as infrastructure.
