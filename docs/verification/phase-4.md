# Phase 4 Verification — Production Hardening, Authentication, and Resume

**Date:** 2026-12-20/21 (`2026-12-21` UTC live checks)
**Scope:** Phase 4 only (`Projects/side/pi-superpowers-actions-ui/phase-4-production-hardening.md`).
Preserves all Phase 1/2/3 behavior and shared browser command semantics; adds confirmed deployment/
allowlist/role/retention/resume decisions, GitHub OIDC runner identity, GitHub OAuth operator
sessions/roles, least-privilege GitHub App browser dispatch/cancel, per-action authorization,
append-only audit, centralized limits/redaction, content-free metrics, 30-day run/artifact +
365-day audit retention, encrypted local artifact storage, and safe-boundary cross-run
checkpoint/resume. Production is containerized single-node behind TLS; multi-instance HA remains
out of scope. Decisions and threat model are in [../threat-model.md](../threat-model.md).

## Confirmed decisions (recorded before infrastructure choices)

Recorded in [../threat-model.md](../threat-model.md) before implementation:

| Decision | Confirmed choice |
|---|---|
| Deployment | **Containerized single-node**: control-plane container behind Caddy TLS/WSS proxy, PostgreSQL 18.7 volume/private network, encrypted local artifact volume; no HA. |
| Artifact storage | **Encrypted local artifact store**: AES-256-GCM local volume + PostgreSQL metadata, key ring rotation, backup/restore with database. |
| Repository allowlist | **Configurable exact allowlist plus central workflow repository, fail-closed**: `GITHUB_WORKFLOW_REPOSITORY=owner/name=immutable_id` hosts the reviewed workflow/runner; exact target `ALLOWED_REPOSITORIES=owner/name=immutable_id` (no wildcards; empty denies), exact central `ALLOWED_WORKFLOW_REFS`; one-time brokered target checkout. Central OIDC cannot skip pending-run/nonce/grant checks for cross-repository targets. |
| Roles | **GitHub permission + explicit approver/admin lists**: read/triage viewer; write/maintain operator; explicit approver or repo admin approver; explicit admin or repo admin admin; explicit elevations still require current repository access; permission cache bounded and re-checked per WS message. |
| Retention | **30-day runs/artifacts, 365-day audit**: ended runs/events/commands/checkpoints/artifact blobs vs append-only security audit metadata; scheduled maintenance cleanup; active runs excluded. |
| Cross-run resume | **Required at safe boundaries**: only at idle `agent_settled` boundary with no active tool/subagent/RPC command/blocking dialog; old run `checkpointed`; encrypted checkpoint; fresh resume workflow restores Git/session, verifies repository/versions/hashes/session/leaf/messages, delivers optional settled answer once; never restores in-flight state, auto-approves/merges, discards uncommitted files, or repeats prior push/PR side effects; immutable lineage. |

## Environment and pinned versions

| Item | Value used for automated/local acceptance |
|---|---|
| Platform | macOS arm64 (local developer machine) |
| Node.js | `v22.23.1` (`.nvmrc`; requires >= 22.19) |
| pnpm | `11.5.3` (via corepack; `pnpm-lock.yaml`) |
| PostgreSQL | `18.7` (local service; tests create/drop temporary DBs; `pg_dump`/`pg_restore` 18.7 for backup drill) |
| Pi CLI | `1.10.0` (local pinned install; contract test + live smoke/Phase 3 live) |
| Superpowers | `7.1.0`, commit `522986dabe61efd8bee711a6ffe30df679cf6195` (unchanged, loaded alongside companion) |
| Test runtime | `tests/fixtures/fake-pi.ts` (session JSONL, hostile/safe-boundary scenarios) + disposable target repo + local `tests/fixtures/fake-github.ts` OAuth/API/App/JWKS server + generated RSA keys; no paid model calls in automated tests |
| TypeScript / React / Vite | `5.9.3` / `19.3.1` / `8.4.4` |
| Fastify / `@fastify/websocket` / `@fastify/static` | `5.12.10` / `11.3.8` / `11.0.0` |
| `ws` / Zod / `pg` | `8.23.4` / `4.6.7` / `8.16.3` |
| Vitest / Playwright / ESLint | `5.1.2` / `1.66.1` / `9.39.5` |
| Production reference images | Node `22.23.1-bookworm-slim`, PostgreSQL `18.7`, Caddy `2.10.2-alpine`; validated on 2026-12-21 with Docker Engine 29.2.0 via Colima and Docker Compose 5.8.1 (macOS arm64/Linux containers) |

No dependency versions were added or changed; `pnpm audit --prod` reported 0 vulnerabilities across
97 production dependencies (1 optional dependency).

## Automated verification gate

Run from the repository root with Node `v22.23.1` on 2026-12-20/21. No automated command made a paid
model call. PostgreSQL was reachable at `postgres://127.0.0.1:5432/postgres`; tests used temporary
databases and dropped them afterward. Playwright requires ports 4317, 4318, and 4319 free.
Under heavy host load the post-fix unit suite was verified with
`pnpm exec vitest run --maxWorkers=2` (same 57 files / 267 passed + 1 skipped); load-sensitive
test deadlines/heartbeats were given explicit margins without changing production behavior.

| Command | Result | Summary |
|---|---|---|
| `pnpm lint` | PASS | ESLint flat config, 0 errors/warnings (includes no-raw-HTML bans) |
| `pnpm typecheck` | PASS | protocol + runner-bridge + control-plane build; pi-extension/web/tests `--noEmit` |
| `pnpm test` | PASS | 57 files, **267 passed, 1 skipped** (includes immutable-ID OIDC subject compatibility + runner 401 retry test; no-Pi fallback skipped) |
| `pnpm build` | PASS | `tsc -b` packages; Vite build 148 modules |
| `pnpm test:integration` | PASS | 5 files, **20 passed** (Phase 1 bridge, Phase 2 control plane/runner, Phase 3 workflow, Phase 4 security, Phase 4 resume) |
| `pnpm --filter @agent-actions-console/web test:e2e` | PASS | rebuild + Playwright **3 passed** (Phase 1, Phase 2, Phase 3 specs) |
| `pnpm --filter control-plane test` | PASS | 7 files, **39 passed** (includes real PostgreSQL + 3 security files/13 tests) |
| `pnpm --filter control-plane test:security` | PASS | 3 files, **13 passed** |
| `pnpm --filter runner-bridge test:remote` | PASS | 5 files, **22 passed** (includes 401 auth refresh/reconnect) |
| `pnpm --filter runner-bridge test:superpowers` | PASS | 6 files, **33 passed** |
| `pnpm --filter runner-bridge test:security` | PASS | 6 files, **28 passed** |
| `pnpm --filter pi-extension test` | PASS | 5 files, **21 passed, 1 skipped** (pinned Pi contract ran; fallback skipped) |
| `pnpm test:integration -- security` | PASS | 5 files, **20 passed** (Vitest executed the full integration suite including security) |
| `pnpm test:integration -- resume` | PASS | 5 files, **20 passed** (Vitest executed the full integration suite including resume) |
| `pnpm audit --prod --json` | PASS | 0 advisories; 97 prod + 1 optional dependency |
| `node apps/control-plane/dist/cli.js --retention-cleanup` | PASS | Invoked against a disposable migrated PostgreSQL 18.7 database + artifact dir; printed zero-count JSON (`deletedRuns/Checkpoints/ArtifactFiles/AuditRecords` all 0), wrote one system `retention_cleanup` success audit row, exited 0 |

### New Phase 4 test suites

- **Control-plane security** (`apps/control-plane/test/security/`, 3 files / 13 tests):
  - `config.test.ts`: production accepts complete config without shared tokens; rejects shared
    tokens (env/input), HTTP `PUBLIC_URL`, missing session secret/OAuth/OIDC/App config, insecure
    cookies, empty/wildcard/missing-id repository allowlist, empty/wildcard workflow refs, missing
    artifact store/key, invalid key/App config, cross-origin redirect, and shared-token env vars;
    `describeConfig` leaks no secrets/DB URL; non-production dev-token mode/key rotation parsing
    preserved; exact repo/ref fail-closed parsing.
  - `oidc.test.ts`: generated-key JWKS verification + cache; accepts legacy and GitHub immutable-ID
    (`repo:owner@ownerId/name@repoId:ref:...`) subject formats, rejecting mismatched owner/repo
    IDs, ref suffix, and every other claim substitution (issuer, audience, repository not
    allowlisted, repository_id, owner, event, ref, workflow_ref, job_workflow_ref, expired,
    not-before, future-issued), bad signature/alg/token; binds
    repository/id/run/attempt/workflow ref+SHA to registration (repository A token cannot register
    B, bare run id not trusted); hashed `jti`/token replay single-use + expiry prune; hashed
    short-lived bound runner sessions with expiry/revocation grace; encrypted OAuth token storage,
    session expiry/revocation, single-use OAuth state; permission/role mapping including explicit
    lists only with access, repository id mismatch denial, bounded cache access-removal denial,
    finish/security-sensitive approval command classification and viewer/operator/approver/admin
    capability matrix.
  - `storage-audit.test.ts`: encrypted artifact store AES-256-GCM at rest (no plaintext),
    authenticated tamper rejection, wrong key rejection, key-ring rotation read/write, safe
    storage keys/traversal rejection, deletion; central redaction of configured secrets and common
    token/JWT/bearer/cookie/runner-session patterns; append-only audit trigger rejects UPDATE/DELETE;
    retention purge older audit rows and re-enables the append-only trigger.
- **Runner security** (`packages/runner-bridge/test/security/`, 6 files / 28 tests):
  - `redaction-oidc.test.ts`: runner-side redaction canaries across assistant/tool/error paths
    (env secrets, GitHub/OpenAI tokens, bearer/cookie, runner session, JWT, private key) and
    bounded truncation; GitHub OIDC token request uses configured audience query + request token
    only in Authorization header, rejects insecure URLs/missing config/invalid response, never
    echoes request token; static OIDC provider.
  - `checkpoint.test.ts`: clean Git/session round trip with hash/size/session verification; dirty
    repo round trip preserving committed changes, tracked working diff, binary + text untracked
    files without overwriting/mutating source; fails closed on untracked symlink, oversized files,
    missing session, wrong repository remote/identity, incompatible bridge/Pi/version/model/mode,
    corrupt/missing artifacts, malicious untracked traversal path, dirty/existing workspace,
    malformed session JSONL, unsafe branch/session filename metadata.
  - `checkpoint-runtime.test.ts`: LocalRun checkpoint command succeeds only at idle
    `agent_settled` boundary and emits `checkpoint_created`/ack/callback order; refuses while an
    in-flight subagent tool, blocking dialog, or unsettled stubborn agent is active (exact unsafe
    reasons, no upload/event); refuses not-started/missing storage; deadline checkpoints
    idle/streaming runs and finalizes `checkpointed` before exit; deadline with blocking dialog
    fails `checkpoint_unsafe_boundary` without upload; awaiting-human timeout fails without
    auto-approval; cross-run restore with fake Pi `--session` verifies session/leaf/messages,
    delivers pending answer once, duplicate start does not redeliver, preserves untracked file and
    remote identity, no finish approval/PR/run_finalized side effects; corrupt resume artifacts
    fail `RESUME_FAILED`/`resume_failed` before Pi start.
  - `redaction-oidc.test.ts`, `checkpoint.test.ts`, `checkpoint-runtime.test.ts` plus existing
    Security files for OIDC/remote/reconnect regressions (6 files total); remote client tests also
    cover one-time fresh-auth refresh on 401 and reconnect with the new token.

- **Integration security** (`tests/integration/security.test.ts`, 9 tests):
  1. Production OAuth start/callback state cookie/one-time state/replay denial, session cookie
     flags, hashed session/encrypted OAuth token in DB, no token leaks, production token login/bearer
     disabled, CSRF Origin/query-token rejection, viewer read-only/cross-repository HTTP+WS
     denial/denied audit without prompt text, operator prompt/dialog allowed audit, approver-only
     finish dialog audit (actor/admin credentials absent), approver dispatch denial, session
     rotation revoking old cookie, logout revocation/clear cookie, removed repository access denied
     after cache bound on HTTP and already-open WebSocket (`FORBIDDEN` + close 1008), admin
     `canDispatch`, server-side session expiry/expired OAuth state rejection.
  2. OIDC claim substitution handshake rejection (audience/expiry/issuer/event/ref/workflow_ref/
     unknown repository/bad signature/not-JWT), repository A token cannot register B, rejected
     registration does not consume token, valid OIDC registration returns non-leaked session token,
     token replay rejection, mismatched attempt/run-id claims rejected, session reconnect with
     rotation (old token 401), session binding prevents cross-run registration, fresh OIDC cannot
     take over active writer (`RUN_ALREADY_CONNECTED`), finalization revokes sessions with grace and
     rejects session/OIDC late reconnect (`RUN_ALREADY_FINISHED`), full DB/event/audit scan contains
     no raw OIDC/session tokens.
  3. Least-privilege App dispatch validation (missing/extra/malicious fields, disallowed repo/model/
     ref/NUL/pending-answer-without-resume, approver 403, fork rejection, repository-id mismatch,
     no dispatch on rejects), valid dispatch 202 queued/pending record/GitHub App JWT verified/
     installation token (not OAuth token) used/fixed workflow name+ref/inputs including
     `control_plane_run_id`, idempotent same-key replay at most once, same-key different-body 409,
     concurrent same-key two requests dispatch once, correlation with fresh runner via
     controlPlaneRunId+OIDC, wrong identity cannot bind pending run, missing runner dispatch timeout
     `failed/dispatch_timeout` + system audit, operator cancel 403/admin GitHub cancel 202 +
     audit mechanism `github_actions_cancel_api`, operator RPC abort arrives at runner without
     calling GitHub cancel + audit actor operator, queued local pending cancel
     `cancelled_before_dispatch` without GitHub cancel API, GitHub cancel failure 502 audited with
     `cancelRequestedAt` unset, dispatch API failure 502 `DISPATCH_FAILED` marks pending run
     `failed/dispatch_failed`.
  4. Separate dispatch limit test: per-user dispatch rate limit 429 `DISPATCH_RATE_LIMITED` and
     repository active-run concurrency limit 429 `TOO_MANY_ACTIVE_RUNS` in fresh harnesses.
  5. Central control-plane redaction canaries across assistant/tool/error/run_finalized paths
     (session secret, GitHub/OpenAI tokens, bearer, JWT) absent from persisted events, API history,
     broadcast frames, and audit; retention cleanup deletes old ended run/events/checkpoint/artifact
     blob/old audit, preserves active run/recent rows, writes system retention audit.
  6. Flooding/limits isolation: operator message flood rate-limits/closes without breaking
     health/other run; per-run event limit rejects 6th event `OVERLOADED` fatal while first five
     persisted; runner frame flood gets fatal `OVERLOADED` scoped close; other run remains
     functional. Optional dispatch `inactivityTimeoutMs` bounds are validated (out-of-range 400;
     valid value passed as `inactivity_timeout_ms` workflow input); content-free `/api/metrics`
     (JSON + Prometheus) and `/api/audit` require auth/admin, return event counters/gauges/durations
     and audit records without event/prompt/token content.
  7. Intended single-node concurrency/load: 6 concurrent runs × 40 events (240 durable events)
     across independent runners/operators; exact ordered HTTP history and broadcast sequences;
     heap delta asserted <256 MiB; elapsed <15 s; repeated operator disconnect/resume replays exactly
     the 5 missing events contiguous/duplicate-free; cross-run event payload rejected
     `INVALID_REGISTRATION`.
  8. Backup/restore + key rotation + credential revocation drills (see drill evidence below).

- **Integration resume** (`tests/integration/resume.test.ts`, 2 tests):
  1. Real control plane + PostgreSQL + outbound remote runner + fake Pi:
     idle `agent_settled` run → admin checkpoint command → checkpoint artifact uploaded encrypted
     (`AAC1`, no plaintext session/message), old run finalized `checkpointed`/result checkpointed
     with no branch/PR; old run exits 0. Browser resume dispatch creates pending new run with
     resume source/checkpoint ids and one App dispatch request (target_ref=base SHA, objective/model/
     mode/source run/control-plane run id); fresh clone workspace runner correlates via
     control_plane_run_id; `start` restores untracked file/Git/session, verifies session/leaf/
     messages, emits `checkpoint_restored` with `pendingAnswerDelivered:true`, delivers pending
     answer exactly once, duplicate start does not redeliver, launches Pi with restored
     `--session <restored file>`; old run history sequence/events count immutable, old checkpoint
     status `restored`, new checkpoint lineage `[sourceRunId]`, new run result checkpointed/no
     pullRequest, no finish approval/PR events, still only one workflow dispatch, runners exit 0.
  2. End-to-end deadline: fresh remote runner with deadline triggers `checkpointed`/
     `checkpoint_deadline` + `checkpoint_created` before exit 0; separate awaiting-human timeout
     with pending confirm dialog finalizes `failed/awaiting_human_timeout`, no dialog_response
     command ack/approval events, exits 1 without auto-approval.

### Existing Phase 1/2/3 preservation

All Phase 1 bridge unit/integration/e2e tests, Phase 2 control-plane/remote/reconnect/replay/
timeout/cancel tests, Phase 3 companion/projector/artifact/dashboard/e2e tests, static workflow
security checks, and Pi 1.10.0 contract test pass unchanged in behavior (assertions updated only
for migration 2 tables, production `checkpointed` status, and Phase 4 workflow OIDC/input changes).
`tests/static/workflow.test.ts` now verifies `contents: read` + `id-token: write` only, no static
`CONTROL_PLANE_RUNNER_TOKEN`, no input/secret interpolation in run scripts, pinned actions/
installer, bounded 7-day artifact upload, and no automatic push/PR.

## Drill evidence (disposable local environment)

- **Backup/restore drill** (in `tests/integration/security.test.ts`):
  - `pg_dump -Fc` of a temporary PostgreSQL 18.7 database containing a run, events, audit rows, and
    checkpoint metadata + copy of the encrypted artifact directory; `pg_restore` into a fresh
    disposable database, then verified restored run id, two events, audit rows, and decryption of
    the encrypted checkpoint artifact from the copied artifact tree with the original key.
  - Temporary restored database dropped; test database/artifact temp dirs removed by fixtures.
- **Encryption key rotation drill** (same test + unit): new active key + old previous key reads old
  encrypted blob; new writes use new key; new-key-only store decrypts new write; old-key-only store
  rejects new write (`key id is not configured`); tampered ciphertext fails authentication.
- **Credential revocation/rotation semantics** (same test + auth tests): revoking operator session
  makes token invalid; revoking bound runner session sets `revoked_at`/grace and rejects reuse;
  OIDC replay/session rotation/old session 401/finalization revocation validated with real
  PostgreSQL + WebSocket relay; OAuth state single-use/expiry/rotation/logout validated.
- **Retention drill:** old ended run/events/checkpoint row/artifact file/audit row deleted; active
  run + recent rows retained; append-only audit trigger still rejects delete after maintenance;
  retention summary audit recorded. The compiled CLI `--retention-cleanup` path was also invoked
  separately against a disposable migrated PostgreSQL database with an artifact directory: it
  emitted valid zero-count JSON, inserted a system `retention_cleanup` success audit row, and
  exited 0; the disposable database was dropped afterward.
- **Load/flood drills:** 6 concurrent runs × 40 events bounded-memory/ordered-replay test passed;
  operator message/runner frame/per-run event floods isolated; slow-operator close 1013, oversized
  events rejected, existing offline/heartbeat/rate tests pass.
- **Deployment validation:** reference Compose/Caddy/env files written and `docker-compose.yml` +
  `.github/workflows/superpowers-agent.yml` YAML parsed successfully; `scripts/ops/*.sh` and CI
  shell scripts passed `bash -n`. On 2026-12-21 the production image was built and the
  Docker/Compose/Caddy/PostgreSQL stack was exercised live (see Production live acceptance below).
  Production-equivalent config fail-closed validation and local PostgreSQL migrations were also
  executed by tests.

## Live acceptance checks (opt-in, paid model calls, not in automated gate)

### Local real-Pi live smoke — PASS (2026-12-21 UTC)

Evidence: `.local/phase4-live-smoke-evidence.json`, `.local/phase4-live-smoke-evidence.png`,
console log `.local/phase4-live-smoke.log` (git-ignored). Environment: macOS arm64, Node
`v22.23.1`, real Pi `1.10.0`, pinned Superpowers `7.1.0` commit
`522986dabe61efd8bee711a6ffe30df679cf6195`, local provider auth (`opencode-go` defaults),
loopback Phase 1 bridge with real browser UI and temporary disposable target copy. Window
`2026-12-21T04:19:01.087Z`–`2026-12-21T04:20:25.400Z` (~84s). Steps **8/8 passed**:

1. Open browser/start real Pi (744ms, Pi PID 15801).
2. Real Superpowers brainstorming asks requirements questions (27,676ms, files unchanged).
3. Browser answer reaches Pi (13,588ms, user message visible, answer referenced).
4. Real confirm/select extension dialogs through browser (267ms).
5. Steer + queued follow-up preserve ordering (16,688ms, `STEERED` before `FOLLOWED`).
6. Refresh during streaming keeps history with 0 duplicate prompts (220ms).
7. Abort active run keeps Pi bridge usable (23,194ms, stopped/Pi alive/post-abort `OK`).
8. Shutdown leaves no Pi child process (224ms, disconnected/Pi exited).

### Phase 3 local design-to-PR live acceptance against disposable private repo — PASS (2026-12-21 UTC)

Evidence: `.local/phase4-live-phase3-evidence.json`, `.local/phase4-live-phase3-evidence.png`,
console log `.local/phase4-live-phase3.log` (git-ignored). Environment: macOS arm64, Node `v22.23.1`,
real Pi `1.10.0`, pinned Superpowers `7.1.0` commit `522986dabe61efd8bee711a6ffe30df679cf6195`,
companion extension, local Phase 1 loopback bridge with explicit `finishPublishEnabled` opt-in
(disposable private repo checkout) and local authenticated `gh`. Window
`2026-12-21T04:24:39.134Z`–`2026-12-21T04:31:29.623Z` (~407.5s). Repository/PR verification:
private disposable `acastillo9/aac-phase4-live-1797827058` (initial main commit
`a33c25817bcd5ebbd7bb4bfe75b5a869ebca0dbd`) had **one** open PR #1 from `feature/greet-cli` to `main`
with `mergeCommit: null`, main unchanged, working tree clean, branch commit
`17b59ac2ce901660f75c3f4a48d98e81d173a8a`; PR files were `greet.mjs`, `greet.test.mjs`,
`package.json`, approved design and plan docs. No credential patterns were found in checked-out
files; no merge occurred. Live flow: 3 clarifying questions answered through the browser; design
revise then approval (`Revise design before planning` → `Approve revised design and proceed to
plan`), plan approval (`Approve plan and execute inline`), finish approval
(`Push branch and create pull request`); reload during streaming (75ms, objective prompt count 1,
history restored); 6 artifacts discovered; no page errors; local bridge shutdown closed bridge/Pi in
253ms with Pi exited. The disposable private GitHub repository and temporary target clone were
deleted after inspection; git-ignored local evidence remains only for operator inspection.

### Production GitHub App/OAuth/OIDC live deployment — EXECUTED (disposable, 2026-12-21)

- **Environment:** Docker Engine 29.2.0 via Colima on macOS arm64, Docker Compose 5.8.1, built
  production image (Node 22.23.1-bookworm-slim), PostgreSQL 18.7, Caddy 2.10.2-alpine; production
  fail-closed config (`NODE_ENV=production`) with exact repository allowlist, encrypted artifact
  store/key, OAuth/App/OIDC settings, non-root/read-only/cap-drop control-plane container and
  private artifact volume.
- **Public ingress:** ports 80/443 were not internet-reachable, so a temporary named Cloudflare
  tunnel (`cloudflared 2026.11.2`) routed a temporary HTTPS hostname to Caddy over localhost HTTPS
  using `tls internal` and origin SNI/`noTLSVerify`; Cloudflare terminated public TLS. Caddy still
  enforced security headers/reverse proxy; the control-plane port was never publicly published.
  The tunnel and DNS record were removed after acceptance.
- **Browser auth:** real GitHub OAuth App login/callback/token exchange succeeded. An initially
  mis-pasted 40-hex client secret in `GITHUB_OAUTH_CLIENT_ID` produced a GitHub 404; corrected to
  the OAuth App Client ID with callback `https://<tunnel-host>/api/auth/github/callback` and scope
  `read:user repo`, after which admin login and dashboard access worked.
- **Browser dispatch:** the least-privilege GitHub App dispatched the fixed `workflow_dispatch`
  workflow to disposable private repo `acastillo9/aac-phase4-prod-20261221-120007` (repository id
  `1505945807`), creating GitHub Actions run `50861904955`; the control plane recorded the pending
  dispatch and audit events and correlated via `control_plane_run_id`.
- **OIDC finding + fix:** the live runner token carried GitHub's immutable-ID subject claim
  `repo:acastillo9@12093565/aac-phase4-prod-20261221-120007@1505945807:ref:refs/heads/main`.
  The initial verifier accepted only legacy `repo:owner/name:ref:...`, rejecting the handshake
  with HTTP 401; the runner's 401 retry timer was also `unref()`'d, causing the workflow bridge
  step to exit silently and the run to hit `dispatch_timeout`. Fixed in commit `6504002`
  (accept both legacy and immutable-ID subject forms with owner/repo/id/ref validation; keep the
  auth retry timer referenced), added regression tests, rebuilt the control-plane image, updated
  the disposable repo to `6504002`, and re-tested a fresh live run after rebuild; operator
  confirmed the OIDC runner path was correct. The temporary debug OIDC workflow was removed.
- **Live backup:** `scripts/ops/backup.sh` ran against the Compose stack and produced
  `.local/backups/20261221T181151Z/{database.dump,artifacts.tgz,manifest.txt}` (mode 600; local
  backup remains git-ignored).
- **Cleanup / limits:** the disposable target repo, Cloudflare tunnel/DNS, Docker stack/volumes,
  and local `.env*` files were removed after acceptance; raw live run transcript was not retained
  in-repo. The automated gate/drills below remain reproducible evidence for backup/restore, key
  rotation, retention, limits, checkpoint/resume, and session revocation. Disposable OAuth/App
  credentials must not be reused; production deployments must configure and protect their own
  persistent credentials. Post-Phase-4 update (2026-12-27): disposable GitHub App registrations
  `6417183`/`6366879` were reported deleted by the owner on 2026-12-27 (owner-attested, not
  independently API-reverified by the agent); production Apps `6418365` and `6330513` remain in
  use. Persistent Hostinger VPS deployment acceptance and production cutover were completed in
  Production Readiness Phases 2–5 (see `docs/verification/production-readiness-phase-2-vpc-release.md`
  through `production-readiness-phase-4-jira-rollout.md` and `phase-5.md`).

## Exit criteria status

| Criterion | Status / evidence |
|---|---|
| No shared Phase 2 token or anonymous operator path remains in production | **Verified** production config fail-closed (rejects shared tokens/TLS-missing/missing auth), production token login 403/bearer 401, GitHub OAuth sessions/roles/cross-repo/removal/CSRF/rotation/logout tests. Dev-token mode is non-production local/test only. |
| Every privileged action is authenticated, authorized, and audited | **Verified** per-role/per-repo command authorization (viewer/operator/approver/admin, finish/security-sensitive approval requires approver), WS per-message re-check, dispatch/cancel/resume/checkpoint admin gating, append-only audit actor/action/target/result/correlation without secrets, approval audit actor. |
| Browser dispatch is fixed, validated, idempotent, and correctly correlated | **Verified** strict schema/allowlist/fork/id/model/ref validation, App JWT + installation token + fixed workflow/ref/inputs, at-most-once same/concurrent idempotency, pending run before dispatch + control_plane_run_id/OIDC correlation, missing-runner timeout, dispatch failure state. |
| Limits, retention, redaction, logs, backup, cancellation are tested/documented | **Verified** flooding/rate/queue/event/size limits, central + runner redaction canaries (best-effort limitation documented), 30d/365d retention + encrypted artifact deletion, content-free metrics, backup/restore/key-rotation/session-revocation drills, distinct audited GitHub/local pending cancel vs RPC abort. |
| Long sessions resume at safe boundaries or are explicitly bounded to one live job with warnings | **Verified** safe-boundary-only capture, refusal of active tool/dialog/unsettled agent, deadline checkpoint/finalization below 6h, encrypted checkpoint storage, fresh resume workflow Git/session restore + verification + once-only answer + immutable lineage + no repeated side effects; live process cannot resume. |
| Drills pass and residual risks are accepted by owner | **Automated/drill checks pass**; owner decisions recorded in threat-model; disposable production live acceptance completed on 2026-12-21 including OIDC immutable-subject fix `6504002`. Residual risks: redaction best-effort, single-node HA out of scope, untrusted repo code out of scope, persistent production acceptance/ops to be recorded by owner for target deployment. |
| Global acceptance passes without Actions as interaction UI | **Verified** automated + live local smoke/Phase 3 + disposable production Docker/OAuth/App/OIDC acceptance (temporary Cloudflare tunnel); persistent target-environment rollout remains operational. |

## Residual risks and limitations

- Redaction is best-effort (configured secret values + common patterns) and is not complete secret
  detection; model/repository outputs/session/checkpoint data must be treated as sensitive private
  data protected by access control/encryption.
- The system does not make arbitrary untrusted repository or pull-request code safe to run with
  model credentials; only trusted allowlisted repositories/refs should be configured. Checkpoint/
  restore never executes artifact content and fails closed on conflicts/corruption/mismatches, but
  Pi/extensions run with job OS permissions inside the trusted repo.
- Live production GitHub OAuth/OIDC/App deployment and Docker Compose runtime were validated on a
  disposable deployment (temporary Cloudflare tunnel, disposable GitHub repo/credentials,
  2026-12-21; OIDC immutable-subject fix in `6504002`). Disposable stack/tunnel/repo resources were
  removed afterward and the raw live run transcript was not committed. Post-Phase-4 status:
  persistent Hostinger VPS production deployment acceptance was completed in Production Readiness
  Phases 2–4, and live backup/restore/key-rotation/scheduled retention operations were validated in
  Phase 5 (`docs/verification/phase-5.md`); disposable GitHub App registration deletion
  `6417183`/`6366879` is owner-attested (2026-12-27, not independently API-reverified).
- Single-node control plane/PostgreSQL/artifact volume with documented backups/restore and key
  rotation; no multi-instance HA or multi-region failover. Phase 5 now provides single monitored
  backup/retention timers and a content-free monitor (RPO 24h/RTO 4h; owner/on-call `acastillo9`);
  encrypted off-host copy and real external alert delivery remain owner-accepted BLOCKED interims
  until 2027-01-10. Protect secrets/backup/artifact volumes.
- Resume is intentionally limited to safe `agent_settled` boundaries; in-flight tools, subagents,
  RPC commands, blocking dialogs, and live processes are never suspended/restored. Deadline/
  awaiting-human/inactivity timeouts can end long waits; prior push/PR side effects are never
  replayed automatically. A settled pending plain-text answer is delivered at most once after
  restoration verification.
- Phase/task/verification evidence remains model/event-driven best-effort; unreported phases stay
  unknown and documents/checkboxes/ledger lines never prove approval or green tests.
- macOS arm64/Node 22.23.1/PostgreSQL 18.7 and a Colima Linux-container Docker/Compose/Caddy stack
  were used for local automated/drill/live acceptance; other OSes and deployment topologies were
  not executed locally.

## Reproduce

```bash
nvm use
pnpm install
pnpm lint
pnpm typecheck
pnpm test
pnpm build
pnpm test:integration
pnpm --filter @agent-actions-console/web test:e2e
pnpm --filter control-plane test
pnpm --filter control-plane test:security
pnpm --filter runner-bridge test:remote
pnpm --filter runner-bridge test:security
pnpm --filter runner-bridge test:superpowers
pnpm --filter pi-extension test
pnpm test:integration -- security
pnpm test:integration -- resume
pnpm audit --prod --json

# Retention CLI drill against a disposable migrated PostgreSQL database/artifact dir
# (requires built dist/ and psql; creates and drops its own database):
(
  set -euo pipefail
  BASE_URL="${TEST_DATABASE_URL:-postgres://127.0.0.1:5432/postgres}"
  DB_NAME="aac_cli_retention_$(date +%s)_$$"
  TMP_ART="$(mktemp -d)"
  cleanup() {
    psql "$BASE_URL" -q -c "DROP DATABASE IF EXISTS \"$DB_NAME\" WITH (FORCE)" >/dev/null 2>&1 || true
    rm -rf "$TMP_ART"
  }
  trap cleanup EXIT
  psql "$BASE_URL" -q -c "CREATE DATABASE \"$DB_NAME\""
  DB_URL="$(node -e "const u=new URL(process.argv[1]); u.pathname='/${DB_NAME}'; process.stdout.write(u.toString())" "$BASE_URL")"
  DATABASE_URL="$DB_URL" node --input-type=module -e "import { createPool, runMigrations } from './apps/control-plane/dist/index.js'; const pool=createPool({connectionString:process.env.DATABASE_URL,ssl:false}); await runMigrations(pool); await pool.end();"
  KEY="$(node -e "process.stdout.write(require('crypto').randomBytes(32).toString('base64'))")"
  DATABASE_URL="$DB_URL" \
  CONTROL_PLANE_OPERATOR_TOKEN='operator-token-0123456789abcdef' \
  CONTROL_PLANE_RUNNER_TOKEN='runner-token-0123456789abcdefghij' \
  ARTIFACT_STORE_DIR="$TMP_ART" \
  ARTIFACT_ENCRYPTION_KEY="$KEY" \
  node apps/control-plane/dist/cli.js --retention-cleanup
)

# Opt-in live smoke (paid model calls, real Pi + pinned Superpowers, local browser):
./scripts/prepare-superpowers.sh
LIVE_EVIDENCE_PATH=.local/phase4-live-smoke-evidence.json \
LIVE_SCREENSHOT_PATH=.local/phase4-live-smoke-evidence.png \
pnpm live:smoke

# Opt-in Phase 3 design-to-PR live acceptance against a disposable private repository:
# LIVE3_TARGET_DIR=/path/to/disposable/private/clone LIVE3_GH_REPO=owner/repo pnpm live:phase3
```

## Central workflow and brokered target checkout verification (2026-12-23)

The trusted workflow/runner-source repository and target checkout are decoupled:

- **Config/DB:** production fails closed without `GITHUB_WORKFLOW_REPOSITORY` plus immutable ID;
  migration 7 adds persisted central workflow identity, hashed checkout dispatch binding, central
  workflow-attempt uniqueness, and one-grant-per-run/attempt `runner_checkout_grants`. Existing
  runs backfill central identity from their old same-repository target. Target Jira `baseRef` is
  validated independently of central `ALLOWED_WORKFLOW_REFS`.
- **Broker:** `POST /api/runner/checkout-grant` validates central workflow OIDC, pending
  run/dispatch state, deterministic one-time nonce hash, exact target allowlist/ID/ref, and
  single-use attempt ownership. It returns a short-lived target-scoped `contents:read` App token
  with `no-store`; tokens are not persisted, audited, or logged. Wrong target/nonce and replay
  attempts fail without burning a valid token; duplicate attempt issuance fails closed.
- **Workflow:** `.github/workflows/superpowers-agent.yml` builds `.agent-runner` from trusted
  `github.sha`, requests the masked broker token through `--checkout-grant`, checks out `target`
  separately with `persist-credentials:false`, verifies target remote/immutable ID/non-fork/commit,
  and starts Pi with `--cwd target`. Checkout token and dispatch nonce are absent from the bridge
  step environment. Central workflow choices and runtime allowlist include `deepseek-v4.1-flash`;
  the UI obtains models from `/api/session`.
- **Tests added/updated:** `tests/integration/central-runner.test.ts` proves central dispatch
  fields/repository, wrong-target/nonce rejection, one-time token issuance and downscoping
  (`contents:read`, one repository), replay/duplicate rejection, OIDC-granted cross-repository
  registration, no token in audit rows, central cancellation, and grant bypass rejection.
  `packages/runner-bridge/test/remote/checkout-grant.test.ts` covers broker client validation,
  no response-body leakage, masking, and `GITHUB_OUTPUT`. Static workflow tests enforce dual
  checkouts, broker usage, token/nonce isolation from Pi env, pinned actions, and model options.
  Integration target dispatch tests now prove no target source/workflow assumption is required by
  the control plane.

Run the full gate under Node `v22.23.1` after these changes (no paid model calls). Automated tests
never call real GitHub/Jira/model services. (Post-Phase-4 update: the later production cutover used
`acastillo9/lora-marketplace` as target `LM-1`; see
docs/verification/production-readiness-phase-4-jira-rollout.md.)

## Changed files (summary)

- **Protocol:** `packages/protocol/src/checkpoint.ts` (new), `commands.ts`, `events.ts`,
  `finalized.ts`, `relay.ts`, `schemas.ts`, `index.ts`.
- **Control plane:** `apps/control-plane/src/{config.ts,server.ts,cli.ts,audit.ts,redaction.ts,metrics.ts,retention.ts}`,
  new `auth/{crypto.ts,github-oidc.ts,github-api.ts,run-session.ts,operator-session.ts,policy.ts}`,
  `dispatch/{repository.ts,service.ts}`, `artifacts/store.ts`, `checkpoints/repository.ts`,
  updated `relay/{runner-socket.ts,operator-socket.ts}`, `runs/{repository.ts,finalize.ts}`,
  `events/repository.ts`, `commands/repository.ts`, `db/migrations.ts` (migration 2), `index.ts`;
  tests `test/security/{config,oidc,storage-audit}.test.ts`, `test/security/fixtures.ts`,
  updated `db.test.ts`, `package.json` (`test:security`).
- **Runner bridge:** new `src/auth/oidc.ts`, `src/checkpoint.ts`, updated
  `src/{config.ts,run.ts,lifecycle.ts,commands.ts,redact.ts,index.ts}`,
  `pi/{client.ts,process.ts,session.ts}`, `remote/{registration.ts,client.ts,runner.ts}`;
  tests `test/security/{redaction-oidc,checkpoint,checkpoint-runtime}.test.ts`,
  `package.json` (`test:security`).
- **Web:** `src/App.tsx`, `src/api/runs.ts`, new `components/{NewRun.tsx,CheckpointCard.tsx}`,
  updated `components/Login.tsx`, `pages/{RunList.tsx,RunDetail.tsx}`, `styles.css`; new
  `components/{CheckpointCard,NewRun,Login}.test.tsx`.
- **Workflow/deployment/ops:** `.github/workflows/superpowers-agent.yml` (OIDC `id-token: write`,
  no static runner token, correlation/resume/timeout inputs), new `Dockerfile`,
  `docker-compose.yml`, `deploy/{Caddyfile,env.production.example}`, `.dockerignore`,
  `scripts/ops/{backup.sh,restore.sh}`.
- **Fixtures/tests:** `tests/fixtures/fake-pi.ts` (persisted sessions + safe-boundary scenarios),
  new `tests/fixtures/fake-github.ts`, `tests/integration/phase4-helpers.ts`,
  `tests/integration/{security,resume}.test.ts`, updated `tests/static/workflow.test.ts`.
- **Docs:** new `docs/threat-model.md`, `docs/verification/phase-4.md`; updated
  `docs/architecture.md`, `docs/operations.md`, `README.md`, `AGENTS.md`.
- **Root:** `package.json` (`test:security` script).
