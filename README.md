# Agent Actions Console

A browser console for supervising a long-lived coding agent process over a structured protocol.
Phase 1 implements the **Pi runtime adapter**, the reusable console foundation, and a loopback-only
bridge; Superpowers is loaded as an optional pinned Pi package. Phase 2 adds a PostgreSQL-backed
control plane and outbound runner relay for trusted `workflow_dispatch` GitHub Actions jobs. Phase
3 adds Superpowers-aware workflow projections with explicit evidence sources, a companion Pi
extension for reporting/approvals, and safe explicit execution-mode/finish controls. Phase 4 adds
production hardening: GitHub OIDC runner identity, GitHub OAuth operator sessions/roles,
least-privilege GitHub App browser dispatch/cancel, per-action authorization, append-only audit,
centralized limits/redaction, content-free metrics, retention with an encrypted local artifact
store, and safe-boundary cross-run checkpoint/resume. Plan 1 adds automatic factory bootstrap and
`factory_v1` completion policy; Plan 2 adds secure hosted GitHub PR publication through a separate
fixed control-plane Publisher App after candidate-bound one-shot approval, with independent GitHub
PR verification and verified receipts (the agent Actions job stays read-only; auto-merge remains
forbidden). Plan 3 adds signed Jira Cloud webhook intake, authenticated current-issue policy and
exact project-to-repository mapping, durable work-item correlation/dedupe, bounded capacity-aware
dispatch scheduling, JQL reconciliation, and per-run workflow concurrency. Plan 4 adds the
transactional Jira lifecycle outbox and safe writes: durable factory state maps to configured Jira
statuses/comments with markers/idempotency, retries/dead-letter/admin retry, loop prevention, staged
`JIRA_DRY_RUN`/`JIRA_SYNC_MODE` rollout, console sync visibility, and only independently verified
GitHub publication receipts move issues to In Review (never auto-merge or Done). Phase 5 adds
scheduled paired backups, monitored retention, content-free operational monitoring, disposable
restore/key-rotation drills, and documented ownership/RPO/RTO/rollback/accepted limits; encrypted
off-host copy and real external alert delivery are owner-accepted **BLOCKED** interims with follow-up
target 2027-01-10 (local paired backups and sanitized local alerts are active). Production is a
containerized single-node deployment behind TLS; multi-instance HA is out of scope. See
[docs/threat-model.md](docs/threat-model.md), [docs/architecture.md](docs/architecture.md),
[docs/operations.md](docs/operations.md), [docs/verification/phase-4.md](docs/verification/phase-4.md),
and [docs/verification/phase-5.md](docs/verification/phase-5.md).

> **Security status:** production fails closed on shared Phase 2 tokens, insecure URLs, missing
> GitHub auth/App/OIDC/allowlists/encryption keys, and anonymous operator paths. Local/test mode
> retains shared tokens only as a non-production fixture path. Redaction is best-effort and does
> not claim complete secret detection. Never expose dev-token mode or point runs at untrusted or
> valuable repositories.

## Pinned versions

| Component | Version |
|---|---|
| Node.js | 22.23.1 (`.nvmrc`; >= 22.19 required) |
| pnpm | 11.5.3 (`packageManager`) |
| Pi CLI | 1.12.0 |
| Superpowers | 7.1.0, commit `522986dabe61efd8bee711a6ffe30df679cf6195` |
| TypeScript | 5.9.3 |
| React / Vite | 19.3.1 / 8.4.4 |
| Fastify / `ws` | 5.12.10 / 8.23.4 |
| PostgreSQL / `pg` | 18.7 verified locally / 8.16.3 |
| Zod / Vitest | 4.6.7 / 5.1.2 |
| Playwright | 1.66.1 |

Dependencies are pinned exactly in `package.json` and `pnpm-lock.yaml`; Pi and Superpowers are
pinned by exact version/commit.

## Install

```bash
nvm use
corepack enable   # if needed
pnpm install
pnpm --filter @agent-actions-console/web exec playwright install chromium
```

## Verification gate

Run with Node 22.23.1. Automated tests make no paid model calls and use `tests/fixtures/fake-pi.ts`,
disposable target repository copies, temporary PostgreSQL databases, and generated OIDC/App keys
with a local fake GitHub API server for security tests. PostgreSQL must be reachable (default
`postgres://127.0.0.1:5432/postgres`; override `TEST_DATABASE_URL`).

```bash
pnpm lint
pnpm typecheck
pnpm test
pnpm build
pnpm docs:test
pnpm test:integration
pnpm --filter @agent-actions-console/web test:e2e
pnpm --filter control-plane test
pnpm --filter runner-bridge test:remote
pnpm --filter runner-bridge test:superpowers
pnpm --filter pi-extension test
pnpm --filter control-plane test:security
pnpm --filter runner-bridge test:security
pnpm test:integration -- security
pnpm test:integration -- resume
```

`pnpm docs:test` builds the VitePress site and runs its browser smoke suites (preview and actual
dev server) on `127.0.0.1:4322`; it requires Playwright Chromium and no PostgreSQL or paid model
calls.

What the suites cover:

- `packages/protocol/test/`: command/event/relay/checkpoint/workflow validation, limits, error
  codes, raw byte parsing.
- `packages/runner-bridge/test/`: strict JSONL codec, bounded event log, redaction, config
  validation, Pi process/client/session lifecycle against fake Pi; remote registration/outbox/
  lifecycle/client reconnect; Superpowers projector/parsers/collector/read-only Git status; Phase 4
  security tests for redaction canaries, OIDC token requests, bounded Git/session checkpoint
  capture/restore, corruption/conflict/incompatible wrong-repo fail-closed behavior, safe-boundary
  refusal for active tools/dialogs/unsettled agents, deadline/awaiting-human timeouts, and resume
  verification with once-only pending answer delivery.
- `packages/pi-extension/test/`: companion tool validation, all dialog types/no auto-approval,
  timeout/cancel non-approval, context injection/compaction, safety guard, pinned Pi 1.12.0
  contract.
- `apps/control-plane/test/`: strict config/auth/migrations/repositories/relay; Phase 4 security
  tests for production fail-closed config, OIDC signature/claims/substitution/replay/session
  revocation, OAuth session/state/rotation/permission cache, encrypted artifact store/key rotation,
  central redaction, append-only audit/retention purge; publication candidate/approval/upload/
  fixed-publisher/PR recovery/conflict/redaction/finalization tests; Jira config/ADF/client/
  webhook/sync-mapping unit tests, outbox/retry/config tests, and migration/retention tests.
- `apps/web/src/**/*.test.ts(x)`: reducer idempotence/delta/replay, dialogs, composer, text-only
  render safety, workflow/approval/finish/task/review/verification/diff views, XSS/remote image
  safety, CheckpointCard/NewRun/Login UI.
- `tests/integration/`: real Fastify/WebSocket bridge; real PostgreSQL control plane + outbound
  remote runner + fake Pi covering streaming/dialogs/replay/commands/completion/cancellation/secret
  redaction/Phase 3 workflow; Phase 4 `security.test.ts` covering OAuth roles/cross-repo/access
  removal/CSRF/state/rotation/logout/approval audit, OIDC substitution/replay/attempt
  takeover/session reconnect/revocation/no token leaks, App dispatch/idempotency/correlation/cancel
  vs abort/timeouts/rate/concurrency limits, central redaction canaries, retention artifact
  deletion, flooding isolation, bounded-memory load/reconnect replay, and `pg_dump`/`pg_restore` +
  artifact backup/key-rotation/session-revocation drills; `resume.test.ts` covering real
  checkpoint/resume workflow dispatch, encrypted artifact storage, Git/session verification,
  once-only answer delivery, lineage/immutable history, no repeated side effects or publication
  replay, and end-to-end deadline/awaiting-human timeouts; `publication.test.ts` covering
  candidate-bound approval, fixed publisher push/PR verification, keep-branch non-publishing,
  changed-candidate failure, and token/bundle non-leak boundaries; `jira-intake.test.ts` covering
  signed Jira ingress/current-issue policy/spoof rejection, exact mapping/objective bounds, durable
  work-item dedupe/reentry, capacity/rate retries, withdrawals, concurrent deliveries/multi-server
  leases, JQL reconciliation/restart recovery, retention, and no secret/content leaks using local
  fake Jira/GitHub and fake Pi; `jira-lifecycle.test.ts` covering transactional outbox/triggers,
  durable-state mapping, waiting/approved/verified-PR end-to-end path, uncertain retry/idempotency,
  Retry-After/permanent-vs-retry/dead-letter/admin retry, dry-run/staged rollout/restart recovery,
  Ready withdrawal/cancel/checkpoint/keep-branch/failure/unverified/publication-failure negatives,
  service-account loop prevention, and no credential/raw-content leaks.
- `tests/static/`: workflow_dispatch-only input validation, pinned actions/Node/pnpm/Pi/
  Superpowers, contents read + id-token write only, no static runner token, no input/secret shell
  interpolation, bounded artifact upload, no agent-side push/PR or publisher credentials
  (only the separate fixed control-plane publisher may publish after approval).
- `apps/web/e2e/`: Phase 1 loopback console, Phase 2 control plane login/run list/detail/replay/
  completion/logout, Phase 3 dashboard full workflow, and Plan 4 Jira-linked list/detail with
  waiting/sync/dead-letter/verified-PR visibility, lookup filter, OAuth viewer/admin
  authorization, and admin dead-letter retry.

## Production deployment (reference)

Production is **single-node containerized**: one control-plane container, PostgreSQL 18.7, an
encrypted artifact volume, and either a direct TLS Caddy proxy (reference stack) or the selected
production ingress topology: Cloudflare Tunnel → loopback-only `console-ingress` Caddy container
(`127.0.0.1:4330`) → `control-plane:4320`. On the selected production host the base Compose `caddy`
service is **not** started because a shared host Caddy owns ports 80/443. See
[deploy/env.production.example](deploy/env.production.example),
[deploy/docker-compose.proxy.example.yml](deploy/docker-compose.proxy.example.yml),
[deploy/Caddyfile.ingress](deploy/Caddyfile.ingress), and
[docs/operations.md](docs/operations.md).

```bash
cp deploy/env.production.example .env.production   # fill privately; never commit; chmod 600
# Production host with host-local proxy overlay (never run an unqualified `up`):
docker compose --env-file .env.production \
  -f docker-compose.yml -f docker-compose.proxy.yml \
  up -d --build postgres control-plane console-ingress

# Reference dedicated-host direct-TLS stack only (ports 80/443 must be free):
# docker compose --env-file .env.production up -d --build postgres control-plane caddy
```

Never run an unqualified `docker compose up` on a host with a shared proxy; it would start base
Compose Caddy on ports 80/443.

Configure:

- **Operator GitHub OAuth/App** (`GITHUB_OAUTH_CLIENT_ID/SECRET`) and `SESSION_SECRET`. Login uses
  `HttpOnly; SameSite=Strict; Secure` opaque sessions; roles are derived per repository from
  current GitHub permission with bounded caching plus optional explicit
  `APPROVER_GITHUB_LOGINS`/`ADMIN_GITHUB_LOGINS`. Shared token login is disabled in production.
- **Runner GitHub OIDC** (`GITHUB_OIDC_AUDIENCE` matching repository variable
  `CONTROL_PLANE_OIDC_AUDIENCE`; workflow has `id-token: write`, no static runner token). OIDC
  claims are verified against GitHub JWKS/issuer/audience/expiry/replay and bound to repository
  id/owner/run/attempt/ref/SHA/workflow; valid OIDC is exchanged for a short-lived bound session
  token.
- **Least-privilege dispatch GitHub App** (`GITHUB_APP_ID`, `GITHUB_APP_PRIVATE_KEY`) with
  `actions: write` (metadata read as needed) for fixed workflow dispatch/cancel only.
- **Separate least-privilege Publisher App** (`PUBLISHING_ENABLED=true`,
  `GITHUB_PUBLISHER_APP_ID`, `GITHUB_PUBLISHER_APP_PRIVATE_KEY`, installed only on exact
  allowlisted repositories with `contents: write` + `pull_requests: write`) used only by the fixed
  control-plane publisher after candidate-bound approval; disabled by default and fail-closed in
  production. Agent jobs never receive publisher credentials or write permissions.
- **Exact allowlist:** `ALLOWED_REPOSITORIES=owner/name=immutable_numeric_id` (no wildcards),
  `ALLOWED_WORKFLOW_REFS=refs/heads/main`, and `ALLOWED_MODELS` as in the
  [production example](deploy/env.production.example). To offer GPT-6.3 Astra through GitHub
  Copilot, include `github-copilot/gpt-6.3-astra` there and in Jira's **Agent Model** options.
  The workflow choices and runtime allowlist must include every configured model.
- **Encrypted artifact store:** `ARTIFACT_ENCRYPTION_KEY` (32-byte base64/hex), optional previous
  keys for rotation; app-level AES-256-GCM for checkpoint session JSONL/Git/untracked artifacts.
- **Retention:** default 30 days ended runs/events/checkpoints/artifact blobs, 365 days append-only
  audit metadata, and 365 days inactive Jira work items/closed dispatch requests (processed Jira
  receipts follow run retention); schedule `node apps/control-plane/dist/cli.js --retention-cleanup`.
- **Jira Cloud intake and lifecycle sync (optional, disabled by default):** `JIRA_ENABLED=true`
  requires an HTTPS Jira site, webhook secret, service-account email/API token with read+issue
  transition/comment rights for mapped projects, exact Ready status identity, allowed issue
  types/optional actor allowlist, and exact
  `JIRA_PROJECT_MAPPINGS=PROJECT=owner/name|baseRef|model|executionMode|acceptanceFieldId` entries
  resolving to allowlisted repositories with immutable ids, configured workflow refs/models,
  `automatic + factory_v1`, and typed work-item/intake/scheduler behavior. Staged rollout controls:
  `JIRA_DRY_RUN=true` validates intake with no work items/GitHub dispatch/Jira writes;
  `JIRA_SYNC_MODE=disabled|dry_run|enabled` with `JIRA_SYNC_TARGETS` per-category status/status-id/
  transition-id policy (production fails closed when sync is enabled without complete targets).
  Durable-state-to-Jira synchronization runs through the transactional PostgreSQL outbox with
  bounded marker-deduplicated comments/transitions, retries/dead-letter visibility/admin retry,
  and only a correlated verified GitHub publication receipt can move an issue to In Review; it
  never auto-merges or marks Done. See [docs/deployment/jira-setup.md](docs/deployment/jira-setup.md)
  and [docs/verification/jira-software-factory.md](docs/verification/jira-software-factory.md).
- **Operations (Phase 5):** host-owned scripts and systemd **user** timers run one paired backup
  (`03:30` UTC, `scripts/ops/scheduled-backup.sh` / `backup.sh` + `verify-backup.sh`), one retention
  cleanup (`04:30` UTC, `scheduled-retention.sh`), and a 15-minute content-free monitor
  (`monitor.sh` + `alert.sh`), with RPO 24 hours / RTO 4 hours and owner/on-call `acastillo9`.
  Host-only `ops.env` lives at `/home/acastillo/.config/agent-actions-console/ops.env` (`0600`;
  template `deploy/ops.env.example`), outside the repository. Production `restore.sh <dir>` is
  guarded by `RESTORE_LIVE_CONFIRM=YES` and an explicit maintenance plan; validation uses
  `restore-drill.sh` on disposable isolated resources. **Current BLOCKED owner-accepted interims
  (follow-up target 2027-01-10):** encrypted off-host copy (`AAC_OFFHOST_ENABLED=false`; local
  same-host paired backups only) and real external alert delivery (`AAC_ALERT_ENABLED=false`;
  sanitized local `alerts.log` + journal only). The artifact encryption key ring is owner-attested
  in an external vault separately from backups. See
  [docs/deployment/backup-and-retention.md](docs/deployment/backup-and-retention.md) and
  [docs/verification/phase-5.md](docs/verification/phase-5.md).

The trusted workflow `.github/workflows/superpowers-agent.yml` remains `workflow_dispatch`-only
on a trusted same-repository ref with pinned actions/Node/pnpm/Pi/Superpowers, `contents: read` +
`id-token: write`, validated inputs (`target_repository_owner/name/id`, `target_ref`, bounded
objective, allowlisted model, `execution_mode`, `start_mode`, `supervision_policy`, required
`control_plane_run_id`/`checkout_nonce`, optional `resume_from_run_id`, optional bounded
`inactivity_timeout_ms`), a [Linux sandbox](docs/architecture.md#linux-runner-sandbox) with
host-only `PI_AUTH_JSON` credentials and a decoy in Pi's `auth.json`, 330-minute job timeout
(runner deadline default 325 minutes with inactivity/awaiting-human defaults 30 minutes), and
bounded redacted 7-day artifact upload. The
agent job never receives repository-write credentials and blocks agent-side push/PR/merge. Detached
CI never offers local merge. Hosted publication is performed only by the separate fixed
control-plane publisher after an authorized human approves the exact committed candidate; it
creates at most one verified open PR and never auto-merges. See
[docs/verification/secure-publication.md](docs/verification/secure-publication.md).

The [run workspace](docs/console/index.md#the-run-workspace) shows the next timeout and warns at
five minutes. At the inactivity limit the runner tries to checkpoint safely settled work when
encrypted storage is available. `INACTIVITY_TIMEOUT_MS=7200000` gives new jobs two hours of
inactivity; pending dialogs have a separate timeout. See [checkpoints and resume](docs/console/checkpoints-and-resume.md)
and [opt-in follow-ups for verified PRs](docs/operations.md#verified-pr-follow-ups-aac-17).

## Local Phase 1 bridge

```bash
./scripts/prepare-superpowers.sh
pnpm build
node packages/runner-bridge/dist/cli.js \
  --host 127.0.0.1 --port 4310 \
  --cwd /path/to/disposable-repo \
  --extension .local/checkouts/superpowers \
  --extension packages/pi-extension/src/index.ts \
  --extension tests/fixtures/extensions/rpc-dialogs.ts \
  --web-dir apps/web/dist
```

The bridge refuses any host except `127.0.0.1`; the browser has no raw Pi RPC/shell access. Copy
`tests/fixtures/target-repo/` to a temp dir outside this repository (or `git init` inside it) and
never point it at a valuable repository. See [docs/operations.md](docs/operations.md) for all flags
and local control-plane dev-token mode (non-production only). `pnpm dev` starts the local bridge
against the fixture with Vite on strict port `127.0.0.1:5173`.

## Opt-in live checks

Requires local Pi provider credentials (never committed), network access, pinned Superpowers
checkout, and makes paid model calls:

```bash
./scripts/prepare-superpowers.sh
LIVE_EVIDENCE_PATH=.local/phase4-live-smoke-evidence.json \
LIVE_SCREENSHOT_PATH=.local/phase4-live-smoke-evidence.png \
pnpm live:smoke
```

Phase 3 live design-to-PR acceptance procedure/status is in
[docs/verification/phase-3.md](docs/verification/phase-3.md). Phase 4 automated security, resume,
load, drill, and available live smoke evidence is in
[docs/verification/phase-4.md](docs/verification/phase-4.md). Production-readiness Phases 2–4
evidence is in
[docs/verification/production-readiness-phase-2-vpc-release.md](docs/verification/production-readiness-phase-2-vpc-release.md),
[docs/verification/production-readiness-phase-3-hosted-publication.md](docs/verification/production-readiness-phase-3-hosted-publication.md),
and
[docs/verification/production-readiness-phase-4-jira-rollout.md](docs/verification/production-readiness-phase-4-jira-rollout.md);
Phase 5 operations/recovery evidence is in
[docs/verification/phase-5.md](docs/verification/phase-5.md).

## Documentation

### Documentation site

```bash
pnpm docs:dev       # VitePress dev server on 127.0.0.1:4322
pnpm docs:build     # static site in docs/.vitepress/dist
pnpm docs:preview   # serve the built site on 127.0.0.1:4322
pnpm docs:test      # build + preview and dev-server smoke tests (port 4322 must be free)
pnpm docs:test:dev  # dev-server regression test only
```

The site starts at [docs/index.md](docs/index.md) and includes reader guides for installation,
local and remote runs, console usage, dialogs/approvals, workflow views, checkpoints, deployment,
GitHub setup, Jira setup, security/roles, backup/retention, troubleshooting, the protocol v1 and
service reference, verification evidence, and development. The VitePress config, branding, and
static assets live in `docs/.vitepress/` and `docs/public/`. Documentation tooling is included in
`pnpm lint`, `pnpm typecheck`, and the [documentation site guide](docs/development/documentation.md).

### Canonical references

- [docs/threat-model.md](docs/threat-model.md) — confirmed Phase 4/Phase 5 deployment/allowlist/
  roles/retention/resume/operations decisions, trust boundaries, threat controls, residual risks.
- [docs/architecture.md](docs/architecture.md) — component/trust-boundary diagrams, protocol,
  auth/dispatch/audit/checkpoint/resume/lifecycle/publication/Jira/artifact-store design.
- [docs/operations.md](docs/operations.md) — production deployment, configuration, GitHub
  OAuth/App/OIDC setup, limits/redaction/metrics, retention/backup/rotation, Phase 5 operations,
  checkpoint/resume runbook, recovery, limitations.
- [docs/verification/phase-1.md](docs/verification/phase-1.md),
  [phase-2.md](docs/verification/phase-2.md), [phase-3.md](docs/verification/phase-3.md),
  [phase-4.md](docs/verification/phase-4.md), [phase-5.md](docs/verification/phase-5.md),
  [production-readiness-phase-2-vpc-release.md](docs/verification/production-readiness-phase-2-vpc-release.md),
  [production-readiness-phase-3-hosted-publication.md](docs/verification/production-readiness-phase-3-hosted-publication.md),
  [production-readiness-phase-4-jira-rollout.md](docs/verification/production-readiness-phase-4-jira-rollout.md),
  and the Plan 1–4 / readiness verification pages under `docs/verification/` — acceptance evidence
  and known limits.
