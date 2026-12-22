---
title: Backup, Retention, and Rotation
description: Back up PostgreSQL and encrypted artifacts, restore safely, schedule retention cleanup, and rotate keys.
outline: deep
---

# Backup, retention, and key rotation

Production stores durable state in two places that must be protected together:

1. **PostgreSQL** — runs, events, commands, sessions (hashed), dispatch requests, audit, and
   checkpoint metadata.
2. **Encrypted artifact volume** — AES-256-GCM encrypted checkpoint artifacts.

The artifact encryption key ring lives in your secret/environment configuration, not in the backup.
A backup without the matching keys cannot decrypt checkpoint blobs.

## Backup

Use the provided script from the repository root with the Compose environment available:

```bash
scripts/ops/backup.sh [backup-dir]
```

The script writes into a private directory (mode `0700`) with mode `0600` files:

- `database.dump` — `pg_dump -Fc` custom-format PostgreSQL dump.
- `artifacts.tgz` — archive of the encrypted artifact volume.
- `manifest.txt` — backup metadata.

Store backups privately and encrypt them at rest according to your organization's policy. Back up
PostgreSQL and artifacts as a pair; restoring mismatched generations can leave metadata pointing to
missing or wrong blobs.

## Restore

```bash
scripts/ops/restore.sh <backup-dir>
```

The script stops the control-plane and Caddy services, restores PostgreSQL with `pg_restore`,
replaces the artifact volume contents in a temporary one-shot container, and restarts services.
Before admitting operators, verify:

- `GET /readyz` returns ready.
- GitHub sign-in succeeds and repository authorization is correct.
- Run history and audit records are present.
- Checkpoint metadata and encrypted artifact decryption succeed with the configured key ring.
- A test run can be viewed and, in a disposable environment, checkpoint/resume works.

The automated Phase 4 drill performs `pg_dump`/`pg_restore` into a fresh disposable database, copies
the encrypted artifact tree, and verifies run/events/audit and artifact decryption. See
[Phase 4 verification](/verification/phase-4).

## Retention cleanup

Retention runs as an explicit CLI command, not automatically inside the web server:

```bash
node apps/control-plane/dist/cli.js --retention-cleanup
```

Run it in the control-plane environment or container on a schedule, for example daily. It uses the
same strict configuration as the server and requires an already-migrated database. It:

- Deletes ended runs, events, commands, checkpoint rows, and encrypted artifact blobs older than
  `RUN_RETENTION_DAYS` (default 30). Runs without `ended_at` are never deleted.
- Deletes processed Jira webhook receipts after run retention; clears terminal Jira outbox payloads
  after run retention while preserving dedupe key/payload hash/externally verified transition or
  comment metadata.
- Deletes inactive Jira work items, their sync state, and closed dispatch requests older than
  `WORK_ITEM_RETENTION_DAYS` (default 365); active work is preserved and meaningful outbox rows are
  removed only with the linked aged work item.
- Purges audit rows older than `AUDIT_RETENTION_DAYS` (default 365).
- Prunes expired operator sessions, OAuth states, runner sessions, and OIDC replay rows.
- Writes a content-free `retention_cleanup` audit summary and prints JSON counts.

Example with Compose:

```bash
docker compose --env-file .env.production exec control-plane \
  node apps/control-plane/dist/cli.js --retention-cleanup
```

GitHub Actions artifact uploads use a separate 7-day retention and are not deleted by this command.

## Artifact encryption key rotation

The artifact store supports a key ring. Encrypted blobs include a key identifier so old blobs remain
readable while new writes use the active key.

1. Generate a new 32-byte key, base64 or 64-hex encoded.
2. Set `ARTIFACT_ENCRYPTION_KEY` to the new key.
3. Move the old key into `ARTIFACT_ENCRYPTION_PREVIOUS_KEYS` (comma-separated for multiple old
   keys).
4. Restart the control plane.
5. Verify new checkpoints upload and old checkpoints download/decrypt successfully.
6. Remove a retired key only after every checkpoint encrypted with it has expired and been deleted
   by retention cleanup.

Tampered blobs fail GCM authentication. Restoring a backup with a key ring that omits a needed key
makes those artifacts unreadable; this is fail-closed, not silently skipped.

## Credential and session revocation

| Suspected compromise | Response |
|---|---|
| Operator session | Revoke the session row / sign out affected users, rotate the OAuth client secret if needed, restart, and review audit records. |
| Runner session or OIDC identity | Finalization, offline timeout, or cancellation revokes bound runner sessions. Rotate the OIDC audience if policy changed and inspect registration/audit records. |
| GitHub App private key | Rotate the App private key in GitHub, update `GITHUB_APP_PRIVATE_KEY`, redeploy, and review dispatch/cancel audit records. |
| OAuth client secret | Rotate in GitHub, update `GITHUB_OAUTH_CLIENT_SECRET`, redeploy, and revoke sessions. |
| Model provider credential (`PI_AUTH_JSON`) | Rotate with the provider, update the repository secret, and review runner output and artifacts. |
| Jira webhook secret | Create a new secret in the Jira admin webhook and `JIRA_WEBHOOK_SECRET`, redeploy atomically, and verify old signatures are rejected. |
| Jira API token / service account | Rotate the API token in Atlassian and `JIRA_API_TOKEN`, redeploy, verify sync resumes; inspect dead-letter/audit correlation and retry dead-letter operations after credentials are valid. |
| GitHub Publisher App / OAuth secret | Rotate in GitHub, update `GITHUB_PUBLISHER_APP_PRIVATE_KEY` / `GITHUB_OAUTH_CLIENT_SECRET`, redeploy, and review publication/audit records; existing verified receipts remain authoritative linkage. |

Removing a user's repository access also denies new actions within the permission-cache bound;
revoke their session explicitly for immediate cut-off.

## Operational checklist

- [ ] Nightly PostgreSQL + artifact backup completes and is copied off-host.
- [ ] Restore drill succeeds on a disposable stack.
- [ ] Retention cleanup is scheduled and monitored.
- [ ] Encryption keys are stored in a secret manager with rotation ownership.
- [ ] Previous keys remain available for the full retention window.
- [ ] Backup access is restricted and encrypted.
- [ ] Alerts cover `/readyz`, disk usage, backup age, and cleanup failures.
