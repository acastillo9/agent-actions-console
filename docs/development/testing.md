---
title: Testing and Quality Gates
description: Run unit, security, integration, e2e, documentation, and opt-in live checks.
outline: deep
---

# Testing and quality gates

Use Node 22.23.1 for the verification gate. Automated tests make no paid model calls and use fake
Pi, disposable repository copies, temporary PostgreSQL databases, and generated credentials.

## Install prerequisites

```bash
nvm use
pnpm install
pnpm --filter @agent-actions-console/web exec playwright install chromium
```

Control-plane unit tests, integration tests and application E2E require PostgreSQL reachable at
`postgres://127.0.0.1:5432/postgres` (override with `TEST_DATABASE_URL`) and permission to create/drop
temporary databases. Backup-drill tests also need `pg_dump` and `pg_restore`. Hosted agent runs
targeting this console inherit `TEST_DATABASE_URL` for a disposable local cluster.

Runner proxy tests need `/usr/bin/openssl` with `req -addext`. The `tests/ops` suite runs the
Linux deployment scripts against local fixtures. Use a Linux
environment with Bash, GNU coreutils and findutils, GnuPG, Python 3, `jq`, curl 8.5 or newer, and
`tar` for the full `pnpm test` gate. macOS ships different `stat`, `touch` and regex implementations.

## Full gate

Run in this order:

```bash
pnpm lint
pnpm typecheck
pnpm test
pnpm build
pnpm docs:test
pnpm test:integration
pnpm --filter @agent-actions-console/web test:e2e
```

Pull requests and deployments run the checks in `.github/workflows/verify.yml`. Run the local gate
before submitting changes.

### Linux isolation canary

On a Linux host with bubblewrap, working unprivileged user and network namespaces, OpenSSL, Git
and curl, run `pnpm build:packages` followed by `node --test tests/static/sandbox-canary.mjs`.
This is a separate required step in CI and in the hosted workflow before provider credentials are
available. It checks the guest environment, decoy auth file, filesystem, Git hooks, direct traffic
with `--noproxy`, HTTPS through the Unix socket and content-free diagnostics. It uses fake Pi and
in-memory upstreams. To include the disposable database, set `SANDBOX_PG_BIN` to the installed
server tools directory, for example `/usr/lib/postgresql/16/bin`. Run as a regular user.

## What each command covers

| Command | Scope |
|---|---|
| `pnpm lint` | ESLint across the repository, including type-only imports, unused variables, and raw HTML injection bans. |
| `pnpm typecheck` | Project-reference build/typecheck for protocol, bridge, control plane, then no-emit checks for pi-extension, web, tests, and docs. |
| `pnpm test` | Unit tests for protocol, bridge, remote runner, Superpowers, pi-extension, control plane, web components/state, and static workflow checks. |
| `pnpm build` | Compiles packages and builds the production dashboard. |
| `pnpm test:integration` | Real bridge/control plane/runner with PostgreSQL, fake Pi, and fake GitHub fixtures. |
| `pnpm --filter @agent-actions-console/web test:e2e` | Playwright application flows on ports 4317, 4318, 4319, and 4320. |
| `pnpm docs:build` | Strict VitePress build with dead-link validation and Mermaid rendering. |
| `pnpm docs:test` | Builds the docs and runs the Playwright preview and dev-server smoke suites on port 4322. |
| `pnpm docs:test:dev` | Runs only the VitePress dev-server regression suite on port 4322. |

## Focused suites

```bash
pnpm --filter control-plane test
pnpm --filter control-plane test:security
pnpm --filter runner-bridge test:remote
pnpm --filter runner-bridge test:security
pnpm --filter runner-bridge test:superpowers
pnpm --filter pi-extension test
pnpm test:integration -- security
pnpm test:integration -- resume
```

Unit examples:

```bash
pnpm exec vitest run packages/runner-bridge/test/config.test.ts
pnpm exec vitest run packages/runner-bridge/test/config.test.ts -t "pattern"
```

Integration example:

```bash
pnpm exec vitest run --config vitest.integration.config.ts tests/integration/security.test.ts
pnpm exec vitest run --config vitest.integration.config.ts tests/integration/resume.test.ts
```

E2E example (build first and ensure ports are free):

```bash
pnpm build
pnpm --filter @agent-actions-console/web exec playwright test -g "pattern"
```

## Test coverage map

- **Protocol:** command/event/relay/checkpoint/workflow schemas, limits, error codes, raw byte
  parsing.
- **Runner bridge:** JSONL codec, bounded log, redaction, config, Pi process/client/session
  lifecycle, remote registration/outbox/lifecycle/client reconnect, Superpowers projector/parsers/
  collector/Git status, checkpoint capture/restore, unsafe boundaries, deadlines, resume
  verification and once-only answer delivery.
- **Pi extension:** tool validation, all dialog types, no auto-approval, timeout/cancel
  non-approval, context injection/compaction, safety guard, and an offline contract test that checks
  the pinned Pi catalog resolves `github-copilot/gpt-6.3-astra` at `max` effort.
- **Control plane:** config/auth/migrations/repositories/relay, production fail-closed config,
  OIDC signature/claims/replay/session revocation, OAuth/session/state/rotation/permission cache,
  encrypted artifact store/key rotation, central redaction, append-only audit, retention;
  publication candidate/approval/upload/fixed-publisher/PR recovery/conflict/finalization; Jira
  config/ADF/client/webhook/sync-mapping/outbox/retry; orchestration/bootstrap/exception tests.
- **Web:** reducer idempotence/delta/replay, dialogs, composer, text-only rendering, workflow views,
  XSS/remote image safety, checkpoint/new-run/login UI, OrchestrationCard/FinishCard/
  JiraSyncCard/RolloutBadge/verified-vs-reported receipt UI.
- **Integration:** real Fastify/WebSocket bridge and PostgreSQL control plane with outbound runner
  and fake Pi; Phase 4 security and resume, load/reconnect, retention, backup/restore and key
  rotation drills; publication; Jira intake/lifecycle; factory bootstrap/terminal outcome.
- **Static:** workflow_dispatch-only validation, pinned resources, read-only permissions, no static
  runner token, no input/secret shell interpolation, bounded artifacts, no automatic push/PR;
  Dockerfile git/askpass checks.
- **E2E:** local console, control-plane login/list/detail/replay/completion/logout, Phase 3
  dashboard workflow, Jira-linked list/detail/roles/admin retry.
- **Docs:** home/navigation/search/mobile/dark mode, protocol and installation pages, Mermaid
  rendering, not-found page, internal links, and full page/navigation coverage.
- **Host operations:** `bash -n scripts/ops/*.sh`, `python3 -m py_compile scripts/ops/s3-sigv4.py`,
  and local-mock automated tests (`tests/ops/offhost-alerts.test.ts` covering S3 SigV4 & SSH
  encrypted off-host copy, checksum verification, scoped retention, `offhost-fetch.sh` +
  `restore-drill.sh --from-offhost`, content-free alert payloads/redaction/recovery, and systemd
  `OnFailure` wiring); Phase 5 host evidence and cutover runbooks are in
  `docs/verification/phase-5.md`.

## Documentation tests

```bash
pnpm docs:test
```

This runs `pnpm docs:build` first, then starts the built site with `pnpm docs:preview` on
`127.0.0.1:4322`. Ensure that port is free and Playwright Chromium is installed. It requires no
PostgreSQL, GitHub credentials, or model calls.

## Opt-in live checks

These are **not** part of the automated gate and make paid model calls. They require local Pi
provider authentication, network access, and the pinned Superpowers checkout:

```bash
./scripts/prepare-superpowers.sh
LIVE_EVIDENCE_PATH=.local/phase4-live-smoke-evidence.json \
LIVE_SCREENSHOT_PATH=.local/phase4-live-smoke-evidence.png \
pnpm live:smoke
```

`pnpm live:phase3` exercises a design-to-PR flow against a disposable private repository checkout
configured with `LIVE3_TARGET_DIR` and optional `LIVE3_GH_REPO`. Never point live checks at a
valuable repository. Evidence paths are git-ignored; do not commit credentials or evidence with
sensitive content.

## Test environment quirks

- Integration tests use `pool: "forks"` and `fileParallelism: false` because they spawn processes
  and bind ephemeral loopback ports.
- Playwright requires ports `4317`, `4318`, `4319`, and `4320` free for application e2e; docs use `4322`.
- Control-plane tests use short heartbeat intervals; keep them generous enough for event-loop
  pauses when spawning fake Pi/git processes.
- The pinned-Pi companion contract test skips cleanly when Pi 1.12.0 is not installed.
- `pnpm dev`, `live:smoke`, and `live:phase3` are not automated gates.

See [Verification evidence](/verification/) for recorded Phase 1–5, Plan 1–4, and production
readiness results and known limits.
