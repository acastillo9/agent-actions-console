---
title: Results and Finishing
description: Interpret run outcomes, finalization payloads, artifacts, finish options, and publication limits.
outline: deep
---

# Results and finishing

> Factory note: for `factory_v1` runs, a clean Finish run with unmet required gates produces the
> typed `failed/workflow_incomplete` result instead of `completed/normal_completion`. A non-publishing
> finish decision selecting "Keep branch (no push)" can complete successfully and is retained in
> `run_finalized.finishOption` plus durable orchestration/approval records for later mapping. A
> `push_pr` decision completes only after the fixed publisher's PR is independently verified and a
> matching verified receipt is persisted; pushed-but-unverified/PR-less/failed publication fails
> with `publication_failed` or `workflow_incomplete` and never counts as normal completion.

A run is complete only when it has a terminal outcome and a finalized record. The console shows a
result panel with the status, reason, summary, error, branch, commit, pull-request reference when
present, artifacts, and message/session counts.

## Terminal outcomes

Control-plane runs end in one of four terminal states:

| Status | Meaning |
|---|---|
| `completed` | The agent settled normally and the runner finalized the run. |
| `failed` | The run ended with missing workflow evidence, a publication failure, provider error, Pi exit, timeout, runner loss, dispatch failure, unsafe checkpoint, or resume failure. |
| `cancelled` | An operator cancelled the workflow or pending dispatch, or the job was cancelled. |
| `checkpointed` | The run ended at a safe boundary after storing a checkpoint; it is not `completed`. |

Common final reasons include `normal_completion`, `provider_error`, `pi_exit`, `inactivity_timeout`,
`awaiting_human_timeout`, `runner_unreachable`, `dispatch_timeout`, `dispatch_failed`,
`cancelled_before_dispatch`, `checkpoint_deadline`, `checkpoint_inactivity`, `checkpoint_failed`, `resume_failed`, and
`checkpoint_unsafe_boundary`.

## Finalization is a durable handshake

Remote completion follows this sequence:

1. Wait for `agent_settled`.
2. Collect final state and messages.
3. Refresh bounded workflow artifacts.
4. Write redacted `run-summary.json` and `events.jsonl` from the runner's attempted outcome.
5. Emit `run_finalized` with the final status, reason, summary, branch, optional commit, safe
   pull-request reference, artifacts, error, message count, and session ID.
6. The control plane normalizes the payload against durable host evidence (for example factory
   gates, authorized verification exception, or verified publication receipt), persists the
   canonical event/run result, and returns the canonical `acceptedOutcome` in the bounded
   acknowledgment, within `--final-ack-timeout-ms` (default 15 seconds).
7. Rewrite `run-summary.json` with the accepted outcome plus `attemptedOutcome`/`acceptedOutcome`
   metadata (the original attempted finalization remains in `events.jsonl`), log the accepted
   outcome, and exit based on it (`0` for accepted non-`failed`; `1` for accepted `failed`).
8. Exit.

If the final event is missing a valid matching acknowledgment, has a malformed or mismatched
outcome, or times out, the runner fails closed with exit `1`. After an uncertain acknowledgment, a
reconnect within the same run/attempt that still has the final event pending retries only that
event idempotently and receives the same canonical accepted outcome without duplicating terminal
history. The control plane's offline timeout can still finalize an unreachable runner as
`failed/runner_unreachable`. Control plane and runner releases carrying this final-outcome contract
must be upgraded together.

## Artifacts

There are two different artifact mechanisms:

- **Run artifacts** referenced by `run_finalized` are bounded, redacted files such as
  `run-summary.json` and `events.jsonl`. The trusted GitHub Actions workflow uploads them as a
  private Actions artifact with 7-day retention.
- **Checkpoint artifacts** (session JSONL, Git bundle, patch, untracked archive) are private
  encrypted blobs stored only in the control-plane artifact store. They are never attached to
  browser history or Actions uploads.

Artifact paths in finalization payloads must be safe relative paths. Pull-request URLs must use
`https://`. A reported branch, commit, or PR link is an observation, not proof that this run
performed a push or merge. The result panel labels agent-reported PR links as reported/unverified
and renders a separate **verified publication receipt** (request/candidate/base/head/PR number,
`github_api` source, timestamp) only from the control plane's persisted host/GitHub verification.
If finalization fails after publication, the receipt still supplies the verified branch, commit,
and PR link in **Run result**. The failure reason explains which requirement was unmet. Check this
receipt before considering another publication. The **Completed** filter uses the run's final
status. A failed run with a verified PR stays in **Failed**.

## Finish decisions

For `factory_v1`, the agent must complete the work and report `execution` and `review` separately
with status `completed`. Completing all tasks or reporting the overall `complete` phase leaves any
missing phase reports open. An early finish request returns the missing requirements to the agent.
Once those requirements are met, the agent can ask for a fresh decision.

When Superpowers reaches finishing, the companion can request a finish approval. The finish card
maps dialog choices to three option IDs:

| Option | Intent |
|---|---|
| `push_pr` | Publish a branch and create/update a pull request. |
| `keep_branch` | Keep the work on its branch without pushing. |
| `merge_local` | Merge locally. |

Availability depends on environment and policy:

- **Local bridge:** finish publishing options are disabled by default. The operator must start the
  bridge with `--allow-finish-publish` to make push/PR choices available.
- **Hosted control plane (detached CI / trusted Actions workflow):** local merge is never offered.
  The agent Actions workflow stays `contents: read`; when `PUBLISHING_ENABLED=true` and a separate
  Publisher App is configured, hosted `push_pr` approval is offered for the exact host-observed
  committed candidate (base/branch/head/diff preview in the finish card). After approval the runner
  uploads an encrypted bundle and waits for the fixed publisher's verified PR receipt. Without
  publishing configured, `push_pr` is unavailable in the UI and companion guard.

Unavailable options are shown disabled with their reason. If Pi requested a finish decision but has
not presented a dialog, the card waits and offers no response. If no dialog is pending during
finishing, the card can send one explicit finish instruction as a normal prompt after a local
operator selection; this fallback is one-shot and still respects unavailable options.

### Finish approval is explicit

- Selecting a choice or confirming sends the actual dialog response.
- Declining or cancelling sends a non-approval response.
- Text entered into an input or editor dialog is feedback, not approval.
- A previously approved choice, a plan document, a passing test, or an agent statement is not a new
  approval.
- Nothing is merged, pushed, discarded, or auto-approved by the dashboard itself.

## Finishing safeguards

- The companion extension's command guard blocks destructive Git commands, `gh pr merge`, and
  push/PR actions until an explicit approved finish choice exists. It is defense-in-depth, not a
  sandbox.
- Remote runs never replay prior push/PR side effects after resume.
- Checkpoint finalization writes no finish or PR metadata for the checkpoint itself.
- The trusted workflow has `contents: read` and no automatic push, PR creation, or merge.

## Inspecting a failed or unusual outcome

1. Read the status badge and result reason.
2. Open the result panel's error and summary.
3. Review the event timeline around the failure: process exit, provider error, timeout, dialog
   expiry, or relay disconnect.
4. In the control plane, inspect the run detail and admin audit records for authorization, cancel,
   dispatch, checkpoint, or resume decisions.
5. For resume failures, check `checkpointStatus`, `resumeFromRunId`, and the failure codes in
   [Checkpoints and resume](/console/checkpoints-and-resume#checkpoint-statuses-and-failures).

For exact payload fields, see [Events](/reference/events#finalization-and-replay).
