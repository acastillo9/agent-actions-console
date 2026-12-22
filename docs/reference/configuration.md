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
| `GITHUB_APP_ID` / `GITHUB_APP_PRIVATE_KEY` | Required in production | Least-privilege App for fixed workflow dispatch/cancel. PEM literal `\n` accepted. |
| `PUBLISHING_ENABLED` | `false` | Feature-disabled-by-default secure hosted PR publication. Production fails closed when enabled without complete Publisher App/allowlist/encrypted artifact config. |
| `GITHUB_PUBLISHER_APP_ID` / `GITHUB_PUBLISHER_APP_PRIVATE_KEY` | Required when `PUBLISHING_ENABLED=true` | Separate least-privilege Publisher App (must differ from dispatch App) installed only on exact allowlisted repositories; installation tokens request only `contents: write` + `pull_requests: write`. |
| `GITHUB_PUBLISHER_API_BASE_URL` | `GITHUB_API_BASE_URL`/GitHub default | Optional publisher GitHub API base URL override. |
| `PUBLISHER_CONCURRENCY` / `PUBLISHER_LEASE_MS` / `PUBLISHER_TIMEOUT_MS` / `PUBLISHER_MAX_ATTEMPTS` / `PUBLISHER_TEMP_DIR` | `1` / `60000` / `60000` / `5` / OS temp | Bounded single-node worker concurrency, DB lease, Git/API timeout, attempt bound, and isolated temporary workdir root. |
| `GITHUB_OIDC_AUDIENCE` | Required in production | Must match repository variable `CONTROL_PLANE_OIDC_AUDIENCE`. |
| `GITHUB_OIDC_ISSUER` / `GITHUB_OIDC_JWKS_URL` | GitHub Actions issuer/JWKS | HTTPS or loopback override. |
| `ALLOWED_REPOSITORIES` | Required in production | Exact comma-separated `owner/name=immutable_numeric_id`; no wildcards or duplicates. |
| `ALLOWED_WORKFLOW_REFS` | Required in production | Exact `refs/heads/<branch>` entries; the workflow file is fixed. |
| `ALLOWED_MODELS` | `kimi-k3.1-pro` | Must be non-empty in production; identifiers are bounded and validated. |
| `RUNNER_SESSION_TTL_MS` / `RUNNER_SESSION_RECONNECT_GRACE_MS` | 15m / 60s | Bound runner sessions and revocation grace. |

### Artifact store, retention, and dispatch limits

| Variable | Default | Notes |
|---|---|---|
| `ARTIFACT_STORE_DIR` | Required in production | Private encrypted local artifact directory. Compose uses `/var/lib/aac/artifacts`. |
| `ARTIFACT_ENCRYPTION_KEY` | Required in production | 32-byte base64 or 64-hex active AES-256-GCM key. |
| `ARTIFACT_ENCRYPTION_PREVIOUS_KEYS` | Empty | Comma-separated previous 32-byte keys for read-during-rotation. |
| `RUN_RETENTION_DAYS` / `AUDIT_RETENTION_DAYS` | `30` / `365` | Ended run/artifact and append-only audit retention. |
| `DISPATCH_TIMEOUT_MS` | `120000` | Pending browser dispatch timeout → `failed/dispatch_timeout`. |
| `MAX_RUNS_PER_REPOSITORY` / `MAX_DISPATCHES_PER_USER_PER_HOUR` | `3` / `10` | Dispatch concurrency and rate limits. |

### Relay, history, and rate limits

| Variable | Default | Notes |
|---|---|---|
| `MAX_OPERATOR_MESSAGES_PER_WINDOW` / `MAX_RUNNER_FRAMES_PER_WINDOW` / `RATE_LIMIT_WINDOW_MS` | `120` / `300` / `1000` | Per-connection flood protection. |
| `MAX_EVENTS_PER_RUN` | `100000` | Persisted event limit; overflow closes the runner with `OVERLOADED`. |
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

| Name | Kind | Required | Purpose |
|---|---|---|---|
| `PI_AUTH_JSON` | Secret | Yes | Pi provider auth JSON written to an ephemeral file with mode `0600`. |
| `CONTROL_PLANE_URL` | Variable | Yes | Control-plane HTTPS URL. |
| `CONTROL_PLANE_OIDC_AUDIENCE` | Variable | Yes | Must equal control-plane `GITHUB_OIDC_AUDIENCE`. |
| `INACTIVITY_TIMEOUT_MS` | Variable | No | Default 30 minutes. |
| `RUN_AWAITING_HUMAN_TIMEOUT_MS` | Variable | No | Default 30 minutes; never auto-approves. |
| `RUN_DEADLINE_MS` | Variable | No | Default 325 minutes, below the 330-minute job timeout. |
| `start_mode` / `supervision_policy` | Workflow dispatch inputs | No | Validated `manual`/`automatic` and `legacy`/`factory_v1`, defaulting to manual/legacy. |

There is no production `CONTROL_PLANE_RUNNER_TOKEN` secret. The workflow pins actions, Node, pnpm,
Pi, and Superpowers and grants only `contents: read` and `id-token: write`. Publisher App
credentials and `PUBLISHING_ENABLED` belong only to the control plane, never the workflow secrets.
`GET /api/runs/:id` exposes bounded `publication` metadata and `publication.receipt` for verified
PR evidence; agent-reported PR links remain `reported`/unverified (`source`, `verified` fields).

## Compose interpolation variables

`docker-compose.yml` uses these for interpolation in addition to `.env.production`:

- `POSTGRES_PASSWORD` — required, also constructs the container `DATABASE_URL`.
- `PUBLIC_URL` — required, overrides the env-file value for the container.
- `PUBLIC_DOMAIN` — required by Caddy.

Start with `docker compose --env-file .env.production up -d --build` so interpolation and the
container env file use the same values.

See [Operations runbook](/operations) and [Production deployment](/deployment/production) for
procedures.
