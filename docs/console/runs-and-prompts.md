---
title: Runs, Prompts, and Controls
description: Supervise an active run with prompts, steering, follow-ups, stop, shutdown, and reconnect.
outline: deep
---

# Runs, prompts, and controls

Supervision happens through a small set of explicit commands. The console enables only the
controls that make sense for the current connection and agent state.

## Starting a run

A local bridge starts with a `not_started` run. Select **Start run** (or let the first prompt trigger
startup where supported). The bridge spawns Pi, sends startup state requests, and waits for Pi to
become ready. In remote mode, the runner starts Pi when it receives the control-plane `start`
command after registration.

Manual runs remain the default and require the existing browser/operator Start and Prompt actions.
For an admin-dispatched run with stored `startMode: "automatic"`, the control plane generates the
deterministic `start` then objective `prompt` commands itself after runner correlation/registration
(one `start`, then one objective prompt after the run is ready); reconnects/restarts reuse durable
command ids and redeliver only unfinished commands. The host orchestration card shows bootstrap
state/error; rejected bootstrap commands surface explicitly rather than retrying silently. Use the
Approvals/Finish cards to answer structured dialogs—cancellation, decline, timeout, and free text
never approve. A checkpoint resume is never bootstrapped and keeps the once-only pending answer.

## Sending prompts

When the agent is idle and ready, the composer sends a normal `prompt`. While the agent is
**streaming**, the console requires an explicit delivery mode:

| Mode | Use it to | Behavior |
|---|---|---|
| **Steer** | Redirect work before the next model call | Delivered as `steer`; appears in the steering queue until consumed. |
| **Follow-up** | Add work after the current turn | Delivered as `follow_up`; appears in the follow-up queue. |

The console does not infer a streaming mode. Calling `prompt` while streaming without
`streamingMode: "steer"` or `"follow_up"` fails with `STREAMING_MODE_REQUIRED`. The composer
requires a radio selection while streaming and shows the current queue counts.

Queued messages are visible in the run controls. Steer and follow-up queues are bounded and each
item is bounded in size.

## Stopping the agent

**Stop agent** sends `abort`:

- It stops active Pi work but leaves the session ready for another prompt.
- An optional **Clear queued messages before stop** checkbox sends `clear_queue` before `abort`.
- The command lane sends `clear_queue` first when requested, preserving queue semantics.
- An abort settles the agent with `agent_settled { aborted: true }`; it does not end a remote run
  or cancel the GitHub workflow.

## Shutting down and finishing

The shutdown button is labelled **Shutdown bridge** locally and **Finish run** in the control
plane. On a factory run with missing requirements, the warning lists what remains. Choose
**Keep working** to continue the session. **Finish anyway** requests shutdown; the run can still
fail its final checks. A verified PR satisfies only the publication requirement.

Normal shutdown follows these steps:

1. New prompts are rejected.
2. Pi stdin is closed.
3. The process receives a grace period, then `SIGTERM`, then `SIGKILL` if necessary.
4. Remote runners wait for `agent_settled`, snapshot state and messages, write bounded artifacts,
   emit `run_finalized`, wait for durable acknowledgement with canonical `acceptedOutcome`, and then
   exit from the accepted outcome.

A normal completion is never assumed from prompt acceptance. Only `agent_settled` ends active work.

## Controls are not interchangeable

| Action | What it affects | Result |
|---|---|---|
| **Stop agent** (`abort`) | Active Pi turn | Agent becomes ready/stopped; session can be reused. |
| **Cancel run** | GitHub workflow or pending dispatch | Authorized workflow cancellation; distinct from `abort`. |
| **Checkpoint run** | Whole run | Safe-boundary snapshot; old run ends `checkpointed`. |
| **Finish run** | Session lifecycle | Graceful Pi shutdown and finalization. |

Cancellation and checkpointing require an admin role in the control plane.

## Connection loss and replay

The console subscribes to a run's WebSocket and tracks the last applied sequence. On reconnect it
sends `resume` with `afterSequence` (and the expected run ID in the control plane). The server:

1. Replays durable or buffered events after the cursor.
2. Buffers live broadcasts until replay completes.
3. Deduplicates overlapping sequences.
4. Emits `replay_gap` with `cursor_before_oldest`, `run_changed`, or `cursor_ahead` when a complete
   replay is impossible.

A replay gap tells the UI to hydrate again rather than display a silently incomplete history.
Closing the browser never aborts Pi.

## Run states

Pi-facing bridge states and control-plane run states describe different layers:

- **Bridge run state:** `not_started`, `starting`, `ready`, `streaming`, `stopping`, `stopped`,
  `failed`.
- **Control-plane run state:** `queued`, `runner_connecting`, `ready`, `waiting_for_input`,
  `running`, `disconnected`, `completed`, `failed`, `cancelled`, `checkpointed`.

Workflow phases such as `brainstorming` or `review` are a third, independent projection. See
[Authorization and lifecycle](/reference/authorization#run-lifecycle) for the complete state model.

## Idempotency and command errors

Every browser command includes `protocolVersion: 1` and a unique `commandId` (up to 128 characters
from `A-Z`, `a-z`, `0-9`, `_`, `.`, `:`, `-`). Reusing a `commandId` with a different payload fails
with `DUPLICATE_COMMAND_ID`; an identical retry is acknowledged as a duplicate. Command failures
arrive as `command_error` with a typed code such as `STREAMING_MODE_REQUIRED`,
`DIALOG_ALREADY_RESOLVED`, `RATE_LIMITED`, or `CHECKPOINT_UNSAFE_BOUNDARY`.

See [Commands](/reference/commands) and [Errors and limits](/reference/errors-and-limits).
