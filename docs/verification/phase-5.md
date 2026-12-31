---
title: Phase 5 Production Operations, Recovery, and Monitoring Verification
description: Schedules, paired backups, retention checks, disposable restore/key-rotation drills, content-free alerts, owner decisions, and PASS/BLOCKED exit criteria.
outline: deep
---

# Phase 5 — Production operations, recovery, and monitoring

**Date:** 2026-12-27 (UTC; final host revalidation 2026-12-28 UTC)

**Scope:** Production-readiness Phase 5 only, on the validated single-node deployment after Phases 1–4
and the production Jira/publication cutover. No paid model calls, no production restore, no
production credential rotation, no old-key removal, and no change to unrelated host applications.
Production remained live with its existing rollout flags (`jiraEnabled=true`,
`jiraSyncMode=enabled`, `publishingEnabled=true`).

## Baseline revalidation (before changes)

- **Host/release:** Hostinger VPS (`srv1805532.hstgr.cloud`), checkout
  `/opt/agent-actions-console` at `4e6c423`, running/tagged control-plane image
  `sha256:31d01478cd220b265682fba6482dcff50c524544377f5610b63e9671189f4aa0`, PostgreSQL 18.7,
  loopback `console-ingress` Caddy container, public `/healthz` and `/readyz` healthy/ready.
  Production ingress remained Cloudflare Tunnel -> `http://127.0.0.1:4330` console-ingress ->
  `control-plane:4320`; the base Compose Caddy was not started. `budget-api`, shared `caddy`, and
  `nginx` were untouched.
- **Schedules:** `crontab -l` contained only `docker builder prune` and the unrelated
  `/home/acastillo/tasks-assistant/backup.sh` entry at `03:15` (the baseline note that attributed
  the `03:15` entry to this factory was incorrect; that job belongs to `tasks-assistant`/`kandev`
  and was preserved). No agent-actions-console cron entry, systemd timer, retention job, or
  off-host copy tool existed. User systemd was running with linger enabled and only an unrelated
  `hermes-gateway.service`.
- **Backups:** 11 local paired generations existed under
  `/opt/agent-actions-console/backups/agent-actions-console` with private modes (`0700` dirs, `0600`
  files). No off-host copy, no scheduled retention, and no `retention_cleanup` audit evidence were
  found.
- **Data state:** migrations 1–7 applied (`schema_migrations` max 7); 17 runs, 10,582 events, 87
  commands, 3,855 audit rows initially, 4 work items (all inactive), 35 outbox operations, 4 sync
  states, 8 publication requests, 3 publication receipts, 0 checkpoints, 5 encrypted publication
  artifacts in the artifact volume; 0 active runs and 0 active work items. Retention policy
  configured/effective 30-day runs/artifacts, 365-day audit, 365-day work items.
- **Existing ingress/runbook:** Phase 2 host-local `.local/console-ingress/README.md` recorded the
  Cloudflare/Caddy topology and rollback notes; `docs/operations.md` and
  `docs/deployment/backup-and-retention.md` lacked the Phase 5 schedules, alerts, RPO/RTO, and
  validated disposable drill procedure.

## Owner inputs and decisions (2026-12-27)

| Input | Confirmed decision |
|---|---|
| Off-host destination | Initially selected separate SSH host; owner does not have one yet and explicitly accepted **local same-host paired backups** for now with the off-host setup changeable later. Off-host copy script implemented, tested disabled path, `AAC_OFFHOST_ENABLED=false`; exit criterion **BLOCKED** (follow-up target 2027-01-10). |
| Secret manager | External password/secret manager for the artifact key ring (active + previous keys retained for the full artifact retention window) separately from backups; host-only `0600` `ops.env` outside the repository for non-secret config and private copy. Owner **attested** the artifact key ring is stored in the external vault. Never request/paste credentials in chat. |
| Alert channel | Selected webhook/ntfy, but no notifier endpoint exists yet; owner accepted **local sanitized alerts** (`logs/alerts.log` + journald) for now and will configure a real channel later. Exit criterion **BLOCKED** (follow-up target 2027-01-10). |
| RPO / RTO / owner | RPO **24 hours**, RTO **4 hours**, alert/on-call owner **`acastillo9`**. |
| Maintenance approval | Approved console-owned host changes (scripts/config/systemd user timers/monitoring), one-time production backup/retention verification, and isolated disposable restore/key-rotation drills with Jira/GitHub writes disabled. No production downtime; no production restore; no production credential rotation; no old-key removal. |

## Implemented changes and host settings

Repository files (commits `09f2f63`, `76fef41`, `07aa468`, `57b2670` private-umask hardening,
`cd0b3d0` documentation/runbooks, and `09c0ece` owner cleanup attestation):

- `scripts/ops/common.sh`, `alert.sh`, `verify-backup.sh`, `backup.sh` (enhanced atomic
  generation, manifest SHA-256 + content-free row counts, dump/archive verification),
  `offhost-copy.sh`, `scheduled-backup.sh`, `scheduled-retention.sh`, `monitor.sh`,
  `restore.sh` (guarded live restore using overlay/console services), `restore-drill.sh`,
  `install-user-units.sh`.
- `deploy/ops.env.example`; `deploy/systemd/user/agent-actions-console-{backup,retention,monitor}.{service,timer}`
  and `agent-actions-console-alert.service`.
- `docs/deployment/backup-and-retention.md`, `docs/operations.md`, `docs/architecture.md`,
  `docs/threat-model.md`, `docs/deployment/production.md`, `docs/reference/cli.md`,
  `docs/development/index.md`, `docs/verification/index.md`, `docs/.vitepress/config.ts`,
  `docs/verification/phase-5.md`, `AGENTS.md`.

Host changes (console-scoped only):

- `/home/acastillo/.config/agent-actions-console/ops.env` (`0600`) created from the template with
  `AAC_OFFHOST_ENABLED=false`, `AAC_ALERT_ENABLED=false` (local sanitized alert logging), local
  paths/thresholds, and placeholder off-host/notifier values; no credentials in repository.
- `/home/acastillo/.config/agent-actions-console/offhost_ed25519` dedicated key generated (`0600`,
  public key available for later destination authorization); `/home/acastillo/.local/state/agent-actions-console/`
  private state/log directory (`0700`).
- Installed only console-owned user units into `~/.config/systemd/user/`, enabled exactly one
  backup timer, one retention timer, and one monitor timer, and wrote content-free approved
  baseline (`baseline.env`). Unrelated `hermes-gateway.service` and crontab entries were unchanged.
- Production application containers, `.env.production`, database data, image, and unrelated host
  apps were not restarted/modified except the approved retention cleanup audit rows and a new
  verified local backup generation.

## Schedule results

| Timer | Schedule | State / evidence |
|---|---|---|
| `agent-actions-console-backup.timer` | Daily `03:30` UTC + randomized ≤5m (`Persistent=true`) | Enabled/active/waiting; **exactly one** enabled console backup timer; manual same-service run succeeded (`Result=success`, status 0, 2s). |
| `agent-actions-console-retention.timer` | Daily `04:30` UTC + randomized ≤5m (`Persistent=true`) | Enabled/active/waiting; same-service manual run succeeded (`Result=success`, status 0, 2s). |
| `agent-actions-console-monitor.timer` | Every 15 minutes (`OnCalendar=*:0/15`) | Enabled/active; automated runs at 15:16, 15:30, 15:45, 15:54 UTC succeeded with `failedCount=0`. |

`crontab -l` after setup was unchanged (two unrelated entries only); no duplicate console cron.
`systemctl --user list-unit-files --state=enabled` showed exactly one console backup timer plus the
retention/monitor timers. `scripts/ops/install-user-units.sh` refuses duplicate console cron entries
and verifies one enabled backup timer; monitor also checks schedule uniqueness/activity.

## Backup results (local-only interim)

- Scheduled service produced generation `20261227T151552Z` (`backup_utc=2026-12-27T15:15:53Z`):
  - directory mode `700`; `database.dump`, `artifacts.tgz`, `manifest.txt` all mode `600`;
  - `database.dump` 1,700,793 bytes sha256 `297f7b4d8b1b05013dbfa3229efa303a78482dcd642b22e450f7b6d7703d0a92`;
  - `artifacts.tgz` 9,125 bytes sha256 `a7e8c29bcd6bf1a0a8495b74acd9536e4ce5c070e232d7c45072e79e25b72c61`;
  - manifest counts: `schema_migrations_max=7`, `runs=17`, `run_events=10582`, `commands=87`,
    `audit_log=3858`, `work_items=4`, `jira_outbox_operations=35`,
    `jira_work_item_sync_states=4`, `publication_requests=8`, `publication_receipts=3`,
    `checkpoints=0`.
- `verify-backup.sh` passed private modes, manifest hashes, `pg_restore --list`, and artifact tar
  readability; state `backup-last-success.json` has `status=ok`, `offhost=disabled`,
  `durationSeconds=2`, `prunedLocal=0`.
- Local retention policy 30 days; no old generations pruned during this run.
- **Off-host copy:** not executed (`offhost-last-skipped.json` records local-only interim).
  `offhost-copy.sh` supports GPG AES-256 archive encryption, key-only SSH upload, remote SHA-256
  verification, and scoped remote pruning, but is disabled until the owner provides a separate SSH
  host and vaults the passphrase. Exit criterion **BLOCKED**.

## Retention results

- `systemctl --user start agent-actions-console-retention.service` succeeded (`Result=success`,
  status 0, 2s). CLI JSON counts were all compatible non-negative numbers; **zero** deletions
  (`deletedRuns=0`, `deletedCheckpoints=0`, `deletedArtifactFiles=0`, `deletedAuditRecords=0`,
  `deletedWorkItems=0`, Jira/dispatch/session counts 0) because no records were older than the
  confirmed windows; cutoff checks matched run 30 days, audit 365 days, work items 365 days.
- `retention_cleanup` audit row recorded: latest `id=3859`, `actor_type=system`,
  `actor_login=retention`, `action=retention_cleanup`, `result=success` (verification runs also
  recorded successful rows 3856–3858; all counts 0).
- Append-only enforcement verified in the same run: trigger `audit_log_append_only_trigger`
  `tgenabled=O`, and a rolled-back `UPDATE` attempt failed with `audit_log is append-only`.
- Active runs preserved (0 before/after) and active work items preserved (0 before/after).
  Automated Phase 4/retention tests additionally cover nonzero deletion with active rows retained.

## Disposable restore + key-rotation drill results

Command: `scripts/ops/restore-drill.sh` on the latest verified generation `20261227T151552Z`
(`restore-drill-last-result.json`):

- **Isolation:** separate Compose project `aac-drill-*`/network/volumes, loopback-only unpublished
  port, new random DB/session credentials, dummy GitHub App keys, GitHub endpoints dead loopback,
  `JIRA_ENABLED=false`, `JIRA_SYNC_MODE=disabled`, `PUBLISHING_ENABLED=false`; original private
  artifact key ring used only inside the disposable container for decryption; production never
  restored or modified.
- **Measured recovery:** backup age at drill start **38 minutes** (within 24-hour RPO target);
  restore-to-ready **5 seconds** (within 4-hour RTO technical target); total drill including
  validation, rotation, and cleanup 14 seconds. Human detection/approval/secret retrieval time is
  outside the measured technical restore.
- **Data/schema verification:** schema max `7`, 7 migrations; manifest counts matched exactly:
  runs 17, run_events 10,582, commands 87, audit_log 3,858, work_items 4,
  jira_outbox_operations 35, jira_work_item_sync_states 4, publication_requests 8,
  publication_receipts 3, checkpoints 0 (checkpoint metadata applicable: 0; checkpoint artifact
  rows 0).
- **Artifact decryption:** 5 restored encrypted publication artifacts verified against stored
  bytes/SHA-256 (`publicationArtifacts=5`, `verified=5`, `failed=0`, `missing=0`).
- **Authorization/integration boundaries:** anonymous `/api/runs`, `/api/audit`, `/api/metrics`,
  and `/api/runner/checkpoints/:id` all returned `401`; isolated rollout flags showed Jira and
  publishing disabled and sync disabled. No restored process could dispatch/publish/write Jira
  unintentionally.
- **Disposable key rotation:** restarted only the disposable control plane with a new active key
  and old key as previous; verified old artifact readable with ring and previous-only, old artifact
  rejected by new-active-only, new `checkpoints/` probe readable with active-only, new probe
  rejected by old-only, and key IDs differ. Old keys were not removed. Production keys/credentials
  untouched.
- **Cleanup:** disposable containers 0, volumes 0, loopback port closed; production counts
  unchanged; production `/healthz` and `/readyz` true. No restored control plane left running.
- **Credential recovery/revocation:** documented rotation/revocation procedures reviewed and
  updated for OAuth secret, dispatch/Publisher App keys, Jira webhook/API token, model provider
  credential, artifact keys, off-host SSH/passphrase, and operator/runner sessions. Owner attested
  external-vault storage of the artifact key ring; off-host passphrase vaulting is included in the
  dated owner follow-up (2027-01-10).

## Monitoring and alert results

- `monitor-last-run.json`: `ok=true`, `failedCount=0`, 34 checks recorded (offhost-copy skipped for
  local-only interim; Jira/publication checks active and passing); scheduled timer runs continue
  every 15 minutes with `failedCount=0`.
- Checks cover public/local/control-plane health and readiness; schedule uniqueness/activity;
  container running/health/restart counts; approved image/config baseline drift; disk/inode
  thresholds; PostgreSQL health/size; artifact volume size; backup/retention/offhost age/failure and
  local generation integrity; dispatch failure/timeout spikes; runner offline/disconnected issues;
  publication failure/stuck active states; Jira queue age, retries, dead letters, In Review lag;
  authentication/authorization denial anomaly counts. No content/secrets are read into alerts.
- **Content-free alert verification:** `alert.sh` delivered to a local disposable HTTP capture
  server during simulated monitor failures (`health-public`/`readiness-public` with dead URLs):
  captured payload keys were only `check,event,message,severity,source,text,timestamp`; messages
  contained only fixed check IDs and HTTP status (`HTTP 000`), and a scan for tokens/URLs/
  issue/objective/secret terms was clean. Generic/Slack/Discord/ntfy payload shapes and
  cooldown/recovery behavior were also exercised; `alert.sh self-test` wrote a sanitized
  `logs/alerts.log` entry. Systemd `OnFailure` sanitized alert service is installed.
- **Current channel:** real external channel delivery is not configured
  (`AAC_ALERT_ENABLED=false`, placeholder URL); owner explicitly accepted local sanitized
  `logs/alerts.log`/journald for now. Exit criterion **BLOCKED** (follow-up target 2027-01-10);
  never paste URLs/tokens in chat.

## Exit criteria

| Exit criterion | Status | Evidence |
|---|---|---|
| Exactly one monitored backup schedule and one monitored retention schedule run successfully. | **PASS** | Enabled single backup/retention user timers plus 15-minute monitor; service runs succeeded; `Result=success`/status 0; no console cron; duplicate-cron guard and schedule check. |
| Recent paired backups are copied to the approved encrypted off-host destination. | **BLOCKED (host cutover ready)** | 2026-12-27 baseline had no SSH host (`AAC_OFFHOST_ENABLED=false`). AAC-13 added S3-compatible object storage (`AAC_OFFHOST_BACKEND=s3`, R2/B2 via `s3-sigv4.py`) alongside SSH, remote `.sha256` manifest verification, `offhost-last-failure.json`, and `restore-drill.sh --from-offhost`, verified by local-mock automated tests (`tests/ops/offhost-alerts.test.ts`). Moves to **PASS** once host `ops.env` + mode-`0600` secret files are configured and the cutover checklist below passes on the VPS. |
| Disposable restore proves database/artifact/key-ring recovery and measured RPO/RTO. | **PASS** | Isolated drill `20261227T151552Z`: counts/migrations match, 5/5 artifacts decrypted, key rotation checks pass, anonymous 401s, cleanup complete, production unchanged; backup age 38 min (24h RPO), restore-to-ready 5s (4h RTO target). AAC-13 extends `restore-drill.sh --from-offhost` for encrypted off-host drill validation. |
| Key rotation and credential recovery procedures are validated or explicitly owner-accepted with a dated follow-up. | **PASS** | Disposable active/previous key rotation validated (old readable, new writes new key, old-only/new-only negatives); credential recovery table reviewed/updated (including S3 keys & alert tokens); owner attested external-vault key ring; off-host passphrase/S3 keys must be vaulted on cutover. |
| Alerts reach the selected owner/channel and contain no issue/objective/secrets. | **BLOCKED (host cutover ready)** | 2026-12-27 baseline had no external endpoint (`AAC_ALERT_ENABLED=false`, local sanitized `alerts.log`). AAC-13 added `OnFailure=agent-actions-console-alert.service` on `monitor.service` (matching `backup` and `retention`), recovery notifications on job success, optional mode-`0600` `AAC_ALERT_AUTH_TOKEN_FILE`, defense-in-depth redaction, `alert-last-{success,failure}.json`, and automated local HTTP capture verification across all 4 channels. Moves to **PASS** once host `ops.env` enables a real notifier and `alert.sh self-test` succeeds on the VPS. |
| Runbook documents release, ingress, schedules, alert response, disable/rollback, restore, and accepted single-node limits. | **PASS** | `docs/operations.md`, `docs/deployment/backup-and-retention.md`, `docs/threat-model.md`, `docs/architecture.md`, deployment/reference/development docs updated with S3/R2 off-host + external notifier cutover runbooks; docs gate passed. |

## AAC-13 cutover readiness: S3-compatible off-host backups and external alerts

To remove the two Phase 5 `BLOCKED` operational blockers without requiring a second SSH host,
AAC-13 adds and verifies (using local disposable mock servers and filesystem targets, zero live
cloud credentials):

- **S3-compatible encrypted off-host backend (`scripts/ops/s3-sigv4.py`, `scripts/ops/offhost-copy.sh`,
  `deploy/ops.env.example`):** Zero-extra-dependency Python 3 stdlib AWS SigV4 client supporting
  Cloudflare R2, Backblaze B2, MinIO, and AWS S3 alongside existing SSH (`AAC_OFFHOST_BACKEND=s3|ssh`).
  Preserves client-side GPG AES-256 encryption, local decrypt self-check, remote `.sha256` manifest
  upload and streaming read-back SHA-256 verification, private modes (`0600` credentials and
  passphrase files; HTTPS-only remote endpoints), paginated scoped retention (deleting only expired
  `agent-actions-console-YYYYMMDDTHHMMSSZ.tar.gz.gpg(.sha256)` objects while preserving the current
  generation and unrelated keys), and `offhost-last-failure.json` recording for `monitor.sh`.
- **Off-host disposable restore drill (`scripts/ops/offhost-fetch.sh`, `scripts/ops/restore-drill.sh
  --from-offhost`):** Fetches the latest (or named) encrypted archive + `.sha256` manifest from S3
  or SSH, fails closed on checksum mismatch or wrong passphrase, validates every tar member before
  extracting (rejecting traversal, absolute paths, symlinks/hardlinks/devices, and unexpected files),
  verifies via `verify-backup.sh`, runs the full isolated disposable Compose restore/decryption/key-
  rotation drill, records content-free `source: "offhost"` metadata in
  `restore-drill-last-result.json`, and guarantees temp workspace cleanup on exit or error.
- **External content-free alerts, recovery, and systemd `OnFailure` (`scripts/ops/alert.sh`,
  `deploy/systemd/user/agent-actions-console-monitor.service`, `scripts/ops/{monitor,scheduled-backup,scheduled-retention}.sh`):**
  Wires `OnFailure=agent-actions-console-alert.service` onto all three scheduled console timer units
  (`backup`, `retention`, `monitor`), emits recovery alerts when backup/retention/monitor recover,
  honors `AAC_ALERT_RECOVERY_ENABLED`, supports optional mode-`0600` `AAC_ALERT_AUTH_TOKEN_FILE`
  (passed via private curl `-K` config, never on argv), applies defense-in-depth redaction in
  `sanitize_message()`, and records content-free `alert-last-success.json`/`alert-last-failure.json`
  (never storing webhook URLs or tokens).
- **Automated local-mock test suite (`tests/ops/offhost-alerts.test.ts`):** Verifies S3 SigV4
  upload/verify/paginated pruning/tamper fail-closed, insecure-config rejection, SSH backend +
  `.sha256`, `offhost-fetch.sh` positive & negative (tamper, wrong passphrase, path traversal,
  symlink) cases, `restore-drill.sh --from-offhost` metadata & cleanup, all 4 alert channels
  (`generic`, `ntfy` + Bearer file, `slack`, `discord`), secret redaction, cooldown/recovery/
  `systemd-failure` dedupe, and systemd `OnFailure` unit wiring.

### Host cutover checklist (BLOCKED -> PASS on VPS)

After deploying this release to `/opt/agent-actions-console` on the VPS, complete the steps in
[backup, retention, and rotation](/deployment/backup-and-retention#off-host-encrypted-copy-s3-compatible-r2b2-or-ssh)
and verify:

```bash
# 1. Populate mode-0600 secrets (escrowed in external vault, never in git/chat):
#    /home/acastillo/.config/agent-actions-console/secrets/backup-passphrase (0600)
#    /home/acastillo/.config/agent-actions-console/secrets/offhost-s3.env    (0600)
#    /home/acastillo/.config/agent-actions-console/secrets/alert-auth-token  (0600, optional)
# 2. Update /home/acastillo/.config/agent-actions-console/ops.env (0600) with
#    AAC_OFFHOST_ENABLED=true, AAC_OFFHOST_BACKEND=s3, AAC_OFFHOST_S3_*,
#    AAC_ALERT_ENABLED=true, AAC_ALERT_CHANNEL_TYPE, and AAC_ALERT_WEBHOOK_URL.

# 3. Reinstall user units (activates OnFailure on monitor.service) and refresh baseline:
cd /opt/agent-actions-console
scripts/ops/install-user-units.sh
systemctl --user cat agent-actions-console-{backup,retention,monitor}.service | grep OnFailure

# 4. Verify live content-free external alert delivery:
set -a; . /home/acastillo/.config/agent-actions-console/ops.env; set +a
scripts/ops/alert.sh self-test
jq . /home/acastillo/.local/state/agent-actions-console/alert-last-success.json

# 5. Verify encrypted off-host backup copy and checksum-verified remote retention:
systemctl --user start agent-actions-console-backup.service
jq . /home/acastillo/.local/state/agent-actions-console/offhost-last-success.json

# 6. Prove end-to-end encrypted off-host recovery on isolated disposable resources:
scripts/ops/restore-drill.sh --from-offhost
jq '{status,source,offhostBackend,generation,restoreToReadySeconds}' \
  /home/acastillo/.local/state/agent-actions-console/restore-drill-last-result.json

# 7. Confirm monitor sees both criteria green:
systemctl --user start agent-actions-console-monitor.service
jq '{ok,failedCount,offhostEnabled,offhostBackend,alertEnabled}' \
  /home/acastillo/.local/state/agent-actions-console/monitor-last-run.json
```

Once steps 4–7 succeed on the VPS (`alert-last-success.json` `status="ok"` with external delivery
confirmed by the alert owner, `offhost-last-success.json` `status="ok"`, `restore-drill-last-result.json`
`status="ok"` with `source="offhost"`, and `monitor-last-run.json` `ok=true` with `offhost-age` and
`offhost-failure` passing), both `BLOCKED` exit criteria transition to **PASS**.

## Automated verification gate

Run with Node 22.23.1 after the scripts/docs changes (no paid model calls):

| Command | Result | Summary |
|---|---|---|
| `bash -n scripts/ops/*.sh` | PASS | All 11 operations scripts parsed; executed backup/retention/restore-drill/monitor/alert verification on the host. |
| `pnpm lint` | PASS | ESLint flat config, 0 errors/warnings. |
| `pnpm typecheck` | PASS | Protocol + runner-bridge + control-plane build; pi-extension/web/tests/docs `--noEmit` checks passed. |
| `pnpm test` | PASS | 72 files, **351 passed, 1 skipped** (352 total; skipped pinned-Pi contract fallback). |
| `pnpm build` | PASS | `tsc -b` packages; Vite build 155 modules. |
| `pnpm docs:test` | PASS | VitePress build; 7 preview browser tests + 1 dev-server regression test. |
| `pnpm test:integration` | PASS | 11 files, **47 passed**. |
| `pnpm --filter @agent-actions-console/web test:e2e` | PASS | Rebuild + Playwright **5 passed**. |

## Reproduce (sanitized)

```bash
# Host schedule and state checks
systemctl --user list-timers --all --no-pager | grep -E 'agent-actions|NEXT'
systemctl --user list-unit-files --state=enabled --no-pager | grep agent-actions
crontab -l
systemctl --user start agent-actions-console-backup.service
systemctl --user start agent-actions-console-retention.service
systemctl --user start agent-actions-console-monitor.service
journalctl --user -u agent-actions-console-backup -u agent-actions-console-retention -u agent-actions-console-monitor --no-pager -n 50
jq . /home/acastillo/.local/state/agent-actions-console/monitor-last-run.json

# Verify/backup/drill from the release checkout (after loading host ops.env privately)
cd /opt/agent-actions-console
set -a; . /home/acastillo/.config/agent-actions-console/ops.env; set +a
scripts/ops/verify-backup.sh backups/agent-actions-console/<generation>
scripts/ops/restore-drill.sh

# Alert content check (local capture only; never paste real webhook URLs)
scripts/ops/alert.sh self-test
```

## Final host state revalidation (2026-12-28 UTC)

Read-only revalidation after Phase 5 documentation/evidence commits confirmed:

- Production checkout `/opt/agent-actions-console` at `09c0ece97e8a447286dcc41268a5fcd86b8fcd6b`;
  running/tagged control-plane image unchanged at
  `sha256:31d01478cd220b265682fba6482dcff50c524544377f5610b63e9671189f4aa0` (restart count 0).
- Public `https://console.acastillo.dev/healthz` and `/readyz` healthy/ready; rollout flags
  `jiraEnabled=true`, `jiraDryRun=false`, `jiraSyncMode=enabled`, `publishingEnabled=true`;
  unauthenticated `/api/runs`, `/api/audit`, and `/api/metrics` return `401`; security headers
  present.
- Timers enabled/active: `agent-actions-console-{backup,retention,monitor}.timer`; unrelated
  `tasks-assistant` `03:15` cron and `docker builder prune` entries unchanged.
- Latest content-free state: backup generation `20261228T033329Z` `status=ok` with
  `offhost=disabled`; retention `status=ok` at `2026-12-28T04:31:32Z`; monitor `ok=true`,
  `failedCount=0`, 34 checks; `offhost-last-skipped.json` present; `restore-drill-last-result.json`
  matches the 2026-12-27 drill evidence.
- Host-only `ops.env` and `.env.production` mode `0600`; `offhost_ed25519`/`.pub` present mode
  `0600`; `secrets/` directory exists but is empty (backup passphrase not yet created because
  off-host copy is disabled); host-local `docker-compose.proxy.yml` present and
  `.local/console-ingress/README.md` present.
- `console-ingress` and `control-plane` containers verified read-only root filesystem,
  `cap_drop: ALL`, and `no-new-privileges`; base Compose Caddy not started; unrelated `budget-api`,
  shared `caddy`, and `nginx` still running.

## Owner cleanup attestation (2026-12-27)

The owner reported deleting the remaining disposable GitHub App registrations from Phase 3/4
(`aac-phase4-publisher-20261226` ID `6417183`, and `aac-phase3-publisher` ID `6366879`); the
production `aac-production-publisher` App (`6418365`) and dispatch App `aac-pdn` (`6330513`) remain
in use. This is an owner attestation; the agent did not independently API-verify the registrations
after deletion. This closes the Phase 4 user-only GitHub UI cleanup item.

## Rollback, residual risks, and limits

- **Rollback:** disable/remove only the console user timers/units (`systemctl --user disable --now
  agent-actions-console-{backup,retention,monitor}.timer`); no prior console schedule existed to
  restore. Do not restore over production, rotate production credentials, or remove old keys
  without a separate explicit approval. Application-level rollback controls remain
  `PUBLISHING_ENABLED=false`, `JIRA_ENABLED=false`, `JIRA_SYNC_MODE=disabled`. Phase 5 did not
  change production image/env/DB data except the approved retention audit rows.
- **Blocked residuals (owner accepted interim / dated follow-up 2027-01-10):** no off-host backup
  copy yet (host loss also loses backups); no external alert-channel delivery yet (local sanitized
  `logs/alerts.log`/journald only); artifact key ring vault storage is owner-attested and cannot be
  independently verified by the agent; future off-host passphrase still needs vaulting.
- **Measurement limits:** reported RPO/RTO are technical drill measurements (38-minute latest
  backup age, 5-second restore-to-ready); they exclude human detection, approval, and secret
  retrieval time. One small current dataset was drilled; larger future datasets should repeat the
  drill and review the 4-hour RTO expectation.
- **Accepted architecture limits:** single-node/no HA, one Jira site initially, best-effort
  redaction (not complete secret detection), trusted repositories/refs only, explicit human
  design/plan/finish/publish approvals, no auto-merge/Jira Done, no auto-requeue/auto-resume.
  Multi-instance HA/multi-region is out of scope and requires a separate architecture project.
