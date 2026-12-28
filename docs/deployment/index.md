---
title: Deployment Overview
description: Choose between local development and the reference single-node production deployment.
outline: deep
---

# Deployment overview

Agent Actions Console has two deployment shapes:

1. **Local loopback bridge** for single-user development and evaluation.
2. **Containerized single-node control plane** for production supervision of GitHub Actions
   workflows.

The production reference stack is deliberately small and fail-closed. It is not a multi-instance,
high-availability, or multi-region deployment.

## Reference production topology

```mermaid
flowchart TB
  Internet["Operators and GitHub Actions runners"] -->|"HTTPS / WSS :443"| Caddy["Caddy TLS proxy"]
  Caddy --> CP["Control plane container :4320"]
  CP --> PG[("PostgreSQL 18.7 volume")]
  CP --> Artifacts[("Encrypted artifact volume")]
  CP -->|"Outbound HTTPS"| GitHub["GitHub OAuth / API / Actions"]
```

**Selected production topology (validated on the single-node host):**

```mermaid
flowchart TB
  Internet["Operators and GitHub Actions runners"] -->|"HTTPS / WSS"| CF["Cloudflare edge TLS / Tunnel"]
  CF -->|"http://127.0.0.1:4330"| Ingress["console-ingress Caddy (loopback only)"]
  Ingress -->|"control-plane:4320 (private network)"| CP["Control plane container"]
  CP --> PG[("PostgreSQL 18.7 volume")]
  CP --> Artifacts[("Encrypted artifact volume")]
  CP -->|"Outbound HTTPS"| GitHub["GitHub OAuth / API / Actions"]
```

| Component | Reference implementation | Notes |
|---|---|---|
| TLS/ingress | Base Compose `caddy` 2.10.2 Alpine **or** selected production `console-ingress` behind Cloudflare Tunnel | Reference Caddy exposes host 80/443; selected production uses loopback `127.0.0.1:4330 -> 8080` and **does not start base Caddy** on a shared-proxy host. Both add security headers and proxy only to the control plane. Sanitized templates: `deploy/docker-compose.proxy.example.yml`, `deploy/Caddyfile.ingress`, `deploy/cloudflare-tunnel.example.yml`. |
| Control plane | `Dockerfile` image, Node 22.23.1 | Non-root, read-only root filesystem, dropped capabilities, tmpfs `/tmp`. Published only on loopback `127.0.0.1:4320` on the selected production host. |
| Database | PostgreSQL 18.7 | Private network, persistent volume, health check; not published on a host port. |
| Artifacts | Private named volume at `/var/lib/aac/artifacts` | Application-level AES-256-GCM encrypted blobs. |
| Configuration | `.env.production` + Compose `--env-file` | Mode `0600`, never committed. Host-only `ops.env` lives outside the repo at `/home/acastillo/.config/agent-actions-console/ops.env` (`0600`). |

Never run an unqualified `docker compose up` on the selected production host; it would start base
Compose Caddy on ports 80/443 and conflict with the shared host proxy. Use explicit services and,
on the production host, both `-f docker-compose.yml -f docker-compose.proxy.yml`.

## Which pages to read

- [Production deployment](/deployment/production) — prepare configuration, start Compose, and
  verify the stack.
- [GitHub setup](/deployment/github-setup) — configure OAuth, the GitHub App, OIDC, repository
  variables, and secrets.
- [Jira Cloud intake setup](/deployment/jira-setup) — configure signed Jira admin webhook ingress,
  service-account reads, Ready policy, exact project mappings, and safe enablement.
- [Roles and security](/deployment/security-and-roles) — understand authentication, the capability
  matrix, trust boundaries, redaction, and limits.
- [Configuration reference](/reference/configuration) — every environment variable, default, and
  production requirement.
- [Operations runbook](/operations) — durable data behavior, recovery, CLI, and detailed procedures.
- [Backup, retention, and rotation](/deployment/backup-and-retention) — protect and expire data.
- [Troubleshooting](/deployment/troubleshooting) — diagnose common failures.

## Production fail-closed rules

When `NODE_ENV=production` or `CONTROL_PLANE_ENV=production`, startup is rejected if any required
control is missing or unsafe:

- Shared `CONTROL_PLANE_OPERATOR_TOKEN` or `CONTROL_PLANE_RUNNER_TOKEN` is present.
- `PUBLIC_URL` is not `https://`, contains credentials/query/fragment, or `COOKIE_SECURE` is off.
- `DATABASE_URL`, `SESSION_SECRET`, OAuth client credentials, OIDC audience, or GitHub App
  credentials are missing.
- `GITHUB_WORKFLOW_REPOSITORY` is missing, lacks an immutable numeric ID, or differs from the
  target repository without valid App checkout permissions.
- `ALLOWED_REPOSITORIES` is empty, uses wildcards, contains duplicates, or omits immutable numeric
  repository IDs for target repositories.
- `ALLOWED_WORKFLOW_REFS` is empty, wildcarded, or not an exact `refs/heads/<branch>` entry.
- `ALLOWED_MODELS` is empty or contains invalid identifiers.
- The encrypted artifact store path/key is missing, invalid, or the GitHub endpoints are not HTTPS.
- `PUBLISHING_ENABLED=true` without a complete separate Publisher App (distinct from the dispatch
  App), exact allowlist, and encrypted artifact config.
- Jira is enabled (`JIRA_ENABLED=true`) with missing/insecure site URL, webhook secret,
  service-account/API credential, Ready status, acceptance field mapping, or invalid/wildcard/
  duplicate project mappings; `JIRA_SYNC_MODE=enabled` without complete status/transition targets.

Startup diagnostics omit secrets, tokens, keys, and database URLs.

## Non-production mode

Local development can use the loopback bridge or a local control plane with static dev tokens. The
latter is useful for fixtures and tests only. Non-loopback `PUBLIC_URL` still requires HTTPS, and
production rejects dev tokens and token login with `TOKEN_AUTH_DISABLED`. Never expose dev-token
mode publicly.

## Availability and recovery expectations

- **Single node:** one control plane, one PostgreSQL primary, one artifact volume, and one ingress
  Caddy container; no built-in HA or multi-region failover.
- **Accepted limits:** single-node/no HA, one Jira Cloud site initially, best-effort redaction (not
  complete secret detection), trusted repositories/refs only, explicit human design/plan/finish/
  publish approval, no auto-merge/Jira Done, and no auto-requeue/auto-resume.
- **Control-plane restart:** PostgreSQL state, sessions (hashed), audit, checkpoint/publication
  metadata, and encrypted artifacts persist. Operators reconnect from their last sequence.
- **Control-plane outage:** the Actions job and Pi keep running for a bounded time; the runner
  retries with a bounded outbox. If it cannot report within `RUNNER_OFFLINE_TIMEOUT_MS`, the run is
  finalized as `failed/runner_unreachable` (or `cancelled/cancelled` when operator cancellation was
  requested) and late reconnects are rejected.
- **Backups/schedules (Phase 5, 2026-12-27):** host-owned systemd user timers run one paired
  PostgreSQL + artifact backup daily `03:30` UTC, retention cleanup daily `04:30` UTC, and a
  15-minute content-free monitor; RPO 24h / RTO 4h; owner/on-call `acastillo9`. Local paired
  backups and sanitized local alerts are active. Encrypted off-host copy and real external alert
  delivery are owner-accepted **BLOCKED** interims with follow-up target 2027-01-10. The artifact
  encryption key ring is owner-attested in an external vault separately from backups and remains
  required to read encrypted blobs after restore.

See [Backup, retention, and rotation](/deployment/backup-and-retention) and
[Phase 5 verification](/verification/phase-5) before going live.
