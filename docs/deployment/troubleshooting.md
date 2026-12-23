---
title: Troubleshooting
description: Diagnose startup, authentication, dispatch, runner, replay, checkpoint, and retention failures.
outline: deep
---

# Troubleshooting

Start with the run's status, error code, and event timeline. In the control plane, an admin can also
inspect audit records (`GET /api/audit`) and content-free metrics (`GET /api/metrics`).

## Startup and configuration

| Symptom | Cause | Resolution |
|---|---|---|
| Control plane exits with `Configuration error` | Missing or unsafe production setting | Fix the named environment variable. Startup fails closed on shared tokens, non-HTTPS `PUBLIC_URL`, insecure cookies, missing OAuth/OIDC/App keys, missing allowlists, or invalid encryption keys. |
| `PUBLIC_URL must use https://` | Non-loopback URL is HTTP | Terminate TLS and set the public HTTPS origin. |
| `ALLOWED_REPOSITORIES` rejected | Wildcard, duplicate, or missing immutable ID | Use exact `owner/name=numeric_id` entries. |
| `/readyz` returns 503 | PostgreSQL unavailable or not migrated yet | Check the database health, `DATABASE_URL`, network, and control-plane logs. |
| `COOKIE_SECURE` must be enabled | Production has secure cookies disabled | Set `COOKIE_SECURE=true` and use HTTPS. |
| `TOKEN_AUTH_DISABLED` | Token login attempted in production | Use GitHub sign-in; dev tokens are non-production only. |

## Sign-in and authorization

| Symptom | Cause | Resolution |
|---|---|---|
| `OAUTH_NOT_CONFIGURED` | OAuth env is absent | Configure client ID/secret and redirect URL. |
| `OAUTH_STATE_INVALID` | State expired, reused, or cookie missing | Retry sign-in from the same browser; check cookie domain/secure settings. |
| `NOT_AUTHORIZED` after GitHub login | User has no allowlisted repository access with matching ID | Grant access to an allowlisted repository or update the allowlist. |
| `ORIGIN_NOT_ALLOWED` | Request origin differs from `PUBLIC_URL` | Open the console through the configured public URL; check proxy headers/domain. |
| `FORBIDDEN` on an action | Current role lacks the required capability | Check GitHub permission and `APPROVER_GITHUB_LOGINS`/`ADMIN_GITHUB_LOGINS`; roles still require repository access. |
| Access remains briefly after removal | Permission cache TTL | Wait up to `PERMISSION_CACHE_TTL_MS` (default 60s, max 300s) or revoke the session. |

## Dispatch and runner registration

| Symptom | Cause | Resolution |
|---|---|---|
| `DISPATCH_NOT_CONFIGURED` | GitHub App or dispatch prerequisites absent | Check `GITHUB_APP_ID`, private key, installation, allowlists, and workflow refs. |
| `REPOSITORY_NOT_ALLOWED` | Repository not in exact allowlist | Add the exact `owner/name=id` entry and install the App there. |
| `REPOSITORY_FORK_NOT_ALLOWED` | Target repository is a fork | Use a non-fork allowlisted target repository with its exact immutable ID. |
| `MODEL_NOT_ALLOWED` | Model is not in `ALLOWED_MODELS` | Select an allowlisted model and keep the workflow allowlist aligned. |
| `IDEMPOTENCY_CONFLICT` | Same idempotency key with a different request | Start a new request; do not reuse a key for changed inputs. |
| `DISPATCH_RATE_LIMITED` / `TOO_MANY_ACTIVE_RUNS` | Rate or concurrency limit reached | Wait for active runs to finish or adjust documented limits deliberately. |
| Run stuck pending, then `failed/dispatch_timeout` | Workflow never started or runner never registered | Check GitHub Actions, `CONTROL_PLANE_URL`, OIDC audience variable, workflow permissions (`id-token: write`), allowlists, and runner logs. |
| `CHECKOUT_BINDING_INVALID` / `CHECKOUT_GRANT_ALREADY_USED` | Dispatch nonce mismatch or checkout token already granted for the workflow attempt | Start a fresh dispatch; never reuse a run ID/nonce or retry a consumed grant. Check `GITHUB_WORKFLOW_REPOSITORY`, target allowlist/ID/ref, and central OIDC workflow/run attempt. |
| `INVALID_REGISTRATION` | Central OIDC, target identity, or checkout grant does not match | Verify central workflow repository/ID/ref/SHA, target owner/name/ID/ref/SHA, run/attempt, control-plane run ID, broker grant, and allowlists. |
| `CHECKOUT_GRANT_FAILED` | Control plane could not mint the target read token | Install the GitHub App on the target with Contents read-only; check App credentials/API connectivity. |
| `RUN_ALREADY_CONNECTED` | Another active runner writer owns the attempt | Do not run duplicate attempts; inspect existing runner sessions. |
| `RUN_ALREADY_FINISHED` | Late registration after terminal state | Start a new run or resume from an available checkpoint. |
| `failed/runner_unreachable` | Runner missed heartbeat/offline timeout | Check control-plane reachability, proxy, runner logs, and network. |

## Events, replay, and rate limits

| Symptom | Cause | Resolution |
|---|---|---|
| `replay_gap` with `cursor_before_oldest` | Requested cursor predates retained history | Rehydrate from HTTP history; the UI resets to the oldest available state. |
| `replay_gap` with `run_changed` | Cursor belongs to another run | Subscribe with the correct run ID and reset state. |
| `replay_gap` with `cursor_ahead` | Client cursor is ahead of server history | Reset from durable history. |
| `SEQUENCE_GAP` / `SEQUENCE_CONFLICT` | Runner delivered a gap or conflicting content for an existing sequence | Reconnect/resync the runner; never ignore conflicting event content. |
| WebSocket closes with `1013` | Slow operator exceeded buffer/event bounds | Reconnect to resume from the last applied sequence; increase bounds only deliberately. |
| `RATE_LIMITED` / `OVERLOADED` | Per-connection message rate or queue limit exceeded | Reduce send rate; investigate automated loops or flooding. |
| `OVERSIZED_MESSAGE` | Command exceeds 256 KiB | Send a smaller message within protocol limits. |
| `STREAMING_MODE_REQUIRED` | Prompt sent while streaming without a mode | Choose `steer` or `follow_up`. |
| `DUPLICATE_COMMAND_ID` | Same `commandId` reused for a different payload | Generate a new command ID. |

## Checkpoints and resume

| Error | Meaning | Resolution |
|---|---|---|
| `CHECKPOINT_UNSAFE_BOUNDARY` | Tool, dialog, queue, command, or agent is still active | Let the run settle or stop work; never force capture of in-flight state. |
| `CHECKPOINT_TOO_LARGE` / `CHECKPOINT_LIMIT` | Capture exceeds size or count limits | Reduce scope, commit or clean work appropriately, or start from a smaller state. |
| `CHECKPOINT_CORRUPT` | Blob fails decryption, size, or SHA-256 verification | Check artifact volume integrity and backups; do not bypass verification. |
| `CHECKPOINT_INCOMPATIBLE` | Versions, model, mode, or protocol differ | Resume with compatible pinned resources. |
| `CHECKPOINT_CONFLICT` | Base/branch/untracked conflict in the fresh workspace | Start from the expected base without conflicting files; never force overwrite. |
| `CHECKPOINT_REPOSITORY_MISMATCH` | Repository identity differs | Resume only in the original allowlisted repository. |
| `CHECKPOINT_UNAVAILABLE` | Expired, restored, revoked, or not yet available | Choose an available checkpoint within retention. |
| `CHECKPOINT_ALREADY_RESUMING` | Another resume already targets the checkpoint | Find the existing resumed run instead of dispatching again. |
| `RESUME_FAILED` | Restore or session verification failed | Inspect the new run's error and events; start fresh if the checkpoint cannot be restored. |
| Local bridge returns `CHECKPOINT_FAILED` | Local bridge has no checkpoint storage | Use the remote control plane. |

## Timeouts and deadlines

| Final reason | Meaning | Resolution |
|---|---|---|
| `inactivity_timeout` | No activity within the configured inactivity window | Increase `INACTIVITY_TIMEOUT_MS` within bounds if the workload legitimately pauses. |
| `awaiting_human_timeout` | A blocking dialog waited past its timeout | Respond promptly; timeout is never approval. |
| `checkpoint_deadline` | Deadline reached and a safe checkpoint was stored | Resume from the checkpoint as a new run. |
| `checkpoint_unsafe_boundary` | Deadline reached but no safe boundary was reachable | Inspect the blocking dialog/tool; the run fails closed. |
| `pi_exit` / `provider_error` | Pi exited unexpectedly or provider failed | Inspect diagnostics, credentials, provider status, and runner artifacts. |

## Storage and operations

| Symptom | Cause | Resolution |
|---|---|---|
| Retention CLI fails | Incomplete config env or unmigrated database | Run with the same production env as the server after migrations complete. |
| Restored checkpoints cannot decrypt | Missing previous encryption key or wrong artifact backup | Restore the matching key ring/backup generation; never disable authentication. |
| Audit rows missing unexpectedly | Retention age exceeded | Audit retention defaults to 365 days; check cleanup logs and `AUDIT_RETENTION_DAYS`. |
| Disk usage grows | Backups, artifacts, or retention cleanup not running | Schedule cleanup, monitor storage metrics, and review backup retention. |

For typed codes and byte/count limits, see [Errors and limits](/reference/errors-and-limits).
