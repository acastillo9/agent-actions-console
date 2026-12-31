---
title: Backup, Retention, and Rotation
description: Run scheduled backups, retention cleanup, content-free monitoring, disposable restore/key-rotation drills, and credential recovery.
outline: deep
---

# Backup, retention, and key rotation

Production stores durable state in two places that must be protected together:

1. **PostgreSQL** — runs, events, commands, sessions (hashed), dispatch requests, audit, Jira
   work-item/outbox/sync metadata, and publication metadata/receipts.
2. **Encrypted artifact volume** — AES-256-GCM encrypted checkpoint and publication bundle blobs.

The artifact encryption key ring lives in the secret manager/environment configuration, not in the
backup. A backup without the matching keys cannot decrypt artifacts. **Keep the active and previous
keys in the approved external secret manager, separately from backups, for at least the full
artifact retention window.**

## Phase 5 production operations model

The validated single-node deployment uses host-owned operations scripts and three console-scoped
systemd **user** timers. The unrelated `tasks-assistant`/`kandev` cron job at `03:15` is not part of
this console and must be preserved; there is no console cron entry.

| Schedule (UTC) | Unit | Purpose |
|---|---|---|
| Daily `03:30` (+ randomized ≤5m, `Persistent=true`) | `agent-actions-console-backup.timer` → `.service` | One paired PostgreSQL + artifact backup generation, verification, optional encrypted off-host copy, local retention, alert on failure |
| Daily `04:30` (+ randomized ≤5m, `Persistent=true`) | `agent-actions-console-retention.timer` → `.service` | One `--retention-cleanup` run with bounded timeout, JSON/cutoff/audit/active-data verification, alert on failure |
| Every 15 minutes (`OnCalendar=*:0/15`) | `agent-actions-console-monitor.timer` → `.service` | Content-free operational checks and alert/recovery dispatch |
| On timer/service failure | `agent-actions-console-alert.service` | Generic sanitized failure alert (`OnFailure` on backup, retention, and monitor services) if a job exits abnormally |

Host paths:

| Path | Contents |
|---|---|
| `/opt/agent-actions-console` | Release checkout, Compose files, scripts, `.env.production` (`0600`) |
| `/opt/agent-actions-console/backups/agent-actions-console/<UTC timestamp>/` | Private local paired generation (`0700` dir; `0600` files) |
| `/home/acastillo/.config/agent-actions-console/ops.env` | Host-only operations config (`0600`, outside repository); copy from `deploy/ops.env.example` |
| `/home/acastillo/.config/agent-actions-console/offhost_ed25519` (+ `.pub`) | Dedicated SSH key pair when using `AAC_OFFHOST_BACKEND=ssh` (`0600`) |
| `/home/acastillo/.config/agent-actions-console/secrets/offhost-s3.env` | S3-compatible credentials (`AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, mode `0600`) when using `AAC_OFFHOST_BACKEND=s3` (Cloudflare R2 / Backblaze B2); vaulted externally |
| `/home/acastillo/.config/agent-actions-console/secrets/backup-passphrase` | Backup archive GPG AES-256 passphrase file (`0600`), **create when off-host copy is enabled**; separate from backups and vaulted externally |
| `/home/acastillo/.config/agent-actions-console/secrets/alert-auth-token` | Optional Bearer token file (`0600`, `AAC_ALERT_AUTH_TOKEN_FILE`) for private `ntfy` topics or authenticated `generic` webhooks |
| `/home/acastillo/.local/state/agent-actions-console/` | Content-free job state JSON, baseline, and private `logs/` directory (`alerts.log`, job logs) with `0700`/`0600` modes |

**Recovery objectives and owners (confirmed 2026-12-27):** RPO **24 hours**, RTO **4 hours**;
on-call/alert owner **`acastillo9`**. Single-node deployment has no HA; HA/multi-region failover
requires a separate architecture project.

**Approved interim exception and cutover readiness (AAC-13):** Initial Phase 5 validation on
2026-12-27 accepted local paired backups and sanitized local alerts (`alerts.log` + user journal)
while off-host copy and external alert delivery remained **BLOCKED** exit criteria pending host
configuration. `scripts/ops/offhost-copy.sh` now supports both **S3-compatible object storage**
(`AAC_OFFHOST_BACKEND=s3`, e.g., Cloudflare R2 or Backblaze B2 via zero-dependency
`scripts/ops/s3-sigv4.py`) and **SSH** (`AAC_OFFHOST_BACKEND=ssh`), `scripts/ops/restore-drill.sh
--from-offhost` validates off-host recovery on disposable resources, and `scripts/ops/alert.sh` plus
all three timer services support verified content-free external alerts, recovery notifications, and
systemd `OnFailure` delivery. Both criteria remain disabled by default in `deploy/ops.env.example`
until host `ops.env` is configured using the cutover runbooks below; no credentials or keys belong
in chat or the repository.

## Install/verify timers and baseline

```bash
# On the host, after populating the host-only ops.env from deploy/ops.env.example (mode 0600):
scripts/ops/install-user-units.sh
systemctl --user list-timers --all --no-pager | grep -E 'agent-actions|NEXT'
systemctl --user list-unit-files --state=enabled --no-pager | grep agent-actions
crontab -l   # verify no duplicate console cron entry; preserve unrelated entries
```

`install-user-units.sh` copies only `agent-actions-console-*` units into
`~/.config/systemd/user/`, refuses a duplicate console cron entry, requires exactly one enabled
backup timer, and writes a content-free approved baseline (image IDs/hashes/restart counts) used by
monitoring drift checks. The baseline was refreshed at the last approved deployment; refresh it
again after an approved deploy so monitoring does not report expected drift.

Manual verification runs the same oneshot services the timers start:

```bash
systemctl --user start agent-actions-console-backup.service
systemctl --user start agent-actions-console-retention.service
systemctl --user start agent-actions-console-monitor.service
journalctl --user -u agent-actions-console-backup -u agent-actions-console-retention -u agent-actions-console-monitor --no-pager -n 50
jq . /home/acastillo/.local/state/agent-actions-console/monitor-last-run.json
```

State files are content-free JSON (`backup-last-success.json`, `retention-last-success.json`,
`offhost-last-success.json`/`offhost-last-skipped.json`/`offhost-last-failure.json`,
`alert-last-success.json`/`alert-last-failure.json`, `restore-drill-last-result.json`,
`monitor-last-run.json`, plus failure markers). They contain counts, timestamps, hashes, sizes,
HTTP status codes, and fixed codes only (never bucket URLs, webhook URLs, keys, or passphrases).
Human-readable sanitized logs (`alerts.log`, backup/retention/restore-drill/operations logs) live
under `/home/acastillo/.local/state/agent-actions-console/logs/`; cooldown/active alert markers
live under the state directory `alerts/`.

## Backup

The scheduled job calls `scripts/ops/backup.sh [backup-dir]` with the Compose env file and the
host-local proxy overlay when present, writes an atomic staging directory, and produces:

- `database.dump` — `pg_dump -Fc` custom-format PostgreSQL dump (`0600`).
- `artifacts.tgz` — archive of the encrypted artifact volume (`0600`).
- `manifest.txt` — UTC timestamp, SHA-256 hashes, schema migration max, content-free row counts for
  key tables, and a key-ring note (`0600`).

The generator and `scripts/ops/verify-backup.sh` verify private modes, manifest hashes,
`pg_restore --list` dump readability, and artifact tar readability. Back up PostgreSQL and artifacts
together; restoring mismatched generations can leave metadata pointing to missing or wrong blobs.
`scheduled-backup.sh` verifies each generation, runs off-host copy when enabled, prunes only UTC
timestamped console generations older than `AAC_BACKUP_LOCAL_KEEP_DAYS` (default 30), and records
success/failure state plus a sanitized alert.

### Off-host encrypted copy (S3-compatible R2/B2 or SSH)

`scripts/ops/offhost-copy.sh` creates one client-side GPG AES-256 symmetric encrypted archive
(`agent-actions-console-<YYYYMMDDTHHMMSSZ>.tar.gz.gpg`, S2K mode 3 / SHA-512) per verified
generation, self-checks decryption locally, writes a companion `.sha256` manifest, uploads both to
the configured off-host backend, verifies remote SHA-256 integrity, prunes only console-prefixed
timestamped archives older than `AAC_BACKUP_OFFHOST_KEEP_DAYS` (default 30, never removing the
current generation or unrelated objects), and writes content-free `offhost-last-success.json` (or
`offhost-last-failure.json` on any error so `monitor.sh` alerts via `offhost-failure`). Credentials
and passphrases stay in host-side `0600` files outside the repository, never in git, argv, logs, or
state JSON.

#### Cutover runbook: S3-compatible object storage (Cloudflare R2 / Backblaze B2, recommended)

Uses the built-in zero-extra-dependency Python 3 stdlib AWS SigV4 helper
(`scripts/ops/s3-sigv4.py`); no `aws` CLI or `rclone` installation is required on the VPS.

1. **Provision a private bucket and least-privilege key:**
   - **Cloudflare R2:** create a private bucket (no public/custom-domain access) and an API token
     with **Object Read & Write** restricted to that single bucket. Endpoint:
     `https://<account-id>.r2.cloudflarestorage.com`, region: `auto`, addressing style: `path`.
   - **Backblaze B2:** create a private bucket and an application key restricted to that bucket
     with read/write/list/delete permissions. Endpoint: `https://s3.<region>.backblazeb2.com`,
     region: `<region>`, addressing style: `path`.
2. **Create the mode-`0600` secret files on the VPS and escrow both in your external secret manager
   separately from backups:**
   ```bash
   install -d -m 700 /home/acastillo/.config/agent-actions-console/secrets
   # Generate a high-entropy backup passphrase (save a copy in the external vault!):
   umask 077
   openssl rand -base64 48 > /home/acastillo/.config/agent-actions-console/secrets/backup-passphrase
   chmod 600 /home/acastillo/.config/agent-actions-console/secrets/backup-passphrase

   # Create mode-0600 S3 credentials file privately (never commit or paste in chat):
   cat > /home/acastillo/.config/agent-actions-console/secrets/offhost-s3.env <<'EOF'
   AWS_ACCESS_KEY_ID=<bucket-scoped-access-key-id>
   AWS_SECRET_ACCESS_KEY=<bucket-scoped-secret-access-key>
   EOF
   chmod 600 /home/acastillo/.config/agent-actions-console/secrets/offhost-s3.env
   ```
3. **Update host-only `/home/acastillo/.config/agent-actions-console/ops.env` (mode `0600`):**
   ```dotenv
   AAC_OFFHOST_ENABLED=true
   AAC_OFFHOST_BACKEND=s3
   AAC_OFFHOST_S3_ENDPOINT=https://<account-id>.r2.cloudflarestorage.com
   AAC_OFFHOST_S3_BUCKET=<private-backup-bucket>
   AAC_OFFHOST_S3_PREFIX=agent-actions-console
   AAC_OFFHOST_S3_REGION=auto
   AAC_OFFHOST_S3_ADDRESSING_STYLE=path
   AAC_OFFHOST_S3_CREDENTIALS_FILE=/home/acastillo/.config/agent-actions-console/secrets/offhost-s3.env
   AAC_BACKUP_PASSPHRASE_FILE=/home/acastillo/.config/agent-actions-console/secrets/backup-passphrase
   AAC_BACKUP_OFFHOST_KEEP_DAYS=30
   ```
4. **Execute and verify off-host copy + off-host disposable restore drill:**
   ```bash
   systemctl --user start agent-actions-console-backup.service
   jq . /home/acastillo/.local/state/agent-actions-console/offhost-last-success.json
   # Verify end-to-end encrypted off-host fetch, SHA-256 verification, GPG decrypt, and isolated restore:
   cd /opt/agent-actions-console
   set -a; . /home/acastillo/.config/agent-actions-console/ops.env; set +a
   scripts/ops/restore-drill.sh --from-offhost
   jq '{status,source,offhostBackend,generation,restoreToReadySeconds}' \
     /home/acastillo/.local/state/agent-actions-console/restore-drill-last-result.json
   systemctl --user start agent-actions-console-monitor.service
   jq '{ok,failedCount,offhostEnabled,offhostBackend}' \
     /home/acastillo/.local/state/agent-actions-console/monitor-last-run.json
   ```
   Confirm `offhost-last-success.json` has `status: "ok"` and `backend: "s3"`,
   `restore-drill-last-result.json` has `status: "ok"` and `source: "offhost"`, and
   `monitor-last-run.json` reports `offhost-age` and `offhost-failure` passing (`failedCount: 0`).
   Note: single-object S3 `PUT` supports encrypted archives up to 5 GiB (matching the 5 GiB DB/artifact
   monitoring warning thresholds).

#### Alternative backend: separate SSH host (`AAC_OFFHOST_BACKEND=ssh`)

When using a separate SSH host instead of S3-compatible storage:

1. Authorize the dedicated SSH key at
   `/home/acastillo/.config/agent-actions-console/offhost_ed25519` (`.pub`) on the separate host.
2. Create and externally vault the mode-`0600` passphrase file (`AAC_BACKUP_PASSPHRASE_FILE`), set
   `AAC_OFFHOST_BACKEND=ssh`, populate `AAC_OFFHOST_SSH_*` and `AAC_OFFHOST_REMOTE_DIR` in
   `ops.env`, and set `AAC_OFFHOST_ENABLED=true`.
3. Run `systemctl --user start agent-actions-console-backup.service` and
   `scripts/ops/restore-drill.sh --from-offhost`; verify `offhost-last-success.json`, remote
   `.sha256` manifest verification, and `monitor-last-run.json`.
4. Verify the remote host-key fingerprint out-of-band after first connection; SSH uses
   `StrictHostKeyChecking=accept-new` with a private `known_hosts` file.

Until host `ops.env` enables either backend, `AAC_OFFHOST_ENABLED=false` records
`offhost-last-skipped.json` and monitoring reports `offhost-copy` skipped (exit criterion
**BLOCKED**).

## Retention cleanup

```bash
docker compose --env-file .env.production \
  -f docker-compose.yml -f docker-compose.proxy.yml \
  exec -T control-plane \
  node apps/control-plane/dist/cli.js --retention-cleanup
```

`scheduled-retention.sh` runs this with a bounded timeout and verifies:

- CLI output is valid JSON with non-negative count fields and valid cutoff timestamps.
- Cutoffs match the confirmed owner policy: runs/artifacts **30 days**, work items **365 days**,
  append-only audit metadata **365 days**.
- A new `audit_log` row with `action=retention_cleanup`, `result=success` exists after the run.
- The append-only audit trigger is enabled and a rolled-back UPDATE attempt fails with
  `audit_log is append-only`.
- Active (`ended_at IS NULL`) runs and active work-item counts are unchanged.

What it deletes matches `docs/operations.md`: ended runs/events/commands/checkpoints/artifact blobs
older than 30 days, processed Jira receipts after run retention, terminal outbox payloads after run
retention (preserving dedupe/hash/external metadata), inactive Jira work items/closed dispatch
requests after 365 days (active preserved), audit rows older than 365 days, and expired
sessions/OAuth states/OIDC replays. GitHub Actions artifact uploads retain their separate 7-day
retention.

## Disposable restore and key-rotation drill

Never run production restore or production key rotation as a drill. For validation use:

```bash
# Drill the latest (or specified) local generation:
scripts/ops/restore-drill.sh [backup-generation-dir]

# Drill the latest (or specified) encrypted off-host archive (S3 or SSH):
scripts/ops/restore-drill.sh --from-offhost [YYYYMMDDTHHMMSSZ|archive-name]
```

`restore-drill.sh` selects a verified local generation—or, with `--from-offhost`, invokes
`scripts/ops/offhost-fetch.sh` to download the encrypted `.tar.gz.gpg` archive and its `.sha256`
manifest from the configured off-host backend (`s3` or `ssh`), fail-closed verify the SHA-256
before decryption, decrypt with `AAC_BACKUP_PASSPHRASE_FILE` (`0600`), strictly validate every tar
member (rejecting absolute paths, `..` traversal, symlinks/hardlinks/devices, and unexpected files),
extract into a private auto-cleaned temp workspace (`0700`/`0600`), and run `verify-backup.sh`
before spinning up isolated resources. Its `EXIT` cleanup trap is armed prior to off-host fetch so
decrypted backup data is always removed on exit or error. It then creates a separate disposable
Compose project and network/volumes, publishes only a loopback port, builds a sanitized disposable
copy of the base Compose file (removing the `.env.production` `env_file` mount so unrelated
production credentials are not loaded), uses new random DB/session secrets and dummy GitHub keys,
points GitHub endpoints at dead loopback, sets `JIRA_ENABLED=false`, `JIRA_SYNC_MODE=disabled`,
`PUBLISHING_ENABLED=false`, and uses the original private artifact key ring only to decrypt restored
artifacts. Operational prerequisites on the host: `bash`, `docker compose`, `jq`, `timeout`,
`flock`, `python3` (required by `restore-drill.sh` and `s3-sigv4.py`), `gpg`, and `ssh` (when using
the SSH backend). It:

1. Restores `database.dump` and `artifacts.tgz` into the disposable stack, starts the control plane,
   and measures restore-to-ready time.
2. Verifies migrations 1–7, manifest row counts (runs/events/commands/audit/work items/outbox/sync/
   publication requests/receipts/checkpoints), rollout flags disabled, and anonymous `401` on
   `/api/runs`, `/api/audit`, `/api/metrics`, and `/api/runner/checkpoints/:id`.
3. Decrypts restored encrypted publication/checkpoint artifacts with the original key ring and
   verifies stored SHA-256/byte lengths.
4. Recreates only the disposable control plane with a new active artifact key plus the old key as
   previous, then verifies old artifacts decrypt with the ring/previous key, old artifacts are
   rejected by new-active-only, new probe writes under `checkpoints/` use the new key ID, and old-only
   rejects new writes. Old keys are **never removed** by the drill.
5. Removes disposable containers/volumes/temp secrets (including any off-host decrypted staging
   directory), verifies the loopback port is closed, and verifies production counts/health/readiness
   are unchanged. Recorded result: `restore-drill-last-result.json` (content-free, including
   `source: "local"|"offhost"` and, for off-host drills, `offhostBackend`, `offhostArchive`, and
   `offhostArchiveSha256`).

Production `scripts/ops/restore.sh <backup-dir>` is guarded by `RESTORE_LIVE_CONFIRM=YES` and is
only for an explicitly approved recovery maintenance plan. It uses the host overlay/`console-ingress`
when present and never starts the base Compose Caddy on ports 80/443. Never restore over production
without separate explicit approval.

## Artifact encryption key rotation

1. Generate a new 32-byte key (base64 or 64-hex) and update the approved external secret manager.
2. In the target deployment set `ARTIFACT_ENCRYPTION_KEY` to the new key and move the old key into
   `ARTIFACT_ENCRYPTION_PREVIOUS_KEYS` (comma-separated), restart only the approved target, and
   verify new writes use the new key ID while old artifacts remain readable.
3. Remove a retired key from previous keys only after every artifact encrypted with it has expired
   and been deleted by retention cleanup, and only with separate explicit approval.
4. Tampered blobs fail GCM authentication. Missing keys fail closed.

The disposable drill validates steps 1–2 and all negative key-id checks without touching
production credentials or keys.

## Monitoring and alerts

`scripts/ops/monitor.sh` (systemd user timer every 15 minutes) checks and records content-free
status in `monitor-last-run.json`:

- Public, local-ingress, and control-plane `/healthz`; public and internal `/readyz`.
- Console schedule uniqueness/activity (exactly one backup timer plus active retention/monitor
  timers); container running/health; restart counts; approved image/config baseline drift.
- Root filesystem disk/inode thresholds; PostgreSQL `pg_isready`, database size, and artifact volume
  size thresholds.
- Backup/off-host/retention success age and failure markers, latest local generation presence/private
  modes.
- Dispatch timeout/failure spike counts; runner unreachable/currently disconnected counts;
  publication failures and stuck active leased states.
- Jira work-item queue age, outbox retry count, dead letters, pending queue age, and verified-PR to
  In Review lag (when Jira rollout is enabled).
- Authentication/authorization denial anomaly counts in a bounded window (no actors/content).

Alerts contain only source, event, severity, fixed check ID, timestamp, and fixed/count/age text
(no issue keys, objectives, prompts, sessions, actor identities, tokens, URLs, or secrets;
`alert.sh` also applies defense-in-depth redaction in `sanitize_message()`). The monitor sends each
failure once per cooldown (`AAC_ALERT_COOLDOWN_MINUTES`, default 60), records local sanitized
`alerts.log`, writes content-free `alert-last-success.json`/`alert-last-failure.json` (never
storing webhook URLs or tokens), and emits recovery when checks or scheduled jobs clear
(`AAC_ALERT_RECOVERY_ENABLED`, covering monitor checks plus `backup-failed`, `retention-failed`,
`monitor-internal-error`, and `systemd-failure`). `scripts/ops/alert.sh` supports `generic`,
`ntfy`, `slack`, and `discord` webhook payloads, plus optional mode-`0600`
`AAC_ALERT_AUTH_TOKEN_FILE` (Bearer auth passed via private `0600` curl config, never on argv).
All three scheduled timer units (`backup`, `retention`, and `monitor`) wire
`OnFailure=agent-actions-console-alert.service` (sanitized generic failure; deduplicated against
any recent job alert within 5 minutes).

#### Cutover runbook: external content-free alert channel

1. **Choose a channel and provision a private webhook/topic URL** (never commit or paste in chat):
   - **`ntfy`** (self-hosted or `ntfy.sh` private topic): `AAC_ALERT_CHANNEL_TYPE=ntfy`,
     `AAC_ALERT_WEBHOOK_URL=https://ntfy.sh/<private-topic>` (or private host), and optionally save
     your Bearer token in mode-`0600`
     `/home/acastillo/.config/agent-actions-console/secrets/alert-auth-token` and set
     `AAC_ALERT_AUTH_TOKEN_FILE` to that path.
   - **`slack`**: `AAC_ALERT_CHANNEL_TYPE=slack`,
     `AAC_ALERT_WEBHOOK_URL=https://hooks.slack.com/services/...` (payload `{"text": "..."}`).
   - **`discord`**: `AAC_ALERT_CHANNEL_TYPE=discord`,
     `AAC_ALERT_WEBHOOK_URL=https://discord.com/api/webhooks/...` (payload `{"content": "..."}`).
   - **`generic`** (custom HTTPS webhook receiver): `AAC_ALERT_CHANNEL_TYPE=generic`,
     `AAC_ALERT_WEBHOOK_URL=https://...` (payload `{source,event,severity,check,message,timestamp,text}`),
     plus optional `AAC_ALERT_AUTH_TOKEN_FILE`.
2. **Update host-only `/home/acastillo/.config/agent-actions-console/ops.env` (mode `0600`):**
   ```dotenv
   AAC_ALERT_ENABLED=true
   AAC_ALERT_CHANNEL_TYPE=ntfy
   AAC_ALERT_WEBHOOK_URL=https://CHANGE_ME_REAL_NOTIFIER_URL
   AAC_ALERT_AUTH_TOKEN_FILE=/home/acastillo/.config/agent-actions-console/secrets/alert-auth-token
   AAC_ALERT_COOLDOWN_MINUTES=60
   AAC_ALERT_RECOVERY_ENABLED=true
   ```
   (Leave `AAC_ALERT_AUTH_TOKEN_FILE=` empty for Slack/Discord incoming webhooks or unauthenticated
   endpoints.)
3. **Reinstall console user units so `monitor.service` has `OnFailure` active, then self-test:**
   ```bash
   cd /opt/agent-actions-console
   scripts/ops/install-user-units.sh
   set -a; . /home/acastillo/.config/agent-actions-console/ops.env; set +a
   scripts/ops/alert.sh self-test
   jq . /home/acastillo/.local/state/agent-actions-console/alert-last-success.json
   systemctl --user start agent-actions-console-monitor.service
   jq '{ok,failedCount,alertEnabled,offhostEnabled,offhostBackend}' \
     /home/acastillo/.local/state/agent-actions-console/monitor-last-run.json
   ```
   Verify the test notification arrives on your chosen channel with only fixed/content-free text,
   `alert-last-success.json` records `status: "ok"` and a `2xx` `httpStatus`, and
   `systemctl --user cat agent-actions-console-{backup,retention,monitor}.service | grep OnFailure`
   confirms all three services trigger `agent-actions-console-alert.service`.

Until host `ops.env` sets `AAC_ALERT_ENABLED=true` and `alert.sh self-test` succeeds against a real
channel, `AAC_ALERT_ENABLED=false` records sanitized local alerts only (exit criterion
**BLOCKED**).

### Alert response (owner: `acastillo9`)

| Alert class | First response | Recovery/rollback |
|---|---|---|
| `health-*`, `readiness-*`, `container-*` | Inspect `docker ps`, loopback/ingress/public curls, `journalctl --user` and control-plane logs without printing env; verify Cloudflare tunnel and `console-ingress`. | Restart only the affected console service/container using overlay commands; roll back image tag if a release caused it; never start base Compose Caddy on host ports 80/443. |
| `image-config-drift`, `baseline-missing` | Compare running image/tagged image and hashes with the approved baseline; confirm whether an approved deploy happened. | If expected, refresh baseline via `install-user-units.sh`; if unexpected, investigate and roll back/redeploy with approval. |
| `disk-usage`, `inode-usage`, `postgres-storage`, `artifact-volume` | Identify growth (`docker system df`, DB/volume sizes); clean only console-owned orphan temp files after inspection. | Run retention backup/cleanup with approval; do not delete unrelated host apps/volumes. |
| `backup-*`, `offhost-*`, `retention-*` | Read `journalctl --user` and state failure marker stage; fix cause (disk, Compose/service, config). | Re-run the oneshot service; verify state JSON/audit row; never mark success by deleting evidence. |
| `dispatch-failures`, `runner-offline`, `publication-*` | Inspect admin `/api/audit`/runs/metrics and sanitized logs for failure codes; confirm GitHub/runner status. | Retry only explicit supported operations; never auto-merge, auto-requeue failures, or treat unverified PR as verified. |
| `jira-*` | Inspect Jira sync card/admin metrics and outbox codes; verify Jira site/creds/workflow; admin retry latest dead letter after fix. | Never create Jira Done/resolution or auto-merge; disabling Jira sync preserves durable metadata. |
| `auth-denial-anomaly` | Review admin audit records/aggregate counts (no content in alerts); confirm whether an external probe/attack occurred. | Revoke affected sessions/rotate credentials only under an approved maintenance plan. |
| `console-schedules`, `monitor-internal-error`, `systemd-failure` | Inspect timer/unit state and user journal; neutralize monitoring only with approval. | Re-enable exactly one backup timer/retention timer/monitor timer; verify next run; do not disturb unrelated cron/services. |

## Credential and session revocation

| Suspected compromise | Response |
|---|---|
| Operator session | Revoke the session row / sign out affected users, rotate the OAuth client secret if needed, restart, and review audit records. |
| Runner session or OIDC identity | Finalization, offline timeout, or cancellation revokes bound runner sessions. Rotate the OIDC audience if policy changed and inspect registration/audit records. |
| GitHub App private key (dispatch) | Rotate in GitHub, update `GITHUB_APP_PRIVATE_KEY`, redeploy, and review dispatch/cancel audit records. |
| OAuth client secret | Rotate in GitHub, update `GITHUB_OAUTH_CLIENT_SECRET`, redeploy, revoke sessions, and review auth audit. |
| Model provider credential (`PI_AUTH_JSON`) | Rotate with the provider, update the repository secret, and review runner output/artifacts. |
| Jira webhook secret | Create a new secret in the Jira admin webhook and `JIRA_WEBHOOK_SECRET`, redeploy atomically, and verify old signatures are rejected. |
| Jira API token / service account | Rotate the API token in Atlassian and `JIRA_API_TOKEN`, redeploy, verify sync resumes; inspect dead-letter/audit correlation and retry dead-letter operations after credentials are valid. |
| GitHub Publisher App key | Rotate in GitHub, update `GITHUB_PUBLISHER_APP_PRIVATE_KEY`, redeploy, review publication/audit records; existing verified receipts remain authoritative linkage. |
| Artifact encryption key | Follow key rotation above: add new active key, retain old as previous until remaining artifacts expire, never remove old keys without separate approval. |
| Backup off-host SSH key / passphrase | Replace the host-side 0600 key/passphrase in the external vault, update destination authorization, verify a fresh off-host copy + `restore-drill.sh --from-offhost`, then revoke old access. |
| Backup off-host S3 keys (`offhost-s3.env`) | Issue a new bucket-scoped R2/B2 key pair, update the mode-`0600` `secrets/offhost-s3.env` and external vault, verify a fresh backup + `restore-drill.sh --from-offhost`, then revoke the old key in R2/B2. |
| Alert webhook URL / auth token | Create a replacement webhook/topic token, update host `ops.env` / mode-`0600` `AAC_ALERT_AUTH_TOKEN_FILE`, verify `scripts/ops/alert.sh self-test`, then revoke the old webhook/token. |

Removing a user's repository access also denies new actions within the permission-cache bound;
revoke their session explicitly for immediate cut-off. Production credential rotation is a
maintenance action requiring separate approval; Phase 5 drills use disposable resources only.

## Disable/rollback and accepted limits

- Host paths and ingress recovery: use the sanitized templates
  `deploy/docker-compose.proxy.example.yml`, `deploy/Caddyfile.ingress`, and
  `deploy/cloudflare-tunnel.example.yml` if the host-local `.local/console-ingress/` files or
  `docker-compose.proxy.yml` must be reconstructed; keep a private backup of those host-local
  files and never commit tunnel credentials.
- Disable schedules safely without stopping the application or deleting data:
  `systemctl --user disable --now agent-actions-console-monitor.timer agent-actions-console-retention.timer agent-actions-console-backup.timer`.
- Restore a prior schedule only after confirming exactly one console job will exist; preserve the
  unrelated `tasks-assistant` `/home/acastillo/tasks-assistant/backup.sh` cron entry.
- Never restore over production or remove old encryption keys automatically; application-level
  rollback flags remain `PUBLISHING_ENABLED=false`, `JIRA_ENABLED=false`, and
  `JIRA_SYNC_MODE=disabled` with explicit maintenance approval.
- Accepted limits: single-node/no HA, one Jira site initially, best-effort redaction (not complete
  secret detection), trusted repositories/refs only, human approval for design/plan/finish/publish,
  no auto-merge/Jira Done, local-only off-host backup and local-only alerts until owner follow-up.
  HA/multi-region is a separate architecture project.

## Operational checklist

- [ ] Nightly PostgreSQL + artifact backup completes, verifies, and copies encrypted archives off-host (`AAC_OFFHOST_ENABLED=true`, `s3` or `ssh`); verify `offhost-last-success.json`.
- [ ] Local and off-host (`restore-drill.sh --from-offhost`) disposable restore and key-rotation drills succeed.
- [ ] Retention cleanup is scheduled and monitored; audit/active preservation checks pass.
- [ ] Artifact key ring and off-host backup passphrase/S3 keys are stored in the external vault separately from backups with old artifact keys retained.
- [ ] External content-free alert channel (`AAC_ALERT_ENABLED=true`) passes `alert.sh self-test` and all three timer units wire `OnFailure=agent-actions-console-alert.service`.
- [ ] Refresh baseline after approved releases; verify one backup timer and no duplicate cron.
- [ ] Review backup/retention/monitor journal and state after changes.
