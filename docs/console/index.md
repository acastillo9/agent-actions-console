---
title: Console Overview
description: Understand the console's local, authenticated, run-list, and run-detail views.
outline: deep
---

# Console overview

The browser application adapts to the mode it detects at startup:

- **Local mode:** when the server has no `/api/session` endpoint (the loopback bridge), the browser
  opens the single-run workspace directly.
- **Control-plane mode:** the browser checks `/api/session`, shows GitHub sign-in or local
  development-token login, then presents the run list and per-run workspace.

All modes render agent output as **text only**. Raw HTML is never injected, Markdown is displayed
safely, remote images are not loaded, and pull-request links are rendered only for `https://` URLs.

## The run list

After authentication, the run list shows the repositories and runs the current operator may access.
Each summary can include:

- Repository, target ref, and commit SHA.
- Control-plane status: `queued`, `runner_connecting`, `ready`, `waiting_for_input`, `running`,
  `disconnected`, `completed`, `failed`, `cancelled`, or `checkpointed`.
- Dispatch state and any pending-dispatch error or timeout.
- GitHub run ID and attempt once correlated with the runner.
- Model, execution mode, timestamps, result summary, and resume lineage where available.
- Additive host orchestration metadata (start mode, supervision policy, bootstrap/factory state,
  finish option), server-derived Jira source/sync state/dead-letter and rollout mode, and
  bounded publication state/verified receipt evidence where present. The list filter accepts Jira
  issue key or immutable id (always intersected with repository authorization).

The list is filtered to repositories authorized for the signed-in operator. Opening a run the
operator cannot view returns `403`.

### Browser dispatch

Operators with an **admin** role on an allowlisted repository also see the **Dispatch trusted
workflow** form. It accepts only:

- Repository — selected from the admin-authorized target allowlist; target repositories need no
  workflow or runner files.
- Target ref — a branch, tag, or commit in the selected target repository.
- Objective — bounded text.
- Model — selected from `ALLOWED_MODELS` exposed by `/api/session`. For GPT-6.3 Astra via GitHub
  Copilot, choose `github-copilot/gpt-6.3-astra`.
- Effort — optional Pi reasoning effort (`thinkingLevel`), initially `default (model default)`.
  Astra supports `low`, `medium`, `high`, `xhigh`, and `max`. `github-copilot/gemini-4-neon`
  supports `low` through `xhigh`; `opencode-go/kimi-k3.1-pro` and `opencode-go/deepseek-v4.1-flash`
  support `low`, `high`, and `max`.
- Execution mode — `inline` or `subagent` metadata.
- Start mode — `manual` (default) or `automatic`; automatic runs are bootstrapped once by the
  control plane after runner registration.
- Supervision policy — `legacy` (default) or `factory_v1` host completion gates.

Each submission generates an idempotency key so retrying the same browser request cannot dispatch
the workflow twice. The new run is persisted as pending before GitHub is called. A runner must then
register with the matching control-plane run ID and valid OIDC identity. Missing runners time out
to `failed` with `dispatch_timeout` (default `DISPATCH_TIMEOUT_MS=600000`); queued Jira work waiting
for capacity is not counted. Jira source identity is server-derived and never accepted as browser
input.

## The run workspace

The run detail page loads run metadata and conversation state in one HTTP snapshot, then
subscribes to live events after that snapshot’s cursor. Older servers and oversized snapshots
use paginated history instead. The workspace contains:

- **Run header** with status, repository, ref, SHA, model, execution mode, runner state, cost when
  reported, and admin controls. A connected runner can show a countdown to the next timeout or
  [automatic checkpoint](/console/checkpoints-and-resume#requesting-a-checkpoint), with a warning
  at five minutes. The runner keeps its own timers when the tab is closed.
- **Run controls** for starting, stopping the agent, and shutting down/finishing.
- **Conversation and tool console** for messages, thinking, tool calls, retries, compaction,
  diagnostics, and process state.
- **Composer** for prompts, steering, and follow-ups.
- **Dialog host** for blocking extension UI requests.
- **Workflow views** for phases, approvals, tasks, reviews, verification, execution mode,
  orchestration (`OrchestrationCard`), finish decisions with hosted publication candidate/receipt
  evidence, artifacts, and diffs.
- **Result, Jira, and checkpoint panels** for final outcomes, artifacts, checkpoint metadata,
  resume, Jira sync/dead-letter retry (`JiraSyncCard`) and rollout badge.

Connection and run status are separate. For example, the browser can be `disconnected` while the
remote runner keeps working; reconnecting replays the missing events.

## Mode comparison in the UI

| Capability | Local bridge | Control plane |
|---|---|---|
| Single-run workspace | Yes | Yes |
| Run list and HTTP history hydration | No | Yes |
| Sign-in screen | No | GitHub OAuth in production; dev token locally |
| Browser dispatch | No | Admin only |
| Cancel workflow | No | Admin only |
| Request a checkpoint or resume | No | Admin only, with encrypted artifact storage |
| Record a verification exception | No | Repository approver or admin on a blocked `factory_v1` run |
| Label for shutdown | **Shutdown bridge** | **Finish run** |

## Rendering and content rules

The dashboard treats all agent, repository, and extension text as untrusted display content:

- React text nodes are used for messages, tool payloads, artifact previews, and checkpoint
  questions.
- Raw HTML injection and `innerHTML` are rejected by ESLint.
- Artifact and diff previews are bounded, with truncation, binary, and oversized notices surfaced.
- Repository-relative paths reject traversal, absolute paths, backslashes, NUL, and symlink escapes.
- The browser never receives raw Pi session JSONL or private checkpoint artifact payloads.

Continue with [Runs, prompts, and controls](/console/runs-and-prompts).
