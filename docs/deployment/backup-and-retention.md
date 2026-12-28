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
| On timer/service failure | `agent-actions-console-alert.service` | Generic sanitized failure alert if a job exits abnormally |

Host paths:

| Path | Contents |
|---|---|
| `/opt/agent-actions-console` | Release checkout, Compose files, scripts, `.env.production` (`0600`) |
| `/opt/agent-actions-console/backups/agent-actions-console/<UTC timestamp>/` | Private local paired generation (`0700` dir; `0600` files) |
| `/home/acastillo/.config/agent-actions-console/ops.env` | Host-only operations config (`0600`, outside repository); copy from `deploy/ops.env.example` |
| `/home/acastillo/.config/agent-actions-console/offhost_ed25519` (+ `.pub`) | Dedicated SSH key pair for the approved off-host destination (`0600`; pair already generated, destination authorization pending off-host enablement) |
| `/home/acastillo/.config/agent-actions-console/secrets/backup-passphrase` | Backup archive encryption passphrase file (`0600`), **create when off-host copy is enabled**; separate from backups and vaulted externally |
| `/home/acastillo/.local/state/agent-actions-console/` | Content-free job state JSON, baseline, and private `logs/` directory (`alerts.log`, job logs) with `0700`/`0600` modes |

**Recovery objectives and owners (confirmed 2026-12-27):** RPO **24 hours**, RTO **4 hours**;
on-call/alert owner **`acastillo9`**. Single-node deployment has no HA; HA/multi-region failover
requires a separate architecture project.

**Approved interim exception (2026-12-27, owner-accepted):** no separate off-host SSH host and no
external notifier endpoint are available yet. Local paired backups and sanitized local alerts
(`alerts.log` + user journal) are active; off-host copy and real alert-channel delivery are
**BLOCKED** exit criteria with owner follow-up target **2027-01-10**. The off-host copy script is
implemented and disabled via `AAC_OFFHOST_ENABLED=false`; no credentials or keys belong in chat or
the repository.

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
`offhost-last-success.json`/`offhost-last-skipped.json`, `restore-drill-last-result.json`,
`monitor-last-run.json`, plus failure markers). They contain counts, timestamps, hashes, sizes, and
fixed codes only. Human-readable sanitized logs (`alerts.log`, backup/retention/restore-drill/
operations logs) live under `/home/acastillo/.local/state/agent-actions-console/logs/`; cooldown/
active alert markers live under the state directory `alerts/`.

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

### Off-host copy (implemented; owner-deferred interim)

When a separate SSH host is provisioned:

1. Authorize the dedicated SSH key already present at
   `/home/acastillo/.config/agent-actions-console/offhost_ed25519` (public key:
   `~/.config/agent-actions-console/offhost_ed25519.pub`) on the separate destination host.
2. Create the passphrase file (`0600`) with a high-entropy passphrase, store it in the approved
   external secret manager (separately from backups), and populate the `AAC_OFFHOST_*` fields in
   `ops.env` plus `AAC_OFFHOST_ENABLED=true`.
3. Run `systemctl --user start agent-actions-console-backup.service`; verify
   `offhost-last-success.json`, remote checksum, and `monitor-last-run.json`.
4. Verify the remote host-key fingerprint out-of-band after first connection; SSH uses
   `StrictHostKeyChecking=accept-new` with a private `known_hosts` file.

`scripts/ops/offhost-copy.sh` creates one GPG AES-256 symmetric encrypted archive per verified
generation, self-checks decryption, copies it over SSH with `BatchMode`/key-only auth, verifies
remote SHA-256, and prunes only console-prefixed archives older than
`AAC_BACKUP_OFFHOST_KEEP_DAYS` (default 30). Credentials stay in host-side `0600` files, never in
the repository, argv, or logs. Until the destination exists, `AAC_OFFHOST_ENABLED=false` records
the local-only interim and monitoring shows `offhost-copy` skipped; this exit criterion remains
**BLOCKED**.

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
scripts/ops/restore-drill.sh [backup-generation-dir]
```

`restore-drill.sh` selects a verified generation, creates a separate disposable Compose project and
network/volumes, publishes only a loopback port, builds a sanitized disposable copy of the base
Compose file (removing the `.env.production` `env_file` mount so unrelated production credentials
are not loaded), uses new random DB/session secrets and dummy GitHub keys, points GitHub endpoints
at dead loopback, sets `JIRA_ENABLED=false`, `JIRA_SYNC_MODE=disabled`,
`PUBLISHING_ENABLED=false`, and uses the original private artifact key ring only to decrypt restored
artifacts. Operational prerequisites on the host: `bash`, `docker compose`, `jq`, `timeout`,
`flock`, `python3` (required by `restore-drill.sh`), and `gpg`/`ssh` for off-host-copy. It:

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
5. Removes disposable containers/volumes/temp secrets, verifies the loopback port is closed, and
   verifies production counts/health/readiness are unchanged. Recorded result:
   `restore-drill-last-result.json` (content-free).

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
(no issue keys, objectives, prompts, sessions, actor identities, tokens, URLs, or secrets). The
monitor sends each failure once per cooldown (`AAC_ALERT_COOLDOWN_MINUTES`, default 60), records
local sanitized `alerts.log`, and emits recovery when a check clears
(`AAC_ALERT_RECOVERY_ENABLED`). `scripts/ops/alert.sh` supports `generic`, `ntfy`, `slack`, and
`discord` webhook payloads; the URL/type live only in host-side `ops.env`. Systemd job failures also
trigger `agent-actions-console-alert.service` (sanitized generic failure; deduplicated against a
recent job alert).

**Current alert delivery status (2026-12-27):** no external notifier endpoint is configured yet;
`AAC_ALERT_ENABLED=false` records sanitized local alerts only. Owner accepted local-only interim and
will configure a notifier later (follow-up target 2027-01-10). This exit criterion is **BLOCKED**
until a real channel self-test succeeds.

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
| Backup off-host SSH key / passphrase | Replace the host-side 0600 key/passphrase in the external vault, update destination authorization, verify a fresh off-host copy, then revoke old access. |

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

- [ ] Nightly PostgreSQL + artifact backup completes, verifies, and is copied off-host (owner follow-up).
- [ ] Restore and disposable key-rotation drills succeed.
- [ ] Retention cleanup is scheduled and monitored; audit/active preservation checks pass.
- [ ] Artifact key ring is stored in the external vault separately from backups with old keys retained.
- [ ] Approve and configure a real content-free alert channel and run `alert.sh self-test`.
- [ ] Refresh baseline after approved releases; verify one backup timer and no duplicate cron.
- [ ] Review backup/retention/monitor journal and state after changes.
