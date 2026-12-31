---
title: CLI Reference
description: Commands and flags for the local bridge, remote runner, and control-plane CLI.
outline: deep
---

# CLI reference

`--help` is authoritative for each executable. Run with the built `dist/` outputs after
`pnpm build:packages`.

## Local bridge

```bash
node packages/runner-bridge/dist/cli.js --help
```

The bridge listens only on loopback. `--host` rejects anything except `127.0.0.1`.

| Flag | Default | Notes |
|---|---|---|
| `--host` | `127.0.0.1` | Loopback only. |
| `--port` | `4310` | `0` chooses an ephemeral loopback port. |
| `--cwd` | Process cwd | Target repository directory; must exist. |
| `--pi-bin` | `$PI_BIN` or `pi` | Bare command or path-like executable. |
| `--sandbox` | Off locally | Linux bubblewrap and a host HTTPS proxy. Requires a supported model, separate session directory, local Pi path and `PI_AUTH_JSON`. |
| `--session-dir` | `./.agent-actions-console/sessions` | Explicit Pi session directory; Pi is never started with `--no-session`. |
| `--extension` | None | Repeatable. Local path or pinned `npm:`/`git:`/`https:` spec. |
| `--skill` | None | Repeatable local skill file or directory. |
| `--execution-mode` | `inline` | `inline` or `subagent` metadata. |
| `--allow-finish-publish` | Off | Explicitly enables finish Push/PR choices locally. |
| `--provider`, `--model`, `--thinking` | None | Passed through to Pi (`--thinking` accepts `off\|minimal\|low\|medium\|high\|xhigh\|max`). |
| `--session-name` | None | Passed to Pi `--name`. |
| `--web-dir` | None | Serves the built dashboard from `/`. |
| `--shutdown-grace-ms` | `3000` | Wait after closing stdin before SIGTERM. |
| `--shutdown-term-ms` | `1000` | Wait after SIGTERM before SIGKILL. |
| `--shutdown-kill-ms` | `1000` | Wait after SIGKILL. |
| `--request-timeout-ms` | `15000` | Per-RPC correlated request timeout. |
| `--startup-timeout-ms` | `10000` | Startup `get_state` deadline. |
| `--replay-buffer-events` | `2000` | Bounded event count. |
| `--replay-buffer-bytes` | `8388608` | Bounded replay size. |
| `--checkpoint-settle-timeout-ms` | `15000` | Wait for `agent_settled` during a checkpoint request. |

Typical local invocation:

```bash
node packages/runner-bridge/dist/cli.js \
  --host 127.0.0.1 --port 4310 \
  --cwd "$TARGET" \
  --extension .local/checkouts/superpowers \
  --extension packages/pi-extension/src/index.ts \
  --web-dir apps/web/dist
```

## Remote runner

The same CLI adds `--remote` for outbound-only operation. The trusted workflow invokes it with
pinned paths and environment metadata.

```bash
CONTROL_PLANE_URL=https://console.example.com \
CONTROL_PLANE_OIDC_AUDIENCE=agent-actions-console-production \
RUN_WORKFLOW_REF=refs/heads/main RUN_WORKFLOW_SHA=<40-hex> \
RUN_REPOSITORY_OWNER=acme RUN_REPOSITORY_NAME=target RUN_REPOSITORY_ID=42 \
RUN_GITHUB_RUN_ID=123 RUN_GITHUB_RUN_ATTEMPT=1 RUN_REF=main RUN_SHA=<40-hex> \
node packages/runner-bridge/dist/cli.js --remote --sandbox \
  --cwd /path/to/checked-out-ref \
  --pi-bin "$AGENT_RESOURCES_DIR/pi/node_modules/.bin/pi" \
  --model opencode-go/kimi-k3.1-pro \
  --session-dir "$RUNNER_TEMP/pi-sessions" \
  --extension /path/to/pinned/superpowers \
  --extension packages/pi-extension/src/index.ts \
  --artifact-dir "$RUNNER_TEMP/runner-artifacts"
```

### Remote flags and environment

| Flag | Environment | Default | Notes |
|---|---|---|---|
| `--remote` | — | Off | Enables outbound mode. |
| `--sandbox` | — | Required on Actions | Isolate Pi and its tools. No unsandboxed fallback. |
| — | `PI_AUTH_JSON` | Required for sandbox | Host provider credentials. The CLI rejects this secret outside sandbox mode. |
| — | `SANDBOX_REGISTRY_HOSTS` | None | [Optional public registry hosts](/operations#runner-isolation) for HTTPS GET/HEAD. |
| `--control-plane-url` | `CONTROL_PLANE_URL` | Required | HTTPS/WSS required for non-loopback. |
| `--oidc-audience` | `CONTROL_PLANE_OIDC_AUDIENCE` | Required with OIDC request env | Matches control-plane audience. |
| — | `RUNNER_OIDC_TOKEN` | None | Static OIDC token for manual/tests; env only. |
| — | `CONTROL_PLANE_RUNNER_TOKEN` | None | Dev/test static token; rejected in production. |
| `--control-plane-run-id` | `RUN_CONTROL_PLANE_RUN_ID` | None | Pending browser-dispatch correlation UUID. |
| `--workflow-ref` | `RUN_WORKFLOW_REF` | None | OIDC-bound workflow ref. |
| `--workflow-sha` | `RUN_WORKFLOW_SHA` | None | OIDC-bound workflow SHA. |
| `--repository-owner` | `RUN_REPOSITORY_OWNER` | Required | GitHub owner. |
| `--repository-name` | `RUN_REPOSITORY_NAME` | Required | GitHub repository name. |
| `--repository-id` | `RUN_REPOSITORY_ID` | Required | Immutable GitHub repository ID. |
| `--github-run-id` | `RUN_GITHUB_RUN_ID` | Required | GitHub Actions run ID. |
| `--github-run-attempt` | `RUN_GITHUB_RUN_ATTEMPT` | Required | GitHub Actions run attempt. |
| `--run-ref` | `RUN_REF` | Required | Trusted target ref or base SHA for resume. |
| `--run-sha` | `RUN_SHA` | Required | Resolved lowercase hex commit. |
| `--target` | `RUN_TARGET` | None | Bounded target checkout path metadata supplied by the trusted workflow. |
| `--objective` | `RUN_OBJECTIVE` | None | Bounded initial objective metadata. |
| `--model` | `RUN_MODEL` | None | Allowlisted model passed to Pi. |
| `--thinking` | `RUN_THINKING_LEVEL` | Model default | Optional Pi effort. For `github-copilot/gpt-6.3-astra`, use `low`, `medium`, `high`, `xhigh`, or `max`. |
| `--execution-mode` | `RUN_EXECUTION_MODE` | None | `inline` or `subagent` metadata. |
| `--start-mode` | `RUN_START_MODE` | `manual` | `manual` or `automatic` host bootstrap metadata. |
| `--supervision-policy` | `RUN_SUPERVISION_POLICY` | `legacy` | `legacy` or `factory_v1` host completion policy metadata. |
| `--allow-finish-publish` | `RUN_FINISH_PUBLISH_ENABLED` | Off | Opt-in local finish publish choices; strict boolean env. Detached CI never offers local merge. |
| `--publication-wait-timeout-ms` | `RUN_PUBLICATION_WAIT_TIMEOUT_MS` | `30000` | Bounded wait for verified publication receipt before `factory_v1` `push_pr` finalization; timeout fails `publication_failed`. |
| `--inactivity-timeout-ms` | `RUN_INACTIVITY_TIMEOUT_MS` | `1800000` | `0` disables; resets on activity. |
| `--awaiting-human-timeout-ms` | `RUN_AWAITING_HUMAN_TIMEOUT_MS` | `1800000` | Separate pending-dialog timeout; never approves. |
| `--deadline-ms` | `RUN_DEADLINE_MS` | `19500000` (325m) | Below GitHub's 6-hour limit. |
| `--artifact-dir` | `RUN_ARTIFACT_DIR` | `.agent-actions-console/artifacts` | Writes `run-summary.json` and `events.jsonl`; use a temp path. |
| `--final-ack-timeout-ms` | `RUN_FINAL_ACK_TIMEOUT_MS` | `15000` | Wait for durable `run_finalized` ack carrying canonical `acceptedOutcome`; fail closed exit `1` on missing/malformed/mismatched/timeout. |
| `--heartbeat-interval-ms` | `RUNNER_HEARTBEAT_INTERVAL_MS` | `15000` | Relay heartbeat interval (optional env override). |
| `--reconnect-base-delay-ms` / `--reconnect-max-delay-ms` | — | `500` / `15000` | Backoff bounds with jitter. |
| `--outbox-max-events` / `--outbox-max-bytes` | — | `10000` / `33554432` | Bounded unacknowledged-event memory. |
| `--settle-timeout-ms` | — | `15000` | Wait for `agent_settled` during normal shutdown. |

OIDC request authentication uses GitHub's `ACTIONS_ID_TOKEN_REQUEST_URL` and
`ACTIONS_ID_TOKEN_REQUEST_TOKEN` environment variables. They must be provided together, and the
audience is required. Secrets are accepted only through the environment, never CLI flags or URLs.

## Control plane

```bash
node apps/control-plane/dist/cli.js --help
```

| Option | Behavior |
|---|---|
| `--retention-cleanup` | Runs run/artifact/audit retention deletion with the current environment and exits, printing JSON counts. |
| `--help`, `-h` | Prints usage. |

The control plane reads configuration strictly from environment variables. Shared dev tokens are
rejected when `NODE_ENV=production` or `CONTROL_PLANE_ENV=production`. Retention cleanup requires a
complete config and an already-migrated database; it does not create tables itself.

Local development example:

```bash
DATABASE_URL=postgres://user:pass@127.0.0.1:5432/aac \
CONTROL_PLANE_OPERATOR_TOKEN='<random at least 16 characters>' \
CONTROL_PLANE_RUNNER_TOKEN='<different random token>' \
PUBLIC_URL=http://127.0.0.1:4320 \
WEB_DIR=apps/web/dist \
node apps/control-plane/dist/cli.js
```

See [Configuration](/reference/configuration) for every environment variable.

## Utility scripts

| Script | Purpose |
|---|---|
| `scripts/prepare-superpowers.sh` | Clone/check out pinned Superpowers into `.local/checkouts/superpowers`. |
| `scripts/ci/install-agent-resources.sh` | Install pinned Pi 1.12.0 and Superpowers 7.1.0 into a local prefix with verification. |
| `scripts/ops/backup.sh [dir]` | Atomically create and verify one paired PostgreSQL + encrypted artifact generation (`pg_dump`/artifact archive/manifest with hashes/counts). |
| `scripts/ops/verify-backup.sh <dir>` | Check private modes, manifest hashes, `pg_restore` dump readability, and artifact archive readability. |
| `scripts/ops/scheduled-backup.sh` | Single scheduled backup job: create/verify, optional encrypted off-host copy, local prune, state, failure alert. |
| `scripts/ops/offhost-copy.sh <dir>` | Encrypt a verified generation with GPG AES-256 and copy/checksum/retain over S3-compatible storage (R2/B2 via `s3-sigv4.py`) or key-only SSH when enabled. |
| `scripts/ops/offhost-fetch.sh --out-dir <dir> [--generation <id>]` | Fetch, SHA-256 verify, GPG-decrypt, safely extract, and validate an encrypted off-host generation from S3 or SSH. |
| `scripts/ops/s3-sigv4.py <put\|head\|get\|verify-sha256\|list\|delete>` | Zero-dependency Python 3 stdlib AWS SigV4 helper used by `offhost-copy.sh` and `offhost-fetch.sh` with mode-`0600` credentials. |
| `scripts/ops/scheduled-retention.sh` | Bounded `--retention-cleanup` with JSON/cutoff/audit-row/append-only/active-preservation verification and alerting. |
| `scripts/ops/monitor.sh` | Content-free operational monitoring and alert/recovery dispatch. |
| `scripts/ops/alert.sh` | Content-free local/webhook/ntfy/slack/discord alerts with optional mode-`0600` Bearer auth, redaction, cooldown, recovery, and `self-test`. |
| `scripts/ops/restore.sh <dir>` | Guarded live restore (`RESTORE_LIVE_CONFIRM=YES`) using host overlay/console services; not for drills. |
| `scripts/ops/restore-drill.sh [dir \| --from-offhost [id]]` | Isolated disposable restore (local or encrypted off-host archive), artifact decryption, and key-rotation drill with cleanup and measured RTO/RPO context. |
| `scripts/ops/install-user-units.sh` | Install console-owned systemd user units, verify one backup timer/no duplicate cron, write approved baseline. |
| `pnpm live:smoke` | Opt-in paid live smoke with real Pi and browser. |
| `pnpm live:phase3` | Opt-in paid Phase 3 design-to-PR acceptance against a disposable repository. |
