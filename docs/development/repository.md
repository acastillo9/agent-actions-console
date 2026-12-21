---
title: Repository Layout
description: Understand the workspace packages, applications, tests, scripts, and deployment files.
outline: deep
---

# Repository layout

The repository is a pnpm workspace with `apps/*` and `packages/*`. Packages compile with NodeNext
and require `.js` extensions on relative imports. The web app, tests, and documentation use
Bundler module resolution.

```text
agent-actions-console/
├── packages/
│   ├── protocol/                 versioned contracts (source of truth)
│   ├── runner-bridge/            local bridge + remote runner + Pi adapter
│   └── pi-extension/             companion Pi extension
├── apps/
│   ├── control-plane/            PostgreSQL-backed production service
│   └── web/                      React dashboard and e2e tests
├── docs/                         VitePress site + canonical project docs
├── tests/
│   ├── fixtures/                 fake Pi/GitHub, target repo, e2e fixtures
│   ├── integration/              real service + PostgreSQL integration tests
│   ├── static/                   workflow/installer security checks
│   └── docs/                     documentation browser smoke tests
├── scripts/
│   ├── ci/                       pinned Pi/Superpowers installer
│   ├── ops/                      backup and restore
│   ├── prepare-superpowers.sh    local pinned checkout
│   └── live-*.ts                 opt-in paid live checks
├── deploy/                       Caddyfile and production env example
├── Dockerfile, docker-compose.yml
└── .github/workflows/superpowers-agent.yml
```

## Protocol package

`packages/protocol/src/` is the contract source of truth:

- `commands.ts` — protocol version, command types, command interfaces.
- `events.ts` — bridge event payloads, error codes, connection-scoped events.
- `schemas.ts` — strict Zod command and event schemas, protocol limits.
- `relay.ts` — runner/control-plane frames, registration, statuses, execution modes.
- `finalized.ts` — terminal payload, artifact/PR refs, relay limits.
- `workflow.ts` — phases, approvals, tasks, findings, verification, finish projections.
- `artifacts.ts` — safe repo-relative paths and bounded artifact previews.
- `checkpoint.ts` — checkpoint summary, artifacts, limits, restore payload.

Update these contracts first and adjust every consumer and test.

## Runner bridge

`packages/runner-bridge/src/` combines two modes:

- **Local bridge:** `server.ts`, `config.ts`, `cli.ts`, and `run.ts` expose the loopback HTTP/WS
  server and the `LocalRun` aggregate for commands, idempotency, replay, dialogs, lifecycle, and
  safe-boundary checkpoints.
- **Pi adapter:** `pi/` spawns Pi with fixed argv and validates JSONL requests, responses, and
  events. It supports explicit session directories and restored session files.
- **Remote runner:** `remote/` handles registration, OIDC/session auth, outbox, reconnect,
  heartbeat, relay frames, and lifecycle. `auth/oidc.ts` requests fresh GitHub OIDC tokens.
- **Checkpoint:** `checkpoint.ts` captures/restores bounded read-only Git, session, and untracked
  state without destructive cleanup.
- **Superpowers:** `superpowers/` projects workflow evidence, parses companion reports, collects
  bounded artifacts, and reads Git status/diffs safely.
- **Lifecycle and artifacts:** deadlines, inactivity/awaiting-human timeouts, finalization, bounded
  redacted artifacts, and redaction.

## Control plane

`apps/control-plane/src/`:

- `server.ts` — Fastify routes, operator/runner WebSockets, static dashboard, lifecycle.
- `config.ts` — strict environment parsing and production fail-closed validation.
- `auth/` — GitHub OAuth, App client, OIDC verifier, operator/runner session stores, role policy.
- `db/` and repositories — idempotent migrations under advisory lock, runs, events, commands,
  dispatch, checkpoints, audit.
- `relay/` — operator and runner socket managers and one-writer registry.
- `dispatch/` — validated idempotent dispatch and cancellation.
- `artifacts/store.ts` — encrypted local AES-256-GCM artifact store and key ring.
- `checkpoints/`, `retention.ts` — metadata, cleanup, and expiry.
- `redaction.ts`, `metrics.ts`, `audit.ts` — centralized redaction, content-free metrics,
  append-only audit.

## Web application

`apps/web/src/`:

- `pages/` — `LocalConsole`, `RunList`, `RunDetail`.
- `components/` — composer, conversation, tool activity, dialogs, approvals, phase stepper, task
  board, review timeline, verification panel, artifact/diff panels, execution/finish cards,
  checkpoint card, run controls, result panel, new-run form, login.
- `api/` — HTTP history/dispatch/auth client and WebSocket `ConsoleSocket`.
- `state/` — sequence-idempotent `RunStore` reducer and sequencing helpers.
- `e2e/` — Playwright flows for local, control-plane, and Phase 3 dashboards.

## Companion extension

`packages/pi-extension/src/` registers `report_superpowers_phase`, `report_verification`, and
`request_superpowers_approval`, injects context across compaction, and installs the finish/cleanup
command guard. It loads alongside pinned Superpowers without forking it.

## Tests and fixtures

- `tests/fixtures/fake-pi.ts` is executable and simulates streaming, dialogs, hostile/stubborn
  scenarios, persisted session JSONL, and failure modes through `FAKE_PI_*` environment variables.
- `tests/fixtures/fake-github.ts` is a local fake GitHub OAuth/API/App/JWKS server. Tests generate
  keys per run; no real credentials are used.
- Integration tests run with `pool: "forks"` and `fileParallelism: false` because they spawn
  processes and bind loopback ports.
- `tests/static/` verifies workflow permissions, pinned resources, input validation, artifact
  bounds, and absence of automatic push/PR behavior.

## Documentation

`docs/` is both the VitePress source directory and the home of the canonical deep references:

- `docs/.vitepress/` — configuration, theme, styles.
- `docs/guide/`, `console/`, `deployment/`, `reference/`, `development/` — reader-focused docs.
- `docs/architecture.md`, `operations.md`, `threat-model.md` — canonical technical references.
- `docs/verification/` — phase acceptance evidence.
- `docs/public/` — static logo, favicon, and social card assets.

See [Testing and quality gates](/development/testing) and [Documentation site](/development/documentation).
