---
title: Introduction
description: What Agent Actions Console is, the problems it solves, and how its two operating modes differ.
outline: deep
---

# Introduction

**Agent Actions Console** is a browser console for supervising long-running coding-agent runs. It
connects a human operator to [Pi](https://github.com/earendil-works/pi) through a structured,
versioned protocol and projects the agent's work into views that are easier to supervise than a raw
terminal.

The project is designed around a simple principle: **prompt acceptance is not completion**. A run is
finished only after the agent settles, the outcome is recorded, and the operator can inspect what
actually happened.

## What you can do

- **Supervise a live Pi session.** Stream assistant output and thinking, inspect tool activity, send
  prompts, steer active work, queue follow-ups, abort work, and answer extension dialogs.
- **Keep history across reconnects.** Commands are idempotent, events carry monotonic sequences, and
  reconnecting browsers replay missed events without duplicates.
- **Understand a Superpowers workflow.** The companion Pi extension reports phases, approvals,
  tasks, verification, and finish decisions. The dashboard keeps reported, observed, inferred, and
  unknown evidence distinct.
- **Make explicit decisions.** Approvals are never automatic. The console separates stopping the
  agent, cancelling a workflow, checkpointing, and finishing a run.
- **Resume from a safe boundary.** A checkpoint captures session and Git state only when no tool,
  dialog, command, or queued work is in flight. Resuming creates a new run and preserves the old
  run's immutable history.
- **Deploy with real access control.** Production mode uses GitHub OAuth operator sessions,
  per-repository roles, GitHub OIDC runner identity, a least-privilege GitHub App, append-only
  audit, and encrypted artifact storage.

## Two operating modes

| | Local loopback bridge | Remote control plane |
|---|---|---|
| Best for | Trying the console, local supervised work | Team workflows, long-running Actions jobs |
| Entry point | `runner-bridge` CLI on `127.0.0.1` | Private HTTPS control plane + PostgreSQL |
| Pi process | Spawned on the same machine | Spawned by an outbound runner in GitHub Actions |
| Authentication | Loopback only; optional dev token for local control-plane fixtures | GitHub OAuth sessions and OIDC runner identity |
| History | In-memory bounded replay | Durable PostgreSQL history |
| Checkpoints | Not available | Encrypted local artifact store on the control plane |
| Dispatch | Start the bridge directly | Browser requests the reviewed `workflow_dispatch` workflow |

Both modes use the same browser application, command/event contracts, Pi process adapter, and
Superpowers projector.

## Architecture at a glance

```mermaid
flowchart LR
  Browser["Operator browser"] -->|"HTTPS + session cookie"| CP["Control plane"]
  Browser -->|"WSS commands + replay"| CP
  CP --> DB[("PostgreSQL")]
  CP --> Store[("Encrypted artifacts")]
  CP -->|"GitHub App dispatch / cancel"| GH["GitHub"]
  GH -->|"workflow_dispatch"| Runner["Outbound runner"]
  Runner -->|"OIDC handshake + relay"| CP
  Runner --> Pi["Pi + pinned Superpowers + companion"]
  Pi --> Repo["Allowlisted repository checkout"]
```

In local mode, the browser connects directly to the loopback bridge and the control-plane boxes are
not involved. See [System architecture](/architecture) for the complete trust-boundary and data-flow
reference.

## Who this documentation is for

- **Operators** who run and supervise agent sessions from the console.
- **Platform and security engineers** who deploy the control plane and configure GitHub access.
- **Integrators** who build clients against the protocol, relay, or HTTP API.
- **Contributors** who work on the Pi adapter, dashboard, workflow projections, or test fixtures.

## Safety model

::: warning Treat runs as sensitive and potentially consequential
Pi and its extensions execute with the runner's OS permissions. Only allowlist trusted repositories
and refs, use disposable repositories for experiments, and keep model credentials in Pi's normal
configuration or repository secrets. Redaction is deterministic best-effort protection, not a
complete secret detector or a security boundary.
:::

The system never automatically pushes, opens a pull request, merges, approves a dialog, or restores
in-flight tool state. Finish publishing is opt-in locally; for hosted `factory_v1` runs, the
separate fixed control-plane Publisher App may push one exact feature ref and create/reuse one PR
only after an explicit candidate-bound human approval (never auto-merge, never agent-side push/PR).
Jira lifecycle sync reflects durable state to configured statuses/comments and moves issues to In
Review only from a correlated verified GitHub publication receipt; it never marks Done/resolved or
auto-requeues failures. See the [threat model](/threat-model) and
[roles and security](/deployment/security-and-roles).

## Next steps

1. [Install the project and its pinned resources](/guide/installation).
2. [Run your first local supervised session](/guide/quick-start).
3. Learn how the [remote control plane and Actions workflow](/guide/remote-runs) fit together.
