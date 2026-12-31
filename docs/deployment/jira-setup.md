---
title: Jira Cloud Intake and Lifecycle Sync Setup
description: Configure signed Jira Cloud intake, exact mappings, lifecycle outbox statuses/transitions, safe staged rollout, service-account rights, and operations.
outline: deep
---

# Jira Cloud intake and lifecycle sync setup (Plans 3–4)

A signed, authorized Jira Cloud transition into **Ready for Agent** creates at most one durable work
item and `automatic + factory_v1` run. The control plane then reflects durable supervision state
back to Jira through the Plan 4 transactional outbox: configured status transitions plus bounded
metadata-only console links/comments. Only an independently verified GitHub publication receipt
may move an issue to **In Review**; auto-merge, Jira Done/resolution, failure requeue, and PR-review
iteration are intentionally out of scope.

Jira integration is **disabled by default** (`JIRA_ENABLED=false`). Production fails closed when
enabled with incomplete/insecure site, webhook, service-account, Ready-status, mapping, or (when
sync is enabled) target status/transition configuration. Automated verification uses only local
fake Jira/GitHub, fake Pi, disposable Git repos, and temporary PostgreSQL; live acceptance is an
explicit operator-only runbook in
[docs/verification/jira-software-factory.md](/verification/jira-software-factory).

## Prerequisites

1. A Jira Cloud site reachable over HTTPS from the control plane. Loopback HTTP is accepted only for
   local/test fixtures; non-loopback HTTP is rejected.
2. A dedicated Jira service account and API token used only by this integration. For intake it needs
   browse/read issue/status/transitions visibility. Once `JIRA_SYNC_MODE=enabled`, grant it **only**
   on mapped projects: browse issues, transition issues through the configured workflow transitions,
   and add/read issue comments. Do not grant project administration, issue deletion, or arbitrary
   edit rights beyond these mapped workflows. Jira issue content is **data**, never authentication,
   authorization, or infrastructure configuration.
3. Exact allowlisted target repositories in `ALLOWED_REPOSITORIES=owner/name=immutable_numeric_id`,
   the central trusted workflow repository and exact refs in
   `GITHUB_WORKFLOW_REPOSITORY` / `ALLOWED_WORKFLOW_REFS`, and exact `ALLOWED_MODELS`. The GitHub
   App must be installed on the central workflow repository and each allowlisted target with
   Actions read/write and Contents read so the control plane can broker private target checkout.
4. A Jira custom field id for acceptance criteria (for example `customfield_10042`) containing
   bounded plain text or ADF rich text. Missing/oversized acceptance criteria are typed rejections
   and are never silently truncated.
5. A Jira workflow restriction so only an authorized group can move issues into Ready. The control
   plane also rejects missing/not-allowlisted/service-account actors (loop prevention), and later
   sync transitions authored by the service account are ignored by intake.
6. Jira workflow statuses and transition ids for each lifecycle mapping category (below). Jira
   workflows vary; configure actual status names/ids and transition ids rather than assuming
   defaults. The control plane never creates statuses or forces invalid transitions.

## Environment configuration

See the [configuration reference](/reference/configuration#jira-cloud-intake-and-lifecycle-sync-disabled-by-default)
for the complete variable table. Minimal intake example:

```dotenv
JIRA_ENABLED=true
JIRA_SITE_KEY=primary
JIRA_SITE_URL=https://your-site.atlassian.net
JIRA_WEBHOOK_SECRET=<random >=16-char secret>
JIRA_SERVICE_ACCOUNT_EMAIL=jira-service@example.com
JIRA_API_TOKEN=<service-account API token>
JIRA_READY_STATUS="Ready for Agent"
# Recommended exact numeric Jira status id.
JIRA_READY_STATUS_ID=10001
JIRA_ALLOWED_ISSUE_TYPES=Task,Story,Bug
# Optional explicit actor allowlist; empty relies on Jira workflow group restriction.
# JIRA_ALLOWED_READY_ACTOR_ACCOUNT_IDS=account-id-1,account-id-2

ALLOWED_MODELS=opencode-go/kimi-k3.1-pro,opencode-go/deepseek-v4.1-flash,github-copilot/gemini-4-neon,github-copilot/gpt-6.3-astra
# PROJECT=owner/name|baseRef|model|executionMode|acceptanceCriteriaFieldId
JIRA_PROJECT_MAPPINGS=PROJ=acme/target|refs/heads/main|opencode-go/kimi-k3.1-pro|inline|customfield_10042
# Optional Jira custom fields for per-ticket model and reasoning effort overrides (Select List or text; validated against ALLOWED_MODELS and Pi thinking levels):
# JIRA_MODEL_FIELD_ID=customfield_10050
# JIRA_EFFORT_FIELD_ID=customfield_10051
```

Lifecycle synchronization controls (staged rollout; see below):

```bash
# Validation-only intake dry-run: no work item, GitHub dispatch/publication, or Jira writes.
JIRA_DRY_RUN=false
# disabled (default) | dry_run (simulate, no Jira calls) | enabled (write transitions/comments)
JIRA_SYNC_MODE=disabled
# Required when JIRA_SYNC_MODE=enabled; format category=StatusName[#statusId][@transitionId]
JIRA_SYNC_TARGETS=queued=Agent Queued#10010@21,in_progress=In Progress#10011@22,waiting_for_human=Waiting for Human#10012@23,checkpointed=Agent Paused#10013@24,cancelled=Cancelled#10014@25,failed=Agent Failed#10015@26,completed=Completed#10016@27,in_review=In Review#10017@28
# Optional worker tuning:
JIRA_SYNC_CONCURRENCY=2
JIRA_SYNC_LEASE_MS=30000
JIRA_SYNC_INTERVAL_MS=500
JIRA_SYNC_MAX_ATTEMPTS=8
JIRA_SYNC_RETRY_BASE_DELAY_MS=1000
JIRA_SYNC_RETRY_MAX_DELAY_MS=300000
```

Mapping rules:

- Project keys are exact; wildcards, duplicate projects/repositories, unknown repositories, missing
  immutable repository ids, invalid/unknown models, arbitrary URLs, and per-issue infrastructure
  overrides are rejected at startup. Every mapped project dispatches the fixed reviewed workflow
  from `GITHUB_WORKFLOW_REPOSITORY` with `start_mode=automatic` and
  `supervision_policy=factory_v1`. A mapping’s `baseRef` is an exact target branch/tag/commit ref,
  independent of the central workflow’s `ALLOWED_WORKFLOW_REFS`.
- One Jira site is configured initially; work-item identity is `(site_key, immutable issue_id)` so
  additional sites can be added later without changing run identity.
- `JIRA_SYNC_TARGETS` is required for every category when sync is `enabled`; it is the global
  environment setting (per-project `syncTargets` exists only in internal programmatic configuration
  input, not in the `JIRA_PROJECT_MAPPINGS` environment syntax). When `@transitionId` is omitted,
  the worker resolves exactly one currently available Jira transition whose `to` matches the
  configured status; zero or multiple matching transitions fail visibly as dead letters. Prefer
  exact numeric transition ids.
- Status names/ids are matched against current Jira issue status; already being in the target
  status is treated as success before any retry. Existing Jira status names are never created and
  unavailable/invalid transitions are never forced.

### Per-ticket model and reasoning effort custom fields (optional)

By default, every Jira ticket in a mapped project uses that project's configured `model` from
`JIRA_PROJECT_MAPPINGS` and Pi's default reasoning effort. To allow per-ticket overrides without
trusting free-form issue text:

1. Create two Jira **Select List (single choice)** custom fields (for example via `acli`):
   ```bash
   acli jira field create \
     --name "Agent Model" \
     --type "com.atlassian.jira.plugin.system.customfieldtypes:select" \
     --searcher-key "com.atlassian.jira.plugin.system.customfieldtypes:multiselectsearcher" \
     --json
   acli jira field create \
     --name "Agent Effort" \
     --type "com.atlassian.jira.plugin.system.customfieldtypes:select" \
     --searcher-key "com.atlassian.jira.plugin.system.customfieldtypes:multiselectsearcher" \
     --json
   ```
2. In Jira Cloud (**Settings → Issues → Custom fields**), add dropdown options matching your exact
   `ALLOWED_MODELS` entries (for example `opencode-go/kimi-k3.1-pro`,
   `opencode-go/deepseek-v4.1-flash`, `github-copilot/gemini-4-neon`, `github-copilot/gpt-6.3-astra`)
   and Pi effort levels (`low`, `medium`, `high`, `xhigh`, `max`), leaving both default values as
   **None**, and associate both fields to the mapped project's screens/issue layout.
3. Configure `JIRA_MODEL_FIELD_ID=customfield_<id>` and `JIRA_EFFORT_FIELD_ID=customfield_<id>` on
   the control plane.

For an existing **Agent Model** field, first deploy the updated workflow and confirm the model is
available in the console. A Jira administrator can then open **Contexts and default value → Edit
options** for the mapped projects and add `github-copilot/gpt-6.3-astra` as a single option. Jira
manages its options separately from `ALLOWED_MODELS`. Keep the existing defaults. Select the option
before moving a ticket to **Ready for Agent**; **Agent Effort** can be blank or any of the five
levels above for Astra.

Validation is strictly fail-closed:

- Unset fields or `"default"` fall back to the project mapping's default model and model-default
  effort.
- Any ticket model not present verbatim in `ALLOWED_MODELS` rejects intake with
  `rejected_model_not_allowed` (audited, no work item or dispatch created).
- Any ticket effort not in `off|minimal|low|medium|high|xhigh|max` rejects intake with
  `rejected_thinking_level_invalid`.
- Free-form summary, description, and comment text are never parsed for model or effort.

## Jira admin webhook

Configure a signed Jira admin webhook (Jira Cloud Admin → System → WebHooks or Atlassian Admin
webhooks) pointing at `https://<PUBLIC_URL-host>/api/integrations/jira/webhook`.

- `POST`, `Content-Type: application/json`, raw body bounded by `JIRA_MAX_WEBHOOK_BYTES` (default
  256 KiB).
- `X-Hub-Signature: sha256=<hex HMAC-SHA256 over raw request bytes using JIRA_WEBHOOK_SECRET>`
  (only SHA-256 accepted; missing/malformed/wrong-algorithm/bad signatures fail closed).
- `X-Atlassian-Webhook-Identifier`: bounded unique delivery id, enforced per site for retry dedupe.
- Subscribe to `jira:issue_updated` scoped by JQL/project where possible to mapped projects. Only
  transitions entering the configured Ready status request work, and transitions leaving Ready or
  an automation-managed status to an unmanaged status are evaluated as human withdrawal intent.
  Automation service-account transitions/comments are ignored; repeated Ready updates without a new
  authorized transition create no new attempt.
- Routes persist a durable bounded receipt and return `202` quickly. Same-delivery retries return
  the same receipt outcome; temporary DB failures return `503`; bad signature/schema/body return `4xx`
  without side effects.

## Intake, scheduling, and withdrawal semantics

1. **Signed receipt and authenticated current state.** After HMAC verification, the control plane
   fetches `/rest/api/3/myself` and `/rest/api/3/issue/{id}?expand=changelog` via the service
   account. Webhook payload fields are never trusted for current status/project/type/actor/content.
2. **Policy checks.** Current site origin, immutable issue id/key, mapped project, allowed issue
   type, exact Ready status, latest authenticated Ready-entering transition, and authorized source
   actor must pass. Service-account actors are rejected; optional allowlist restricts further.
3. **Bounded content.** ADF/plain text converts to bounded text without fetching media/attachments/
   links/cards. Missing/oversized acceptance criteria or oversized objectives reject with typed
   outcomes. The objective is a fixed untrusted-content template containing Jira key/link, summary,
   bounded description/acceptance criteria, delimiter escaping, and anti-infrastructure
   instructions.
4. **Idempotent durable work.** One active work item per `(site_key, issue_id)` and one attempt per
   `(site_key, issue_id, ready_transition_id)`; different delivery ids for the same issue/transition
   reuse the existing outcome. Reentry after terminal work needs a newer Ready transition/revision;
   live runs or available checkpoints return existing linkage rather than auto-starting/resuming
   duplicates. Failure never auto-requeues.
5. **Capacity-aware scheduler.** Work items queue durably before GitHub dispatch. A bounded worker
   with leases claims oldest-first, respects repository active-run limits, global/project/repository
   queue bounds, GitHub limits, and a separate Jira machine-actor quota
   (`JIRA_MAX_DISPATCHES_PER_HOUR`). Capacity/rate/429/5xx/network failures retry with bounded
   backoff/jitter; permanent validation/auth failures become terminal typed outcomes.
6. **Bootstrap/workflow.** Dispatch uses the existing fixed App/OIDC pending-run path and Jira
   machine actor (`jira:<site_key>`); on runner registration Plan 1 sends exactly one `start` and
   one objective `prompt`; Plan 2 candidate-bound publication and verified receipts govern `push_pr`.
7. **Withdrawal.** Leaving Ready before dispatch cancels queued work (and emits at most one
   appropriate sync operation). Leaving Ready after dispatch records a conflict
   (`withdrawn_after_dispatch_at`/bounded comment) but never automatically cancels the run or
   overwrites its terminal result; explicit admin cancellation remains required. Reconciliation
   ignores automation-managed sync target statuses so outbound transitions are not mistaken for
   withdrawals.
8. **Reconciliation/restart.** Bounded Ready-JQL polling and active-item checks recover missed
   webhooks/withdrawals. Restart recovery resumes durable queue/retryable work and fails uncertain
   interrupted in-flight GitHub dispatches explicitly instead of duplicating them.

## Lifecycle state mapping (Plan 4)

| Durable source state | Configured Jira category | Notes |
|---|---|---|
| Intake accepted / queue or dispatch lease waiting for capacity | `queued` | One bounded console linkage comment; `dispatching` that may return to queue remains `queued`. |
| Dispatched run, runner connecting/active, automatic bootstrap, execution/review | `in_progress` | Transport readiness/prompt acceptance alone is not completion. |
| Ordinary question/dialog pending or design/plan/finish approval pending | `waiting_for_human` | Bounded console deep link comment; approval remains operator-authenticated. |
| Checkpointed / safe-boundary pause | `checkpointed` | Agent Paused; never auto-resume. |
| Cancelled (admin cancel or pre-dispatch Ready withdrawal) | `cancelled` | Never auto-requeue; configured blocked/cancelled status. |
| Dispatch/bootstrap/policy/verification/publication failure | `failed` | Configured failed/blocked status with bounded reason category/code comment (no raw error body). |
| Completed non-publishing finish (`keep_branch`) | `completed` | Configured completed/waiting state; comment may include branch/commit; never claims a PR or In Review. |
| Correlated verified `publication_receipts` entry | `in_review` | Requires matching run/repository/branch/head/candidate/PR; includes exact GitHub-verified https PR URL and console run link. |

Additional rules: provisional stopped/completed transport state, prompt acceptance, agent `complete`,
and agent-reported PR URLs never produce final Jira states. A verified receipt never overrides
failed/cancelled/checkpointed terminal states. Failure never moves an issue back to Ready or starts
another attempt. A Jira outage delays synchronization only; authoritative run/publication state is
unchanged and no second run is created. Never auto-merge, mark Done/resolved, or perform PR-review
iteration.

## Lifecycle outbox, idempotency, retries, and conflicts

- **Transactional enqueue:** database triggers enqueue `jira_outbox_operations` desired-state rows in
  the same transaction as work-item/run/orchestration/publication/checkpoint changes; there is no
  reliance on in-memory broadcasts. `jira_work_item_sync_states` stores the desired/applied category
  and monotonic version per work item.
- **Safe writes/comments:** the worker re-reads current issue state before writes (already desired =
  success), resolves configured/unique available transitions, and posts bounded metadata-only ADF
  comments containing state/reason, console link, branch/commit, verified PR link only for In
  Review, optional withdrawal conflict note, and a deterministic sync marker. Read-before-create plus
  stored comment IDs prevents duplicate comments after uncertain responses; external transition/
  comment IDs are persisted/audited.
- **Retries/dead letters:** bounded concurrency/leases, exponential backoff+jitter, Jira
  `Retry-After` honored up to a one-hour hard bound, retry ceilings, startup lease recovery. 400/401/
  403/404/422 (and invalid/ambiguous transition/config/missing verified receipt) dead-letter
  immediately; 408/409/429/5xx/network retry until budget/exhaustion dead-letter. Unrelated issues
  continue while one operation retries. No auto-requeue after dead letter; use the admin action
  after fixing credentials/workflow/config.
- **Out-of-order/monotonic:** newer desired state/version supersedes pending stale operations;
  stale processing operations are superseded before Jira writes; retries cannot move Jira backward
  from a later verified state. Duplicate webhooks/outbox retries/control-plane restarts create no
  duplicate run/dispatch/prompt/branch/PR/transition/comment.

## Service-account rights, secret rotation, and rollback/disable

- Grant only mapped-project browse/read + configured issue transition + issue comment permissions
  when sync is enabled. Keep the service account out of the authorized Ready-transition group;
  intake ignores service-account transitions/comments for both entry and withdrawal loops. Jira
  workflow permissions remain the authoritative guard.
- Rotate `JIRA_WEBHOOK_SECRET` atomically with the Jira admin webhook config; old signatures fail
  closed. Rotate `JIRA_API_TOKEN` in Atlassian and the control plane together, redeploy, verify
  reads work, then retry dead-letter operations if needed. Old secrets are redacted from
  diagnostics/audit best-effort and never returned to browsers/logs/metrics.
- **Rollback/disable:** set `JIRA_SYNC_MODE=disabled` (keeps active runs and persisted outbox
  metadata pending; no Jira writes), or `JIRA_ENABLED=false` to disable intake and worker entirely
  without cancelling runs or losing persisted outbound metadata. For validation-only intake use
  `JIRA_ENABLED=true` + `JIRA_DRY_RUN=true` (no work items/dispatch/publication/Jira writes; receipt
  outcome `dry_run_validated`). Never manually edit outbox payloads or force invalid Jira
  transitions; diagnose via SQL correlation IDs and admin audit.
- **Jira workflow changes/conflicts:** if a transition becomes unavailable/ambiguous, sync
  dead-letters; update `JIRA_SYNC_TARGETS` and redeploy, then admin retry.
  If a human changes the issue status to conflict with an active run, sync reflects durable state
  or records post-dispatch withdrawal conflict according to policy; use explicit admin cancel/resume
  controls and audit rather than editing durable run rows.

## Staged rollout and manual acceptance

1. Keep `JIRA_ENABLED=false` while reviewing secrets, allowlist, workflow refs/models, mappings,
   service-account rights, and Jira workflow status/transition ids for mapped projects.
2. Configure signed webhook and validate with a disposable Jira project/site first.
3. `JIRA_ENABLED=true`, `JIRA_DRY_RUN=true`, `JIRA_SYNC_MODE` unset/disabled, `PUBLISHING_ENABLED=false`:
   confirm webhook accepts/validates and records `dry_run_validated` receipts with no work item,
   GitHub dispatch, publication, or Jira transitions/comments; session/UI shows dry-run rollout mode.
4. `JIRA_DRY_RUN=false`, `JIRA_SYNC_MODE=disabled`: confirm one work item/run/dispatch/bootstrap and
   persisted outbox operation appear without Jira writes.
5. `JIRA_SYNC_MODE=dry_run`: confirm outbox operations become simulated (`external_result.dryRun`)
   with no Jira HTTP writes; UI shows dry-run.
6. Configure complete `JIRA_SYNC_TARGETS` (prefer actual numeric transition ids for every category),
   set `JIRA_SYNC_MODE=enabled`, and only then enable `PUBLISHING_ENABLED=true` with the separate
   Publisher App if hosted PR publication is in scope.
7. Run the operator-only live acceptance checklist in
   [docs/verification/jira-software-factory.md](/verification/jira-software-factory) on a disposable
   Jira project and private GitHub repository. Automated tests never call real Jira/GitHub or paid
   models.
