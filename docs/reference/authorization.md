---
title: Authorization and Lifecycle
description: Permission actions, role hierarchy, run states, terminal outcomes, and timeout behavior.
outline: deep
---

# Authorization and lifecycle

## Permission model

Roles are evaluated per repository, per action, on every HTTP request and every WebSocket command.
A run ID, repository name supplied by an agent, or prior access never grants authorization.

Roles are ordered `viewer < operator < approver < admin` and derived from current GitHub repository
permission:

| GitHub permission | Role |
|---|---|
| `read`, `triage` | `viewer` |
| `write`, `maintain` | `operator` |
| `admin` | `admin` |
| `APPROVER_GITHUB_LOGINS` match + current access | `approver` |
| `ADMIN_GITHUB_LOGINS` match + current access | `admin` |
| No access | Denied |

Explicit elevations only raise a user who still has current allowlisted repository access. An
immutable repository ID must match when configured; production requires it.

Permissions are cached for at most `PERMISSION_CACHE_TTL_MS` (default 60 seconds, maximum 300
seconds). GitHub API failures fail closed. Removal is enforced within the cache bound; revoke the
session for immediate cut-off.

## Role matrix

| Permission action | Viewer | Operator | Approver | Admin |
|---|---:|---:|---:|---:|
| `view`, `resume` (event replay), `ping` | Yes | Yes | Yes | Yes |
| `start`, `prompt`, `steer`, `follow_up`, ordinary `dialog_response`, `abort`, `shutdown` | No | Yes | Yes | Yes |
| `approval` (finish / security-sensitive dialog response), `verification_exception` | No | No | Yes | Yes |
| `dispatch`, `cancel`, `checkpoint`, `resume_run` | No | No | No | Yes |
| `audit`, `metrics`, `retention` | No | No | No | Yes |

`dialog_response` is classified as `approval` when the associated approval kind is `finish` or
`security_sensitive`. Event replay is named `resume` in the policy but is distinct from the admin
`resume_run` action that dispatches a resumed workflow.

## Browser authentication modes

- **Local loopback:** no browser authentication; the bridge only listens on `127.0.0.1`.
- **Development token:** non-production control plane only. `POST /api/session` exchanges the
  shared token for a cookie. Production rejects it.
- **Production GitHub OAuth:** server-side code exchange, single-use OAuth state and nonce, opaque
  `aac_os_...` session cookie (`HttpOnly; SameSite=Strict; Secure`), hashed session storage,
  rotation on login, revocation on logout, and expiry.

State-changing HTTP and WebSocket handshakes validate Origin. Credentials in query parameters are
rejected with `TOKEN_IN_QUERY_NOT_ALLOWED`.

## Run lifecycle

There are four independent state views:

1. **Pi-facing bridge run state:** `not_started`, `starting`, `ready`, `streaming`, `stopping`,
   `stopped`, `failed`.
2. **Control-plane run status:** `queued`, `runner_connecting`, `ready`, `waiting_for_input`,
   `running`, `disconnected`, `completed`, `failed`, `cancelled`, `checkpointed`.
3. **Workflow phase projection:** `brainstorming` through `complete`, plus `blocked` and `unknown`.

4. **Host orchestration state:** `not_applicable` (legacy), `bootstrapping`, `active`,
   `waiting_for_human_input`, `waiting_for_approval`, `ready_for_finish`, and terminal
   `completed`/`failed`/`cancelled`/`checkpointed`. Bootstrap state tracks `not_required`,
   `skipped_resume`, `pending`, `start_sent`, `start_accepted`, `prompt_pending`, `prompt_sent`,
   `prompt_accepted`, or `failed`.

Workflow phases never replace transport, host orchestration, or run state. A run can be `running`
while the projected phase is `review`, or `disconnected` while the runner keeps working. Stopped
transport/provisional `completed` status is not factory completion evidence; policy gates and
explicit finish decisions are saved in durable orchestration/approval records.

### Typical remote lifecycle

```mermaid
stateDiagram-v2
  [*] --> queued: browser dispatch
  queued --> runner_connecting: runner registers
  queued --> failed: dispatch_timeout / cancelled_before_dispatch
  runner_connecting --> ready: startup state received
  ready --> running: agent starts work
  running --> waiting_for_input: blocking dialog
  waiting_for_input --> running: dialog resolved
  ready --> disconnected: relay lost
  running --> disconnected: relay lost
  waiting_for_input --> disconnected: relay lost
  disconnected --> running: resume / resync
  disconnected --> failed: runner_unreachable
  ready --> completed: agent_settled + finalize
  running --> completed: agent_settled + finalize
  running --> failed: provider error / timeout / pi exit
  running --> cancelled: workflow cancelled
  ready --> checkpointed: safe-boundary checkpoint
  running --> checkpointed: settle then checkpoint
  completed --> [*]
  failed --> [*]
  cancelled --> [*]
  checkpointed --> [*]
```

The diagram shows common paths, not every transition. A manual workflow run can be created directly
by runner registration when no browser dispatch exists.

### Bridge run states

| State | Meaning |
|---|---|
| `not_started` | Pi has not been started. |
| `starting` | Spawn/startup state request in progress. |
| `ready` | Pi is ready and no agent turn is active. |
| `streaming` | The agent is actively working; prompts require `steer` or `follow_up`. |
| `stopping` | Shutdown requested; new prompts rejected. |
| `stopped` | Pi shut down cleanly. |
| `failed` | Pi failed to start or exited unexpectedly. |

### Terminal outcomes

| Status | Meaning |
|---|---|
| `completed` | Agent settled normally and finalization was accepted. |
| `failed` | Error, unexpected exit, timeout, dispatch failure, runner loss, unsafe checkpoint, or resume failure. |
| `cancelled` | Authorized workflow/dispatch cancellation or job cancellation. |
| `checkpointed` | Safe-boundary checkpoint stored; not completion. |

Terminal runs reject late registrations, commands that mutate state, and checkpoint/resume
conflicts. `checkpointed` runs can be continued only by dispatching a new resumed run; the old run
stays immutable.

## Final reasons

Common reasons in `run_finalized` and run detail include:

- `normal_completion`
- `workflow_incomplete` (explicit clean factory_v1 shutdown with unmet required gates)
- `provider_error`, `pi_exit`, `inactivity_timeout`, `awaiting_human_timeout`
- `runner_unreachable`, `dispatch_timeout`, `dispatch_failed`
- `cancelled_before_dispatch`, `cancelled`
- `checkpoint_deadline`, `checkpoint_inactivity`, operator-supplied checkpoint reason, `checkpoint_unsafe_boundary`, `checkpoint_failed`
- `resume_failed`

Reason strings are bounded and displayed as text. They never trigger automatic approval, merge, or
publication. Bootstrap start/prompt rejection produces an explicit `bootstrap_failed` orchestration
state/error without retries; cancellation, checkpointing, provider/process failures, and timeouts
remain distinct from `workflow_incomplete`.

## Timeouts and deadlines

| Timer | Default | Behavior |
|---|---|---|
| `--startup-timeout-ms` (local bridge) | 10s | Pi must answer startup state within the deadline. |
| `--request-timeout-ms` (local bridge) | 15s | Correlated Pi RPC request timeout. |
| `RUN_INACTIVITY_TIMEOUT_MS` | 30m | Resets on activity. Eligible settled runs attempt `checkpoint_inactivity` before shutdown. Other inactive runs end as `failed/inactivity_timeout`. |
| `RUN_AWAITING_HUMAN_TIMEOUT_MS` | 30m | Attached to pending dialogs; does not reset on unrelated events; finalizes `failed/awaiting_human_timeout` without approval. |
| `RUN_DEADLINE_MS` | 325m | Below the 330m workflow timeout. Requests safe-boundary checkpoint/finalization before GitHub termination. |
| `DISPATCH_TIMEOUT_MS` | 600s (`600000`) | Pending GitHub-dispatched run with no runner finalizes `failed/dispatch_timeout`; queued control-plane Jira work waiting for capacity is not counted. |
| `RUNNER_OFFLINE_TIMEOUT_MS` | 300s | Disconnected runner finalizes `failed/runner_unreachable`. |
| `--final-ack-timeout-ms` | 15s | Runner waits for durable acknowledgement of `run_finalized` carrying canonical `acceptedOutcome` before exit; mismatch/absence/timeout exits `1`. |
| `--checkpoint-settle-timeout-ms` | 15s | Wait for `agent_settled` during checkpoint request. |

At the deadline, the runner stops new work, aborts active work, and waits for a safe boundary. If
the boundary is unsafe, the run fails with `checkpoint_unsafe_boundary` rather than capturing
in-flight state. A pending human dialog timeout is never an approval.

## Reconnect authorization

Operator sockets re-check the current role on every command. Runner reconnects must present the
bound session token or a fresh valid OIDC token, match the existing run identity, and be the sole
active writer. Finished runs reject reconnects. Session revocation and permission-cache expiry
bound how long stale access can remain effective.
