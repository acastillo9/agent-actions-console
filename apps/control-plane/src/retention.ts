import type { Pool } from "pg";
import type { ControlPlaneConfig } from "./config.js";
import { AuditRepository } from "./audit.js";
import { EncryptedArtifactStore } from "./artifacts/store.js";
import { CheckpointsRepository } from "./checkpoints/repository.js";
import { createPool } from "./db/pool.js";
import { withTransaction } from "./db/migrations.js";
import { OidcReplayRepository } from "./auth/github-oidc.js";
import { OperatorSessionStore } from "./auth/operator-session.js";
import { RunnerSessionStore } from "./auth/run-session.js";
import { Redactor } from "./redaction.js";

export interface RetentionCleanupResult {
  deletedRuns: number;
  deletedCheckpoints: number;
  deletedArtifactFiles: number;
  deletedAuditRecords: number;
  deletedWorkItems: number;
  deletedJiraReceipts: number;
  deletedJiraSyncStates: number;
  deletedJiraOutboxOperations: number;
  clearedJiraOutboxPayloads: number;
  deletedDispatchRequests: number;
  prunedSessions: number;
  prunedOidcReplays: number;
  runCutoff: string;
  auditCutoff: string;
  workItemCutoff: string;
}

export interface RetentionDeps {
  pool: Pool;
  config: ControlPlaneConfig;
  store: EncryptedArtifactStore | null;
  audit: AuditRepository;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
}

/**
 * Deletes run history/previews/commands/checkpoints and private artifact blobs
 * after the configured run retention window, and audit metadata after the
 * longer audit retention window. Active (not-yet-ended) runs are never deleted.
 */
export async function runRetentionCleanup(deps: RetentionDeps): Promise<RetentionCleanupResult> {
  const nowMs = (deps.now ?? Date.now)();
  const runCutoffMs = nowMs - deps.config.runRetentionDays * 24 * 60 * 60 * 1000;
  const auditCutoffMs = nowMs - deps.config.auditRetentionDays * 24 * 60 * 60 * 1000;
  const workItemCutoffMs = nowMs - deps.config.workItemRetentionDays * 24 * 60 * 60 * 1000;
  const runCutoff = new Date(runCutoffMs).toISOString();
  const auditCutoff = new Date(auditCutoffMs).toISOString();
  const workItemCutoff = new Date(workItemCutoffMs).toISOString();
  const nowIso = new Date(nowMs).toISOString();

  const checkpoints = new CheckpointsRepository(deps.pool);
  const expiredCheckpoints = await checkpoints.listExpired(nowIso);
  const runRows = await deps.pool.query<{ id: string }>(
    `SELECT id FROM runs
     WHERE ended_at IS NOT NULL AND ended_at < $1`,
    [runCutoff],
  );
  const expiringRunIds = runRows.rows.map((row) => row.id);
  const checkpointsForExpiringRuns =
    expiringRunIds.length === 0
      ? []
      : (
          await deps.pool.query<{ id: string }>(
            "SELECT id FROM checkpoints WHERE source_run_id = ANY($1::uuid[])",
            [expiringRunIds],
          )
        ).rows.map((row) => row.id);

  const checkpointIds = new Set<string>([
    ...expiredCheckpoints.map((checkpoint) => checkpoint.id),
    ...checkpointsForExpiringRuns,
  ]);
  let deletedArtifactFiles = 0;
  for (const checkpointId of checkpointIds) {
    if (deps.store !== null) {
      const artifacts = await checkpoints.artifactsFor(checkpointId).catch(() => []);
      for (const artifact of artifacts) {
        await deps.store.delete(artifact.storageKey).catch(() => undefined);
        deletedArtifactFiles += 1;
      }
      await deps.store.deletePrefix(`checkpoints/${checkpointId}`).catch(() => undefined);
    }
  }

  let deletedRuns = 0;
  let deletedCheckpoints = 0;
  let deletedWorkItems = 0;
  let deletedJiraReceipts = 0;
  let deletedJiraSyncStates = 0;
  let deletedJiraOutboxOperations = 0;
  let clearedJiraOutboxPayloads = 0;
  let deletedDispatchRequests = 0;
  await withTransaction(deps.pool, async (client) => {
    for (const checkpointId of checkpointIds) {
      const existing = await client.query("SELECT id FROM checkpoints WHERE id = $1", [checkpointId]);
      if ((existing.rowCount ?? 0) === 0) continue;
      await client.query("DELETE FROM checkpoints WHERE id = $1", [checkpointId]);
      deletedCheckpoints += 1;
    }
    for (const runId of expiringRunIds) {
      const result = await client.query("DELETE FROM runs WHERE id = $1", [runId]);
      deletedRuns += result.rowCount ?? 0;
    }
    await client.query(
      `DELETE FROM github_feedback_deliveries WHERE delivery_id IN (
         SELECT delivery_id FROM github_feedback_deliveries
         WHERE updated_at < $1 AND (lease_expires_at IS NULL OR lease_expires_at <= $2)
         ORDER BY updated_at LIMIT 1000 FOR UPDATE SKIP LOCKED
       )`,
      [runCutoff, nowIso],
    );
    // Repair usage belongs to the PR, not to the individual attempts being purged.
    await client.query(
      `DELETE FROM github_feedback_prs WHERE (repository_id, pr_number) IN (
         SELECT f.repository_id, f.pr_number FROM github_feedback_prs f
         WHERE NOT EXISTS (SELECT 1 FROM publication_receipts p
                           WHERE p.repository_id = f.repository_id AND p.pr_number = f.pr_number)
         LIMIT 1000 FOR UPDATE SKIP LOCKED
       )`,
    );
    const receipts = await client.query(
      `DELETE FROM jira_webhook_receipts
       WHERE state IN ('completed','ignored','rejected','superseded')
         AND COALESCE(processed_at, updated_at) < $1`,
      [runCutoff],
    );
    deletedJiraReceipts = receipts.rowCount ?? 0;
    const clearedPayloads = await client.query(
      `UPDATE jira_outbox_operations
       SET payload = '{}'::jsonb,
           updated_at = COALESCE(completed_at, updated_at)
       WHERE state IN ('completed','superseded','simulated')
         AND payload <> '{}'::jsonb
         AND COALESCE(completed_at, updated_at) < $1`,
      [runCutoff],
    );
    clearedJiraOutboxPayloads = clearedPayloads.rowCount ?? 0;
    const oldWorkItems = await client.query<{ id: string }>(
      `SELECT id FROM work_items
       WHERE active = false
         AND COALESCE(closed_at, updated_at) < $1`,
      [workItemCutoff],
    );
    const oldWorkItemIds = oldWorkItems.rows.map((row) => row.id);
    if (oldWorkItemIds.length > 0) {
      const deletedOutbox = await client.query(
        `DELETE FROM jira_outbox_operations WHERE work_item_id = ANY($1::uuid[])`,
        [oldWorkItemIds],
      );
      deletedJiraOutboxOperations = deletedOutbox.rowCount ?? 0;
      const deletedSyncStates = await client.query(
        `DELETE FROM jira_work_item_sync_states WHERE work_item_id = ANY($1::uuid[])`,
        [oldWorkItemIds],
      );
      deletedJiraSyncStates = deletedSyncStates.rowCount ?? 0;
    }
    const orphanedOutbox = await client.query(
      `DELETE FROM jira_outbox_operations o
       WHERE NOT EXISTS (SELECT 1 FROM work_items w WHERE w.id = o.work_item_id)`,
    );
    deletedJiraOutboxOperations += orphanedOutbox.rowCount ?? 0;
    const orphanedSyncStates = await client.query(
      `DELETE FROM jira_work_item_sync_states s
       WHERE NOT EXISTS (SELECT 1 FROM work_items w WHERE w.id = s.work_item_id)`,
    );
    deletedJiraSyncStates += orphanedSyncStates.rowCount ?? 0;
    const workItems = await client.query(
      `DELETE FROM work_items
       WHERE active = false
         AND COALESCE(closed_at, updated_at) < $1`,
      [workItemCutoff],
    );
    deletedWorkItems = workItems.rowCount ?? 0;
    const dispatches = await client.query(
      `DELETE FROM dispatch_requests
       WHERE state IN ('dispatched','failed','cancelled')
         AND updated_at < $1`,
      [workItemCutoff],
    );
    deletedDispatchRequests = dispatches.rowCount ?? 0;
  });

  const deletedAuditRecords = await deps.audit.purgeOlderThan(auditCutoff);
  const operatorSessions = new OperatorSessionStore(deps.pool, deps.config);
  const runnerSessions = new RunnerSessionStore(deps.pool, deps.config.sessionSecret);
  const oidcReplays = new OidcReplayRepository(deps.pool);
  const prunedSessions = await operatorSessions.pruneExpired(nowMs);
  const prunedRunner = await runnerSessions.pruneExpired(nowMs);
  const prunedOidcReplays = await oidcReplays.pruneExpired(nowMs);

  await deps.audit.recordBestEffort({
    actor: { type: "system", login: "retention" },
    action: "retention_cleanup",
    target: "retention",
    result: "success",
    details: {
      deletedRuns,
      deletedCheckpoints,
      deletedArtifactFiles,
      deletedAuditRecords,
      deletedWorkItems,
      deletedJiraReceipts,
      deletedJiraSyncStates,
      deletedJiraOutboxOperations,
      clearedJiraOutboxPayloads,
      deletedDispatchRequests,
      prunedSessions: prunedSessions + prunedRunner,
      prunedOidcReplays,
    },
  });

  return {
    deletedRuns,
    deletedCheckpoints,
    deletedArtifactFiles,
    deletedAuditRecords,
    deletedWorkItems,
    deletedJiraReceipts,
    deletedJiraSyncStates,
    deletedJiraOutboxOperations,
    clearedJiraOutboxPayloads,
    deletedDispatchRequests,
    prunedSessions: prunedSessions + prunedRunner,
    prunedOidcReplays,
    runCutoff,
    auditCutoff,
    workItemCutoff,
  };
}

export async function runRetentionCleanupFromConfig(
  config: ControlPlaneConfig,
  env: NodeJS.ProcessEnv = process.env,
): Promise<RetentionCleanupResult> {
  const pool = createPool({ connectionString: config.databaseUrl, ssl: config.databaseSsl });
  try {
    const store =
      config.artifactStoreDir !== undefined && config.artifactEncryptionKeys.length > 0
        ? new EncryptedArtifactStore(config.artifactStoreDir, config.artifactEncryptionKeys)
        : null;
    const audit = new AuditRepository(pool, Redactor.fromConfig(config, env));
    return await runRetentionCleanup({ pool, config, store, audit, env });
  } finally {
    await pool.end().catch(() => undefined);
  }
}
