---
title: Reference Overview
description: Navigate the protocol, HTTP and WebSocket APIs, CLI, configuration, roles, limits, and errors.
outline: deep
---

# Reference overview

The reference section documents the interfaces exposed by Agent Actions Console. The TypeScript
source in `packages/protocol` and the server implementations remain authoritative when this prose
and the code ever differ.

| Reference | Use it for |
|---|---|
| [Protocol model](/reference/protocol) | Envelopes, versioning, sequences, idempotency, replay, and completion rules. |
| [Commands](/reference/commands) | The ten browser commands, fields, examples, and delivery semantics. |
| [Events](/reference/events) | Event groups, payload summaries, connection-scoped events, and examples. |
| [Runner relay](/reference/relay) | Registration, authentication, relay frames, acknowledgements, and reconnect. |
| [HTTP API](/reference/http-api) | Health, sessions, OAuth, runs, events, dispatch, cancel, audit, metrics, and checkpoint transfer. |
| [Authorization and lifecycle](/reference/authorization) | Permission actions, roles, run states, terminal outcomes, and timeouts. |
| [CLI reference](/reference/cli) | Local bridge, remote runner, and control-plane commands and options. |
| [Configuration](/reference/configuration) | Environment variables, defaults, limits, and production requirements. |
| [Errors and limits](/reference/errors-and-limits) | Error codes, size/count bounds, and rate limits. |

## Authoritative source map

| Contract | Source |
|---|---|
| Commands and constants | [`packages/protocol/src/commands.ts`](https://github.com/acastillo9/agent-actions-console/blob/main/packages/protocol/src/commands.ts) |
| Command and event Zod schemas | [`packages/protocol/src/schemas.ts`](https://github.com/acastillo9/agent-actions-console/blob/main/packages/protocol/src/schemas.ts) |
| Event payload types and error codes | [`packages/protocol/src/events.ts`](https://github.com/acastillo9/agent-actions-console/blob/main/packages/protocol/src/events.ts) |
| Finalization payload | [`packages/protocol/src/finalized.ts`](https://github.com/acastillo9/agent-actions-console/blob/main/packages/protocol/src/finalized.ts) |
| Relay frames and registration | [`packages/protocol/src/relay.ts`](https://github.com/acastillo9/agent-actions-console/blob/main/packages/protocol/src/relay.ts) |
| Workflow projections and artifacts | [`packages/protocol/src/workflow.ts`](https://github.com/acastillo9/agent-actions-console/blob/main/packages/protocol/src/workflow.ts), [`artifacts.ts`](https://github.com/acastillo9/agent-actions-console/blob/main/packages/protocol/src/artifacts.ts) |
| Checkpoint contracts | [`packages/protocol/src/checkpoint.ts`](https://github.com/acastillo9/agent-actions-console/blob/main/packages/protocol/src/checkpoint.ts) |
| Factory bootstrap / `factory_v1` policy | [`packages/protocol/src/factory.ts`](https://github.com/acastillo9/agent-actions-console/blob/main/packages/protocol/src/factory.ts) |
| Secure publication contracts | [`packages/protocol/src/publication.ts`](https://github.com/acastillo9/agent-actions-console/blob/main/packages/protocol/src/publication.ts) |
| Jira intake/lifecycle contracts and mapping | [`packages/protocol/src/jira.ts`](https://github.com/acastillo9/agent-actions-console/blob/main/packages/protocol/src/jira.ts) |
| Control-plane routes and auth | [`apps/control-plane/src/server.ts`](https://github.com/acastillo9/agent-actions-console/blob/main/apps/control-plane/src/server.ts) |
| Role policy | [`apps/control-plane/src/auth/policy.ts`](https://github.com/acastillo9/agent-actions-console/blob/main/apps/control-plane/src/auth/policy.ts) |
| Control-plane configuration | [`apps/control-plane/src/config.ts`](https://github.com/acastillo9/agent-actions-console/blob/main/apps/control-plane/src/config.ts) |
| Trusted workflow | [`.github/workflows/superpowers-agent.yml`](https://github.com/acastillo9/agent-actions-console/blob/main/.github/workflows/superpowers-agent.yml) |
| Host operations scripts/units | [`scripts/ops/`](https://github.com/acastillo9/agent-actions-console/tree/main/scripts/ops), [`deploy/systemd/user/`](https://github.com/acastillo9/agent-actions-console/tree/main/deploy/systemd/user), [`deploy/ops.env.example`](https://github.com/acastillo9/agent-actions-console/blob/main/deploy/ops.env.example) |

## Compatibility rule

Every browser command and event carries `protocolVersion: 1`. Contracts change in
`packages/protocol` first. A client that receives an unknown version must reject it with
`UNSUPPORTED_PROTOCOL_VERSION`; an unknown command type returns `UNKNOWN_COMMAND`. Schemas are
strict: unexpected fields are rejected.
