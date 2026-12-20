# Architecture — Phase 1

Phase 1 proves that a browser can supervise a local, long-lived Pi process with Superpowers loaded,
using only validated bridge contracts. It is intentionally local and single-run, but the protocol,
Pi adapter, replay log, and UI reducer are written as production candidates.

## Process and protocol diagram

```mermaid
flowchart LR
  subgraph Browser["Browser (apps/web)"]
    UI["React operator console"] --> Store["RunStore reducer (idempotent by sequence)"]
    UI --> Socket["ConsoleSocket (reconnect + cursor + heartbeat)"]
    Store --> UI
  end

  subgraph Bridge["Loopback bridge (packages/runner-bridge)"]
    HTTP["Fastify HTTP 127.0.0.1\n/ + /healthz + static web"]
    WS["WebSocket /ws"]
    Validate["Zod command validation + byte limits"]
    Run["LocalRun\nlane queues + commandId dedupe\nstate + dialog registry"]
    Log["EventLog bounded ordered replay buffer"]
    Session["PiSession lifecycle"]
    Client["PiRpcClient correlation/subscriptions"]
    Proc["PiProcess spawn/stdio/backpressure/shutdown"]
  end

  subgraph Subprocess["Child process"]
    Pi["pi --mode rpc\nfixed argv, explicit cwd + session-dir"]
    SP["Superpowers package (pinned checkout)\nskills + prompt bootstrap extension"]
    Ext["Test extension rpc-dialogs.ts"]
  end

  Socket -- "JSON BrowserCommand\n(validated fields, commandId)" --> WS
  WS --> Validate --> Run
  Run --> Log
  Log -- "BridgeEvent envelope\nrunId, sequence, timestamp, protocolVersion" --> WS
  WS -- "JSONL events + replay" --> Socket
  Run --> Session --> Client --> Proc
  Proc -- "strict-LF JSONL stdout" --> Client
  Proc -- "stderr diagnostics (separate)" --> Client
  Proc -- "JSONL stdin honoring backpressure" --> Pi
  Pi -. temporary package -e .-> SP
  Pi -. explicit extension -e .-> Ext
  Proc -- "extension_ui_request / extension_ui_response" --> Client
  Run -- "dialog_response lane" --> Session
  HTTP -. serves built assets .-> Browser
```

## Trust boundaries and non-negotiable rules

1. **Browser ↔ bridge:** Browser traffic is JSON over loopback WebSocket and must pass Zod schema
   validation and byte/text limits before any action. The browser has no raw Pi RPC channel, shell,
   file explorer, or terminal.
2. **Bridge ↔ Pi process:** Pi is spawned with an explicit executable and fixed argument array
   (`shell: false`), explicit `cwd`, and explicit `--session-dir`. Browser input never contributes
   arguments or shell strings; prompts are sent only as JSONL records on stdin.
3. **Protocol framing:** Pi stdout is decoded with a strict byte-level LF splitter (optional trailing
   CR); U+2028/U+2029 stay inside JSON strings; malformed records are reported and skipped. Stdout is
   drained continuously, stderr is kept separate as diagnostics, and stdin writes honor backpressure.
4. **Loopback only:** Configuration rejects any host other than `127.0.0.1`. Static web assets and
   `/ws` are served by the same loopback listener.
5. **Rendering safety:** The browser renders agent text as text nodes only (no Markdown HTML
   injection, no `innerHTML`/`dangerouslySetInnerHTML`; lint enforces this). Tool arguments, results,
   and errors are bounded and redacted on the bridge before persistence/display.
6. **Redaction is best-effort:** Known environment secret values and common token patterns are
   replaced with `[REDACTED]`; this is not a claim of complete secret detection.

## Protocol contracts (`packages/protocol`)

- `PROTOCOL_VERSION = 1`; every browser command and bridge event carries `protocolVersion`.
- Every browser command has a client-generated `commandId` (short identifier). Mutating commands are
  idempotent: duplicates with the same `commandId` return the stored acknowledgement (or error)
  without re-executing; reuse for a different command type returns `DUPLICATE_COMMAND_ID`.
- Commands: `start`, `prompt` (optional `streamingMode: steer|follow_up`), `steer`, `follow_up`,
  `abort` (optional `clearQueue`), `dialog_response`, `resume` (`afterSequence`, optional `runId`),
  `ping`, `shutdown`.
- Events: `connection_state`, `run_state`, `assistant_delta`, `message_block_completed`,
  `message_completed`, `tool_start`, `tool_update`, `tool_end`, `extension_ui_request`,
  `dialog_resolved`, `command_ack`, `command_error`, `agent_start`, `agent_end`, `agent_settled`,
  `queue_update`, `retry`, `compaction`, `diagnostic`, `process_exit`, `replay_gap`.
- Every event has `protocolVersion`, `runId`, `sequence`, `timestamp`, `type`, `payload`. Logged
  events have monotonic `sequence >= 1`. Connection-scoped control events (`connection_state`,
  `replay_gap`) have `sequence: 0` and never enter the replay log or advance the cursor.
- Limits: command <= 256 KiB, message <= 32,000 chars, dialog value <= 65,536 chars, dialog response
  queue/pending caps, bounded tool/assistant/diagnostic text, bounded replay log (default 2,000
  events / 8 MiB).

## Run lifecycle and supervision semantics

State machine (`run_state.status`): `not_started -> starting -> ready <-> streaming -> stopping -> stopped`
(plus `failed` on unrecoverable Pi exit/startup failure). `agentActive` mirrors the bridge's
understanding of an active run.

- **Startup:** `start` spawns Pi and waits for a correlated `get_state` response within the startup
  timeout. If startup fails or times out, the bridge cleans up the child, marks `failed`, and returns a
  structured error.
- **Prompt acceptance vs completion:** A successful Pi `prompt` response (`started|queued|handled`)
  acknowledges acceptance only. The bridge emits `agent_settled` (and `run_state: ready`) when Pi
  reports no remaining automatic work. `agent_end` does not end the bridge run; retries/compaction/
  steering/follow-up can continue until `agent_settled`.
- **Streaming choice:** While streaming, `prompt` without `streamingMode` is rejected with
  `STREAMING_MODE_REQUIRED`. The composer disables ambiguous sends and requires explicit
  Steer vs Follow-up selection; idle sends use plain `prompt`.
- **Ordering:** `abort` with `clearQueue: true` issues Pi `clear_queue` before `abort`, preserving
  ordering. Steering/follow-up are forwarded as Pi `steer`/`follow_up` commands.
- **Command lanes:** Session mutations (`start`, `prompt`, `steer`, `follow_up`, `abort`, `shutdown`)
  are serialized. `dialog_response` uses a separate serialized lane so a Pi extension command whose
  `prompt` response waits on a dialog cannot deadlock the response that resolves it. Read-only
  `ping`/`resume` use a control lane. Cross-lane commandIds are deduped with an in-flight map.
- **Dialogs:** `extension_ui_request` dialog methods (`select`, `confirm`, `input`, `editor`) are
  tracked with pending status, optional timeout expiry, explicit cancel, and resolved state. Unknown,
  late, duplicate, or wrong-shaped responses produce structured errors without closing the socket.
  Fire-and-forget methods (`notify`, `setStatus`, `setWidget`, `setTitle`, `set_editor_text`) are
  surfaced without expecting a response.
- **Delta replacement:** Assistant `text_delta`/`thinking_delta` events stream live; `text_end`/
  `thinking_end` block events and authoritative `message_end` content replace the buffered text.
  Message identity is bridge-assigned (`<runId>:msg:<n>:<role>`) and stable across replay/reconnect.
- **Shutdown:** New prompts are rejected, stdin is closed, and Pi gets a graceful exit window; the
  bridge escalates SIGTERM then SIGKILL only if needed and resolves waiters. The CLI also handles
  SIGINT/SIGTERM. Browser `shutdown` emits final events/ack, closes the socket, and closes the server.

## Replay and reconnect

- Every logged event is appended to the bounded `EventLog` before broadcast. The browser sends
  `resume { afterSequence, runId? }` on every socket open.
- Each new connection buffers live broadcasts until its first `resume` is processed. The bridge
  replays only events with `sequence > afterSequence` in order, then activates live delivery and
  flushes only buffered events newer than the last replayed sequence, so the wire stream has no
  replay gaps or duplicates. A cursor before the retained window, a run change, or a cursor ahead
  triggers a connection-scoped `replay_gap` event so the client resets to the retained baseline.
- The browser `EventSequencer` buffers out-of-order live events, drops duplicates, and emits strict
  sequence order to the reducer. Replay is idempotent; refreshing the page starts from cursor 0 and
  rebuilds state from the retained log.
- Disconnecting a browser never stops Pi; events continue to be logged while no client is connected.
  Slow WebSocket consumers are closed (1013) once buffered bytes exceed the limit so stdout never
  stalls.
- **Phase 1 limitation:** replay history is in-memory only. If the bridge exits, a new runId and
  fresh history are created (Phase 2 adds persistence/durable replay).

## Superpowers and generic workflow boundary

- Superpowers is loaded into Pi unchanged via `--extension <pinned checkout>` (or a pinned `git:`
  temp-package spec). Its package manifest exposes `.pi/extensions/superpowers.ts` and `skills/`.
- Phase 1 does not expose structured Superpowers phases, artifact views, or phase evidence; phase
  display/inference is Phase 3. A companion Pi extension for explicit phase reporting can be added
  under `packages/pi-extension` later without changing browser command contracts.
- The bridge/protocol layers are Pi-specific only in `packages/runner-bridge/src/pi/*`; the browser
  protocol, replay log, command idempotency, dialog model, and dashboard are agent-agnostic candidates
  for future runtime adapters. Other workflows (not just Superpowers) can be loaded as Pi packages.

## Source layout

```text
apps/web/                 React + Vite operator console and Playwright e2e
packages/protocol/        Versioned browser commands, events, Zod schemas, limits
packages/runner-bridge/   Config, Pi process/client/session, run aggregate, event log, server, CLI
tests/fixtures/           fake-pi.ts, disposable target repo, rpc-dialogs extension
tests/integration/        Cross-process WebSocket/bridge integration suite
docs/                     Architecture, operations, verification evidence
scripts/                  prepare-superpowers.sh, live-smoke.ts (opt-in live acceptance)
```
