---
title: Commands
description: Protocol v1 browser commands, fields, examples, delivery lanes, and error behavior.
outline: deep
---

# Commands

Browser commands are validated JSON objects sent over the bridge or control-plane operator
WebSocket. Every command includes `protocolVersion: 1`, a unique `commandId`, and a `type`.
Automatic factory bootstrap reuses these same validated `start` and `prompt` commands with
control-plane-generated deterministic command ids/request hashes (it adds no browser command
type); manual runs continue to require browser/operator Start and Prompt commands.

## Command summary

| Type | Required fields | Optional fields | Minimum role (control plane) |
|---|---|---|---|
| `start` | — | — | operator |
| `prompt` | `message` | `streamingMode` | operator |
| `steer` | `message` | — | operator |
| `follow_up` | `message` | — | operator |
| `abort` | — | `clearQueue` | operator |
| `dialog_response` | `requestId`, `response` | — | operator; approver for finish/security-sensitive approvals |
| `resume` | `afterSequence` | `runId` | viewer |
| `ping` | — | `nonce` | viewer |
| `shutdown` | — | — | operator |
| `checkpoint` | — | `reason` | admin |

## `start`

Spawns Pi and waits for startup state. It takes no additional fields.

```json
{ "protocolVersion": 1, "commandId": "cmd-start-1", "type": "start" }
```

Starting an already started run fails with `RUN_ALREADY_STARTED`; invalid state fails with
`RUN_NOT_STARTABLE`; a stopping run fails with `RUN_STOPPING`.

## `prompt`

Sends a user message to an idle agent. `message` must be non-empty after trimming and at most
32,000 characters.

```json
{
  "protocolVersion": 1,
  "commandId": "cmd-prompt-1",
  "type": "prompt",
  "message": "Implement the task and report verification evidence."
}
```

When the agent is streaming, `streamingMode` is **required** and must be `steer` or `follow_up`:

```json
{
  "protocolVersion": 1,
  "commandId": "cmd-prompt-2",
  "type": "prompt",
  "message": "Stop after the current test and summarize the failure.",
  "streamingMode": "follow_up"
}
```

Omitting the mode while streaming fails with `STREAMING_MODE_REQUIRED`. The server never infers a
mode.

## `steer`

Delivers guidance before the next model call. The message follows the same non-empty, 32,000
character bound as `prompt`.

```json
{
  "protocolVersion": 1,
  "commandId": "cmd-steer-1",
  "type": "steer",
  "message": "Use the repository’s existing test helper instead of adding a new one."
}
```

Steering is queued and reflected in `run_state.queue.steering`.

## `follow_up`

Queues a message for delivery after current work finishes.

```json
{
  "protocolVersion": 1,
  "commandId": "cmd-follow-1",
  "type": "follow_up",
  "message": "After that, run the focused test suite and report the exact command."
}
```

Follow-ups are reflected in `run_state.queue.followUp`.

## `abort`

Stops active Pi work while keeping the session usable. `clearQueue: true` clears queued steering
and follow-up work first.

```json
{
  "protocolVersion": 1,
  "commandId": "cmd-abort-1",
  "type": "abort",
  "clearQueue": true
}
```

The server sends `clear_queue` before `abort` when requested. The agent settles with
`agent_settled { aborted: true }`. This is not workflow cancellation, checkpointing, or shutdown.

## `dialog_response`

Answers or cancels a blocking extension dialog. `requestId` is 1–128 characters. The response is
one of three strict shapes:

```json
{
  "protocolVersion": 1,
  "commandId": "cmd-dialog-select",
  "type": "dialog_response",
  "requestId": "dialog-4",
  "response": { "value": "Approve design" }
}
```

```json
{
  "protocolVersion": 1,
  "commandId": "cmd-dialog-confirm",
  "type": "dialog_response",
  "requestId": "dialog-5",
  "response": { "confirmed": false }
}
```

```json
{
  "protocolVersion": 1,
  "commandId": "cmd-dialog-cancel",
  "type": "dialog_response",
  "requestId": "dialog-6",
  "response": { "cancelled": true }
}
```

Dialog string values are bounded to 65,536 characters. Errors: `DIALOG_NOT_FOUND`,
`DIALOG_ALREADY_RESOLVED`, `INVALID_DIALOG_RESPONSE`. Cancellation and timeout are not approval.
`dialog_response` uses a separate serialized command lane so it cannot deadlock behind the prompt
request waiting on that dialog.

## `resume`

Replays events after `afterSequence` (a non-negative safe integer). In the control plane, `runId`
identifies the expected run; a mismatch produces `replay_gap` with `run_changed`.

```json
{
  "protocolVersion": 1,
  "commandId": "cmd-resume-1",
  "type": "resume",
  "afterSequence": 42,
  "runId": "9a2e4b5c-4c3a-4ad3-87ef-0c97a01a2d10"
}
```

`resume` is a viewer action. It never mutates Pi. If the cursor cannot be satisfied, the server
emits `replay_gap` with a reason.

## `ping`

Checks liveness and may echo a nonce (up to 128 characters).

```json
{ "protocolVersion": 1, "commandId": "cmd-ping-1", "type": "ping", "nonce": "check-1" }
```

## `shutdown`

Requests graceful shutdown. It takes no additional fields.

```json
{ "protocolVersion": 1, "commandId": "cmd-shutdown-1", "type": "shutdown" }
```

Locally this is **Shutdown bridge**; remotely it is **Finish run**. New prompts are rejected while
stopping. Shutdown closes Pi stdin, waits for the grace period, escalates to `SIGTERM`/`SIGKILL` if
needed, and never auto-approves a dialog. Remote finalization still waits for `agent_settled` and
durable acknowledgement.

## `checkpoint`

Requests a safe-boundary checkpoint with an optional reason of at most 128 characters.

```json
{
  "protocolVersion": 1,
  "commandId": "cmd-checkpoint-1",
  "type": "checkpoint",
  "reason": "operator_requested"
}
```

Admin only in the control plane. The runner stops new work, aborts active work if necessary, and
waits for `agent_settled` within its settle timeout. An unsafe boundary fails with
`CHECKPOINT_UNSAFE_BOUNDARY`. The local bridge has no checkpoint storage and fails with
`CHECKPOINT_FAILED`.

## Acknowledgements and errors

A successful command produces:

```json
{
  "protocolVersion": 1,
  "runId": "9a2e4b5c-4c3a-4ad3-87ef-0c97a01a2d10",
  "sequence": 43,
  "timestamp": "2026-12-21T10:15:31.000Z",
  "type": "command_ack",
  "payload": {
    "commandId": "cmd-prompt-1",
    "commandType": "prompt",
    "duplicate": false
  }
}
```

A failed command produces `command_error` with `code`, `message`, optional `commandId`,
`commandType`, and `details`. Control-plane pre-delivery rejections use `sequence: 0` and are not
persisted. See [Errors and limits](/reference/errors-and-limits#command-and-event-errors).
