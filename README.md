# Agent Actions Console

A loopback-only browser console for supervising a long-lived coding agent process over a structured
protocol. Phase 1 implements the **Pi runtime adapter** and a reusable console foundation; Superpowers
is loaded as an optional pinned Pi package, so the same bridge and UI contracts can support other
workflows (or, later, other agent runtime adapters) without changing the browser protocol.

> **Phase 1 status:** local technical spike. Single Pi session per bridge, in-memory replay, no auth,
> no GitHub Actions, and no persistence yet. See [docs/architecture.md](docs/architecture.md) for trust
> boundaries and [docs/verification/phase-1.md](docs/verification/phase-1.md) for evidence and
> limitations.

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

Every command below runs without a paid model call:

```bash
pnpm lint
pnpm typecheck
pnpm test
pnpm build
pnpm test:integration
pnpm --filter @agent-actions-console/web test:e2e
```

What the suites cover:

- `packages/protocol/test/`: command/event validation, limits, error codes, raw byte parsing.
- `packages/runner-bridge/test/`: strict JSONL codec, bounded event log, redaction, config
  validation, Pi process/client/session lifecycle against `tests/fixtures/fake-pi.ts` (argv/cwd,
  prompt acceptance vs completion, out-of-order/duplicate responses, abort/retry/settled, crashes,
  graceful shutdown with SIGTERM/SIGKILL escalation, no orphan processes).
- `apps/web/src/**/*.test.ts(x)`: idempotent reducer, delta -> authoritative replacement, replay
  dedupe, every dialog shape, composer streaming choice, text-only render safety.
- `tests/integration/`: real Fastify/WebSocket bridge with fake Pi covering multi-client streaming,
  replay cursor contiguity, prompt/command idempotency, dialog validation/timeouts, disconnect
  buffering, steering/follow-up/clear-queue/abort, bounded replay gaps, large output draining, and
  structured errors.
- `apps/web/e2e/`: Playwright prompt -> stream -> tool -> dialog -> response -> settled, explicit
  steer choice, refresh during streaming without duplicate prompts, abort, and shutdown.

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

## Documentation

- [docs/architecture.md](docs/architecture.md) — component/trust-boundary diagram, protocol,
  lifecycle, replay, adapter boundary.
- [docs/operations.md](docs/operations.md) — configuration flags, limits, recovery, limitations.
- [docs/verification/phase-1.md](docs/verification/phase-1.md) — acceptance evidence, pinned
  versions, observed Pi behavior, Phase 2 blockers.
