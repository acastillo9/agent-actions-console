---
title: Jira Cloud Intake Setup
description: Configure signed Jira Cloud webhook ingress, service-account reads, exact project mappings, Ready status policy, and safe enablement.
outline: deep
---

# Jira Cloud intake setup (Plan 3)

Plan 3 lets an authorized Jira Cloud issue transition into a configured **Ready for Agent** status
create at most one durable work item and run. The control plane owns queueing, dispatch, and
bootstrap state; Jira remains the board/source of work-item intent. Plan 3 does **not** perform
outbound Jira status synchronization or transitions (Plan 4 owns the transactional outbox and Jira
writes).

Jira intake is **disabled by default** (`JIRA_ENABLED=false`). When enabled, production fails closed
unless the full site, webhook secret, service-account credential, Ready status identity, acceptance
field mapping, and exact project mapping configuration are valid and secure.

## Prerequisites

1. A Jira Cloud site reachable over HTTPS from the control plane. Loopback HTTP is accepted only for
   local/test fixtures; non-loopback HTTP is rejected.
2. A dedicated Jira service account and API token used only for authenticated reads. Jira issue
   payloads are **data**, never authentication or authorization.
3. Exact allowlisted repositories in `ALLOWED_REPOSITORIES=owner/name=immutable_numeric_id`, exact
   `ALLOWED_WORKFLOW_REFS`, and exact `ALLOWED_MODELS`.
4. A Jira custom field id for acceptance criteria (for example `customfield_10042`). The field must
   contain bounded plain text or ADF rich text. Missing or oversized acceptance criteria are
   rejected with explicit intake outcomes; they are never silently truncated.
5. A Jira workflow restriction so only an authorized group can move issues into the Ready status.
   The control plane also rejects transitions whose source actor is missing, not in an optional
   allowlist, or matches the Jira service account identity (loop prevention).

## Environment configuration

See the [configuration reference](/reference/configuration#jira-cloud-intake-disabled-by-default) for the complete
variable table. Minimal example:

```bash
JIRA_ENABLED=true
JIRA_SITE_KEY=primary
JIRA_SITE_URL=https://your-site.atlassian.net
JIRA_WEBHOOK_SECRET=<random >=16-char secret>
JIRA_SERVICE_ACCOUNT_EMAIL=jira-service@example.com
JIRA_API_TOKEN=<service-account API token>
JIRA_READY_STATUS="Ready for Agent"
# Optional exact numeric Jira status id; recommended when available.
JIRA_READY_STATUS_ID=10001
JIRA_ALLOWED_ISSUE_TYPES=Task,Story,Bug
# Optional explicit actor allowlist; empty relies on Jira workflow group restriction.
# JIRA_ALLOWED_READY_ACTOR_ACCOUNT_IDS=account-id-1,account-id-2

# PROJECT=owner/name|baseRef|model|executionMode|acceptanceCriteriaFieldId
JIRA_PROJECT_MAPPINGS=PROJ=acme/target|refs/heads/main|kimi-k3.1-pro|inline|customfield_10042
```

Mapping rules:

- Project keys are exact; wildcards, duplicate projects, duplicate repositories, unknown
  repositories, missing immutable repository ids, refs not in `ALLOWED_WORKFLOW_REFS`, models not in
  `ALLOWED_MODELS`, workflow names, arbitrary URLs, and per-issue infrastructure overrides are
  rejected at startup.
- Every mapped project dispatches the fixed reviewed workflow and base ref with
  `start_mode=automatic` and `supervision_policy=factory_v1`. Jira content cannot select a
  repository, ref, model, workflow, package, setup command, or shell command.
- One Jira Cloud site is configured initially; work-item identity is keyed by
  `(site_key, immutable issue_id)` so additional sites can be added later without changing run
  identity.

## Jira admin webhook

Configure a signed Jira admin webhook (Jira Cloud Admin → System → WebHooks or Atlassian Admin
webhooks) pointing at:

```text
https://<PUBLIC_URL-host>/api/integrations/jira/webhook
```

- Request: `POST`, `Content-Type: application/json`, raw body bounded by `JIRA_MAX_WEBHOOK_BYTES`
  (default 256 KiB).
- Required headers:
  - `X-Hub-Signature: sha256=<hex HMAC-SHA256 over the raw request bytes using JIRA_WEBHOOK_SECRET>`
    (only SHA-256 is accepted; missing/malformed/wrong-algorithm/bad signatures fail closed).
  - `X-Atlassian-Webhook-Identifier`: bounded unique delivery identifier, enforced per site for
    retry deduplication.
- Event: `jira:issue_updated` with a status changelog entering or leaving the configured Ready
  status. Scope the Jira webhook by JQL/project where possible to the mapped projects and Ready
  workflow. Unrelated events/status changes are accepted as ignored receipts and create no work.
- The route persists a durable bounded receipt and returns `202` quickly. Jira API fetch, policy
  validation, mapping, and scheduling run asynchronously so Jira's retry window is never held open.
  Same-delivery retries return the same receipt outcome; temporary database failures return `503`
  so Jira may retry, while permanent signature/schema/body failures return `4xx` without side
  effects.

## Intake and scheduling semantics

1. **Signed receipt and current-issue fetch.** After HMAC verification the control plane fetches the
   current issue through the authenticated Jira API (`/rest/api/3/myself` and
   `/rest/api/3/issue/{id}?expand=changelog`). Webhook payloads are never trusted for current
   status, project, type, actor, or content.
2. **Policy checks.** The current issue must match the configured site, immutable issue id/key,
   mapped project, allowed issue type, and exact Ready status identity; the latest authenticated
   Ready-entering transition must match a webhook delivery so old/stale deliveries are superseded.
   The source actor must exist, must not be the automation service account, and must be in
   `JIRA_ALLOWED_READY_ACTOR_ACCOUNT_IDS` when configured.
3. **Bounded content.** Summary/description/acceptance criteria are converted from ADF or plain
   text to bounded plain text without fetching attachments, remote images, links, or embedded
   infrastructure. Required acceptance criteria missing/oversized or objective-too-large produce
   typed rejection outcomes. The objective is a fixed untrusted-content template containing Jira
   key/link, summary, bounded description, acceptance criteria, and explicit safety instructions.
4. **Idempotent work item.** One active work item per `(site_key, issue_id)` and one work item per
   `(site_key, issue_id, ready_transition_id)`. Different delivery ids/keys for the same issue reuse
   the existing work item. Repeated Ready updates without a new out-and-back transition do not
   create another attempt. After terminal work, a newer Ready transition with a newer issue revision
   may create a new attempt unless a live run or resumable checkpoint already exists, in which case
   the existing linkage is returned rather than auto-resuming.
5. **Capacity-aware scheduler.** Work items queue durably before GitHub dispatch. A bounded worker
   with leases claims oldest-first, respects repository active-run limits, global/project/repository
   queue bounds, GitHub dispatch limits, and a separate Jira machine-actor hourly quota
   (`JIRA_MAX_DISPATCHES_PER_HOUR`). `TOO_MANY_ACTIVE_RUNS`, rate limits, GitHub 429/5xx/network
   failures retry with bounded backoff/jitter; permanent validation/auth failures become terminal
   typed failures. Failure never auto-requeues.
6. **Bootstrap and workflow.** Dispatch reuses the existing fixed GitHub App/OIDC pending-run path
   with `start_mode=automatic` and `supervision_policy=factory_v1`; the Jira actor is
   `jira:<site_key>`, never a human operator or generic bearer principal. On runner registration the
   Plan 1 automatic bootstrap sends exactly one `start` and one objective `prompt`.
7. **Ready withdrawal.** Leaving Ready before GitHub dispatch cancels the queued work item and
   prevents later dispatch. Leaving Ready after dispatch records the external withdrawal
   (`withdrawn_after_dispatch_at`) but does **not** automatically cancel live work; use the existing
   admin run-cancel/control path explicitly.
8. **Reconciliation.** Bounded Ready-issue JQL polling recovers missed webhooks and observes missed
   withdrawals. Reconciliation uses authenticated issue state/changelog and the same receipt/work
   item dedupe path, so repeated passes don't duplicate attempts. Restart recovery resumes durable
   queued/retryable work; an interrupted uncertain in-flight GitHub dispatch fails explicitly
   rather than auto-requeuing.

## Service-account permissions and secret rotation

- Grant the Jira service account only what Plan 3 reads require: browse projects/issues and read
  issue metadata/status/fields/transitions. Do not grant issue transition/edit permissions for Plan
  3. Keep the service account out of the authorized Ready-transition group where possible.
- Rotate `JIRA_WEBHOOK_SECRET` together with the Jira webhook configuration; old signatures fail
  closed immediately. Rotate `JIRA_API_TOKEN` in Jira and the control plane together. Old tokens
  are redacted from diagnostics/audit by configured secret values; no credential is returned to
  browsers, logs, audit, or metrics.
- `JIRA_SITE_URL` and endpoints are fixed server configuration; issue text can never change them.
  Never configure wildcard projects/repositories or run against valuable repositories you have not
  deliberately allowlisted.

## Dry-run and enablement checklist

1. Keep `JIRA_ENABLED=false` until secrets, allowlist, workflow refs/models, and project mapping
   are reviewed.
2. Configure the Jira webhook with the final secret/URL and verify signature/header behavior in a
   disposable Jira project/site first. Automated verification uses only local fake Jira/GitHub/Pi.
3. Enable `JIRA_ENABLED=true`, confirm `describeConfig` prints `jiraEnabled=true` without secrets,
   and confirm production startup rejects any missing/insecure value.
4. Move one disposable issue through the authorized Ready transition and verify exactly one queued
   work item/run/prompt, audit correlation, and metrics (no issue content labels).
5. Plan 4 will extend the same authenticated Jira client for outbound status sync/transition writes
   and transactional outbox delivery. Plan 3 never starts real Jira transitions or GitHub
   dispatches during automated tests.
