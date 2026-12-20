# Operations — Phase 1

## Requirements

- Node.js 22.19+ (repo `.nvmrc`: 22.23.1). Note: some pinned tooling (Vitest 5) declares engine support
  for Node 22/24/26+, not odd-numbered Node 25; use an LTS line.
- pnpm 11.5.3 via `corepack` / `packageManager`.
- Pi CLI 1.10.0 for live use (`PI_BIN` or `pi` on `PATH`).
- A local model provider configured in Pi's normal config/auth for live calls. No secrets belong in
  this repository or its `.env` files.
- Playwright Chromium once for e2e:
  `pnpm --filter @agent-actions-console/web exec playwright install chromium`.

## Install and automated gate

```bash
pnpm install
pnpm lint
pnpm typecheck
pnpm test
pnpm build
pnpm test:integration
pnpm --filter @agent-actions-console/web test:e2e
```

These commands never call a paid model. They use `tests/fixtures/fake-pi.ts` and the disposable
`tests/fixtures/target-repo/`.

## Bridge CLI

Run `node packages/runner-bridge/dist/cli.js --help` for the authoritative list. Summary:

| Flag | Default | Notes |
|---|---|---|
| `--host` | `127.0.0.1` | Only `127.0.0.1` accepted; any other host is a config error |
| `--port` | `4310` | `0` picks an ephemeral loopback port |
| `--cwd` | process cwd | Target repository; must exist and be a directory |
| `--pi-bin` | `$PI_BIN` or `pi` | Bare command or path-like executable |
| `--session-dir` | `./.agent-actions-console/sessions` | Explicit Pi session directory (never `--no-session`) |
| `--extension` | none | Repeatable. Local path or pinned `npm:`/`git:`/`https:` spec |
| `--skill` | none | Repeatable local skill file/dir |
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

### Disposable target repository guidance

When running manually with real Pi, create the disposable target **outside** this repository (for
example `mktemp -d`) or run `git init` inside the copy before starting Pi. If the target lives inside
this git worktree without its own `.git`, Pi/Superpowers git commands can resolve to this console
repository and create branches/worktrees here. `scripts/live-smoke.ts` already copies the fixture to
an OS temp directory.

### Model selection

The bridge does not override Pi's provider/model by default: it inherits Pi's local settings
(`defaultProvider` / `defaultModel`, for example `opencode-go` / `kimi-k3.1-pro`). Pass
`--provider <name> --model <pattern>` to the bridge CLI to override for one run. Check availability
with `pi list-models` and readiness with `pi auth check --provider <name>`.

Superpowers loading (no global Pi config mutation):

```bash
./scripts/prepare-superpowers.sh   # pinned commit 522986dabe61efd8bee711a6ffe30df679cf6195, v7.1.0
node packages/runner-bridge/dist/cli.js \
  --host 127.0.0.1 --port 4310 \
  --cwd /path/to/disposable-repo \
  --extension .local/checkouts/superpowers \
  --extension tests/fixtures/extensions/rpc-dialogs.ts \
  --web-dir apps/web/dist
```

Relative `--cwd`, extension/skill paths, `--pi-bin` path-like values, and `--web-dir` resolve from
the CLI process working directory.

## Protocol limits and structured errors

- Incoming WebSocket message <= 256 KiB (`OVERSIZED_MESSAGE`); invalid UTF-8/JSON -> `INVALID_JSON`;
  schema failures -> `VALIDATION_ERROR`; unknown types -> `UNKNOWN_COMMAND`; version mismatch ->
  `UNSUPPORTED_PROTOCOL_VERSION`; reuse of a `commandId` for another command type ->
  `DUPLICATE_COMMAND_ID`; wrong stream mode -> `STREAMING_MODE_REQUIRED`.
- Dialog errors: `DIALOG_NOT_FOUND`, `DIALOG_ALREADY_RESOLVED`, `INVALID_DIALOG_RESPONSE`.
- Run/Pi errors: `RUN_NOT_STARTED`, `RUN_NOT_STARTABLE`, `RUN_STOPPING`, `PI_UNAVAILABLE`,
  `PI_COMMAND_FAILED`, `PI_TIMEOUT`, `INTERNAL_ERROR`.
- Errors are emitted as `command_error` events; the WebSocket stays open. Bad raw commands without a
  parseable `commandId` still produce a structured error.
- Replay: cursor before retained history emits `replay_gap` (`cursor_before_oldest`); wrong runId
  (`run_changed`); cursor ahead (`cursor_ahead`). The client resets to the server-provided baseline.

## Recovery and shutdown behavior

- **Browser loss:** Pi keeps running and logging; reconnect/resume replays missed events. A slow
  client is closed with WS code 1013 and can reconnect/resume.
- **Pi crash during a run:** pending Pi requests reject with `PI_UNAVAILABLE`/`PI_PROCESS_EXIT`,
  `process_exit(expected:false)` is logged, state becomes `failed`, and pending dialogs expire. The
  Phase 1 bridge cannot restart a failed run; start a new bridge process.
- **Abort:** `abort` (optionally `clearQueue: true`) stops active Pi work without killing Pi; after
  `agent_settled` the same Pi session accepts new prompts.
- **Shutdown:** browser `shutdown` or CLI SIGINT/SIGTERM rejects new prompts, closes Pi stdin, waits
  the grace window, escalates SIGTERM/SIGKILL only if needed, closes sockets/server, and resolves.
  Verify no Pi child remains (`ps`/pid check in tests).
- **Bridge restart:** all state/replay is in memory; a new bridge generates a new `runId` and sessions
  on disk can be inspected separately via Pi's `--session-dir`.

## Known Phase 1 limitations / Phase 2 handoff

- No authentication or multi-user authorization; strictly loopback single-operator.
- No GitHub Actions workflow, runner relay, or hosted control plane yet.
- In-memory replay only; no PostgreSQL/durable event history yet.
- Single Pi session per bridge; no cross-run session resume after the bridge exits.
- No structured Superpowers phase/artifact/approval detection (Phase 3).
- Redaction covers known env secret values and common patterns only.
- macOS arm64 was used for Phase 1 verification; other OSes are unverified.
- Actions blockers to resolve in Phase 2: trusted `workflow_dispatch` workflow + runner image/Node/Pi
  pinning, outbound WSS runner-to-control-plane connectivity, hosted control-plane auth/hosting,
  durable event persistence/replay, CI provider credential mechanism, runner lifecycle/shutdown, and
  ephemeral target repository handling.

## Live smoke

```bash
./scripts/prepare-superpowers.sh
pnpm live:smoke
```

This is opt-in and makes paid model calls. It runs the real browser UI against real Pi + pinned
Superpowers in a temporary copy of `tests/fixtures/target-repo/` and writes evidence to
`.local/live-evidence.json` (+ screenshot `.local/live-evidence.png`). Override paths with
`LIVE_EVIDENCE_PATH`, `LIVE_SCREENSHOT_PATH`, or Pi executable with `PI_BIN`.
