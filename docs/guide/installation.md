---
title: Installation
description: Install Node, pnpm, Pi, Superpowers, PostgreSQL, and optional browser tooling for Agent Actions Console.
outline: deep
---

# Installation

Agent Actions Console is a pnpm workspace. What you install depends on how you intend to use it:
the local bridge needs Node, pnpm, and Pi; the control plane additionally needs PostgreSQL and
GitHub configuration; the reference production stack runs with Docker Compose.

## Requirements

| Component | Version | When you need it |
|---|---|---|
| Node.js | 22.23.1 (`.nvmrc`; at least 22.19) | Always. Use Node 22.23.1 for the verification gate; odd-numbered Node 25 is outside Vitest 5's supported engines. |
| pnpm | 11.5.3 | Always. The version is pinned in `packageManager`. |
| Git | Current release | Cloning, Superpowers preparation, repository views, and checkpoints. |
| Pi CLI | 1.12.0 | Real local or remote runs. The trusted workflow installs this pinned version automatically. |
| Superpowers | 7.1.0, commit `522986dabe61efd8bee711a6ffe30df679cf6195` | Superpowers-aware workflows. Prepare it with the provided script or the CI installer. |
| PostgreSQL | 18.7 | Control plane, integration tests, and production. |
| Docker Engine + Compose v2 | Current release | Reference single-node production deployment. |
| Chromium | Playwright 1.66.1 | End-to-end and documentation browser tests. |

Automated tests use the executable fake Pi in `tests/fixtures/fake-pi.ts`, disposable repository
copies, temporary PostgreSQL databases, and generated credentials. They do not make paid model
calls.

## 1. Clone and select Node

```bash
git clone https://github.com/acastillo9/agent-actions-console.git
cd agent-actions-console
nvm use
node --version   # v22.23.1
corepack enable  # only if pnpm is not already available
```

If you do not use `nvm`, install any Node version accepted by the repository engines (22.19 or
newer) and make sure `pnpm --version` reports `11.5.3`.

## 2. Install workspace dependencies

```bash
pnpm install
```

Dependencies are pinned exactly in `package.json` and `pnpm-lock.yaml`. Avoid upgrading one package
without updating the lockfile and running the verification gates.

## 3. Prepare Superpowers

For local runs, the helper clones the pinned commit into the git-ignored
`.local/checkouts/superpowers` directory:

```bash
./scripts/prepare-superpowers.sh
```

The script never edits your global Pi configuration. The trusted CI workflow uses a separate
installer that also installs pinned Pi:

```bash
bash scripts/ci/install-agent-resources.sh
```

That installer places Pi and Superpowers under `${AGENT_RESOURCES_DIR:-${RUNNER_TEMP:-${TMPDIR:-/tmp}}/agent-resources}`
and verifies both versions before continuing.

## 4. Install Pi for real local runs

The bridge invokes Pi as a child process. It does not install Pi for you. Install Pi 1.12.0 using
your normal package-management workflow and make it available as `pi` on `PATH`, pass `--pi-bin`,
or set `PI_BIN`. Configure your model provider through Pi's normal configuration and authentication;
never commit provider credentials to this repository.

For a repeatable local install, the repository's pinned installer is the safest reference:

```bash
AGENT_RESOURCES_DIR="$PWD/.local/agent-resources" bash scripts/ci/install-agent-resources.sh
export PI_BIN="$PWD/.local/agent-resources/pi/node_modules/.bin/pi"
```

The installer does not configure model credentials. Follow your Pi provider setup before starting a
real run.

## 5. Install Playwright Chromium (optional)

Install the browser once if you plan to run end-to-end tests or the documentation smoke suite:

```bash
pnpm --filter @agent-actions-console/web exec playwright install chromium
```

## 6. Build

```bash
pnpm build
```

This compiles the protocol, runner bridge, and control plane, then builds the React dashboard into
`apps/web/dist`. The documentation site is built separately with `pnpm docs:build`.

## Verify the installation

Run the fast checks first:

```bash
pnpm lint
pnpm typecheck
pnpm test
pnpm docs:build
```

Integration and browser tests need additional services:

- PostgreSQL must be reachable at `postgres://127.0.0.1:5432/postgres` or `TEST_DATABASE_URL`, and
  the test user must be allowed to create and drop temporary databases.
- `pg_dump` and `pg_restore` are required for backup-drill tests.
- Ports `4317`, `4318`, `4319`, and `4320` must be free for the application e2e suite (docs tests use `4322`).

See [Testing and quality gates](/development/testing) for the complete verification matrix.

## Next steps

- [Run a local supervised session](/guide/quick-start).
- [Understand remote GitHub Actions runs](/guide/remote-runs).
- [Deploy the single-node production stack](/deployment/production).
