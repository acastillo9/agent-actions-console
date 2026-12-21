# Agent Actions Console

A loopback-only browser console for supervising a long-lived coding agent process over a structured
protocol. Phase 1 implements the **Pi runtime adapter** and a reusable console foundation; Superpowers
is loaded as an optional pinned Pi package, so the same bridge and UI contracts can support other
workflows (or, later, other agent runtime adapters) without changing the browser protocol.

> **Phase 3 status:** private proof-of-concept. Phase 1's loopback Pi RPC bridge/console and Phase 2's
> PostgreSQL control plane/outbound runner relay/dashboard are preserved; Phase 3 adds structured
> Superpowers workflow projections with explicit evidence sources, a companion Pi extension for
> reporting/approvals, safe bounded artifact/task/review/test/diff views, and explicit
> execution-mode/finish decision controls. Temporary shared tokens are non-production and must not be
> exposed publicly. Phase 4 (OIDC/OAuth, GitHub App dispatch, HA) is out of scope. See
> [docs/architecture.md](docs/architecture.md) for trust boundaries,
> [docs/operations.md](docs/operations.md) for deployment/operations, and
> [docs/verification/phase-1.md](docs/verification/phase-1.md) /
> [docs/verification/phase-2.md](docs/verification/phase-2.md) /
> [docs/verification/phase-3.md](docs/verification/phase-3.md) for evidence and limitations.

## Pinned versions (Phase 1 acceptance)

| Component | Version |
|---|---|
| Node.js | 22.23.1 (`.nvmrc`; >= 22.19 required) |
| pnpm | 11.5.3 (`packageManager`) |
| Pi CLI | 1.10.0 |
| Superpowers | 7.1.0, commit `522986dabe61efd8bee711a6ffe30df679cf6195` |
| TypeScript | 5.9.3 |
| React / Vite | 19.3.1 / 8.4.4 |
| Fastify / `ws` | 5.12.10 / 8.23.4 |
| PostgreSQL / `pg` | 18.7 verified locally / 8.16.3 |
| Zod / Vitest | 4.6.7 / 5.1.2 |
| Playwright | 1.66.1 |

Dependencies are pinned exactly in `package.json` and `pnpm-lock.yaml`. Pi and Superpowers are pinned
externally by CLI/package version and commit hash respectively.

## Install

```bash
# Use the repo-pinned Node version (nvm shown; any Node >= 22.19 supported by the stack works)
nvm use

# Enable corepack if needed: corepack enable
pnpm install

# Needed once for the browser end-to-end test
pnpm --filter @agent-actions-console/web exec playwright install chromium
```

## Verification gate

Every command below runs without a paid model call. PostgreSQL must be reachable (defaults to
`postgres://127.0.0.1:5432/postgres`; override with `TEST_DATABASE_URL` for the control-plane tests):

```bash
pnpm lint
pnpm typecheck
pnpm test
pnpm build
pnpm test:integration
pnpm --filter @agent-actions-console/web test:e2e
```

Phase 2/3 also document these focused gates:

```bash
pnpm --filter control-plane test
pnpm --filter runner-bridge test:remote
pnpm --filter runner-bridge test:superpowers
pnpm --filter pi-extension test
```

What the suites cover:

- `packages/protocol/test/`: command/event validation, limits, error codes, raw byte parsing.
- `packages/runner-bridge/test/`: strict JSONL codec, bounded event log, redaction, config
  validation, Pi process/client/session lifecycle against `tests/fixtures/fake-pi.ts` (argv/cwd,
  prompt acceptance vs completion, out-of-order/duplicate responses, abort/retry/settled, crashes,
  graceful shutdown with SIGTERM/SIGKILL escalation, no orphan processes).
- `packages/runner-bridge/test/superpowers/`: workflow projector determinism/conflicts/evidence,
  cancellation/timeout non-approval, dialog correlation, plan/ledger parser malformed/duplicate
  cases, artifact collector traversal/symlink/oversized/binary/redaction/count limits, read-only Git
  status/diff fixtures (rename/binary/large/empty/non-root), and full fake-Pi workflow runtime.
- `packages/pi-extension/test/`: companion tool argument/path validation, all dialog types and
  cancellation/timeout non-approval, context injection/compaction durability, safety guard for
  push/PR/merge/cleanup commands, and pinned Pi 1.10.0 contract test when available.
- `apps/web/src/**/*.test.ts(x)`: idempotent reducer, delta -> authoritative replacement, replay
  dedupe, every dialog shape, composer streaming choice, text-only render safety, workflow
  projection/artifact/approval/finish/task/review/verification/diff views, XSS/javascript/remote
  image safety, caps/truncation, keyboard/accessible controls.
- `apps/control-plane/test/`: strict config/auth, empty-database migrations, PostgreSQL run/event/
  command repositories, concurrent sequence uniqueness, offline finalization, relay authentication,
  event persistence/replay across restart, bounded pagination, duplicate/hijack rejection, command
  routing/idempotent redelivery, heartbeat half-open detection, and slow-operator backpressure.
- `packages/runner-bridge/test/remote/`: remote URL/token/identity validation, outbox retry/resync/
  bounds, bounded redacted artifact manifests, lifecycle normal/provider-error/pi-exit/abort/timeout/
  cancellation paths with untracked-file preservation, and reconnecting/half-open client behavior.
- `tests/integration/`: real Fastify/WebSocket bridge with fake Pi plus real PostgreSQL control plane
  + outbound remote runner covering streaming, dialogs, hydration/replay, reconnect, commands,
  completion/result durability, cancellation signal handling, secret redaction, and the full Phase 3
  fake-Pi workflow (design/plan approvals -> tasks/review/verification -> finish PR -> durable
  restart replay/projection rebuild, no branch/PR/merge side effects).
- `tests/static/`: workflow_dispatch-only input validation, pinned actions/Node/pnpm/Pi/Superpowers,
  minimal permissions, lockfile installs, no secret/input shell interpolation, bounded artifact upload,
  and no automatic push/PR behavior.
- `apps/web/e2e/`: Phase 1 loopback console plus control-plane login/run list/run detail, dialog,
  refresh/hydration/reconnect, abort, completion/result, durable history after runner exit, and the
  Phase 3 dashboard full workflow including keyboard approval, safe artifact rendering, tabs,
  finish PR choice, refresh replay, and final result.

## Run locally

### 1. Prepare a pinned Superpowers checkout

Superpowers is not forked. It is cloned at an exact commit into a git-ignored directory and loaded by
Pi using its temporary-package mechanism (`--extension <path>`); global Pi configuration is not
modified.

```bash
./scripts/prepare-superpowers.sh
```

Alternatively pass a pinned Pi git package spec directly (Pi manages its temporary cache):

```text
--extension git:github.com/obra/superpowers@522986dabe61efd8bee711a6ffe30df679cf6195
```

### 2. Start the bridge against a disposable repository

Copy `tests/fixtures/target-repo/` to a temporary directory **outside this repository** (or run
`git init` inside the copy) or use another harmless standalone git repository. If the target sits
inside this worktree without its own `.git`, Pi/Superpowers git operations can resolve to this
console repository. Never point early experiments at a valuable working repository.

```bash
pnpm build

node packages/runner-bridge/dist/cli.js \
  --host 127.0.0.1 \
  --port 4310 \
  --cwd /path/to/disposable-repo \
  --extension .local/checkouts/superpowers \
  --extension packages/pi-extension/src/index.ts \
  --extension tests/fixtures/extensions/rpc-dialogs.ts \
  --web-dir apps/web/dist
```

Open `http://127.0.0.1:4310`, click **Start run**, then interact with Pi. `tests/fixtures/extensions/rpc-dialogs.ts`
adds `/rpc-dialogs confirm|select|input|editor|all` for exercising real Pi dialogs through the browser.

The bridge refuses any host other than `127.0.0.1`. All CLI flags are listed in
[docs/operations.md](docs/operations.md) or via `--help`.

### 3. Development mode

`pnpm dev` builds workspace packages, starts the bridge on `127.0.0.1:4310` against
`tests/fixtures/target-repo` with the dialog fixture extension, and starts Vite on
`http://127.0.0.1:5173` with a `/ws` proxy. For Superpowers during development, run the bridge
yourself with `--extension .local/checkouts/superpowers` and run Vite separately:

```bash
pnpm build:packages
pnpm --filter @agent-actions-console/runner-bridge exec tsx src/cli.ts \
  --cwd ../../tests/fixtures/target-repo --port 4310 \
  --extension ../../.local/checkouts/superpowers \
  --extension ../../tests/fixtures/extensions/rpc-dialogs.ts
pnpm --filter @agent-actions-console/web dev
```

## Opt-in live smoke test

Requires a locally configured Pi provider credential (never committed) and network access for the
pinned Superpowers checkout. It launches real Pi + Superpowers through the real browser UI, uses a
temporary copy of the disposable target repo, and makes paid model calls:

```bash
./scripts/prepare-superpowers.sh
pnpm live:smoke
```

It verifies the brainstorming prompt asks questions without editing, a browser answer reaches Pi,
real `confirm` and `select` extension dialogs work, steer/follow-up ordering, refresh during
streaming with no duplicate prompt, abort keeping the bridge/Pi usable, and shutdown leaving no Pi
child. Evidence is written to `.local/live-evidence.json` (git-ignored); summarized results are in
[docs/verification/phase-1.md](docs/verification/phase-1.md).

## Phase 2 control plane and Actions runner

Start a local private control plane (PostgreSQL required) after `pnpm build`:

```bash
DATABASE_URL=postgres://127.0.0.1:5432/aac \
CONTROL_PLANE_OPERATOR_TOKEN='<random >=16 chars>' \
CONTROL_PLANE_RUNNER_TOKEN='<different random >=16 chars>' \
PUBLIC_URL=http://127.0.0.1:4320 \
WEB_DIR=apps/web/dist \
node apps/control-plane/dist/cli.js
```

A remote runner registers over outbound WSS with `node packages/runner-bridge/dist/cli.js --remote`
and environment-provided identity/token configuration (see
[docs/operations.md](docs/operations.md)). The trusted `.github/workflows/superpowers-agent.yml`
workflow is `workflow_dispatch`-only, pins Node/pnpm/Pi/Superpowers, validates `target_ref`,
`objective`, allowlisted `model`, and optional `execution_mode`, loads the companion extension
alongside Superpowers, and uploads only bounded redacted artifacts with a 7-day retention. Required
repository secrets/variables and the temporary shared-token security boundary are documented in
[docs/operations.md](docs/operations.md). The workflow remains `contents: read`; it never creates
branches/PRs automatically and never auto-merges/auto-approves. Explicit finish publishing is opt-in
via `--allow-finish-publish` / `RUN_FINISH_PUBLISH_ENABLED`; detached CI never offers local merge.

## Documentation

- [docs/architecture.md](docs/architecture.md) — component/trust-boundary diagrams, protocol,
  control plane/relay, lifecycle, replay, adapter boundary.
- [docs/operations.md](docs/operations.md) — configuration flags/env, workflow secrets/variables,
  limits, recovery, limitations.
- [docs/verification/phase-1.md](docs/verification/phase-1.md) — Phase 1 acceptance evidence and
  observed Pi behavior.
- [docs/verification/phase-2.md](docs/verification/phase-2.md) — Phase 2 automated/local evidence,
  live Actions acceptance procedure/status, and follow-ups for Phases 3–4.
- [docs/verification/phase-3.md](docs/verification/phase-3.md) — Phase 3 automated/local evidence,
  live design-to-PR acceptance status/procedure, evidence-source limitations, and Phase 4 readiness.
