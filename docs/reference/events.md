---
title: Events
description: Protocol v1 event envelope, event catalog, payload summaries, workflow projections, and checkpoint events.
outline: deep
---

# Events

> Factory addition: `run_finalized.payload.finishOption` is an optional bounded enum
> (`push_pr`, `keep_branch`, `merge_local`, or null) retaining an explicit finish outcome for
> downstream mapping. No new event type or sequence rule is introduced; host orchestration and
> durable approval records are exposed through run APIs/protocol `RunOrchestrationSnapshot`.

Events are the durable, sequenced record of a run. Every event uses the common envelope described
in [Protocol model](/reference/protocol#events) and a strict payload schema from
`packages/protocol/src/schemas.ts`.

## Event catalog

### Connection and run state

| Type | Payload summary |
|---|---|
| `connection_state` | `connected`, active client count, latest sequence, oldest retained sequence. Connection-scoped (`sequence: 0`). |
| `run_state` | Bridge status, `agentActive`, session ID/file, model, `cwd`, steering/follow-up queues, pending dialog IDs, last error, optional cumulative cost in USD. |
| `queue_update` | Current `steering` and `followUp` string queues. |
| `diagnostic` | `level`, `source` (`stderr`, `protocol`, `process`, `extension`), bounded message. |
| `process_exit` | Exit code/signal, expected flag, optional error. |
| `retry` | Retry phase, attempt/max attempts, delay, error/success details. |
| `compaction` | Compaction phase, reason, abort/error/retry flags. |

### Messages, tools, and dialogs

| Type | Payload summary |
|---|---|
| `assistant_delta` | `messageId`, `contentIndex`, `kind` (`text` or `thinking`), delta text. |
| `message_block_completed` | Completed text or thinking block for a message/content index. |
| `message_completed` | Message ID, role (`user` or `assistant`), text, optional thinking, stop reason, error, truncation flag. |
| `tool_start` | Tool call ID, tool name, arguments. |
| `tool_update` | Tool call ID, tool name and a sampled `partialResult` tail; superseded previews may be `null` after finalization. |
| `tool_end` | Tool call ID, tool name, result, error flag, optional duration. |
| `extension_ui_request` | Dialog request ID, method, bounded title/message/options/placeholder/timeout and UI display fields. |
| `dialog_resolved` | Request ID and resolution (`answered`, `cancelled`, `expired`). |

### Agent lifecycle

| Type | Payload summary |
|---|---|
| `agent_start` | Empty object. Active work began. |
| `agent_end` | `willRetry` flag. |
| `agent_settled` | `aborted` flag. **Only this ends active work.** |

### Commands

| Type | Payload summary |
|---|---|
| `command_ack` | Command ID/type, optional duplicate flag, optional data. |
| `command_error` | Optional command ID/type, error code, bounded message, optional details. |

### Finalization and replay

| Type | Payload summary |
|---|---|
| `run_finalized` | Terminal status, reason, summary, branch, optional commit, safe PR reference, artifact refs, error, optional message count/session ID. |
| `replay_gap` | Reason (`cursor_before_oldest`, `run_changed`, `cursor_ahead`), requested/oldest/latest sequences, optional previous run ID. Connection-scoped. |

### Workflow events

| Type | Payload summary |
|---|---|
| `workflow_report` | Bounded report derived from companion or observed tools (phase, approval, verification, execution, finish, findings, tasks, artifacts). |
| `workflow_projection` | Complete bounded projection snapshot: phases, approvals, tasks, findings, verifications, artifacts, execution, finish, capabilities, conflicts, notes. |
| `workflow_artifact` | Bounded artifact preview with metadata, source `observed`, content/limit, observed timestamp, optional collection and Git ref. |

### Checkpoint events

| Type | Payload summary |
|---|---|
| `checkpoint_created` | Bounded checkpoint summary: IDs, repository identity, base/head SHA, branch, session metadata, model/mode, protocol/versions, artifact refs, lineage, workspace flags, message count, pending question, reason, timestamp. |
| `checkpoint_restored` | Checkpoint/source run IDs, restored session ID/leaf, message count, artifact count, `pendingAnswerDelivered`. |

## Representative payloads

### `run_state`

```json
{
  "protocolVersion": 1,
  "runId": "run-1",
  "sequence": 7,
  "timestamp": "2026-12-21T10:15:30.123Z",
  "type": "run_state",
  "payload": {
    "status": "ready",
    "agentActive": false,
    "sessionId": "session-1",
    "sessionFile": ".agent-actions-console/sessions/session-1.jsonl",
    "model": "kimi-k3.1-pro",
    "cwd": "/workspace/target",
    "queue": { "steering": [], "followUp": [] },
    "pendingDialogIds": [],
    "lastError": null
  }
}
```

### `assistant_delta`

```json
{
  "protocolVersion": 1,
  "runId": "run-1",
  "sequence": 12,
  "timestamp": "2026-12-21T10:15:32.000Z",
  "type": "assistant_delta",
  "payload": {
    "messageId": "msg-3",
    "contentIndex": 0,
    "kind": "text",
    "delta": "The focused test passes; running the full suite next."
  }
}
```

### `extension_ui_request`

```json
{
  "protocolVersion": 1,
  "runId": "run-1",
  "sequence": 14,
  "timestamp": "2026-12-21T10:15:34.000Z",
  "type": "extension_ui_request",
  "payload": {
    "requestId": "dialog-2",
    "method": "select",
    "title": "Approve the implementation plan?",
    "options": ["Approve", "Request changes"],
    "timeout": 1800000
  }
}
```

A dialog remains pending until `dialog_resolved` or operator response. Timeout resolves it as
`expired`, which is never approval.

### `run_finalized`

```json
{
  "protocolVersion": 1,
  "runId": "run-1",
  "sequence": 51,
  "timestamp": "2026-12-21T10:42:00.000Z",
  "type": "run_finalized",
  "payload": {
    "status": "completed",
    "reason": "normal_completion",
    "summary": "Implemented the change and verified the focused suite.",
    "branch": "feature/example",
    "commit": "0123456789abcdef0123456789abcdef01234567",
    "pullRequest": null,
    "artifacts": [
      {
        "name": "run-summary.json",
        "path": "run-summary.json",
        "bytes": 512,
        "sha256": "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
      }
    ],
    "error": null,
    "messageCount": 12,
    "sessionId": "session-1"
  }
}
```

Finalization payloads never carry credentials or raw session content. `pullRequest.url` must be
`https://`; artifact paths must be safe relative paths.

### `checkpoint_created`

The payload is the `CheckpointSummary`. Key fields:

```json
{
  "checkpointId": "4a1d5c44-7a40-41cc-a1f4-aac1dc18a001",
  "sourceRunId": "run-1",
  "repository": { "owner": "example", "name": "target", "id": 123456789 },
  "baseSha": "0123456789abcdef0123456789abcdef01234567",
  "headSha": "abcdef0123456789abcdef0123456789abcdef01",
  "branch": "feature/example",
  "sessionId": "session-1",
  "sessionLeafId": "leaf-4",
  "sessionFileName": "session-1.jsonl",
  "model": "kimi-k3.1-pro",
  "executionMode": "inline",
  "protocolVersion": 1,
  "versions": {
    "bridge": "0.1.0",
    "pi": "1.10.0",
    "superpowers": "7.1.0",
    "companion": "0.1.0"
  },
  "artifacts": [],
  "lineage": [],
  "committedChanges": true,
  "trackedChanges": false,
  "untrackedFiles": 0,
  "messageCount": 12,
  "pendingQuestion": null,
  "reason": "operator_requested",
  "createdAt": "2026-12-21T10:43:00.000Z"
}
```

Artifact refs in the real payload contain `name`, `bytes`, and `sha256`. Raw artifact data and
session JSONL are never part of the event.

### `checkpoint_restored`

```json
{
  "protocolVersion": 1,
  "runId": "run-2",
  "sequence": 8,
  "timestamp": "2026-12-21T11:00:00.000Z",
  "type": "checkpoint_restored",
  "payload": {
    "checkpointId": "4a1d5c44-7a40-41cc-a1f4-aac1dc18a001",
    "sourceRunId": "run-1",
    "restoredSessionId": "session-1",
    "sessionLeafId": "leaf-4",
    "messageCount": 12,
    "artifactCount": 4,
    "pendingAnswerDelivered": true
  }
}
```

## Workflow projection

`workflow_projection` carries a snapshot with `schemaVersion: 1`:

- `currentPhase`, `currentPhaseSource`, and per-phase records.
- Approvals with kind, status, choices, selected choice, and dialog/request IDs.
- Tasks, findings, verifications, and artifact metadata.
- Execution mode and observed tool availability.
- Finish environment, options, selection, approval state, branch/commit/PR, parked/deferred items.
- Capabilities, conflicts, notes, and `updatedAt`.

Projection fields are bounded. `evidence` sources are `reported`, `observed`, `inferred`, or
`unknown`. See [Workflow dashboard](/console/workflow-dashboard).

## Redaction and persistence

Runner events are validated, bounded, and redacted both runner-side and centrally before
persistence, acknowledgement, and broadcast. The control plane persists `(run_id, sequence)`
uniquely; a same-sequence retry is idempotent only when the redacted payload hash matches.
Conflicting content, sequence gaps, oversized events, and events beyond `MAX_EVENTS_PER_RUN` are
rejected with typed errors.

`tool_update` is a preview, not a stream of deltas to concatenate. The bridge samples per call
at most once per 500 ms, redacts before tail truncation, and caps the serialized preview at 1,024
bytes. The UI keeps only the newest preview per invocation. A reused ID after `tool_end` starts a
separate invocation. Finalization may clear earlier preview contents but preserves sequence
positions, the latest preview, `tool_start`, and the authoritative `tool_end` result.
The retry hash refers to the originally ingested event. Workflow projections always arrive as full
snapshots over HTTP and WebSocket, even when stored as one-hop patches.

Connection-scoped events (`sequence: 0`) and transient pre-delivery command outcomes are never
persisted and never advance replay cursors.
