# Architecture — Phase 1 and Phase 2

Phase 1 proved that a browser can supervise a local, long-lived Pi process with Superpowers loaded
through validated bridge contracts. Phase 2 preserves that local loopback bridge and adds a private
control plane with PostgreSQL durability, an outbound runner relay for GitHub Actions, and a
run-oriented dashboard. It remains a private proof of concept: temporary shared tokens are not
production authentication and must not be exposed publicly.

## Phase 2 system diagram

```mermaid
flowchart LR
  subgraph Browser["Browser (apps/web)"]
    List["RunList / RunDetail"] --> Hydrate["HTTP history hydrate (bounded pages)"]
    List --> Store["RunStore reducer (sequence idempotent)"]
    List --> Socket["ConsoleSocket (resume cursor + reconnect)"]
    List --> Login["Token login -> HttpOnly SameSite cookie"]
  end

  subgraph ControlPlane["Control plane (apps/control-plane)"]
    API["Fastify HTTP\n/healthz /readyz /api/session\n/api/runs /api/runs/:id/events\n+ same-origin static web"]
    OpWS["Operator WebSocket /ws?runId=...\nresume replay + live tail"]
    RunWS["Runner WebSocket /runner\nregister -> persist/ack -> broadcast"]
    Registry["RunRegistry\none active runner writer per run attempt"]
    Finalize["finalize.ts\nstatus/result/offline timeout"]
    Auth["Shared-token auth\nBearer or HttpOnly cookie; no token URLs"]
    API --> Auth
    OpWS --> Auth
    RunWS --> Auth
    OpWS --> Registry
    RunWS --> Registry
  end

  subgraph DB["PostgreSQL"]
    Runs[("runs")]
    Events[("run_events\n(run_id, sequence) unique")]
    Commands[("commands\n(run_id, command_id) unique")]
  end

  subgraph Runner["Ephemeral runner (packages/runner-bridge --remote)"]
    Client["RemoteClient\noutbound WSS + heartbeat + backoff/jitter"]
    Outbox["Outbox (bounded)\nretry until ack / resync high-water mark"]
    LocalRun["LocalRun\nPhase 1 lanes/replay/dialogs"]
    Lifecycle["LifecycleController\nsettled -> snapshot -> artifacts -> run_finalized"]
    Pi["pi --mode rpc\nfixed argv, shell:false"]
    SP["Pinned Superpowers checkout"]
  end

  subgraph Actions["GitHub Actions (workflow_dispatch only)"]
    WF["superpowers-agent.yml\ntrusted same-repo ref, minimal perms\npinned Node/pnpm/Pi/Superpowers"]
    Art["Private redacted artifacts\n(run-summary.json, events.jsonl; 7 days)"]
  end

  Browser -- "HTTPS + cookie" --> API
  Browser -- "WSS command/resume" --> OpWS
  API --> DB
  OpWS --> DB
  RunWS --> DB
  RunWS --> Registry
  Registry -- "runner_command (run-scoped)" --> Client
  Client -- "runner_register/event/heartbeat" --> RunWS
  Client --> Outbox
  Outbox --> Client
  Client --> LocalRun
  LocalRun --> Pi
  Pi -. temporary package -e .-> SP
  LocalRun --> Lifecycle
  Lifecycle --> LocalRun
  Finalize --> DB
  OpWS -- "WSS BridgeEvent tail" --> Socket
  API -- "history + run list/detail" --> Hydrate
  WF --> Runner
  Lifecycle --> Art
  Art --> WF
```

## Trust boundaries and non-negotiable rules

1. **Browser ↔ control plane:** Same-origin HTTPS (TLS required for non-loopback deployment). CORS is
   disabled; no CORS middleware is registered. Operator authentication uses a shared proof-of-concept
   token from environment/secrets storage. Browser login exchanges it for an `HttpOnly; SameSite=Strict`
   cookie (plus `Secure` when TLS is configured); non-browser clients may send `Authorization: Bearer`.
   Tokens are rejected in URL query parameters. Browser traffic is limited to structured protocol
   commands/events; there is no raw Pi RPC, shell, file explorer, or terminal.
2. **Runner ↔ control plane:** The runner opens an outbound WSS connection to `/runner` with a
   registration token from protected environment/secrets storage, never a URL. Non-loopback remote
   URLs must use `wss://`/`https://`. The runner has no inbound listener in remote mode. Control-plane
   configuration rejects non-loopback listeners without an `https://` public URL.
3. **Browser/relay protocol:** All wire frames reuse `packages/protocol` Zod contracts; relay frames
   add an outer validated envelope around the Phase 1 command/event schema. Incoming frames and
   persisted events are bounded by byte limits. Relay events must match the registered run identity.
   One runner connection is accepted as the active writer per run attempt; a second writer is rejected
   until the first disconnects or is timed out.
4. **Persistence:** Events are persisted in PostgreSQL with primary key `(run_id, sequence)` before
   being acknowledged or broadcast. Duplicate sequence redelivery is idempotent only when the event
   hash matches; conflicting content is rejected. Commands are unique per `(run_id, commandId)` and
   deduplicated by request hash. Run payloads are size-bounded; large outputs are referenced as
   bounded artifact manifests rather than stored inline without limit.
5. **Bridge ↔ Pi process (Phase 1 preserved):** Pi is spawned with an explicit executable and fixed
   argument array (`shell: false`), explicit `cwd`, and explicit `--session-dir`. Browser input never
   contributes arguments or shell strings; prompts are sent only as JSONL records on stdin.
6. **Rendering safety:** Browser renders agent text as text nodes only (no Markdown HTML injection,
   no `innerHTML`/`dangerouslySetInnerHTML`; lint enforces this). Run results render PR links only for
   `https://` URLs. Tool arguments/results/errors and artifacts are bounded and best-effort redacted
   before persistence/display/upload.
7. **Remote control-plane behavior:** Normal completion waits for `agent_settled` (aborting active
   work first when necessary), collects final state/messages, publishes a redacted summary, and shuts
   Pi down gracefully. Error, timeout, and cancellation paths publish redacted outcomes. Cleanup never
   deletes untracked files or force-resets the target repository. Push/branch/PR creation is not
   automatic in Phase 2; any future publish action requires explicit operator instruction and never
   auto-merges.

## Protocol contracts (`packages/protocol`)

### Phase 1 contracts (unchanged)

- `PROTOCOL_VERSION = 1`; every command and event carries `protocolVersion`.
- Every command has a client-generated `commandId`; duplicates with the same `commandId` return the
  stored acknowledgement/error without re-executing; reuse for a different payload returns
  `DUPLICATE_COMMAND_ID`.
- Commands: `start`, `prompt` (optional `streamingMode: steer|follow_up`), `steer`, `follow_up`,
  `abort` (optional `clearQueue`), `dialog_response`, `resume` (`afterSequence`, optional `runId`),
  `ping`, `shutdown`.
- Events: `connection_state`, `run_state`, `assistant_delta`, `message_block_completed`,
  `message_completed`, `tool_start`, `tool_update`, `tool_end`, `extension_ui_request`,
  `dialog_resolved`, `command_ack`, `command_error`, `agent_start`, `agent_end`, `agent_settled`,
  `queue_update`, `retry`, `compaction`, `diagnostic`, `process_exit`, `replay_gap`.
- Logged events have monotonic `sequence >= 1`. Connection-scoped `connection_state`/`replay_gap`
  have `sequence: 0` and never enter durable history or advance cursors. Phase 2 also uses
  sequence-0 transient `command_ack`/`command_error` frames on the operator socket for control-plane
  handled `resume`/`ping` responses and pre-delivery rejections (runner disconnected, duplicate,
  terminal run); these are never persisted.

### Phase 2 additions

- `run_finalized` durable event payload: `status` (`completed|failed|cancelled`), bounded `reason`,
  `summary`, optional `branch`/`pullRequest` (`https://` URL only), bounded artifact manifest
  (`name`, safe relative `path`, `bytes`, `sha256`), bounded `error`, optional message count and
  session id.
- Durable control-plane run statuses: `queued`, `runner_connecting`, `ready`, `waiting_for_input`,
  `running`, `disconnected`, `completed`, `failed`, `cancelled`. These are run states, not
  Superpowers phases. `waiting_for_input` is derived from pending extension dialogs; active work maps
  to `running`.
- Relay frames (`packages/protocol/src/relay.ts`):
  - runner → control plane: `runner_register` (repository owner/name/id, GitHub run id/attempt,
    optional `runId`, ref, resolved SHA, optional objective/model/execution mode/last acked sequence),
    `runner_event` (full validated `BridgeEvent`), `runner_heartbeat`.
  - control plane → runner: `runner_registered` (stable `runId`, durable high-water sequence,
    heartbeat interval), `runner_event_ack`, `runner_command` (validated `BrowserCommand`),
    `runner_heartbeat_ack`, `runner_error` (typed code + fatal flag).
- Relay limits: frame size bound (default 2 MiB), command/objective/summary/error/artifact count and
  path bounds, bounded operator socket buffers, bounded runner outbox (events/bytes).

## Control plane and persistence

- `apps/control-plane/src/config.ts` validates all environment configuration strictly. Non-loopback
  listeners and public URLs require TLS. Operator and runner tokens are distinct, required, and never
  included in diagnostics; `describeConfig` omits tokens and database URLs.
- `db/migrations.ts` creates `schema_migrations`, `runs`, `run_events`, and `commands` on an empty
  database under an advisory lock; migrations are idempotent.
- `runs` stores repository owner/name/id, GitHub run id/attempt, ref, target, status, runner
  connection metadata/timestamps, Pi session metadata, final branch/PR/result/error summary, and
  parsed GitHub identity uniqueness `(repository_id, github_run_id, github_run_attempt)`.
- `run_events` stores validated event type/timestamp/payload plus byte size and stable hash, keyed by
  `(run_id, sequence)`. Run row updates for run state/finalization happen in the same transaction as
  event insertion so status and history cannot diverge.
- `commands` stores client `commandId`, type, sender placeholder, canonical request hash, request,
  delivery/completion state, delivery attempts, and result/error metadata.
- Routes: unauthenticated `GET /healthz` and `GET /readyz` (DB check), session login/logout/status,
  authenticated `GET /api/runs` (summaries only; no event payloads/result/objective),
  `GET /api/runs/:id`, and bounded `GET /api/runs/:id/events?after=<sequence>&limit=<limit>` (limit
  clamped to configured maximum; invalid queries rejected). The production web build is served
  same-origin with SPA fallback to `index.html` for `/runs/:id`.
- `relay/operator-socket.ts` binds `/ws?runId=<uuid>`, sends `connection_state`, buffers live events
  until the first `resume`, replays durable events after the cursor from PostgreSQL, flushes buffered
  events with sequence deduplication, then tails live events. Slow/non-resuming operators are closed
  with 1013 at bounded event/byte limits; broadcasts are non-blocking and never stall runners.
- `relay/runner-socket.ts` validates registration identity, enforces one active writer per run
  attempt, persists and acknowledges events, updates run/command state transactionally, broadcasts
  duplicates-free events to operators, redelivers unfinished commands after reconnect, and handles
  heartbeat/half-open detection. On disconnect the run becomes `disconnected` and an offline timeout
  finalizes it as `failed` (`runner_unreachable`) with a synthetic durable `run_finalized` event.
- `relay/run-registry.ts` tracks active runner writers and operator subscribers in memory (single
  control-plane instance; multi-instance HA is out of scope).

## Runner remote mode, reconnect, and finalization

- `packages/runner-bridge/src/remote/registration.ts` validates URL/token/identity, resolves the
  `/runner` WebSocket URL (`wss://` for non-loopback), and never places tokens in URLs. CLI `--remote`
  parses remote-only flags while reusing Phase 1 bridge flags for Pi/session/extension setup.
- `remote/outbox.ts` holds unacknowledged events in sequence order with hard event/byte bounds.
  On reconnect, the control plane's `lastPersistedSequence` resync is applied so already-durable
  events are not resent; remaining events are redelivered until acknowledged. Overflow triggers
  bounded failure rather than unbounded memory growth.
- `remote/client.ts` opens the outbound WSS connection with `Authorization: Bearer`, registers before
  accepting events/commands, sends application heartbeats, retries unacknowledged events, detects
  half-open connections, reconnects with bounded exponential backoff plus jitter, and stops on fatal
  handshake/relay errors. A runner does not exit because an operator socket closes; Pi keeps running
  and events buffer in the bounded outbox while reconnecting.
- `remote/runner.ts` creates the `LocalRun` only after registration assigns a stable `runId`, forwards
  commands in arrival order into LocalRun's serialized lanes (never awaiting long-running prompts
  inline), forwards events to the outbox, and couples lifecycle finalization to outbox durability.
- `lifecycle.ts` classifies outcomes: normal completion requires `agent_settled` (aborting active work
  first when shutdown is requested), then fetches final state/messages, writes artifacts, emits
  `run_finalized`, and closes Pi gracefully. Provider failure in the last assistant message becomes
  `failed/provider_error`; unexpected Pi exit becomes `failed/pi_exit`; inactivity timeout becomes
  `failed/inactivity_timeout`; OS/signal cancellation produces `cancelled` (distinct from an RPC
  `abort`, which stops agent work but leaves the run ready and usable). Failure/timeout/cancel paths
  preserve redacted summaries/artifacts. Finalization waits for durable acknowledgement of the
  terminal event (bounded timeout) before the remote runner exits; a missing browser does not block
  finalization.
- `artifacts.ts` enforces safe relative paths, rejects traversal/absolute paths/symlinks, bounds file
  count/size/total, hashes referenced files, and writes bounded redacted `run-summary.json` and
  `events.jsonl` artifacts. Cleanup only stops Pi; it never deletes untracked target files.

## Dashboard adaptation

- `apps/web` detects control-plane mode via `/api/session`; the Phase 1 loopback console remains
  available when that route is absent, preserving local Phase 1 behavior and live smoke.
- In control-plane mode, unauthenticated users sign in with the operator token (exchanged for an
  HttpOnly cookie; token not stored in browser storage or URLs). `RunList` polls run summaries and
  never renders event payloads/tokens. `RunDetail` hydrates bounded HTTP event pages from sequence 0,
  then opens `/ws?runId=...` resuming from the last hydrated sequence; `EventSequencer`/`RunStore`
  deduplicate overlapping HTTP/WSS events by sequence and preserve Phase 1 conversation/dialog/
  steering/abort controls. `RunResult` renders terminal status, summary, branch, safe HTTPS PR link,
  artifact manifest, and errors.

## Actions workflow boundary

- `.github/workflows/superpowers-agent.yml` is `workflow_dispatch`-only on a trusted same-repository
  ref, with validated inputs (`target_ref`, `objective`, allowlisted `model`, optional
  `execution_mode`), verified resolved commit and same-repository remote, pinned Node/pnpm, lockfile
  install, minimal `contents: read` permissions, a 330-minute job timeout, configurable shorter
  inactivity timeout (default 30 min), and 7-day private redacted artifact upload.
- `scripts/ci/install-agent-resources.sh` installs exact Pi `1.10.0` into a local prefix and checks
  out Superpowers `7.1.0` at commit `522986dabe61efd8bee711a6ffe30df679cf6195` with fail-fast version
  and commit verification. No global installs or unpinned branches are used.
- Pi credentials come from the `PI_AUTH_JSON` secret, written mode `0600` into an ephemeral Pi agent
  directory; the runner token comes from `CONTROL_PLANE_RUNNER_TOKEN`. Values are never printed or
  placed in URLs. Phase 2 does not grant write permissions or create branches/PRs; explicit approved
  finish behavior remains for later phases.

## Phase 1 local bridge (preserved)

The local `runner-bridge` still supports loopback-only operation without the control plane:

- `BridgeServer` binds only `127.0.0.1`, serves the web build, exposes `/healthz` and `/ws`.
- `LocalRun` serializes session mutation lanes separately from `dialog_response` so an extension
  command whose Pi `prompt` response waits on a dialog cannot deadlock its resolving response.
- Startup failure cleans up the child and marks `failed`; prompt acceptance is not completion;
  `agent_settled` ends active work. `abort` with `clearQueue` sends `clear_queue` before `abort`.
- `EventLog` is a bounded in-memory replay buffer; the server buffers live broadcasts until a new
  connection's first `resume` replay completes; a slow client is closed with 1013 so Pi stdout never
  stalls. Phase 2 adds PostgreSQL durability on the control plane while keeping this local path.

### Pi framing and lifecycle (Phase 1 details)

- Pi stdout uses a strict byte-level LF splitter (optional trailing CR); U+2028/U+2029 remain inside
  JSON strings; malformed records become diagnostics. Stdout is continuously drained, stderr is
  separate diagnostics, stdin writes honor backpressure.
- Pi RPC commands/responses correlate by unique id; out-of-order responses, duplicate ids, and
  unexpected records are handled safely. Extension UI dialogs track pending/answered/cancelled/
  expired states with bounded timeout; fire-and-forget UI methods are surfaced without responses.
- Assistant deltas stream live and are replaced by authoritative block/message content with stable
  bridge-assigned message ids. Retries/compaction/steering continue until `agent_settled`.
- Shutdown closes stdin, waits the grace window, then escalates SIGTERM/SIGKILL only if needed; tests
  verify no orphan Pi child remains.

## Superpowers boundary

Superpowers is loaded unchanged via Pi's temporary package mechanism (`--extension <pinned checkout>`
or pinned `git:` spec) without forking or mutating global Pi settings. Phase 2 does not add structured
Superpowers phase/artifact/approval detection; phase display/inference remains Phase 3. A companion
extension can be added later without changing browser contracts.

## Source layout

```text
apps/web/                  React dashboard: RunList/RunDetail, HTTP history client, socket, reducer,
                           RunResult, preserved local Phase 1 console, Playwright e2e
apps/control-plane/        Fastify lifecycle/config/auth, PostgreSQL migrations + repositories,
                           durable runs/events/commands, operator/runner relay sockets, finalization
packages/protocol/         Shared command/event/relay/run-finalized Zod contracts and limits
packages/runner-bridge/    Phase 1 Pi bridge + remote client/registration/outbox/runner, lifecycle,
                           bounded artifacts, Pi process/client/session
.github/workflows/         Trusted workflow_dispatch runner job
scripts/ci/                Pinned Pi/Superpowers installer
tests/fixtures/            fake-pi.ts, disposable target repo, dialog extension, e2e CP fixture
tests/integration/         Cross-process bridge + control-plane/runner integration with PostgreSQL
tests/static/              Workflow/installer security checks
docs/                      Architecture, operations, verification evidence (Phase 1 and Phase 2)
```
