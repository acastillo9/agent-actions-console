# AGENTS.md

## Project shape

Browser console supervising `pi --mode rpc` with Superpowers. Phase 1 is the loopback-only local
bridge (in-memory replay, no auth). Phase 2 adds a private PostgreSQL-backed control plane, outbound
runner relay for `workflow_dispatch` GitHub Actions, durable history, and a run-oriented dashboard.
Phase 3 adds Superpowers workflow projections/evidence sources, a companion Pi extension for
reporting/approvals, safe artifact/task/review/test/diff dashboard views, and explicit
execution-mode/finish decisions. Phase 4 adds production hardening: GitHub OIDC runner identity,
GitHub OAuth operator sessions/roles, least-privilege GitHub App browser dispatch/cancel,
per-action authorization, append-only audit, centralized limits/redaction, content-free metrics,
30-day run/artifact + 365-day audit retention, encrypted local artifact storage, and safe-boundary
cross-run checkpoint/resume. Production is a containerized single-node deployment behind TLS;
non-production local/test mode keeps shared tokens for fixtures only (production fails closed).

- `packages/protocol/` — versioned browser commands/events (including `checkpoint`), relay frames
  (including session token/resume descriptor/control-plane run id/workflow ref+sha/runner policy),
  error codes, run-finalized/run-state/checkpoint/workflow/factory orchestration+policy contracts
  (`factory.ts`), limits. Contracts change here first.
- `packages/runner-bridge/` — Phase 1 Fastify HTTP/WS server (`src/server.ts`), `LocalRun`
  command/idempotency/replay/safe-boundary checkpoint aggregate (`src/run.ts`), remote client/
  OIDC auth/registration/outbox/runner (`src/remote/*`, `src/auth/oidc.ts`), checkpoint capture/
  restore (`src/checkpoint.ts`), lifecycle + bounded artifacts (`src/lifecycle.ts`,
  `src/artifacts.ts`), CLI (`src/cli.ts` → `dist/cli.js`), Pi-only layer (`src/pi/*`), and Phase 3
  Superpowers projector/parsers/artifact collector/read-only Git status
  (`src/superpowers/*`), and bounded committed publication candidate/bundle capture
  (`src/publication.ts`).
- `packages/pi-extension/` — companion Pi extension loaded alongside pinned Superpowers: phase/
  verification reporting tools, explicit approval dialogs, context injection (including
  compaction-surviving `factory_v1` reporting/approval expectations), finish/cleanup safety guard
  (`src/{index,reporting,approvals,context,validation,types}.ts`).
- `packages/protocol/` also exports `jira.ts` contracts (Jira receipt/work-item states, source
  refs, sync categories/outbox states, and the pure durable-state-to-Jira mapping policy).
- `apps/control-plane/` — Fastify control plane (`src/server.ts`), strict env config
  (`src/config.ts`), PostgreSQL migrations/repositories (`src/db`, `src/runs`, `src/events`,
  `src/commands`), GitHub OAuth/OIDC/App clients + session/role/audit/redaction/metrics
  (`src/auth/*`, `src/audit.ts`, `src/redaction.ts`, `src/metrics.ts`), dispatch service
  (`src/dispatch/*`), encrypted artifact store/checkpoints/retention (`src/artifacts/store.ts`,
  `src/checkpoints/*`, `src/retention.ts`), durable factory orchestration/bootstrap/approval/
  verification-exception service + repository (`src/orchestration/*`), signed Jira ingress/client/
  ADF/work-item repository/scheduler service + transactional outbox/lifecycle sync service
  (`src/jira/{client,service,outbox,sync,repository,webhook,adf}.ts`), and operator/runner relay
  sockets (`src/relay/*`).
- `apps/web/` — React + Vite UI: run list/detail (`src/pages`), GitHub/token login switch, admin
  `NewRun` (manual/legacy defaults with admin automatic/factory_v1 options), `CheckpointCard`,
  text-only `OrchestrationCard`, `JiraSyncCard` (desired/applied/outbox state, last transition,
  retryable/dead-letter errors, verified PR evidence, admin retry), `RolloutBadge`, Jira issue
  key/id filter, publication candidate preview/binding and verified-vs-reported receipt UI in
  `FinishCard`/`RunResult`, server-derived Jira source metadata in run list/detail,
  cancel/checkpoint controls, HTTP history client (`src/api/runs.ts`),
  WebSocket client `src/api/socket.ts`, reducer `src/state/run.ts`, sequencing
  `src/state/sequence.ts`, RunResult, Phase 3 workflow components, preserved local Phase 1 console,
  Playwright e2e in `e2e/`.
- `.github/workflows/superpowers-agent.yml`, `scripts/ci/install-agent-resources.sh` — trusted
  `workflow_dispatch` job (`contents: read`, `id-token: write`, no static runner token) and pinned
  Pi/Superpowers installer. `.github/workflows/{verify,ci,deploy}.yml` — read-only SHA-pinned full
  CI gate (`verify.yml` / `ci.yml` on PRs) and `production`-environment automatic VPS deploy/rollback
  (`deploy.yml` on `main` pushes + `workflow_dispatch`) over pinned OpenSSH to a forced-command key.
- `Dockerfile`, `docker-compose.yml`, `deploy/Caddyfile`,
  `deploy/docker-compose.proxy.example.yml`, `deploy/Caddyfile.ingress`,
  `deploy/cloudflare-tunnel.example.yml`, `deploy/env.production.example`,
  `deploy/ops.env.example`, `deploy/systemd/user/agent-actions-console-*.{service,timer}`,
  `scripts/ops/{backup,verify-backup,offhost-copy,offhost-fetch,scheduled-backup,scheduled-retention,monitor,alert,restore,restore-drill,install-user-units,deploy,deploy-trigger}.sh`
  and `scripts/ops/s3-sigv4.py`
  — reference containerized single-node deployment, direct-TLS and loopback console-ingress
  templates, env/ops templates, single backup/retention/monitor user timers (all with `OnFailure`),
  S3-compatible (R2/B2) and SSH encrypted off-host copy/fetch, content-free alerts + recovery,
  guarded restore, and disposable local/`--from-offhost` restore/key-rotation drill scripts. On the
  shared-proxy production host, base Compose Caddy is not started; use `--env-file .env.production`
  with both `-f docker-compose.yml -f docker-compose.proxy.yml` and explicit services. Phase 5
  evidence and cutover runbooks are in `docs/verification/phase-5.md` and
  `docs/deployment/backup-and-retention.md` (host `ops.env` cutover closes the two Phase 5 BLOCKED
  criteria).
- `tests/fixtures/` — executable fake Pi (`fake-pi.ts` with session JSONL + hostile/safe-boundary
  scenarios), disposable target repo, dialog extension, local fake GitHub API/JWKS/App server
  (`fake-github.ts`), control-plane/Phase 3 e2e fixtures (`fake-pi.ts` has `factory*` scenario
  tokens for gates/verification/finish variants; fake GitHub adds separate Publisher App keys,
  permission-scoped tokens, branch/PR state, transient failure injection; `fake-jira.ts` is a local
  signed-webhook/authenticated Jira API fixture). Publication tests use
  disposable Git/bare repositories, temporary PostgreSQL, and `tests/integration/publication.test.ts`;
  `tests/integration/jira-lifecycle.test.ts` covers Jira lifecycle sync/outbox/retry/dry-run/
  lifecycle negatives using fake Jira/GitHub and fake Pi; `tests/fixtures/e2e-jira.ts` is the
  Playwright Jira-linked run fixture on port 4320 with fake GitHub OAuth roles. `tests/integration/` tests real bridge,
  control-plane/runner, Phase 3 workflow, Phase 4 security/resume, `factory-bootstrap`, and
  `jira-intake` with PostgreSQL; `tests/static/` checks workflow security.
- `docs/` — VitePress documentation site (rooted at `docs/index.md`, with `.vitepress/` config/theme,
  `public/` assets, `guide/`, `console/`, `deployment/`, `reference/`, `development/` guides,
  `tests/docs/` browser smoke suite via root `playwright.docs.config.ts`) plus canonical
  `docs/threat-model.md`, `docs/architecture.md`, `docs/operations.md`,
  `docs/verification/phase-{1,2,3,4,5}.md`, `docs/verification/factory-bootstrap.md`,
  `docs/verification/secure-publication.md`, `docs/verification/jira-intake.md`,
  `docs/verification/jira-software-factory.md`, `docs/verification/terminal-outcome-consistency.md`,
  `docs/verification/publication-runtime-fixes.md`,
  `docs/verification/production-readiness-phase-{2,3,4}*.md` (confirmed owner decisions + threat
  boundaries, env/CLI/limits/workflow, acceptance evidence, residual risks, and historical
  live-acceptance runbooks), plus `docs/deployment/jira-setup.md` and sanitized ingress/proxy
  templates under `deploy/`.

## Setup and commands

- Use Node 22.23.1 (`.nvmrc`; >=22.19 required). Node 25 is outside Vitest 5's supported engines.
  pnpm 11.5.3 via corepack.
- `pnpm install`; once for e2e: `pnpm --filter @agent-actions-console/web exec playwright install chromium`.
- Full gate (no paid model calls, run in this order): `pnpm lint`, `pnpm typecheck`, `pnpm test`,
  `pnpm build`, `pnpm docs:test`, `pnpm test:integration`, `pnpm --filter
  @agent-actions-console/web test:e2e`.
  Focused gates also include `pnpm --filter control-plane test`, `pnpm --filter control-plane
  test:security`, `pnpm --filter runner-bridge test:remote`, `pnpm --filter runner-bridge
  test:security`, `pnpm --filter runner-bridge test:superpowers`, `pnpm --filter pi-extension test`,
  `pnpm test:integration -- security`, and `pnpm test:integration -- resume`. Control-plane/
  integration tests require reachable PostgreSQL (default `postgres://127.0.0.1:5432/postgres`,
  override `TEST_DATABASE_URL`) and permission to create/drop temporary databases; backup drill
  tests use `pg_dump`/`pg_restore`. There is no CI/pre-commit config, so run the gate yourself.
  `pnpm docs:test` builds VitePress and runs its Playwright smoke suite on port 4322 (no PostgreSQL
  or model calls).
- Focused runs:
  - Unit: `pnpm exec vitest run packages/runner-bridge/test/config.test.ts` (or `-t "name"`).
  - Control plane security: `pnpm --filter control-plane test:security`; runner security:
    `pnpm --filter runner-bridge test:security`.
  - Integration: `pnpm exec vitest run --config vitest.integration.config.ts
    tests/integration/security.test.ts` or `.../resume.test.ts`.
  - E2E: `pnpm build && pnpm --filter @agent-actions-console/web exec playwright test -g "pattern"`
    (ports 4317, 4318, and 4319 must be free; Phase 3 spec starts its own fixture on 4319).
  - Docs: `pnpm docs:dev` (127.0.0.1:4322), `pnpm docs:build`, `pnpm docs:preview`,
    `pnpm docs:test` (build + `playwright.docs.config.ts` preview suite + `playwright.docs-dev.config.ts`
    dev-server regression on port 4322), or `pnpm docs:test:dev` for the dev-server check alone.
- `pnpm test` covers `packages/**/test`, `apps/control-plane/test`, `tests/static`, and
  `apps/web/src/**/*.test.{ts,tsx}`. Integration runs with `pool: "forks"` and
  `fileParallelism: false` because it spawns processes and binds ephemeral loopback ports.
- Vitest and tsconfigs alias workspace packages to `src`, but the bridge CLI, `live:smoke`, and
  Playwright `webServer` load built `dist/` files. Run `pnpm build` (or `pnpm build:packages`)
  before manual bridge runs or direct Playwright runs; `test:e2e` already rebuilds the whole repo.
- `pnpm typecheck` runs `tsc -b` on protocol + runner-bridge + control-plane (emitting `dist/`),
  then `--noEmit` checks for `packages/pi-extension`, web, tests, and `docs/tsconfig.json`
  (VitePress config/theme, docs Playwright config/tests).
- `pnpm dev` builds packages, starts the bridge on `127.0.0.1:4310` against
  `tests/fixtures/target-repo` with the dialog extension, and Vite on strict port `127.0.0.1:5173`
  (proxies `/ws` and `/healthz`). The bridge dev script uses real `pi` (or `PI_BIN`), not fake Pi.
- Relative CLI paths (`--cwd`, `--extension`, `--pi-bin`, `--web-dir`) resolve from the CLI process
  cwd; with `pnpm --filter`, that cwd is the package directory. `--help` is authoritative for flags.

## Non-negotiable invariants

- Every browser command/event carries `protocolVersion: 1`; commands carry a unique `commandId` with
  idempotent replay; logged events have monotonic `sequence >= 1`. Connection-scoped
  `connection_state`/`replay_gap` use `sequence: 0` and never enter durable history or advance
  cursors. Control plane may send sequence-0 transient `command_ack`/`command_error` frames for
  pre-delivery rejections/resume/ping; never persist them. Run statuses include `checkpointed`.
- Phase 1 bridge remains loopback only: config rejects any host except `127.0.0.1`. The browser has
  no raw Pi RPC/shell access. Pi is spawned with fixed argv, `shell: false`, explicit `cwd` and
  `--session-dir` (never `--no-session`). Never route browser input into argv or a shell.
- Production control plane fails closed: reject shared Phase 2 tokens when
  `NODE_ENV=production`/`CONTROL_PLANE_ENV=production`, require HTTPS `PUBLIC_URL`, Secure cookies,
  GitHub OAuth/OIDC/App config, `GITHUB_WORKFLOW_REPOSITORY=owner/name=immutable_id` for the single
  central workflow/runner source, exact target `ALLOWED_REPOSITORIES=owner/name=immutable_id` (no
  wildcards), exact `ALLOWED_WORKFLOW_REFS`, fixed reviewed workflow file, brokered one-time
  target-scoped `contents:read` checkout grants (no App key/token in the workflow or Pi env), `SESSION_SECRET`,
  artifact store/key, and reject anonymous operator paths. Dev static tokens are local/test only
  and never public. OIDC/session/OAuth tokens never leak to logs, URLs, browser responses, event
  history, audit, or database plaintext; OIDC claims/JWKS/replay/attempt/repository binding and
  runner-session rotation/revocation are mandatory, one active runner writer per run attempt.
- Operator authorization is per action and per repository: viewer read; operator prompt/steer/
  follow-up/dialog/abort/shutdown; approver finish/security-sensitive approvals; admin dispatch/
  cancel/checkpoint/resume/audit/metrics/retention/ops; roles derive from current GitHub
  repository permission + explicit elevation lists with bounded permission cache, re-checked on
  every WS message. Origin/CSRF checks and OAuth state single-use/expiry/rotation are mandatory.
  Every privileged action/denial is audited without secrets; `audit_log` is append-only (trigger).
- Browser dispatch/cancel uses a least-privilege GitHub App (no broad PAT/browser token), fixed
  workflow/repo/ref, validated bounded inputs (reject shell/YAML/package/setup/fork/id mismatch),
  idempotency key + request hash at most-once dispatch, durable pending run before dispatch,
  correlation via `control_plane_run_id` + OIDC/repo metadata (never timing guesses), dispatch
  timeout finalization, and distinct authorized/audited cancellation vs RPC `abort`. Optional
  dispatch `startMode` (`manual` default/`automatic`) and `supervisionPolicy` (`legacy`
  default/`factory_v1`) are validated strict enums in the request hash and fixed workflow inputs;
  future Jira source identity is never trusted browser input. Never auto-merge.
- Automatic bootstrap is host-owned and only after runner correlation/registration: durable
  deterministic `start` then objective `prompt` commands (no prompt before start success/ready),
  explicit failed state without retry on rejection, unfinished-only redelivery on reconnect/restart,
  no bootstrap for manual/external/resume runs (`skipped_resume`), no objective replay on resume,
  and once-only pending answer. Durable `run_orchestration`/`run_approval_records`/
  `run_verification_exceptions` back run APIs/UI; structured approvals require observed answered
  dialogs with actor identity/role, and cancellation/decline/timeout/free text/agent text/artifacts/
  acknowledgements are never approval. `factory_v1` completion is enforced through one shared
  protocol policy function in runner lifecycle and control-plane finalization: bootstrap (when
  automatic), approved design/plan, completed execution/review evidence, no unresolved failed
  verification plus passing reported/observed verification or an explicit authorized recorded
  exception, and an explicit finish decision (non-publishing `keep_branch` allowed and retained as
  `finishOption`). Plan 2 adds candidate-bound one-shot `push_pr` approval and independent
  host/GitHub verification: `factory_v1` `push_pr` completes successfully only after a persisted
  verified publication receipt matching repository/base/branch/head/candidate/PR; unverified or
  PR-less results are not normal completion. Clean unmet shutdown is `failed/workflow_incomplete`;
  cancellation/checkpoint/provider/process/timeout outcomes stay distinct. Manual/legacy behavior
  remains default and unchanged.
- Run/prompt acceptance is not completion: only `agent_settled` ends active work. Sending `prompt`
  while streaming without explicit `streamingMode` fails `STREAMING_MODE_REQUIRED`. Remote
  completion/finalization waits for `agent_settled`, collects state/messages, writes redacted
  summary/events artifacts, emits `run_finalized`, waits durable ack, then exits. Deadlines are
  below six hours (default 325m under 330m job timeout) with inactivity and separate awaiting-human
  timeouts that never auto-approve; deadline triggers safe-boundary checkpoint/finalization.
- Secure hosted publication: publishing is disabled by default (`PUBLISHING_ENABLED=false`) and
  production fails closed without a complete separate Publisher App/allowlist/artifact-store config.
  Finish approval is candidate-bound to host-observed Git repository/base ref+SHA/feature branch/head
  SHA/candidate hash/request ID and consumed once; candidate changes after approval, non-approval,
  decline, cancellation, timeout, later non-approval, run cancellation, and checkpoint resume never
  reuse/unlock it. Hosted-mode agent `git push`/`gh pr create` stays blocked even after approval;
  UI finish capability and companion guard use the same host policy (local opt-in preserved).
  Runner uploads only a bounded committed feature-branch bundle through runner-session-authenticated
  bounded endpoints; bundle bytes live only in the encrypted artifact store. The fixed publisher
  validates bundle/base ancestry/diff/protected paths without running repository code/hooks,
  isolates Git config/home/argv (`shell:false`, no force/tags/delete/direct-base/arbitrary remote),
  persists PR number/URL independently verified via GitHub GET, and supports idempotent recovery
  after uncertain push/PR create/restart/runner disconnect. Reported PR evidence and verified
  receipts are never confused; receipt table/API is the only source for downstream Jira In Review.
  Temp directories/leases/concurrency/attempts are bounded and cleaned.
- Checkpoint only at an idle `agent_settled` safe boundary with no active tool/subagent/RPC
  command/blocking dialog/queue. Capture/restore uses bounded read-only Git + safe repo-relative
  paths (reject traversal/absolute/symlink/`.git`), stores private session/Git/untracked artifacts
  only in the encrypted control-plane artifact store, verifies repo/versions/model/hash/size/
  session JSONL, restores Git first and fails closed on conflicts/missing/existing paths, starts Pi
  with restored `--session` and verifies session/leaf/messages before prompts. Never restore
  in-flight state, auto-approve, auto-merge, discard uncommitted files, overwrite existing paths,
  or repeat prior push/PR side effects; optional pending answer is delivered at most once after
  verification; old runs are `checkpointed` with immutable history/lineage; live processes cannot
  resume. Local Phase 1 bridge has no checkpoint storage and fails cleanly.
- Jira Cloud intake (Plan 3) is feature-disabled by default (`JIRA_ENABLED=false`) and production
  fails closed when enabled with incomplete/insecure HTTPS site/webhook secret/service-account/API
  token/Ready status/acceptance field/limit/exact project-mapping config; mappings resolve to
  exact allowlisted repositories with immutable numeric ids + fixed base ref/model/execution mode
  and `automatic + factory_v1`, rejecting wildcards/duplicates/unknowns/arbitrary URLs/per-issue
  infrastructure. `POST /api/integrations/jira/webhook` uses bounded raw-body parsing + timing-safe
  SHA-256 HMAC (`X-Hub-Signature`) + bounded unique `X-Atlassian-Webhook-Identifier` + strict
  content-type/schema/site policy, persists durable receipts, and returns quickly. Issue payloads
  are data, never auth/infrastructure; authenticated service-account reads verify current site,
  immutable issue id/key, exact project mapping, allowed issue type, exact Ready status, latest
  authenticated Ready transition, and authorized source actor (service account ignored to prevent
  loops; optional actor allowlist; Jira workflow group restriction remains required). ADF/plain
  text is bounded without fetching media/attachments/links; required acceptance criteria are never
  silently truncated; fixed untrusted-content objective template rejects/ignores arbitrary
  repository/ref/model/workflow/package/shell/setup fields; prompts are JSONL data, never argv/shell.
  `work_items`/receipts enforce durable site+immutable-issue identity, one active work item/run per
  issue, one attempt per Ready transition, same-delivery/different-delivery retries reuse outcomes,
  old deliveries never create attempts, reentry needs newer transition/revision after terminal work
  (live run/available checkpoint returns existing linkage rather than auto-start/resume), and
  failure never auto-requeues. A bounded leased oldest-first scheduler reuses fixed
  DispatchService/App/OIDC pending-run-before-dispatch/`control_plane_run_id` correlation through a
  narrow internal Jira machine-actor interface (`jira:<site_key>`; never a generic production
  bearer principal or fake human admin), respecting repository active-run limits, global/project/
  repository queue bounds, GitHub limits, and a separate Jira hourly quota; capacity/rate/429/
  transient 5xx/network errors retry with bounded backoff/jitter; permanent validation/auth errors
  are terminal typed failures. Ready withdrawal before dispatch cancels queued/pending local work;
  after dispatch it is recorded (`withdrawn_after_dispatch_at`) but never silently cancels live work.
  Bounded Ready-JQL/active-item reconciliation and restart recovery recover missed events/queued
  work without duplicates; interrupted uncertain in-flight GitHub dispatches fail explicitly rather
  than auto-requeue. Workflow concurrency uses per-run validated `control_plane_run_id` with
  `github.run_id` fallback and `cancel-in-progress: false`; `DISPATCH_TIMEOUT_MS` (default 600000)
  covers only GitHub-dispatched runs missing a runner, never control-plane queued work. No outbound
  Jira writes/transitions in Plan 3; Plan 4 must use `work_items`/`JiraRepository`/`RunSourceRef`/
  `JiraClient`/verified `publication_receipts` for its transactional outbox. Audit (`jira:<site>`)
  and content-free metrics contain correlation/codes/counts only—no raw issue content, objective
  text, Jira credentials, or webhook secrets in audit/metrics/logs/unauthorized responses. Prompt
  injection is not a sandbox; Jira content remains untrusted prompt text.
- Jira lifecycle sync (Plan 4): migration 6 adds `jira_work_item_sync_states` and
  `jira_outbox_operations`; PostgreSQL triggers enqueue a single desired-state `state_sync`
  operation in the same transaction as causative `work_items`/`runs`/`run_orchestration`/
  `publication_*`/`work_items` updates (including repository-only transitions, not just broadcast
  events). Desired state is monotonic per work item (newer version supersedes pending stale ops;
  stale processing ops are superseded before writes), uses pure mapping policy mirrored in SQL:
  queued/dispatching -> Agent Queued, dispatched/runner/bootstrap/execution/review ->
  In Progress, waiting human/dialog/approval -> Waiting for Human, checkpointed -> Agent Paused,
  cancelled -> Cancelled, dispatch/bootstrap/policy/publication failure ->
  Agent Failed/configured blocked status, non-publishing keep_branch -> configured Completed (never
  PR/In Review), and only a correlated `publication_receipts` verified receipt (repository/run/
  branch/head/candidate match) may transition to In Review with the exact verified PR URL. Never
  auto-merge, mark Done/resolved, or transition from agent-reported/provisional completion.
  Safe writes resolve configured per-project target statuses/transition IDs or deterministic unique
  transition resolution, re-read current issue state before retry and treat already-desired status
  as success, never force invalid transitions/create statuses; bounded metadata-only comments use
  deterministic markers + read-before-create/stored IDs (no raw objective/output/logs/secrets),
  and external transition/comment IDs are audited. Worker uses bounded concurrency, leases,
  exponential backoff+jitter/Retry-After (bounded), retry ceilings/dead-letter visibility,
  startup recovery and per-work-item ordering without blocking unrelated issues; due to single
  site config, site outages/backoff/dead-letter stay visible through admin-only durable retry.
  Service-account transitions/comments never create/withdraw work (automation-managed target
  statuses are not treated as Ready withdrawal); Ready withdrawal before dispatch cancels queued
  work with at most one sync op, after dispatch records conflict without auto-cancel and terminal
  results remain authoritative. Staged controls: `JIRA_DRY_RUN=true` validates intake without work
  items/GitHub dispatch/Jira writes; `JIRA_SYNC_MODE=disabled|dry_run|enabled` (dry_run simulates
  outbox with no Jira calls and is visibly shown in `/api/session` rollout + UI badge); production
  fails closed when sync is enabled without complete targets/config; disabling intake drops no
  persisted outbox metadata and disabling sync never cancels active runs. Admin-only
  `POST /api/runs/:id/jira-sync/retry` re-queues the latest dead-letter operation using durable
  idempotency/audit without arbitrary payload editing. Run list/detail expose Jira linkage/work-item
  revision/sync state/last transition/sync error/verified PR evidence and lookup by issue key or
  immutable id; retention clears terminal outbox payloads after run retention while preserving
  dedupe key/payload hash/external linkage until work-item retention, and deletes sync state/outbox
  with old work items. Never call real Jira/GitHub during automated tests or live paid acceptance.
- Limits/redaction/retention: frames/events/commands/messages/dialogs/artifacts/checkpoints/
  operator+runner queues/rates/dispatch concurrency are bounded with explicit errors/scoped closes;
  central control-plane redaction of configured secret values/common patterns is deterministic on
  ingest and applied to persisted/broadcast/audit data (best-effort, never claimed complete secret
  detection, never a security boundary); never stream environments or secrets. Content-free
  metrics only. Retention deletes ended runs/checkpoints/artifacts after 30 days, processed Jira
  receipts after run retention, inactive Jira work items/closed dispatch requests after
  `WORK_ITEM_RETENTION_DAYS` (default 365, active preserved, minimal server-derived issue/
  transition/run/verified-publication linkage kept after raw run purge), and audit metadata after
  365 days (active runs excluded); backups/restore/key rotation are documented/drilled.
- Rendering safety: agent output is rendered as text only; ESLint rejects
  `dangerouslySetInnerHTML`/`innerHTML`. Do not add Markdown-to-HTML or raw HTML rendering. PR links
  render only for `https://` URLs. CheckpointCard renders pending questions/metadata as text and
  never raw session content.
- Keep command lanes separate: `dialog_response` uses its own serialized lane because a Pi
  extension `prompt` response can wait on the dialog response—merging lanes deadlocks. `abort` with
  `clearQueue` must send `clear_queue` before `abort`. Each new operator/Phase 1 WS connection
  buffers live broadcasts until its first `resume` is replayed; preserve contiguous, duplicate-free
  ordering. Never delete untracked files or force-clean worktrees; the trusted agent workflow
  remains read-only (`contents: read` + `id-token: write`, no agent-side push/PR/merge or write
  credentials). Only the separate fixed control-plane publisher (separate Publisher App with
  least-privilege repository-scoped `contents: write` + `pull_requests: write` installation tokens)
  may publish an exact deterministic feature ref and create/reuse one PR after an authorized human
  approves the exact committed candidate; auto-merge/PR approval/branch-protection changes remain
  forbidden.
- Tool arguments/results, errors, diagnostics, and run artifacts are bounded and best-effort
  redacted before logging/display/persistence/upload. Never print or commit credentials/secrets;
  workflow inputs/secrets must not be interpolated into run scripts. The trusted workflow uses
  only `contents: read` + `id-token: write` and no static runner token secret.

## Fixtures and testing quirks

- All automated tests use `tests/fixtures/fake-pi.ts` and disposable target repo copies, so they
  make no paid model calls. `fake-pi.ts` is directly executable (shebang + executable bit); its
  `FAKE_PI_*` env vars simulate startup failure/stderr/EOF/SIGTERM resistance/argv logging,
  scenarios include `dialog:*`, `open-tool` (in-flight subagent), `stubborn-abort` (unsettled),
  `phase3`, `factory*` (gates/verification/finish variants), and persisted session JSONL load/resume.
  `tests/fixtures/fake-github.ts` is a local fake GitHub OAuth/API/App/JWKS server for
  security/resume integration tests; OIDC/App keys are generated per test (never real credentials).
- Playwright starts the built Phase 1 bridge on `127.0.0.1:4317` with fake Pi, `apps/web/dist`, and
  `.local/e2e-sessions`, plus the control-plane/runner fixture on `127.0.0.1:4318` using PostgreSQL
  and the Jira lifecycle/UI fixture on `127.0.0.1:4320` with fake Jira/GitHub OAuth roles;
  `reuseExistingServer: false` requires those ports free (plus 4319 for the Phase 3 fixture, and
  docs use 4322) and Chromium installed. The e2e fixture creates/drops a temporary database using
  `E2E_ADMIN_DATABASE_URL`/`TEST_DATABASE_URL` or local default. Documentation tests use their own
  root `playwright.docs.config.ts`, preview the built VitePress site on `127.0.0.1:4322`, and need
  no PostgreSQL, GitHub credentials, or model calls. The dev regression uses
  `playwright.docs-dev.config.ts` with the real `docs:dev` server and asserts no uncaught client or
  console errors; it covers Mermaid/CommonJS prebundling under pnpm's strict dependency layout.
- Run security/integration commands with Node 22.23.1 (`nvm use`); in-process control-plane tests
  use short heartbeat intervals, so keep heartbeat intervals generous enough for test event-loop
  pauses when spawning fake Pi/git processes.
- `pnpm live:smoke` and `pnpm live:phase3` are opt-in and make paid model calls (Phase 3 requires a
  disposable private repo checkout via `LIVE3_TARGET_DIR` / optional `LIVE3_GH_REPO`; see
  `docs/verification/phase-3.md`). They require Pi CLI 1.10.0, local Pi provider auth, network, and
  the pinned Superpowers checkout; they write git-ignored `.local/live-evidence.{json,png}`
  (override with `LIVE_EVIDENCE_PATH`, `LIVE_SCREENSHOT_PATH`, `PI_BIN`). Never add either to the
  automated gate.

## Local runs and Superpowers

- Never point the bridge at a valuable repository. For manual runs, copy
  `tests/fixtures/target-repo/` to a temp dir outside this worktree (or `git init` inside the copy);
  otherwise Pi/Superpowers git operations can resolve to this console repo. Checkpoint capture also
  requires git origin matching the registration repository identity in remote/resume flows.
- Superpowers is loaded unchanged as a temporary Pi package: `./scripts/prepare-superpowers.sh`
  clones pinned commit `522986dabe61efd8bee711a6ffe30df679cf6195` (v7.1.0) into git-ignored
  `.local/checkouts/superpowers`, passed via `--extension`. Do not fork it or modify global Pi
  config; `--extension` also accepts pinned `npm:`/`git:` specs.
- Pi inherits local provider/model defaults unless `--provider`/`--model` are passed. Never commit
  credentials (`.env*`, `auth.json`, keys are git-ignored).

## Code conventions

- TypeScript is strict with `noUncheckedIndexedAccess` and `verbatimModuleSyntax`. Packages use
  `NodeNext`, so relative imports in `packages/**` need `.js` extensions; web/tests use `Bundler`.
- ESLint enforces type-only imports (`@typescript-eslint/consistent-type-imports`) and rejects
  unused vars unless prefixed with `_`. `import()` type annotations are forbidden; use type-only
  imports.
- Dependency versions are pinned exactly in manifests and `pnpm-lock.yaml`; add exact versions and
  keep the lockfile updated.
- Update `docs/architecture.md`/`docs/operations.md`/`docs/threat-model.md` when contracts, flags,
  env vars, workflow inputs, trust boundaries, deployment, retention, or auth roles change;
  `docs/verification/phase-{1,2,3,4,5}.md` and the Plan/readiness reports under
  `docs/verification/` record acceptance evidence and known limits.
