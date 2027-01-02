---
title: HTTP API
description: Health, session, OAuth, run history, dispatch, cancellation, audit, metrics, checkpoint transfer, and WebSocket endpoints.
outline: deep
---

# HTTP API

The control plane serves a JSON HTTP API and two WebSocket endpoints from the same origin as the
dashboard. Production uses HTTPS/WSS behind the TLS proxy. CORS is disabled, and authentication
uses the opaque operator session cookie.

Unless noted, errors use `{ "error": "CODE", "message": "..." }` and an appropriate HTTP status.
Oversized bodies return `413 PAYLOAD_TOO_LARGE`; malformed requests return `400 INVALID_REQUEST`.
Run detail `publication` contains bounded candidate/diff preview, state, approval binding, failure,
artifact metadata (name/bytes/SHA-256 only, never storage key/bytes), and verified receipt metadata
(receipt/request/run IDs, repository, base/branch/head, candidate hash, PR number/HTTPS URL/state,
`github_api` source, `verifiedAt`); raw bundle bytes and publisher tokens are never returned.

## Endpoint summary

| Method and path | Authentication / role | Purpose |
|---|---|---|
| `GET /healthz` | Public | Liveness, protocol metadata, and safe public rollout flags. |
| `GET /readyz` | Public | PostgreSQL readiness. |
| `POST /api/integrations/jira/webhook` | Public, HMAC-SHA256 signed | Jira Cloud intake receipt ingress when Jira is enabled (`404 JIRA_NOT_CONFIGURED` otherwise). |
| `GET /api/session` | Optional session | Auth mode and current operator/session info. |
| `POST /api/session` | Dev token only | Exchange a local development token for a cookie. Disabled in production. |
| `DELETE /api/session` | Optional session | Revoke current session and clear cookie. |
| `GET /api/auth/github/start` | Public + Origin check | Begin GitHub OAuth with state/nonce. |
| `GET /api/auth/github/callback` | Public + state/nonce | Complete GitHub OAuth and set session cookie. |
| `GET /api/runs` | Viewer (list filtered) | List accessible runs; optional `jiraIssueId`/`jiraIssueKey`/`jiraSiteKey` lookup filtered by repository authorization. |
| `GET /api/runs/:id` | Viewer on repository | Run detail plus latest checkpoint metadata, bounded `publication` snapshot/receipt, and `jiraSync` snapshot. |
| `GET /api/runs/:id/snapshot` | Viewer on repository | Run detail, reduced durable UI state and exact WebSocket resume cursor. |
| `GET /api/runs/:id/events` | Viewer on repository | Bounded durable event history. |
| `POST /api/runs` | Admin on repository | Dispatch fixed workflow or resume checkpoint (includes optional start mode/supervision policy). |
| `POST /api/runs/:id/cancel` | Admin on repository | Cancel pending dispatch or GitHub Actions run. |
| `POST /api/runs/:id/verification-exception` | Approver on repository | Record an audited explicit factory verification exception with a bounded reason. |
| `POST /api/runs/:id/jira-sync/retry` | Admin on repository | Requeue the latest dead-letter Jira sync operation through durable idempotency; no arbitrary payload editing. |
| `GET /api/audit` | Admin | Recent audit records, optionally filtered by run. |
| `GET /api/metrics` | Admin | Content-free metrics as JSON or Prometheus text. |
| `POST /api/runner/checkout-grant` | Central workflow OIDC | Issue a one-time, target-scoped `contents:read` token for private checkout. |
| `PUT /api/runner/checkpoints/:checkpointId` | Runner session | Upload encrypted checkpoint artifacts. |
| `GET /api/runner/checkpoints/:checkpointId` | Runner session bound to resumed run | Download checkpoint artifacts. |
| `POST /api/runner/publication/candidates` | Runner session | Submit host-observed committed candidate metadata or capture failure. |
| `PUT /api/runner/publication-requests/:requestId/bundle` | Runner session | Upload bounded committed candidate bundle after approval (idempotent same manifest; encrypted at rest). |
| `POST /api/runner/publication-requests/:requestId/failure` | Runner session | Report candidate/upload failure before publisher side effects. |
| `GET /ws?runId=<uuid>` | Viewer on repository | Operator WebSocket: commands, replay, live events. |
| `GET /runner` | Runner OIDC or bound session token | Outbound runner WebSocket. |

## Jira integration

### `POST /api/integrations/jira/webhook` (Jira enabled only)

Raw-body Jira Cloud admin webhook ingress for `jira:issue_updated` events. Requires
`Content-Type: application/json`, bounded body (`JIRA_MAX_WEBHOOK_BYTES`), valid
`X-Hub-Signature: sha256=<hex>` HMAC over raw bytes with `JIRA_WEBHOOK_SECRET`, and bounded
`X-Atlassian-Webhook-Identifier` unique per site. Returns `202` after persisting a durable receipt
(including `{ accepted, duplicate, receiptId, state, outcome }` for retried delivery ids), `401` for
missing/malformed/weak/mismatched signatures, `400` for schema/identifier/malformed JSON, `413`
oversized body, `415` wrong content type, `422` site mismatch, `404 JIRA_NOT_CONFIGURED` when
disabled, and `503` on temporary DB failure so Jira can retry. Issue content is never fetched from
the webhook body; authenticated current-issue fetch/policy/scheduling is asynchronous and never
returns raw issue content or secrets. See [Jira setup](/deployment/jira-setup).

## Health

### `GET /healthz`

```json
{
  "ok": true,
  "service": "agent-actions-console-control-plane",
  "protocolVersion": 1,
  "timestamp": "2026-12-21T10:00:00.000Z",
  "rollout": {
    "jiraEnabled": true,
    "jiraDryRun": false,
    "jiraSyncMode": "enabled",
    "publishingEnabled": true
  }
}
```

`rollout` contains only safe feature/rollout flags used by the UI and host monitor (no secrets or
content).

### `GET /readyz`

Returns `200 { "ready": true }` when PostgreSQL answers, otherwise `503 { "ready": false }`.

## Sessions and OAuth

### `GET /api/session`

Returns the detected auth mode and, when authenticated, the operator and accessible repositories:

```json
{
  "authenticated": true,
  "authMode": "github",
  "user": { "id": 123, "login": "operator" },
  "repositories": [
    { "owner": "your-org", "name": "your-repo", "role": "operator" }
  ],
  "canDispatch": false,
  "allowedModels": [
    "opencode-go/kimi-k3.1-pro",
    "opencode-go/deepseek-v4.1-flash",
    "github-copilot/gemini-4-neon",
    "github-copilot/gpt-6.3-astra"
  ],
  "thinkingLevels": ["off", "minimal", "low", "medium", "high", "xhigh", "max"],
  "rollout": {
    "jiraEnabled": true,
    "jiraDryRun": false,
    "jiraSyncMode": "enabled",
    "publishingEnabled": true
  },
  "loginUrl": "/api/auth/github/start"
}
```

Production `authMode` is `github`; non-production is `token`. An unauthenticated response includes
`authenticated: false`. Tokens in query parameters are rejected with
`TOKEN_IN_QUERY_NOT_ALLOWED`.

### `POST /api/session` (non-production only)

Exchanges the local development operator token for the session cookie:

```bash
curl -i -X POST http://127.0.0.1:4320/api/session \
  -H 'Content-Type: application/json' \
  -H 'Origin: http://127.0.0.1:4320' \
  --data '{"token":"<development operator token>"}'
```

Production returns `403 TOKEN_AUTH_DISABLED` and audits the attempt. Invalid tokens return
`401 INVALID_TOKEN`; malformed bodies return `400 INVALID_REQUEST`.

### `DELETE /api/session`

Revokes a GitHub operator session when present, clears the cookie, and returns `204`. It validates
Origin and rejects tokens in the query.

### `GET /api/auth/github/start`

Requires OAuth configuration and an allowed Origin. Creates single-use, expiring OAuth state,
sets a short-lived nonce cookie, and redirects to GitHub. Missing configuration returns
`404 OAUTH_NOT_CONFIGURED`.

### `GET /api/auth/github/callback`

Validates state/nonce, exchanges the code server-side, verifies the user and access to at least one
allowlisted repository with matching immutable ID, rotates any existing session, sets the session
cookie, and redirects to `/`.

Error codes include `OAUTH_DENIED`, `OAUTH_STATE_INVALID`, `OAUTH_FAILED`, and `NOT_AUTHORIZED`.
Tokens are never returned in a response body.

## Runs and history

### `GET /api/runs?limit=N&jiraIssueId=...&jiraIssueKey=...&jiraSiteKey=...`

Lists accessible runs. `limit` defaults to `DEFAULT_PAGE_LIMIT` (200), is capped at
`MAX_PAGE_LIMIT` (500), and must be a positive integer. Production filters by the caller's current
repository roles. Optional Jira filters are validated/bounded (`jiraIssueId`/`jiraIssueKey`/
`jiraSiteKey`) and always intersected with accessible repositories. Returns `{ "runs": [...] }`.

Run summaries include IDs, repository identity, GitHub run/attempt when correlated, ref, SHA,
status, model, execution mode, runner connection flag, timestamps, optional dispatch state/error,
optional resume source, optional creator, optional result branch/PR, additive host orchestration
metadata (`startMode`, `supervisionPolicy`, `bootstrapState`, `bootstrapError`, `factoryState`,
`factoryStateReason`, `verificationState`, `finishOption`), server-derived optional `source` (Jira type/work-item id/
state/site key+URL/issue id/key/project/link), and optional `jiraSync` (issue/site, work-item
state/revision, desired/applied category+version, latest outbox operation/attempts/next retry/error
category-code, dead-letter count, last transition/comment, verified publication evidence, rollout
mode). Browser dispatch never accepts Jira source identity.

### `GET /api/runs/:id`

Requires a valid UUID and viewer access to the run's repository. Returns `{ "run": { ... } }` with
detail fields such as objective, target, workflow identity, latest sequence, result, error summary,
dispatch/resume/cancel metadata, latest `checkpoint` / `checkpointStatus`, `orchestration`: the
bounded host snapshot (policy/version, bootstrap state/error/objective hash/deterministic command
ids, factory state/reason, gate states including unresolved verification failures, finish/publication
state, durable approval records with actor role/correlation/revision, and any authorized
verification exception), plus `jiraSync` sync visibility/verified evidence. Unknown runs return
`404 RUN_NOT_FOUND`; unauthorized repository access returns `403`.

For connected runs, detail and snapshot responses can include `run.timer` with a `reason` and
`remainingMs` from the current [runner heartbeat](/reference/relay#runner-to-control-plane).
It is omitted after finalization or disconnect. Reading these endpoints never extends a timer.

### `POST /api/runs/:id/jira-sync/retry`

Admin-only for the run's repository. When Jira sync is configured, requeues only the latest
dead-letter operation for the run's work item with durable idempotency and audit (`200
{ retried, operation, sync? }`); returns `404 JIRA_NOT_CONFIGURED`, `409 JIRA_SYNC_NOT_APPLICABLE`
or `409 NO_DEAD_LETTER_OPERATION` otherwise. It accepts no transition/comment payload editing;
viewer/operator roles return `403` and are audited.

### `GET /api/runs/:id/snapshot`

Same authentication and repository viewer checks as run detail. A `200` response has
`Cache-Control: no-store` and three fields from one database snapshot:

- `run`: the same public detail as `GET /api/runs/:id`.
- `state`: the shared `RunUiState` after reducing durable events, without connection-specific
  frames. An empty history has the initial state (`runId: null`, `lastSequence: 0`).
- `atSequence`: the last included sequence, equal to `state.lastSequence` and `run.latestSequence`.
  Install `state` and send a WebSocket `resume` with `afterSequence: atSequence` and `run.id`.
  Do not advance the cursor using a later metadata poll.

The endpoint returns `413 SNAPSHOT_TOO_LARGE` beyond 100,000 events, 32 MiB of expanded event JSON,
8 million estimated reducer scan units (to limit repeated large list scans), or 16 MiB of response
JSON. A gap or invalid persisted event returns `409 SNAPSHOT_UNAVAILABLE`.
The console can fall back to detail and validated event pages for unsupported, unavailable or
invalid snapshots. It never retries access denials via another route. Missing runs return
`404 RUN_NOT_FOUND`.

### `GET /api/runs/:id/events?after=N&limit=N`

Returns a bounded page of durable events after sequence `after` (default 0):

```json
{
  "runId": "9a2e4b5c-4c3a-4ad3-87ef-0c97a01a2d10",
  "events": [],
  "after": 0,
  "limit": 200,
  "nextAfter": 0,
  "hasMore": false,
  "latestSequence": 0,
  "oldestSequence": null
}
```

`limit` uses the same defaults and cap as the run list. Invalid `after`/`limit` returns
`400 INVALID_QUERY`. Reconnect with the WebSocket using the last hydrated sequence as the resume
cursor.

### `POST /api/runs`

Dispatches the fixed trusted workflow or resumes from a checkpoint. Requires an **admin** role on
the target repository and an `Idempotency-Key` header matching `^[A-Za-z0-9._:-]{1,128}$`.

New dispatch body:

```json
{
  "repository": "your-org/your-repo",
  "targetRef": "main",
  "objective": "Implement the requested change and report verification evidence.",
  "model": "github-copilot/gpt-6.3-astra",
  "thinkingLevel": "max",
  "executionMode": "inline",
  "startMode": "manual",
  "supervisionPolicy": "legacy"
}
```

Resume body:

```json
{
  "repository": "your-org/your-repo",
  "resumeFromRunId": "9a2e4b5c-4c3a-4ad3-87ef-0c97a01a2d10",
  "pendingAnswer": "Yes, continue with option B."
}
```

Optional fields include `thinkingLevel` (`off`/`minimal`/`low`/`medium`/`high`/`xhigh`/`max`),
`inactivityTimeoutMs` (60,000–21,600,000), `targetRef` (defaults to the
checkpoint base SHA on resume and must equal it), `startMode` (`manual` default or `automatic`),
and `supervisionPolicy` (`legacy` default for new work or `factory_v1`). A resume inherits the
finalized source's supervision policy. Supplying a different policy returns `400 INVALID_REQUEST`.
The server derives the PR base branch; `publicationBaseRef` is rejected in browser requests.
Both policy fields are strict enums,
included in the idempotency request hash and fixed workflow inputs; future Jira/source identity is
not accepted from browser input. `pendingAnswer` requires `resumeFromRunId`, and resumed runs never
bootstrap or replay the original objective. Unknown fields such as `jiraKey`/`source` are rejected.
Automatic dispatch exposes `bootstrapState: "pending"` in the response run detail/orchestration;
bootstrap commands are created only after runner registration.

The response is:

```json
{
  "run": { "id": "new-run-uuid", "status": "queued", "dispatchState": "pending" },
  "dispatch": {
    "id": "dispatch-uuid",
    "state": "pending",
    "idempotentReplay": false
  }
}
```

A duplicate key with the same request returns the existing result with `idempotentReplay: true`; a
duplicate key with different inputs returns `409 IDEMPOTENCY_CONFLICT`. Other errors include
`INVALID_REQUEST`, `REPOSITORY_NOT_ALLOWED`, `REPOSITORY_FORK_NOT_ALLOWED`, `MODEL_NOT_ALLOWED`,
`DISPATCH_NOT_CONFIGURED`, `DISPATCH_FAILED`, `GITHUB_API_ERROR`, `DISPATCH_RATE_LIMITED`,
`TOO_MANY_ACTIVE_RUNS`, `CHECKPOINT_UNAVAILABLE`, and `CHECKPOINT_ALREADY_RESUMING`.

### `POST /api/runs/:id/verification-exception`

Requires an approver or admin role on the run repository. Records an audited verification
exception for the rest of a `factory_v1` run. Finish and publication approvals are separate.

```json
{ "reason": "Maintainer approved the known flaky check for this candidate." }
```

`reason` is required, trimmed non-empty, at most 500 characters, and rejects NUL. The host applies
its standard redaction before storage. PR follow-up runs reject exceptions with `409
FOLLOWUP_REQUIRES_VERIFICATION`. Returns `{
"run": { ..., "orchestration": ... }, "exception": { ... } }` with `gates.verification:
"exception"` and the exception's actor/revision metadata; it is visibly distinct from reported or
observed passing tests and never rewrites verification reports. The runner receives a
`runner_policy` update so lifecycle finalization uses the same policy. Terminal runs return `409
RUN_ALREADY_FINISHED`. Legacy runs, cancellation and a concurrent stop return `409
VERIFICATION_EXCEPTION_UNAVAILABLE`. Invalid bodies return `400 INVALID_REQUEST`.

### `POST /api/runs/:id/cancel`

Requires an admin role on the run's repository. Cancels a pending dispatch before it reaches
GitHub or cancels the correlated GitHub Actions run through the GitHub App. Cancellation is
audited and distinct from the WebSocket `abort` command. It returns the updated run/dispatch
state or an error such as `RUN_ALREADY_FINISHED`, `CANCEL_NOT_AVAILABLE`, `CANCEL_NOT_CONFIGURED`,
or `CANCEL_FAILED`.

## Audit and metrics

### `GET /api/audit?limit=N&runId=<uuid>`

Admin only. Without `runId`, returns recent global audit records (limit 1–1,000, default 100).
With `runId`, verifies admin access to that run's repository and returns records for the run.
Records contain actor, action, target, run ID, result, correlation, timestamp, and bounded redacted
details. They do not contain prompts, tokens, or secrets.

### `GET /api/metrics`

Admin only. Returns `{ "metrics": ... }` content-free counters, gauges, and duration summaries.
Add `?format=prometheus` for Prometheus text exposition. Metrics contain no event content, prompts,
tokens, or user identity.

## Runner checkpoint transfer

These endpoints authenticate a bound runner session token, not an operator cookie.

### `POST /api/runner/checkout-grant`

Pre-registration endpoint authenticated only by a central-workflow GitHub OIDC JWT in the
`Authorization` header. The strict body includes `protocolVersion: 1`, `controlPlaneRunId`,
`checkoutNonce`, target `repository: {owner,name,id}`, target `ref`, and the central workflow
`githubRunId`/`githubRunAttempt`. It verifies central OIDC identity/workflow/ref/run attempt,
pending run/dispatch state, secret-derived nonce hash, exact target allowlist/ID/ref, and
single-use grant uniqueness. It returns:

```json
{
  "token": "<short-lived installation token>",
  "expiresAt": "2026-12-23T01:00:00.000Z",
  "repository": { "owner": "your-org", "name": "your-target", "id": 123456789 },
  "permission": "contents:read"
}
```

The response is `Cache-Control: no-store`; the token is scoped to that single target and never
persisted, logged, audited, or returned to the browser. Replay, wrong target/nonce/ref, duplicate
attempt grants, and disallowed repositories fail closed. Cross-repository runner registration
requires the corresponding recorded grant.

### `PUT /api/runner/checkpoints/:checkpointId`

Body:

```json
{
  "summary": { "checkpointId": "uuid", "sourceRunId": "uuid", "..." : "..." },
  "artifacts": [
    { "name": "session.jsonl", "data": "<base64>" }
  ]
}
```

The request body limit accommodates bounded base64 payloads. The control plane verifies:

- The runner session is bound to the source run, and the run is not finished.
- Repository identity matches the run.
- Latest durable run state is a safe idle boundary.
- Manifest and artifact names are unique, flat, safe names; at least one artifact is present.
- Each artifact and total size are within checkpoint limits and SHA-256/byte counts match.
- A retry for an existing checkpoint ID is idempotent only for the same source run and manifest.

Success returns `201 { "checkpoint": summary }`, or `200` with `idempotent: true` for an identical
retry. Errors include `CHECKPOINT_INVALID`, `CHECKPOINT_UNSAFE_BOUNDARY`, `CHECKPOINT_TOO_LARGE`,
`CHECKPOINT_STORE_FAILED`, `RUN_ALREADY_FINISHED`, and `ARTIFACT_STORE_UNAVAILABLE`.

### `GET /api/runner/checkpoints/:checkpointId`

The runner session must belong to a run whose `resumeFromCheckpointId` equals the checkpoint.
Returns `{ "checkpoint": summary, "artifacts": [{ "name": "...", "data": "<base64>" }] }` after
decryption, size, and SHA-256 verification. Expired, revoked, restored-to-another-run, corrupt, or
repository-mismatched checkpoints fail closed.

## WebSockets

### Operator socket — `/ws?runId=<uuid>`

Authenticated by the operator session cookie and Origin validation. The caller must have at least
viewer access to the run's repository. `runId` is required.

- Client sends browser commands as JSON text frames.
- Server sends protocol events, including replayed durable events and live events.
- `resume` replays after the supplied cursor; live events are buffered during replay.
- Sequence-0 connection/transient events do not advance the cursor.
- Slow or non-resuming clients are closed with `1013`.
- Every command is re-authorized against the current repository role.

### Runner socket — `/runner`

Authenticated by GitHub OIDC JWT or a bound runner session token in the `Authorization` header
(dev runner token only outside production). Origin is validated when present, and tokens in query
parameters are rejected. See [Runner relay](/reference/relay).

## Static dashboard

When `WEB_DIR` is configured, the control plane serves the built SPA from `/` with same-origin
fallback for client-side routes such as `/runs/<uuid>`. API, WebSocket, and health routes are
excluded from the SPA fallback.
