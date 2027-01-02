---
title: Threat Model
description: Confirmed production decisions, trust boundaries, threat controls, and residual risks.
outline: deep
---

# Threat Model and Production Decisions

**Date:** 2026-12-20 (Phase 4), updated 2026-12-31 (hosted runner isolation)
**Scope:** Production hardening and operations for the browser console that supervises
`pi --mode rpc` + Superpowers on ephemeral GitHub Actions runners: Phase 4 auth/dispatch/audit/
checkpoint hardening, Plans 1–4 factory bootstrap/publication/Jira intake and lifecycle sync, and
Phase 5 host operations/backup/restore/monitoring. Preserves the Phase 1 loopback bridge, Phase 2
durable control plane/relay, and Phase 3 Superpowers workflow/dashboard contracts.

## Confirmed owner decisions (recorded before infrastructure code)

These decisions were confirmed by the project owner before Phase 4 infrastructure-specific choices:

| Decision | Confirmed choice |
|---|---|
| Deployment topology | **Containerized single-node.** One control-plane container behind a TLS-terminating ingress: base Compose Caddy in the reference direct-TLS variant, or the selected production topology Cloudflare Tunnel -> loopback-only `console-ingress` Caddy (`127.0.0.1:4330`) -> `control-plane:4320` (base Compose Caddy not started), with PostgreSQL 18.7 on a private volume/network and an encrypted local artifact volume. HTTPS/WSS is terminated at the public edge/proxy; production `PUBLIC_URL` must be `https://`. No multi-instance/HA or multi-region failover; one Jira Cloud site initially. |
| Artifact storage | **Encrypted local artifact store.** Checkpoint session JSONL, Git state/diffs, untracked file payloads, and private artifacts are bounded and encrypted at rest with application-level AES-256-GCM using a key supplied from secrets/environment. Metadata/references live in PostgreSQL. Backup/restore covers PostgreSQL plus the artifact volume; retention deletion removes blobs and metadata. |
| Repository allowlist | **Configurable exact allowlist, fail-closed.** `GITHUB_WORKFLOW_REPOSITORY=owner/name=repository_id` identifies the single trusted repository hosting the reviewed workflow and runner source (required with immutable ID in production). `ALLOWED_REPOSITORIES` separately lists exact target `owner/name=repository_id` entries (no wildcards, empty denies all); `ALLOWED_WORKFLOW_REFS` contains exact trusted central workflow refs (for example `refs/heads/main`). The fixed `.github/workflows/superpowers-agent.yml` and `workflow_dispatch` event are enforced. OIDC claims bind the central workflow repository/ID; pending run, target registration, checkout grant, permission checks, checkpoint, publication, and GitHub API metadata bind the separate target repository owner/name/immutable ID. Target repositories need no workflow or runner files. Documentation/tests use the `acastillo9/...` example owner; deployment configuration is environment-specific. |
| Operator roles | **GitHub permission + explicit approver/admin lists.** `read`/`triage` -> `viewer`; `write`/`maintain` -> `operator` (view runs/artifacts, prompt, steer, follow-up, dialog response, RPC abort); explicit `APPROVER_GITHUB_LOGINS` or repository admin -> `approver` (finish/publish/PR approvals); explicit `ADMIN_GITHUB_LOGINS` or repository admin -> `admin` (browser dispatch, run cancellation, checkpoint/resume dispatch, retention/operations). Explicit approver/admin logins must still have current repository access. Permissions are re-checked with a bounded cache (default 60s, maximum 300s) so access removal is denied within the cache bound. |
| Retention | **30 days runs/artifacts, 365 days security audit.** Durable run history/events/previews/commands and checkpoint/private artifacts are deleted after 30 days (configurable, default 30; existing GitHub Actions artifact upload remains 7 days for the runner summary). Append-only security/decision audit metadata (actor/action/target/time/result/correlation, no secrets) is retained 365 days (configurable, default 365). Expired OAuth states, sessions, and OIDC replay records are pruned. |
| Hosted publication | **Candidate-bound approval + separate fixed Publisher App, disabled by default.** The agent Actions job remains read-only (`contents: read` + `id-token: write`); only a separate least-privilege Publisher App (`contents: write` + `pull_requests: write` scoped to exact allowlisted repository IDs) used by the fixed control plane publisher may push an exact feature ref and create/reuse one PR after an authorized human approves the exact committed candidate. Approval is bound to repository/base/branch/head/candidate/request and consumed once; `.github/workflows/**` changes are default-denied; bundle bytes stay encrypted; PRs are independently GET-verified and receipts persisted. Auto-merge, PR approval, and branch-protection changes are forbidden. |
| Jira intake and lifecycle sync | **Signed, authenticated, exact-mapped, disabled by default (Plans 3–4).** One Jira Cloud site with exact project mappings to allowlisted repositories with immutable ids/configured ref/model/`automatic + factory_v1`; signed HMAC-SHA256 admin webhook receipts, authenticated current-issue reads with a service account (browse plus transition/comment rights for mapped projects once sync is enabled), latest Ready-transition/actor policy (service account ignored), bounded untrusted content, durable work-item idempotency/reentry, capacity-aware scheduler reusing fixed dispatch/OIDC with a Jira machine actor, Ready withdrawal rules, bounded JQL reconciliation. Plan 4 adds a transactional PostgreSQL outbox triggered by durable state, monotonic desired-state versions, configured per-category target statuses/transition ids (or unique resolution), safe current-state-before-write transitions and marker-deduplicated bounded metadata-only comments, retry/Retry-After/dead-letter/admin retry, loop prevention, dry-run/staged rollout, console visibility, and In Review only from a correlated independently verified GitHub publication receipt (never auto-merge/Done). |
| Cross-run resume | **Required at safe boundaries.** Old runs may end `checkpointed` only when Pi is idle after `agent_settled`, with no in-flight tool/subagent/RPC command and no blocking extension dialog. The checkpoint stores Git base/head/branch/committed/working/untracked state, session JSONL/leaf/messages metadata, protocol/package versions, model/execution mode, artifact metadata, and immutable lineage in the encrypted artifact store (the prior workflow projection remains rebuildable from immutable linked run history). A fresh fixed resume workflow restores Git first, verifies repository/version/hash/session/leaf/messages, and delivers an optional settled plain-text answer once after restoration. In-flight state is never restored; blocking dialogs must be answered or expire first; nothing auto-approves, auto-merges, discards uncommitted files, or repeats a prior push/PR side effect. |

## System and trust boundaries

```mermaid
flowchart LR
  subgraph Operator["Operator browser"]
    UI["Same-origin dashboard\nGitHub session cookie"]
  end

  subgraph Proxy["TLS proxy"]
    TLS["HTTPS/WSS termination\n(Caddy)"]
  end

  subgraph CP["Control plane (single node)"]
    API["Fastify HTTP\nGitHub OAuth session + roles"]
    OWS["Operator WSS /ws?runId=..."]
    RWS["Runner WSS /runner\nGitHub OIDC + runner session"]
    App["GitHub App\ninstallation token: actions write"]
    Store["Encrypted artifact store\nAES-256-GCM"]
    Audit[("Append-only audit_log")]
    DB[("PostgreSQL\nruns/events/commands/\nsessions/checkpoints")]
  end

  subgraph GH["GitHub"]
    OIDC["Actions OIDC issuer/JWKS"]
    OAuth["GitHub OAuth/API"]
    Actions["Trusted workflow_dispatch\nsuperpowers-agent.yml"]
  end

  subgraph Runner["Ephemeral Actions runner"]
    Client["Outbound remote runner\nOIDC -> short-lived session"]
    Egress["Host proxy\nreal provider credentials"]
    subgraph Guest["Linux sandbox: loopback only"]
      Pi["pi --mode rpc\ndecoy credentials"]
      SP["Pinned Superpowers + companion"]
    end
    Session["Bounded checkpoint\ncapture/restore"]
  end

  UI -->|HTTPS| TLS --> API
  UI -->|WSS cookie| TLS --> OWS
  Client -->|outbound WSS OIDC/session| TLS --> RWS
  API --> DB
  API --> Audit
  API --> Store
  App -->|least-privilege installation token| OAuth
  Actions -->|OIDC JWT| OIDC
  RWS -->|verify JWKS| OIDC
  API -->|login/permission check| OAuth
  Client --> Pi --> SP
  Pi -->|Unix socket| Egress
  Egress -->|verified HTTPS| Provider["Selected model API"]
  Egress -->|fixed public A query for Copilot OAuth| DNS["Cloudflare DNS over HTTPS"]
  Client --> Session
  Client -->|runner-auth checkpoint API| TLS
```

### Boundary 1 — Browser to control plane

- Same-origin HTTPS only in production; non-loopback deployment requires `PUBLIC_URL=https://...`.
  CORS stays disabled. Tokens/codes are never accepted in URL query strings (the OAuth callback
  uses a short-lived code only on the GitHub redirect, not an API bearer).
- Production operator authentication uses GitHub OAuth web flow (`state` cookie/row, token exchange
  server-side), then an opaque high-entropy session token stored hashed in PostgreSQL and sent only
  as `HttpOnly; SameSite=Strict; Secure` (when TLS) cookie. Login creates a new random session
  (rotation), logout revokes it, sessions expire, and state is single-use/expiring. No shared
  operator token is accepted in production (`POST /api/session` token login is disabled).
- Every HTTP view/action and WebSocket connection/command is authorized for the target repository
  using the actor's current GitHub repository permission (bounded cache) and role hierarchy
  `viewer < operator < approver < admin`. A run ID is never authorization. Cross-repository reads,
  commands, WebSocket subscriptions, dispatch, cancel, checkpoint, and resume are denied.
- Browser Origin is validated on state-changing HTTP and WebSocket handshakes; cookies are
  SameSite Strict and CSRF-sensitive endpoints require JSON + allowed Origin. All input is Zod
  validated and bounded. Agent/repository text never makes an authorization decision.
- Rendering remains text-only (no `dangerouslySetInnerHTML`/`innerHTML`, no raw HTML, no remote
  images, HTTPS-only links). Remote artifact/session content is never interpreted as instructions.

### Boundary 2 — Runner to control plane

- Production runners authenticate with GitHub Actions OIDC (`id-token: write` in the central
  trusted workflow). The runner requests a token for a control-plane-specific audience from
  GitHub's request environment; the control plane verifies signature against GitHub JWKS, issuer,
  audience, `exp`/`nbf` with bounded skew, `jti` replay uniqueness, central workflow
  `repository`/`repository_id`, owner, `workflow_ref`/`job_workflow_ref`, event
  `workflow_dispatch`, allowed central workflow `ref`, matching `run_id`/`run_attempt`, and global
  workflow SHA binding. Target owner/name/immutable ID/ref/commit are checked separately against
  the pending allowlisted target. A bare run ID, UUID, or central OIDC claim is never sufficient
  target authorization.
- Valid OIDC is exchanged for a short-lived opaque runner session token stored hashed and bound to
  the run/repository/run attempt. Reconnects use the session token; expired/invalid sessions obtain
  a fresh OIDC token from GitHub's request environment. Another workflow run/attempt cannot hijack
  a run; one active writer per run attempt remains enforced. Sessions are revoked on finalization/
  cancellation with a bounded reconnect grace recorded for audit. The final-event acknowledgment
  carries a bounded canonical accepted outcome; duplicate/retry returns the same canonical outcome,
  and a finalized run permits only a narrow pending-final-event replay registration (same run
  identity, `lastAckedSequence` one below the persisted final sequence, duplicate `run_finalized`
  only, no mutations) so uncertain acknowledgments cannot diverge exit status from durable state.
  OIDC/session tokens are never persisted in event history, sent to browsers, logged, or placed in
  URLs.
- Registration target identity is checked against the allowlist and immutable repository ID, and
  against a pre-created pending dispatch record when `control_plane_run_id` is supplied. Mismatched
  attempts, central OIDC tokens registering another target without `control_plane_run_id`, and
  duplicate writers are rejected. For a central workflow repository different from the target,
  registration also requires a previously issued one-time checkout grant for the exact run,
  workflow attempt, target, and ref. Uncorrelated cross-repository registration is rejected.
- **Brokered private target checkout:** `POST /api/runner/checkout-grant` requires central
  workflow OIDC, a pending run UUID, and the deterministic one-time dispatch binding nonce (only
  its SHA-256 hash is stored). It checks exact target allowlist/ID/ref, pending dispatch state,
  workflow identity, and single-use grant uniqueness. It returns a short-lived installation token
  downscoped to that one target repository with `contents:read` only. The token is never persisted,
  logged, audited, or placed in the Pi bridge job environment; the trusted workflow uses it only
  for target checkout with `persist-credentials:false`. Replay, a different target, wrong nonce,
  or a second grant for the same attempt fails closed. Target code runs only after the grant is
  consumed and cannot obtain another checkout token.
- Relay frames are Zod-validated and bounded. Events are persisted with `(run_id, sequence)` unique,
  same-hash idempotent retry, and gap/conflict rejection before ack/broadcast. Commands are
  run-scoped and deduped by `(run_id, commandId)` request hash. Slow operators/queues are bounded and
  closed with 1013/rate-limit errors rather than exhausting memory.

### Boundary 3 — Control plane to GitHub (OAuth and App)

- Operator identity/permission checks call GitHub OAuth/API over configured HTTPS endpoints. Only
  the OAuth access token is used server-side transiently for identity/permission checks; it is not
  stored in browser storage, logs, or responses.
- Browser run dispatch and run cancellation use a least-privilege GitHub App installed on the
  central workflow repository. App JWT (short-lived, `iss`/`iat`/`exp`) resolves the installation
  and installation tokens are cached by installation, repository scope, and downscoped permission
  set. Dispatch/cancel request only `actions: write` scoped to the central workflow repository;
  target metadata lookup and brokered checkout request only `contents: read` scoped to the exact
  target repository (the App needs Contents read plus Actions write and must be installed on
  allowlisted targets for this purpose). No broad PAT is accepted in the browser or control plane.
  Dispatch is restricted to the one reviewed central workflow file, allowed workflow refs/IDs,
  exact allowlisted targets, and validated inputs (`target_repository_owner/name/id`, target ref,
  bounded objective, allowlisted model/execution mode, resume source, control-plane run ID, and
  deterministic checkout nonce). Arbitrary shell/package URL/setup script/YAML/workflow selection
  is rejected.
- Dispatch creates a pending durable run/dispatch request before calling GitHub, uses a unique
  idempotency key per actor with request-hash dedup so retries dispatch at most once, correlates
  runner registration via the control-plane run ID input plus central OIDC/workflow metadata
  (never timing guesses), and times out missing runners to a failed state. Cancellation targets
  the persisted central workflow repository, not the target checkout, and is separately
  authorized/audited, distinct from RPC `abort`. Auto-merge is never implemented.
- **Hosted publication uses a separate Publisher App only in the control plane.** `PUBLISHING_ENABLED`
  is false by default; production fails closed without a complete separate
  `GITHUB_PUBLISHER_APP_ID`/`GITHUB_PUBLISHER_APP_PRIVATE_KEY` (distinct from dispatch App),
  allowlist, and encrypted artifact store/key. Installation tokens are repository-scoped and
  permission-downscoped to `contents: write` + `pull_requests: write` only, requested per attempt
  and never logged/stored in DB plaintext/URLs/argv; Git HTTPS auth uses a temporary askpass script
  + child environment. The fixed publisher validates the stored encrypted committed bundle without
  executing repository code/hooks (isolated config/home, empty hooks for initial publication, fixed argv `shell:false`,
  base fetched from configured remote, exact single feature ref, no force/tags/deletion/base push),
  creates/reuses one exact PR through fixed endpoints with a bounded redacted template, independently
  GETs and validates repository/state/base/head/number/HTTPS URL before persisting an immutable
  receipt, and never merges/enables auto-merge/approves/modifies protections. Durable leases/
  attempts/state recover uncertain push/PR create/restart/runner disconnect idempotently; conflicting
  remote branches/PRs fail visibly; protected `.github/workflows/**` changes are default-denied and
  require manual handling.
- The trusted central Actions workflow remains `workflow_dispatch`-only on an allowed workflow ref,
  pinned actions/Node/pnpm/Pi/Superpowers, minimal permissions (`contents: read`, `id-token: write`),
  no static runner token secret, no input/secret interpolation into run scripts, bounded redacted
  artifact upload, and timeout below six hours. It checks out its own trusted source first, builds
  before target checkout, obtains a brokered target read token, then checks out the allowlisted
  target separately only after immutable identity checks. A mandatory Linux canary precedes the
  only step receiving `PI_AUTH_JSON`. The host bridge consumes that secret for its proxy. There is
  no provider credential file on the checkout or in the agent environment. Only allowlist trusted
  targets. Changing the central workflow repository requires platform trust.

### Verified PR feedback and updates (AAC-17)

- **A webhook is not a grant.** Disabled unless explicitly configured. Verify a dedicated
  HMAC-SHA256 over bounded raw JSON, deduplicate by delivery and source (including stable
  comment/review IDs across changed deliveries), and persist identifiers, hashes and outcome,
  not payloads. Never follow supplied URLs. The dispatch App uses a single-target GET-only reader
  (`pull_requests`, `checks`, `actions`, `metadata` read), not Publisher credentials. Require a
  retained current receipt and re-read the exact open, unmerged, non-fork PR on both repository
  identities, PR number/URL, base and feature refs and verified head, including for manual requests.
- **Identity and freshness.** Require the signed and live human author to match the sender, a
  live leading mention and current write/maintain/admin permission. Reviews and inline comments
  must match the commit; conversation comments cannot predate verification at GitHub second
  precision. Reject ambiguous CI associations. Recheck run, suite, trusted App and latest failed
  check on the pinned SHA before spending one of two automatic rounds. Polls cannot dispatch.
  Manual iteration requires repository operator access, Origin/CSRF checks and idempotency;
  no browser or external runner selects the internal policy or supplies an objective.
- **Checkout is not session renewal.** Require a live one-time grant on first connection. After
  expiry only a previously connected follow-up on the same bound workflow, run, attempt, target
  and pinned ref/SHA can renew via fresh OIDC and the retained grant record. Renewal issues no
  checkout credentials. A reclaimed `publishing` update never pushes again, even after a rewind.
- **Untrusted text stays data.** Feedback reads have a 10-second deadline. Publisher API calls
  use the shorter of 15 seconds and `PUBLISHER_TIMEOUT_MS`. Both limits include body consumption;
  both clients refuse redirects and bound each decoded response to 2 MiB.
  Require a complete latest-check page (up to 100); use at most three failing check excerpts,
  three annotations each and ten entries per thread source. The bounded, best-effort redacted
  objective (under 16,000 characters) goes to host bootstrap, not workflow inputs, telemetry,
  audit or command-line arguments. It can appear in authorized run history. Neither redaction
  nor quoting prevents prompt injection; keep the runner isolated and read-only toward GitHub.
- **No implicit write authority.** Only an independent approver/admin can authorize the exact
  changed candidate, once. Neither earlier approvals, CI, agent claims nor a checkpoint can
  authorize a push. Require a strict descendant of the previous head and revalidate the original
  base, encrypted delta, protected paths, PR and remote. Only the fixed publisher's image-baked
  pre-push guard runs for an update, checking the single advertised old/new ref and object IDs;
  a deletion or movement during negotiation must not recreate or overwrite the branch. A remote
  write and the receipt transaction are not atomic: an unverified push may need investigation.
  Missing prerequisites fail closed, never fall back to initial publication. No force, merge,
  GitHub review approval, conflict automation or branch-protection changes.

### Boundary 3b — Jira Cloud intake (Plan 3)

- **Signed ingress only:** `POST /api/integrations/jira/webhook` is a public TLS endpoint authenticated
  by `X-Hub-Signature: sha256=<hex>` HMAC-SHA256 computed over the bounded raw request bytes with
  `JIRA_WEBHOOK_SECRET` (timing-safe comparison, explicit allowed algorithm, missing/malformed/weak/
  mismatched signatures fail closed before receipt/work/audit side effects beyond a redacted denial).
  `X-Atlassian-Webhook-Identifier` is bounded and unique per site; raw body cap/content-type/schema/
  timeouts are enforced. Valid signed events persist a bounded durable receipt and return quickly;
  temporary DB failures permit Jira retry, permanent signature/schema failures do not loop.
- **Authenticated current state is authoritative:** webhook payloads are untrusted data. The
  control plane uses a dedicated Jira service-account credential (browse/read for intake; when
  `JIRA_SYNC_MODE=enabled`, mapped-project issue transition + comment rights only, never
  administration/deletion, and excluded from the Ready-transition group; see Boundary 3c) over
  HTTPS/loopback-only test endpoints with bounded timeouts/response sizes and no arbitrary redirects
  to fetch `/rest/api/3/myself` and `/rest/api/3/issue/{id}?expand=changelog` and verify current site origin,
  immutable issue id/key, exact server-side project mapping, allowed issue type, exact Ready status
  identity, latest Ready-entering transition, and authorized source actor. The service account is
  ignored to prevent automation loops; optional exact actor allowlist plus Jira workflow group
  restriction provide source policy. Webhook spoofing/stale status/old transitions/wrong project/
  site/type/actor are rejected/superseded/ignored with no work item or GitHub dispatch.
- **Content is data, not infrastructure:** ADF/plain text becomes bounded plain text without
  fetching attachments/remote images/links/cards or interpreting embedded commands. Required
  acceptance criteria are never silently truncated (missing/oversized are typed rejections); the
  fixed objective template delimits untrusted issue text and instructs the agent not to treat it as
  infrastructure/authorization. Jira cannot choose the repository, base ref, workflow, package spec,
  setup command, shell command, or credentials. Only the configured custom fields on the authenticated
  issue can override the model and effort. The model must match an exact `ALLOWED_MODELS` entry,
  and the effort must be a Pi thinking level. The workflow independently validates both before checkout.
- **Machine actor and scheduler:** accepted work items are durable and keyed by `(site_key,
  immutable issue_id)` with one active item per issue and one attempt per Ready transition;
  same-delivery/different-delivery retries reuse work, old deliveries never create attempts, and
  reentry after terminal work needs a newer transition/revision (existing live run or resumable
  checkpoint linkage is returned instead of auto-start/resume). A bounded leased scheduler reuses
  the fixed GitHub App/OIDC dispatch path through a narrow internal interface with a Jira actor
  (`jira:<site_key>`) and separate machine quota—no browser endpoint or generic production bearer
  principal is added. Capacity/rate/429/transient 5xx/network failures retry with bounded
  backoff/jitter; permanent validation/auth failures are terminal; failure never auto-requeues.
  Ready withdrawal before dispatch cancels queued work; after dispatch it is recorded only and never
  silently cancels live work. Bounded Ready-JQL/active-item reconciliation and restart recovery
  avoid duplicates; interrupted uncertain in-flight GitHub dispatches fail explicitly rather than
  auto-requeue.
- **Secrets/content boundaries:** Jira webhook secret/API token are configured secret values removed
  by central redaction and omitted from diagnostics; audit/metrics/logs/unauthorized browser
  responses carry correlation/codes/counts only and never raw issue content, objective text, tokens,
  or full webhook payloads. Work-item temporary objective text is cleared on run linkage so it
  follows run retention; work-item retained linkage is minimal server-derived metadata. Plan 4
  outbox/sync details are below (Boundary 3c).

### Boundary 3c — Jira lifecycle outbox and writes (Plan 4)

- **Transactional source of truth:** PostgreSQL triggers in the same transaction as durable work
  item, run, orchestration, publication, and checkpoint changes compute desired sync state via a SQL
  mirror of the pure protocol mapping policy (`mapJiraSyncState`) and insert one deterministic
  `state_sync` outbox row per changed desired state/version. Desired state versions are monotonic
  per work item; newer state supersedes pending stale rows, and stale processing rows are
  superseded before any write, so out-of-order events/retries cannot move Jira backward.
- **Strict authority mapping:** queued/dispatching capacity wait maps to configured queued state;
  active run/bootstrap/execution/review maps In Progress; pending dialog/approval maps Waiting for
  Human; checkpoint maps Agent Paused; cancellation maps cancelled; dispatch/bootstrap/policy/
  verification/publication failures map configured failed/blocked status with a bounded reason
  code; non-publishing keep_branch completion maps configured completed state with no PR/In Review
  claim. Transport readiness/provisional stopped or completed/prompt acceptance/agent-reported PR
  URLs never produce final Jira states. Only a persisted verified `publication_receipts` row
  correlated to the work item's run/repository (and publication_ref branch/head/candidate when
  present) may trigger In Review using the exact HTTPS verified PR URL. Auto-merge, Done/resolved,
  automatic failure requeue, and PR rework are never implemented.
- **Safe writes/idempotency:** the Jira service account is limited to mapped project issue read,
  transition, and comment permissions; targets must be configured exact statuses/ids/transition ids
  (or a uniquely resolvable available transition), and the worker re-reads current issue state
  before retry (already-desired status is success) and never forces invalid transitions or creates
  statuses. Comments contain only metadata/console/verified-PR links and a deterministic marker;
  read-before-create/stored external IDs prevent duplicate comments after uncertain responses;
  transitions/comments use bounded timeouts/responses/no redirects. Retryable class/backoff uses
  leases/jitter/Retry-After (hard one-hour bound) and retry ceilings; permanent 400/401/403/404/422
  and exhausted retries become visible dead letters, independent of unrelated issues. Admin-only
  dead-letter retry requeues via durable idempotency/audit without arbitrary payload editing.
- **Loops/external changes:** service-account transition/comment webhooks cannot create work or
  withdraw Ready work; automation-managed configured target statuses are not interpreted as human
  Ready withdrawals. Human withdrawal before dispatch cancels queued work with one sync operation;
  withdrawal after dispatch is recorded/commended without auto-cancel or terminal-result overwrite.
  Reentry follows newer Ready transition/revision rules and never bypasses active runs/checkpoints/
  conflicting verified PRs. A Jira outage delays outbound sync only; run/publication authority and
  no-second-run guarantees are unchanged.
- **Rollout/content boundaries:** `JIRA_DRY_RUN=true` validates intake with no work item/GitHub
  dispatch/publication/Jira write; `JIRA_SYNC_MODE=disabled|dry_run|enabled` gates outbox delivery
  (dry-run simulates with no Jira calls and is exposed in `/api/session`/UI rollout badge);
  production fails closed when sync is enabled with incomplete/insecure config/credentials/targets.
  Disabling sync never cancels active runs; disabling intake preserves persisted outbound metadata.
  Outbox payloads are bounded non-secret snapshots with hashes; audit/metrics/UI carry only
  correlation/codes/counts/verified evidence, no issue descriptions/objectives/raw logs/secrets.
  Retention clears terminal payloads at run retention while preserving dedupe/external metadata
  until work-item retention.

### Boundary 4 — Bridge and Pi on the runner

- Pi is spawned with fixed argv (`shell:false`), explicit `cwd` and `--session-dir`, never
  `--no-session`; browser input never reaches argv or a shell. Prompts/dialogs are JSONL stdin only.
  Command lanes remain separated (`dialog_response` lane; clear_queue before abort). Prompt
  acceptance is not completion; only `agent_settled` ends active work.
- **Hosted OS isolation:** The remote Actions CLI requires `--sandbox`. Bubblewrap starts Pi,
  companion extensions, subagents and repository commands with no host network route, a separate
  PID namespace and `/proc`, isolated IPC and mounts, dropped capabilities and nested user
  namespaces disabled. The runner passes an explicit environment and mounts selected OS files,
  tools and pinned extensions read-only. The runner home, general temp directory, host sockets,
  checkout grant, Actions environment files, provider secrets and OIDC credentials stay outside.
  Writes are confined to the target, session directory and private scratch space. The target
  `.git/hooks` is covered by an empty read-only directory and `.git/config` is read-only. Host Git
  helpers use a restricted environment with hooks and filesystem monitors disabled. The companion's
  command checks remain defense in depth. A failed canary, missing namespace support, invalid
  configuration or failed proxy startup stops execution. There is no unsandboxed retry.
- **Egress and credential separation:** A guest loopback forwarder reaches a private Unix socket
  outside the namespace. The proxy terminates CONNECT with a per-run certificate whose private key
  stays on the host. It refuses plaintext traffic and arbitrary TCP tunnels. It rechecks the HTTP
  authority, pins a public IPv4 DNS result for each upstream connection, rejects mixed public and
  special-use answers (including loopback, RFC1918 and link-local `169.254.169.254`), and verifies
  upstream TLS using the original DNS name. IP literals, IPv6, wildcards and redirects are denied.
  Some hosted runners resolve `api.github.com` to loopback. For Copilot OAuth only, the host
  sends a fixed A-record question for that name to `1.1.1.1:443` with TLS identity and HTTP Host
  `cloudflare-dns.com`. Only a transient connection failure before response headers can trigger
  a second attempt at `1.0.0.1:443` with the same TLS identity and deadline.
  Cloudflare sees the runner's source IP, query and timing. No guest input,
  provider credentials or repository data enter the query. The resolver adds no guest route.
  The host rejects redirects, encoded or oversized responses, truncated answers, aliases, unrelated
  names and non-A records. It independently validates the complete IP set and verifies GitHub's
  certificate for `api.github.com` before sending credentials. Resolver failure stops the request;
  there is no fallback to runner DNS or a cached preflight address. Inference endpoints continue
  to use fresh absolute A queries through the runner's DNS servers, including after a plan change.
  The only authenticated guest operation is a POST matching the selected model, provider route and
  random decoy in the guest's `auth.json`. Copilot OAuth refresh uses a fixed host-only GitHub
  endpoint; an account token can select only a known Copilot API host. Credential-free reads are
  limited to control-plane health checks and explicitly configured registries. The proxy rebuilds
  headers, refuses encoded responses, suppresses upstream error bodies, and removes literal and
  URL-encoded injected credentials across stream chunks. Denial events contain a fixed category
  and, for DNS, fixed endpoint and failure labels. They omit IPs, configured hostnames, request
  data and resolver errors. The authenticated runner relay continues directly from the host.
- **Test database:** For the verified console repository only, the guest starts an empty PostgreSQL
  cluster under its own `/tmp`, with local peer authentication over a private Unix socket and TCP
  disabled. Tests can administer the cluster. The database process shares the agent's isolation and
  exits with the PID namespace. There is no host database socket, production connection or password.
- **Bootstrap and completion authority are host-owned.** Only the control plane generates the
  deterministic `start`/objective `prompt` commands after pending-run/runner correlation and
  registration; automatic runs require explicit stored `start_mode=automatic` (manual and external
  discovery default manual), never retry rejected commands, and checkpoint resumes skip bootstrap
  and retain once-only pending answers. Approval/completion evidence is derived from durable
  commands, observed dialog resolutions, structured workflow reports, verification reports, and
  lifecycle; agent text, document paths, acknowledgement reports, cancellation, decline, timeout,
  and free text are never approval. `factory_v1` completion requires host gates and clean shutdown
  with unmet gates yields typed `failed/workflow_incomplete`; authorization exceptions require an
  approver/admin with append-only audit/durable record and are visibly distinct from green tests.
  Only an observed or reported pass can clear a failed check. A suite label can be added to an
  unlabeled shell observation of the same command. Retry matching recognizes a leading test database
  assignment as configuration without evaluating shell text; changed arguments and distinct named
  suites remain separate checks. A reported pass retains its reported evidence source.
  The companion's local finish readiness query is correlated with an active factory finish tool
  call. It returns only readiness or missing gate names and never enters the operator dialog,
  command, or approval history. A timeout or unrecognized response blocks the companion request.
  The control plane independently rechecks durable approvals, bootstrap, reported/observed phases
  and verification evidence before authorizing publication and before initial publisher access.
  Neither a local readiness reply nor a dashboard shutdown override grants publication rights.
  Plan 2 makes finish host-candidate-bound and one-shot: the runner captures a committed clean
  candidate from Git rather than agent-proposed branch/head text, the UI response carries the
  displayed request/candidate binding (server revalidates), only explicit authorized `push_pr`
  approval unlocks upload, and candidate changes/non-approval/decline/cancel/timeout/later
  non-approval/run cancel/checkpoint resume revoke or block it. Hosted-mode agent `git push`/`gh pr
  create` remains blocked even after approval because only the fixed publisher performs side
  effects; UI capability and companion guard share host policy. `factory_v1` `push_pr` completion
  requires a persisted host/GitHub-verified receipt; agent-reported PR metadata is presented as
  reported/unverified and never satisfies completion or Jira sync.
  At the publication attempt limit or after a `runner_unreachable` timeout, lease recovery permits
  GitHub reads only. A matching open PR still requires independent verification. Recovery cannot
  push a missing branch, open a new PR or change the final run outcome.
- Checkpoint capture is allowed only at a settled safe boundary: Pi ready/idle, `agent_active`
  false, `agent_settled` observed, no pending dialogs, no active tool/subagent calls, no queued
  work, and no pending Pi RPC requests. Active work is aborted/waited on request/deadline; blocking
  dialogs must be answered or reach a non-approval timeout first, otherwise checkpoint fails closed.
  Capture uses bounded read-only Git commands, safe repo-relative paths (rejecting traversal,
  absolute paths, symlinks, `.git`), bounded untracked/committed/working/diff data, and bounded
  session JSONL (16 MiB single file, 32 MiB total across artifacts). The 8 MiB RPC record limit
  stays in force: the runner reads message count and leaf metadata without requesting an entire
  transcript. Oversized or invalid checkpoints fail explicitly.
- Resume restores Git first in a fresh workspace (base SHA must match; branch/untracked paths must
  not conflict; no reset/clean/stash/delete/overwrite), verifies repository identity, protocol/
  package versions, model/execution mode, artifact hashes/sizes, and session JSONL containment;
  starts Pi with the restored session (`--session`/session dir), verifies session/leaf/messages via
  supported RPC state/entries APIs before prompts, delivers at most one pending settled plain-text
  answer and records a `checkpoint_restored` event. In-flight tools/subagents/commands/
  dialogs are never restored. Prior run history remains immutable and linked by lineage; old runs
  are marked `checkpointed`, not `completed`. Finish/push/PR side effects are never replayed; a
  resumed run requires fresh explicit operator actions. A live runner process cannot be resumed.
- The control plane validates the source policy, repository and checkpoint base SHA before resume.
  Browser input cannot downgrade factory supervision or select a different base. The runner must
  register the pinned SHA as both checkout ref and commit. The control plane binds PR candidates
  to the original target branch and the registered commit, rejecting missing or mismatched targets.
  Each resumed factory run requires new design, plan and finish approvals and fresh execution,
  review and verification evidence. No verification exception carries over.

### Boundary 5 — Persistence, redaction, limits, and operations

- PostgreSQL stores validated bounded event payloads/previews, command metadata (including sender
  actor type/id/role for durable approvals), one-to-one run orchestration state, durable approval
  decisions and authorized verification exceptions, operator/runner sessions (tokens hashed),
  checkpoints metadata, dispatch requests, publication candidate/request/artifact metadata/PR
  receipts/leases, and append-only audit rows. Publication bundle bytes live only in the encrypted
  artifact store (deleted with run/artifact retention); temporary publisher work directories are
  isolated, bounded, cleaned per attempt, and bounded by concurrency/attempt/timeout policy.
  `audit_log` has a database trigger rejecting UPDATE/DELETE; audit details omit secrets/raw model
  output. Retention removes runs/events/commands/checkpoints/artifacts after 30 days by default, processed
  Jira receipts after run retention (30 days), inactive Jira work items/closed dispatch requests
  after 365 days by default (active work preserved; minimal server-derived issue/transition/run/
  verified-publication linkage retained during that period), and audit rows after 365 days by
  default via an authenticated/maintenance cleanup path. Backups cover PostgreSQL and the encrypted
  artifact volume; restore and key rotation are documented/drilled.
- Run snapshots require the same repository viewer permission as history. The server rechecks the
  repository binding inside the read transaction and returns only public detail and reduced,
  centrally redacted events with `Cache-Control: no-store`, not session contents or private run
  columns. A snapshot is display state, never authorization, approval evidence or a checkpoint.
  Repeated requests still consume database/CPU time; event count, expanded input, estimated scan
  work and response limits bound each reduction. The server checks expanded sizes before loading
  events. Tool redaction matches configured raw and JSON-escaped values before tail selection;
  previews replace NUL and lone surrogates for JSONB. Projection references are same-run and
  one-hop. Only intermediate previews are lossy; the original redacted hash still rejects
  conflicting retries. Neither
  truncation nor redaction is a security boundary.
- Host operations (Phase 5): console-owned systemd user oneshot services/timers run one paired
  backup (`03:30` UTC), one retention cleanup (`04:30` UTC), and a 15-minute content-free monitor.
  Host-side `ops.env` (`0600`, outside the repository) holds non-secret thresholds and private
  alert/off-host configuration; credentials never appear in repository files, command line, or
  logs. The artifact encryption key ring is owner-attested in an external secret manager separately
  from backups and retained as active/previous keys for the full artifact retention window.
  Off-host copy encrypts each verified generation (GPG AES-256, passphrase file separate from
  backups and vaulted) and uploads it with remote SHA-256 manifest/read-back verification and
  scoped retention over either S3-compatible object storage (Cloudflare R2 / Backblaze B2 via
  zero-dependency `scripts/ops/s3-sigv4.py` with mode-`0600` credentials) or key-only SSH;
  `scripts/ops/restore-drill.sh --from-offhost` validates off-host fetch, SHA-256 verification,
  decryption, safe tar extraction, and isolated restore. Alert payloads contain fixed check
  IDs/counts/ages/codes only—no issue/objective/session/actor/credential content, with
  defense-in-depth redaction, optional mode-`0600` Bearer auth via private curl config, job
  recovery notifications, and systemd `OnFailure` across all three timer units. Both remain
  disabled by default in `ops.env.example` until host cutover.
  Restore and key-rotation validation use isolated disposable projects with separate volumes,
  credentials, loopback-only ports, dummy GitHub credentials/dead loopback endpoints, and Jira/
  publishing disabled; production restore is separately approval-gated and never automatic.
- Redaction is required at both the runner and control plane (configured secret values from
  environment/secrets plus common patterns: GitHub/OpenAI-style tokens, bearer/Authorization/cookie
  headers, JWTs, runner session tokens, private-key blocks). It is best-effort and **not complete
  secret detection**; it is not a security boundary against a malicious model/repository. Never
  stream environments; keep model keys, GitHub/OIDC tokens, cookies, auth headers, checkpoint
  session content, and OAuth tokens out of controlled responses/logs/history. Document limits.
- Limits: command/frame byte caps, prompt/dialog/message/tool/artifact/replay bounds, event bytes,
  per-connection message rate/queue bounds, bounded event persistence per run, bounded
  operator/runner buffers/outbox, dispatch per-user/repo rate/concurrency caps, bounded checkpoint
  upload/download and artifact store quotas. Flooding/oversize/rate violations return explicit
  errors or scoped closes without stalling other runs. Content-free metrics report connection,
  reconnect, queue, lag, duration, error, and storage counters without event content.
- Deadlines: the runner enforces a configurable deadline below GitHub's six-hour job limit with a
  finalization/checkpoint reserve, plus inactivity and separate awaiting-human timeouts (no
  auto-approval on timeout). Deadline triggers stop-new-work -> safe-boundary checkpoint/finalization
  before GitHub termination; if no safe boundary can be reached, the run fails closed with an
  explicit reason. Always enforce live-job deadlines even though cross-run resume is supported.
  Inactivity triggers a checkpoint only for settled or restored idle sessions with no work,
  blocking dialog or active publication. Timer samples on the runner connection are display-only;
  neither rendering nor polling triggers a command or resets a deadline. A verification exception
  requires an explicit reason, repository authorization and audit. It never initiates a finish,
  waives PR follow-up checks, or authorizes a push.
- Single-node container deployment: control-plane and PostgreSQL volumes persist across restarts;
  the selected production ingress terminates public TLS at Cloudflare and routes through the
  loopback-only `console-ingress` Caddy to the internal control-plane port (reference direct-TLS
  variant uses base Compose Caddy); base Compose Caddy is not started on ports 80/443 where a shared
  host proxy exists. Production config fails closed if
  `NODE_ENV=production`/`CONTROL_PLANE_ENV=production` with any shared Phase 2 token, non-HTTPS
  public URL, missing GitHub OAuth/OIDC/App/session/encryption config, empty allowlist/ref policy,
  or wildcard repository entries. `/healthz`/`/readyz` are liveness/readiness only (no secrets, no
  anonymous run access); all run/artifact/WS/metrics/audit routes require authentication.
- **Automated CI/CD deployment boundary:** Because this repository is public and allowlisted as a
  supervised target, no self-hosted Actions runner is installed on the production VPS. Pull requests
  run read-only `.github/workflows/ci.yml` → `.github/workflows/verify.yml` with zero production
  secrets, and `main` branch protection forbids direct pushes and requires verified PRs. After
  `verify.yml` passes on `main`, `.github/workflows/deploy.yml` builds and publishes the slim
  multi-stage `control-plane` image to GHCR from an isolated `build-image` job (`packages: write`
  only, `contents: read`) tagged `sha-<40-hex-sha>` with `org.opencontainers.image.revision`.
  Production deployment secrets (`DEPLOY_HOST`, `DEPLOY_USER`, `DEPLOY_SSH_KEY`,
  `DEPLOY_KNOWN_HOSTS`) live strictly inside the `main`-only GitHub `production` environment used
  exclusively by the `deploy` job (unavailable to PR workflows and `superpowers-agent.yml`). SSH
  uses pinned `known_hosts` (`StrictHostKeyChecking=yes`) and a dedicated Ed25519 key bound in
  `authorized_keys` to `command="/home/acastillo/.local/bin/aac-deploy-trigger",restrict`
  (`scripts/ops/deploy-trigger.sh`), which rejects arbitrary shells/commands and allows only
  `deploy <40-hex-sha>` (verified to be on `origin/main`) or `rollback <rollback-tag>` via
  `scripts/ops/deploy.sh` (which verifies `org.opencontainers.image.revision` on pulled images
  before tagging/swapping). All CI/CD workflows pin every external Action to an immutable 40-char
  commit SHA, avoid `pull_request_target`, and never interpolate inputs or secrets into shell
  scripts.

## Threat cases and controls

| Threat | Primary controls | Verification |
|---|---|---|
| Stolen browser session cookie | HttpOnly SameSite Strict Secure cookie, bounded expiry/rotation, logout revocation, current repo permission re-check bounded cache, Origin/CSRF checks, no tokens in URLs/storage | Production auth/session tests, CSRF/Origin/fixation/expiry/revocation tests, e2e |
| Stolen runner token / replay | Production rejects static runner tokens; OIDC signature/claims/audience/issuer/expiry/replay; hashed short-lived bound runner sessions; one writer per run; revocation + grace; tokens never logged/persisted/broadcast | Generated-key JWKS OIDC claim substitution tests, replay/expiry/takeover/revocation tests, redaction canaries |
| Stolen GitHub App credential / broad token | App JWT short-lived; installation token least privilege/cached; fixed workflow/repo/ref/input validation; idempotent dispatch; never expose tokens to browser/logs; secrets from env only | App API fixture tests, invalid repo/fork/workflow/input rejection, dispatch idempotency/correlation/concurrency tests |
| Stolen model provider credential or unauthorized egress | Host-only credential injection, decoy auth file, isolated network/PID/mounts, exact HTTPS routes, pinned public DNS answers and filtered responses | `tests/static/sandbox-canary.mjs` (real Linux namespaces, `--noproxy`, fake upstreams), `packages/runner-bridge/test/security/{egress,upstream}.test.ts`, static workflow checks |
| Replayed OIDC / attempt takeover | `jti`/hash replay store, exp/nbf/audience/issuer checks, repo ID/owner/run ID/attempt/event/ref/SHA/workflow claims, allowlist, session binding, active writer, mismatch rejection | OIDC fixtures per claim substitution, repository A token registering B, wrong attempt/takeover tests |
| Cross-run commands/subscriptions | Operator WS run binding checked against repo authorization; events validated against registered run ID; commands run-scoped/deduped; runner registered run ID binding; no cross-run broadcast | Cross-repo denial tests, runner A/B routing tests, WS event mismatch tests |
| Malicious repository instructions/output/Markdown/paths | Text-only rendering/no raw HTML/remote images/https links; Zod schemas; safe repo-relative paths (traversal/absolute/backslash/NUL/symlink rejection); artifact/checkpoint bounds; agent text cannot authorize; trusted workflow/ref only; untrusted PR code out of scope | XSS/URL/remote-image tests, artifact/symlink/traversal tests, authorization tests, static workflow checks |
| Untrusted PR code / repo mutation | Trusted `workflow_dispatch` same-repo ref; agent job read-only (`contents: read`, no write credentials/agent push/PR); no `pull_request_target`; separate fixed publisher only after candidate-bound approval; protected workflow paths denied; checkpoint fail-closed/restore no conflict overwrite; no auto-merge/auto-delete | Static workflow tests, companion guard tests, publication capture/publisher/integration tests, resume conflict/malicious/corrupt restore tests |
| WebSocket/storage flooding | Frame/event/command/artifact/session caps; token-bucket message rate limits; bounded queues/buffers/outbox; slow-consumer 1013; event-per-run cap; dispatch concurrency/rate limits; bounded checkpoint/artifact store | Flood/oversize isolation tests, bounded memory/slow consumer tests, load test sized to intended concurrency |
| Unauthorized push/PR/cancel/resume/checkpoint | Role hierarchy per action per repo; approver required for finish/publish and verification-exception actions; admin for dispatch/cancel/checkpoint/resume; append-only audit actor/action/target/result/correlation; no secrets in audit | Viewer read-only tests, cross-repo denial, removed-access cache-bound test, approval audit actor test, cancel-vs-abort tests, resume authorization tests |
| Unauthorized or wrong-target publication | Candidate captured by host from Git; UI binding to request/candidate revalidated by server; durable one-shot approval record bound to repo/base/branch/head/candidate/actor/role; hosted agent push/PR/gh blocked by shared host/extension policy; bundle encrypted + bounded + runner-session authenticated; fixed publisher separate Publisher App minimal permissions, isolated temp Git/no candidate code exec, exact feature ref (no force/tags/delete/base), protected `.github/workflows/**` deny, exact PR identity/reuse checks, independent GET receipt, no merge/auto-merge; restart/lease recovery idempotent; tokens redacted/never DB/urls/argv/logs | Composition/binding/one-shot/non-approval tests, capture malicious/dirty/protected/oversize/corrupt tests, fake Publisher App permission/PR conflict/recovery/finalization tests, integration end-to-end push/verify/keep/changed-candidate tests, extension guard tests, static workflow read-only checks |
| Spoofed automatic bootstrap or false factory completion | Control-plane-owned orchestration/policy forbids browser/Jira identity injection; bootstrap only after correlation/registration with deterministic idempotent commands; structured approval records tied to actor/role and observed dialogs; failed/cancelled/timeout/free-text/ack reports never approve; host evaluates `factory_v1` gates on shutdown/finalization; clean unmet shutdown is `failed/workflow_incomplete`; authorized exception is audited/typed | Bootstrap ordering/no-prompt-before-ready/rejection/reconnect/restart tests, policy unit tests, factory lifecycle/finalization and UI tests, fake Pi end-to-end integration |
| Spoofed runner final outcome / exit-status divergence | Control plane normalizes only explicitly recoverable factory failure classes against durable host evidence and returns canonical `acceptedOutcome` in durable ack; runner exits from accepted outcome, fails closed on missing/malformed/mismatched/timeout, rewrites summary with attempted/accepted metadata; duplicate/replay returns canonical without new side effects; other failure/cancel/checkpoint/timeout classes untouched | Protocol bounds tests, runner finalization accepted/mismatch/timeout/reconnect tests, control-plane duplicate/replay/negative-policy tests, fake-Pi/PostgreSQL keep_branch+verified push_pr normalization integration |
| Spoofed/duplicate Jira intake, service-account loop, prompt injection, or infrastructure selection via issue text | HMAC-SHA256 raw-body verification/timing-safe/bounded headers/body/schema; durable site-scoped delivery and transition/issue dedupe; authenticated current-issue API reads over bounded HTTPS with exact site/project/type/Ready/actor checks; latest authenticated transition check; service-account loop exclusion/actor allowlist; ADF/plain bounded text ignoring media/links; required acceptance criteria typed rejections; fixed untrusted-content objective template; server-side exact mapping allowlist (`automatic + factory_v1`) revalidated through existing dispatch; Jira machine actor internal interface only, repository/Jira queue/rate limits, old-delivery/reentry guards, withdrawal semantics, leased scheduler/reconciliation/restart recovery | `apps/control-plane/test/jira.test.ts` config/ADF/webhook/client boundaries; `tests/integration/jira-intake.test.ts` valid flow + Objective/bootstrap, signature/header/body/content-type/schema failures, spoof/stale/wrong project/type/actor/service-account loop, missing/oversized AC, transient/permanent failures, queue/rate bounds, withdrawals, reentry/old deliveries, concurrent/multi-server dedupe, reconciliation/restart, retention, no secret/content leaks |
| Jira outbox replay/duplicate/backward state, false In Review, loop, or unsafe/secret-bearing Jira writes | Transactional trigger-enqueued monotonic desired state/version; deterministic dedupe keys/payload hashes; newest state supersedes pending/stale operations; verified correlated publication receipt only for In Review; bounded metadata-only marker comments with read-before-create; current-state-before-retry, configured/unique transitions, no forced invalid transitions/status creation; bounded concurrency/leases/backoff/Retry-After/dead-letter/admin retry; service-account and automation-status loop exclusion; Jira outage does not mutate authoritative run/publication state; staged dry-run/disabled/enabled rollout and fail-closed production targets; payload cleanup retention | `packages/protocol` mapping unit tests; `apps/control-plane/test/jira-sync.test.ts` config/client/mapping/role tests; `tests/integration/jira-lifecycle.test.ts` full To Do→Ready→factory→verified PR→In Review, uncertain transition/comment retry, stale op superseding, Retry-After/permanent-vs-retry/dead-letter/admin retry, dry-run/disabled/restart recovery, withdrawal/cancel/checkpoint/keep-branch/failure/unverified/publication-failure negatives, service-account loops, secret/content scans; Playwright Jira UI/OAuth-role/admin-retry spec |
| Leaked secrets in logs/history/artifacts | Runner + control-plane redaction of configured values and patterns; bounded previews; encrypted checkpoint/session artifacts; no env streaming; redacted audit; no OIDC/session/cookie values in responses | Canary tests across event/tool/error/output/artifact paths, checkpoint encryption-at-rest test, log audit |
| Long waits / deadline / GitHub termination | Deadline below 6h with reserve, inactivity and awaiting-human timeouts, non-approval timeout, safe-boundary checkpoint at agent_settled, no auto-approve, destructive failure if unsafe | Deterministic deadline/timeout tests, active tool/dialog/unsettled cannot checkpoint, cleanup/no orphan tests |
| Backup corruption / credential rotation | Encrypted store key from external secrets, hash/size/version/repo verification on restore, atomic verified paired backup with private modes/manifest counts, single scheduled backup/retention jobs with failure alerts, disposable restore/rotation drill with isolated resources/integrations disabled, key rotation/revocation docs, host-only `0600` ops config, external-vault key-ring attestation; off-host copy encryption/SSH support ready but deferred local-only interim (BLOCKED) | Compose/config validation, restore/retention/rotation tests, Phase 4 drill evidence, and Phase 5 `docs/verification/phase-5.md` (verified generation/retention/audit row/append-only check, disposable restore counts/artifact decrypt/key rotation/cleanup, content-free alert capture, local-only owner exception) |

## Out of scope / residual risks to accept

- **Complete secret detection is not claimed.** Redaction is deterministic best-effort for configured
  values and common patterns; a model or malicious repository can encode secrets it learned or
  print unknown formats. Treat runner outputs/artifacts/checkpoint session data as sensitive private
  data protected by access control and encryption, not as safely publishable.
- **Allowed destinations can receive repository content.** Code in the sandbox can use its decoy to
  spend the selected model's quota and send prompts, and can make reads at any enabled registry.
  Review those destinations and leave registries disabled unless needed. Isolation depends on the
  host kernel, trusted workflow, runner bridge, proxy, provider and selected toolchain. A compromised
  upstream could transform secrets; the response filter handles known values, not arbitrary encodings.
  Resource exhaustion, prompt injection, and malicious changes in the writable checkout still require
  operator controls. Allowlist only trusted repositories/refs. The default local bridge runs with
  the developer's own permissions and normal Pi credentials.
- **In-flight state is never restored.** A checkpoint cannot capture an active tool, subagent, RPC
  command, or blocking dialog; those runs either wait/abort to a safe boundary or fail explicitly.
  A live runner process cannot be resumed.
- **No automatic side-effect replay.** Push/PR/merge/cleanup side effects are never auto-retried or
  replayed across resume; explicit fresh operator approval/action is required. Auto-merge remains
  unimplemented.
- **Single-node availability.** Containerized single-node control plane/PostgreSQL/artifact volume
  with backups/restore, not multi-instance HA or multi-region failover. A control-plane outage pauses
  operator supervision and relay reconnects while the Actions job continues within bounded outbox
  and offline/effect policies.
- **GitHub-hosted job lifetime** remains bounded by Actions limits; the runner enforces a shorter
  deadline with finalization reserve. A human wait beyond the deadline is checkpointed (if safe) or
  fails closed, not kept alive by suspending a process.
- **Factory approvals and publication remain separate from isolation.**
  `factory_v1` enforces structured decisions and verification evidence at lifecycle/finalization,
  but a trusted operator can still record an authorized verification exception, and agent/companion
  code can modify the sandboxed target. Plan 2 adds a fixed control-plane publisher using a separate
  Publisher App and persists independently verified PR receipts before `push_pr` can be treated as
  published; the publisher validates bundle ancestry/diff/tree without executing repository code,
  requires a branch-like base ref, and default-denies only `.github/workflows/**` (other sensitive
  paths need operator policy/manual handling). Control-plane/Publisher App credential compromise
  remains critical. Plan 3 adds signed Jira ingress/current-issue policy/durable work items and a
  capacity-aware scheduler that reuses the fixed dispatch/OIDC path. Plan 4 adds transactional
  outbox lifecycle sync with safe configured-status/transition writes, marker-deduplicated bounded
  comments, retry/dead-letter/admin retry, dry-run/staged rollout, and verified-receipt-only In
  Review; Jira issue text remains untrusted prompt data (prompt injection is not a sandbox), Jira
  service-account credentials now include mapped-project transition/comment rights so compromise or
  misconfiguration can alter mapped Jira workflows (configure exact targets/capabilities, restrict
  project/mapping scope, and rotate webhook/API credentials), reconciliation depends on bounded Jira
  Cloud API/changelog visibility, Jira workflows can change independently of configuration (missing/
  ambiguous transitions surface as dead letters requiring operator correction), and Jira outages
  delay but never alter authoritative run/publication state. An interrupted uncertain in-flight
  GitHub dispatch fails closed rather than auto-requeuing; outbound sync uses retained work-item/run
  linkage and verified publication receipts only, and Jira credentials never grant infrastructure
  selection, auto-merge, or Done transitions.
- **Local development/test mode** retains Phase 1/2 shared-token/loopback behavior for the existing
  local bridge and automated fixtures. Production configuration rejects shared tokens and insecure
  URLs; tests that use dev tokens explicitly run in non-production mode and are not a production
  deployment path.
- **GitHub App/OAuth live credentials** are deployment secrets; automated verification uses
  generated OIDC keys/JWKS and local GitHub API fixtures. Initial live acceptance was executed on
  2026-12-21 with a disposable private repository, temporary Cloudflare tunnel, and disposable
  GitHub OAuth/App credentials; it exposed GitHub's immutable-ID OIDC `sub` claim format, fixed in
  commit `6504002` and confirmed with a fresh live run. Production readiness Phases 1–5 then
  deployed and validated the persistent Hostinger VPS single-node deployment, selected
  Cloudflare Tunnel/`console-ingress` topology, hosted publication/Jira cutover, schedules,
  retention, restore drill, and monitoring. Disposable stack/tunnel/target-repo resources were
  removed; the owner reported disposing of GitHub App registrations `6417183`/`6366879` on
  2026-12-27 (owner-attested, not independently API-reverified by the agent), while production Apps
  `6418365`/`6330513` remain in use. See
  [production-readiness Phase 2](/verification/production-readiness-phase-2-vpc-release),
  [Phase 3](/verification/production-readiness-phase-3-hosted-publication),
  [Phase 4](/verification/production-readiness-phase-4-jira-rollout), and
  [Phase 5](/verification/phase-5).
