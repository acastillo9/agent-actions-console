---
title: Operations Runbook
description: Production deployment, configuration, remote runner mode, checkpoints, limits, recovery, and operational procedures.
outline: deep
---

# Operations — Phases 1–5

Phase 1 provides a loopback-only bridge for supervising Pi + Superpowers. Phase 2 adds a private
PostgreSQL-backed control plane and outbound runner relay for `workflow_dispatch` GitHub Actions
jobs. Phase 3 adds the Superpowers-aware dashboard, bounded safe artifact/diff/task/review/
verification views, workflow projections, and the companion Pi reporting/approval extension.
Phase 4 adds production authentication and hardening: GitHub OIDC runner identity, GitHub OAuth
operator sessions with per-repository roles, least-privilege GitHub App browser dispatch/cancel,
per-action authorization, append-only audit, centralized limits/redaction, content-free metrics,
30-day run/artifact and 365-day audit retention, an encrypted local artifact store, and safe-
boundary cross-run checkpoint/resume. Plans 3–4 add signed Jira intake and lifecycle synchronization
through a transactional PostgreSQL outbox, configured status/transition policy, bounded
metadata-only comments with deterministic markers, retry/dead-letter visibility and admin retry,
loop prevention, dry-run/staged rollout, and console sync visibility; only independently verified
GitHub publication receipts move issues to In Review (never auto-merge or Done). Phase 5 adds
scheduled paired backups, monitored retention, content-free operational monitoring, disposable
restore/key-rotation drills, and documented ownership, RPO/RTO, disable/rollback, and accepted
single-node limits. Encrypted off-host copy and real external alert delivery remain owner-accepted
**BLOCKED** interims (local paired backups and sanitized local alerts are active; follow-up target
2027-01-10). Production is a **containerized single-node** deployment behind TLS; shared Phase 2
tokens remain only for local/test mode and are rejected in production. See
[Jira software factory verification](/verification/jira-software-factory),
[Phase 5 production operations verification](/verification/phase-5), and the
[backup, retention, and rotation runbook](/deployment/backup-and-retention).
The owner decisions and threat model are in [threat-model.md](threat-model.md).

## Requirements

- Node.js 22.19+ (repo `.nvmrc`: 22.23.1). Pinned tooling (Vitest 5) supports Node 22/24/26+, not
  odd-numbered Node 25; use Node 22.23.1 for the gate.
- pnpm 11.5.3 via `corepack` / `packageManager`.
- PostgreSQL 18.7 for production/tests. Tests default to
  `postgres://127.0.0.1:5432/postgres` (override `TEST_DATABASE_URL`) and need permission to
  create/drop temporary databases. Backup-drill tests also use `pg_dump`/`pg_restore` from the
  PostgreSQL client tools.
- Pi CLI 1.12.0 for live use (`PI_BIN` or `pi` on `PATH`); the Actions workflow installs it into a
  pinned local prefix.
- A local model provider configured in Pi's normal config/auth for opt-in live calls. No secrets
  belong in this repository or committed files.
- Containers for the reference deployment: Docker Engine + Compose v2 (PostgreSQL 18.7 image,
  multi-stage Node 22.23.1 slim Alpine runtime image `< 300 MB` with prod-only dependencies, and
  pinned Caddy 2.10.2-alpine proxy). Production also needs a GitHub OAuth/App configuration and
  GitHub Actions repository variables.
- Install Playwright Chromium once for browser tests with
  `pnpm --filter @agent-actions-console/web exec playwright install chromium`.
  On Linux, set `AAC_TEST_SYSTEM_CHROMIUM=1` to run the docs and web tests with an existing
  `/usr/bin/chromium` instead. Leave it unset for Playwright's default browser in CI.

## Install and automated gate

Run with Node 22.23.1:

```bash
pnpm install
pnpm lint
pnpm typecheck
pnpm test
pnpm build
pnpm test:integration
pnpm --filter @agent-actions-console/web test:e2e
```

Full Phase 2/3/4 focused gate commands (PostgreSQL reachable):

```bash
pnpm --filter control-plane test
pnpm --filter runner-bridge test:remote
pnpm --filter runner-bridge test:superpowers
pnpm --filter pi-extension test
pnpm --filter control-plane test:security
pnpm --filter runner-bridge test:security
pnpm test:integration -- security
pnpm test:integration -- resume
pnpm --filter @agent-actions-console/web test:e2e
```

The root `pnpm test` includes protocol/bridge/remote/Superpowers/pi-extension/control-plane/web unit
tests and static workflow security checks. Integration tests run with real PostgreSQL and fake Pi
(`tests/fixtures/fake-pi.ts` + disposable target copies); Phase 4 security tests use generated
OIDC/App RSA keys and a local fake GitHub API server, never real credentials or paid model calls.
Playwright e2e requires ports 4317, 4318, 4319, and 4320 free. The pinned-Pi companion contract test in
`pnpm --filter pi-extension test` runs when Pi 1.12.0 is available and skips cleanly when absent.
`pnpm audit --prod` and production-equivalent empty-database migrations are part of the Phase 4
evidence in [verification/phase-4.md](verification/phase-4.md).

## Documentation site

The VitePress site is rooted at `docs/` and built independently from the production dashboard. It
uses Node 22.23.1 and the pinned root dev dependencies (`vitepress`, `vitepress-plugin-mermaid`,
`mermaid`).

```bash
pnpm docs:dev       # http://127.0.0.1:4322
pnpm docs:build     # static output in docs/.vitepress/dist, strict dead-link checks
pnpm docs:preview   # serve the built site on 127.0.0.1:4322
pnpm docs:test      # build + Playwright preview and dev-server smoke suites (port 4322 must be free)
pnpm docs:test:dev  # dev-server regression suite only
```

The site is rooted at `docs/index.md`. Reader guides live under `docs/guide/`, `docs/console/`,
`docs/deployment/`, `docs/reference/`, and `docs/development/`; the existing architecture,
operations, threat model, and Phase 1–5 / Plan 1–4 / production-readiness verification reports
remain canonical references and are linked from the navigation. Configuration, sidebar entries, branding, and Mermaid options live in
`docs/.vitepress/config.ts`; theme and brand CSS live in `docs/.vitepress/theme/`; static assets
live in `docs/public/`. `playwright.docs.config.ts` and `tests/docs/docs.spec.ts` cover landing
content, navigation, local search, Mermaid rendering, mobile navigation, dark mode, not-found
behavior, and internal links on the built preview. `playwright.docs-dev.config.ts` and
`tests/docs/dev/dev-server.spec.ts` start the real `docs:dev` server and fail on uncaught client or
console errors, catching Vite dev-only dependency interop issues. `pnpm typecheck` also checks
`docs/tsconfig.json`. No documentation check requires PostgreSQL, GitHub credentials, or paid model
calls.

## Production deployment (containerized single-node)

Reference files: `Dockerfile`, `docker-compose.yml`, `deploy/Caddyfile`,
`deploy/docker-compose.proxy.example.yml`, `deploy/Caddyfile.ingress`,
`deploy/cloudflare-tunnel.example.yml`, `deploy/env.production.example`,
`deploy/ops.env.example`, `deploy/systemd/user/agent-actions-console-*.{service,timer}`, and
`scripts/ops/*`.

The validated single-node topology has two variants. The **reference direct-TLS** variant runs the
base Compose `caddy` service on host ports 80/443 and is only for a dedicated host with those ports
free. The **selected production topology** runs Cloudflare Tunnel → loopback-only `console-ingress`
Caddy container (`127.0.0.1:4330` → `control-plane:4320`); base Compose `caddy` is **not** started.
Never run an unqualified `docker compose up` on the production host or start base Compose Caddy on
ports 80/443 (see [Selected production topology](#selected-production-topology) and the sanitized
templates in `deploy/`).

1. **Prepare secrets/config privately.** Copy `deploy/env.production.example` to `.env.production`
   (git-ignored; never commit), fill random high-entropy secrets, and keep the file mode `0600`.
   Pass the same file to Compose with `--env-file .env.production` for interpolation; do not export
   secrets into shell history. Production starts with `NODE_ENV=production`; config validation fails
   closed if any shared Phase 2 token is present, `PUBLIC_URL` is not `https://`, `COOKIE_SECURE` is
   disabled, GitHub OAuth/OIDC/App, exact repository allowlist/id, workflow-ref policy,
   `SESSION_SECRET`, artifact store path/key, or GitHub endpoints are missing/invalid; publishing
   and Jira sync configuration also fail closed when enabled incompletely.
2. **Configure GitHub OAuth/App/OIDC.** See “GitHub production configuration” below. The control
   plane container only needs outbound HTTPS to GitHub APIs over the internal/network path; the
   runner connects outbound to `PUBLIC_URL` through the selected ingress. Jira webhook ingress and
   optional hosted Publisher configuration are documented in [Jira setup](/deployment/jira-setup)
   and [GitHub setup](/deployment/github-setup).
3. **Start the single-node stack.** On the selected production host with the host-local proxy
   overlay (`docker-compose.proxy.yml`, adapted from `deploy/docker-compose.proxy.example.yml`):
   ```bash
   docker compose --env-file .env.production \
     -f docker-compose.yml -f docker-compose.proxy.yml \
     up -d --build postgres control-plane console-ingress
   docker compose --env-file .env.production \
     -f docker-compose.yml -f docker-compose.proxy.yml ps
   ```
   For the reference direct-TLS variant on a dedicated host only (ports 80/443 free):
   ```bash
   docker compose --env-file .env.production up -d --build postgres control-plane caddy
   docker compose --env-file .env.production ps
   ```
   Compose runs one control-plane container (non-root, read-only root filesystem, dropped
   capabilities, tmpfs `/tmp`, private artifact volume `/var/lib/aac/artifacts`), PostgreSQL 18.7
   with a persistent volume/healthcheck, and either `console-ingress` (loopback-only security-header
   Caddy behind Cloudflare Tunnel) or reference `caddy` (direct HTTPS/WSS on 80/443). The app port
   is not published publicly.
4. **Verify liveness/readiness/TLS.** `GET https://<domain>/healthz` returns protocol metadata and
   safe public rollout flags with no secrets; `/readyz` checks PostgreSQL. Operator run/artifact/
   WebSocket/audit/metrics routes require a GitHub-authenticated operator session; `/api/session`
   is auth-mode discovery and the Jira webhook is HMAC-authenticated. Do not bypass ingress or
   publish shared tokens or database/metrics/audit ports.
5. **Allow only trusted workflow/target repositories/refs.** The central workflow builds trusted
   console source first, brokers a one-time read-only target token, then runs Pi in a Linux sandbox
   with access to the selected model via the host proxy. Configure `GITHUB_WORKFLOW_REPOSITORY`,
   exact target allowlist, and allowed central workflow refs deliberately. Target repositories need
   no console files.

### Production control-plane configuration

Configuration is strict environment-only; startup diagnostics (`describeConfig`) omit secrets,
tokens, keys, and database URLs.

| Variable | Default | Notes |
|---|---|---|
| `NODE_ENV` / `CONTROL_PLANE_ENV` | — | `production` enables fail-closed production validation |
| `HOST` / `PORT` | `127.0.0.1` / `4320` | Inside Compose `0.0.0.0:4320` on private network |
| `DATABASE_URL` | required | `postgres://`/`postgresql://`; never logged; Compose sets it |
| `DATABASE_SSL` | `false` | `true` enables verified TLS to PostgreSQL |
| `PUBLIC_URL` | loopback default | Must be `https://` in production; no credentials/query/fragment |
| `WEB_DIR` | none | Built `apps/web/dist` served same-origin with SPA fallback |
| `SESSION_SECRET` | required production | 32–512 chars; encrypts OAuth token at rest and hashes sessions/states |
| `GITHUB_OAUTH_CLIENT_ID` / `GITHUB_OAUTH_CLIENT_SECRET` | required production | GitHub OAuth/App user-authorization credentials |
| `GITHUB_OAUTH_REDIRECT_URL` | `${PUBLIC_URL}/api/auth/github/callback` | Must be same origin as `PUBLIC_URL` |
| `GITHUB_OAUTH_SCOPE` | empty | Optional classic OAuth app scope; use `read:user repo` for private repo permission checks if needed; empty for GitHub App user authorization |
| `GITHUB_OAUTH_BASE_URL` / `GITHUB_API_BASE_URL` | `https://github.com` / `https://api.github.com` | HTTPS required except loopback test fixtures |
| `GITHUB_OIDC_AUDIENCE` | required production | Control-plane-specific audience also set on workflow variable |
| `GITHUB_OIDC_ISSUER` / `GITHUB_OIDC_JWKS_URL` | GitHub Actions issuer/JWKS | HTTPS/loopback override |
| `GITHUB_APP_ID` / `GITHUB_APP_PRIVATE_KEY` | required production | Least-privilege App for fixed workflow dispatch/cancel; PEM with `\n` escapes accepted |
| `PUBLISHING_ENABLED` | `false` | Feature-disabled-by-default secure hosted PR publication; production fails closed when enabled without complete Publisher App/allowlist/artifact config |
| `GITHUB_PUBLISHER_APP_ID` / `GITHUB_PUBLISHER_APP_PRIVATE_KEY` | required when publishing enabled | Separate least-privilege Publisher App (distinct from dispatch App) installed only on exact allowlisted repositories; repository-scoped tokens request only `contents: write` + `pull_requests: write`; PEM `\n` escapes accepted |
| `GITHUB_PUBLISHER_API_BASE_URL` | `GITHUB_API_BASE_URL`/GitHub default | Optional publisher API endpoint override (HTTPS except loopback fixtures) |
| `PUBLISHER_CONCURRENCY` / `PUBLISHER_LEASE_MS` / `PUBLISHER_TIMEOUT_MS` / `PUBLISHER_MAX_ATTEMPTS` | `1` / `60000` / `60000` / `5` | Worker concurrency, DB lease, timeout and write attempts. GitHub API requests including response bodies are also capped at 15 seconds and 2 MiB each. |
| `PUBLISHER_TEMP_DIR` | OS temp dir | Isolated per-attempt publisher Git workdirs (bounded/cleaned; crash orphans require operator cleanup) |
| `JIRA_ENABLED` | `false` | Feature-disabled-by-default signed Jira Cloud intake; production fails closed when enabled with incomplete/insecure config |
| `JIRA_SITE_KEY` / `JIRA_SITE_URL` | required when enabled | Site identifier and base URL (HTTPS required for non-loopback) |
| `JIRA_WEBHOOK_SECRET` | required when enabled | HMAC-SHA256 webhook secret (`X-Hub-Signature: sha256=...` over raw bytes); never logged |
| `JIRA_SERVICE_ACCOUNT_EMAIL` / `JIRA_API_TOKEN` | required when enabled | Dedicated Jira service account and API token: browse/read for intake; when `JIRA_SYNC_MODE=enabled`, grant only mapped-project issue transition + comment permissions (never admin/delete; keep out of the Ready-transition group). Never logged/returned/audited |
| `JIRA_SERVICE_ACCOUNT_ACCOUNT_ID` | empty | Optional fallback service-account account id for loop prevention when `/myself` is unavailable |
| `JIRA_READY_STATUS` / `JIRA_READY_STATUS_ID` | required/optional | Exact Ready status name and optional numeric status id |
| `JIRA_ALLOWED_ISSUE_TYPES` / `JIRA_ALLOWED_READY_ACTOR_ACCOUNT_IDS` | `Task,Story,Bug` / empty | Allowed issue types and optional exact actor account-id allowlist (service account always ignored) |
| `JIRA_ACCEPTANCE_CRITERIA_FIELD` | optional fallback | Global acceptance-criteria Jira field id used when a mapping omits its per-project field id |
| `JIRA_PROJECT_MAPPINGS` | required when enabled | Exact comma-separated `PROJECT=owner/name\|baseRef\|model\|executionMode\|acceptanceFieldId`; allowlisted immutable target repository id + exact target baseRef (independent of central workflow refs) + configured model + `automatic + factory_v1` |
| `JIRA_MODEL_FIELD_ID` / `JIRA_EFFORT_FIELD_ID` | optional | Optional Jira custom field IDs (Select List or text) for per-ticket model/effort overrides, strictly validated fail-closed against `ALLOWED_MODELS` and Pi thinking levels; unset falls back to project mapping default |
| `JIRA_MAX_WEBHOOK_BYTES` / `JIRA_REQUEST_TIMEOUT_MS` / `JIRA_MAX_RESPONSE_BYTES` | `262144` / `10000` / `1048576` | Bounded raw webhook body, Jira API timeout, and response size |
| `JIRA_MAX_SUMMARY_CHARS` / `JIRA_MAX_DESCRIPTION_CHARS` / `JIRA_MAX_ACCEPTANCE_CRITERIA_CHARS` | `2000` / `6000` / `4000` | Bounded content conversion; missing/oversized acceptance criteria or oversized objective reject with typed outcomes |
| `JIRA_INCLUDE_COMMENTS` / `JIRA_INCLUDE_PARENT_EPIC` | `false` / `false` | Opt-in inclusion of recent human Jira comments (excluding `aac-sync-*` automation and service-account comments) and parent Epic key+summary inside untrusted objective framing |
| `JIRA_MAX_COMMENTS_COUNT` / `JIRA_MAX_COMMENT_CHARS` / `JIRA_MAX_TOTAL_COMMENTS_CHARS` / `JIRA_MAX_PARENT_SUMMARY_CHARS` | `5` / `600` / `2000` / `300` | Strict count and character bounds for opt-in Jira comment and parent Epic intake context |
| `JIRA_MAX_QUEUE_DEPTH` / `JIRA_MAX_QUEUED_PER_PROJECT` / `JIRA_MAX_QUEUED_PER_REPOSITORY` | `100` / `25` / `25` | Bounded work-item queue limits |
| `JIRA_MAX_DISPATCHES_PER_HOUR` | `20` | Separate Jira machine-actor (`jira:<site_key>`) dispatch quota |
| `JIRA_SCHEDULER_CONCURRENCY` / `JIRA_SCHEDULER_LEASE_MS` / `JIRA_SCHEDULER_INTERVAL_MS` | `2` / `30000` / `1000` | Bounded scheduler worker concurrency, DB lease, poll interval |
| `JIRA_RETRY_BASE_DELAY_MS` / `JIRA_RETRY_MAX_DELAY_MS` / `JIRA_MAX_DISPATCH_ATTEMPTS` / `JIRA_MAX_INTAKE_ATTEMPTS` | `1000` / `300000` / `20` / `5` | Bounded backoff/jitter and retry budgets; terminal failures never auto-requeue |
| `JIRA_RECONCILE_INTERVAL_MS` / `JIRA_RECONCILE_LIMIT` | `60000` / `25` | Bounded Ready-JQL/active-item reconciliation; automation-managed sync statuses are not treated as human withdrawals |
| `JIRA_DRY_RUN` | `false` | Validation-only intake dry-run (no work item, GitHub dispatch, publication, or Jira write); forces sync mode `dry_run` |
| `JIRA_SYNC_MODE` | `disabled` | Staged outbox delivery: `disabled` (no writes; metadata retained), `dry_run` (simulate, no Jira calls), `enabled` (write transitions/comments) |
| `JIRA_SYNC_TARGETS` | required when sync enabled | `category=StatusName[#statusId][@transitionId]` for all eight categories (`queued,in_progress,waiting_for_human,checkpointed,cancelled,failed,completed,in_review`); exact transition ids recommended, unique transition resolution allowed; production fails closed when incomplete |
| `JIRA_SYNC_CONCURRENCY` / `JIRA_SYNC_LEASE_MS` / `JIRA_SYNC_INTERVAL_MS` | `2` / `30000` / `500` | Outbox concurrency, DB lease, poll interval. Each batch leaves two shared pool connections for runner and operator traffic (at most 8 operations with the default 10 connections). |
| `JIRA_SYNC_MAX_ATTEMPTS` / `JIRA_SYNC_RETRY_BASE_DELAY_MS` / `JIRA_SYNC_RETRY_MAX_DELAY_MS` | `8` / `1000` / `300000` | Backoff+jitter and retry ceiling; honors Jira `Retry-After` (hard one-hour bound); permanent/error-exhausted operations become visible dead letters |
| `WORK_ITEM_RETENTION_DAYS` | `365` | Inactive Jira work-item/closed dispatch-request retention after raw run history may be purged; active work preserved |
| `GITHUB_WORKFLOW_REPOSITORY` | required production | Exact `owner/name=immutable_numeric_id` central repository hosting `.github/workflows/superpowers-agent.yml` and runner source; non-production falls back to the first allowlisted repository with an id |
| `ALLOWED_REPOSITORIES` | required production | Exact comma-separated target `owner/name=immutable_numeric_id`; no wildcards/duplicates; fail-closed empty; targets need no workflow/runner source |
| `ALLOWED_WORKFLOW_REFS` | required production | Exact `refs/heads/<branch>` entries for the central workflow; only its `.github/workflows/superpowers-agent.yml` may dispatch |
| `ALLOWED_MODELS` | `kimi-k3.1-pro` | Exact model identifiers for dispatch, resume, and Jira, supplied to the UI (for example `opencode-go/kimi-k3.1-pro,opencode-go/deepseek-v4.1-flash,github-copilot/gemini-4-neon,github-copilot/gpt-6.3-astra`; use explicit `provider/model` entries when `PI_AUTH_JSON` holds multiple providers) |
| `APPROVER_GITHUB_LOGINS` / `ADMIN_GITHUB_LOGINS` | empty | Optional comma-separated logins elevated to approver/admin only while repository access remains current |
| `ARTIFACT_STORE_DIR` | required production | Private encrypted local artifact directory (Compose `/var/lib/aac/artifacts`) |
| `ARTIFACT_ENCRYPTION_KEY` | required production | 32-byte base64 or 64-hex AES-256-GCM active key |
| `ARTIFACT_ENCRYPTION_PREVIOUS_KEYS` | empty | Comma-separated previous 32-byte keys for read-during-rotation |
| `RUN_RETENTION_DAYS` / `AUDIT_RETENTION_DAYS` / `WORK_ITEM_RETENTION_DAYS` | `30` / `365` / `365` | Ended runs/events/commands/checkpoints/artifact blobs; append-only audit metadata; inactive Jira work items/closed dispatch requests (active preserved) |
| `PERMISSION_CACHE_TTL_MS` | `60000` | Removed repository access denied within bound; max `300000` |
| `SESSION_TTL_MS` / `OAUTH_STATE_TTL_MS` | 12h / 10m | Browser session and single-use OAuth state lifetimes |
| `RUNNER_SESSION_TTL_MS` / `RUNNER_SESSION_RECONNECT_GRACE_MS` | 15m / 60s | Short-lived OIDC-exchanged runner sessions and finalization revocation grace; runner HTTP calls (publication candidate/bundle/failure, checkpoints) refresh via one bounded reconnect/OIDC rotation and retry on HTTP 401 |
| `DISPATCH_TIMEOUT_MS` | `600000` | Pending GitHub-dispatched run missing its runner -> `failed/dispatch_timeout`; control-plane Jira queue wait is not counted |
| `MAX_RUNS_PER_REPOSITORY` / `MAX_DISPATCHES_PER_USER_PER_HOUR` | `3` / `10` | Dispatch concurrency/rate limits |
| `MAX_OPERATOR_MESSAGES_PER_WINDOW` / `MAX_RUNNER_FRAMES_PER_WINDOW` / `RATE_LIMIT_WINDOW_MS` | `120` / `300` / `1000` | Per-connection flood protection |
| `MAX_EVENTS_PER_RUN` | `100000` | Persisted event limit; overflow closes runner with `OVERLOADED` |
| `RUN_PROJECTION_COMPACTION_ENABLED` | `false` production, `true` local/test | Write one-hop projection patches; readers always expand them. See rollout below. |
| `HEARTBEAT_INTERVAL_MS` / `RUNNER_OFFLINE_TIMEOUT_MS` | `15000` / `300000` | Relay heartbeat/half-open/offline finalization |
| `MAX_EVENT_BYTES` | `2097152` | Persisted event validation byte bound |
| `DEFAULT_PAGE_LIMIT` / `MAX_PAGE_LIMIT` | `200` / `500` | Bounded history pagination |
| `MAX_OPERATOR_BUFFER_BYTES` / `MAX_BUFFERED_OPERATOR_EVENTS` | `8388608` / `5000` | Slow/resume-buffering operator bounds (close 1013) |
| `COOKIE_SECURE` | auto from `https://`; must be true production | Force Secure session cookie |
| `CONTROL_PLANE_OPERATOR_TOKEN` / `CONTROL_PLANE_RUNNER_TOKEN` | forbidden production | Phase 2 local/test dev tokens only; presence in production is a startup error |

### GitHub production configuration

- **OAuth/operator identity:** Create/authorize a GitHub OAuth app or GitHub App user authorization
  with redirect URL `https://<domain>/api/auth/github/callback`. On login the control plane exchanges
  the code server-side, verifies the user, requires access to at least one allowlisted repository
  with matching immutable repository id, stores the OAuth token encrypted server-side for bounded
  permission re-checks, and issues an `HttpOnly; SameSite=Strict; Secure` opaque session cookie.
  Logout/rotation/expiry revoke sessions. Repository permissions are re-checked with cache TTL;
  explicit approver/admin lists only elevate users with current repository access.
- **Runner GitHub OIDC:** Set central repository variable `CONTROL_PLANE_OIDC_AUDIENCE` to the same
  value as production `GITHUB_OIDC_AUDIENCE`. The trusted central workflow requests a token via
  `id-token: write` and GitHub's request environment; no static runner token secret exists. The
  control plane verifies JWKS signature/issuer/audience/expiry/not-before, replay (`jti`), central
  `GITHUB_WORKFLOW_REPOSITORY` owner/name/immutable id, workflow_dispatch event, allowlisted ref,
  reviewed workflow identity, run id/attempt and workflow SHA binding; `subject` accepts both
  legacy `repo:owner/name:ref:...` and immutable-ID `repo:owner@ownerId/name@repoId:ref:...`
  formats. Valid OIDC is exchanged for a short-lived bound runner session token; reconnect uses
  that token (with one fresh OIDC refresh on 401); runner-session-authenticated HTTP calls
  (publication candidate/bundle/failure and checkpoints) also refresh/reconnect once with a fresh
  OIDC/session and retry on HTTP 401 instead of failing silently after the 15-minute TTL. Session
  tokens are revoked on finalization with bounded grace. OIDC/session tokens never enter history/audit/browser responses. Cross-repository
  target registration additionally requires a recorded one-time checkout grant matching the target,
  ref, run, and workflow attempt.
- **GitHub App (central dispatch, target metadata/checkout, cancel):** Configure a GitHub App
  installed on the central workflow repository and exact allowlisted targets with least privilege:
  `Actions: Read and write` for central dispatch/cancel and `Contents: Read-only` for private
  target metadata/checkout. Never grant contents write, pull-request write, or use a broad PAT.
  Set `GITHUB_APP_ID` + `GITHUB_APP_PRIVATE_KEY` only in control-plane env. The
  control plane signs a short-lived App JWT, resolves each repository installation, caches tokens
  by installation/repository scope/permissions, verifies target metadata (exact owner/name/id,
  rejects forks), and dispatches/cancels only in `GITHUB_WORKFLOW_REPOSITORY` with validated inputs
  plus `control_plane_run_id` and `checkout_nonce`. A pre-agent runner broker endpoint validates
  central OIDC, pending run, one-time nonce, target identity, and workflow attempt, then returns a
  single-use target-scoped `contents:read` installation token for separate target checkout. Tokens
  are never persisted/logged/audited or passed to Pi. Duplicate idempotency keys dispatch at most
  once; queued control-plane work is not timed out, and GitHub-dispatched runs missing their runner
  time out after `DISPATCH_TIMEOUT_MS` (default 600000). Cancellation is admin-only, audited,
  addressed to the persisted central workflow repository, and distinct from RPC `abort`.
- **Publisher App (hosted GitHub PR publication, optional/disabled by default):** Configure a
  *separate* GitHub App installed only on exact allowlisted repositories with repository permissions
  `contents: write` + `pull-requests: write` (and metadata read; no Actions/Admin/Checks write). Set
  `PUBLISHING_ENABLED=true`, `GITHUB_PUBLISHER_APP_ID`, `GITHUB_PUBLISHER_APP_PRIVATE_KEY`, plus
  the existing encrypted artifact store/key and exact `ALLOWED_REPOSITORIES=owner/name=id`
  allowlist. Production rejects enabling without complete Publisher App/allowlist/artifact config
  or when publisher app id equals dispatch `GITHUB_APP_ID`. The agent Actions workflow remains
  read-only; only the fixed control-plane publisher pushes a deterministic feature ref and
  creates/reuses one PR after candidate-bound one-shot human approval, then independently GETs and
  persists a verified receipt. Never grant the agent job publisher credentials, `contents: write`,
  `pull-requests: write`, `GH_TOKEN`, or agent-side push/PR commands. Default-deny changes to
  `.github/workflows/**` require manual handling; never auto-merge or modify branch protections.

### Backups, restore, retention, and key/credential rotation

- **Backup:** `scripts/ops/backup.sh [dir]` requires Compose variables (or the host
  `.env.production`) and atomically writes `database.dump` (`pg_dump -Fc`), `artifacts.tgz`
  (encrypted artifact volume), and `manifest.txt` with SHA-256 hashes/counts, mode `0600` inside a
  `0700` directory; `scripts/ops/verify-backup.sh` verifies modes/hashes/dump/archive readability.
  The scheduled production job is the single systemd user timer
  `agent-actions-console-backup.timer` (daily `03:30` UTC; see
  [backup, retention, and rotation](/deployment/backup-and-retention)). The encrypted artifact
  blobs still require the external secret-manager key ring. `scripts/ops/offhost-copy.sh` supports
  GPG AES-256 client-side encrypted off-host backup copy, remote `.sha256` manifest/checksum
  verification, and scoped remote retention over either **S3-compatible object storage**
  (`AAC_OFFHOST_BACKEND=s3`, e.g., Cloudflare R2 or Backblaze B2 via zero-dependency
  `scripts/ops/s3-sigv4.py` with mode-`0600` `AAC_OFFHOST_S3_CREDENTIALS_FILE`) or **SSH**
  (`AAC_OFFHOST_BACKEND=ssh`), disabled by default (`AAC_OFFHOST_ENABLED=false`) until configured
  in host `ops.env`.
- **Restore:** Validation and drills use `scripts/ops/restore-drill.sh [backup-dir]`—or
  `scripts/ops/restore-drill.sh --from-offhost [generation]` (via `scripts/ops/offhost-fetch.sh`)
  to fetch, SHA-256-verify, GPG-decrypt, and safely extract an encrypted off-host archive—on
  isolated disposable resources (separate project/volumes/loopback port, sanitized disposable
  Compose file without `.env.production`, separate DB/session credentials, dummy GitHub keys with
  dead loopback endpoints, Jira/publishing disabled, original artifact key ring only for
  decryption, guaranteed temp cleanup), measuring restore-to-ready and validating schema counts,
  auth denials, artifact decryption, disposable key rotation, cleanup, and production unchanged.
  Production `scripts/ops/restore.sh <backup-dir>` is guarded by `RESTORE_LIVE_CONFIRM=YES` and an
  explicit approved maintenance plan, uses the host proxy overlay/`console-ingress` when present
  (never starting base Compose Caddy on ports 80/443), stops only console services, restores
  PostgreSQL/artifact volume, and restarts only console services. Verify `/readyz`, repository
  authorization, run history, checkpoint metadata/artifact decryption, and audit rows before
  admitting operators. Never restore over production without separate approval.
- **Retention cleanup:** Scheduled daily by `scripts/ops/scheduled-retention.sh` via the single
  systemd user timer `agent-actions-console-retention.timer` (`04:30` UTC) with bounded timeout,
  JSON/cutoff validation, successful `retention_cleanup` audit-row check, append-only audit trigger
  update-denial check, active-run/work-item preservation, and failure alerting. Manual run:
  `node apps/control-plane/dist/cli.js --retention-cleanup` in the control plane
  environment/container. It deletes ended runs,
  events, commands, checkpoint rows, publication request/artifact/receipt metadata (cascading with
  the run), and encrypted artifact blobs (checkpoint + `publications/<requestId>/candidate.bundle`)
  older than `RUN_RETENTION_DAYS` (default 30; active runs with no `ended_at` are never deleted),
  deletes processed Jira receipts after run retention, clears terminal Jira outbox payloads after
  run retention while preserving dedupe key/payload hash/external transition or comment metadata,
  deletes inactive Jira work items, their sync state, and closed dispatch requests older than
  `WORK_ITEM_RETENTION_DAYS` (default 365; active work is never deleted, and minimal issue/
  transition/run/verified-publication linkage remains during that documented window), purges audit
  rows older than `AUDIT_RETENTION_DAYS` (default 365), prunes expired operator/runner
  sessions/OAuth states/OIDC replay rows, writes a content-free `retention_cleanup` audit summary,
  and prints JSON counts. Work items clear temporary objective text after run linkage so raw issue
  content follows run retention; Plan 4 outbox/sync uses retained work-item/publication linkage as
  the anti-duplicate/outbound reference until broad work-item retention removes it. Publisher temp workdirs are removed after each attempt; check
  `PUBLISHER_TEMP_DIR` for crash orphans if the control plane was killed mid-attempt.
  GitHub Actions artifact uploads retain the existing separate 7-day retention.
- **Artifact key rotation:** Generate a new 32-byte key, set `ARTIFACT_ENCRYPTION_KEY` to it and
  move the old key into `ARTIFACT_ENCRYPTION_PREVIOUS_KEYS` (comma-separated), restart the control
  plane, and keep prior keys available while old checkpoints within retention remain readable.
  New writes use the new active key; reads try the key id in the encrypted header. Remove retired
  keys only after old checkpoints have expired/deleted. Tampered blobs fail GCM authentication.
- **Credential/session revocation:** Suspected operator session compromise -> revoke the session
  row/log out affected user, rotate GitHub OAuth client secret if needed, and restart; active
  WebSocket commands also fail closed when repository permission is removed within the cache
  bound/on re-check. Suspected runner compromise -> finalization/offline/cancel revokes bound runner
  sessions; rotate the workflow environment/OIDC audience if policy changes. Suspected model or
  GitHub App credential compromise -> rotate `PI_AUTH_JSON`/App private key/OAuth secret in
  secrets storage, update repo/App settings, redeploy, and audit access. Also rotate Publisher App,
  Jira webhook/API token, and off-host SSH/passphrase credentials using the table in
  [backup, retention, and rotation](/deployment/backup-and-retention#credential-and-session-revocation).
  Disposable drill evidence covers session revocation, PostgreSQL restore, artifact decryption,
  and key-rotation read/write behavior. Never rotate production credentials or remove old keys as
  part of a drill; require a separate explicit maintenance plan.

## Phase 5 production operations, monitoring, and rollback

### Selected production topology

```
Internet HTTPS/WSS
  -> Cloudflare edge TLS
  -> Cloudflare Tunnel "vps-console" (console.acastillo.dev -> http://127.0.0.1:4330)
  -> console-ingress Caddy container (loopback 127.0.0.1:4330 -> 8080; security headers;
     read_only, cap_drop ALL, no-new-privileges)
  -> control-plane:4320 on private Compose network (127.0.0.1:4320 direct listener)
  -> PostgreSQL 18.7 private network/volume + encrypted artifact volume
```

The repository base Compose `caddy` service is **not** started; no competing Caddy binds host
ports 80/443. Unrelated host applications (`budget-api`, its `caddy`/`nginx`, networks/volumes)
must remain untouched. Host-local overlay/details are recorded in
`/opt/agent-actions-console/.local/console-ingress/README.md`; sanitized recovery templates are
versioned at `deploy/docker-compose.proxy.example.yml`, `deploy/Caddyfile.ingress`, and
`deploy/cloudflare-tunnel.example.yml` (no secrets). PostgreSQL is not published on a host port.

### Release/update and rollback (console-owned services only)

**Automated path (`.github/workflows/deploy.yml` + `scripts/ops/deploy.sh`):** Merges to `main`
(after PR verification in `.github/workflows/ci.yml` and `main` branch-protection checks) re-run
the full `.github/workflows/verify.yml` gate, build and push the multi-stage slim `control-plane`
OCI image to GHCR (`ghcr.io/acastillo9/agent-actions-console-control-plane:sha-<40-hex-sha>` with
`org.opencontainers.image.revision`), and trigger the VPS forced-command SSH wrapper
(`/home/acastillo/.local/bin/aac-deploy-trigger`, installed from `scripts/ops/deploy-trigger.sh`)
using credentials isolated in the `main`-only GitHub `production` environment (`DEPLOY_HOST`,
`DEPLOY_USER`, `DEPLOY_SSH_KEY`, `DEPLOY_KNOWN_HOSTS`). `scripts/ops/deploy.sh` executes steps 1–5
below atomically: it pulls the SHA-pinned GHCR image and verifies `org.opencontainers.image.revision`
(default `AAC_DEPLOY_IMAGE_SOURCE=auto` falls back to a local multi-stage build if the registry
image is unavailable; set `registry` to require pull-only), drains active publication leases before
recreating only `control-plane` (`--no-build`), verifies Docker health + loopback/public health and
auth denial, rolls back automatically on failure (without modifying the database), refreshes
`baseline.env`, runs `monitor.sh`, keeps the latest 5 auto-created `rollback-*` tags while pruning
legacy rollback/registry tags, and runs `docker image prune -f` plus bounded BuildKit cache pruning
(`AAC_DEPLOY_BUILDER_CACHE_KEEP_STORAGE=2GB`). Manual rollback is available via `workflow_dispatch`
(`action: rollback`, `rollback_tag: ...`) or `scripts/ops/deploy.sh rollback <tag>` on the host.

**Manual procedure (fallback):**

1. Confirm no active runs/work items that should not be interrupted; take a pre-change backup:
   `systemctl --user start agent-actions-console-backup.service` (or
   `scripts/ops/backup.sh /opt/agent-actions-console/backups/agent-actions-console/<UTC>`), verify
   with `scripts/ops/verify-backup.sh`.
2. Update the checkout `/opt/agent-actions-console` to the approved commit.
3. Build/recreate only the console control plane:
   `docker compose --env-file .env.production -f docker-compose.yml -f docker-compose.proxy.yml build control-plane`
   then
   `docker compose --env-file .env.production -f docker-compose.yml -f docker-compose.proxy.yml up -d --no-deps --force-recreate control-plane`.
   Never run an unqualified `up` (it would start base Caddy on 80/443).
4. Verify loopback `http://127.0.0.1:4330/healthz` and `/readyz`, public
   `https://console.acastillo.dev/healthz` and `/readyz`, auth denial on `/api/runs`, rollout flags,
   and that `budget-api`/shared Caddy/nginx remain up and unchanged.
5. Refresh the approved operations baseline (`scripts/ops/install-user-units.sh`, which also
   verifies exactly one backup timer) and monitor state.
6. Rollback: tag the known-good image as a rollback tag before release; to roll back, retag it to
   `agent-actions-console-control-plane:local` and recreate only `control-plane` with
   `up -d --no-deps --no-build control-plane` using the same overlay/env commands, then verify
   health/readiness/auth. Do not restore the database automatically or roll back migrations except
   under a separate approved maintenance plan.

### Schedules, ownership, and recovery objectives

- **Scheduled jobs (systemd user units, host/user `acastillo`):** one backup timer daily `03:30` UTC,
  one retention timer daily `04:30` UTC, one monitor timer every 15 minutes; all logs in user
  journald plus sanitized private state/log files. The unrelated `tasks-assistant`/`kandev` cron at
  `03:15` is preserved; no duplicate console cron exists. Full details and commands are in
  [backup, retention, and rotation](/deployment/backup-and-retention).
- **Ownership/objectives:** alert/on-call owner `acastillo9`; RPO 24 hours; RTO 4 hours.
  Single-node/no HA; no multi-region failover. Artifact key ring is owner-attested in an external
  secret manager separately from backups; S3-compatible (Cloudflare R2 / Backblaze B2) and SSH
  encrypted off-host copy, `--from-offhost` disposable restore drill, and external content-free
  alert delivery (`generic`, `ntfy` + optional mode-`0600` `AAC_ALERT_AUTH_TOKEN_FILE`, `slack`,
  `discord`, job recovery notifications, and systemd `OnFailure` across backup/retention/monitor)
  are implemented and ready for host `ops.env` cutover (see
  [backup, retention, and rotation](/deployment/backup-and-retention) and
  [Phase 5 verification](/verification/phase-5)). Until cut over on the host, both exit criteria
  remain **BLOCKED** local-only interims. Do not paste credentials in chat or commit them.
- **Monitoring:** content-free checks and alert payloads only (no issue/objective/session/secret
  content; `alert.sh` applies defense-in-depth redaction) covering health/readiness, container
  restart/drift, disk/inodes, PostgreSQL/artifact storage, backup/off-host/retention age/failure,
  dispatch/runner, publication stuck/failure, Jira queue/retries/dead letters/In Review lag, and
  auth denial anomalies. All three scheduled services wire
  `OnFailure=agent-actions-console-alert.service` and emit recovery notifications on success. Alert
  response table and cutover commands are in
  [backup, retention, and rotation](/deployment/backup-and-retention#monitoring-and-alerts).
- **Disable/rollback without data loss:** stop/disable only console timers
  (`systemctl --user disable --now agent-actions-console-{backup,retention,monitor}.timer`) or use
  application rollback flags (`PUBLISHING_ENABLED=false`, `JIRA_ENABLED=false`,
  `JIRA_SYNC_MODE=disabled`) under approval; never delete data, restore over production, rotate
  production credentials, or remove old keys automatically. Restore a prior schedule only after
  confirming exactly one job will exist.
- **Maintenance windows:** schedule production credential rotation, database restore, or
  integration enablement only under a separate explicit approved maintenance plan; routine Phase 5
  drills run only on disposable isolated resources with external Jira/GitHub writes disabled.

## Local development/test mode (not production)

Development keeps Phase 1 loopback bridge and static dev tokens for fixtures only:
`CONTROL_PLANE_OPERATOR_TOKEN` and `CONTROL_PLANE_RUNNER_TOKEN` are accepted only when
`NODE_ENV !== production` and `CONTROL_PLANE_ENV !== production`; non-loopback `PUBLIC_URL` still
requires `https://`. Production rejects those tokens and `POST /api/session` token login with
`TOKEN_AUTH_DISABLED`. Never expose dev-token mode publicly.

## Local Phase 1 bridge CLI

Run `node packages/runner-bridge/dist/cli.js --help` for the authoritative list. Summary:

| Flag | Default | Notes |
|---|---|---|
| `--host` | `127.0.0.1` | Only `127.0.0.1` accepted; any other host is a config error |
| `--port` | `4310` | `0` picks an ephemeral loopback port |
| `--cwd` | process cwd | Target repository; must exist and be a directory |
| `--pi-bin` | `$PI_BIN` or `pi` | Bare command or path-like executable |
| `--sandbox` | off locally | Linux only; requires a Git checkout, a Pi executable path, a separate session directory, a supported model and host `PI_AUTH_JSON`. See [runner isolation](#runner-isolation). |
| `--session-dir` | `./.agent-actions-console/sessions` | Explicit Pi session directory (never `--no-session`) |
| `--extension` | none | Repeatable. Local path or pinned `npm:`/`git:`/`https:` spec |
| `--skill` | none | Repeatable local skill file/dir |
| `--execution-mode` | `inline` | `inline` or `subagent` metadata; inline executing-plans is baseline |
| `--allow-finish-publish` | off | Explicitly enables finish Push/PR options; disabled by default |
| `--provider`, `--model` | none | Passed through to Pi |
| `--session-name` | none | Passed to Pi `--name` |
| `--web-dir` | none | Serve built `apps/web/dist` from `/` |
| `--shutdown-grace-ms` | `3000` | Wait after closing stdin before SIGTERM |
| `--shutdown-term-ms` | `1000` | Wait after SIGTERM before SIGKILL |
| `--shutdown-kill-ms` | `1000` | Wait after SIGKILL |
| `--request-timeout-ms` | `15000` | Per-RPC correlated request timeout |
| `--startup-timeout-ms` | `10000` | `get_state` startup deadline |
| `--replay-buffer-events` | `2000` | Bounded event log count |
| `--replay-buffer-bytes` | `8388608` | Bounded event log size |
| `--checkpoint-settle-timeout-ms` | `15000` | Wait for `agent_settled` before safe-boundary checkpoint |

The Phase 1 bridge has no checkpoint storage/control plane, so `checkpoint` fails cleanly with
`CHECKPOINT_FAILED` there. For real Pi testing, use a disposable target outside this repository
(or `git init` inside the copy) and never point the bridge at a valuable repository. The local
console offers `Shutdown bridge`; remote/control-plane runs use `Finish run`.

## Control plane local CLI

Build first (`pnpm build`):

```bash
DATABASE_URL=postgres://user:pass@127.0.0.1:5432/aac \
CONTROL_PLANE_OPERATOR_TOKEN='<random >=16 chars>' \
CONTROL_PLANE_RUNNER_TOKEN='<different random >=16 chars>' \
PUBLIC_URL=http://127.0.0.1:4320 \
WEB_DIR=apps/web/dist \
node apps/control-plane/dist/cli.js
```

`node apps/control-plane/dist/cli.js --retention-cleanup` runs retention deletion against the
configured database/artifact store and prints JSON counts; it requires complete config env and a
database that has already been migrated (it does not create tables itself). `--help` lists CLI
options. Production configuration is environment-only and validated strictly; `describeConfig`
never prints secrets, tokens, or database URLs. A self-contained disposable-database drill command
is in [docs/verification/phase-4.md](verification/phase-4.md).

## Durable data, audit, and recovery behavior

- PostgreSQL migrations 1–11 are applied automatically under an advisory lock and are idempotent:
  migration 1 creates baseline run/event/command tables; migration 2 adds Phase 4 auth/dispatch/
  checkpoint/audit tables (`operator_sessions`, `oauth_states`, `runner_sessions`, `oidc_replays`,
  `dispatch_requests`, `checkpoints`/`checkpoint_artifacts`, append-only `audit_log`), workflow/run
  columns and `checkpointed` status; migration 3 adds `run_orchestration`, durable
  `run_approval_records`, `run_verification_exceptions`, and command sender actor columns;
  migration 4 adds secure publication tables (`publication_requests`, `publication_artifacts`,
  `publication_receipts`) and approval binding/consumption columns; migration 5 adds
  `runs.work_item_id`, `dispatch_requests.retrying`, `jira_webhook_receipts`, and `work_items`;
  migration 6 adds `jira_work_item_sync_states`, `jira_outbox_operations`, mapping SQL/triggers;
  migration 7 adds central workflow repository identity (`runs.workflow_repository_*`),
  `runs.checkout_binding_hash`, central-repo workflow-run uniqueness, and
  `runner_checkout_grants`. Migrations 8–9 add thinking level and OAuth refresh columns.
  Migration 11 adds revision-linked receipts, child ownership, the feedback queue and PR ledger.
  Publication bundle bytes/session/checkpoint artifacts live only in the encrypted artifact store
  with metadata/references in PostgreSQL.
- **History rollout:** migration 10 indexes previews and projection anchors, backfills the latest
  projection per run, and installs the `run_event_history` replay view and projection trigger. No
  old events are rewritten. Allow for index creation and backfill during the deployment window.
  First deploy with `RUN_PROJECTION_COMPACTION_ENABLED=false`. Enable only after both the running
  and rollback images read `run_event_history`. Disabling stops new patches but does **not** expand
  existing rows on disk: do not roll back to a pre-migration-10 reader once patches exist.
  Sampling, finalization compaction and single-request hydration are independent of this switch.
- **Measurement:** `run_events.size_bytes` tracks the stored event representation; `hash` is still
  the original redacted event hash. Use the history API or `run_event_history` for full projections.
  `sum(pg_column_size(e))` over live `run_events e` measures row values, not indexes, WAL or space
  already allocated. Superseded previews in the newest 4,096 updates are cleared at finalization;
  normal vacuum and retention still govern space reuse. There is no automatic historical purge.
- Runner events are bounded/validated, centrally redacted deterministically, persisted
  transactionally with run/command state updates, acknowledged, then broadcast. Duplicate
  sequence same-hash retry is idempotent; conflicting/gap/oversized/over-limit events are rejected
  with typed runner errors. Commands are run-scoped and idempotent by request hash; duplicate
  outcomes/transient sequence-0 acks/errors are never persisted.
- Runner disconnect marks the run `disconnected`; reconnects use a bound session token or fresh
  OIDC exchange and durable high-water resync, redelivering only unpersisted events/unfinished
  commands. One active runner writer is allowed per run attempt; there is no implicit takeover.
  Finalization/cancellation revokes bound runner sessions with bounded grace; finished runs reject
  late registrations. Offline timeout finalizes `failed/runner_unreachable`, unless an operator
  cancellation was requested, in which case it finalizes `cancelled/cancelled` after a short 5s
  post-cancel grace window (and stale disconnected runs are swept across restarts); browser dispatch
  timeout finalizes `failed/dispatch_timeout`; late registrations for finished runs are rejected.
  Offline-finalized PR iterations release unstarted publication requests. Once an update push has
  started, recovery is read-only, even if the process died before recording an error. If the exact
  approved head is observed after offline failure, inspect the publication diagnostic and reconcile
  the GitHub PR manually: no late receipt, successful run or Jira In Review transition is issued.
- The browser requests `/api/runs/:id/snapshot` first. A snapshot over 100,000 events, 32 MiB of
  expanded event JSON, 8 million estimated reducer scan units (list entries and message block
  sorting), or 16 MiB of response JSON returns 413, not truncated evidence. The browser can fall
  back to detail and paginated history; a sequence gap that persists there is a load error.
  401/403 never trigger fallback. The final event may commit before factory state and publication
  cleanup settle. For a live final event or a still-pending terminal view, the browser refreshes
  detail up to five times at one-second intervals, then flags any unresolved metadata.
- Operator reconnect with `resume` replays durable history after the cursor, buffers live
  broadcasts until replay completes, deduplicates overlaps, and closes slow/non-resuming clients
  with 1013 at configured bounds. Closing an operator never aborts Pi. Control-plane restart
  preserves runs/events/commands/sessions/audit/checkpoint metadata; operator reconnect resumes from
  cursor.
- Run statuses: `queued`, `runner_connecting`, `ready`, `waiting_for_input`, `running`,
  `disconnected`, `completed`, `failed`, `cancelled`, `checkpointed`. Terminal outcomes are
  `completed`, `failed`, `cancelled`, and `checkpointed` with reasons (`normal_completion`,
  `provider_error`, `pi_exit`, `inactivity_timeout`, `awaiting_human_timeout`,
  `runner_unreachable`, `dispatch_timeout`, `dispatch_failed`, `cancelled_before_dispatch`,
  `checkpoint_deadline`, `checkpoint_inactivity`, operator checkpoint reason, `resume_failed`, `checkpoint_unsafe_boundary`,
  etc.).
- Audit records contain actor type/id/login (when applicable), run id, action/target, result,
  correlation id, and redacted bounded details (no prompts/tokens/secrets/content). Use admin-only
  `GET /api/audit?limit=...` or `?runId=...` for recent records and SQL for retention checks.
  Content-free metrics are admin-only via `GET /api/metrics` (add `?format=prometheus` for text).

## Remote runner mode

The hosted bridge uses `--remote --sandbox`. Only the host connects to the authenticated relay.
The workflow supplies `PI_AUTH_JSON` to this step through its secret environment.

```bash
CONTROL_PLANE_URL=https://console.example.com \
CONTROL_PLANE_OIDC_AUDIENCE=agent-actions-console-production \
RUN_CONTROL_PLANE_RUN_ID=<optional dispatch correlation UUID> \
RUN_WORKFLOW_REF=refs/heads/main RUN_WORKFLOW_SHA=<40-hex> \
RUN_REPOSITORY_OWNER=acme RUN_REPOSITORY_NAME=target RUN_REPOSITORY_ID=42 \
RUN_GITHUB_RUN_ID=123 RUN_GITHUB_RUN_ATTEMPT=1 RUN_REF=main RUN_SHA=<40-hex> \
node packages/runner-bridge/dist/cli.js --remote --sandbox \
  --cwd /path/to/checked-out-ref \
  --pi-bin "$AGENT_RESOURCES_DIR/pi/node_modules/.bin/pi" \
  --model opencode-go/kimi-k3.1-pro \
  --session-dir "$RUNNER_TEMP/pi-sessions" \
  --extension /path/to/pinned/superpowers \
  --extension packages/pi-extension/src/index.ts \
  --artifact-dir "$RUNNER_TEMP/runner-artifacts"
```

Authentication: production workflow has `id-token: write` and no static runner token secret. The
runner requests a fresh OIDC token from `ACTIONS_ID_TOKEN_REQUEST_URL` with
`ACTIONS_ID_TOKEN_REQUEST_TOKEN` in headers for `CONTROL_PLANE_OIDC_AUDIENCE`, sends it as the
runner WebSocket/bearer handshake, receives a short-lived `aac_rs_...` session token in
`runner_registered` (never logged/URL/database plaintext), and uses that for reconnects; a 401
triggers one fresh OIDC token request. Dev/test mode can still supply
`CONTROL_PLANE_RUNNER_TOKEN` or `RUNNER_OIDC_TOKEN`; tokens are environment-only (never CLI flags
or URLs).

| Flag / env | Default | Notes |
|---|---|---|
| `--remote` | off | Enables outbound remote mode |
| `--sandbox` | required on Actions | Run Pi and its descendants in a private Linux namespace with host-mediated HTTPS |
| `CONTROL_PLANE_URL` / `--control-plane-url` | required | Base URL; `wss://`/`https://` required for non-loopback |
| `CONTROL_PLANE_OIDC_AUDIENCE` / `--oidc-audience` | required for OIDC request env | Matches control plane audience |
| `RUNNER_OIDC_TOKEN` | none | Opt-in/manual/test static OIDC token (env only) |
| `CONTROL_PLANE_RUNNER_TOKEN` | none | Dev/test static token only (env only); rejected by production control plane |
| `RUN_CONTROL_PLANE_RUN_ID` / `--control-plane-run-id` | none | Pending browser-dispatch run correlation UUID |
| `RUN_WORKFLOW_REF` / `--workflow-ref` | none | OIDC-bound workflow ref (`refs/heads/...`) |
| `RUN_WORKFLOW_SHA` / `--workflow-sha` | none | OIDC-bound workflow SHA |
| `RUN_REPOSITORY_OWNER` / `--repository-owner` | required | GitHub owner |
| `RUN_REPOSITORY_NAME` / `--repository-name` | required | GitHub repository name |
| `RUN_REPOSITORY_ID` / `--repository-id` | required | GitHub repository numeric id |
| `RUN_GITHUB_RUN_ID` / `--github-run-id` | required | GitHub run id |
| `RUN_GITHUB_RUN_ATTEMPT` / `--github-run-attempt` | required | GitHub run attempt |
| `RUN_REF` / `--run-ref` | required | Trusted target ref name or base SHA for resume checkout |
| `RUN_SHA` / `--run-sha` | required | Resolved lowercase hex commit |
| `RUN_OBJECTIVE` / `--objective` | none | Bounded 16,000-char initial objective metadata |
| `RUN_MODEL` / `--model` | none | Allowlisted model passed to Pi |
| `RUN_THINKING_LEVEL` / `--thinking` | model default | Optional reasoning effort; `default` leaves selection to Pi |
| `RUN_EXECUTION_MODE` / `--execution-mode` | none | `inline` (default baseline) or `subagent`; in the central workflow, `subagent` loads the pinned `pi-subagents` extension (`0.91.0`) alongside Superpowers and the companion extension |
| `RUN_START_MODE` / `--start-mode` | `manual` | `manual` or `automatic` host bootstrap mode metadata |
| `RUN_SUPERVISION_POLICY` / `--supervision-policy` | `legacy` | `legacy` or `factory_v1` host completion policy metadata |
| `RUN_FINISH_PUBLISH_ENABLED` / `--allow-finish-publish` | off | Local Phase 1 and legacy/manual opt-in finish Push/PR behavior; strict `true/false/1/0`; `factory_v1` hosted runs override capability/policy from the control plane; detached CI never enables local merge |
| `RUN_PUBLICATION_WAIT_TIMEOUT_MS` / `--publication-wait-timeout-ms` | `30000` | Bounded wait for verified publication receipt before `factory_v1` `push_pr` finalization; timeout fails `publication_failed` |
| `RUN_INACTIVITY_TIMEOUT_MS` / `--inactivity-timeout-ms` | `1800000` | `0` disables; resets on activity |
| `RUN_AWAITING_HUMAN_TIMEOUT_MS` / `--awaiting-human-timeout-ms` | `1800000` | Separate pending-dialog timeout; no auto-approval |
| `RUN_DEADLINE_MS` / `--deadline-ms` | `19500000` (325m) | Below GitHub 6h limit with reserve; triggers safe-boundary checkpoint/finalization before termination |
| `RUN_ARTIFACT_DIR` / `--artifact-dir` | `.agent-actions-console/artifacts` | `run-summary.json`/`events.jsonl`; use temp outside repo |
| `RUN_FINAL_ACK_TIMEOUT_MS` / `--final-ack-timeout-ms` | `15000` | Wait for durable `run_finalized` acknowledgment with canonical `acceptedOutcome`; absent/malformed/mismatched/timeout exits `1` |
| `--heartbeat-interval-ms`, `--reconnect-base-delay-ms`, `--reconnect-max-delay-ms` | `15000` / `500` / `15000` | Heartbeat/backoff with jitter |
| `--outbox-max-events`, `--outbox-max-bytes` | `10000` / `33554432` | Bounded unacknowledged-event memory |
| `--settle-timeout-ms` | `15000` | Wait for `agent_settled` during normal shutdown |

Normal completion waits for `agent_settled` (aborting active work first when shutdown requested),
collects state/messages, refreshes bounded workflow artifacts, writes redacted summary/events
artifacts, emits `run_finalized`, waits for the durable acknowledgment carrying the canonical
`acceptedOutcome`, rewrites `run-summary.json` from that accepted outcome with
`attemptedOutcome`/`acceptedOutcome` metadata, logs it, and exits from it (`0` for accepted
non-`failed`, `1` for accepted `failed`, missing/malformed/mismatched outcome, or timeout).
Duplicate final retries return the same canonical accepted outcome; a reconnect with the pending
final event (`lastAckedSequence` one below the persisted final sequence) may replay only that event
idempotently. Upgrade control plane and runner together for this contract. Provider
errors/unexpected Pi exits/timeouts/cancellation produce failed/cancelled outcomes with available
redacted artifacts and are never normalized into success. An
RPC `abort` stops agent work but leaves the session usable; OS/signal job cancellation produces
`cancelled` and is distinct. Push/branch/PR creation is never automatic in the agent job; the
trusted workflow stays read-only. For `factory_v1` hosted-publication runs, after candidate-bound
approval the runner uploads an encrypted committed bundle and waits for the fixed publisher's
verified receipt before `push_pr` completion; loopback/local and legacy/manual runs keep the
existing explicit `--allow-finish-publish` opt-in behavior. Checkpoints and publication bundles are
uploaded to the control plane's encrypted artifact store over runner-session-authenticated HTTPS
endpoints; restore/download follow the same boundary.

## Automatic factory bootstrap and factory_v1 completion (Plan 1)

- **Selection:** browser dispatch (admin only) may pass `startMode: "automatic"` and/or
  `supervisionPolicy: "factory_v1"`; both default to `manual` and `legacy` so existing manual runs
  and externally discovered/manual workflows are unchanged. The fixed workflow accepts only
  validated `start_mode`/`supervision_policy` choice inputs and forwards them as runner metadata.
- **Bootstrap:** after pending-run/runner correlation and successful registration, the control
  plane persists deterministic `bootstrap:start:<runId>` and `bootstrap:prompt:<runId>` commands,
  sends `start` first, waits for start acceptance and a ready state, then sends the objective once
  through the normal validated prompt path. Rejected/failed start or prompt sets visible
  `bootstrap_failed` orchestration state/error without retry and leaves no silent ready run.
  Reconnects, operator reconnects, and control-plane restarts reconstruct progress from durable
  rows and redeliver only unfinished commands; checkpoint resumes are `skipped_resume` and never
  replay the objective or pending answer.
- **Host orchestration:** `GET /api/runs` exposes additive start/policy/bootstrap/factory metadata;
  `GET /api/runs/:id` adds the bounded `orchestration` snapshot (`bootstrapping`, `active`,
  `waiting_for_human_input`, `waiting_for_approval`, `ready_for_finish`, terminal states; gates;
  durable approvals; unresolved verification failures; exception). Stale `stopped`/provisional
  transport completion is not Jira-ready completion evidence. Durable approval rows correlate
  structured request/dialog/tool ids with actor identity/role and artifact/candidate revision;
  cancellation/decline/timeout/free text/acknowledgements are non-approval.
- **Completion rules:** `factory_v1` requires successful automatic bootstrap when applicable,
  approved design and plan dialogs, reported/observed execution and review completion, passing
  reported/observed verification with no unresolved failed verification (or an explicit authorized
  exception), and an explicit finish decision. `keep_branch` is a valid non-publishing finish and
  is retained in `run_finalized.finishOption`/orchestration; `push_pr` additionally requires the
  verified publication receipt described in the next section. Clean shutdown with unmet gates finalizes
  `failed/workflow_incomplete`; cancellation, checkpointing, provider/process errors, and timeouts
  keep their own outcomes.
- **Blocked finish:** **Blocked — verification failed** means the agent has stopped with unresolved
  checks and no approval dialog. Use **View verification** to identify the checks and ask the
  agent to rerun them after addressing the cause. If the sandbox needs a new registry setting,
  checkpoint the run before its inactivity timeout and resume in a fresh workflow after configuring
  `SANDBOX_REGISTRY_HOSTS` on the central repository.
  The runner returns the missing requirements to the agent before it opens a
  finish dialog. For a missing execution or review report, check the work and have the agent call
  `report_superpowers_phase` with the specific phase and `status: "completed"` once it is done.
  Then request a fresh finish decision. A verification exception clears only the verification
  requirement. If evidence changes while a decision is pending, the server rejects publication
  with `PUBLICATION_UNAVAILABLE` or records `workflow_incomplete` on the publication request.
  Keep the companion and bridge from the same release so their readiness query matches.
- **Before shutdown:** **Finish run** lists missing requirements. Choose **Keep working** to
  resolve them or **Finish anyway** to request shutdown under the same policy. A verified PR can
  coexist with a failed run. Check **Run result** for the receipt before retrying any work.
  A later GitHub merge leaves the historical result unchanged.
- **Retrying verification:** Check `orchestration.verificationFailures` before finishing. After fixing
  the cause, rerun the same command with the same arguments and report the result under the original
  suite name. A pass may add a label to an observed command that had no suite. For example, a retry
  of `pnpm test` with a leading `TEST_DATABASE_URL` assignment can resolve the earlier failure;
  `pnpm test:integration` or a filtered subset leaves it open. Keep connection strings out of reports.
  A later CI run does not change a finalized console run.
- **Authorized exception:** repository approvers and admins can select **Verification exception**
  on a blocked initial factory run and confirm with **Record exception**. The existing
  `POST /api/runs/:id/verification-exception` endpoint accepts a reason of 1–500 characters,
  records an audited run-wide exception and sends `runner_policy` to the active runner. The
  orchestration snapshot/UI labels it `verification.exception` distinctly from reported/observed
  passing tests. Follow-up runs reject exceptions. Approval and publication remain separate actions.
- **Troubleshooting:** inspect `GET /api/runs/:id` `orchestration.bootstrapState/bootstrapError`,
  `factoryState/factoryStateReason`, gates, approvals, and verification failures; `GET
  /api/runs/:id/events` shows the durable command/event trail; `GET /api/audit?runId=...` shows
  bootstrap/exception/command actions. A `workflow_incomplete` result means required gates were
  missing at normal shutdown. The host checks completion independently of the companion command
  guard and the Linux sandbox.

## Secure GitHub PR publication (Plan 2)

- **Enable/policy:** `PUBLISHING_ENABLED` defaults false; initial hosted `push_pr` is available only for
  `factory_v1` runs when a complete separate Publisher App + encrypted artifact store are configured.
  Without it, `push_pr` is unavailable in both UI and companion guard, and generic confirm/design/
  plan/free text/keep choices never unlock publication. Legacy/manual runs remain unchanged.
- **Candidate-bound approval:** when Pi requests finish approval, the host captures the committed
  `base...head` candidate from Git state (clean worktree required; no untracked/leftover files are
  committed or uploaded). `GET /api/runs/:id` exposes bounded `publication` metadata/candidate diff
  preview; `FinishCard` displays base ref/SHA, feature branch, head SHA, candidate hash, warnings,
  diff summary and verification evidence and binds `push_pr` responses to the displayed
  request/candidate IDs. The server revalidates binding, role, state and publishable candidate;
  approval is consumed once on upload. Any HEAD/branch/base/repo/diff/candidate change after
  approval, decline/cancel/timeout/free text/generic confirm/later non-approval, run cancellation, or
  checkpoint/resume blocks/repeats nothing and requires a fresh candidate + approval.
- **Upload/artifact lifecycle:** runner-session-authenticated bounded endpoints accept candidate
  metadata, the committed feature-branch bundle (base64/hash/size/idempotent manifest check), and
  failure reports. Bundle bytes live only in the encrypted artifact store under
  `publications/<requestId>/candidate.bundle`; browser/API/event/audit/artifact metadata never
  include bundle bytes, storage keys, or tokens. Artifacts are removed by run/artifact retention.
- **Fixed publisher (initial publication):** the control-plane image includes `git` and a static executable
  `apps/control-plane/scripts/publisher-askpass.sh` helper; `/tmp` remains `noexec` in production
  and no askpass script is written to temp storage. The
  publisher validates the bundle without executing repository code/hooks (isolated temp Git
  config/home/empty hooks, fixed argv `shell:false`, base
  fetched from the configured/derived remote, bundle verify/ancestry/tree/diff/hash checks,
  `.github/workflows/**` denied), pushes only `refs/heads/<feature>` (no force/tags/deletion/base/
  arbitrary remote), reuses a same-head remote branch on retry, fails `remote_conflict` on a
  different head, creates/reuses only an exact repository/base/head open PR via fixed endpoints,
  independently GETs the PR, and persists a verified receipt. PostgreSQL leases/attempts recover
  crash/restart/disconnect in `uploading`/`publishing`/`pushed`/`pr_created` states without duplicate
  branch/PR; conflicting existing PR/branch and corrupt/oversized artifacts fail visibly. Temp
  workdirs are cleaned per attempt; lease/attempt/concurrency/timeout limits are configurable.
  After a crash on the final allowed attempt or a `runner_unreachable` timeout, the worker checks
  for a matching existing PR without pushing or creating a PR. A further interruption leaves this
  check recoverable after lease expiry. A verified receipt can accompany a failed run; its final
  status and history remain unchanged.
  If the worker cannot confirm publication, inspect the recorded failure and remote state before
  considering another approval.
- **Completion/results:** `factory_v1` `push_pr` completes only with a matching persisted verified
  receipt; unverified/PR-less/pushed-without-receipt results finalize
  `failed/publication_failed`/`workflow_incomplete`. `runs.pull_request`/`RunResult` distinguish
  agent-reported PR links (`source:"reported"`, unverified) from host/GitHub-verified receipts
  (`source:"verified"`, receipt ID, independently verified PR number/HTTPS URL). `keep_branch`
  completes without publication and does not count as publication success.
- **Failure/troubleshooting states:** `requested`, `candidate_pending`, `awaiting_approval`,
  `approved`, `uploading`, `publishing`, `pushed`, `pr_created`, `verified`, `failed`, `cancelled`;
  inspect `run.publication.state/failure/issues/approval/receipt`, audit actions
  (`publication_candidate_created`, `publication_failed`, `publication_approved`,
  `publication_bundle_uploaded`, `publication_pushed`, `publication_pr_created/reused`,
  `publication_verified`, `publication_cancelled`), and publisher metrics. Common typed failures:
  `publication_disabled`, `candidate_dirty_tree`, `candidate_changed`, `direct_base_push`,
  `protected_path`, `approval_mismatch`/`approval_consumed`, `bundle_corrupt`/`bundle_too_large`/
  `bundle_conflict`, `base_unavailable`/`base_ancestry_failed`, `remote_conflict`, `remote_unavailable`/
  `push_failed`, `pr_conflict`, `pr_create_failed`, `pr_verification_failed`, `run_cancelled`,
  `checkpoint_resume`. Protected workflow changes and conflicting branches/PRs require manual
  handling; never force-push or auto-merge.
- **Reported vs verified semantics for Plans 3/4:** only `publication_receipts` /
  `run.publication.receipt` (matching repository/base/branch/head/candidate hash, idempotency key,
  PR number/HTTPS URL/open state, `github_api` source and `verifiedAt`) is authoritative for a
  successful publication and later Jira In Review sync. Agent-reported PR URLs in workflow
  projections are explicitly `reported`/unverified and never sufficient.

## Verified PR follow-ups (AAC-17)

**Off by default in production and development.** Leave all `GITHUB_PR_*` variables unset.
Partial configuration fails startup. Before enabling, back up the database and artifact store,
deploy the matching control plane and runner code, check that the image includes the executable
`apps/control-plane/scripts/publisher-hooks/pre-push` guard, and confirm that ordinary
secure publication works. No workflow changes, agent write permissions or extra runner secrets.

**Apply each settings change, including rollback, by recreating only the `control-plane` container.**
A restart does not reload Compose's `env_file` (`.env.production`). On the
[selected production topology](#selected-production-topology), use the deployed image and both Compose files:

```bash
docker compose --env-file .env.production -f docker-compose.yml -f docker-compose.proxy.yml \
  up -d --no-deps --no-build --force-recreate control-plane
```

For the dedicated direct-TLS variant only, omit `-f docker-compose.proxy.yml`. Check `/healthz`
and `/readyz` after each recreation. Never run an unqualified `up`.

1. Start with one test repository. Set `GITHUB_PR_FOLLOWUP_REPOSITORIES` to a comma-separated
   exact subset of `ALLOWED_REPOSITORIES` (`owner/name=immutable_id`). Require `PUBLISHING_ENABLED=true`,
   the separate Publisher App, a current `ARTIFACT_ENCRYPTION_KEY` (also in development),
   and existing dispatch configuration. On target
   installations the **dispatch App** also needs Pull requests, Checks, Actions and Metadata read
   for PRs/comments, checks, workflow runs and collaborator permissions. Feedback tokens request
   only these reads for one target. Keep central dispatch/cancel and checkout tokens separate.
2. Set a dedicated random `GITHUB_PR_WEBHOOK_SECRET` (32–512 characters); never reuse Jira,
   session, OAuth or artifact secrets. Optionally set `GITHUB_PR_MENTION` (default
   `@agent-actions-console`). Recreate `control-plane` as above, then try **Iterate on PR**
   on a completed, verified run.
   Repository operator or higher may POST `/api/runs/:id/iterate` with normal session/Origin,
   `Idempotency-Key` and no overrides. Reuse the key for transport retries; 202 returns `runId`,
   possibly an already active child. General dispatch remains admin-only.
3. Configure a GitHub JSON webhook at `https://<console-host>/api/integrations/github/webhook`
   with the same secret. Preserve raw bytes, `X-Hub-Signature-256`, `X-GitHub-Delivery` and
   `X-GitHub-Event` through TLS ingress. Subscribe to `pull_request_review` (submitted),
   `pull_request_review_comment` and PR `issue_comment` (created). Test a leading mention by a
   human with write, maintain or admin access. Inspect the incremental diff and passing checks;
   a **different** human approver/admin must select **Update existing pull request**. Verify
   one PR, next receipt revision and, if linked, the Jira round trip. Keep branch never updates.
4. Subscribe to completed `check_suite` and `workflow_run` notifications first for status only.
   Current-head checks are also refreshed periodically (due after five minutes, one due PR per
   worker tick); unknown or stale data is not evidence. Only then opt into repairs by setting
   **both** `GITHUB_PR_CI_REPOSITORIES` (exact subset of follow-up repositories) and
   `GITHUB_PR_CI_APP_ID` (positive numeric ID of the trusted CI App, not its installation ID).
   Recreate `control-plane` as above. Repair requires a live completed failure and a still-failing
   latest check from that App. One attempt is admitted per head, with a limit of
   **`MAX_CI_REPAIR_ROUNDS = 2` per PR across revisions**, including failed attempts.
   Manual work does not reset this. Normal dispatch quotas and concurrency still apply.

**Triage and recovery.** Webhooks are limited to 256 KiB. HTTP 202 may mean ignored or duplicate;
inspect delivery state/result codes, audit correlation and run status, not raw bodies. The worker
checks every two seconds, claims one event with a three-minute lease and allows five claims within
five minutes, deferring pending publication/finalization and transient reads. Never retry uncertain
Actions dispatch blindly: reconcile by run ID, allow registration/timeout, then reassess the live
PR before a fresh request. The registration deadline applies even if the child obtained a checkout
grant but never connected. A successful rerun, ambiguous association, stale or edited-away mention,
closed/forked PR, missing predecessor, live checkpoint or superseded Jira item cannot authorize work.
Resuming a checkpoint confers no publication rights. For `remote_head_advanced` or verification
failure, inspect the remote and receipt; never reset, recreate or force the branch. Only recovery
of an approved in-flight push may reconcile its exact new head; no duplicate PR or approval reuse.
An interrupted inspection can reacquire an expired lease without consuming another write attempt,
even at the attempt ceiling. A failed inspection ends the request. If an upload exhausts its
write budget without an in-flight push, it fails closed and requires a fresh decision.

**Retention and rollback.** Receipts follow run retention (default 30 days); old deliveries expire
on that window outside live leases. The per-PR repair ledger survives individual run purges while
any PR receipt remains. Audit follows its separate 365-day policy. To stop automatic repairs, remove
both CI settings, recreate `control-plane` as above and verify the dashboard shows automatic repairs
are off. To roll back fully, stop webhook delivery and new requests, drain or explicitly cancel active
work and reconcile in-flight publication first. Unset all five settings, recreate `control-plane`
as above and verify the action and ingress are disabled. This does not undo a push or cancel a run.
Keep the migrated database and a revision-aware image; do not downgrade onto pending updates,
truncate the ledger or replay old events. Check queued deliveries before re-enabling.

## Jira intake and lifecycle synchronization (Plans 3–4)

The trusted workflow remains `workflow_dispatch`-only; browser/Jira cannot select arbitrary
workflow YAML. `POST /api/integrations/jira/webhook` is the only Jira ingress route; operator routes
remain session/role-authorized. See [Jira Cloud intake and sync setup](/deployment/jira-setup),
[Plan 3 verification](/verification/jira-intake), and
[Plan 4 verification](/verification/jira-software-factory) for config, state mapping, rollout,
conflict handling, recovery, and live acceptance runbook.

- **Webhook/setup:** signed `jira:issue_updated` admin webhook to
  `https://<console>/api/integrations/jira/webhook` with `X-Hub-Signature: sha256=...` and bounded
  unique `X-Atlassian-Webhook-Identifier`; Jira workflow restricts Ready transitions to an
  authorized group. The Jira service account needs browse/read plus issue transition and comment
  permissions in mapped projects for Plan 4 sync; it is excluded from intake triggers to avoid
  loops (service-account transition/comments never create or withdraw work).
- **Staged rollout:** keep `JIRA_ENABLED=false` then enable with `JIRA_DRY_RUN=true` to validate
  webhook/issue/mapping/objective without creating work items, dispatching GitHub, or writing Jira.
  Enable live intake with `JIRA_DRY_RUN=false` and `JIRA_SYNC_MODE=disabled`, then
  `JIRA_SYNC_MODE=dry_run` (outbox simulates desired transitions/comments with no Jira calls), then
  `JIRA_SYNC_MODE=enabled` with complete per-category `JIRA_SYNC_TARGETS` (status names/ids and
  transition ids; production fails closed when incomplete). Disabling sync leaves active runs and
  persisted outbox operations intact; disabling intake leaves persisted outbound completion
  metadata for later re-enable. The dashboard/session exposes rollout mode visibly.
- **Mapping/outbox:** PostgreSQL triggers on `work_items`, `runs`, `run_orchestration`,
  `publication_requests/receipts`, and `checkpoints` transactionally enqueue a monotonic desired
  `state_sync` operation (`jira_work_item_sync_states` + `jira_outbox_operations`); no in-memory
  broadcast is required. Mapping: queued/dispatching → `queued` (Agent Queued); active dispatch/
  runner/bootstrap/execution/review → `in_progress`; pending dialog/approval → `waiting_for_human`;
  checkpointed → `checkpointed`; cancelled → `cancelled`; dispatch/bootstrap/policy/verification/
  publication failure → `failed` (with bounded reason category); non-publishing keep_branch
  completion → `completed` (no PR/In Review claim); only a correlated verified
  `publication_receipts` entry (matching run/repository/branch/head/candidate) → `in_review` with
  the exact verified GitHub PR URL. Provisional transport stopped/completed or agent-reported PR
  URLs never produce final Jira states; never auto-merge or mark Done.
- **Safe writes/idempotency:** before retries the worker re-reads current issue state and treats an
  already-desired target status as success; it resolves configured transition ids or a unique
  available transition to the configured target and never forces invalid transitions or creates
  statuses. Bounded metadata-only comments contain state category, console run link, repo/branch/
  commit, verified PR link only for In Review, and a deterministic sync marker; read-before-create
  plus stored external ids prevent duplicate comments after uncertain responses. Transition/comment
  IDs and outcomes are audited with correlation metadata, no secrets/raw content. Retryable
  408/409/429/5xx/network errors back off with jitter/Retry-After; permanent 400/401/403/404/422 and
  retry exhaustion become dead letters visible in run list/detail, metrics, and audit. Unrelated
  issues continue while one operation/site retries. Startup recovery resets expired leases and
  reactivates simulated dry-run operations when enabled.
- **Conflicts/recovery:** Ready withdrawal before dispatch cancels queued work with one appropriate
  sync operation; withdrawal after dispatch is recorded/commended without auto-cancelling or
  overwriting the terminal result; failure/cancellation never auto-requeue. Out-of-order source
  revisions and stale outbox retries are superseded by monotonic desired versions and never move
  Jira backward from a later verified state. A Jira outage delays sync only; authoritative
  run/publication state is unchanged and no second run is created.
- **Console/admin operations:** run list/detail show Jira issue/site link, work-item state/revision,
  desired/applied sync state, outbox operation/attempts/next retry, last transition/comment, sync
  error category/code, dead-letter count, and verified PR receipt evidence (links HTTPS-only);
  filter by Jira issue key or immutable id. Admins can `POST /api/runs/:id/jira-sync/retry` (UI
  button) to requeue the latest dead-letter operation using durable idempotency/audit; no arbitrary
  transition/comment payload editing is exposed. Viewer/operator roles cannot mutate.
- **Diagnostics/recovery:** inspect `GET /api/runs`, run detail `jiraSync`, `GET /api/audit`
  (`jira_sync_*` actions), `/api/metrics` (`jira_sync_outbox_pending/processing/dead_letter/
  simulated/oldest_age_ms`, attempts/completions/retries/dead_letters/transitions/comments/
  dry-run counters, operation latency and verified-PR-to-In-Review lag; no issue keys/user labels),
  and PostgreSQL `jira_outbox_operations`/`jira_work_item_sync_states` for bounded correlation.
  Stuck processing leases recover automatically after `JIRA_SYNC_LEASE_MS`; if Jira credentials
  are rotated/revoked, fix credentials then use admin retry for dead letters. Manual conflict
  resolution means correcting the Jira issue workflow/status or operator policy; never edit
  outbox payloads or force invalid transitions. Back up PostgreSQL (includes outbox/sync metadata)
  with the artifact volume; restore runs normal migration/startup recovery. See
  [Jira setup guide](/deployment/jira-setup) for credential/webhook rotation and rollback/disable.
- **Failure semantics (intake):** temporary DB/Jira/GitHub/capacity/rate failures retry with bounded
  backoff; permanent validation/auth failures and retry exhaustion become terminal typed outcomes;
  failures never auto-requeue. Old deliveries/stale revisions cannot create attempts; reentry needs
  a newer Ready transition and revision after terminal work. Queued Jira work without a pending run
  is not subject to `DISPATCH_TIMEOUT_MS` (default 600000); that timeout only covers
  GitHub-dispatched runs missing their runner.

## GitHub Actions workflow

`.github/workflows/superpowers-agent.yml` is `workflow_dispatch`-only in the central
`GITHUB_WORKFLOW_REPOSITORY`. Target repositories need no workflow or runner source. Inputs are
validated: exact target `target_repository_owner`, `target_repository_name`,
`target_repository_id` (immutable numeric ID), target `target_ref` (branch/tag/commit SHA),
bounded non-empty `objective`, allowlisted `model` (`kimi-k3.1-pro` by default in the workflow),
optional `thinking_level` (model default when omitted), optional `execution_mode` (`inline` or
`subagent`), validated `start_mode` (`manual`/`automatic`, default `manual`) and
`supervision_policy` (`legacy`/`factory_v1`, default `legacy`), required UUID
`control_plane_run_id`, and required base64url `checkout_nonce` generated deterministically by the
control plane. Optional `resume_from_run_id` is a validated UUID. Raw bridge commands, shell inputs,
install scripts, arbitrary workflows/URLs, and fork refs are not accepted. Workflow concurrency is
a unique per-run group from validated `control_plane_run_id` with `cancel-in-progress: false`;
repository/Jira quotas govern capacity. `DISPATCH_TIMEOUT_MS` defaults to 600000 and applies only
to GitHub-dispatched runs missing a runner, not queued control-plane Jira work.

The reviewed workflow performs two separate checkouts:

1. It checks out its own trusted source at `github.sha` into `.agent-runner`, builds from that
   lockfile, and installs pinned Pi/Superpowers. No target code runs in these steps.
2. It calls the trusted runner helper `--checkout-grant`, which authenticates with central workflow
   OIDC to `POST /api/runner/checkout-grant` and sends the pending run, one-time nonce, target
   identity, ref, and workflow run/attempt. The broker returns a masked, short-lived token scoped
   to the one target repository with `contents:read` only.
3. It checks out the target separately into `target/` with `persist-credentials:false` and verifies
   its remote, immutable ID, non-fork identity, and commit. Pi starts only after verification, with
   the central runner binary/companion extension and `--cwd` set to the target checkout. The
   checkout token and dispatch nonce are not present in the Pi bridge environment or artifacts.
4. Checkpoint, publication, Jira synchronization, and audit continue to use the target repository;
   workflow dispatch and cancellation use the persisted central workflow repository.

When the verified target is the console repository itself, the workflow selects the installed
PostgreSQL tools (`SANDBOX_PG_BIN`). Inside the sandbox, the launcher starts an empty cluster,
checks `SELECT 1`, exports `TEST_DATABASE_URL` for its private Unix socket and puts the matching
client tools on `PATH`. The cluster disappears when the PID namespace ends. Check `initdb`,
`pg_ctl` and `psql` on the hosted image if startup fails. Other targets keep their own test setup.

Repository configuration (central workflow repository):

- Secret `PI_AUTH_JSON`: Pi provider JSON for the host proxy. Supply literal `api_key` credentials
  for OpenCode Go or Copilot, or GitHub.com Copilot `oauth` credentials with `refresh`. Multiple
  entries can coexist. Only the selected provider gets a decoy in the guest. Prefer explicit
  `provider/model` entries; the two bare workflow names select OpenCode Go.
- Variable `CONTROL_PLANE_URL`: use the control plane's HTTPS `PUBLIC_URL`.
- Optional variable `SANDBOX_REGISTRY_HOSTS`: up to eight comma-separated exact DNS names for
  unauthenticated HTTPS GET/HEAD on port 443. Empty disables registry access. To install public
  npm dependencies inside the target, review and enable `registry.npmjs.org`. Wildcards, URLs,
  IPs, custom registry ports, redirects, private endpoints and registry credentials are unsupported.
- Variable `CONTROL_PLANE_OIDC_AUDIENCE`: must match control-plane `GITHUB_OIDC_AUDIENCE`; the
  workflow requests GitHub OIDC with `id-token: write`; there is no `CONTROL_PLANE_RUNNER_TOKEN`
  secret.
- Optional variables `INACTIVITY_TIMEOUT_MS` (default 1800000), `RUN_AWAITING_HUMAN_TIMEOUT_MS`,
  `RUN_DEADLINE_MS`.
- Permissions: workflow/job grants `contents: read` and `id-token: write` for the central checkout;
  target checkout uses only the brokered target-scoped read token. Never grant repository write in
  the workflow, carry `GH_TOKEN`/publisher App keys, and never auto-merge.
  It passes pinned Superpowers and companion extension paths to Pi. Agent-side `git push`/`gh pr
  create` stays blocked in `factory_v1` hosted-publication mode; only the separate fixed
  control-plane publisher may push the exact approved feature ref and create/reuse one verified PR
  after candidate-bound approval. Detached CI never offers local merge.
- Pinned actions: `actions/checkout@11bd71901bbe5b1630ceea73d27597364c9af683` (v4.2.2),
  `pnpm/action-setup@a7487c7e89a18df4991f7f222e4898a00d66ddda` (v4.1.0),
  `actions/setup-node@49933ea5288caeca8642d1e84afbd3f7d6820020` (v4.4.0), and
  `actions/upload-artifact@ea165f8d65b6e75b540449e92b4886f43607fa02` (v4.6.2), with Node from
  `.nvmrc`, pnpm `11.5.3`, and `pnpm install --frozen-lockfile`.
- `scripts/ci/install-agent-resources.sh` installs Pi `1.12.0` into a local prefix and checks out
  Superpowers `7.1.0` at commit `522986dabe61efd8bee711a6ffe30df679cf6195`, verifying both
  versions/commits and failing fast. No global install or unpinned branch is used.
- Job timeout is 330 minutes (below GitHub's 6-hour limit); runner deadline defaults to 325
  minutes, inactivity to 30 minutes, awaiting-human to 30 minutes.
- Artifacts: only bounded, redacted `runner-artifacts/` (`run-summary.json`, `events.jsonl`) are
  uploaded with `retention-days: 7`, `if-no-files-found: ignore`, and a unique run/attempt name.
  Raw Pi session files are not uploaded as Actions artifacts; checkpoint session JSONL goes only
  into the control-plane encrypted private artifact store.

### Runner isolation

`scripts/ci/prepare-runner-sandbox.sh` installs the Ubuntu packages for bubblewrap, OpenSSL and
curl. On ephemeral Actions VMs where AppArmor blocks unprivileged namespaces, the script loads a
temporary user-namespace grant scoped to `/usr/bin/bwrap` when needed. It leaves the system-wide
restriction in place. Both CI and the trusted workflow run `node --test tests/static/sandbox-canary.mjs`
after building packages. A failed check stops the job before the step that receives provider keys.
Never remove `--sandbox` to recover a failed run.

The host proxy accepts only the active provider's exact HTTPS inference route, `/healthz` and
`/readyz` reads at `CONTROL_PLANE_URL`, and optional registry reads. The authenticated WebSocket,
checkout, checkpoint and publication flows stay on the host. The guest has no route to the host's
loopback or an external DNS server. Its HTTP proxy variables point to a private loopback bridge.
`NO_PROXY` covers only guest loopback so tests can reach services they start in the namespace.
The extra trust certificate expires after one day and is confined to that run. A tool that ignores
these settings cannot connect directly. Limits include 32 concurrent connections, 16 MiB model
requests, 128 MiB streamed responses, a five-minute idle timeout and a 15-minute request deadline.

For Copilot, the runner checks DNS after registration and before starting Pi. OAuth runs require
outbound HTTPS from the runner host to `1.1.1.1:443` and `1.0.0.1:443` with TLS name
`cloudflare-dns.com`. The host uses
[Cloudflare DNS over HTTPS](https://developers.cloudflare.com/1.1.1.1/encryption/dns-over-https/make-api-requests/dns-json/)
for the single `api.github.com` A-record query because some hosted runners return loopback for
that name. The resolver receives no credentials. The host accepts at most 16 direct A records
in a 16 KiB response and verifies the GitHub TLS certificate separately. If the first connection
times out after 2.5 seconds or encounters a transient network error before response headers,
the host tries Cloudflare's second address once within the original five-second deadline.
Certificate errors, HTTP errors and unsafe answers stop the request. Do not add the resolver
to `SANDBOX_REGISTRY_HOSTS`.

The runner's configured DNS servers still resolve the inference endpoint from a valid cached
token or the default individual endpoint. Each DNS check has a five-second limit. An unsafe
answer stops startup before the objective is sent and appears in the console as `provider_error`
(`resume_failed` on restore). Each real connection repeats validation, including when token
refresh selects a different endpoint.

In **Diagnostics**, `Sandbox egress denied` appears once per category per run: `destination`
(unknown host/port or plaintext), `address` (unsafe DNS result), `request` (wrong route, model or
placeholder), `limit` (size), or `upstream` (DNS, connection, TLS, token exchange or unsupported
response). A message such as `Sandbox egress denied (address): copilot-token: private` identifies a
local refusal before contacting GitHub. For `copilot-token: dns-error`, check runner access to
the fixed HTTPS resolver and its response format. `copilot-individual`, `copilot-business` and
`copilot-enterprise` identify inference. Address categories include `private`, `loopback`,
`link-local`, `shared`, `reserved`, `invalid`, `empty` and `mixed`.
All answers must be public IPv4. Keep the sandbox enabled and never print the environment,
`auth.json`, resolver output or provider responses.
When adding a model, review the exact host, request path and credential scheme in
`packages/runner-bridge/src/sandbox/provider.ts` alongside the dispatch choices.

### Enable GPT-6.3 Astra for factory runs

1. Check [Copilot access](/deployment/github-setup#model-providers-github-copilot-and-multi-provider-disambiguation)
   for the runner account. Finish active runs and resolve any checkpoints you need to resume before
   upgrading Pi: restore requires the exact version recorded at capture.
2. Deploy the central workflow with Pi `1.12.0` and the matching dashboard. Append
   `github-copilot/gpt-6.3-astra` to `ALLOWED_MODELS` in the control plane's private environment and
   recreate the control-plane container. Confirm the new option in **Dispatch trusted workflow**.
3. Add that exact ID to Jira's [Agent Model field](/deployment/jira-setup#per-ticket-model-and-reasoning-effort-custom-fields-optional).
   Keep the first allowlist entry and the models in `JIRA_PROJECT_MAPPINGS` unchanged to preserve defaults.

### Connecting a target repository without adding console files

Target repositories are data checkouts only. To add `acastillo9/lora-marketplace` as a target:

1. Resolve immutable IDs: `gh api repos/acastillo9/agent-actions-console --jq .id` and
   `gh api repos/acastillo9/lora-marketplace --jq .id`.
2. Install the control-plane GitHub App on both repositories with Actions read/write and Contents
   read-only. No App key is stored in either repository.
3. Configure `GITHUB_WORKFLOW_REPOSITORY=acastillo9/agent-actions-console=<id>`,
   `ALLOWED_REPOSITORIES=acastillo9/lora-marketplace=<id>`, exact central
   `ALLOWED_WORKFLOW_REFS`, and `ALLOWED_MODELS` including `deepseek-v4.1-flash` if desired.
4. Keep workflow input choices/runtime model allowlist in the central
   `.github/workflows/superpowers-agent.yml` aligned with `ALLOWED_MODELS`; add provider
   credentials only to the central `PI_AUTH_JSON` secret after confirming the provider accepts the
   exact model ID.
5. Drain active runs from the previous same-repository workflow before upgrading the control plane
   and central workflow. Migration 7 backfills central workflow identity for historical runs.
6. Merge the central workflow/control-plane change, deploy, then dispatch a non-publishing
   manual/legacy acceptance run against an allowlisted target ref. `lora-marketplace` needs no
   `.github/workflows`, runner packages, or other console integration files.

Checkpoint, resume, permissions, publication, and Jira continue to bind the target repository;
dispatch, registration OIDC, and cancellation bind the persisted central workflow repository.

## Safe-boundary checkpoint and resume runbook

- **What is checkpointed:** only at an idle `agent_settled` boundary (Pi ready, no pending dialog,
  no active tool/subagent, no queued work, no in-flight Pi RPC request). Capture records repository
  identity, base/head SHA, branch, session id/leaf/file name, model/execution mode, protocol/bridge/
  Pi/Superpowers/companion versions, source run/lineage, artifacts manifest, message count, bounded
  last settled assistant question/message, committed bundle, tracked working patch, bounded
  untracked archive (including binary files), and session JSONL. These private artifacts are
  encrypted with AES-256-GCM in the control-plane local artifact store; browser history contains
  only bounded metadata (`checkpoint_created` summary / run detail), never session content.
- **Requesting/automatic checkpoints:** admin-only browser `Checkpoint run` sends the `checkpoint`
  command; deadline (`RUN_DEADLINE_MS`) automatically requests a checkpoint before GitHub job
  termination. Active agent work is aborted and given `checkpointSettleTimeoutMs` to settle; if a
  blocking dialog persists or a tool/agent refuses to settle, checkpoint fails closed with
  `CHECKPOINT_UNSAFE_BOUNDARY` (deadline failure finalizes `failed/checkpoint_unsafe_boundary`) and
  never captures/restores in-flight state. A successful checkpoint emits `checkpoint_created`, ends
  the old run `run_finalized` with status `checkpointed`/reason (not `completed`), preserves
  untracked files in the workspace, and writes no finish/PR metadata for the checkpoint itself.
- **Inactivity:** the runner automatically tries to save an idle, settled or restored run at the
  inactivity limit. The header warns with five minutes left. `INACTIVITY_TIMEOUT_MS=7200000`
  in the workflow repository sets two hours for later jobs unless the request overrides it.
  Preserve `X-AAC-Run-Timer` on runner WebSocket upgrades through the ingress. Both peers must
  [negotiate timer support](/reference/relay#relay-frames) for automatic idle checkpoints.
  An open blocking dialog uses `RUN_AWAITING_HUMAN_TIMEOUT_MS` instead. To preserve a long
  session, capture and restore use the message count in `get_state` and the leaf from `get_entries`
  with a saved entry cursor. The 16 MiB session limit and 32 MiB total remain strict; an oversized
  or failed upload cannot produce a resumable success.
- **Resuming:** admin-only `Resume from checkpoint` in `CheckpointCard` (or `POST /api/runs` with
  `resumeFromRunId` and optional `pendingAnswer`) validates the source repository/allowlist/
  checkpoint availability/active-resume guard, creates a new pending run with lineage/resume
  reference, and dispatches the fixed workflow with `control_plane_run_id`/`resume_from_run_id`
  and `target_ref` equal to the checkpoint base SHA. The new run inherits the source supervision
  policy and skips automatic bootstrap. Select **Start run** once the runner connects. The runner
  downloads the artifacts with its bound session, verifies versions/model/mode/session JSONL and
  restores Git first (fails closed on base mismatch, dirty workspace, branch conflict, wrong remote
  identity, corrupt bundle/patch or unsafe untracked path). It starts Pi with `--session <restored file>`
  and verifies session id, leaf, file path and message count via supported state/entries
  RPC APIs. An optional plain-text answer is delivered once and `checkpoint_restored` records
  whether it was sent. For `factory_v1`, review the design and plan again, rerun checks and request
  a fresh finish decision. The PR preview pairs the original target branch with the saved base SHA.
  PR follow-ups resume as `factory_v1` and cannot publish or update a PR.
  The old run remains immutable/read-only and its checkpoint metadata becomes `restored`;
  `resume_failed` finalizes a failed new run without auto-approval.
- **Never automatic:** restore never resumes in-flight tools/subagents/commands/dialogs, never
  auto-approves/rejects silently, never auto-merges/pushes/creates PRs, never discards uncommitted
  files (no clean/reset/stash/delete/overwrite), and never repeats a prior push/PR side effect.
  Operators must make fresh explicit decisions/actions after resume. A live runner process cannot
  be resumed.
- **Troubleshooting:** `INVALID_REGISTRATION`/`RUN_ALREADY_FINISHED` on resume registration means
  checkpoint expired/restored/mismatch or run finalized; `CHECKPOINT_UNSAFE_BOUNDARY` means active
  tool/dialog/unsettled work; `CHECKPOINT_CORRUPT`/`CHECKPOINT_INCOMPATIBLE`/
  `CHECKPOINT_CONFLICT`/`CHECKPOINT_REPOSITORY_MISMATCH` indicate failed verification/workspace
  conflict/identity mismatch; `CHECKPOINT_TOO_LARGE`/`CHECKPOINT_LIMIT` indicate capture beyond
  bounds (the run should be resumed in smaller scoped work or from a clean commit). Check
  `GET /api/runs/:id` (`checkpoint`/`checkpointStatus`/`resumeFromRunId`), run events, and admin
  `GET /api/audit?runId=...`.

## Limits, redaction, audit, metrics, retention

- **Limits:** protocol command <= 256 KiB (`OVERSIZED_MESSAGE`), event persisted <= `MAX_EVENT_BYTES`,
  frame/message/objective/summary/error/artifact/path/checkpoint bounds, per-connection operator/
  runner message rate windows (`RATE_LIMITED`/`OVERLOADED`), bounded pending message/event queues,
  operator buffer/event bounds (close 1013), runner outbox bounds, dispatch timeout/concurrency/
  rate limits, checkpoint upload/download total/per-artifact limits (32/16 MiB defaults), and
  `MAX_EVENTS_PER_RUN`. Flooding/oversize/rate violations return typed errors or scoped closes
  without stalling other runs.
- **Redaction:** configured secret values from environment/secrets plus common patterns (GitHub/
  OpenAI-style tokens, JWTs, bearer/Authorization/cookie headers, runner/operator session tokens,
  key=value secret fields, private-key blocks) are applied runner-side and centrally at the control
  plane before persistence/broadcast/ack (deterministic so retry hashes match), to audit/error
  details, and to bounded previews/artifacts. This is best-effort and **does not guarantee complete
  secret detection**; treat run outputs/session/checkpoint data as private sensitive data. Never
  stream environments, log credentials, or commit secrets.
- **Metrics:** content-free admin-only metrics (`/api/metrics` JSON or `?format=prometheus`) cover
  connection counts, reconnects, events persisted/rejected, bytes, lag/duration, rate limits, queue
  depth, dispatch/checkpoint/retention counts, storage usage; no event content, prompts, tokens, or
  user identity.
- **Retention:** default 30 days for ended runs/events/commands/checkpoints/artifacts and 365 days
  for append-only audit metadata; schedule `--retention-cleanup`. Audit rows keep actor/action/
  target/result/correlation and redacted bounded details without secrets; updates/deletes are
  rejected by trigger except the maintenance purge path. All times/durations are UTC.

## Protocol limits and structured errors

- Incoming WebSocket message <= 256 KiB (`OVERSIZED_MESSAGE`); invalid UTF-8/JSON -> `INVALID_JSON`;
  schema failures -> `VALIDATION_ERROR`; unknown types -> `UNKNOWN_COMMAND`; version mismatch ->
  `UNSUPPORTED_PROTOCOL_VERSION`; reuse of a `commandId` for another payload ->
  `DUPLICATE_COMMAND_ID`; wrong stream mode -> `STREAMING_MODE_REQUIRED`.
- Authorization/rate/checkpoint errors include `FORBIDDEN`, `RATE_LIMITED`,
  `CHECKPOINT_UNSAFE_BOUNDARY`, `CHECKPOINT_FAILED`, `RESUME_FAILED`. HTTP auth errors include
  `UNAUTHORIZED`, `ORIGIN_NOT_ALLOWED`, `TOKEN_IN_QUERY_NOT_ALLOWED`, `TOKEN_AUTH_DISABLED`,
  `OAUTH_STATE_INVALID`, `OAUTH_DENIED`, `OAUTH_FAILED`, `NOT_AUTHORIZED`; dispatch errors include
  `REPOSITORY_NOT_ALLOWED`, `REPOSITORY_FORK_NOT_ALLOWED`, `MODEL_NOT_ALLOWED`,
  `IDEMPOTENCY_CONFLICT`, `DISPATCH_RATE_LIMITED`, `TOO_MANY_ACTIVE_RUNS`, `DISPATCH_FAILED`,
  `DISPATCH_NOT_CONFIGURED`, `GITHUB_API_ERROR`, `CANCEL_FAILED`, `CHECKPOINT_UNAVAILABLE`,
  `CHECKPOINT_ALREADY_RESUMING`.
- Dialog errors: `DIALOG_NOT_FOUND`, `DIALOG_ALREADY_RESOLVED`, `INVALID_DIALOG_RESPONSE`.
- Run/Pi errors: `RUN_NOT_STARTED`, `RUN_NOT_STARTABLE`, `RUN_STOPPING`, `PI_UNAVAILABLE`,
  `PI_COMMAND_FAILED`, `PI_TIMEOUT`, `INTERNAL_ERROR`. Relay frames report typed `runner_error`
  codes (`INVALID_FRAME`, `INVALID_REGISTRATION`, `RUN_ALREADY_CONNECTED`,
  `RUN_ALREADY_FINISHED`, `SEQUENCE_CONFLICT`, `SEQUENCE_GAP`, `FRAME_TOO_LARGE`, `OVERLOADED`,
  etc.). Connection-scoped events/transient control acks/errors use `sequence: 0` and are never
  persisted.
- Replay: cursor before retained history emits `replay_gap` (`cursor_before_oldest`); wrong runId
  (`run_changed`); cursor ahead (`cursor_ahead`). Control-plane durable history lives in PostgreSQL
  until retention cleanup.

## Recovery and shutdown behavior

- **Browser loss:** Pi keeps running and logging; reconnect/resume replays missed durable events.
  Access removal is denied within the permission-cache bound even on open WebSockets. Slow client
  connects close with 1013; reconnecting resumes.
- **Control plane/network loss:** Pi continues; bounded runner outbox retries/resyncs on reconnect
  using session/OIDC auth. Repeated failures back off with jitter. If the runner cannot report for
  `RUNNER_OFFLINE_TIMEOUT_MS`, the control plane marks `failed/runner_unreachable` (or
  `cancelled/cancelled` when an operator cancellation was requested), revokes runner sessions, and
  rejects late runner connections. A control-plane restart preserves PostgreSQL state,
  encrypted artifact store, sessions (hashes), audit, and checkpoints; operator replay works.
- **Pi crash:** pending Pi requests reject (`PI_UNAVAILABLE`/`PI_PROCESS_EXIT`),
  `process_exit(expected:false)` is logged, state becomes `failed`, remote lifecycle finalizes
  `failed/pi_exit` with redacted artifacts and no orphan child. A failed Phase 1 bridge cannot
  restart; start a new bridge/run (or resume from a checkpoint if one exists).
- **Abort vs cancellation vs checkpoint vs finish:** `abort` (optional `clearQueue`) stops active
  Pi work and leaves the session ready; `Cancel run` (admin, GitHub API or local pending cancel) is
  authorized/audited workflow cancellation distinct from abort; `Checkpoint run`/deadline stops new
  work, waits for safe boundary, stores encrypted checkpoint, and marks the run `checkpointed`;
  `Finish run` sends shutdown lifecycle completion. None auto-approves or auto-pushes/merges.
- **Deadlines/timeouts:** deadline triggers safe-boundary checkpoint/finalization before GitHub
  termination; idle checkpoint success finalizes `checkpointed/checkpoint_inactivity`. Ineligible
  inactive runs finalize `failed/inactivity_timeout`; pending dialogs use
  `failed/awaiting_human_timeout` without auto-approval; deadline with unresolved blocking dialog/
  tool finalizes `failed/checkpoint_unsafe_boundary`. Startup failure cleans up the child.
- **Shutdown:** browser shutdown/CLI signals reject new prompts, close Pi stdin, wait grace/escalate
  SIGTERM/SIGKILL if needed, close sockets/server, and leave no Pi child. Remote finalization waits
  for durable terminal-event acknowledgment carrying canonical `acceptedOutcome` (bounded), rewrites
  `run-summary.json` from it, and exits from it; missing/malformed/mismatched/timeout or
  accepted failure exits nonzero. A reconnect that still has the pending final event retries only
  that event idempotently; unacknowledged/unreachable runs are covered by offline timeout. Upgrade
  control plane and runner together for the final-outcome contract. Artifact/key backups and
  retention maintenance require no running browser.

## Phase 3 dashboard, companion extension, and artifacts (preserved)

- Companion extension (`packages/pi-extension/src/index.ts`) loaded with pinned Superpowers:
  `report_superpowers_phase` (ack-only), `request_superpowers_approval` (structured dialog choices,
  never auto-approve; cancellation/timeout is non-approval), `report_verification` (agent-reported
  label), `/superpowers-companion-status`; context injection survives compaction; command guard
  blocks destructive Git/`gh pr merge` and push/PR until explicit approved finish choice
  (defense-in-depth pattern guard, not a sandbox).
- Evidence sources `reported`/`observed`/`inferred`/`unknown`, workflow phases distinct from
  run/transport states, deterministic projection from durable events, conflicts retained,
  approvals require explicit choice backed by answered dialog, finish options match environment
  (detached CI disables local merge/publish), artifacts read only from known Superpowers locations
  plus bounded read-only Git views, traversal/symlink escapes rejected, caps/truncation/binary/
  oversized notices surfaced, text-only rendering (no raw HTML, no remote images, HTTPS-only links).
- Dashboard components preserved: `RunHeader`, `PhaseStepper`, `ApprovalCard`, `FinishCard`,
  `ExecutionModeCard`, `ArtifactPanel`, `MarkdownArtifact`, `TaskBoard`, `ReviewTimeline`,
  `VerificationPanel`, `DiffPanel`, conversation/dialogs/composer/tool console; Phase 4 adds
  `NewRun`, `CheckpointCard`, GitHub OAuth login option, admin cancel/checkpoint controls.

## Known limitations and residual risks

- Redaction is deterministic best-effort for configured secret values/common patterns, not
  complete secret detection; a malicious model/repository can encode or invent unknown secret
  formats. Treat outputs/artifacts/session data as sensitive private data protected by access
  control/encryption.
- Trust the allowlisted repositories/refs. Guest code can change the working tree, use model
  quota and send data to the selected model or permitted registries. Checkpoint/restore fails
  closed on conflicts, corruption, version or repository mismatch.
- Single control-plane instance/PostgreSQL/artifact volume with no multi-instance HA or
  multi-region failover; accepted limits are single-node/no HA, one Jira site initially, best-effort
  redaction (not complete secret detection), trusted repositories/refs only, explicit human
  design/plan/finish/publish approval, no auto-merge/Jira Done, and no auto-requeue/auto-resume.
  Host-owned systemd user timers provide one monitored paired backup, one retention cleanup, and a
  15-minute content-free monitor with RPO 24h / RTO 4h and owner/on-call `acastillo9`; off-host copy
  and real external alert delivery remain owner-accepted **BLOCKED** local-only interims until the
  2027-01-10 follow-up. Restore/drills are documented and drilled; protect secrets/backup/artifact
  volumes.
- Cross-run resume is implemented only at safe `agent_settled` boundaries; live processes/in-flight
  tools/subagents/commands/blocking dialogs are never suspended/restored. Deadline/awaiting-human
  timeouts may end a long wait at the configured deadline/checkpoint boundary. Prior push/PR side
  effects are never replayed automatically.
- Production GitHub OAuth/OIDC/App flows were initially verified with generated keys/local GitHub
  API fixtures and a disposable Docker/Compose/Caddy production acceptance deployment on 2026-12-21
  (temporary Cloudflare tunnel, real GitHub OAuth login + least-privilege App dispatch + GitHub OIDC
  runner handshake; OIDC immutable-ID `sub` claim fix `6504002`). Production readiness Phases 1–5
  then deployed and validated the persistent Hostinger VPS single-node deployment, selected
  Cloudflare Tunnel/loopback `console-ingress` topology, Jira/publication rollout, schedules,
  retention, disposable restore/key-rotation drill, and monitoring. Disposable GitHub App
  registrations `6417183`/`6366879` were reported deleted by the owner on 2026-12-27
  (owner-attested, not API-reverified by the agent); production Apps `6418365`/`6330513` remain in
  use. See [production-readiness Phase 2](/verification/production-readiness-phase-2-vpc-release),
  [Phase 3](/verification/production-readiness-phase-3-hosted-publication),
  [Phase 4](/verification/production-readiness-phase-4-jira-rollout), and
  [Phase 5](/verification/phase-5).
- Phases/tasks/verification remain best-effort model/event driven; evidence sources never imply
  authority, and unrelated successful commands/documents never prove approval or green tests.
  Baseline execution is inline; subagent/task capability is reported unavailable unless observed.
  `factory_v1` completion gates are host-owned durable policy. Pi/Superpowers and the companion
  extension share the sandboxed checkout. Plans 1–4 implement automatic bootstrap/`factory_v1`,
  secure hosted publication via a separate fixed Publisher App and verified receipts, signed Jira
  intake, and transactional Jira
  lifecycle outbox sync; only verified correlated publication receipts move issues to In Review
  (never auto-merge/Done). Publication requires a branch-like base ref and default-denies only
  `.github/workflows/**`; other sensitive paths need operator policy/manual handling. Publisher
  App/Jira/control-plane credential compromise remains critical.
- Artifact previews are bounded and stored as durable preview events; the encrypted artifact store
  holds private checkpoint/session and publication bundle artifacts (not arbitrary repository
  browsing/downloads). GitHub Actions artifact upload remains bounded/redacted with 7-day retention.
- Local automated/drill/live acceptance used macOS arm64/Node 22.23.1/PostgreSQL 18.7; the
  reference Docker/Compose/Caddy stack was initially validated via Colima/Linux containers on
  2026-12-21, and the persistent single-node Hostinger VPS production deployment was validated by
  production-readiness Phases 2–5. Other OSes and multi-instance topologies remain unverified.

## Opt-in live checks

```bash
./scripts/prepare-superpowers.sh
LIVE_EVIDENCE_PATH=.local/phase4-live-smoke-evidence.json \
LIVE_SCREENSHOT_PATH=.local/phase4-live-smoke-evidence.png \
pnpm live:smoke
```

The live smoke uses real Pi + pinned Superpowers through the browser UI against a temporary copy of
`tests/fixtures/target-repo`, makes paid model calls, and writes git-ignored evidence. It is not
part of the automated gate. Phase 3 live acceptance procedure/status is in
[verification/phase-3.md](verification/phase-3.md); Phase 4 evidence/drills are in
[verification/phase-4.md](verification/phase-4.md).
