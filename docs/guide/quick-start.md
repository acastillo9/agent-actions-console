---
title: Quick Start
description: Prepare a disposable repository and launch the local loopback console with real Pi and Superpowers.
outline: deep
---

# Quick start

This walkthrough starts the **local loopback bridge** with real Pi and the pinned Superpowers
package, then opens the console in a browser. It requires no PostgreSQL database or GitHub
configuration, but real Pi runs may make paid model calls.

::: danger Never point the bridge at a valuable repository
Pi and its extensions can modify files and run commands with your OS permissions. Copy the fixture
repository to a temporary location outside this workspace (or create a fresh Git repository), and
use only a disposable target. The bridge's loopback restriction is not a filesystem sandbox.
:::

## 1. Install dependencies and pinned resources

```bash
nvm use
pnpm install
./scripts/prepare-superpowers.sh
pnpm build
```

Prepare Pi 1.10.0 and provider authentication using your normal Pi setup. If you used the pinned
installer from the installation guide, point `PI_BIN` at that executable.

## 2. Create a disposable target repository

```bash
TARGET="$(mktemp -d "${TMPDIR:-/tmp}/aac-target.XXXXXX")"
cp -R tests/fixtures/target-repo/. "$TARGET/"
cd "$TARGET"
git init
git config user.email "operator@example.invalid"
git config user.name "Console Operator"
git add -A
git commit -m "Initial disposable target"
cd -
```

Keep the absolute path in `TARGET`. Do not use this repository itself as the target.

## 3. Start the loopback bridge

From the Agent Actions Console checkout:

```bash
node packages/runner-bridge/dist/cli.js \
  --host 127.0.0.1 --port 4310 \
  --cwd "$TARGET" \
  --extension .local/checkouts/superpowers \
  --extension packages/pi-extension/src/index.ts \
  --web-dir apps/web/dist
```

The bridge prints its URL, WebSocket URL, run ID, and target directory. Open
<http://127.0.0.1:4310>. The console connects to the local WebSocket and shows the run workspace.

Key details:

- `--host` accepts only `127.0.0.1`; any other host is a configuration error.
- `--cwd` must be an existing directory and is passed explicitly to Pi.
- `--extension` is repeatable. The command above loads pinned Superpowers and the companion
  reporting/approval extension.
- The local bridge stores replay events in memory and has no checkpoint storage. A `checkpoint`
  command fails cleanly with `CHECKPOINT_FAILED`.

## 4. Start supervising

1. Send an initial prompt from the composer. The agent starts when the bridge receives `start`.
2. Watch streamed output, thinking, and tool activity.
3. Use **Steer** to redirect active work or **Follow up** to queue work after the current turn.
4. Answer any blocking dialog explicitly. Dialogs never auto-approve.
5. Use **Stop agent** to abort active work while keeping the session usable.
6. Use **Finish run** / **Shutdown bridge** when you are done and want the bridge to shut down Pi.

Refreshing or disconnecting the browser does not abort Pi. The local bridge retains a bounded replay
buffer, so a reconnecting browser can resume from its last sequence unless the cursor is older than
the retained history.

## 5. Stop cleanly

Finish the run from the console, or send `Ctrl+C` to the bridge process. The bridge closes Pi stdin,
waits for the configured grace period, escalates to `SIGTERM` and then `SIGKILL` if necessary, and
does not leave an orphan child behind.

## Optional: Vite development mode

`pnpm dev` builds the packages and starts the bridge on `127.0.0.1:4310` against
`tests/fixtures/target-repo` with the dialog fixture extension, alongside Vite on strict port
`127.0.0.1:5173`. It uses **real Pi** (or `PI_BIN`), not fake Pi, and may make paid model calls.
Use it only with a disposable fixture checkout.

## What this mode does not provide

The local bridge is intentionally small:

- No PostgreSQL durability, user accounts, or roles.
- No remote runner registration or GitHub dispatch.
- No encrypted checkpoint storage or resume.
- No multi-run list or audit/metrics APIs.

For durable, browser-dispatched GitHub Actions runs, continue with [Remote GitHub Actions runs](/guide/remote-runs)
and [Production deployment](/deployment/production).

## Troubleshooting first launch

| Symptom | Likely cause | Fix |
|---|---|---|
| `Configuration error` mentioning host | A non-loopback `--host` was supplied | Use `--host 127.0.0.1`. |
| Pi cannot start | `pi` is not on `PATH` or `--pi-bin` is wrong | Set `PI_BIN` or pass `--pi-bin`. |
| Provider authentication error | Pi has no configured provider credentials | Complete Pi's normal provider setup; do not put credentials in this repository. |
| Console cannot connect | Bridge is not running on the expected port | Check the printed WebSocket URL and open the bridge's own HTTP URL. |
| Blank or stale UI | Web build is missing or old | Run `pnpm build` and restart the bridge. |
