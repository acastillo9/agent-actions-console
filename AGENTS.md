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
  (including session token/resume descriptor/control-plane run id/workflow ref+sha), error codes,
  run-finalized/run-state/checkpoint/workflow Zod contracts, limits. Contracts change here first.
- `packages/runner-bridge/` — Phase 1 Fastify HTTP/WS server (`src/server.ts`), `LocalRun`
  command/idempotency/replay/safe-boundary checkpoint aggregate (`src/run.ts`), remote client/
  OIDC auth/registration/outbox/runner (`src/remote/*`, `src/auth/oidc.ts`), checkpoint capture/
  restore (`src/checkpoint.ts`), lifecycle + bounded artifacts (`src/lifecycle.ts`,
  `src/artifacts.ts`), CLI (`src/cli.ts` → `dist/cli.js`), Pi-only layer (`src/pi/*`), and Phase 3
  Superpowers projector/parsers/artifact collector/read-only Git status
  (`src/superpowers/*`).
- `packages/pi-extension/` — companion Pi extension loaded alongside pinned Superpowers: phase/
  verification reporting tools, explicit approval dialogs, context injection, finish/cleanup safety
  guard (`src/{index,reporting,approvals,context,validation,types}.ts`).
- `apps/control-plane/` — Fastify control plane (`src/server.ts`), strict env config
  (`src/config.ts`), PostgreSQL migrations/repositories (`src/db`, `src/runs`, `src/events`,
  `src/commands`), GitHub OAuth/OIDC/App clients + session/role/audit/redaction/metrics
  (`src/auth/*`, `src/audit.ts`, `src/redaction.ts`, `src/metrics.ts`), dispatch service
  (`src/dispatch/*`), encrypted artifact store/checkpoints/retention (`src/artifacts/store.ts`,
  `src/checkpoints/*`, `src/retention.ts`), and operator/runner relay sockets (`src/relay/*`).
- `apps/web/` — React + Vite UI: run list/detail (`src/pages`), GitHub/token login switch, admin
  `NewRun`, `CheckpointCard`, cancel/checkpoint controls, HTTP history client (`src/api/runs.ts`),
  WebSocket client `src/api/socket.ts`, reducer `src/state/run.ts`, sequencing
  `src/state/sequence.ts`, RunResult, Phase 3 workflow components, preserved local Phase 1 console,
  Playwright e2e in `e2e/`.
- `.github/workflows/superpowers-agent.yml`, `scripts/ci/install-agent-resources.sh` — trusted
  `workflow_dispatch` job (`contents: read`, `id-token: write`, no static runner token) and pinned
  Pi/Superpowers installer.
- `Dockerfile`, `docker-compose.yml`, `deploy/Caddyfile`, `deploy/env.production.example`,
  `scripts/ops/{backup,restore}.sh` — reference containerized single-node deployment, TLS proxy,
  env template, backup/restore runbook scripts.
- `tests/fixtures/` — executable fake Pi (`fake-pi.ts` with session JSONL + hostile/safe-boundary
  scenarios), disposable target repo, dialog extension, local fake GitHub API/JWKS/App server
  (`fake-github.ts`), control-plane/Phase 3 e2e fixtures. `tests/integration/` tests real bridge,
  control-plane/runner, Phase 3 workflow, and Phase 4 security/resume with PostgreSQL;
  `tests/static/` checks workflow security.
- `docs/threat-model.md`, `docs/architecture.md`, `docs/operations.md`,
  `docs/verification/phase-{1,2,3,4}.md` — confirmed owner decisions + threat boundaries, env/CLI/
  limits/workflow, acceptance evidence and residual risks.

## Setup and commands

- Use Node 22.23.1 (`.nvmrc`; >=22.19 required). Node 25 is outside Vitest 5's supported engines.
  pnpm 11.5.3 via corepack.
- `pnpm install`; once for e2e: `pnpm --filter @agent-actions-console/web exec playwright install chromium`.
- Full gate (no paid model calls, run in this order): `pnpm lint`, `pnpm typecheck`, `pnpm test`,
  `pnpm build`, `pnpm test:integration`, `pnpm --filter @agent-actions-console/web test:e2e`.
  Focused gates also include `pnpm --filter control-plane test`, `pnpm --filter control-plane
  test:security`, `pnpm --filter runner-bridge test:remote`, `pnpm --filter runner-bridge
  test:security`, `pnpm --filter runner-bridge test:superpowers`, `pnpm --filter pi-extension test`,
  `pnpm test:integration -- security`, and `pnpm test:integration -- resume`. Control-plane/
  integration tests require reachable PostgreSQL (default `postgres://127.0.0.1:5432/postgres`,
  override `TEST_DATABASE_URL`) and permission to create/drop temporary databases; backup drill
  tests use `pg_dump`/`pg_restore`. There is no CI/pre-commit config, so run the gate yourself.
- Focused runs:
  - Unit: `pnpm exec vitest run packages/runner-bridge/test/config.test.ts` (or `-t "name"`).
  - Control plane security: `pnpm --filter control-plane test:security`; runner security:
    `pnpm --filter runner-bridge test:security`.
  - Integration: `pnpm exec vitest run --config vitest.integration.config.ts
    tests/integration/security.test.ts` or `.../resume.test.ts`.
  - E2E: `pnpm build && pnpm --filter @agent-actions-console/web exec playwright test -g "pattern"`
    (ports 4317, 4318, and 4319 must be free; Phase 3 spec starts its own fixture on 4319).
- `pnpm test` covers `packages/**/test`, `apps/control-plane/test`, `tests/static`, and
  `apps/web/src/**/*.test.{ts,tsx}`. Integration runs with `pool: "forks"` and
  `fileParallelism: false` because it spawns processes and binds ephemeral loopback ports.
- Vitest and tsconfigs alias workspace packages to `src`, but the bridge CLI, `live:smoke`, and
  Playwright `webServer` load built `dist/` files. Run `pnpm build` (or `pnpm build:packages`)
  before manual bridge runs or direct Playwright runs; `test:e2e` already rebuilds the whole repo.
- `pnpm typecheck` runs `tsc -b` on protocol + runner-bridge + control-plane (emitting `dist/`),
  then `--noEmit` checks for `packages/pi-extension`, web, and tests.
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
  GitHub OAuth/OIDC/App config, exact `ALLOWED_REPOSITORIES=owner/name=immutable_id` (no
  wildcards), exact `ALLOWED_WORKFLOW_REFS`, fixed reviewed workflow file, `SESSION_SECRET`,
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
  timeout finalization, and distinct authorized/audited cancellation vs RPC `abort`. Never
  auto-merge.
- Run/prompt acceptance is not completion: only `agent_settled` ends active work. Sending `prompt`
  while streaming without explicit `streamingMode` fails `STREAMING_MODE_REQUIRED`. Remote
  completion/finalization waits for `agent_settled`, collects state/messages, writes redacted
  summary/events artifacts, emits `run_finalized`, waits durable ack, then exits. Deadlines are
  below six hours (default 325m under 330m job timeout) with inactivity and separate awaiting-human
  timeouts that never auto-approve; deadline triggers safe-boundary checkpoint/finalization.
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
- Limits/redaction/retention: frames/events/commands/messages/dialogs/artifacts/checkpoints/
  operator+runner queues/rates/dispatch concurrency are bounded with explicit errors/scoped closes;
  central control-plane redaction of configured secret values/common patterns is deterministic on
  ingest and applied to persisted/broadcast/audit data (best-effort, never claimed complete secret
  detection, never a security boundary); never stream environments or secrets. Content-free
  metrics only. Retention deletes ended runs/checkpoints/artifacts after 30 days and audit metadata
  after 365 days (active runs excluded); backups/restore/key rotation are documented/drilled.
- Rendering safety: agent output is rendered as text only; ESLint rejects
  `dangerouslySetInnerHTML`/`innerHTML`. Do not add Markdown-to-HTML or raw HTML rendering. PR links
  render only for `https://` URLs. CheckpointCard renders pending questions/metadata as text and
  never raw session content.
- Keep command lanes separate: `dialog_response` uses its own serialized lane because a Pi
  extension `prompt` response can wait on the dialog response—merging lanes deadlocks. `abort` with
  `clearQueue` must send `clear_queue` before `abort`. Each new operator/Phase 1 WS connection
  buffers live broadcasts until its first `resume` is replayed; preserve contiguous, duplicate-free
  ordering. Never delete untracked files or force-clean worktrees; finish publishing in the trusted
  workflow remains disabled (`contents: read`; no auto-push/create PR/merge).
- Tool arguments/results, errors, diagnostics, and run artifacts are bounded and best-effort
  redacted before logging/display/persistence/upload. Never print or commit credentials/secrets;
  workflow inputs/secrets must not be interpolated into run scripts. The trusted workflow uses
  only `contents: read` + `id-token: write` and no static runner token secret.

## Fixtures and testing quirks

- All automated tests use `tests/fixtures/fake-pi.ts` and disposable target repo copies, so they
  make no paid model calls. `fake-pi.ts` is directly executable (shebang + executable bit); its
  `FAKE_PI_*` env vars simulate startup failure/stderr/EOF/SIGTERM resistance/argv logging, and
  scenarios include `dialog:*`, `open-tool` (in-flight subagent), `stubborn-abort` (unsettled),
  `phase3`, and persisted session JSONL load/resume. `tests/fixtures/fake-github.ts` is a local
  fake GitHub OAuth/API/App/JWKS server for security/resume integration tests; OIDC/App keys are
  generated per test (never real credentials).
- Playwright starts the built Phase 1 bridge on `127.0.0.1:4317` with fake Pi, `apps/web/dist`, and
  `.local/e2e-sessions`, plus the control-plane/runner fixture on `127.0.0.1:4318` using PostgreSQL;
  `reuseExistingServer: false` requires both ports free (plus 4319 for the Phase 3 fixture) and
  Chromium installed. The e2e fixture creates/drops a temporary database using
  `E2E_ADMIN_DATABASE_URL`/`TEST_DATABASE_URL` or local default.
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
  `docs/verification/phase-{1,2,3,4}.md` record acceptance evidence and known limits.
