---
title: Development Overview
description: Contribute to the protocol, runner bridge, control plane, dashboard, Pi extension, and documentation.
outline: deep
---

# Development overview

Agent Actions Console is a TypeScript pnpm workspace. It separates versioned contracts, the Pi
adapter and remote runner, a PostgreSQL-backed control plane, a React dashboard, a companion Pi
extension, and the documentation site.

## Development principles

- **Contracts change first.** Update `packages/protocol` before consumers when a command, event,
  relay frame, workflow projection, checkpoint field, limit, or error changes.
- **No paid model calls in the automated gate.** Tests use executable fake Pi, disposable repository
  copies, temporary PostgreSQL databases, generated OIDC/App keys, and a local fake GitHub API.
- **Fail closed on safety boundaries.** Unsafe checkpoints, conflicting replay, missing
  authorization, invalid dispatch inputs, and production misconfiguration must be rejected.
- **Keep command lanes separate.** `dialog_response` has its own lane; `clear_queue` precedes
  `abort`; closing an operator never aborts Pi.
- **Preserve rendering safety.** Agent/repository output is text only. Do not add raw HTML or
  Markdown-to-HTML rendering.
- **Update documentation with behavior.** Contracts, flags, environment variables, workflow inputs,
  trust boundaries, deployment, retention, and roles must stay aligned across docs and source.
- **Pin dependencies exactly.** Add exact versions and update `pnpm-lock.yaml`.

## Toolchain

- Node.js 22.23.1 from `.nvmrc` (at least 22.19 required; avoid Node 25 for Vitest 5).
- pnpm 11.5.3.
- PostgreSQL 18.7 for control-plane and integration tests.
- Pi CLI 1.10.0 and Superpowers 7.1.0 at commit
  `522986dabe61efd8bee711a6ffe30df679cf6195` for live checks and the companion contract test.

## Start developing

```bash
nvm use
pnpm install
pnpm build
pnpm dev
```

`pnpm dev` builds the packages, then starts:

- The runner bridge on `127.0.0.1:4310` against `tests/fixtures/target-repo` with the dialog fixture
  extension.
- Vite on strict port `127.0.0.1:5173`, proxying `/ws` and `/healthz`.

`pnpm dev` uses **real Pi** (or `PI_BIN`), not fake Pi, and may make paid model calls. For
automated testing, use the Vitest and Playwright suites.

For documentation only:

```bash
pnpm docs:dev
```

See [Documentation site](/development/documentation).

## Source map

| Path | Responsibility |
|---|---|
| `packages/protocol/` | Versioned browser commands/events, relay frames, finalization, workflow/artifact/checkpoint/factory/publication/Jira contracts, limits, error codes. |
| `packages/runner-bridge/` | Loopback Fastify HTTP/WS bridge, `LocalRun` aggregate, Pi process/client/session adapter, remote client/outbox/runner, OIDC auth, checkpoint capture/restore, publication candidate/bundle capture, lifecycle, Superpowers projector/parsers/collector/read-only Git. |
| `packages/pi-extension/` | Companion Pi extension: reporting tools, approval dialogs, context injection, finish/cleanup guard. |
| `apps/control-plane/` | Fastify control plane, config, PostgreSQL migrations/repositories, OAuth/OIDC/App/Publisher clients, sessions/roles/audit/redaction/metrics, dispatch, encrypted artifact store, checkpoints/retention, orchestration/bootstrap, publication publisher/worker, Jira intake/scheduler/outbox/sync, relay sockets. |
| `apps/web/` | React + Vite console: run list/detail, local console, conversation, composer, dialogs, workflow/orchestration/Jira-sync/publication views, checkpoint/resume, history client, socket, reducer, Playwright e2e. |
| `.github/workflows/superpowers-agent.yml` | Trusted `workflow_dispatch` runner job with read-only contents and OIDC. |
| `scripts/ci/` | Pinned Pi/Superpowers installer. |
| `scripts/ops/` | Scheduled backup/retention/monitor/alert, off-host copy, guarded restore, disposable restore drill, and user-unit installer scripts. |
| `deploy/` | Reference Caddyfile/env template, sanitized proxy/ingress/Cloudflare Tunnel examples, host ops env template, and systemd user units. |
| `tests/fixtures/` | Fake Pi, target repo, dialog extension, fake GitHub API/JWKS/App server, fake Jira fixture, e2e fixtures. |
| `tests/integration/` | Real bridge/control-plane/runner integration, security, resume, publication, Jira intake/lifecycle, and factory tests with PostgreSQL. |
| `tests/static/` | Workflow and installer security checks. |
| `tests/docs/` | Documentation browser smoke tests. |
| `docs/` | VitePress documentation, architecture, threat model, operations, verification evidence. |

See [Repository layout](/development/repository) for a deeper walkthrough and
[Testing and quality gates](/development/testing) for commands.
