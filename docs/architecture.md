---
title: System Architecture
description: Components, trust boundaries, protocol, authentication, dispatch, audit, checkpoint/resume, lifecycle, and artifact-store design.
outline: deep
---

# Architecture — Phases 1–5

Phase 1 proved that a browser can supervise a local, long-lived Pi process with Superpowers loaded
through validated bridge contracts. Phase 2 preserves that local loopback bridge and adds a private
control plane with PostgreSQL durability, an outbound runner relay for GitHub Actions, and a
run-oriented dashboard. Phase 3 adds structured Superpowers workflow projections, bounded safe
artifact views, a companion Pi extension for reporting/approvals, and explicit execution-mode/finish
decision controls. Phase 4 replaces production shared tokens with verified GitHub OIDC runner
identity and GitHub OAuth operator sessions/roles, adds least-privilege GitHub App browser dispatch
and cancellation, per-action authorization, append-only audit, centralized limits/redaction,
retention and an encrypted local artifact store, and safe-boundary cross-run checkpoint/resume.
Plans 1–4 add automatic factory bootstrap/`factory_v1` gates, secure candidate-bound hosted
publication via a fixed Publisher App and verified receipts, signed Jira intake, and transactional
Jira lifecycle outbox synchronization. Phase 5 adds scheduled paired backups, monitored retention,
content-free operational monitoring, disposable restore/key-rotation drills, and documented
ownership/RPO/RTO/rollback/accepted limits; off-host copy and external alert delivery remain
owner-accepted **BLOCKED** local-only interims (follow-up target 2027-01-10). Production is a
**containerized single-node deployment** behind a TLS-terminating ingress; multi-instance
HA/multi-region failover remains out of scope. Non-production local/test mode keeps Phase 1
loopback shared-token behavior for fixtures; production fails closed on shared tokens or insecure
config. Owner decisions and the threat model are in [threat-model.md](threat-model.md); operations
schedules/backup/rollback are in [operations.md](operations.md) and
[deployment/backup-and-retention.md](deployment/backup-and-retention.md).

## Production system diagram

```mermaid
flowchart LR
  subgraph Operator["Operator browser"]
    List["RunList / NewRun / RunDetail"] --> Hydrate["HTTP snapshot + cursor (paged history fallback)"]
    List --> Store["RunStore reducer (sequence idempotent)"]
    List --> Socket["ConsoleSocket (resume cursor + reconnect)"]
    List --> Login["GitHub OAuth login -> HttpOnly SameSite=Strict session cookie"]
  end

  subgraph Proxy["TLS proxy (Caddy reference)"]
    TLS["HTTPS/WSS termination + security headers"]
  end

  subgraph ControlPlane["Control plane (single container)"]
    API["Fastify HTTP\n/healthz /readyz /api/session /api/auth/github/*\n/api/runs /api/runs/:id/{events,cancel}\n/api/audit /api/metrics /api/runner/checkpoints/*\n+ same-origin static web"]
    OpWS["Operator WSS /ws?runId=...\nper-message role re-check + replay + live tail"]
    RunWS["Runner WSS /runner\nGitHub OIDC verify -> short-lived session"]
    Registry["RunRegistry\none active runner writer per run attempt"]
    Finalize["finalize.ts\nstatus/result/dispatch/offline timeout"]
    Auth["Operator sessions + roles\nGitHub permission cache (bounded)"]
    App["GitHub App client\ninstallation token (actions: write)"]
    Audit["Append-only audit_log\n(trigger rejects UPDATE/DELETE)"]
    Store["Encrypted artifact store\nAES-256-GCM local volume"]
    Metrics["Content-free metrics"]
    Dispatch["DispatchService\nvalidated fixed workflow + idempotency"]
  end

  subgraph DB["PostgreSQL"]
    Runs[("runs / run_events (run_id, sequence)\ncommands (run_id, command_id)\noperator_sessions / oauth_states\nrunner_sessions / oidc_replays\ndispatch_requests\ncheckpoints / checkpoint_artifacts")]
  end

  subgraph GitHub["GitHub"]
    OAuth["OAuth/API endpoints\nidentity + repo permission"]
    OIDC["Actions OIDC issuer/JWKS\nrepository/run/ref/workflow claims"]
    Actions["Trusted workflow_dispatch\nsuperpowers-agent.yml\ncontents: read, id-token: write"]
  end

  subgraph Runner["Ephemeral runner (packages/runner-bridge --remote)"]
    Client["RemoteClient\nOIDC/session auth + heartbeat + backoff/jitter"]
    Outbox["Outbox (bounded)\nretry until ack / resync high-water mark"]
    LocalRun["LocalRun\nPhase 1 lanes/replay/dialogs/safe-boundary checkpoint"]
    Checkpoint["Checkpoint capture/restore\nbounded Git/session/untracked"]
    Lifecycle["LifecycleController\ndeadline/awaiting-human/settled finalization"]
    Egress["Host HTTPS proxy\nprovider credentials"]
    subgraph Sandbox["bubblewrap: private network, PID and mounts"]
      Pi["pi --mode rpc\ndecoy auth.json"]
      SP["Pinned Superpowers + companion extension"]
      Bridge["Loopback proxy bridge"]
    end
  end

  BrowserFlow[" "] -.-> List
  List -- "HTTPS + cookie" --> TLS --> API
  Socket -- "WSS command/resume" --> TLS --> OpWS
  API --> Auth
  API --> Dispatch
  API --> DB
  API --> Audit
  API --> Store
  OpWS --> Registry
  RunWS --> Registry
  Registry -- "runner_command (run-scoped)" --> Client
  Client -- "runner_register/event/heartbeat\nOIDC or session bearer" --> RunWS
  RunWS --> DB
  RunWS --> Audit
  RunWS --> Metrics
  Finalize --> DB
  Auth --> OAuth
  Dispatch --> App
  App --> OAuth
  RunWS --> OIDC
  Actions --> Runner
  Client --> Outbox
  Outbox --> Client
  Client --> LocalRun
  LocalRun --> Checkpoint
  Client -- "runner-auth checkpoint upload/download" --> TLS
  LocalRun --> Lifecycle
  LocalRun --> Pi
  Pi -. "temporary package -e" .-> SP
  Pi --> Bridge
  Bridge -- "Unix socket" --> Egress
  Egress -- "Authenticated HTTPS" --> Model["Selected model API"]
  Egress -- "Copilot OAuth: api.github.com A query" --> DNS["Cloudflare DNS over HTTPS"]
  Lifecycle --> LocalRun
  OpWS -- "WSS BridgeEvent tail" --> Socket
  API -- "history + run list/detail + checkpoint metadata" --> Hydrate
  Lifecycle --> Actions
```

## Linux runner sandbox

The trusted workflow runs the built bridge with `--remote --sandbox`. The host process owns the
control-plane connection, OIDC and session tokens, checkpoint and publication clients, and the
per-run egress proxy in `packages/runner-bridge/src/sandbox/`. It reads `PI_AUTH_JSON` once and
removes it from the environment before creating the run. Only the selected provider is configured
in Pi's read-only `auth.json`, with a fresh random placeholder. The host retains the real key in
memory. The local loopback bridge uses its normal Pi configuration unless `--sandbox` is requested.

1. `launch.ts` prepares a private Unix socket and an ephemeral TLS certificate for the exact
   allowed names. `PiProcess` launches `/usr/bin/bwrap` with an empty environment, explicit
   mounts, `--unshare-net`, a private PID namespace and a new `/proc`. The checkout and session
   paths stay identical for checkpoint/restore. Tools and extensions are read-only, the target's
   `.git/hooks` is masked and `.git/config` is read-only. Scratch space and home live in tmpfs.
2. `guest.ts` checks for loopback alone, checks the socket and starts the in-namespace loopback
   bridge. It launches Pi with fixed RPC arguments and inherited JSONL streams. The pinned client
   uses its offline model catalog, `HTTPS_PROXY` and `NODE_EXTRA_CA_CERTS`. Subagents and shell
   tools share the same namespaces. Disabling client proxy settings leaves no direct internet route.
3. `proxy.ts` terminates HTTPS CONNECT on the host. It checks both CONNECT authority and HTTP Host,
   matches the provider POST path, model and decoy bearer, and constructs a new HTTPS request.
   `provider.ts` maps the pinned catalog to OpenCode Go or Copilot and handles Copilot token refresh
   entirely on the host. For Copilot, `LocalRun.start()` checks DNS after runner registration and
   before checkpoint restore or Pi startup. This lets the console record a failed check before
   bootstrap sends a prompt. The check makes no authentication or inference requests.
   For Copilot OAuth, `upstream.ts` resolves the token host `api.github.com` through a fixed
   Cloudflare DNS-over-HTTPS request. The resolver receives only the public A-record question.
   Copilot inference hosts still use the runner's DNS servers. For each connection the proxy
   validates a fresh answer in full, pins one public IPv4 address and verifies TLS against the
   original host name. It drops upstream error bodies, redirects and sensitive headers, and
   filters injected credentials even across streamed response chunks.
4. The only other routes are unauthenticated health reads at the configured control-plane URL
   and optional registry reads. Denials use the existing `diagnostic` event with a fixed reason,
   at most once per reason per run. DNS failures include fixed endpoint and failure labels.
   Closing Pi closes the proxy and removes its temporary files.

See [runner configuration](operations.md#github-actions-workflow) and the
[trust boundary](threat-model.md#boundary-4-—-bridge-and-pi-on-the-runner) for limits and residual risks.

## Trust boundaries and non-negotiable rules

1. **Browser ↔ control plane:** Same-origin HTTPS (TLS required for non-loopback deployment). CORS
   stays disabled. Production operator authentication is GitHub OAuth web flow (`state` cookie/row,
   single-use expiring state, server-side code exchange) issuing an opaque high-entropy session
   token stored hashed in PostgreSQL and sent only as `HttpOnly; SameSite=Strict; Secure` cookie;
   login creates a fresh session (rotation revokes the previous presented session), logout revokes,
   and sessions expire. Shared tokens and anonymous operator paths are disabled in production.
   Every view/action/WebSocket message is authorized per repository using current GitHub
   repository permission with a bounded cache (default 60s, maximum 300s): `read`/`triage` ->
   `viewer`; `write`/`maintain` -> `operator` (prompt/steer/follow-up/dialog/abort); explicit
   approver login or repository admin -> `approver` (finish/security-sensitive approvals);
   explicit admin login or repository admin -> `admin` (dispatch/cancel/checkpoint/resume/
   retention/audit/metrics). Explicit lists still require current allowlisted repository access.
   WebSocket commands re-check the current role on every message so removal is denied within the
   cache bound. Origin is validated on state-changing HTTP/WS handshakes; tokens/credentials are
   rejected in query parameters. Agent/repository text never makes an authorization decision.
2. **Runner ↔ control plane:** Production runners authenticate with GitHub Actions OIDC
   (`id-token: write`) issued to the configured trusted **workflow repository**. The runner requests
   a token for the control-plane audience from GitHub's request environment; the control plane
   verifies RS256 signature against GitHub JWKS, issuer, audience, `exp`/`nbf`/`iat`, single-use
   `jti` replay store, and required claims (`repository`, immutable `repository_id`, owner, `ref`,
   `sha`, `workflow_ref`/`job_workflow_ref`, `event_name=workflow_dispatch`, `run_id`,
   `run_attempt`, `subject`) against the central workflow repository and allowlisted refs.
   Target registration identity (owner/name/immutable ID/ref/SHA) is validated separately against
   the allowlisted target and durable pending run. A bare run ID or OIDC claim is never accepted as
   target authorization: cross-repository checkout requires a one-time control-plane-issued
   installation token bound by a pending dispatch nonce and OIDC workflow attempt. Valid OIDC is
   exchanged for a short-lived opaque runner session token stored hashed and bound to
   run/repository/run attempt; reconnects use the session token, old session tokens are revoked on
   rotation, and finalization/cancellation revokes sessions with bounded reconnect grace. One active
   writer per run attempt remains enforced; a finalized run permits only a narrow duplicate
   final-event replay registration when the runner still has its pending final event
   (`lastAckedSequence` one below the persisted final sequence), carrying no new commands or state
   mutations and returning the canonical accepted outcome. OIDC/session/checkout tokens never appear
   in event history, browser responses, audit, logs, URLs, or database plaintext.
3. **Browser/relay protocol and persistence:** All wire frames reuse `packages/protocol` Zod
   contracts; relay frames add an outer validated envelope. Incoming frames and persisted events
   are bounded by byte/rate limits. Events are persisted in PostgreSQL with primary key
   `(run_id, sequence)` before ack/broadcast; duplicate sequence redelivery is idempotent only when
   the redacted event hash matches; conflicting content is rejected. Commands are unique per
   `(run_id, commandId)` and deduped by request hash; control-plane transient sequence-0
   `command_ack`/`command_error` frames are never persisted. Slow operators/runners are closed with
   1013/OVERLOADED/FORBIDDEN errors and bounded queues/outboxes rather than exhausting memory.
4. **Control plane ↔ GitHub:** Operator identity/permission checks use server-side GitHub OAuth
   tokens transiently, store only an encrypted server-side copy for bounded re-checks, never return
   it to browsers/logs, and fail closed on API errors. Browser dispatch/cancel uses a least-
   privilege GitHub App: short-lived App JWT -> repository installation token cached near expiry
   (`actions: write`/metadata read; no broad PAT in browser or control plane), fixed reviewed
   permits only the fixed reviewed workflow `.github/workflows/superpowers-agent.yml` in the
   configured `GITHUB_WORKFLOW_REPOSITORY`, exact target `ALLOWED_REPOSITORIES` owner/name plus
   immutable IDs, exact `ALLOWED_WORKFLOW_REFS`, and validated target fields
   (`target_repository_owner/name/id`, `target_ref`, bounded objective, allowlisted model/execution
   mode, resume source/optional pending answer). It also sends a `control_plane_run_id` and a
   deterministic secret-derived one-time checkout nonce; only the nonce hash is stored. Forks,
   arbitrary target repositories, identity mismatches, arbitrary YAML/shell/package/setup fields,
   and disallowed repositories/models are rejected. Browser dispatch creates a durable pending
   run/dispatch request before GitHub dispatch, uses per-actor idempotency keys with request-hash
   dedup so retries dispatch at most once, and times out missing runners to `failed/dispatch_timeout`.
   Cancellation resolves the persisted trusted workflow repository rather than the target checkout.
   Workflow code runs from the trusted central checkout and is distinct from the target working
   tree; cancellation is separately authorized and audited, distinct from operator RPC `abort`.
   Auto-merge is never implemented.
4b. **Private target checkout broker:** Before any target code is checked out or Pi starts, the
   trusted workflow calls `POST /api/runner/checkout-grant` with central-workflow OIDC, pending run
   ID, one-time nonce, immutable target identity, ref, and run/attempt. The control plane checks the
   allowlist, OIDC repository/workflow binding, pending run/target/nonce, and rejects replay or
   duplicate issuance. It returns a one-time target-scoped installation token with only
   `contents:read` and does not persist/log it. The target checkout uses `persist-credentials:false`;
   the token is not placed in the Pi bridge environment or job-level env. Cross-repository runner
   registration without a recorded grant is rejected.
5. **Trusted Actions workflow/installer:** `.github/workflows/superpowers-agent.yml` remains
   `workflow_dispatch`-only in the central trusted repository, pinned actions/Node/pnpm/Pi/
   Superpowers, minimal permissions (`contents: read`, `id-token: write`), no static runner token
   secret, no input/secret interpolation into run scripts, and validated fixed inputs. It checks out
   trusted console source first, installs/builds from that lockfile, obtains a brokered read token,
   then checks out the requested allowlisted target into a separate `target/` directory after
   verifying immutable repository identity. The runner uses the central source paths and target
   `--cwd`; target repositories need no workflow or runner files. When the verified target ID equals
   the central repository ID, the sandbox starts a disposable PostgreSQL cluster in its own `/tmp`
   before Pi starts. Tests inherit `TEST_DATABASE_URL` for its private Unix socket and matching
   `pg_dump`/`pg_restore` binaries. Other repositories skip this setup. The job requires a passing
   Linux isolation canary before the host receives provider credentials. Bounded redacted artifact
   upload retains 7 days and the job timeout is 330 minutes. Only allowlist trusted targets.
6. **Bridge ↔ Pi process (Phase 1 preserved):** Pi is spawned with an explicit executable and fixed
   argument array (`shell: false`), explicit `cwd`, and explicit `--session-dir` (never
   `--no-session`); prompts/dialogs are JSONL stdin only and browser input never reaches argv or a
   shell. Command lanes remain separated (`dialog_response` lane because an extension command's
   prompt response can wait on its dialog; `clear_queue` before `abort`). Prompt acceptance is not
   completion; only `agent_settled` ends active work. Remote completion waits for `agent_settled`,
   snapshots state/messages, writes redacted summary/events artifacts, emits `run_finalized`, waits
   for the durable acknowledgment's canonical `acceptedOutcome`, rewrites the uploaded summary and
   exits from that accepted outcome (not the stale local payload), and shuts Pi down. Cleanup never
   deletes untracked files or force-resets the
   target repository. The agent job never auto-pushes/creates PRs/merges; hosted publication is
   performed only by the separate fixed control-plane publisher after candidate-bound approval,
   and auto-merge remains forbidden.
7. **Safe-boundary checkpoint/resume:** A checkpoint is allowed only at an idle `agent_settled`
   boundary: Pi ready, `agent_active` false, no pending dialogs, no active tool/subagent calls, no
   queued work, and no pending Pi RPC requests. On request/deadline active work is aborted and given
   a bounded settle timeout; blocking dialogs or unsettled/active tools fail closed
   (`CHECKPOINT_UNSAFE_BOUNDARY`) and are never captured or restored. Capture uses read-only Git
   commands, bounded safe repo-relative paths (rejecting traversal/absolute/backslash/NUL/symlink/
   `.git`), bounded untracked/committed/working/session data, and explicit limit failures. The
   control plane encrypts/stores artifacts in the local AES-256-GCM artifact store (session JSONL,
   Git bundle/working patch/untracked archive, metadata hashes/sizes) with 30-day retention.
   Each upload has its own storage prefix. The control plane rechecks the run and commits checkpoint
   and artifact records together before the runner finalizes `checkpointed`. Resume is a fresh fixed workflow dispatch from an
   available, unexpired checkpoint (admin authorized, idempotency-cleared, active-resume guarded):
   restore Git first (base SHA must match, branch/untracked conflicts fail closed, no
   reset/clean/stash/delete/overwrite), verify repository identity, protocol/bridge/Pi/Superpowers
   versions, model/execution mode, artifact hashes/sizes, and session JSONL syntax; start Pi with
   the restored session file (`--session`), verify session id, leaf and message count via supported
   state/entries RPC APIs before prompts, deliver the optional settled plain-text answer
   at most once and record the result in `checkpoint_restored`. In-flight tools/subagents/commands/dialogs are
   never restored; finish/push/PR side effects are never replayed; prior history stays immutable
   and lineage records ancestor run ids. A live runner process cannot be resumed.
   Resumes preserve `legacy` or `factory_v1` supervision. A PR follow-up resumes with all
   `factory_v1` gates and no publishing rights. The control plane checks availability
   and competing resumes under the repository dispatch lock. The checkout ref and SHA both identify
   the checkpoint base commit. For factory runs the host also saves the normalized original target
   branch as `publicationBaseRef` in the hashed dispatch request, including across repeated resumes.
   The runner receives this PR target separately in `publicationPolicy.resumeBaseRef`. Candidate
   capture and bundle recapture use that branch with the pinned commit. A missing trusted branch
   disables hosted publication while leaving restore available.
8. **Deadlines/timeouts/finalization:** Remote config enforces a deadline below GitHub's six-hour
   limit (default 325 minutes with the 330-minute workflow timeout reserve), inactivity timeout
   (default 30 minutes), and a separate awaiting-human timeout (default 30 minutes) attached to
   pending dialogs without resetting on unrelated events; timeout never auto-approves. At deadline
   the runner stops new work, waits for a safe boundary, captures/finalizes `checkpointed` when
   safe or fails closed (`checkpoint_unsafe_boundary`) otherwise before GitHub termination. A
   deadline timer still bounds a job that never starts; a run mid-Pi-spawn defers inactivity only
   to the startup timeout. At inactivity expiry a settled or safely restored idle session uses
   the normal encrypted checkpoint path (`checkpoint_inactivity`) with storage configured and no
   publication in progress. Active work is ineligible. Pending dialogs retain their separate timeout. The runner
   sends its next timer and remaining duration in heartbeat frames. The current connection owns
   that estimate, and run detail exposes it to the dashboard with a five-minute warning.
9. **Limits/redaction/retention/audit:** Central control-plane redaction (configured secret values
   and common token/JWT/bearer/cookie/key patterns) is applied to every incoming event payload
   before persistence/broadcast/ack (deterministic so idempotent retries hash equally), and to
   audit/error details; runner-side filtering is preserved. Redaction is best-effort and **not
   complete secret detection**, never a security boundary. Limits cover frame/event/command/
   prompt/dialog/artifact/replay sizes, per-connection operator/runner message rate windows and
   pending queues, persisted events per run, dispatch per-user rate/repo concurrency, bounded
   operator/runner buffers/outbox, and checkpoint upload/download/artifact sizes. Content-free
   metrics (admin-only `/api/metrics`, optional Prometheus format) report counters/gauges/durations
   with no event content/identity. `audit_log` records actor/action/target/run/result/correlation
   without secrets and has a database trigger rejecting UPDATE/DELETE; retention maintenance
   deletes ended runs/events/commands/checkpoints and artifact blobs after 30 days (active runs
   excluded) and audit metadata after 365 days, plus expired sessions/states/replay rows.
10. **Production deployment:** Reference deployment is `Dockerfile` + `docker-compose.yml` with one
    control-plane container (non-root, read-only root filesystem, dropped capabilities, private
    network), PostgreSQL 18.7 with a volume/healthcheck, Caddy TLS/WSS reverse proxy with security
    headers, and a private encrypted artifact volume. The selected production topology instead runs
    Cloudflare Tunnel -> loopback-only `console-ingress` Caddy (`127.0.0.1:4330`) ->
    `control-plane:4320` using a host-local `docker-compose.proxy.yml` overlay; base Compose Caddy is
    not started on ports 80/443. Sanitized templates are in `deploy/`. Production
    (`NODE_ENV=production` or `CONTROL_PLANE_ENV=production`) rejects shared tokens, non-HTTPS
    `PUBLIC_URL`/insecure cookie, missing GitHub OAuth/OIDC/App/session/encryption/allowlist/workflow
    policy, wildcard/duplicate repository entries, missing repository ids, incomplete Publisher
    config when publishing is enabled, and incomplete Jira/sync targets when enabled.
    `/healthz`/`/readyz` are liveness/readiness (healthz includes safe public rollout flags); run/
    artifact/WS/audit/metrics routes require authenticated authorized sessions and the Jira webhook
    uses HMAC authentication. Phase 5 host-owned systemd user timers run paired backups, retention
    cleanup, and a content-free monitor (RPO 24h/RTO 4h; off-host copy and external alert delivery
    currently owner-deferred BLOCKED); restore and key rotation/revocation are runbooked/drilled.

## Phase 4 protocol additions (`packages/protocol`)

- `ControlRunStatus` / final statuses add `checkpointed` (terminal and history-preserving; never
  treated as `completed`).
- Browser command `checkpoint` (optional bounded reason) plus error codes `FORBIDDEN`,
  `RATE_LIMITED`, `CHECKPOINT_UNSAFE_BOUNDARY`, `CHECKPOINT_FAILED`, `RESUME_FAILED`.
- Durable events: `checkpoint_created` (bounded `CheckpointSummary`: checkpoint/source run ids,
  repository identity, base/head SHA, branch, session id/leaf/flat file name, model, execution
  mode, protocol/package versions, artifact manifest, lineage, committed/tracked/untracked flags,
  message count, bounded pending question, reason, timestamp) and `checkpoint_restored`
  (checkpoint/source ids, restored session/leaf, message count, artifact count,
  pendingAnswerDelivered). Session JSONL and private raw artifacts are never included in event
  payloads/history/browser responses.
- Relay: registration adds optional `controlPlaneRunId` correlation UUID plus `workflowRef`/
  `workflowSha` OIDC bindings; `runner_registered` adds optional short-lived `sessionToken`
  (`aac_rs_...`) and optional bounded `resume` descriptor (`checkpoint` summary + `pendingAnswer`
  or null). OIDC JWT itself travels only in the runner handshake Authorization header.

## Phase 4 control-plane internals (`apps/control-plane`)

- `config.ts` strict env validation: production fail-closed checks described above; required exact
  `GITHUB_WORKFLOW_REPOSITORY=owner/name=immutable_id`, target
  `ALLOWED_REPOSITORIES=owner/name=immutable_id` exact entries (no wildcards), exact central
  `ALLOWED_WORKFLOW_REFS=refs/heads/<branch>`, fixed reviewed workflow path, allowlisted models,
  approver/admin logins, retention days, permission/session/OAuth-state/runner-session TTLs,
  dispatch timeout/concurrency/rate limits, operator/runner rate windows, event-per-run limit,
  artifact store path and active/previous 32-byte AES keys, optional GitHub endpoint overrides
  (HTTPS required except loopback test servers), disabled-by-default strict Jira site/webhook/
  service-account/Ready/mapping/limits configuration, staged Jira dry-run/sync mode and per-category
  target status/id/transition policy, sync worker/retry settings, and work-item retention days.
  Production fails closed when Jira sync is enabled without complete targets. `describeConfig`
  omits secrets/keys/DB URLs/Jira tokens and prints safe Jira rollout flags.
- `auth/github-oidc.ts`: JWKS cache/refresh, RS256 signature verification, issuer/audience/time
  skew claims validation, allowlist/repository/owner/event/ref/workflow/run/attempt/subject
  checks, `validateOidcRegistration` binding and hashed `jti`/token replay repository.
- `auth/run-session.ts`: hashed bound runner sessions (`aac_rs_...` tokens, TTL, revocation with
  grace, rotation, expiry pruning).
- `auth/github-api.ts`: OAuth authorize URL/code exchange, user lookup, repository permission
  lookup, App JWT signing, installation token cache keyed by installation/repository scope/
  permissions, target metadata lookup, central workflow dispatch, and Actions cancel; errors never
  echo tokens.
- `auth/dispatch-binding.ts` + `checkout/grants.ts`: deterministic one-time dispatch nonce (only
  hash stored) and pre-agent `POST /api/runner/checkout-grant` service. It validates central OIDC,
  pending run/target/nonce/attempt, consumes replay/grant once, and returns a target-scoped
  `contents:read` installation token without logging/persisting it.
- `auth/operator-session.ts` + `auth/policy.ts`: opaque operator sessions (`aac_os_...` hashed,
  OAuth token encrypted server-side), single-use OAuth state/nonce cookies, permission service
  with bounded cache and immutable repository-id checks, role mapping/explicit elevation/action
  capability matrix.
- `audit.ts`: append-only `audit_log` repository with redaction/bounds and maintenance purge;
  `redaction.ts`: centralized secret-value/pattern redactor applied to events/audit; `metrics.ts`:
  content-free counters/gauges/durations.
- `dispatch/repository.ts` + `dispatch/service.ts`: durable idempotent dispatch requests, strict
  input schema, target repository/fork/identity validation via GitHub API, central workflow
  dispatch to `GITHUB_WORKFLOW_REPOSITORY` with fixed ref/inputs (including target identity, run
  correlation, and checkout nonce), concurrency/rate limits, pending timeout sweep,
  pending-run timeout finalization, and authorized central GitHub cancel vs local pending cancel
  with audit.
- `artifacts/store.ts`: AES-256-GCM encrypted local artifact store with authenticated header
  (`AAC1` + key id + nonce + tag + ciphertext), key ring rotation, atomic writes, safe relative
  storage keys, and deletion helpers. `checkpoints/repository.ts` stores bounded checkpoint
  metadata/artifact references; `retention.ts` performs run/artifact/audit/session cleanup and
  supports CLI `--retention-cleanup`.
- `server.ts`: production GitHub OAuth routes/session cookie/role checks; run list/detail/snapshot/events
  authorized per repository (list filtered to accessible allowlisted repos + Jira issue key/
  immutable id lookup, detail adds source/checkpoint summary/status, Jira sync snapshot); admin-only
  `/api/audit` and `/api/metrics`; admin dispatch/cancel and Jira dead-letter retry routes; signed
  raw-buffer Jira webhook route wired to `JiraService`; runner-
  session-authenticated encrypted checkpoint upload (safe-boundary run-state check, manifest/hash/
  size validation, idempotent same-manifest retry) and download (resume-bound, repository/expiry/
  hash verification); operator WS prevalidation + per-message role revalidation in
  `operator-socket.ts`; runner WS prevalidation/registration/limits/redaction/revocation in
  `runner-socket.ts`; maintenance sweep for dispatch timeouts/expiry.
- `db/migrations.ts` migration 2 adds operator/oauth/runner/oidc tables, dispatch requests,
  checkpoints/artifacts, append-only audit trigger, run dispatch/resume/workflow columns and
  `checkpointed` status; pending runs have nullable GitHub run identity until correlated. Migration
  5 adds Jira receipts/work items and `runs.work_item_id` (see Plan 3 section); migration 6 adds
  `jira_work_item_sync_states`, `jira_outbox_operations`, the pure SQL mirror of the durable-state
  mapping, and transactional triggers on work items/runs/orchestration/publication/checkpoint
  tables (backfilling existing work items). Migration 7 adds central workflow repository identity
  (`runs.workflow_repository_*`, backfilled for existing runs), nullable hashed dispatch binding
  (`runs.checkout_binding_hash`), workflow-run uniqueness on the central repo attempt, and
  `runner_checkout_grants` unique per run/workflow attempt.

### Compact run history and hydration (AAC-14)

The bridge samples cumulative tool updates **before** allocating sequences. Each call gets at
most one redacted tail per 500 ms (1 KiB including JSON escaping); the UI retains only its latest
preview. Tool starts and final results keep their original limits. When a new `run_finalized`
arrives, the same transaction scans at most the newest 4,096 tool updates, replacing superseded
`partialResult` values with `null`. Indexed start/end boundaries protect each invocation’s latest
preview even when a later call reuses the ID. Older rows outside that window stay intact. The original
redacted event hash still decides retries and conflicts; no sequences are deleted or renumbered.

Migration 10 backfills `runs.latest_workflow_projection`. An insert trigger keeps that full JSONB
value current, including for legacy writers. With compact writes enabled, a projection can store
only changed top-level fields and the sequence of an earlier full projection in the same run.
`run_event_history` expands that single reference, even when a page starts on a patch. There are
no chains. Workflow reports, approvals, verifications, artifacts, messages and audit remain intact.

`GET /api/runs/:id/snapshot` reduces ordered history in a read-only repeatable-read transaction
with the run detail. The shared `packages/protocol/src/run-ui.ts` reducer normalizes object key
order for JSONB and live events, preserving array order. The browser validates and installs this
state once, then sends `resume` after `atSequence`; queued and live overlap is ignored. This moves
replay off the browser without writing a second durable UI copy. Admission sums envelope sizes
(`expanded_size_bytes` for patches) before fetching event JSON. Immutable list updates can become
quadratic, so a separate scan budget sends high-cardinality histories to the bounded
[HTTP history](/reference/http-api) fallback.

## Phase 4 runner bridge (`packages/runner-bridge`)

- `auth/oidc.ts` requests fresh GitHub Actions OIDC tokens for the configured audience from the
  request environment with the request token only in headers (never URLs/logs); static token
  input supports tests/manual dev.
- `remote/registration.ts` adds OIDC audience/request env or dev runner token/static OIDC token
  validation (secrets never CLI flags/URLs), control-plane run id, workflow ref/SHA, optional
  awaiting-human timeout (default 30m), deadline (default 325m), keeping strict URL/TLS/size
  checks. `remote/client.ts` uses session token reconnects, refreshes via a fresh OIDC token on
  401 with one bounded retry, retries transient WebSocket handshake 408/429/5xx responses (for
  example proxy 502 during a controlled control-plane restart) with bounded reconnect backoff,
  exposes `refreshSessionToken()` to close/reconnect once for expired HTTP credentials while
  sharing concurrent refreshes; stores received session token in memory only, exposes resume
  descriptor/registration info, and handles frame/outbox limits.
- `remote/runner.ts` wires auth provider, checkpoint upload/download over runner-session-
  authenticated HTTPS, resume descriptor/lineage/version metadata, deadline/awaiting-human
  lifecycle options, and checkpointed finalization. Runner-session-authenticated HTTP calls
  (publication candidate/bundle/failure and checkpoints) retry once after HTTP 401 by refreshing
  the session token via forced auth reconnect; failures surface instead of being log-only. `checkpoint.ts` implements bounded read-only
  capture (session JSONL up to 16 MiB inside the configured session dir, Git bundle for committed changes using
  HEAD prerequisite, binary working patch, base64 JSON untracked archive with safe path/symlink/
  size limits) and restore (repository remote/identity/HEAD/clean-workspace checks, branch/conflict
  rejection, Git bundle verify/fetch/checkout into new branch, `git apply --binary`, no-overwrite
  untracked writes, JSONL validation, manifest/hash/size verification, version/model/execution
  compatibility). `pi/process.ts`/`pi/session.ts` support deferred args/`--session` restored file,
  pending request counts; `run.ts` adds active tool/command tracking, safe-boundary checks
  (including checkpoint abort path bypassing command guard), checkpoint command/event/upload,
  restored session verification (`get_state`, `get_entries` from the saved cursor, session file path),
  once-only pending answer delivery, resume failure classification, and `checkpoint_restored`;
  `lifecycle.ts` adds deadline safe-boundary checkpoint/finalization, awaiting-human timeout
  without auto-approval, checkpointed outcome (no finish metadata synthesis), and resume failure
  reason propagation; `redact.ts` extends patterns (JWT, runner/operator cookie/session tokens,
  private key blocks, auth headers).
- Local Phase 1 bridge remains loopback-only with in-memory replay; checkpoint command fails
  cleanly without remote checkpoint storage. Phase 3 companion extension/projector/artifact
  collector/Git views are preserved.

## Dashboard (`apps/web`)

- Existing login detects `/api/session` auth mode: production shows GitHub OAuth sign-in; local
  dev/token mode retains the token form for Phase 1/2 fixtures. RunList displays signed-in user,
  pending-dispatch/queued/status/dispatch errors, and an admin-only `NewRun` fixed dispatch form
  (repository select from admin roles, target ref, objective, model from `/api/session`'s
  `allowedModels`, optional model-specific reasoning effort, inline/subagent, idempotency key per
  submit, queued/dispatch failure status). RunDetail handles 403
  authorization errors, shows pending dispatch/resumed-from metadata, admin-only distinct
  `Checkpoint run` and `Cancel run` controls (distinct from `Stop agent` RPC abort and `Finish run`
  shutdown), and a `CheckpointCard` with bounded summary/lineage/artifacts counts, text-only
  pending question, optional settled answer field, and admin-only resume action dispatching a new
  run. Phase 1/2/3 components and text-only rendering/no raw HTML/no remote images/HTTPS-only links
  are preserved; ESLint bans `dangerouslySetInnerHTML`/`innerHTML`.

## Actions workflow boundary (Phase 4)

- `.github/workflows/superpowers-agent.yml` remains `workflow_dispatch`-only in the central
  trusted repository, pinned actions/Node/pnpm/Pi/Superpowers, lockfile install, minimal
  `contents: read` plus `id-token: write` (no static runner token secret), validated inputs
  (`target_repository_owner/name/id`, target ref branch/tag/SHA, bounded objective, allowlisted
  model, optional `thinking_level`, execution mode, `start_mode`, `supervision_policy`, `control_plane_run_id`,
  `checkout_nonce`, optional `resume_from_run_id`, optional bounded `inactivity_timeout_ms`),
  verified resolved central commit, 330-minute job timeout, configurable inactivity timeout
  (default 30m), awaiting-human deadline env, and 7-day private redacted artifact upload. It checks
  out trusted source at `.agent-runner`, builds/installs resources, then calls
  `--checkout-grant` with central OIDC and the pending run/target/nonce to obtain a masked one-time
  read-only target token. It checks out the target separately at `target`, verifies its remote/
  immutable ID/non-fork/commit, and launches `--remote` from the central source with `--cwd` set to
  the target and resolved target SHA. Start step checks OIDC request environment/audience, passes
  `RUN_WORKFLOW_REF`/`RUN_WORKFLOW_SHA`, pinned version metadata (`RUN_PI_VERSION=1.12.0`,
  `RUN_SUPERPOWERS_COMMIT=...`), central control-plane run ID, target identity/ref/SHA,
  objective/model/mode/target, and pinned extensions; checkout token/nonce are not in that step's
  environment. `scripts/ci/install-agent-resources.sh` remains fail-fast pinned Pi 1.12.0 and
  Superpowers 7.1.0 commit verification; no global installs/unpinned branches.

## Factory bootstrap and supervision policy (Plan 1)

- **Dispatch/domain contracts:** `POST /api/runs` accepts optional strict `startMode`
  (`manual` default, `automatic`) and `supervisionPolicy` (`legacy` default for new work,
  `factory_v1`; resumes must match the source). They
  are separate from future Jira/source identity (not accepted from browser input), included in the
  dispatch request hash/idempotency and fixed workflow inputs (`start_mode`, `supervision_policy`),
  and echoed in runner registration. Resume dispatch never bootstraps or replays the original
  objective and keeps the existing once-only pending-answer path.
- **Durable orchestration model:** protocol `RunOrchestrationSnapshot` exposes policy/version,
  bootstrap state and deterministic start/prompt command ids, objective hash, bounded bootstrap
  error, factory state, gate state (bootstrap, design/plan approvals, execution, review,
  verification, finish/publication extension point, finish option), bounded unresolved verification
  failures, durable approval records, and an authorized verification exception. PostgreSQL migration
  3 adds one-to-one `run_orchestration`, `run_approval_records`, and `run_verification_exceptions`,
  plus sender actor columns on `commands`; existing runs backfill as manual/legacy. Run list/detail
  DTOs expose the additive summary/orchestration fields.
- **Bootstrap authority:** the control-plane `OrchestrationService` triggers automatic bootstrap
  only after successful pending-run/runner correlation and registration. It persists deterministic
  `bootstrap:start:<runId>` then `bootstrap:prompt:<runId>` commands with request hashes, sends
  `start` first, waits for start acceptance plus a ready run state before sending the objective
  through the normal validated `prompt` path, and marks rejected/failed start or prompt as explicit
  `bootstrap_failed` without retrying. Reconnect/operator reconnect/control-plane restart reconstruct
  progress from durable command rows and redeliver only unfinished commands under existing
  idempotency semantics. Manual/externally discovered runs default manual and are not bootstrapped;
  checkpoint resumes record `skipped_resume`.
- **Host-owned policy:** `deriveFactoryPolicyEvidence`/`evaluateFactoryPolicy` in
  `packages/protocol/src/factory.ts` derive evidence from durable workflow reports, answered
  structured dialogs, verifications, lifecycle, and state; the projector remains evidence-only.
  Durable approval rows record kind, choice, outcome, actor identity/role, structured/dialog/tool
  correlation, artifact/candidate revision, and timestamp; cancellation, dismissal, decline,
  timeout, input/editor free text, agent text, paths, and acknowledgement-only reports are never
  approval. The control plane records operator dialog decisions and non-approval outcomes, exposes
  an approver-only `POST /api/runs/:id/verification-exception` (audited, visibly distinct from
  green verification), and sends `runner_policy` updates so the runner lifecycle and control-plane
  finalization enforce the same `factory_v1` function. Factory success requires successful
  automatic bootstrap when applicable, approved design and plan, completed execution and review
  evidence, no unresolved failed verification with a passing record or explicit authorized
  exception, and an explicit finish decision (`push_pr`/`merge_local` approved; `keep_branch`
  non-publishing allowed and retained as `finishOption`). Legacy/manual completion is unchanged;
  clean factory shutdown with unmet gates finalizes `failed/workflow_incomplete`, while
  cancellation/checkpoint/provider/process/timeout outcomes remain distinct. Plan 2 requires a
  persisted verified publication receipt for `factory_v1` `push_pr` completion.
- **Before finish approval:** `missingFactoryPrerequisites` checks the same bootstrap, design,
  plan, execution, review and verification evidence used at shutdown. The runner checks its
  retained workflow events and current host verification exception when the finish tool starts.
  The paired RPC companion reads `ready` or a bounded list of missing gate names using a reserved
  `input` request (`superpowers-dashboard:finish-check:v1`, tool call ID as placeholder, five-second
  timeout). The bridge handles this query locally, outside operator dialogs and replay. A blocked
  call returns guidance to the agent before candidate capture or a human decision. The overall
  `complete` phase and task counts cannot close execution or review.
- **Verification retries:** The runner evaluates reports in event sequence order. The control plane
  uses the same policy on projected evidence ordered by timestamp, with event order breaking ties.
  A later reported or observed pass can resolve the same command and suite. A shell observation
  has no suite, so a later pass for the identical command may supply a suite label. Named failures
  require the matching suite. The comparison ignores a simple leading `TEST_DATABASE_URL` assignment
  and preserves command arguments, path case, filters and other environment variables. Prior attempts
  remain in the event history.
- **Companion/UI:** companion context instructions carry factory_v1 expectations across compaction
  without auto-approval or autonomous continuation prompts; idle factory runs with unmet gates
  surface `waiting_for_human_input`/`waiting_for_approval`/`ready_for_finish` host states. The
  dashboard uses the host reason and verification state to distinguish failed checks from
  pending approvals and ordinary input dialogs. It shows a text-only `OrchestrationCard` plus additive list metadata, never
  conflated with the phase stepper; `NewRun` offers manual/legacy defaults with admin-selectable
  automatic/factory_v1 while server validation remains authoritative.

## Secure hosted GitHub PR publication (Plan 2)

```mermaid
flowchart LR
  Pi["Pi finish approval request\n(agent never pushes/PRs)"] --> Runner["RemoteRunner\nread-only Git candidate capture"]
  Runner -->|"runner-session auth\nPOST candidate"| CP["Control plane\npublication request"]
  CP --> UI["Dashboard candidate preview\n(base/branch/head/diff/verification)"]
  UI -->|"dialog_response + requestId/hash"| OpWS["Operator WSS\nrevalidates binding/role"]
  OpWS --> Approval["One-shot durable approval\nrequest/candidate/actor bound"]
  Approval -->|"runner_publication upload_bundle"| Runner
  Runner -->|"encrypted artifact store\nPUT bounded bundle"| Store[("AES-256-GCM artifact store\npublications/<requestId>/candidate.bundle")]
  Store --> Worker["Fixed publisher worker\nseparate Publisher App\nisolated temp Git + leases"]
  Worker -->|"push exact feature ref\nGitHub API create/get PR"| GH["GitHub\nPublisher App: contents/pull_requests write"]
  Worker -->|"independent GET verification\npersist receipt"| DB[("publication_requests /\npublication_artifacts /\npublication_receipts")]
  DB --> Finish["factory_v1 push_pr completion\nverified receipt gated"]
```

- **Contracts/state:** `packages/protocol/src/publication.ts` defines candidate/diff/bundle/approval/
  receipt/failure/policy/update/PR-template schemas; publication state (`requested →
  candidate_pending → awaiting_approval → approved → uploading → publishing → pushed → pr_created →
  verified`, plus `failed`/`cancelled`) is orthogonal to transport status and durable in migration 4
  (`publication_requests`, `publication_artifacts`, `publication_receipts`,
  `run_approval_records` publication binding/consumption columns) with one-active-per-run,
  repository/idempotency, and repository/branch/head uniqueness. No sequence-0 runner events are
  fabricated. `dialog_response` adds optional UI request/candidate binding; `runner_registered`/
  `runner_policy` add publication policy; `runner_publication` updates action/state/failure/receipt;
  `run_finalized` adds optional `publicationReceipt`; PR refs add additive `verified`/`source`/
  `receiptId`.
- **Candidate/approval authority:** `packages/runner-bridge/src/publication.ts` captures committed
  `base...head` candidates from read-only Git state (origin/repo identity, branch base ref,
  ancestry, clean worktree, no changes/limits/protected `.github/workflows/**`/symlink/submodule/
  unsafe-path checks, bounded diff/bundle) when Pi starts a finish approval. `RemoteRunner` submits
  it via runner-session auth; the control plane validates and stores bounded metadata/preview. The
  dashboard `FinishCard` displays it and binds `push_pr` responses to request ID/candidate hash; the
  operator socket revalidates and the orchestration service binds a durable approval record
  (request/candidate/repository/base/branch/head/actor/role) exactly once, consumed on upload.
  The control plane checks the latest projection, durable approvals, bootstrap and recorded
  verification exception before forwarding a finish decision. It repeats the checks when binding
  a publish approval and starting a queued publication. Recovery of an uncertain GitHub write
  still reconciles its outcome.
  Generic confirm, design/plan/free text/keep/decline/cancel/expiry/later non-approval/run cancel/
  candidate change revoke or block publication. Hosted policy masks/unlocks UI capability and
  companion guard together; hosted agent `git push`/`gh pr create` stays blocked; local explicit
  opt-in behavior is preserved.
- **Upload boundary:** runner-session-authenticated endpoints `POST /api/runner/publication/candidates`,
  `PUT /api/runner/publication-requests/:id/bundle`, and `POST /api/runner/publication-requests/:id/
  failure` validate run/repo/attempt/approved candidate/hash/size/idempotent same manifest; bundle
  bytes are stored encrypted only; browser/API/events/audit/artifact metadata never expose bundle
  bytes, storage keys, or tokens. One approval cannot be reused for a new request/candidate.
- **Fixed publisher:** feature-disabled-by-default config `PUBLISHING_ENABLED` plus separate
  `githubPublisher` App (`GITHUB_PUBLISHER_APP_ID`/`GITHUB_PUBLISHER_APP_PRIVATE_KEY`), bounded
  concurrency/lease/attempt/timeout/temp-dir settings; production fails closed without complete
  policy/config and distinct dispatch/publisher app IDs (`describeConfig` omits secrets).
  `PublisherGitHubClient` requests repository-scoped installation tokens with only
  `contents: write` + `pull_requests: write`; `FixedPublisher` uses isolated temp Git config/home/
  empty hooks for initial publication, fixed argv `shell:false`, remote fetch/verify of base/bundle/ancestry/tree/diff/
  candidate hash, no candidate code execution, exact feature ref push only (no force/tags/delete/
  base/arbitrary remote), same-head retry, `remote_conflict` on different head, fixed redacted PR
  template, exact PR reuse/create conflict handling, uncertain create/query recovery, independent
  GET verification, and immutable receipt persistence. Worker claims durable states with PostgreSQL
  leases/attempts so crash/restart/runner disconnect recover without duplicate branch/PR.
  Transactions locking both rows acquire the run before the publication request. Workers check
  lease ownership before transitions and recheck the run before GitHub writes. After the final
  write attempt or a `runner_unreachable` timeout, recovery can only look up and verify an existing
  matching PR or record a failure. An interrupted read-only check can be claimed again after lease
  expiry without increasing the write budget. A late receipt leaves a failed run's outcome intact. Receipt
  interface for Plans 3/4 is `publication_receipts` / `run.publication.receipt` with repository,
  base/head/branch, candidate hash, idempotency key, PR number/HTTPS URL/state, verification source/
  timestamp; reported workflow PR evidence is never treated as verified.
- **Finalization/dashboard:** `factory_v1` `push_pr` completes only with a persisted verified receipt;
  `run_finalized`/`runs.pull_request` use the DB receipt as authoritative verified metadata and
  unverified/PR-less results fail visibly (`publication_failed`/`workflow_incomplete`). Run detail
  exposes bounded `publication`; `RunResult` distinguishes reported vs verified receipts; checkpoint/
  resume never creates/replays publication.

## Iterating on a verified PR (AAC-17)

A follow-up is a new run, not a reopened session. With [explicit opt-in](./operations.md#verified-pr-follow-ups-aac-17),
`POST /api/runs/:id/iterate` and the leased GitHub webhook worker share one admission path.
`github_feedback_deliveries` deduplicates delivery IDs and source identities. `github_feedback_prs`
tracks the latest receipt, cached current-head checks and automatic repair heads per repository ID
and PR number. Status refresh and signed event resolution use the selected receipt's unique
publication request, not the most recent PR from the same run. Refreshing the cache never
requests work. Run list and detail show the revision,
CI freshness, budget and active child or eligible action; a historical receipt cannot become current
just because the newest run expires.

1. Re-read GitHub and require the current verified PR. Serialize admission under the existing
   dispatch limits and PR lock. Link the initiating actor, trigger, `parent_run_id` and
   `publication_receipt_id` in the pending transaction. Wait for the publisher's run to end;
   only one attempt may be live, including checkpoints and resumes. A concurrent manual request
   can return the active child. Mentions use a server-derived quota namespace separate from the
   operator's manual dispatch quota, without changing the initiating identity used for approval.
   Admitted CI work spends a round even if dispatch or execution fails.
2. Reuse protocol v1 and the trusted workflow. Inherit model, thinking level and execution mode;
   send `automatic`, `factory_v1`, the verified head SHA as target ref, and only the placeholder
   `Address verified pull request feedback`. Production requires matching OIDC, checkout grant
   and correlated registration including exact ref **and** SHA. Only the host supplies
   `factory_pr_followup_v1`, the immutable PR target and the redacted feedback objective. The
   runner attaches the clean pinned checkout to the exact feature branch before Pi starts.
   Binding a checkout attempt is not a runner connection: an overdue child that never connects
   is finalized once, preserving any cancellation and releasing the PR for a fresh request.
3. Reuse automatic bootstrap, skipping only design and plan. Require fresh execution, review,
   passing verification with no unresolved failures or exception, and a structured finish.
   `keep_branch` does not publish. Updating binds a new independent human decision to the exact
   request and candidate, including previous receipt, PR, prior head and original base ref/SHA.
   Preview, bundle and verify the delta from the prior head. Only the fixed publisher can advance
   that feature ref. It verifies the same open PR at the new SHA before appending the next
   `publication_receipts` revision. No PR creation on this path.
4. Admission also transfers the existing Jira work item to the child under the issue lock.
   Preserve earlier evidence separately for Ready re-entry protection. The monotonic outbox
   moves **In Review → In Progress** and can return to **In Review** only on this child's own
   verified receipt. Waiting, failed, cancelled, checkpointed and non-publishing outcomes still
   follow the ordinary mappings. Stale closure checks the owner and cannot close the new run.
   After remote reads, the outbox locks just the work item, desired state and processing lease
   to fence each Jira mutation and applied-state commit against a concurrent handoff.

## Jira Cloud intake and dispatch scheduling (Plan 3)

```mermaid
flowchart LR
  Jira["Jira Cloud admin webhook\nHMAC-SHA256 signed raw payload"] --> WH["POST /api/integrations/jira/webhook\nbody cap + site policy + delivery dedupe"]
  WH --> DB[("jira_webhook_receipts\ndurable inbox/outbox receipt")]
  WH -. "202 quickly" .-> Jira
  Worker["Jira intake worker\nleases + backoff/jitter"] --> API["Authenticated Jira API\nservice account: myself/issue/changelog/JQL"]
  DB --> Worker
  API --> Policy["Site/issue/project/type/Ready status/\nactor loop + actor allowlist + latest transition"]
  Policy --> Objective["Fixed untrusted-content objective\nbounded ADF/plain text + required AC"]
  Objective --> WI[("work_items\nunique active/transition identity")]
  WI --> Sched["Capacity-aware scheduler\noldest-first SKIP LOCKED leases"]
  Sched --> Dispatch["DispatchService.dispatchSystem\nfixed allowlist/repo/ref/model validation\nJira machine actor + pending run before GitHub"]
  Dispatch --> GH["GitHub App workflow_dispatch\nstart_mode=automatic, supervision_policy=factory_v1"]
  Sched --> Rules["Repository active-run limits\nqueue bounds + Jira machine quota\nretry/terminal typed failures"]
  Recon["Bounded Ready JQL + active-item poll"] --> DB
  Recon --> API
```

- **Ingress/trust boundary:** `POST /api/integrations/jira/webhook` is public only behind HMAC-SHA256
  verification of raw bytes with a configured secret (`X-Hub-Signature: sha256=...`), requires a
  bounded `X-Atlassian-Webhook-Identifier` unique per site, enforces strict JSON/content-type/body
  limits, and returns quickly after persisting a durable receipt (`jira_webhook_receipts`). Issue
  payloads are data, never authentication/authorization or infrastructure configuration. Invalid
  signatures/schema/body create no receipt/work/GitHub side effect; temporary DB failures return
  `503` for Jira retry.
- **Authenticated intake:** after receipt, the service-account `JiraClient` fetches current
  `myself`/issue/changelog through bounded HTTPS/timeout/response limits (loopback HTTP only for
  tests) and verifies current site origin, immutable issue id/key, exact server-side project
  mapping, allowed issue type, exact Ready status identity, and latest authenticated Ready-entering
  transition. Source actor must exist, must not be the automation service account (loop prevention),
  and must match an optional exact actor allowlist; Jira workflow group restriction remains part of
  policy. Wrong site/project/type/actor/stale status/old transition are rejected/superseded/ignored
  with no work item. ADF/plain text becomes bounded text without fetching media/attachments/links;
  missing/oversized acceptance criteria and oversized objectives are typed rejections. The prompt is
  a fixed untrusted-content template with Jira key/link, summary, bounded description, acceptance
  criteria, delimiter escaping, and anti-infrastructure instructions. Free-form issue text never
  selects dispatch settings. Only the configured model and effort fields can override the project
  model and default effort. Intake validates these against `ALLOWED_MODELS` and the Pi effort enum,
  then stores the resolved values in the work-item snapshot for `automatic + factory_v1` dispatch.
- **Work-item identity/idempotency:** migration 5 adds `work_items` (`site_key`, immutable
  `issue_id`, issue key/project, mapped repository id/policy snapshot, source actor, receipt/
  delivery/Ready-transition id, issue revision, objective/snapshot hashes, queue/dispatch state,
  typed error, linked run/dispatch request, timestamps, run status/reason, verified publication
  reference snapshot) and `runs.work_item_id`. Unique indexes enforce one active work item per
  site+issue and one attempt per site+issue+transition; transaction advisory locks plus request
  hashes prevent concurrent duplicates. Same-delivery retries/different delivery ids for the same
  issue return the existing outcome/work item. Reentry requires a newer Ready transition and newer
  issue revision after terminal work; old deliveries never create attempts; live runs or available
  checkpoints return existing linkage instead of auto-starting/resuming duplicates. Failure never
  auto-requeues. Run list/detail DTOs expose server-derived `source` (Jira site/key/link/state) with
  text/HTTPS-only dashboard rendering; browser dispatch still rejects spoofed Jira fields.
- **Queue/scheduler:** accepted work is durably queued before GitHub. A bounded leased worker
  claims oldest-first with `FOR UPDATE SKIP LOCKED`, respects repository active-run limits,
  global/project/repository queue bounds, GitHub dispatch limits, and a separate machine-actor
  quota (`jira:<site_key>`). It invokes a narrow internal `DispatchService.dispatchSystem` interface
  (no production bearer principal or fake human admin) that reuses fixed validation, App/OIDC
  pending-run-before-dispatch, `control_plane_run_id` correlation, and Plan 1 automatic bootstrap.
  Capacity/rate/429/transient 5xx/network failures retry with bounded backoff/jitter; permanent
  validation/auth failures are terminal typed failures. Leaving Ready before dispatch cancels
  queued/retryable work and pending local runs; leaving Ready after dispatch records
  `withdrawn_after_dispatch_at` but never silently cancels live work (explicit admin cancellation
  remains). Bounded Ready-JQL reconciliation recovers missed webhooks; active-item polling observes
  missed withdrawals; restart recovery resumes queued/confirmed-retryable work and fails uncertain
  interrupted in-flight GitHub dispatches explicitly rather than duplicating them.
- **Workflow concurrency/timeouts:** `.github/workflows/superpowers-agent.yml` uses a unique
  per-run concurrency group from validated `control_plane_run_id` with `github.run_id` fallback for
  external runs and keeps `cancel-in-progress: false`; repository/Jira quotas govern capacity.
  `DISPATCH_TIMEOUT_MS` default is 600000 and applies only to GitHub-dispatched runs missing a
  runner; control-plane queue wait (`work_items` without a run) is not swept. Agent workflow
  permissions, pinned tooling, trusted ref/repository/OIDC claims, and input validation remain
  unchanged.
- **Audit/metrics/retention:** `jira:<site_key>` actor audit covers webhook/intake accepted/
  rejected/ignored/superseded/duplicate, work-item creation, dispatch attempts/retries/failures/
  success, correlation, pre/post-dispatch withdrawal, and reconciliation without raw issue content,
  objective text, credentials, or webhook secrets. Content-free metrics cover webhook, intake,
  queue depth/oldest age, dispatch, withdrawal, and reconciliation counts. Migration-5 retention
  deletes inactive `work_items`/closed `dispatch_requests` after `WORK_ITEM_RETENTION_DAYS` (default
  365) and processed receipts after run retention (30 default), while preserving active work and
  minimal issue/transition/run/publication linkage during the documented period after raw run purge.
  Plan 3 itself performs no outbound Jira transitions; Plan 4 extends it as described below.

## Jira lifecycle synchronization and rollout (Plan 4)

```mermaid
flowchart LR
  WI["work_items / runs /
run_orchestration / publication_* / checkpoints"] --> Triggers["PostgreSQL AFTER triggers
jira_sync_compute_desired + recompute"]
  Triggers --> Policy["Pure mapping mirrored in SQL
(protocol mapJiraSyncState)"]
  Policy --> State[("jira_work_item_sync_states
monotonic desired_version + applied")]
  Policy --> Outbox[("jira_outbox_operations
state_sync dedupe_key/payload_hash/lease")]
  Outbox --> Worker["JiraSyncService
bounded concurrency + leases + backoff/Retry-After"]
  Worker --> Read["Authenticated Jira GET issue/transitions/comments"]
  Read --> Trans["Configured transition id or unique
available transition to target status"]
  Trans --> Comment["Bounded metadata-only ADF comment
read-before-create deterministic marker"]
  Worker --> Audit["audit_log jira_sync_* / metrics
(no issue content or secrets)"]
  Receipt[("publication_receipts verified
correlated run/repo/branch/head")] --> Policy
  UI["Run list/detail JiraSyncCard
filter/rollout badge/admin retry"] --> State
```

- **Transactional enqueue:** migration 6 triggers call `jira_sync_compute_desired` and
  `jira_sync_recompute` in the same transaction as causative `work_items`/`runs`/
  `run_orchestration`/`publication_requests`/`publication_receipts`/`checkpoints` updates,
  including queue/dispatch repository-only changes without runner events. A per-work-item monotonic
  `desired_version` and deterministic `dedupe_key` (`jira-state-sync:<workItemId>:v<N>`) produce one
  `state_sync` row; newer desired state supersedes pending stale rows, and stale processing rows are
  superseded before any Jira write. Payloads are bounded non-secret snapshots with SHA-256 hash.
- **Pure mapping policy:** `packages/protocol/src/jira.ts` `mapJiraSyncState` and the SQL mirror
  map durable facts to eight categories: `queued` (accepted/dispatching capacity wait), `in_progress`
  (dispatched/runner/bootstrap/execution/review active), `waiting_for_human` (ordinary dialog or
  design/plan/finish approval pending), `checkpointed` (Agent Paused, never auto-resume),
  `cancelled`, `failed` (dispatch/bootstrap/policy/verification/publication failure with bounded
  reason category), `completed` (non-publishing finish such as `keep_branch`, never PR/In Review),
  and `in_review` only from a correlated verified `publication_receipts` record matching run/
  repository/branch/head/PR URL (and `work_items.publication_ref` when present). Provisional
  transport completion/stopped, prompt acceptance, and agent-reported PR URLs never prove final
  state. Failure never returns to Ready or auto-dispatches; terminal failure/cancel/checkpoint
  states never become In Review; never auto-merge or mark Done/resolved.
- **Safe Jira writes:** `JiraClient` extends Plan 3 reads with bounded `POST` transition/comment and
  comment listing, error status/Retry-After classification, and no redirects. Per-project/global
  configured targets specify exact status name/id and optional transition id; otherwise exactly one
  available transition whose target matches is selected (missing/ambiguous/invalid target fails
  as a visible dead letter without forcing an invalid transition or creating statuses). Before
  retry/write the worker fetches current issue state and treats an already-desired status as
  success; 409 conflict re-reads state. Comments contain only jurisdiction metadata, state
  category/reason code, console link, branch/commit, verified PR link only for In Review, optional
  withdrawal conflict note, and a deterministic marker; read-before-create/stored comment id avoids
  duplicates after uncertain responses. External transition/comment ids/outcomes are persisted and
  audited with correlation metadata and no secrets/raw content.
- **Delivery/recovery/isolation:** bounded worker concurrency (`JIRA_SYNC_CONCURRENCY`), leases,
  exponential backoff+jitter, Jira `Retry-After` (hard one-hour bound), retry ceilings/dead-letter
  state, expired-lease startup recovery, and per-work-item ordering via
  `NOT EXISTS` earlier active rows; different work items/issues proceed independently. Permanent
  400/401/403/404/422 and internal errors dead-letter visibly; retryable 408/409/429/5xx/network
  retry; failures never block unrelated items. `JIRA_SYNC_MODE=disabled` leaves durable operations
  pending without writes; `dry_run` simulates operations (`simulated`, dry-run metadata) without
  Jira calls; enabling reactivates simulated unapplied operations; `JIRA_DRY_RUN=true` intake
  validates receipts (`dry_run_validated`) with no work item/dispatch/publication/Jira write.
  Disabling sync never cancels runs; disabling intake retains outbox metadata. `/api/session`
  rollout flags and dashboard `RolloutBadge` visibly distinguish modes.
- **External changes/loops:** service-account transitions/comments are ignored by intake and never
  withdraw work; automation-managed sync target statuses are not treated as human Ready
  withdrawals. Webhook parsing recognizes departure from Ready or an automation-managed status to
  an unmanaged status as leave-ready for human withdrawal, while automation-to-automation status
  changes are ignored events. Ready withdrawal before dispatch cancels queued work with one
  appropriate sync operation; after dispatch it records a conflict/comment without cancelling live
  work or overwriting the terminal result; admin cancellation remains explicit. Human requeue follows
  Plan 3 newer transition/revision rules and never bypasses active runs/checkpoints/conflicting PR
  receipts.
- **Console/admin/ops API:** run list/detail include server-derived Jira source plus `jiraSync`
  snapshot (issue/site, work-item state/revision, desired/applied state and versions, latest outbox
  operation/attempts/next retry/error category-code, dead-letter count, last transition/comment,
  verified publication evidence, mode); run list supports `jiraIssueId`/`jiraIssueKey`/
  `jiraSiteKey` lookup filtered by repository authorization. `POST /api/runs/:id/jira-sync/retry`
  is admin-only per repository, requeues the latest dead-letter op via durable idempotency, audits
  actor/context, and exposes no arbitrary transition/comment editing. `JiraSyncCard` and list badges
  render text-only with HTTPS-only links; `RolloutBadge` shows dry-run/staged mode.
- **Audit/metrics/retention:** `jira-sync:<site>` actor audits dry-run, transition/comment,
  retries, dead-letter, manual retry, and completion with IDs/codes/counts only. Content-free metrics
  cover outbox depth/processing/dead-letter/simulated/oldest age, attempts, completions, retries,
  dry runs, transitions, comments, operation latency, and verified-PR-to-In-Review lag without
  issue keys/descriptions/user labels. Retention clears terminal outbox payloads after run
  retention while preserving dedupe key/hash/external metadata until work-item retention, then
  deletes sync state/outbox with inactive aged work items (active work preserved); audit stays
  365 days by default. PostgreSQL backup covers outbox/sync state; restore relies on normal
  migrations/startup recovery and idempotent Jira markers.

## Deployment and source layout

```text
Dockerfile                  Node 22.23.1 + git image with baked executable publisher askpass helper (non-root runtime)
docker-compose.yml          control-plane + PostgreSQL 18.7 + Caddy TLS proxy + volumes
deploy/Caddyfile            HTTPS/WSS reverse proxy (reference direct-TLS variant) with security headers
deploy/docker-compose.proxy.example.yml  selected production ingress overlay (loopback console-ingress)
deploy/Caddyfile.ingress    loopback-only ingress Caddyfile behind Cloudflare Tunnel
deploy/cloudflare-tunnel.example.yml  sanitized Cloudflare Tunnel route example
deploy/env.production.example  required/optional production env template (no real secrets)
deploy/ops.env.example      host-only operations config template (0600 outside repo; no secrets)
deploy/systemd/user/        single backup/retention/monitor timers + alert-on-failure service
scripts/ops/backup.sh       pg_dump + encrypted artifact volume paired backup (atomic/verified manifest)
scripts/ops/verify-backup.sh  private modes, manifest hashes, pg_restore TOC, artifact archive checks
scripts/ops/scheduled-backup.sh  one daily paired backup + optional encrypted off-host copy + prune + alert
scripts/ops/offhost-copy.sh encrypted archive copy/checksum/remote-retention via S3 (R2/B2) or SSH
scripts/ops/offhost-fetch.sh  off-host encrypted archive fetch, SHA-256 verify, GPG decrypt, safe extract
scripts/ops/s3-sigv4.py     zero-dependency Python 3 stdlib AWS SigV4 S3 client (mode-0600 creds)
scripts/ops/scheduled-retention.sh  bounded --retention-cleanup with JSON/cutoff/audit/active checks
scripts/ops/monitor.sh      content-free health/drift/storage/backup/dispatch/publication/Jira/auth monitor
scripts/ops/alert.sh        content-free local/webhook/ntfy/slack/discord alerts with cooldown/recovery
scripts/ops/restore.sh      guarded live restore using host overlay/console-only services; never a drill
scripts/ops/restore-drill.sh  isolated disposable restore (local or --from-offhost) + artifact decrypt + key-rotation drill
scripts/ops/install-user-units.sh  installs console-only user timers, checks no duplicate cron, baseline
apps/web/                   React dashboard: RunList/NewRun/RunDetail, HTTP history client, socket,
                            reducer, RunResult, CheckpointCard, Phase 3 workflow components,
                            preserved local Phase 1 console, Playwright e2e
apps/control-plane/         Fastify lifecycle/config/auth (OAuth/OIDC/App/Pub App/sessions/roles),
                            PostgreSQL migrations/repositories, dispatch service, audit, redaction,
                            metrics, encrypted artifact store, checkpoint/retention repos,
                            fixed publication publisher/worker/repo, Jira client/intake/scheduler,
                            transactional outbox/lifecycle sync worker, relay
packages/protocol/          Shared command/event/relay/run-finalized/workflow/checkpoint/publication/Jira contracts
packages/runner-bridge/     Phase 1 Pi bridge + remote runner; OIDC auth; checkpoint capture/restore;
                            superpowers projector/parsers/artifact collector/read-only Git status;
                            lifecycle/bounded artifacts
packages/pi-extension/      Companion Pi extension: phase/verification reporting, explicit approval
                            dialogs, context injection, finish/cleanup safety guard
.github/workflows/          Trusted workflow_dispatch runner job (read-only, id-token: write)
scripts/ci/                 Pinned Pi/Superpowers installer
scripts/ops/                Scheduled backup/retention/monitor/alert, guarded restore, and disposable drill scripts
tests/fixtures/             fake-pi.ts scenarios, disposable repo, dialog extension, fake GitHub API,
                            fake Jira API, CP/Phase 3/Jira e2e fixtures
tests/integration/          Bridge + control-plane/runner + Phase 3 workflow + Phase 4 security/resume + publication + Jira/factory
tests/static/               Workflow/installer security checks
docs/                       VitePress documentation site, guides, reference, architecture, operations,
                            threat model, verification evidence (Phases 1–5, Plans 1–4, production
                            readiness Phases 1–5), and browser smoke tests
```
