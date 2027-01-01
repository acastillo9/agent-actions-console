---
title: Roles and Security
description: Authentication modes, per-repository role capabilities, trust boundaries, redaction, and residual risk.
outline: deep
---

# Roles and security

Production security is layered: GitHub authenticates operators and runners, the control plane
authorizes every action per repository, and the runner executes Pi inside the trusted repository
checkout. No agent or repository text makes an authorization decision.

## Authentication modes

| Mode | When | Login mechanism |
|---|---|---|
| Local loopback | Bridge on `127.0.0.1` | No login; loopback network restriction. |
| Development token | Non-production control plane | Shared `CONTROL_PLANE_OPERATOR_TOKEN` exchanged at `POST /api/session`. |
| Production GitHub OAuth | `NODE_ENV=production` or `CONTROL_PLANE_ENV=production` | GitHub OAuth / App user authorization, opaque server-side session cookie. |

Production rejects shared tokens, token login, anonymous operator routes, non-HTTPS public URLs, and
`COOKIE_SECURE=false`. The operator session cookie is `HttpOnly; SameSite=Strict; Secure`; session
tokens are stored hashed, expire, rotate on login, and are revoked on logout. OAuth state is
single-use, expiring, and bound to a nonce cookie. State-changing HTTP and WebSocket handshakes
validate Origin, and credentials are rejected in URL query parameters.

## Role derivation

Roles come from the user's current GitHub repository permission, with optional explicit elevation
lists:

| GitHub permission | Base role |
|---|---|
| `read` / `triage` | `viewer` |
| `write` / `maintain` | `operator` |
| `admin` | `admin` |
| `none` / no access | No role |

- `APPROVER_GITHUB_LOGINS` elevates a user to `approver`.
- `ADMIN_GITHUB_LOGINS` elevates a user to `admin`.
- Explicit elevation never grants access without current allowlisted repository permission.
- Permissions are cached with a bounded TTL (default 60 seconds, maximum 300 seconds). Every
  WebSocket message re-checks the current role through that cache, so access removal is denied
  within the cache bound.
- An immutable repository ID must match the configured allowlist entry.

## Role matrix

Roles are ordered `viewer < operator < approver < admin`.

| Action | Viewer | Operator | Approver | Admin |
|---|---:|---:|---:|---:|
| View runs, history, artifacts, checkpoint metadata | Yes | Yes | Yes | Yes |
| Subscribe to run events / replay / ping | Yes | Yes | Yes | Yes |
| Start, prompt, steer, follow up | No | Yes | Yes | Yes |
| Answer ordinary dialogs | No | Yes | Yes | Yes |
| Abort active work / request shutdown | No | Yes | Yes | Yes |
| Approve finish or security-sensitive decisions | No | No | Yes | Yes |
| Dispatch a run | No | No | No | Yes |
| Cancel a run | No | No | No | Yes |
| Checkpoint / resume | No | No | No | Yes |
| Audit records / metrics | No | No | No | Yes |
| Retention and operational actions | No | No | No | Yes |

A run ID is never authorization. Cross-repository reads, subscriptions, dispatch, cancel,
checkpoint, and resume are denied even when the caller knows the run ID.

## Browser to control plane

- Same-origin HTTPS/WSS in production; CORS stays disabled.
- OAuth codes are exchanged server-side. The browser never receives a GitHub access token, OIDC JWT,
  runner session token, or encryption key.
- Session cookies are not stored in browser local storage.
- Every route validates its inputs with bounded schemas.
- WebSocket messages are validated, rate-limited, queued within bounds, and authorized for the
  target run and current repository role.
- Slow or non-resuming clients are closed with code `1013` instead of exhausting memory.

## Runner to control plane

- Production runners authenticate with GitHub Actions OIDC for the configured audience from the
  central trusted workflow repository.
- Signature, issuer, audience, time claims, `jti` replay, central workflow repository/identity,
  event, ref, SHA, run ID, and attempt are verified; target identity is checked separately against
  the allowlist and pending run.
- Private target checkout requires a one-time control-plane checkout grant bound to the central
  OIDC workflow attempt, pending run, deterministic dispatch nonce, target repository/ID, and ref.
  The returned token is target-scoped `contents:read`, never persisted/logged, and not passed to
  Pi. Cross-repository registration without a recorded grant is rejected.
- Valid OIDC is exchanged for a short-lived opaque session token bound to the run and attempt,
  stored hashed. One active writer per run attempt is enforced; there is no implicit takeover.
- Sessions are revoked on finalization or cancellation with a bounded reconnect grace.
- Tokens never appear in event history, browser responses, URLs, logs, audit details, or database
  plaintext.

## Control plane to GitHub

- Operator permission checks use the OAuth token only server-side; a copy is encrypted at rest for
  bounded re-checks and never returned to the browser.
- Dispatch/cancel use a least-privilege GitHub App installation token scoped to the central
  workflow repository; target metadata and checkout use tokens downscoped to one target and
  `contents:read`. No browser PAT is accepted.
- Hosted GitHub PR publication (disabled by default) uses a **separate** least-privilege Publisher
  App installed only on exact allowlisted repositories (`contents: write` + `pull_requests:
  write`); only the fixed control-plane publisher pushes one deterministic feature ref/create/reuse
  one PR after explicit candidate-bound one-shot human approval and persists an independently
  GitHub-GET-verified receipt. The agent Actions workflow never receives publisher credentials or
  write permissions; auto-merge/PR approval/branch-protection changes are forbidden.
- Signed Jira intake (`POST /api/integrations/jira/webhook`) is authenticated by bounded raw-body
  HMAC-SHA256 with `JIRA_WEBHOOK_SECRET` and unique delivery IDs; current-issue reads use the
  dedicated Jira service account (browse/read for intake; mapped-project transition/comment rights
  only when `JIRA_SYNC_MODE=enabled`), never trusting webhook content for status/project/actor
  decisions. Only correlated verified publication receipts move issues to In Review; never
  auto-merge/Jira Done or auto-requeue/auto-resume.
- The reviewed workflow file, central workflow refs/repository, target repositories, immutable
  IDs, models, and inputs are allowlisted and validated. Forks and target mismatches are rejected.
- Dispatch is idempotent, creates a durable pending run before calling GitHub, and persists central
  workflow identity separately from target identity. Cancellation uses the persisted central
  workflow repository and remains authorized, audited, and distinct from Pi's RPC `abort`.

## Bridge and Pi on the runner

- Pi uses fixed argv with `shell: false`, explicit `cwd`, and explicit `--session-dir`; browser
  input never reaches argv or a shell.
- `dialog_response` uses a separate command lane; `abort` with `clearQueue` sends `clear_queue`
  first.
- Only `agent_settled` ends active work.
- The trusted Actions workflow runs Pi and its extensions inside a
  [Linux sandbox](/architecture#linux-runner-sandbox). The host proxy keeps provider keys outside
  the guest. The companion command guard provides an additional check.
- Checkpoint capture and restore fail closed on unsafe boundaries, conflicts, corruption,
  incompatible versions, or repository mismatch.

## Redaction, limits, audit, and retention

**Redaction** runs runner-side and centrally at the control plane before persistence, broadcast,
acknowledgement, audit, or artifact display. It replaces configured secret values and common token,
JWT, bearer, cookie, authorization-header, key-value secret, and private-key patterns. Redaction is
deterministic so idempotent retries hash consistently.

::: danger Redaction is best-effort, not complete secret detection
A malicious or careless model can invent or encode secret formats that pattern matching misses.
Treat run output, artifacts, and checkpoint data as private sensitive data protected by access
control and encryption. Never stream environments, log credentials, or commit secrets.
:::

**Limits** bound command/frame sizes, messages, dialogs, events, replay, artifact previews,
checkpoint uploads, per-connection rates, operator buffers, runner outboxes, events per run, and
dispatch concurrency. Violations return typed errors or scoped closes without stalling other runs.

**Audit** records actor type/ID/login, action, target, run ID, result, correlation ID, and bounded
redacted details. `audit_log` has a database trigger that rejects `UPDATE` and `DELETE`; only the
maintenance retention path can purge expired rows.

**Retention** deletes ended runs, events, commands, checkpoints, and artifact blobs after
`RUN_RETENTION_DAYS` (default 30), processed Jira receipts after run retention, inactive Jira
work items/closed dispatch requests after `WORK_ITEM_RETENTION_DAYS` (default 365; active work and
retained verification/linkage preserved), and audit metadata after `AUDIT_RETENTION_DAYS`
(default 365). Active runs are excluded.

## Residual risks

- No complete secret detection; redaction is best-effort and not a security boundary.
- Arbitrary untrusted repository code is not made safe to run with credentials; trusted
  repositories/refs only.
- Human approval is required for design/plan/finish/publish; no auto-merge, Jira Done/resolved,
  PR-review automation, auto-requeue, or auto-resume.
- In-flight tools, dialogs, commands, and subagents are never restored.
- Push/PR/merge side effects are never replayed automatically; auto-merge is not implemented.
- Single-node deployment has no built-in HA or multi-region failover; one Jira Cloud site is
  configured initially.
- GitHub-hosted job lifetime is bounded; the runner enforces a shorter deadline with reserve.
- Cross-run resume works only at safe `agent_settled` boundaries.
- Host operations: local paired backups and sanitized local alerts are active; encrypted off-host
  copy and real external alert delivery are owner-accepted **BLOCKED** interims until the
  2027-01-10 follow-up. See [Phase 5 verification](/verification/phase-5) and
  [backup, retention, and rotation](/deployment/backup-and-retention).

Read the full [threat model](/threat-model) for every boundary, threat case, and accepted risk.
