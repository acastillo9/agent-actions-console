---
title: Protocol Model
description: Envelopes, sequencing, idempotency, replay, and completion semantics for protocol version 1.
outline: deep
---

# Protocol model

Agent Actions Console uses one set of command and event contracts across three transports:

| Transport | Client → server | Server → client |
|---|---|---|
| Local bridge WebSocket | Browser commands | Bridge events |
| Control-plane operator WebSocket | Browser commands | Bridge events, replayed and live |
| Runner relay WebSocket | Relay registration/events/heartbeats | Relay acks/commands/errors |
| HTTP history API | Read requests and dispatch/cancel actions | Run records and persisted event pages |

Relay frames wrap commands and events rather than redefining them. HTTP history returns the same
persisted event envelopes that the WebSocket replays.

## Version

`PROTOCOL_VERSION` is `1`. Every browser command and every event carries
`protocolVersion: 1`. The control plane's `/healthz` response also reports `protocolVersion`.

A wrong version is rejected with `UNSUPPORTED_PROTOCOL_VERSION`; missing or invalid fields fail
`VALIDATION_ERROR`. Command and event schemas are strict discriminated unions, so unknown fields
or types are rejected rather than ignored.

## Commands

All browser commands share two required fields:

```json
{
  "protocolVersion": 1,
  "commandId": "cmd-7f4c2a",
  "type": "prompt",
  "message": "Summarize the current diff."
}
```

| Field | Rule |
|---|---|
| `protocolVersion` | Literal `1`. |
| `commandId` | 1–128 characters matching `^[A-Za-z0-9_.:-]+$`. Unique per run. |
| `type` | One of the ten command types. |

A command is validated against the command schema and the byte limit (256 KiB) before execution.
The server responds with `command_ack` on success or `command_error` with a typed code and message.
Acknowledging a command means it was accepted, not that its requested work completed.

### Idempotency

Command execution is deduplicated per `(runId, commandId)` by request hash:

- Retrying the same command ID with the same payload returns an idempotent duplicate
  acknowledgement.
- Reusing the command ID with a different payload fails with `DUPLICATE_COMMAND_ID`.
- The dedupe table is bounded in the bridge and durable in PostgreSQL for remote runs.

Clients should generate a fresh command ID for every new intent and reuse it only when retrying
that exact intent.

## Events

Every event has an envelope:

```json
{
  "protocolVersion": 1,
  "runId": "9a2e4b5c-4c3a-4ad3-87ef-0c97a01a2d10",
  "sequence": 42,
  "timestamp": "2026-12-21T10:15:30.123Z",
  "type": "assistant_delta",
  "payload": {
    "messageId": "msg-17",
    "contentIndex": 0,
    "delta": "I’ll inspect the failing test first.",
    "kind": "text"
  }
}
```

| Field | Rule |
|---|---|
| `protocolVersion` | Literal `1`. |
| `runId` | Run identifier, 1–128 characters. |
| `sequence` | Integer. Logged durable events are monotonic per run and start at `1`. |
| `timestamp` | Bounded timestamp string; the console emits UTC ISO-8601 timestamps. |
| `type` | Event type. |
| `payload` | Type-specific strict payload. |

### Sequence 0 is connection-scoped

`sequence: 0` marks events that are not part of durable history and must never advance a client's
cursor:

- `connection_state` and `replay_gap` are connection-scoped and never persisted.
- The control plane may send transient `command_ack` or `command_error` frames with `sequence: 0`
  for pre-delivery rejection, resume, or ping outcomes.

Clients apply durable events in sequence order, deduplicate repeated sequences, and buffer live
events while a replay is in progress.

## Replay

A reconnecting client sends `resume` with `afterSequence` and, for the control plane, the expected
run ID. The server replays events after the cursor and then continues live delivery.

If a complete replay is impossible, the server emits a connection-scoped `replay_gap`:

| Reason | Meaning |
|---|---|
| `cursor_before_oldest` | The cursor predates retained history. The client must rehydrate. |
| `run_changed` | The cursor or previous run does not match the subscribed run. |
| `cursor_ahead` | The client's cursor is ahead of the server's known history. |

The local bridge retains a bounded in-memory log (default 2,000 events / 8 MiB). The control plane
persists history in PostgreSQL until retention cleanup and pages it over HTTP.

## Completion and finalization

Prompt acceptance is never completion. A run remains active until `agent_settled` is observed and
the runner finalizes it. Finalization emits `run_finalized` with a terminal status:

- `completed`
- `failed`
- `cancelled`
- `checkpointed`

For remote runs, the runner waits for durable acknowledgement of `run_finalized` before exiting. A
checkpoint is terminal but is not completion: its status and reason remain distinct, and the run can
only be continued by dispatching a new resumed run.

## Ordering guarantees by layer

- **Browser commands:** serialized lanes. `dialog_response` uses its own lane; `abort` with
  `clearQueue` sends `clear_queue` before `abort`.
- **Bridge events:** monotonic logged sequence; connection-scoped events use sequence `0`.
- **Runner relay:** runner events carry the same event envelope; control plane persists before
  acknowledging and broadcasting.
- **HTTP history:** ordered by sequence with bounded `after`/`limit` pagination.
- **Workflow projection:** deterministic from durable events and explicitly bounded; it never
  mutates transport state.

See [Commands](/reference/commands), [Events](/reference/events), and [Runner relay](/reference/relay).
