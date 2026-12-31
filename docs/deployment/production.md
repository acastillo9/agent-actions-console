---
title: Production Deployment
description: Deploy the single-node control plane with Docker Compose, PostgreSQL, and either the selected Cloudflare Tunnel/console-ingress topology or reference direct Caddy TLS.
outline: deep
---

# Production deployment

This guide deploys the single-node stack. The **selected production topology** uses Cloudflare
Tunnel → loopback-only `console-ingress` Caddy (`127.0.0.1:4330` → `control-plane:4320`) and does
**not** start base Compose Caddy on host ports 80/443. The base Compose `caddy` service remains the
**reference direct-TLS** variant for a dedicated host with free inbound ports 80/443. Sanitized
templates live at `deploy/docker-compose.proxy.example.yml`, `deploy/Caddyfile.ingress`, and
`deploy/cloudflare-tunnel.example.yml`. Complete
[GitHub setup](/deployment/github-setup) in parallel so the required credentials and allowlists are
ready before startup.

::: warning Production trust boundary
Only allowlist central workflow and target repositories/refs you trust. The central workflow
builds trusted console source first, brokers one-time read-only target checkout access, and runs Pi
in a [Linux sandbox](/architecture#linux-runner-sandbox). The host holds the provider credentials.
Guest code can still modify the checkout and send content to allowed services.
:::

## Prerequisites

- A host with Docker Engine and Compose v2.
- For the **selected production topology**: a Cloudflare Tunnel (or equivalent HTTPS ingress)
  routed to `127.0.0.1:4330`, a host-local `docker-compose.proxy.yml` adapted from `deploy/` with
  the loopback `console-ingress` service, and no competing Caddy on host ports 80/443.
- For the **reference direct-TLS variant only**: a DNS name pointing at the host and inbound ports
  80/443 available for Caddy's certificate flow.
- This repository checked out on the host.
- GitHub OAuth/App/OIDC configuration from [GitHub setup](/deployment/github-setup), and optional
  Publisher/Jira configuration from [Jira setup](/deployment/jira-setup).
- Random, high-entropy values for PostgreSQL, `SESSION_SECRET`, and `ARTIFACT_ENCRYPTION_KEY`.

## 1. Prepare private configuration

```bash
cp deploy/env.production.example .env.production
chmod 600 .env.production
```

Fill every required value. At minimum:

```dotenv
PUBLIC_URL=https://console.example.com
PUBLIC_DOMAIN=console.example.com
POSTGRES_PASSWORD=<long random password>
SESSION_SECRET=<at least 32 random characters>
COOKIE_SECURE=true
GITHUB_OAUTH_CLIENT_ID=<oauth client id>
GITHUB_OAUTH_CLIENT_SECRET=<oauth client secret>
GITHUB_OIDC_AUDIENCE=<control-plane-specific audience>
GITHUB_APP_ID=<github app id>
GITHUB_APP_PRIVATE_KEY="-----BEGIN PRIVATE KEY-----\n...\n-----END PRIVATE KEY-----"
GITHUB_WORKFLOW_REPOSITORY=your-org/agent-actions-console=999999999
ALLOWED_REPOSITORIES=your-org/your-target=123456789
ALLOWED_WORKFLOW_REFS=refs/heads/main
ALLOWED_MODELS=opencode-go/kimi-k3.1-pro,opencode-go/deepseek-v4.1-flash,github-copilot/gemini-4-neon,github-copilot/gpt-6.3-astra
ARTIFACT_ENCRYPTION_KEY=<32-byte base64 or 64-hex key>
```

Useful key generation commands:

```bash
openssl rand -base64 32   # ARTIFACT_ENCRYPTION_KEY
openssl rand -hex 32      # SESSION_SECRET (or another long random value)
```

Never commit `.env.production`, paste real credentials into logs, or reuse the example values.
`GITHUB_APP_PRIVATE_KEY` accepts literal `\n` escapes in the env file.

Review the complete variable list in the [configuration reference](/reference/configuration).

## 2. Start the stack

Compose needs the interpolation variables (`POSTGRES_PASSWORD`, `PUBLIC_URL`, `PUBLIC_DOMAIN`) and
the control-plane container reads `.env.production`. Pass the same file for interpolation. Never
run an unqualified `docker compose up` on a host with a shared proxy: it would start base Compose
Caddy on ports 80/443.

Selected production host (host-local proxy overlay, explicit services):

```bash
docker compose --env-file .env.production \
  -f docker-compose.yml -f docker-compose.proxy.yml \
  up -d --build postgres control-plane console-ingress
docker compose --env-file .env.production \
  -f docker-compose.yml -f docker-compose.proxy.yml ps
```

Reference direct-TLS variant (dedicated host; ports 80/443 must be free):

```bash
docker compose --env-file .env.production up -d --build postgres control-plane caddy
docker compose --env-file .env.production ps
```

What starts:

- `postgres` on the private `internal` network with a health check, memory/CPU/PID caps, and
  persistent `pgdata` volume.
- `control-plane` built from the multi-stage `Dockerfile` (prod-only Node 22.23.1 Alpine runtime
  `< 300 MB` with `git`, `ca-certificates`, and the baked executable Publisher askpass helper; zero
  devDependencies), with a Docker `/healthz` healthcheck, memory/CPU/PID caps, read-only root
  filesystem, dropped capabilities, tmpfs `/tmp` (kept `noexec`), and the private `artifacts`
  volume. It waits for PostgreSQL health.
- `console-ingress` (selected production overlay): pinned `caddy:2.10.2-alpine` loopback-only Caddy
  container on `127.0.0.1:4330 -> 8080`, healthcheck, memory/CPU/PID caps, read-only,
  `cap_drop: ALL`, `no-new-privileges`, security headers, proxying to `control-plane:4320` behind
  Cloudflare Tunnel; base Compose `caddy` is not started.
- `caddy` (reference direct-TLS variant only): pinned `caddy:2.10.2-alpine` publishing ports 80/443,
  memory/CPU/PID caps, obtaining TLS certificates, adding HSTS and security headers, and proxying
  to `control-plane:4320`.

Migrations run automatically under an advisory lock and are idempotent.

## 3. Verify health and TLS

```bash
curl -fsS "https://console.example.com/healthz"
curl -fsS "https://console.example.com/readyz"
```

- `/healthz` returns protocol metadata, service identity, and safe public rollout flags; it
  contains no secrets.
- `/readyz` returns `{ "ready": true }` only when PostgreSQL answers.

Both are liveness/readiness endpoints. Run, artifact, WebSocket, audit, and metrics routes require
an authenticated operator session; `/api/session` is unauthenticated auth-mode/rollout discovery,
and the Jira webhook uses HMAC authentication when enabled.

Check container logs for configuration errors without printing secrets:

```bash
# Selected production host:
docker compose --env-file .env.production \
  -f docker-compose.yml -f docker-compose.proxy.yml \
  logs --tail=100 control-plane console-ingress

# Reference direct-TLS variant:
docker compose --env-file .env.production logs --tail=100 control-plane caddy
```

## 4. Verify the browser flow

1. Open `https://console.example.com`. Production shows GitHub sign-in.
2. Sign in as a user with access to at least one allowlisted repository.
3. Confirm the run list shows only repositories and runs authorized for that user.
4. Sign out and verify the session is revoked.

GitHub OAuth uses a single-use state and nonce cookie, server-side code exchange, and an opaque
session token sent only as an `HttpOnly; SameSite=Strict; Secure` cookie. Login rotates any
previous session; logout revokes the current one.

## 5. Verify dispatch and runner registration

1. Sign in as an admin or an explicit `ADMIN_GITHUB_LOGINS` user with current repository access.
2. Dispatch the trusted workflow from the console or trigger it manually with a valid
   `control_plane_run_id` from the browser.
3. Confirm the pending run becomes `runner_connecting` and then `ready`/`running`.
4. Confirm a mismatched repository, fork, model, workflow ref, or user without the admin role is
   denied and audited.
5. Verify the runner OIDC audience matches `CONTROL_PLANE_OIDC_AUDIENCE` and the workflow has
   `id-token: write`.

Browser dispatch creates a pending run before calling GitHub and uses an idempotency key. A runner
that never connects times out to `failed/dispatch_timeout`.

## 6. Verify checkpoints before relying on resume

Use a disposable allowlisted repository and run:

1. Start a supervised run and wait for it to settle at an idle boundary.
2. Select **Checkpoint run** as an admin.
3. Confirm the run ends `checkpointed`, the checkpoint summary appears, and no session JSONL is
   shown in browser history.
4. Resume from the checkpoint and confirm a **new** run is created, the old run remains immutable,
   and Git/session verification succeeds.
5. Confirm an active tool or blocking dialog causes `CHECKPOINT_UNSAFE_BOUNDARY` rather than an
   unsafe capture.

## 7. Finish operational setup

Before admitting operators:

- Install one console-owned backup timer, one retention timer, and one monitor timer and run the
  [Phase 5 operations validation](/verification/phase-5): on the validated host copy
  `deploy/ops.env.example` to `/home/acastillo/.config/agent-actions-console/ops.env` (`0600`,
  outside the repo), populate non-secret thresholds and host-only alert/off-host settings privately,
  then run `scripts/ops/install-user-units.sh` and verify
  `systemctl --user list-timers --all` shows exactly one backup timer, one retention timer, and
  one monitor timer. Do not add duplicate cron jobs.
- Configure and verify [backups, off-host copy, restore drills, retention, key rotation, and
  alerts](/deployment/backup-and-retention). **Current Phase 5 status (2026-12-27):** local paired
  backups (daily `03:30` UTC), retention (`04:30` UTC), and the 15-minute content-free monitor are
  active; RPO 24h / RTO 4h; alert/on-call owner `acastillo9`. Encrypted off-host copy
  (`AAC_OFFHOST_ENABLED=false`) and real external alert delivery (`AAC_ALERT_ENABLED=false`, local
  sanitized `logs/alerts.log`/journal only) are owner-accepted **BLOCKED** interims with follow-up
  target 2027-01-10. Keep the artifact encryption key ring in the approved external secret manager
  separately from backups and retain previous keys for the full artifact retention window; never
  paste credentials/keys into chat or commit them.
- Confirm the selected ingress topology in the host runbook and preserve unrelated host
  applications. The validated production topology is Cloudflare Tunnel → loopback-only
  `console-ingress` Caddy (`127.0.0.1:4330`) → `control-plane:4320`; do not start base Compose Caddy
  on ports 80/443. Use the templates in `deploy/` to recreate/verify the host-local overlay; record
  the actual Cloudflare route and host-local `.local/console-ingress/` files in backups.
- Decide who is in `APPROVER_GITHUB_LOGINS` and `ADMIN_GITHUB_LOGINS`.
- Protect the artifact volume, `.env.production`, host-side operations config, backups, and the
  encryption key ring; set modes `0600`/`0700` and restrict host access.
- Restrict network access to the host and review GitHub App installation scope; install the
  optional Publisher App only on exact allowlisted repositories if hosted publication is enabled.
- Confirm the key-rotation and credential-revocation procedure, alert owner, RPO/RTO, and
  maintenance-window approval process (separate approval required for production restore,
  credential rotation, or old-key removal).

## Updating the deployment

### Automated deployment via GitHub Actions (default)

Pull requests targeting `main` run `.github/workflows/ci.yml` → `.github/workflows/verify.yml`
(full read-only gate: lint, typecheck, unit/static security tests, build, PostgreSQL 18.7
integration tests, VitePress docs tests, and Playwright E2E, with zero paid model calls and zero
production secrets). Direct pushes to `main` are blocked by branch protection; every merge to
`main` triggers `.github/workflows/deploy.yml`:

1. Re-runs the full `.github/workflows/verify.yml` gate (skips image push and VPS swap on
   `docs/`-only edits).
2. Builds and publishes the slim multi-stage `control-plane` OCI image to GHCR
   (`ghcr.io/acastillo9/agent-actions-console-control-plane:sha-<40-hex-sha>`) with the exact
   `org.opencontainers.image.revision` label (the only job in `deploy.yml` with `packages: write`).
3. Connects from the `main`-only GitHub **`production`** environment over OpenSSH with pinned host
   keys (`StrictHostKeyChecking=yes`) and a dedicated Ed25519 deploy key restricted by OpenSSH
   `command="/home/acastillo/.local/bin/aac-deploy-trigger",restrict` (`scripts/ops/deploy-trigger.sh`).
4. The host wrapper verifies the 40-char commit SHA is an ancestor of `origin/main` and executes
   `scripts/ops/deploy.sh deploy <sha>`, which:
   - Acquires an exclusive `deploy` lock and triggers a verified pre-change paired backup
     (`agent-actions-console-backup.service`).
   - Tags the current `:local` image as `rollback-<UTC>-<shortsha>`, fast-forwards `/opt/agent-actions-console`
     to `<sha>`, and pulls `ghcr.io/acastillo9/agent-actions-console-control-plane:sha-<sha>` after
     verifying `org.opencontainers.image.revision == <sha>` (falling back to a local multi-stage
     build in default `auto` mode if the registry image is unreachable) while the live container
     keeps serving.
   - Drains any active publication leases (bounded), recreates only `control-plane` with
     `--env-file .env.production -f docker-compose.yml -f docker-compose.proxy.yml up -d --no-deps --no-build --force-recreate control-plane`,
     and verifies Docker health status plus loopback `127.0.0.1:4320`/`4330` and public
     `https://console.acastillo.dev` `/healthz` + `/readyz` plus unauthenticated `401` on `/api/runs`.
   - Automatically rolls back to `rollback-<UTC>-<shortsha>` and resets the checkout if verification
     fails (without touching PostgreSQL data or migrations), emits a content-free alert, and fails
     the workflow.
   - Refreshes the approved Phase-5 baseline (`scripts/ops/install-user-units.sh`), runs
     `scripts/ops/monitor.sh`, prunes older auto-created/legacy rollback tags and stale GHCR
     `sha-*` tags (keeping the latest 5 rollback tags), and prunes dangling images plus BuildKit
     cache beyond `AAC_DEPLOY_BUILDER_CACHE_KEEP_STORAGE` (default `2GB`).

To roll back manually, trigger `.github/workflows/deploy.yml` via `workflow_dispatch` with
`action: rollback` and an existing `rollback_tag` (or run `scripts/ops/deploy.sh rollback <tag>` on
the host).

### Manual update procedure (fallback)

1. Take and verify a pre-change backup: `systemctl --user start agent-actions-console-backup.service`
   (or `scripts/ops/backup.sh <dir>` then `scripts/ops/verify-backup.sh <dir>`).
2. Review new configuration requirements and migrations; keep rollback image tag/reference.
3. Build/recreate only the console control plane on the selected production host:

   ```bash
   docker compose --env-file .env.production \
     -f docker-compose.yml -f docker-compose.proxy.yml \
     build control-plane
   docker compose --env-file .env.production \
     -f docker-compose.yml -f docker-compose.proxy.yml \
     up -d --no-deps --force-recreate control-plane
   ```

   Never run an unqualified `up`. For the reference direct-TLS variant only, use
   `--env-file .env.production up -d --build control-plane caddy` with ports 80/443 free.
4. Verify loopback `http://127.0.0.1:4330/healthz`/`/readyz` and public health/readiness, sign-in,
   run history, dispatch, rollout flags, auth denial on `/api/runs`, artifact decryption, and
   unaffected host applications.
5. Refresh the approved operations baseline (`scripts/ops/install-user-units.sh`).
6. Keep previous artifact encryption keys available while old checkpoints/publication artifacts
   remain within retention; never remove old keys or restore over production without a separate
   approved maintenance plan.

## Known deployment limits

- Single-node availability only; no built-in HA or multi-region failover.
- One Jira Cloud site initially; multi-site support is future work.
- Redaction is best-effort, not complete secret detection; treat outputs/artifacts/checkpoint data
  as sensitive private data protected by access control/encryption.
- Trusted repositories/refs only; restrict optional package registry access to reviewed hosts.
- Human approval is required for design/plan/finish/publish; no auto-merge, Jira Done/resolved, PR
  review automation, auto-requeue, or auto-resume.
- No automatic artifact-store garbage collection beyond scheduled retention cleanup.
- Local paired backups and local sanitized alerts are active; encrypted off-host copy and real
  external alert delivery are **BLOCKED** owner-accepted interims until the 2027-01-10 follow-up.
- The reference stack was initially validated on Linux containers via macOS arm64/Colima; the
  persistent single-node Hostinger VPS production deployment was validated by production-readiness
  Phases 2–5. Other operating systems and multi-instance topologies require independent validation.
- GitHub-hosted job lifetime is limited; the runner enforces a shorter deadline with a finalization
  reserve.
- Review the [residual risks](/threat-model#out-of-scope-residual-risks-to-accept) before adding targets.
