---
title: Checkpoints and Resume
description: Capture an encrypted safe-boundary checkpoint and resume it as a new supervised run.
outline: deep
---

# Checkpoints and resume

Checkpoint/resume carries a supervised run across workflow executions without pretending an
in-flight process can be suspended. A checkpoint is allowed only at a clean, idle
`agent_settled` boundary. Resume always creates a **new run** with lineage to the old one; the old
run remains immutable.

::: info Remote control plane only
The local loopback bridge has no encrypted artifact store and no resume workflow. A `checkpoint`
command there fails cleanly with `CHECKPOINT_FAILED`.
:::

## Safe boundary requirements

A checkpoint can be captured only when all of the following hold:

- Pi is ready.
- `agent_active` is false.
- No blocking dialog is pending.
- No tool or subagent call is active.
- No queued steer or follow-up work remains.
- No Pi RPC request is in flight.

When an operator or deadline requests a checkpoint during active work, the runner stops new work,
requests an abort, and waits up to `--checkpoint-settle-timeout-ms` (default 15 seconds) for
`agent_settled`. If a blocking dialog persists or a tool refuses to settle, the checkpoint fails
closed with `CHECKPOINT_UNSAFE_BOUNDARY`. In-flight state is never captured or restored.

## What is captured

The checkpoint manifest records bounded metadata plus encrypted private artifacts:

| Artifact | Purpose |
|---|---|
| Session JSONL | Pi conversation state, identified by session ID, leaf ID, file name, and message count. |
| Git bundle | Committed history needed to restore the base/head state. |
| Tracked working patch | Uncommitted changes to tracked files. |
| Untracked archive | Bounded untracked files, including binary content. |

The summary also records repository identity (owner, name, immutable ID), base and head SHA,
branch, model, execution mode, protocol version, bridge/Pi/Superpowers/companion versions, artifact
names/sizes/SHA-256, lineage, committed/tracked/untracked flags, message count, a bounded settled
assistant question when available, reason, and timestamp.

Default capture limits include:

| Limit | Default |
|---|---|
| Artifacts per checkpoint | 32 |
| Single artifact upload/download | 16 MiB |
| Total checkpoint payload | 32 MiB |
| Untracked files | 1,000 |
| Single untracked file | 4 MiB |
| Untracked total stored | 8 MiB |
| Session JSONL | 16 MiB |
| Git bundle | 16 MiB |
| Tracked patch | 8 MiB |
| Lineage length | 50 run IDs |
| Pending question / optional answer | 4,000 / 32,000 characters |

Private artifacts are encrypted with AES-256-GCM in the control plane's local artifact store.
Browser history contains only bounded summary metadata; it never includes session JSONL or raw
artifact content.

## Requesting a checkpoint

An admin can select **Checkpoint run** in the run header. The control plane sends the `checkpoint`
command to the runner. The deadline timer can also request an automatic checkpoint before GitHub's
job timeout terminates the runner.

The live header shows the runner's countdown and warns at five minutes. **Idle checkpoint** means
the runner will try to save the session and workspace when the inactivity window ends. The runner
checks again that work has settled and there are no active tools, commands, pending dialogs, queued
messages or publication in progress. Viewing the page does not reset the timer.

**Dialog timeout** means a human response is pending. Answer the dialog before it expires. AAC
cannot save a pending dialog. If you need to pause, settle the decision first, then use
**Checkpoint run**. A checkpoint is usable only after the run ends as `checkpointed` and the
checkpoint card says `available`.

On success:

1. The runner uploads artifacts and a manifest over TLS using its bound runner session.
2. The control plane validates the manifest, hashes, sizes, repository, run, and safe-boundary
   state. It encrypts the files and saves the checkpoint and all artifact references in one database transaction.
3. A `checkpoint_created` event is persisted with the bounded summary.
4. The old run is finalized with status `checkpointed` and the operator reason,
   `checkpoint_inactivity`, or `checkpoint_deadline`.
5. A checkpoint is **not** `completed`, and no finish/push metadata is synthesized.

If the deadline checkpoint fails because the boundary is unsafe, the run finalizes as
`failed/checkpoint_unsafe_boundary`. A checkpoint failure never auto-approves a dialog or merges
state.

## Resuming

Resume requires an **admin** role and an available, unexpired checkpoint that is not already being
resumed. The checkpoint card lets the operator optionally provide a settled plain-text answer to
deliver once after restore verification.

The control plane creates a new pending run with `resumeFromRunId` (and optional `pendingAnswer`),
then dispatches the fixed workflow with `control_plane_run_id`, `resume_from_run_id`, and
`target_ref` set to the checkpoint's base SHA. The fresh runner registers and waits for `start`
before downloading and restoring the encrypted artifacts with its bound session.

Select **Start run** when the new runner connects. The run skips automatic bootstrap. Legacy runs
remain legacy. A PR follow-up resumes under `factory_v1` with publication disabled. For a factory
run, obtain fresh design and plan approvals, report
execution and review, rerun verification, and request a new finish decision. Check that the PR
preview shows the original target branch and the checkpoint base commit. If the source used a
tag or a raw commit without a known target branch, you can restore the work but hosted PR
publication stays disabled.

### Restore sequence

1. **Verify identity and compatibility.** Repository owner/name/ID, allowlist, protocol/bridge/Pi/
   Superpowers/companion versions, model, execution mode, artifact hashes, sizes, and JSONL syntax
   must match.
2. **Restore Git first.** The workspace must be clean, on the expected base, and free of branch or
   untracked-file conflicts. The runner never runs reset, clean, stash, delete, or overwrite.
3. **Verify session state.** Pi starts with the restored session file (`--session`). The runner
   verifies the session ID, leaf ID, file path, and message count through `get_state` and
   `get_entries` before sending any prompt.
4. **Deliver the optional answer once.** Duplicate start or reconnect does not resend it.
5. **Emit `checkpoint_restored`.** The event records checkpoint/source run IDs, restored session and
   leaf, message count, artifact count, and whether the pending answer was delivered.

A live runner process cannot be resumed. The old run's history stays read-only, and its checkpoint
metadata becomes `restored`. A failed restore finalizes the new run as `failed/resume_failed`.

## What is never restored or repeated

- In-flight tools, subagents, RPC commands, blocking dialogs, or queued messages.
- An automatic approval, rejection, or dialog response.
- A previous push, branch publication, pull request, merge, or other side effect.
- Uncommitted files that would conflict with the fresh workspace.
- A checkpoint after expiry, revocation, or tampering.

After resume, the operator makes fresh decisions. The optional pending answer is the only carried
operator message, and it is delivered at most once.

## Checkpoint statuses and failures

| Error / status | Meaning | Operator response |
|---|---|---|
| `CHECKPOINT_UNSAFE_BOUNDARY` | Active tool, dialog, queue, or unsettled agent | Let work settle or stop it; do not force a checkpoint. |
| `CHECKPOINT_TOO_LARGE` / `CHECKPOINT_LIMIT` | Capture exceeds size/count bounds | Resume from a smaller scope or clean commit. |
| `CHECKPOINT_CORRUPT` | Stored artifact fails decryption/hash/size checks | Do not retry blindly; inspect storage and backups. |
| `CHECKPOINT_INCOMPATIBLE` | Versions, model, mode, or protocol differ | Resume with compatible runner resources. |
| `CHECKPOINT_CONFLICT` | Workspace, branch, or untracked-file conflict | Resolve the new workspace; never force overwrite. |
| `CHECKPOINT_REPOSITORY_MISMATCH` | Repository identity differs from the checkpoint | Use the original allowlisted repository. |
| `CHECKPOINT_UNAVAILABLE` / `CHECKPOINT_ALREADY_RESUMING` | Expired, restored, revoked, or already being resumed | Select another available checkpoint. |
| `RESUME_FAILED` | Restore verification or startup failed | Read the run error and server logs; start fresh if needed. |

## Retention and key rotation

Checkpoints and their encrypted artifacts follow `RUN_RETENTION_DAYS` (default 30 days). Keep old
artifact encryption keys in `ARTIFACT_ENCRYPTION_PREVIOUS_KEYS` while checkpoints encrypted with
them remain within retention. Removing a needed key makes those checkpoints unreadable. See
[Backup, retention, and key rotation](/deployment/backup-and-retention).

For protocol fields, see [Events](/reference/events#checkpoint-events) and the
[operations runbook](/operations#safe-boundary-checkpoint-and-resume-runbook).
