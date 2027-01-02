---
title: Remote GitHub Actions Runs
description: How browser dispatch, the control plane, outbound runners, and trusted workflows work together.
outline: deep
---

# Remote GitHub Actions runs

Remote mode turns Agent Actions Console into a private control plane for supervised coding-agent
jobs on GitHub Actions. The browser never receives a GitHub token or raw runner credential. The
control plane authenticates operators, authorizes actions per repository, dispatches one reviewed
workflow through a least-privilege GitHub App, and accepts an outbound relay connection from the
runner.

## End-to-end flow

```mermaid
sequenceDiagram
  actor Operator
  participant Console as Browser console
  participant CP as Control plane
  participant GitHub as GitHub
  participant Runner as Actions runner
  Operator->>Console: Submit repository, ref, objective, model, mode
  Console->>CP: POST /api/runs + Idempotency-Key
  CP->>CP: Authorize admin + validate allowlists
  CP->>CP: Persist pending run + dispatch request
  CP->>GitHub: Dispatch fixed workflow with control_plane_run_id
  GitHub->>Runner: Start trusted workflow job
  Runner->>GitHub: Request OIDC token (audience = control plane)
  Runner->>CP: WSS /runner with OIDC bearer token
  CP-->>Runner: Bound short-lived runner session + run correlation
  CP-->>Console: WSS events, replayed and persisted
  Operator->>Console: Prompt, steer, follow up, answer dialogs
  Console->>CP: Validated browser commands
  CP-->>Runner: Run-scoped runner_command frames
  Runner->>CP: Final event + artifacts
  CP-->>Console: run_finalized
```

## What the browser dispatches

The browser calls `POST /api/runs` with:

- `repository`: an allowlisted target `owner/name` with an immutable numeric ID configured on the
  server.
- `targetRef`: a branch, tag, or commit SHA in the selected target repository.
- `objective`: bounded, non-empty text.
- `model`: one of the server's allowlisted models exposed to the UI.
- `executionMode`: `inline` or `subagent` metadata.
- Optional `startMode`: `manual` (default) or `automatic`; automatic runs are bootstrapped by the
  control plane once after runner registration (start then objective prompt) with no browser Start/
  Prompt clicks.
- Optional `supervisionPolicy`: `legacy` (default) or `factory_v1`; `factory_v1` enforces host
  completion gates (bootstrap, design/plan approvals, execution/review, verification, explicit
  finish) and returns typed `failed/workflow_incomplete` on unmet clean shutdown.
- Optional resume fields when resuming from an available checkpoint (resume never re-bootstraps or
  replays the objective).

The admin `NewRun` form defaults to manual/legacy and exposes the automatic/factory_v1 choices; UI
selection is convenience only—server validation and stored policy are authoritative. Future Jira
source identity is intentionally not a browser input.

The control plane creates a durable pending run and dispatch request **before** calling GitHub. It
dispatches the fixed reviewed workflow in the central `GITHUB_WORKFLOW_REPOSITORY` with exact
allowlisted target identity inputs. The GitHub App has only the permissions needed for that fixed
central dispatch/cancel path plus read-only target checkout brokering. The control plane never
accepts arbitrary workflow files, YAML, shell commands, package names, or setup fields from the
browser.

## Runner identity and reconnect

The trusted workflow grants `contents: read` and `id-token: write`. The runner requests a GitHub
Actions OIDC token for the configured audience and presents it only in the runner handshake
Authorization header.

The control plane verifies:

- RS256 signature against GitHub's JWKS, issuer, audience, and time claims.
- Single-use `jti` replay protection.
- The configured central trusted workflow repository, workflow ref, reviewed workflow identity,
  and run/attempt.
- The allowlisted target repository identity/ref/SHA separately for registration and checkout.

For a private target, the trusted workflow first calls the control-plane checkout broker with
central OIDC, pending run ID, and one-time dispatch nonce. The broker issues a single-use
target-scoped `contents:read` installation token; the trusted workflow checks out the target into a
separate directory and never passes that token to Pi.

A valid OIDC token is exchanged for a short-lived opaque runner session token bound to the run and
attempt. Reconnects use that session token; a `401` triggers one fresh OIDC request. Runner
sessions are revoked on finalization, cancellation, or offline timeout with a bounded reconnect
grace. OIDC, checkout, and session tokens never enter event history, browser responses, URLs, logs,
or database plaintext.

## Durable events and reconnect behavior

1. Runner events are validated and centrally redacted before persistence.
2. Events are stored in PostgreSQL under `(run_id, sequence)`.
3. Duplicate sequence delivery is accepted only when the redacted event hash matches.
4. The event is acknowledged to the runner and broadcast to authorized operators.
5. On reconnect, the runner resynchronizes from the durable high-water mark and resends only
   unpersisted events and unfinished commands.
6. Operators resume with their last sequence. Live events are buffered while replay runs, overlaps
   are deduplicated, and slow clients are closed with code `1013` rather than exhausting memory.

Only one active runner writer is allowed per run attempt. There is no implicit takeover.

## Runner environment and workflow

The reviewed workflow lives at `.github/workflows/superpowers-agent.yml` in the central
`GITHUB_WORKFLOW_REPOSITORY`. It is `workflow_dispatch`-only on an allowed central ref with:

- Pinned actions, Node, pnpm, Pi `1.12.0`, and Superpowers `7.1.0`.
- `contents: read` and `id-token: write`; no static runner token secret and no App private key.
- Separate central source and target checkouts; target access comes only from the one-time
  brokered `contents:read` token returned to the pre-Pi step and is never persisted.
- Validated inputs including target owner/name/immutable ID, target ref, bounded objective,
  allowlisted model, execution mode, `start_mode`, `supervision_policy`, control-plane run ID,
  one-time dispatch nonce, optional resume source run ID, and optional bounded inactivity timeout;
  330-minute job timeout.
- A mandatory [Linux sandbox](/architecture#linux-runner-sandbox). The host proxy uses the central
  `PI_AUTH_JSON` secret; Pi receives only a temporary placeholder. Direct internet access is blocked.
  Package downloads require explicitly allowlisted registry hosts.
- Bounded, redacted `run-summary.json` and `events.jsonl` artifacts retained for seven days.
- No automatic push, pull request, merge, or agent-side finish-publish option. For hosted
  `factory_v1` runs, only the separate fixed control-plane Publisher App may push the exact
  candidate-bound feature ref and create/reuse one PR after explicit human approval (never
  auto-merge). Target repositories need no `.github/workflows`, runner packages, or console
  integration files.

The runner's default deadline is 325 minutes, below the workflow timeout. Inactivity and
awaiting-human timeouts default to 30 minutes each. Awaiting-human timeouts never auto-approve.
At the inactivity limit, a safely settled run can [save a checkpoint](/console/checkpoints-and-resume)
automatically. The run header shows which timer expires first and warns at five minutes.
At the deadline, the runner requests a safe-boundary checkpoint and finalizes the run before GitHub
terminates the job.

## Cancellation, abort, checkpoint, and finish

These are intentionally different controls:

| Control | Actor | Effect |
|---|---|---|
| **Stop agent** / `abort` | Operator | Stops active Pi work; the session remains usable for another prompt. |
| **Cancel run** | Admin | Authorized, audited cancellation of the GitHub workflow or pending dispatch. |
| **Checkpoint run** | Admin | Stops new work, waits for a safe boundary, stores encrypted state, and ends the old run as `checkpointed`. |
| **Finish run** / shutdown | Operator | Requests normal shutdown; remote completion still waits for `agent_settled` and durable finalization. |

A checkpoint never restores in-flight tools, dialogs, commands, or queued work. A resumed run is a
new workflow dispatch with lineage back to the old run. The old run remains immutable. See
[Checkpoints and resume](/console/checkpoints-and-resume).

## What you need to configure

Remote mode requires a production control plane, GitHub OAuth credentials, a GitHub App, an OIDC
audience, exact repository/workflow/model allowlists, and an artifact encryption key. Optional
signed Jira intake/lifecycle sync, hosted publication (separate Publisher App), and Phase 5
operations are configured separately. The complete setup is in:

- [Production deployment](/deployment/production)
- [GitHub setup](/deployment/github-setup)
- [Jira Cloud intake and lifecycle sync setup](/deployment/jira-setup)
- [Backup, retention, and rotation](/deployment/backup-and-retention)
- [Configuration reference](/reference/configuration)
- [Operations runbook](/operations)

::: tip Start with the reference deployment
The production configuration fails closed on missing or unsafe settings. Use
`deploy/env.production.example`, keep the resulting `.env.production` private with mode `0600`,
and verify `/healthz`, `/readyz`, login, authorization, dispatch, runner registration, rollout
flags, and checkpoint behavior before admitting operators. On hosts with a shared proxy or
Cloudflare Tunnel, use the loopback `console-ingress` overlay (`deploy/docker-compose.proxy.example.yml`)
and never start base Compose Caddy on ports 80/443.
:::
