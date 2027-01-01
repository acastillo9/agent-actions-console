---
title: Local Loopback Bridge
description: How the local Phase 1 bridge runs Pi, serves the console, and limits its behavior.
outline: deep
---

# Local loopback bridge

The local bridge is the smallest way to use Agent Actions Console. A single Node process serves the
built browser application, accepts WebSocket commands, spawns Pi with fixed arguments, validates
Pi's JSONL protocol, and maintains a bounded in-memory event log.

```mermaid
flowchart LR
  Browser["Browser at 127.0.0.1"] -->|"HTTP static UI"| Bridge["Runner bridge"]
  Browser -->|"WSS commands/events"| Bridge
  Bridge -->|"JSONL stdin/stdout"| Pi["Pi 1.12.0"]
  Pi --> SP["Pinned Superpowers"]
  Pi --> Companion["Companion extension"]
  Pi --> Target["Disposable target repo"]
```

## Security boundary

- The bridge rejects every host except `127.0.0.1`.
- Browser input reaches Pi only as JSONL over stdin; it never becomes process arguments or shell
  input.
- Pi is spawned with `shell: false`, an explicit working directory, and an explicit `--session-dir`.
  It is never started with `--no-session`.
- The browser has no raw Pi RPC, filesystem, or shell endpoint. It can send only validated protocol
  commands.
- Extension UI dialogs are surfaced to the operator. They are never answered automatically.

By default, local Pi runs with your permissions and normal provider configuration. Use a disposable
target and a trusted checkout of Pi and Superpowers. To opt into [hosted-style isolation](/operations#runner-isolation)
on Linux, build the bridge, install bubblewrap and OpenSSL, and pass `--sandbox`, `--model`, a
local `--pi-bin` path, local extension paths, and a `--session-dir` outside the Git checkout. Supply
`PI_AUTH_JSON` through the host's secret environment. Optional `PUBLIC_URL` allows health reads.

## Typical invocation

```bash
node packages/runner-bridge/dist/cli.js \
  --host 127.0.0.1 --port 4310 \
  --cwd "$TARGET" \
  --extension .local/checkouts/superpowers \
  --extension packages/pi-extension/src/index.ts \
  --web-dir apps/web/dist
```

`node packages/runner-bridge/dist/cli.js --help` is authoritative for flags. The full option table
is in the [CLI reference](/reference/cli#local-bridge).

## Process and session lifecycle

1. On startup, the bridge validates configuration and creates a run ID.
2. On the browser's `start` command, it spawns Pi with the configured executable, session directory,
   extensions, skills, model, and provider.
3. It sends startup state requests and waits for Pi to become ready within the startup timeout.
4. Pi's events become validated bridge events. Logged events receive monotonic per-run sequences.
5. Commands are validated, deduplicated by `commandId`, and acknowledged or rejected with a typed
   error.
6. Shutdown closes stdin, waits for the grace period, sends `SIGTERM`, then `SIGKILL` if necessary.

A browser disconnect does not stop Pi. A crashed local bridge cannot restart the same run; start a
new bridge. Checkpoints require the remote control plane's encrypted artifact store and are not
available in this mode.

## Replay and commands

The bridge retains a bounded log controlled by `--replay-buffer-events` (default `2000`) and
`--replay-buffer-bytes` (default 8 MiB). A browser reconnects with a `resume` command carrying its
last sequence. If the cursor predates retained history, the bridge emits `replay_gap` so the client
can reset instead of silently showing an incomplete transcript.

`dialog_response` travels on its own serialized lane because an extension command's prompt response
can wait on that dialog. An `abort` with `clearQueue: true` sends `clear_queue` before `abort`.
These details prevent deadlocks and preserve Pi's intended queue semantics.

## Local control-plane mode

When developing the control plane without production GitHub configuration, you can run it with
static development tokens:

```bash
DATABASE_URL=postgres://user:pass@127.0.0.1:5432/aac \
CONTROL_PLANE_OPERATOR_TOKEN='<random at least 16 characters>' \
CONTROL_PLANE_RUNNER_TOKEN='<different random token>' \
PUBLIC_URL=http://127.0.0.1:4320 \
WEB_DIR=apps/web/dist \
node apps/control-plane/dist/cli.js
```

::: danger Development tokens are never for production
`CONTROL_PLANE_OPERATOR_TOKEN` and `CONTROL_PLANE_RUNNER_TOKEN` are accepted only when
`NODE_ENV` and `CONTROL_PLANE_ENV` are not `production`. Production startup rejects them and rejects
token login. Never expose dev-token mode on a public network.
:::

## When to move to remote mode

Choose the [remote control plane](/guide/remote-runs) when you need one or more of:

- Durable history that survives process restarts.
- Browser dispatch of a reviewed GitHub Actions workflow.
- Multiple operators with per-repository roles.
- Append-only audit, metrics, and retention controls.
- Encrypted checkpoint/resume across runs.
- OIDC-bound runner identity instead of a local process.

Continue with the [CLI reference](/reference/cli#local-bridge) or read the full
[operations runbook](/operations).
