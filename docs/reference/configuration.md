---
title: Configuration
description: Control-plane, runner, and trusted workflow environment variables, defaults, and production requirements.
outline: deep
---

# Configuration

The control plane reads configuration strictly from environment variables and validates it at
startup. Diagnostics omit secrets, tokens, keys, and database URLs. Production fails closed when a
required security control is missing or unsafe.

## Control plane

### Server and database

| Variable | Default | Notes |
|---|---|---|
| `NODE_ENV` / `CONTROL_PLANE_ENV` | — | `production` in either enables fail-closed production validation. |
| `HOST` / `PORT` | `127.0.0.1` / `4320` | Compose binds `0.0.0.0:4320` on the private network. |
| `DATABASE_URL` | Required | `postgres://` or `postgresql://`; never logged. |
| `DATABASE_SSL` | `false` | `true` enables verified TLS to PostgreSQL. |
| `PUBLIC_URL` | Loopback default | Must be `https://` in production; no credentials, query, or fragment. |
| `WEB_DIR` | None | Built dashboard directory served same-origin with SPA fallback. |
| `COOKIE_SECURE` | Auto from `https://` | Must be `true` in production. |

### Operator sessions and GitHub OAuth

| Variable | Default | Notes |
|---|---|---|
| `SESSION_SECRET` | Required in production | 32–512 chars; encrypts the server-side OAuth token and hashes sessions/states. |
| `GITHUB_OAUTH_CLIENT_ID` / `GITHUB_OAUTH_CLIENT_SECRET` | Required in production | GitHub OAuth App or GitHub App user-authorization credentials. |
| `GITHUB_OAUTH_REDIRECT_URL` | `${PUBLIC_URL}/api/auth/github/callback` | Must share the `PUBLIC_URL` origin. |
| `GITHUB_OAUTH_SCOPE` | Empty | Optional classic OAuth scope; empty for GitHub App user authorization. |
| `GITHUB_OAUTH_BASE_URL` / `GITHUB_API_BASE_URL` | `https://github.com` / `https://api.github.com` | HTTPS required except loopback test fixtures. |
| `SESSION_TTL_MS` / `OAUTH_STATE_TTL_MS` | 12h / 10m | Browser session and single-use OAuth state lifetime. |
| `PERMISSION_CACHE_TTL_MS` | `60000` | Current-access cache; maximum `300000`. |
| `APPROVER_GITHUB_LOGINS` / `ADMIN_GITHUB_LOGINS` | Empty | Comma-separated explicit elevations; require current repository access. |

### GitHub App and runner OIDC

| Variable | Default | Notes |
|---|---|---|
| `GITHUB_APP_ID` / `GITHUB_APP_PRIVATE_KEY` | Required in production | Control-plane-only least-privilege App: Actions read/write for central dispatch/cancel, Contents read for target metadata/brokered checkout. Key PEM literal `\n` accepted. |
| `PUBLISHING_ENABLED` | `false` | Feature-disabled-by-default secure hosted PR publication. Production fails closed when enabled without complete Publisher App/allowlist/encrypted artifact config. |
| `GITHUB_PUBLISHER_APP_ID` / `GITHUB_PUBLISHER_APP_PRIVATE_KEY` | Required when `PUBLISHING_ENABLED=true` | Separate least-privilege Publisher App (must differ from dispatch App) installed only on exact allowlisted repositories; installation tokens request only `contents: write` + `pull_requests: write`. |
| `GITHUB_PUBLISHER_API_BASE_URL` | `GITHUB_API_BASE_URL`/GitHub default | Optional publisher GitHub API base URL override. |
| `PUBLISHER_CONCURRENCY` / `PUBLISHER_LEASE_MS` / `PUBLISHER_TIMEOUT_MS` / `PUBLISHER_MAX_ATTEMPTS` / `PUBLISHER_TEMP_DIR` | `1` / `60000` / `60000` / `5` / OS temp | Worker concurrency, DB lease, timeout, attempt bound and isolated workdir. Publisher API requests including bodies have an additional 15-second ceiling and a 2 MiB response limit. |
| `GITHUB_OIDC_AUDIENCE` | Required in production | Must match repository variable `CONTROL_PLANE_OIDC_AUDIENCE`. |
| `GITHUB_OIDC_ISSUER` / `GITHUB_OIDC_JWKS_URL` | GitHub Actions issuer/JWKS | HTTPS or loopback override. |
| `GITHUB_WORKFLOW_REPOSITORY` | Required in production | Exact `owner/name=immutable_numeric_id` central repository hosting `.github/workflows/superpowers-agent.yml` and runner source. Non-production defaults to the first allowlisted target with an ID. |
| `ALLOWED_REPOSITORIES` | Required in production | Exact comma-separated target `owner/name=immutable_numeric_id`; no wildcards or duplicates. Targets need no workflow/runner files. |
| `ALLOWED_WORKFLOW_REFS` | Required in production | Exact `refs/heads/<branch>` entries for the central trusted workflow; file is fixed. |
| `ALLOWED_MODELS` | `kimi-k3.1-pro` | Non-empty list of exact model IDs for dispatch, resume, and Jira, exposed through `/api/session`. Example: `opencode-go/kimi-k3.1-pro,opencode-go/deepseek-v4.1-flash,github-copilot/gemini-4-neon,github-copilot/gpt-6.3-astra`. Use explicit `provider/model` entries when `PI_AUTH_JSON` holds multiple providers. |
| `RUNNER_SESSION_TTL_MS` / `RUNNER_SESSION_RECONNECT_GRACE_MS` | 15m / 60s | Bound runner sessions and revocation grace. |

### Artifact store, retention, and dispatch limits

| Variable | Default | Notes |
|---|---|---|
| `ARTIFACT_STORE_DIR` | Required in production | Private encrypted local artifact directory. Compose uses `/var/lib/aac/artifacts`. |
| `ARTIFACT_ENCRYPTION_KEY` | Required in production | 32-byte base64 or 64-hex active AES-256-GCM key. |
| `ARTIFACT_ENCRYPTION_PREVIOUS_KEYS` | Empty | Comma-separated previous 32-byte keys for read-during-rotation. |
| `RUN_RETENTION_DAYS` / `AUDIT_RETENTION_DAYS` / `WORK_ITEM_RETENTION_DAYS` | `30` / `365` / `365` | Ended run/artifact retention, append-only audit retention, and Jira work-item/closed-dispatch-request retention (active work preserved; minimal issue/transition/run/publication linkage kept while raw run history may already be purged). |
| `DISPATCH_TIMEOUT_MS` | `600000` | Pending GitHub-dispatched run missing its runner → `failed/dispatch_timeout`; control-plane Jira queue waiting is not counted. |
| `MAX_RUNS_PER_REPOSITORY` / `MAX_DISPATCHES_PER_USER_PER_HOUR` | `3` / `10` | Dispatch concurrency and per-human-actor rate limits. |

### Jira Cloud intake and lifecycle sync (disabled by default)

Jira intake is feature-disabled unless `JIRA_ENABLED=true`; enabling requires complete valid HTTPS
site, webhook secret, service-account credential, Ready status identity, acceptance field mapping,
and exact project mappings. Lifecycle writes are additionally controlled by `JIRA_DRY_RUN` and
`JIRA_SYNC_MODE`; when sync is `enabled` (and in production) all sync target categories must be
configured with exact status names/ids and transition ids (or uniquely resolvable transitions).
Production fails closed on incomplete/insecure values. See the
[Jira setup guide](/deployment/jira-setup) and
[Jira software factory verification](/verification/jira-software-factory).

| Variable | Default | Notes |
|---|---|---|
| `JIRA_ENABLED` | `false` | Enables signed webhook/reconciliation intake; `JIRA_PROJECT_MAPPINGS` etc. are ignored while false. |
| `JIRA_SITE_KEY` / `JIRA_SITE_URL` | required when enabled | Bounded site identifier; HTTPS required for non-loopback Jira endpoints. |
| `JIRA_WEBHOOK_SECRET` | required when enabled | 16–512 char no-whitespace secret for `X-Hub-Signature: sha256=...` HMAC over raw bytes. |
| `JIRA_SERVICE_ACCOUNT_EMAIL` / `JIRA_API_TOKEN` / `JIRA_SERVICE_ACCOUNT_ACCOUNT_ID` | email/token required when enabled; account id optional | Dedicated Jira service account and API token: browse/read for intake; when `JIRA_SYNC_MODE=enabled`, grant only mapped-project issue transition + comment permissions (never administration/deletion; keep out of the Ready-transition group). Never logged/returned/audited. Account id is an optional fallback loop guard when `/myself` is unavailable. |
| `JIRA_READY_STATUS` / `JIRA_READY_STATUS_ID` | name required; id optional | Exact Ready status name and optional numeric Jira status id. |
| `JIRA_ALLOWED_ISSUE_TYPES` | `Task,Story,Bug` | Exact allowed issue type names. |
| `JIRA_ALLOWED_READY_ACTOR_ACCOUNT_IDS` | empty | Optional exact actor account-id allowlist; empty relies on Jira workflow group restriction (service account always ignored). |
| `JIRA_PROJECT_MAPPINGS` / `JIRA_ACCEPTANCE_CRITERIA_FIELD` | mappings required when enabled | Comma-separated `PROJECT=owner/name\|baseRef\|model\|executionMode\|acceptanceFieldId`; exact allowlisted target repository with immutable numeric id, exact target baseRef (independent of central `ALLOWED_WORKFLOW_REFS`), configured model, `inline`/`subagent`, Jira field id. `JIRA_ACCEPTANCE_CRITERIA_FIELD` can supply the field id as a fallback. Wildcards/duplicates/unknowns rejected. |
| `JIRA_MODEL_FIELD_ID` / `JIRA_EFFORT_FIELD_ID` | optional | Optional Jira custom field IDs (Select List or plain text) allowing tickets to select an exact allowlisted model from `ALLOWED_MODELS` and/or a Pi reasoning effort (`off`/`minimal`/`low`/`medium`/`high`/`xhigh`/`max`). Unset values fall back to the project mapping default; invalid or un-allowlisted values fail closed. |
| `JIRA_MAX_WEBHOOK_BYTES` / `JIRA_REQUEST_TIMEOUT_MS` / `JIRA_MAX_RESPONSE_BYTES` | `262144` / `10000` / `1048576` | Raw webhook body cap, Jira API timeout, and bounded Jira response body. |
| `JIRA_MAX_SUMMARY_CHARS` / `JIRA_MAX_DESCRIPTION_CHARS` / `JIRA_MAX_ACCEPTANCE_CRITERIA_CHARS` | `2000` / `6000` / `4000` | Bounded plain-text conversion limits; missing/oversized acceptance criteria or oversized objectives reject with typed outcomes. |
| `JIRA_MAX_QUEUE_DEPTH` / `JIRA_MAX_QUEUED_PER_PROJECT` / `JIRA_MAX_QUEUED_PER_REPOSITORY` | `100` / `25` / `25` | Queue bounds for accepted work items. |
| `JIRA_MAX_DISPATCHES_PER_HOUR` | `20` | Separate Jira machine-actor quota (`jira:<site_key>`), independent of human per-user quota. |
| `JIRA_SCHEDULER_CONCURRENCY` / `JIRA_SCHEDULER_LEASE_MS` / `JIRA_SCHEDULER_INTERVAL_MS` | `2` / `30000` / `1000` | Bounded worker concurrency, DB lease, worker poll interval. |
| `JIRA_RETRY_BASE_DELAY_MS` / `JIRA_RETRY_MAX_DELAY_MS` / `JIRA_MAX_DISPATCH_ATTEMPTS` / `JIRA_MAX_INTAKE_ATTEMPTS` | `1000` / `300000` / `20` / `5` | Bounded backoff/jitter and retry budgets; failures never auto-requeue after terminal state. |
| `JIRA_RECONCILE_INTERVAL_MS` / `JIRA_RECONCILE_LIMIT` | `60000` / `25` | Bounded Ready-JQL reconciliation and active-item withdrawal observation; automation-managed target statuses are not treated as human withdrawals. |
| `JIRA_DRY_RUN` | `false` | Validation-only intake mode: validates webhook/issue/mapping/objective and returns receipt outcome `dry_run_validated` with no work item, GitHub dispatch, publication, or Jira write; forces sync mode `dry_run`. |
| `JIRA_SYNC_MODE` | `disabled` | `disabled` (enqueue durable desired-state metadata but no writes), `dry_run` (simulate outbox operations with no Jira HTTP calls), or `enabled` (perform transitions/comments). Disabling sync never cancels active runs; persisted outbox metadata is retained. |
| `JIRA_SYNC_TARGETS` | required when sync enabled | Global comma-separated `category=StatusName[#statusId][@transitionId]` for `queued,in_progress,waiting_for_human,checkpointed,cancelled,failed,completed,in_review` (per-project `syncTargets` exists only in internal programmatic config input, not `JIRA_PROJECT_MAPPINGS` env syntax); actual transition ids are recommended, otherwise exactly one available transition to the target status is resolved. Production fails closed without complete targets. |
| `JIRA_SYNC_CONCURRENCY` / `JIRA_SYNC_LEASE_MS` / `JIRA_SYNC_INTERVAL_MS` | `2` / `30000` / `500` | Outbox worker concurrency, lease, and poll interval. The worker caps each batch at the pool size minus two (minimum one operation). |
| `JIRA_SYNC_MAX_ATTEMPTS` / `JIRA_SYNC_RETRY_BASE_DELAY_MS` / `JIRA_SYNC_RETRY_MAX_DELAY_MS` | `8` / `1000` / `300000` | Exponential backoff+jitter and retry ceiling; Jira `Retry-After` is honored up to a one-hour hard bound; permanent 400/401/403/404/422 and retry exhaustion become visible dead letters (admin durable retry via `POST /api/runs/:id/jira-sync/retry`). |

### Relay, history, and rate limits

| Variable | Default | Notes |
|---|---|---|
| `MAX_OPERATOR_MESSAGES_PER_WINDOW` / `MAX_RUNNER_FRAMES_PER_WINDOW` / `RATE_LIMIT_WINDOW_MS` | `120` / `300` / `1000` | Per-connection flood protection. |
| `MAX_EVENTS_PER_RUN` | `100000` | Persisted event limit; overflow closes the runner with `OVERLOADED`. |
| `RUN_PROJECTION_COMPACTION_ENABLED` | `false` production, `true` local/test | Write compact workflow projections only once the rollback image supports migration 10. Disabling does not undo patches. See [operations](/operations#durable-data-audit-and-recovery-behavior). |
| `HEARTBEAT_INTERVAL_MS` / `RUNNER_OFFLINE_TIMEOUT_MS` | `15000` / `300000` | Relay heartbeat and offline finalization. |
| `MAX_EVENT_BYTES` | `2097152` | Persisted event validation byte bound. |
| `DEFAULT_PAGE_LIMIT` / `MAX_PAGE_LIMIT` | `200` / `500` | Bounded history/run pagination. |
| `MAX_OPERATOR_BUFFER_BYTES` / `MAX_BUFFERED_OPERATOR_EVENTS` | `8388608` / `5000` | Slow/resume-buffering operator bounds (close 1013). |

### Development-only tokens

| Variable | Production | Notes |
|---|---|---|
| `CONTROL_PLANE_OPERATOR_TOKEN` | Forbidden | Non-production token login only; 16–512 chars, no whitespace. |
| `CONTROL_PLANE_RUNNER_TOKEN` | Forbidden | Non-production runner auth only. |

## Remote runner

The runner uses the [remote CLI flags and environment](/reference/cli#remote-flags-and-environment).
Key authentication variables:

- `CONTROL_PLANE_URL` — HTTPS control-plane base URL.
- `CONTROL_PLANE_OIDC_AUDIENCE` — audience for GitHub OIDC token requests.
- `ACTIONS_ID_TOKEN_REQUEST_URL` / `ACTIONS_ID_TOKEN_REQUEST_TOKEN` — provided by GitHub Actions
  when the job has `id-token: write`; must be supplied together.
- `RUNNER_OIDC_TOKEN` — static OIDC token for manual/tests; environment only.
- `CONTROL_PLANE_RUNNER_TOKEN` — non-production dev token; rejected by production.
- `RUN_*` identity, ref, SHA, workflow, model, mode, timeout, and artifact variables — see the
  [CLI table](/reference/cli#remote-flags-and-environment). `RUN_START_MODE`
  (`manual`/`automatic`, default `manual`) and `RUN_SUPERVISION_POLICY` (`legacy`/`factory_v1`,
  default `legacy`) are validated host metadata forwarded from the fixed workflow inputs; manual
  browser/Jira flows remain the default. `RUN_PUBLICATION_WAIT_TIMEOUT_MS` (or
  `--publication-wait-timeout-ms`, default `30000`) bounds the runner's wait for a verified
  publication receipt before `factory_v1` `push_pr` finalization. `RUN_FINISH_PUBLISH_ENABLED`
  remains a local/legacy opt-in; `factory_v1` hosted publication capability comes from control-plane
  policy.

Runner authentication secrets are never accepted as CLI flags or URLs.

## Trusted workflow repository configuration

Central `GITHUB_WORKFLOW_REPOSITORY` secret and variables:

| Name | Kind | Required | Purpose |
|---|---|---|---|
| `PI_AUTH_JSON` | Secret | Yes | [Host proxy credentials](/deployment/github-setup#repository-secret) for the selected provider. The sandbox receives a decoy in `auth.json`. |
| `CONTROL_PLANE_URL` | Variable | Yes | Control-plane HTTPS `PUBLIC_URL`. The sandbox can read only public health endpoints. |
| `SANDBOX_REGISTRY_HOSTS` | Variable | No | Up to eight exact public registry DNS names, comma-separated. Empty disables registry access. HTTPS GET/HEAD only, e.g. `registry.npmjs.org`. |
| `CONTROL_PLANE_OIDC_AUDIENCE` | Variable | Yes | Must equal control-plane `GITHUB_OIDC_AUDIENCE`. |
| `INACTIVITY_TIMEOUT_MS` | Variable | No | Workflow fallback: 30 minutes. Set `7200000` for a two-hour inactivity window on new jobs. An explicit dispatch timeout override takes precedence. |
| `RUN_AWAITING_HUMAN_TIMEOUT_MS` | Variable | No | Default 30 minutes; never auto-approves. |
| `RUN_DEADLINE_MS` | Variable | No | Default 325 minutes, below the 330-minute job timeout. |
| `checkout_nonce` | Workflow dispatch input | Control-plane dispatch | Deterministic one-time dispatch binding; required for the pre-agent broker call and never passed to Pi. |
| `target_repository_owner/name/id` | Workflow dispatch inputs | Control-plane dispatch | Exact allowlisted target checkout identity; target repositories need no console files. |
| `start_mode` / `supervision_policy` | Workflow dispatch inputs | Control-plane dispatch | `manual`/`automatic` (default `manual`) and `legacy`/`factory_v1` (default `legacy`); host bootstrap/completion policy metadata. |
| `resume_from_run_id` / `inactivity_timeout_ms` | Workflow dispatch inputs | Optional | Checkpointed source run UUID; optional bounded inactivity timeout override (60000–21600000). |

There is no production `CONTROL_PLANE_RUNNER_TOKEN` secret. The workflow pins actions, Node, pnpm,
Pi, and Superpowers and grants only `contents: read` and `id-token: write` for its own central
checkout. The separate target checkout uses a one-time control-plane-brokered installation token
limited to that target repository and `contents: read`; App keys are not workflow secrets. Publisher
App credentials and `PUBLISHING_ENABLED` belong only to the control plane, never workflow secrets.
`GET /api/runs/:id` exposes bounded `publication` metadata and `publication.receipt` for verified
PR evidence; agent-reported PR links remain `reported`/unverified (`source`, `verified` fields).

## Compose interpolation variables

`docker-compose.yml` uses these for interpolation in addition to `.env.production`:

- `POSTGRES_PASSWORD` — required, also constructs the container `DATABASE_URL`.
- `PUBLIC_URL` — required, overrides the env-file value for the container.
- `PUBLIC_DOMAIN` — required by Caddy/Compose interpolation.

Pass the same file for interpolation and container env: `--env-file .env.production`. On the
validated production host with the host-local proxy overlay, start explicitly with:
```bash
docker compose --env-file .env.production \
  -f docker-compose.yml -f docker-compose.proxy.yml \
  up -d --build postgres control-plane console-ingress
```
For the reference direct-TLS stack only on a dedicated host with ports 80/443 free:
`docker compose --env-file .env.production up -d --build postgres control-plane caddy`.
Never run an unqualified `docker compose up` on the shared-proxy production host; it would start
base Compose Caddy on ports 80/443. See [Operations runbook](/operations) and
[Production deployment](/deployment/production) for procedures.
