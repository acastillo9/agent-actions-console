# AGENTS.md

## Project shape

Loopback-only browser console supervising one long-lived `pi --mode rpc` process. Phase 1 is a local
spike: single Pi session per bridge, in-memory replay, no auth/persistence/GitHub Actions.

- `packages/protocol/` — versioned browser commands/events, Zod schemas, limits. Shared by bridge and web; contracts change here first.
- `packages/runner-bridge/` — Fastify HTTP/WS server (`src/server.ts`), `LocalRun` command/idempotency/replay aggregate (`src/run.ts`), CLI (`src/cli.ts` → `dist/cli.js`), and the only Pi-specific layer (`src/pi/*`).
- `apps/web/` — React + Vite UI. WebSocket client `src/api/socket.ts`, reducer `src/state/run.ts`, sequencing `src/state/sequence.ts`, Playwright e2e in `e2e/`.
- `tests/fixtures/` — executable fake Pi (`fake-pi.ts`), disposable target repo, `extensions/rpc-dialogs.ts`. `tests/integration/` tests the real bridge process/WS. `scripts/live-smoke.ts` is opt-in live acceptance.
- `docs/architecture.md`, `docs/operations.md`, `docs/verification/phase-1.md` — trust boundaries, CLI flags/limits, acceptance evidence and known limits.

## Setup and commands

- Use Node 22.23.1 (`.nvmrc`; >=22.19 required). Node 25 is outside Vitest 5's supported engines. pnpm 11.5.3 via corepack.
- `pnpm install`; once for e2e: `pnpm --filter @agent-actions-console/web exec playwright install chromium`.
- Full gate (no paid model calls, run in this order): `pnpm lint`, `pnpm typecheck`, `pnpm test`, `pnpm build`, `pnpm test:integration`, `pnpm --filter @agent-actions-console/web test:e2e`. There is no CI/pre-commit config, so run the gate yourself.
- Focused runs:
  - Unit: `pnpm exec vitest run packages/runner-bridge/test/config.test.ts` (or `-t "name"`).
  - Integration: `pnpm exec vitest run --config vitest.integration.config.ts tests/integration/bridge.test.ts`.
  - E2E: `pnpm build && pnpm --filter @agent-actions-console/web exec playwright test -g "pattern"`.
- `pnpm test` covers only `packages/**/test` and `apps/web/src/**/*.test.{ts,tsx}`. Integration runs with `pool: "forks"` and `fileParallelism: false` because it spawns processes and binds ephemeral loopback ports.
- Vitest and tsconfigs alias workspace packages to `src`, but the bridge CLI, `live:smoke`, and Playwright `webServer` load built `dist/` files. Run `pnpm build` (or `pnpm build:packages`) before manual bridge runs or direct Playwright runs; `test:e2e` already rebuilds the whole repo.
- `pnpm typecheck` runs `tsc -b` on protocol + runner-bridge (emitting `dist/`), then `--noEmit` checks for web and tests.
- `pnpm dev` builds packages, starts the bridge on `127.0.0.1:4310` against `tests/fixtures/target-repo` with the dialog extension, and Vite on strict port `127.0.0.1:5173` (proxies `/ws` and `/healthz`). The bridge dev script uses real `pi` (or `PI_BIN`), not fake Pi.
- Relative CLI paths (`--cwd`, `--extension`, `--pi-bin`, `--web-dir`) resolve from the CLI process cwd; with `pnpm --filter`, that cwd is the package directory. `--help` is authoritative for flags.

## Non-negotiable invariants

- Every browser command/event carries `protocolVersion: 1`; commands carry a unique `commandId` with idempotent replay; logged events have monotonic `sequence >= 1`. Connection-scoped `connection_state`/`replay_gap` use `sequence: 0` and never enter the event log or advance cursors.
- Loopback only: config rejects any host except `127.0.0.1`. The browser has no raw Pi RPC/shell access. Pi is spawned with fixed argv, `shell: false`, explicit `cwd` and `--session-dir` (never `--no-session`). Never route browser input into argv or a shell.
- Rendering safety: agent output is rendered as text only; ESLint rejects `dangerouslySetInnerHTML`/`innerHTML`. Do not add Markdown-to-HTML or raw HTML rendering.
- Keep command lanes separate: `dialog_response` uses its own serialized lane because a Pi extension `prompt` response can wait on the dialog response—merging lanes deadlocks. `abort` with `clearQueue` must send `clear_queue` before `abort`.
- Prompt acceptance is not completion: only `agent_settled` ends the bridge run (not the Pi `prompt` response or `agent_end`). Sending `prompt` while streaming without explicit `streamingMode` must fail with `STREAMING_MODE_REQUIRED`.
- Each new WS connection buffers live broadcasts until its first `resume` is replayed; preserve contiguous, duplicate-free ordering when touching `server.ts`/`run.ts` replay logic. Replay history is in-memory only.
- Tool arguments/results, errors, and diagnostics are bounded and redacted on the bridge before logging/display (best-effort redaction, not a security boundary).

## Fixtures and testing quirks

- All automated tests use `tests/fixtures/fake-pi.ts` and the disposable `tests/fixtures/target-repo/`, so they make no paid model calls. `fake-pi.ts` is a directly executable TypeScript file (shebang + executable bit); its `FAKE_PI_*` env vars simulate startup failure, stderr, EOF/SIGTERM resistance, argv logging, etc.
- Playwright starts the built bridge on `127.0.0.1:4317` with fake Pi, `apps/web/dist`, and `.local/e2e-sessions`; `reuseExistingServer: false` requires port 4317 to be free and Chromium installed.
- `pnpm live:smoke` is opt-in and makes paid model calls. It requires Pi CLI 1.10.0, local Pi provider auth, network, and the pinned Superpowers checkout; it writes git-ignored `.local/live-evidence.{json,png}` (override with `LIVE_EVIDENCE_PATH`, `LIVE_SCREENSHOT_PATH`, `PI_BIN`). Never add it to the automated gate.

## Local runs and Superpowers

- Never point the bridge at a valuable repository. For manual runs, copy `tests/fixtures/target-repo/` to a temp dir outside this worktree (or `git init` inside the copy); otherwise Pi/Superpowers git operations can resolve to this console repo.
- Superpowers is loaded unchanged as a temporary Pi package: `./scripts/prepare-superpowers.sh` clones pinned commit `522986dabe61efd8bee711a6ffe30df679cf6195` (v7.1.0) into git-ignored `.local/checkouts/superpowers`, passed via `--extension`. Do not fork it or modify global Pi config; `--extension` also accepts pinned `npm:`/`git:` specs.
- Pi inherits local provider/model defaults unless `--provider`/`--model` are passed. Never commit credentials (`.env*`, `auth.json`, keys are git-ignored).

## Code conventions

- TypeScript is strict with `noUncheckedIndexedAccess` and `verbatimModuleSyntax`. Packages use `NodeNext`, so relative imports in `packages/**` need `.js` extensions; web/tests use `Bundler`.
- ESLint enforces type-only imports (`@typescript-eslint/consistent-type-imports`) and rejects unused vars unless prefixed with `_`.
- Dependency versions are pinned exactly in manifests and `pnpm-lock.yaml`; add exact versions and keep the lockfile updated.
- Update `docs/architecture.md`/`docs/operations.md` when contracts, flags, or trust boundaries change; `docs/verification/phase-1.md` records acceptance evidence and known Phase 1 limits.
