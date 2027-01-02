---
title: Runner Relay
description: Runner WebSocket authentication, registration, relay frames, persistence ordering, reconnect, and checkpoint transfer.
outline: deep
---

# Runner relay

The remote runner connects **outbound** to the control plane at `/runner`. It does not open an
inbound listener. Relay frames wrap the same browser commands and bridge events used elsewhere,
adding runner registration, heartbeats, acknowledgements, and session renewal.

## Connection and authentication

The runner derives its WebSocket URL from `CONTROL_PLANE_URL`: HTTPS becomes WSS and the path
becomes `<base>/runner`. Non-loopback URLs must use HTTPS/WSS; credentials, query tokens, and path
traversal are rejected.

| Environment | Authentication |
|---|---|
| Production / GitHub Actions | Fresh GitHub Actions OIDC JWT for `CONTROL_PLANE_OIDC_AUDIENCE`, sent in the handshake `Authorization` header. |
| Test/manual OIDC | Static `RUNNER_OIDC_TOKEN` in the Authorization header (never a CLI flag or URL). |
| Local dev/test | `CONTROL_PLANE_RUNNER_TOKEN` environment value; rejected by production control planes. |

The OIDC JWT is never placed in a URL or log. On a successful first registration, the control
plane returns a short-lived opaque runner session token (`aac_rs_...`) in `runner_registered`. The
runner keeps it in memory, uses it for reconnects, and requests one fresh OIDC token on a `401`.
The control plane stores only a hash of the session token and binds it to run, repository, and
attempt. Finalization or cancellation revokes it with a bounded reconnect grace.

## Registration

The first runner frame is `runner_register` with a `registration` object:

| Field | Required | Meaning |
|---|---|---|
| `repository` | Yes | `{ owner, name, id }` with immutable numeric ID. |
| `githubRunId`, `githubRunAttempt` | Yes | GitHub Actions run identity. |
| `runId` | Reconnect | Existing control-plane run ID for a reconnect. |
| `controlPlaneRunId` | Dispatch | Pending run UUID supplied by browser dispatch for correlation. |
| `ref`, `sha` | Yes | Target ref and resolved lowercase hex commit. |
| `workflowRef`, `workflowSha` | Production | Central trusted workflow identity bound to OIDC claims, distinct from target `ref`/`sha`. |
| `target`, `objective`, `model`, `executionMode` | No | Bounded target checkout/metadata passed from the workflow. |
| `startMode`, `supervisionPolicy` | No | Validated host metadata (`manual`/`automatic`, `legacy`/`factory_v1`); must match stored run policy when supplied. |
| `lastAckedSequence` | No | Durable high-water mark for resynchronization. |

Registration is rejected when:

- Central OIDC claims do not match the configured trusted workflow repository, allowlisted ref,
  reviewed workflow file, ref/SHA, run, or attempt.
- A target repository is not allowlisted with the exact immutable ID; cross-repository registration
  lacks a valid prior one-time checkout grant for that target/ref/run/attempt.
- A pending dispatch nonce/run identity does not match the existing run.
- Another active runner writer owns the run attempt (`RUN_ALREADY_CONNECTED`).
- The run is already terminal (`RUN_ALREADY_FINISHED`).
- A resume checkpoint is expired, already restored by another run, has the wrong repository, or
  does not match the workspace base SHA.

## Relay frames

### Runner to control plane

| Frame | Payload |
|---|---|
| `runner_register` | `registration` object described above. |
| `runner_event` | `event`: a complete protocol event envelope. |
| `runner_heartbeat` | Optional `timer` with `reason` and integer `remainingMs` (0–21600000). |

### Control plane to runner

| Frame | Payload |
|---|---|
| `runner_registered` | `runId`, `lastPersistedSequence`, `heartbeatIntervalMs`, optional `runTimer` support, optional `sessionToken`, optional `resume` descriptor, optional `publicationPolicy` (`hosted`, `publishAvailable`, `completionRequiresPublication`, `reason`, optional `resumeBaseRef` or `followup`). |
| `runner_event_ack` | Durable `sequence` acknowledged. Ordinary events carry no extra fields; a `run_finalized` acknowledgment also carries optional strictly validated, bounded `acceptedOutcome` (`runId`, `status`, `reason`, `summary`, `branch`, `commit`, `pullRequest`, `error`, `finishOption`, `publicationReceipt`, optional `messageCount`/`sessionId`). |
| `runner_command` | Run-scoped validated browser `command`. |
| `runner_policy` | Effective `supervisionPolicy`, `policyVersion`, nullable bounded `verificationException` record, and optional `publicationPolicy`. |
| `runner_publication` | Bounded publication update: `requestId`, `candidateHash`, state, `action` (`none`/`upload_bundle`), failure, and verified receipt (no bundle bytes/tokens). |
| `runner_heartbeat_ack` | No additional fields. |
| `runner_error` | `code`, bounded `message`, `fatal` flag. |

All relay frames carry `protocolVersion: 1` and are strict discriminated unions. The optional
`resume` descriptor contains the bounded checkpoint summary plus a nullable pending answer string;
it is delivered only to the bound resumed run. `publicationPolicy.hosted` is `true` for
supervised factory runs, including verified PR follow-ups; legacy runs receive `hosted: false` and
keep their runner-configured (or default-disabled) opt-in finish behavior.
For a publishable factory resume, `publicationPolicy.resumeBaseRef` is the original canonical
`refs/heads/...` PR target. Registration `ref` and `sha` both remain the checkpoint base SHA.
The runner uses the PR target only when capturing and rechecking a publication candidate.

Runners advertise `X-AAC-Run-Timer: 1` on WebSocket upgrade. The control plane replies with
`runTimer: { checkpointStorage: true | false }` on registration only when requested. Without
this exchange the runner sends plain heartbeats and keeps the previous inactivity behavior.
`checkpointStorage: false` enables the countdown but disables automatic idle checkpoints.

Timer reasons are `checkpoint_inactivity`, `inactivity_timeout`, `awaiting_human_timeout` and
`checkpoint_deadline`. The control plane counts down from the remaining duration on the current
connection, avoiding a dependency on matching system clocks. Older runners can omit this field.
Heartbeat samples are transient and have no sequence number, approval or lifecycle authority.

## Persistence and acknowledgement order

For every `runner_event`:

1. Validate the frame and event envelope.
2. Verify the event belongs to the registered run.
3. Apply central deterministic redaction and size/rate/event-count limits.
4. Persist under unique `(run_id, sequence)` in PostgreSQL.
5. Acknowledge with `runner_event_ack`.
6. Broadcast to subscribed authorized operators.

Duplicate delivery of an already persisted sequence is idempotent only when the redacted payload
hash matches. Conflicting content returns `SEQUENCE_CONFLICT`. Gaps return `SEQUENCE_GAP`.
Oversized frames, invalid frames, overload, and finished runs return typed relay errors.

A same-sequence retry cannot be acknowledged before it is durably stored. Events are never
broadcast ahead of persistence. `run_finalized` is normalized against durable host evidence before
persistence; a duplicate retry of the runner's original payload is normalized the same way,
acknowledged with the canonical persisted `acceptedOutcome`, and does not re-apply terminal side
effects or add a second terminal event. Other conflicting duplicate content still returns
`SEQUENCE_CONFLICT`.

### Final outcome acknowledgment and reconnect

For a newly persisted `run_finalized` event, the control plane persists the accepted/normalized
payload (and updates the run row/broadcast from that canonical payload) and returns the canonical
`acceptedOutcome` in `runner_event_ack`. The runner waits up to `--final-ack-timeout-ms` (default 15
seconds), exits `0` only when the accepted outcome is not `failed`, and exits `1` for accepted
`failed`, missing outcome, malformed/mismatched run or sequence, missing acknowledgment, or timeout.
It rewrites uploaded `run-summary.json` from the accepted outcome and records `attemptedOutcome`/
`acceptedOutcome` metadata; `events.jsonl` retains the runner's original attempted `run_finalized`
event. Process output reports the accepted status/reason.

The additive `acceptedOutcome` field is optional on ordinary event acknowledgments but required for
final-event acceptance by an updated runner. **Upgrade the control plane and runner together**:
an updated runner fails closed on an old control plane's plain final ack, and an older strict-schema
runner rejects the extra field on a final ack. After an uncertain final acknowledgment, the same
run/attempt may reconnect only for a narrow final replay: registration must carry
`lastAckedSequence` exactly one below the latest persisted `run_finalized` sequence, and the replay
connection may only resend that duplicate final event to obtain the canonical accepted outcome
(no new events, commands, or run-state mutations). Reconnect authentication still requires a valid
fresh OIDC token/session; late registrations without that pending final-event binding remain
`RUN_ALREADY_FINISHED`.

## Commands

The control plane sends `runner_command` only to the active writer for that run. Commands are
run-scoped, validated, and deduplicated by `(run_id, commandId)` request hash. The runner executes
the command through the same `LocalRun` aggregate used by the local bridge, preserving command
lanes, dialog handling, replay, and safe-boundary checkpoint behavior. Automatic runs receive
deterministic control-plane-generated `bootstrap:start:<runId>` then `bootstrap:prompt:<runId>`
commands only after registration; the objective prompt is not sent until start completion and a
ready state are observed, and unfinished bootstrap commands are the only ones redelivered on
reconnect/restart. Manual and resumed runs are never auto-bootstrapped. `runner_policy` frames keep
the runner's factory completion policy and authorized verification exception aligned with durable
control-plane state.

## Heartbeats and reconnect

- The control plane sends its expected `heartbeatIntervalMs` in `runner_registered`.
- The runner sends heartbeats and handles heartbeat acknowledgements.
- On disconnect, the run becomes `disconnected`; the control plane retains the previous status.
- The runner reconnects with backoff and jitter using its bound session token or a fresh OIDC
  exchange.
- `runner_registered.lastPersistedSequence` plus the runner's bounded outbox determines which
  unacknowledged events and unfinished commands must be resent.
- If the runner remains unreachable past `RUNNER_OFFLINE_TIMEOUT_MS`, the control plane finalizes
  `failed/runner_unreachable` (or `cancelled/cancelled` when an operator cancellation was
  requested), revokes sessions, and rejects late connections.

The runner outbox is bounded by `--outbox-max-events` (default 10,000) and `--outbox-max-bytes`
(default 32 MiB). Exceeding it fails closed rather than growing without bound.

## Relay errors

| Code | Meaning |
|---|---|
| `INVALID_FRAME` | Malformed envelope or frame shape. |
| `INVALID_REGISTRATION` | Registration identity/claims/run mismatch. |
| `RUN_ALREADY_CONNECTED` | Another active runner owns the attempt. |
| `RUN_ALREADY_FINISHED` | Run is terminal. |
| `RUN_NOT_FOUND` | No matching run. |
| `SEQUENCE_CONFLICT` | Sequence exists with different content. |
| `SEQUENCE_GAP` | Sequence is ahead of expected contiguous history. |
| `FRAME_TOO_LARGE` | Frame exceeds relay size limit. |
| `OVERLOADED` | Rate/queue/event bounds exceeded. |
| `INTERNAL_ERROR` | Unexpected server failure. |

## Checkpoint transfer

Checkpoint artifacts do **not** travel inside relay frames. The runner uses runner-session-
authenticated HTTPS endpoints:

- `PUT /api/runner/checkpoints/:checkpointId` — upload encrypted artifact blobs and the checkpoint
  summary.
- `GET /api/runner/checkpoints/:checkpointId` — download artifacts for the run bound to that
  checkpoint.

The control plane checks safe-boundary state, repository/run identity, manifest names, SHA-256,
sizes, idempotent retries, expiry, and restore binding. See [HTTP API](/reference/http-api#runner-checkpoint-transfer)
and [Checkpoints and resume](/console/checkpoints-and-resume).

## Publication transfer

Hosted publication also uses runner-session-authenticated HTTPS endpoints instead of relay frames:
`POST /api/runner/publication/candidates` submits the host-observed committed candidate/failure,
`PUT /api/runner/publication-requests/:requestId/bundle` uploads the bounded committed feature
bundle after candidate-bound approval, and `POST /api/runner/publication-requests/:requestId/failure`
reports pre-publisher candidate failure. `runner_publication` frames tell the runner to upload and
deliver publication state/failure/verified receipt; the control-plane worker completes publication
independently if the runner disconnects after bundle handoff. See [HTTP API](/reference/http-api)
and [Secure publication verification](/verification/secure-publication).
