# AGENTS.md

## Project shape

Browser console supervising `pi --mode rpc` with Superpowers. Phase 1 is the loopback-only local
bridge (in-memory replay, no auth). Phase 2 adds a private PostgreSQL-backed control plane, outbound
runner relay for `workflow_dispatch` GitHub Actions, durable history, and a run-oriented dashboard;
Phase 3 adds Superpowers workflow projections/evidence sources, a companion Pi extension for
reporting/approvals, safe artifact/task/review/test/diff dashboard views, and explicit
execution-mode/finish decisions; temporary shared tokens are non-production (Phase 4 auth/App/HA is
out of scope).

- `packages/protocol/` — versioned browser commands/events, relay frames, run-finalized/run-state contracts, Zod schemas, limits. Shared by bridge, control plane, and web; contracts change here first.
- `packages/runner-bridge/` — Phase 1 Fastify HTTP/WS server (`src/server.ts`), `LocalRun` command/idempotency/replay aggregate (`src/run.ts`), remote client/registration/outbox/runner (`src/remote/*`), lifecycle + bounded artifacts (`src/lifecycle.ts`, `src/artifacts.ts`), CLI (`src/cli.ts` → `dist/cli.js`), Pi-only layer (`src/pi/*`), and Phase 3 Superpowers projector/parsers/artifact collector/read-only Git status (`src/superpowers/*`).
- `packages/pi-extension/` — companion Pi extension loaded alongside pinned Superpowers: phase/verification reporting tools, explicit approval dialogs, context injection, finish/cleanup safety guard (`src/{index,reporting,approvals,context,validation,types}.ts`).
- `apps/control-plane/` — Fastify control plane (`src/server.ts`), strict env config/auth, PostgreSQL migrations/repositories (`src/db`, `src/runs`, `src/events`, `src/commands`), durable run input, operator/runner relay sockets (`src/relay/*`).
- `apps/web/` — React + Vite UI: run list/detail (`src/pages`), HTTP history client (`src/api/runs.ts`), WebSocket client `src/api/socket.ts`, reducer `src/state/run.ts`, sequencing `src/state/sequence.ts`, RunResult, Phase 3 workflow components (`RunHeader`, `PhaseStepper`, `ApprovalCard`, `FinishCard`, `ExecutionModeCard`, `ArtifactPanel`, `MarkdownArtifact`, `TaskBoard`, `ReviewTimeline`, `VerificationPanel`, `DiffPanel`), preserved local Phase 1 console, Playwright e2e in `e2e/`.
- `.github/workflows/superpowers-agent.yml`, `scripts/ci/install-agent-resources.sh` — trusted `workflow_dispatch` job and pinned Pi/Superpowers installer.
- `tests/fixtures/` — executable fake Pi (`fake-pi.ts`), disposable target repo, `extensions/rpc-dialogs.ts`, control-plane e2e fixture. `tests/integration/` tests the real bridge and control-plane/runner processes; `tests/static/` checks workflow security.
- `docs/architecture.md`, `docs/operations.md`, `docs/verification/phase-1.md`, `docs/verification/phase-2.md`, `docs/verification/phase-3.md` — trust boundaries, env/CLI/limits/workflow, acceptance evidence and known limits.

## Setup and commands

- Use Node 22.23.1 (`.nvmrc`; >=22.19 required). Node 25 is outside Vitest 5's supported engines. pnpm 11.5.3 via corepack.
- `pnpm install`; once for e2e: `pnpm --filter @agent-actions-console/web exec playwright install chromium`.
- Full gate (no paid model calls, run in this order): `pnpm lint`, `pnpm typecheck`, `pnpm test`, `pnpm build`, `pnpm test:integration`, `pnpm --filter @agent-actions-console/web test:e2e`. Phase 2/3 gate commands also include `pnpm --filter control-plane test`, `pnpm --filter runner-bridge test:remote`, `pnpm --filter runner-bridge test:superpowers`, and `pnpm --filter pi-extension test`. Control-plane unit/integration tests require reachable PostgreSQL (default `postgres://127.0.0.1:5432/postgres`, override `TEST_DATABASE_URL`) and permission to create/drop temporary databases. There is no CI/pre-commit config, so run the gate yourself.
- Focused runs:
  - Unit: `pnpm exec vitest run packages/runner-bridge/test/config.test.ts` (or `-t "name"`).
  - Control plane: `pnpm --filter control-plane test`; remote runner: `pnpm --filter runner-bridge test:remote`; Phase 3: `pnpm --filter runner-bridge test:superpowers` and `pnpm --filter pi-extension test`.
  - Integration: `pnpm exec vitest run --config vitest.integration.config.ts tests/integration/bridge.test.ts` or `.../control-plane.test.ts`.
  - E2E: `pnpm build && pnpm --filter @agent-actions-console/web exec playwright test -g "pattern"` (ports 4317, 4318, and 4319 must be free; Phase 3 spec starts its own fixture on 4319).
- `pnpm test` covers `packages/**/test`, `apps/control-plane/test`, `tests/static`, and `apps/web/src/**/*.test.{ts,tsx}`. Integration runs with `pool: "forks"` and `fileParallelism: false` because it spawns processes and binds ephemeral loopback ports.
- Vitest and tsconfigs alias workspace packages to `src`, but the bridge CLI, `live:smoke`, and Playwright `webServer` load built `dist/` files. Run `pnpm build` (or `pnpm build:packages`) before manual bridge runs or direct Playwright runs; `test:e2e` already rebuilds the whole repo.
- `pnpm typecheck` runs `tsc -b` on protocol + runner-bridge + control-plane (emitting `dist/`), then `--noEmit` checks for `packages/pi-extension`, web, and tests.
- `pnpm dev` builds packages, starts the bridge on `127.0.0.1:4310` against `tests/fixtures/target-repo` with the dialog extension, and Vite on strict port `127.0.0.1:5173` (proxies `/ws` and `/healthz`). The bridge dev script uses real `pi` (or `PI_BIN`), not fake Pi.
- Relative CLI paths (`--cwd`, `--extension`, `--pi-bin`, `--web-dir`) resolve from the CLI process cwd; with `pnpm --filter`, that cwd is the package directory. `--help` is authoritative for flags.

## Non-negotiable invariants

- Every browser command/event carries `protocolVersion: 1`; commands carry a unique `commandId` with idempotent replay; logged events have monotonic `sequence >= 1`. Connection-scoped `connection_state`/`replay_gap` use `sequence: 0` and never enter durable history or advance cursors. Phase 2 control plane may send sequence-0 transient `command_ack`/`command_error` frames for pre-delivery rejections/resume/ping; never persist them.
- Phase 1 bridge remains loopback only: config rejects any host except `127.0.0.1`. The browser has no raw Pi RPC/shell access. Pi is spawned with fixed argv, `shell: false`, explicit `cwd` and `--session-dir` (never `--no-session`). Never route browser input into argv or a shell.
- Control plane/relay: non-loopback deployment requires TLS (`PUBLIC_URL=https://...`); tokens come from env/secrets, never URLs or CLI flags, and never leak in responses/logs; CORS stays disabled. Runner auth uses an outbound WSS `/runner` registration token; operator auth uses bearer or HttpOnly SameSite cookie. One active runner writer per run attempt. Events are validated, persisted `(run_id, sequence)` uniquely with same-hash idempotent retry, acknowledged, then broadcast; commands are run-scoped `(run_id, commandId)` request-hash deduped. Offline timeout finalizes safely; operator disconnect never aborts Pi.
- Rendering safety: agent output is rendered as text only; ESLint rejects `dangerouslySetInnerHTML`/`innerHTML`. Do not add Markdown-to-HTML or raw HTML rendering. PR links render only for `https://` URLs.
- Keep command lanes separate: `dialog_response` uses its own serialized lane because a Pi extension `prompt` response can wait on the dialog response—merging lanes deadlocks. `abort` with `clearQueue` must send `clear_queue` before `abort`.
- Prompt acceptance is not completion: only `agent_settled` ends the bridge run (not the Pi `prompt` response or `agent_end`). Sending `prompt` while streaming without explicit `streamingMode` must fail with `STREAMING_MODE_REQUIRED`. Normal remote finalization waits for `agent_settled`, collects state/messages, publishes a redacted summary/artifacts, waits for terminal-event durability, and shuts Pi down; distinguish RPC abort from job cancellation.
- Each new operator/Phase 1 WS connection buffers live broadcasts until its first `resume` is replayed; preserve contiguous, duplicate-free ordering. Control-plane history is durable in PostgreSQL; Phase 1 replay is in-memory only. Never delete untracked files or force-clean worktrees; never auto-push create PRs or auto-merge in Phase 2.
- Tool arguments/results, errors, diagnostics, and run artifacts are bounded and best-effort redacted before logging/display/persistence/upload (not a security boundary). Never print or commit credentials/secrets; workflow inputs/secrets must not be interpolated into run scripts.

## Fixtures and testing quirks

- All automated tests use `tests/fixtures/fake-pi.ts` and the disposable `tests/fixtures/target-repo/`, so they make no paid model calls. `fake-pi.ts` is a directly executable TypeScript file (shebang + executable bit); its `FAKE_PI_*` env vars simulate startup failure, stderr, EOF/SIGTERM resistance, argv logging, etc.
- Playwright starts the built Phase 1 bridge on `127.0.0.1:4317` with fake Pi, `apps/web/dist`, and `.local/e2e-sessions`, plus the control-plane/runner fixture on `127.0.0.1:4318` using PostgreSQL; `reuseExistingServer: false` requires both ports free and Chromium installed. The e2e fixture creates/drops a temporary database using `E2E_ADMIN_DATABASE_URL`/`TEST_DATABASE_URL` or local default.
- `pnpm live:smoke` and `pnpm live:phase3` are opt-in and make paid model calls (Phase 3 requires a disposable private repo checkout via `LIVE3_TARGET_DIR` / optional `LIVE3_GH_REPO`; see `docs/verification/phase-3.md`). It requires Pi CLI 1.10.0, local Pi provider auth, network, and the pinned Superpowers checkout; it writes git-ignored `.local/live-evidence.{json,png}` (override with `LIVE_EVIDENCE_PATH`, `LIVE_SCREENSHOT_PATH`, `PI_BIN`). Never add it to the automated gate.

## Local runs and Superpowers

- Never point the bridge at a valuable repository. For manual runs, copy `tests/fixtures/target-repo/` to a temp dir outside this worktree (or `git init` inside the copy); otherwise Pi/Superpowers git operations can resolve to this console repo.
- Superpowers is loaded unchanged as a temporary Pi package: `./scripts/prepare-superpowers.sh` clones pinned commit `522986dabe61efd8bee711a6ffe30df679cf6195` (v7.1.0) into git-ignored `.local/checkouts/superpowers`, passed via `--extension`. Do not fork it or modify global Pi config; `--extension` also accepts pinned `npm:`/`git:` specs.
- Pi inherits local provider/model defaults unless `--provider`/`--model` are passed. Never commit credentials (`.env*`, `auth.json`, keys are git-ignored).

## Code conventions

- TypeScript is strict with `noUncheckedIndexedAccess` and `verbatimModuleSyntax`. Packages use `NodeNext`, so relative imports in `packages/**` need `.js` extensions; web/tests use `Bundler`.
- ESLint enforces type-only imports (`@typescript-eslint/consistent-type-imports`) and rejects unused vars unless prefixed with `_`.
- Dependency versions are pinned exactly in manifests and `pnpm-lock.yaml`; add exact versions and keep the lockfile updated.
- Update `docs/architecture.md`/`docs/operations.md` when contracts, flags, env vars, workflow inputs, or trust boundaries change; `docs/verification/phase-1.md`, `docs/verification/phase-2.md`, and `docs/verification/phase-3.md` record acceptance evidence and known limits.
