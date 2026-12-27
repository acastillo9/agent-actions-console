---
title: Production Deployment
description: Deploy the reference single-node control plane with Docker Compose, PostgreSQL, and Caddy TLS.
outline: deep
---

# Production deployment

This guide deploys the reference single-node stack. Complete [GitHub setup](/deployment/github-setup)
in parallel so the required credentials and allowlists are ready before startup.

::: warning Production trust boundary
Only allowlist central workflow and target repositories/refs you trust. The central workflow
builds trusted console source first, brokers one-time read-only target checkout access, and runs Pi
only in the target checkout with model credentials and the job's OS permissions. The system does not
make untrusted target repository or pull-request code safe.
:::

## Prerequisites

- A host with Docker Engine and Compose v2.
- A DNS name pointing at the host and inbound ports 80/443 available for Caddy's certificate flow.
- This repository checked out on the host.
- GitHub OAuth/App/OIDC configuration from [GitHub setup](/deployment/github-setup).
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
ALLOWED_MODELS=kimi-k3.1-pro,deepseek-v4.1-flash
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
the control-plane container reads `.env.production`. Pass the same file for interpolation:

```bash
docker compose --env-file .env.production up -d --build
docker compose --env-file .env.production ps
```

What starts:

- `postgres` on the private `internal` network with a health check and persistent `pgdata` volume.
- `control-plane` built from the local Dockerfile (Node 22.23.1 plus `git` and a baked executable
  Publisher askpass helper, required by the fixed publisher's isolated temp repositories), with a
  read-only root filesystem, dropped capabilities, tmpfs `/tmp` (kept `noexec`), and the private
  `artifacts` volume. It waits for PostgreSQL health.
- `caddy` publishing ports 80/443, obtaining TLS certificates, adding HSTS and security headers, and
  proxying to `control-plane:4320`.

Migrations run automatically under an advisory lock and are idempotent.

## 3. Verify health and TLS

```bash
curl -fsS "https://console.example.com/healthz"
curl -fsS "https://console.example.com/readyz"
```

- `/healthz` returns protocol metadata and service identity; it contains no secrets.
- `/readyz` returns `{ "ready": true }` only when PostgreSQL answers.

Both are liveness/readiness endpoints. Every run, artifact, WebSocket, audit, metrics, and session
route requires authentication.

Check container logs for configuration errors without printing secrets:

```bash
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

- Install one console-owned backup timer and one retention timer and run the
  [Phase 5 operations validation](/verification/phase-5): copy
  `deploy/ops.env.example` to `/home/acastillo/.config/agent-actions-console/ops.env` (`0600`,
  outside the repo), populate non-secret thresholds and host-only alert/off-host settings privately,
  then run `scripts/ops/install-user-units.sh` and verify
  `systemctl --user list-timers --all` shows exactly one backup timer, one retention timer, and
  one monitor timer. Do not add duplicate cron jobs.
- Configure and verify [backups, off-host copy, restore drills, retention, key rotation, and
  alerts](/deployment/backup-and-retention). Keep the artifact encryption key ring in the approved
  external secret manager separately from backups and retain previous keys for the full artifact
  retention window; never paste credentials/keys into chat or commit them.
- Confirm the selected ingress topology in the host runbook (for example Cloudflare Tunnel to a
  loopback-only `console-ingress` Caddy container, without starting base Compose Caddy on host ports
  80/443) and preserve unrelated host applications.
- Decide who is in `APPROVER_GITHUB_LOGINS` and `ADMIN_GITHUB_LOGINS`.
- Protect the artifact volume, `.env.production`, host-side operations config, backups, and the
  encryption key ring; set modes `0600`/`0700` and restrict host access.
- Restrict network access to the host and review GitHub App installation scope.
- Establish a key-rotation and credential-revocation procedure and confirm the alert owner,
  RPO/RTO, and maintenance-window approval process.

## Updating the deployment

1. Back up PostgreSQL and the artifact volume.
2. Review new configuration requirements and migrations.
3. Build and restart the stack:

   ```bash
   docker compose --env-file .env.production up -d --build
   ```

4. Verify `/readyz`, sign-in, run history, dispatch, and artifact decryption.
5. Keep previous artifact encryption keys available while old checkpoints remain readable.

## Known deployment limits

- Single-node availability only; no built-in HA or multi-region failover.
- No automatic artifact-store garbage collection beyond scheduled retention cleanup.
- The reference stack has been validated on Linux containers via macOS arm64/Colima; other
  topologies require your own acceptance testing.
- GitHub-hosted job lifetime is limited; the runner enforces a shorter deadline with a finalization
  reserve.
- Production is not a sandbox for untrusted code. See the [threat model](/threat-model#out-of-scope-residual-risks-to-accept).
