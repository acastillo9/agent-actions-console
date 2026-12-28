---
title: Production Readiness Phase 2 — VPC Release, Runtime Fixes, and Console Ingress
description: Hostinger VPC release of the terminal-outcome release, hosted publication runtime fixes, loopback console-ingress consolidation, security headers, and rollback references.
outline: deep
---

# Production Readiness Phase 2 — VPC release, runtime fixes, and console ingress

**Date:** 2026-12-26  
**Scope:** Production-readiness Phase 2 (`02-vpc-release-and-ingress.md`) on the Hostinger VPS at
`/opt/agent-actions-console` and the console ingress path for `https://console.acastillo.dev`. No
paid model calls, no Jira/publishing enablement, and no changes to unrelated host applications.

## Release and runtime fixes

- **Base:** Phase 1 release candidate `e6f5abad54344c68f9fc915cdd9e4355193dbbdc`.
- **Runtime-fix commits:** `76af208` (control-plane image `git`/`ca-certificates` install + bounded
  single-flight runner session refresh/retry on HTTP 401), `96974ab` (baked executable Publisher
  askpass helper under `/app`, independent of `noexec` `/tmp`), and `2fe6099` (bounded reconnect
  retry for transient WebSocket upgrade `408`/`429`/`5xx` responses).
- **Final release:** `2fe60996b8803b9896d779421ce6f1c718b43b4d`, pushed to `origin/main` and
  deployed on the Hostinger VPC with control-plane image
  `sha256:e9d017a2476a91dfbe3e73ecfd9f6f8787ad711fa8264e5625371cb0ae188b34`.
- Runtime defects and regression coverage are documented in
  [publication-runtime-fixes.md](publication-runtime-fixes.md); terminal-outcome canonicalization
  is in [terminal-outcome-consistency.md](terminal-outcome-consistency.md).

## Pre-change backup and rollback references

- Validated pre-change paired backup: `backups/agent-actions-console/20261226T045332Z/`.
- Rollback image tags retained on the VPC: `pre-session-fix-rollback` (`1ac798f8…`),
  `pre-askpass-fix-rollback` (`79ddabcc…`), and `pre-transient-fix-rollback` (`f2a13f44…`).
- Release config validated without printing secrets; only `control-plane` was recreated, existing
  migrations (max 7) remained applied, and `/healthz`/`/readyz` returned `200`.

## Ingress and host boundaries

- Console ingress consolidated onto a loopback-only Caddy container `console-ingress`
  (`127.0.0.1:4330` → `control-plane:4320`) behind the `console.acastillo.dev` Cloudflare Tunnel
  path; public security headers were verified.
- Base Compose Caddy was not started; the shared host Caddyfile remained unchanged and the
  unrelated `budget-api`, shared `caddy`, and `nginx` containers remained healthy with restart
  count `0`.
- Control plane remained published only on loopback `127.0.0.1:4320`; PostgreSQL was not published
  on a host port.
- Sanitized recovery templates for this topology are in `deploy/docker-compose.proxy.example.yml`,
  `deploy/Caddyfile.ingress`, and `deploy/cloudflare-tunnel.example.yml`; the host-local runbook
  is `/opt/agent-actions-console/.local/console-ingress/README.md`.

## Verification gate

Run with Node 22.23.1 / pnpm 11.5.3, no paid model calls:

- `pnpm lint`, `pnpm typecheck`, `pnpm build` — passed.
- `pnpm test` — **72 files / 350 passed + 1 skipped** (the skipped pinned-Pi contract fallback).
- `pnpm test:integration` — **11 files / 47 passed**.
- `pnpm docs:test` — **7 preview + 1 dev regression passed**.
- Web e2e — **5 Playwright specs passed**.
- `pnpm audit --prod` — clean.
- Container checks with read-only root, `--tmpfs /tmp`, cap-drop `ALL`, no-new-privileges, user
  `aac`: `git --version`, `git init`, and executable baked askpass helper verified; production
  `/tmp` remained `rw,nosuid,nodev,noexec`.

One intermediate load-sensitive `orchestration.test.ts` bootstrap timing flake passed focused
9/9 and both subsequent full-suite runs; noted in
[publication-runtime-fixes.md](publication-runtime-fixes.md).

## Exit criteria

| Criterion | Status | Evidence |
|---|---|---|
| The exact Phase 1 release is running and running image ID matches the release build. | **PASS** | VPC checkout `2fe6099`; running/tagged image `sha256:e9d017a2…`; healthy/ready. |
| A validated pre-change backup and previous image rollback reference exist. | **PASS** | Backup `20261226T045332Z`; rollback image tags retained (above). |
| `DISPATCH_TIMEOUT_MS=600000` is active. | **PASS** | Host env non-secret validation confirmed `600000`; canonical docs/config example aligned. |
| Public HTTPS/WSS/OAuth behavior and required security headers pass. | **PASS** | Public health/readiness 200, security headers on responses, OAuth/login path verified. |
| Direct app/DB exposure has not increased and unrelated applications are unchanged. | **PASS** | Loopback-only control plane/ingress; PostgreSQL unpublished; `budget-api`/`caddy`/`nginx` healthy, restart count 0. |
| The actual ingress topology and rollback are documented. | **PASS** | `docs/operations.md` selected topology/rollback + host-local runbook + sanitized `deploy/` templates. |
| Jira and hosted publishing remain disabled until Phase 3/4 gates. | **PASS** | At Phase 2 completion both rollout flags were disabled; Phase 3/4 later rolled out separately. |

## Post-phase state

At Phase 2 completion the VPC ran `2fe6099` with publishing/Jira disabled, the two-repository
allowlist, `DISPATCH_TIMEOUT_MS=600000`, and 0 active runs. Phase 3 proceeded on this release; see
[Production Readiness Phase 3](production-readiness-phase-3-hosted-publication.md). Phase 5 later
added operations timers/runbooks; see [Phase 5](phase-5.md).
