---
title: Errors and Limits
description: Protocol error codes, relay errors, HTTP and dispatch errors, checkpoint failures, and size/count/rate limits.
outline: deep
---

# Errors and limits

The system uses typed, bounded errors instead of unbounded retries or silent truncation. Protocol
commands and events fail with structured codes; HTTP endpoints use status codes plus an `error`
code; the runner relay uses typed error frames.

## Command and event errors

Defined by the protocol `ErrorCode` union:

| Code | Meaning |
|---|---|
| `INVALID_JSON` | Invalid UTF-8 or JSON. |
| `OVERSIZED_MESSAGE` | Command/frame exceeds the byte limit. |
| `VALIDATION_ERROR` | Schema failure, missing field, or invalid value. |
| `UNSUPPORTED_PROTOCOL_VERSION` | `protocolVersion` is not `1`. |
| `UNKNOWN_COMMAND` | Unrecognized command type. |
| `DUPLICATE_COMMAND_ID` | Command ID reused with a different payload. |
| `RUN_NOT_STARTED` | Operation requires a started run. |
| `RUN_ALREADY_STARTED` | `start` on an already started run. |
| `RUN_NOT_STARTABLE` | Run state does not allow start. |
| `RUN_STOPPING` | Run is shutting down. |
| `STREAMING_MODE_REQUIRED` | `prompt` while streaming without `steer`/`follow_up`. |
| `PI_COMMAND_FAILED` | Pi rejected or failed the request. |
| `PI_UNAVAILABLE` | Pi process is unavailable. |
| `PI_TIMEOUT` | Correlated Pi RPC request timed out. |
| `DIALOG_NOT_FOUND` | Unknown dialog request ID. |
| `DIALOG_ALREADY_RESOLVED` | Dialog already answered, cancelled, or expired. |
| `INVALID_DIALOG_RESPONSE` | Response shape does not match the dialog method/bounds. |
| `INVALID_CURSOR` | Replay cursor is invalid. |
| `RUNNER_DISCONNECTED` | Runner is not connected. |
| `RUN_NOT_FOUND` | No such run. |
| `RUN_ALREADY_FINISHED` | Run is terminal. |
| `FORBIDDEN` | Caller lacks the required role/access. |
| `RATE_LIMITED` | Per-connection rate limit exceeded. |
| `CHECKPOINT_UNSAFE_BOUNDARY` | Active work or blocking dialog prevents safe capture. |
| `CHECKPOINT_FAILED` | Checkpoint could not be captured/stored. |
| `RESUME_FAILED` | Restore verification/startup failed. |
| `INTERNAL_ERROR` | Unexpected server failure. |

Command errors include optional `commandId`, `commandType`, and bounded `details`. Control-plane
transient errors sent before delivery use `sequence: 0` and are not persisted.

## Relay errors

| Code | Retryable? | Meaning |
|---|---|---|
| `INVALID_FRAME` | No | Malformed frame shape/envelope. |
| `INVALID_REGISTRATION` | No | Identity, claims, run, or checkpoint mismatch. |
| `RUN_ALREADY_CONNECTED` | No | Another active runner owns the run attempt. |
| `RUN_ALREADY_FINISHED` | No | Run is terminal. |
| `RUN_NOT_FOUND` | No | Run does not exist. |
| `SEQUENCE_CONFLICT` | No | Sequence exists with different content. |
| `SEQUENCE_GAP` | Resync | Sequence does not follow persisted history. |
| `FRAME_TOO_LARGE` | No | Relay frame exceeds the limit. |
| `OVERLOADED` | Back off | Rate, queue, or event-count limit exceeded. |
| `INTERNAL_ERROR` | Maybe | Unexpected server failure. |

The `fatal` flag on `runner_error` tells the runner whether the connection cannot continue. The
runner retries reconnect with bounded backoff and jitter only for recoverable transport failures.

## HTTP authentication and authorization errors

Common codes include `UNAUTHORIZED`, `FORBIDDEN`, `INVALID_REQUEST`, `INVALID_QUERY`,
`ORIGIN_NOT_ALLOWED`, `TOKEN_IN_QUERY_NOT_ALLOWED`, `TOKEN_AUTH_DISABLED`, `INVALID_TOKEN`,
`OAUTH_NOT_CONFIGURED`, `OAUTH_STATE_INVALID`, `OAUTH_DENIED`, `OAUTH_FAILED`, `NOT_AUTHORIZED`,
`PAYLOAD_TOO_LARGE`, and `INTERNAL_ERROR`. Jira integration endpoints also return
`JIRA_NOT_CONFIGURED` (404 when disabled), `JIRA_SYNC_NOT_APPLICABLE` (409), and
`NO_DEAD_LETTER_OPERATION` (409).

## Dispatch and cancellation errors

| Code | Typical status | Meaning |
|---|---:|---|
| `INVALID_REQUEST` | 400 | Invalid fields, ref, objective, missing idempotency key, or pending answer without resume. |
| `REPOSITORY_NOT_ALLOWED` | 403 / 400 | Repository not allowlisted, identity mismatch, or resume repository mismatch. |
| `REPOSITORY_FORK_NOT_ALLOWED` | 400 | Target is a fork. |
| `MODEL_NOT_ALLOWED` | 400 | Model not in the allowlist. |
| `IDEMPOTENCY_CONFLICT` | 409 | Idempotency key reused for different inputs. |
| `DISPATCH_RATE_LIMITED` | 429 | Per-user hourly dispatch limit reached. |
| `TOO_MANY_ACTIVE_RUNS` | 429 | Repository concurrency limit reached. |
| `DISPATCH_NOT_CONFIGURED` | 503 | GitHub App/workflow ref missing. |
| `DISPATCH_FAILED` | 502 | GitHub dispatch failed after the pending run was created. |
| `GITHUB_API_ERROR` | 502 | Repository metadata validation failed. |
| `CANCEL_NOT_AVAILABLE` | 409 | Run cannot be cancelled in its state. |
| `CANCEL_NOT_CONFIGURED` | 503 | GitHub App not configured. |
| `CANCEL_FAILED` | 502 | GitHub cancellation failed. |
| `CHECKPOINT_UNAVAILABLE` | 409 | No available checkpoint or expired/revoked. |
| `CHECKPOINT_ALREADY_RESUMING` | 409 | An active resume already targets the checkpoint. |
| `RUN_ALREADY_FINISHED` | 409 | Run already terminal. |

## Checkpoint and artifact errors

| Code | Meaning |
|---|---|
| `CHECKPOINT_INVALID` | Manifest, IDs, repository, artifacts, size, or hash invalid. |
| `CHECKPOINT_UNSAFE_BOUNDARY` | Latest run state is not idle/safe. |
| `CHECKPOINT_TOO_LARGE` | Artifact or total payload exceeds upload limits. |
| `CHECKPOINT_STORE_FAILED` | Encrypted storage/write failed. |
| `CHECKPOINT_NOT_FOUND` | Checkpoint metadata missing. |
| `CHECKPOINT_CORRUPT` | Stored blob missing, hash/size mismatch, or decryption/authentication failed. |
| `CHECKPOINT_UNAVAILABLE` | Expired, revoked, or not available. |
| `ARTIFACT_STORE_UNAVAILABLE` | Artifact store not configured. |

Runner-side restore errors also include `CHECKPOINT_INCOMPATIBLE`, `CHECKPOINT_CONFLICT`,
`CHECKPOINT_REPOSITORY_MISMATCH`, and `CHECKPOINT_LIMIT`; the run finalizes `failed` with reason
`resume_failed` or the relevant checkpoint failure.

## Publication errors and limits

Hosted publication failures are persisted/typed as `PublicationFailure { code, message, retryable }`
and surfaced in run detail/UI: `publication_disabled`, `publication_not_configured`,
`candidate_invalid`, `candidate_dirty_tree`, `candidate_branch_invalid`, `candidate_base_invalid`,
`candidate_base_ref_invalid`, `candidate_no_changes`, `candidate_too_large`, `candidate_limit`,
`candidate_repository_mismatch`, `candidate_changed`, `candidate_superseded`,
`candidate_unsafe_path`, `candidate_symlink`, `direct_base_push`, `protected_path`,
`approval_missing`, `approval_mismatch`, `approval_consumed`, `non_approval`, `approval_declined`,
`approval_cancelled`, `approval_expired`, `run_not_active`, `run_cancelled`, `bundle_missing`,
`bundle_invalid`, `bundle_corrupt`, `bundle_too_large`, `bundle_conflict`, `base_unavailable`,
`base_ancestry_failed`, `remote_conflict`, `remote_unavailable`, `push_failed`, `pr_conflict`,
`pr_create_failed`, `pr_verification_failed`, `checkpoint_resume`, `lease_expired`, `timeout`,
`internal_error`. Command binding rejection uses `PUBLICATION_UNAVAILABLE`.

Publication bounds: max bundle 16 MiB (base64 upload body bounded ~1.5x), max 500 diff files, max
20,000 tree entries, max 200 commits, max diff preview 24,000 chars, bounded PR template
(title 200 / body 8,000 chars), publisher concurrency 1–4, attempts 1–20, bounded leases/timeouts,
and bounded temporary workdirs cleaned per attempt.

## Protocol size and count limits

| Limit | Value |
|---|---:|
| Command bytes | 256 KiB (`262144`) |
| Command ID | 128 characters |
| Message characters | 32,000 |
| Dialog value characters | 65,536 |
| Request ID / nonce | 128 characters |
| Pending dialogs | 32 |
| Command dedupe entries | 500 |
| Persisted event bytes | `MAX_EVENT_BYTES`, default 2 MiB |
| Message text | 200,000 characters |
| Thinking text | 100,000 characters |
| Tool name / tool value | 128 / 12,000 characters |
| Diagnostic | 4,000 characters |
| Dialog field / options | 20,000 characters / 100 options |
| Queue items / item chars | 100 / 4,000 |
| Local replay events / bytes | 2,000 / 8 MiB |
| Relay frame | 2 MiB |
| Objective | 16,000 characters |
| Ref / summary / error | 512 / 8,000 / 2,000 characters |
| Artifacts per finalization | 64 |
| Artifact path / name / branch | 512 / 200 / 256 characters |
| Pull-request URL | 1,024 characters, `https://` only |
| Commands per reconnect | 100 |

## Checkpoint limits

| Limit | Value |
|---|---:|
| Artifacts per checkpoint | 32 |
| Single upload/download artifact | 16 MiB |
| Total checkpoint payload | 32 MiB |
| Untracked files | 1,000 |
| Single untracked file | 4 MiB |
| Untracked total stored | 8 MiB |
| Session JSONL | 16 MiB |
| Git bundle | 16 MiB |
| Tracked patch | 8 MiB |
| Lineage | 50 run IDs |
| Pending question / optional answer | 4,000 / 32,000 characters |
| Safe artifact name | `^[A-Za-z0-9._-]{1,200}$` |

## Artifact preview limits

| Limit | Value |
|---|---:|
| Discovered artifacts | 32 |
| Full read/hash size | 2 MiB |
| Display characters per artifact | 24,000 |
| Diff bytes / display characters | 4 MiB / 24,000 |
| Git status entries | 200 |
| Git command time | 5 seconds |
| Untracked entries | 100 |

Oversized, binary, truncated, or count-limited previews are marked explicitly rather than silently
truncated.

## Rate, queue, and operational limits

- Operator/runner per-connection message rates and pending queues.
- Operator slow-client buffer bytes/events; overflow closes with `1013`.
- Runner outbox events/bytes; overflow fails closed.
- Persisted events per run (`MAX_EVENTS_PER_RUN`).
- Dispatch per-user hourly rate and per-repository active concurrency.
- Checkpoint upload/download total/per-artifact bounds.
- Bounded history pagination (`DEFAULT_PAGE_LIMIT` / `MAX_PAGE_LIMIT`).
- Content-free metrics and append-only audit.

All sizes are bytes or UTF-8 characters as named. Violations return a typed error or a scoped close
and never stall unrelated runs.
