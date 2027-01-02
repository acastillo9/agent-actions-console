/**
 * Playwright fixture server for Jira-linked run list/detail, synchronization
 * states, verified publication evidence, authorization, and admin retry.
 */
import { randomBytes, randomUUID } from "node:crypto";
import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  ControlPlaneServer,
  createControlPlaneConfig,
  createPool,
  runMigrations,
  withTransaction,
} from "../../apps/control-plane/src/index.js";
import { RemoteRunner, createBridgeConfig, createRemoteConfig } from "../../packages/runner-bridge/src/index.js";
import { FakeGitHubServer } from "./fake-github.js";
import { FakeJiraServer, type FakeJiraStatus } from "./fake-jira.js";

const ROOT = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const ADMIN_DATABASE_URL =
  process.env.E2E_ADMIN_DATABASE_URL ??
  process.env.TEST_DATABASE_URL ??
  "postgres://127.0.0.1:5432/postgres";
export const E2E_JIRA_PORT = 4320;
export const E2E_JIRA_WEBHOOK_SECRET = "e2e-jira-webhook-secret-0123456789abcdef";
export const E2E_JIRA_API_TOKEN = "e2e-jira-api-token-0123456789abcdef";

const STATUS = {
  todo: { id: "10000", name: "To Do" },
  ready: { id: "10001", name: "Ready for Agent" },
  queued: { id: "10010", name: "Agent Queued" },
  inProgress: { id: "10011", name: "In Progress" },
  waiting: { id: "10012", name: "Waiting for Human" },
  paused: { id: "10013", name: "Agent Paused" },
  cancelled: { id: "10014", name: "Cancelled" },
  failed: { id: "10015", name: "Agent Failed" },
  completed: { id: "10016", name: "Completed" },
  inReview: { id: "10017", name: "In Review" },
} satisfies Record<string, FakeJiraStatus>;

const TRANSITIONS = [
  { id: "11", name: "Mark Ready", to: STATUS.ready },
  { id: "21", name: "Queue", to: STATUS.queued },
  { id: "22", name: "Start Progress", to: STATUS.inProgress },
  { id: "23", name: "Wait", to: STATUS.waiting },
  { id: "24", name: "Pause", to: STATUS.paused },
  { id: "25", name: "Cancel", to: STATUS.cancelled },
  { id: "26", name: "Fail", to: STATUS.failed },
  { id: "27", name: "Complete", to: STATUS.completed },
  { id: "28", name: "Review", to: STATUS.inReview },
];

const SYNC_TARGETS = {
  queued: { statusName: STATUS.queued.name, statusId: STATUS.queued.id, transitionId: "21" },
  in_progress: {
    statusName: STATUS.inProgress.name,
    statusId: STATUS.inProgress.id,
    transitionId: "22",
  },
  waiting_for_human: {
    statusName: STATUS.waiting.name,
    statusId: STATUS.waiting.id,
    transitionId: "23",
  },
  checkpointed: { statusName: STATUS.paused.name, statusId: STATUS.paused.id, transitionId: "24" },
  cancelled: {
    statusName: STATUS.cancelled.name,
    statusId: STATUS.cancelled.id,
    transitionId: "25",
  },
  failed: { statusName: STATUS.failed.name, statusId: STATUS.failed.id, transitionId: "26" },
  completed: {
    statusName: STATUS.completed.name,
    statusId: STATUS.completed.id,
    transitionId: "27",
  },
  in_review: {
    statusName: STATUS.inReview.name,
    statusId: STATUS.inReview.id,
    transitionId: "28",
  },
};

const FIXED_RUNS = {
  waiting: "11111111-1111-4111-8111-111111111111",
  dead: "22222222-2222-4222-8222-222222222222",
  verified: "33333333-3333-4333-8333-333333333333",
  viewerDead: "44444444-4444-4444-8444-444444444444",
};
const FIXED_WORK_ITEMS = {
  waiting: "aaaaaaaa-1111-4111-8111-111111111111",
  dead: "bbbbbbbb-2222-4222-8222-222222222222",
  verified: "cccccccc-3333-4333-8333-333333333333",
  viewerDead: "dddddddd-4444-4444-8444-444444444444",
};
export const E2E_VERIFIED_PR_URL = "https://github.com/acme/target/pull/77";
export const E2E_REPORTED_PR_URL = "https://github.com/acme/target/pull/999";

function snapshot(input: {
  category: string;
  reasonCode: string;
  workItemId: string;
  runId: string;
  issueId: string;
  issueKey: string;
  withdrawnAfterDispatch?: boolean;
  publication?: Record<string, unknown> | null;
  branch?: string | null;
  commit?: string | null;
}): Record<string, unknown> {
  return {
    schemaVersion: 1,
    category: input.category,
    reasonCode: input.reasonCode,
    workItemId: input.workItemId,
    siteKey: "primary",
    siteUrl: "https://jira.example.com",
    issueId: input.issueId,
    issueKey: input.issueKey,
    projectKey: "PROJ",
    repositoryId: 42,
    repositoryOwner: "acme",
    repositoryName: "target",
    issueRevision: "2026-12-20T00:00:00.000Z",
    runId: input.runId,
    withdrawnAfterDispatch: input.withdrawnAfterDispatch === true,
    branch: input.branch ?? null,
    commit: input.commit ?? null,
    publication: input.publication ?? null,
  };
}

interface SeedRunInput {
  runId: string;
  workItemId: string;
  issueId: string;
  issueKey: string;
  runStatus: string;
  runEnded: boolean;
  result: Record<string, unknown> | null;
  runPullRequest: Record<string, unknown> | null;
  factoryState: string;
  factoryStateReason: string | null;
  finishOption: string | null;
  workItemState: string;
  desiredState: string;
  desiredVersion: number;
  appliedState: string | null;
  appliedVersion: number | null;
  lastTransitionId: string | null;
  lastTransitionName: string | null;
  outboxState: "completed" | "dead_letter";
  outboxAttempts: number;
  lastErrorCategory: string | null;
  lastErrorCode: string | null;
  payloadSnapshot: Record<string, unknown>;
  externalResult: Record<string, unknown> | null;
  publicationRef?: Record<string, unknown> | null;
}

interface SeedClient {
  query: (text: string, values?: unknown[]) => Promise<unknown>;
}

async function overrideSyncState(client: SeedClient, input: SeedRunInput): Promise<void> {
  await client.query(
    `UPDATE jira_work_item_sync_states SET
       desired_state = $2,
       desired_version = $3,
       desired_snapshot = $4::jsonb,
       applied_state = $5,
       applied_version = $6,
       last_transition_id = $7,
       last_transition_name = $8,
       last_transition_at = CASE WHEN $7::text IS NOT NULL THEN now() - interval '4 minutes' ELSE NULL END,
       last_comment_id = 'comment-seed',
       last_comment_at = now() - interval '4 minutes',
       updated_at = now()
     WHERE work_item_id = $1`,
    [
      input.workItemId,
      input.desiredState,
      input.desiredVersion,
      JSON.stringify(input.payloadSnapshot),
      input.appliedState,
      input.appliedVersion,
      input.lastTransitionId,
      input.lastTransitionName,
    ],
  );
  await client.query("DELETE FROM jira_outbox_operations WHERE work_item_id = $1", [
    input.workItemId,
  ]);
  await client.query(
    `INSERT INTO jira_outbox_operations (
       id, site_key, work_item_id, run_id, issue_id, issue_key, project_key,
       operation_kind, desired_state, desired_version, dedupe_key, payload,
       payload_hash, state, attempts, max_attempts, next_attempt_at,
       last_error_category, last_error_code, external_result, created_at,
       updated_at, completed_at
     ) VALUES (
       $1,'primary',$2,$3,$4,$5,'PROJ','state_sync',$6,$7,$8,$9::jsonb,$10,$11,$12,3,
       now(),$13,$14,$15::jsonb, now() - interval '5 minutes', now(),
       CASE WHEN $11 = 'completed' THEN now() - interval '4 minutes' ELSE NULL END
     )`,
    [
      randomUUID(),
      input.workItemId,
      input.runId,
      input.issueId,
      input.issueKey,
      input.desiredState,
      input.desiredVersion,
      `e2e-seed:${input.workItemId}:v${input.desiredVersion}`,
      JSON.stringify(input.payloadSnapshot),
      "d".repeat(64),
      input.outboxState,
      input.outboxAttempts,
      input.lastErrorCategory,
      input.lastErrorCode,
      input.externalResult === null ? null : JSON.stringify(input.externalResult),
    ],
  );
}

async function seedRun(
  pool: ReturnType<typeof createPool>,
  input: SeedRunInput,
): Promise<void> {
  await withTransaction(pool, async (client) => {
    const sha = "b".repeat(40);
    const githubRunId = 7000 + (Number.parseInt(input.runId.slice(0, 4), 16) % 9000);
    await client.query(
      `INSERT INTO runs (
         id, repository_owner, repository_name, repository_id,
         workflow_repository_owner, workflow_repository_name, workflow_repository_id,
         github_run_id, github_run_attempt, ref, sha, objective, model, execution_mode, status,
         dispatch_state, dispatched_at, created_by, workflow_ref, pull_request,
         result, error_summary, ended_at, work_item_id, created_at, updated_at
       ) VALUES (
         $1,'acme','target',42,'acme','target',42,$9,1,'main',$2,'seeded objective','fake-model','inline',$3,
         'dispatched',now(),'jira-intake:primary','refs/heads/main',$4::jsonb,$5::jsonb,
         $6,$7,$8, now() - interval '5 minutes', now()
       )`,
      [
        input.runId,
        sha,
        input.runStatus,
        input.runPullRequest === null ? null : JSON.stringify(input.runPullRequest),
        input.result === null ? null : JSON.stringify(input.result),
        input.lastErrorCode,
        input.runEnded ? new Date().toISOString() : null,
        input.workItemId,
        githubRunId,
      ],
    );
    await client.query(
      `INSERT INTO run_orchestration (
         run_id, start_mode, supervision_policy, policy_version, bootstrap_state,
         bootstrap_gate, factory_state, factory_state_reason, finish_decision_state,
         finish_option, publication_state
       ) VALUES ($1,'automatic','factory_v1',1,'prompt_accepted','satisfied',$2,$3,
         $4,$5,$6)`,
      [
        input.runId,
        input.factoryState,
        input.factoryStateReason,
        input.finishOption === null ? "none" : "approved",
        input.finishOption,
        input.desiredState === "in_review" ? "verified" : "not_required",
      ],
    );
    await client.query(
      `INSERT INTO work_items (
         id, site_key, site_url, issue_id, issue_key, project_key,
         repository_owner, repository_name, repository_id, source_actor_id,
         source_actor_login, ready_transition_id, issue_revision, objective,
         objective_hash, snapshot_hash, mapping_snapshot, state, active,
         run_id, dispatch_request_id, dispatched_at, closed_at, publication_ref,
         created_at, updated_at
       ) VALUES (
         $1,'primary','https://jira.example.com',$2,$3,'PROJ','acme','target',42,
         'user-1','Alice',$4,'2026-12-20T00:00:00.000Z',NULL,$5,$5,'{}'::jsonb,$6,$7,
         $8,$9,now(),
         CASE WHEN $7 THEN NULL ELSE now() END,
         $10::jsonb,
         now() - interval '5 minutes', now()
       )`,
      [
        input.workItemId,
        input.issueId,
        input.issueKey,
        `ready-${input.workItemId}`,
        "c".repeat(64),
        input.workItemState,
        input.runEnded,
        input.runId,
        randomUUID(),
        input.publicationRef === null || input.publicationRef === undefined
          ? null
          : JSON.stringify(input.publicationRef),
      ],
    );
    await overrideSyncState(client, input);
  });
}

async function seedPublication(
  pool: ReturnType<typeof createPool>,
  input: { runId: string; workItemId: string; issueId: string; issueKey: string },
): Promise<{ receiptId: string; publicationRef: Record<string, unknown>; snapshot: Record<string, unknown> }> {
  const receiptId = "eeeeeeee-5555-4555-8555-555555555555";
  const publicationRequestId = "ffffffff-6666-4666-8666-666666666666";
  const headSha = "a".repeat(40);
  const baseSha = "b".repeat(40);
  const candidateHash = "e".repeat(64);
  const idempotencyKey = "f".repeat(64);
  const verifiedAt = "2026-12-20T00:05:00.000Z";
  const publicationRef = {
    receiptId,
    prNumber: 77,
    prUrl: E2E_VERIFIED_PR_URL,
    branch: "feature/demo",
    headSha,
    candidateHash,
    baseRef: "refs/heads/main",
    baseSha,
    verifiedAt,
  };
  await withTransaction(pool, async (client) => {
    await client.query(
      `INSERT INTO publication_requests (
         id, run_id, repository_owner, repository_name, repository_id,
         candidate_hash, base_ref, base_sha, branch, head_sha, idempotency_key,
         publishable, status, approved_at, pr_number, pr_url, created_at, updated_at
       ) VALUES (
         $1,$2,'acme','target',42,$3,'refs/heads/main',$4,'feature/demo',$5,$6,
         true,'verified',now() - interval '3 minutes',77,$7, now() - interval '4 minutes', now()
       )`,
      [
        publicationRequestId,
        input.runId,
        candidateHash,
        baseSha,
        headSha,
        idempotencyKey,
        E2E_VERIFIED_PR_URL,
      ],
    );
    await client.query(
      `INSERT INTO publication_receipts (
         id, publication_request_id, run_id, repository_owner, repository_name,
         repository_id, base_ref, base_sha, branch, head_sha, candidate_hash,
         idempotency_key, pr_number, pr_url, pr_state, verification_source, verified_at
       ) VALUES (
         $1,$2,$3,'acme','target',42,'refs/heads/main',$4,'feature/demo',$5,$6,
         $7,77,$8,'open','github_api',$9::timestamptz
       )`,
      [
        receiptId,
        publicationRequestId,
        input.runId,
        baseSha,
        headSha,
        candidateHash,
        idempotencyKey,
        E2E_VERIFIED_PR_URL,
        verifiedAt,
      ],
    );
    await client.query(
      "UPDATE runs SET pull_request = $2::jsonb, updated_at = now() WHERE id = $1",
      [
        input.runId,
        JSON.stringify({
          url: E2E_REPORTED_PR_URL,
          number: 999,
          verified: false,
          source: "reported",
        }),
      ],
    );
    await client.query(
      "UPDATE work_items SET publication_ref = $2::jsonb, updated_at = now() WHERE id = $1",
      [input.workItemId, JSON.stringify(publicationRef)],
    );
  });
  return {
    receiptId,
    publicationRef,
    snapshot: snapshot({
      category: "in_review",
      reasonCode: "verified_pr",
      workItemId: input.workItemId,
      runId: input.runId,
      issueId: input.issueId,
      issueKey: input.issueKey,
      branch: "feature/demo",
      commit: headSha,
      publication: {
        receiptId,
        runId: input.runId,
        repositoryId: 42,
        prNumber: 77,
        prUrl: E2E_VERIFIED_PR_URL,
        branch: "feature/demo",
        headSha,
        candidateHash,
        verifiedAt,
      },
    }),
  };
}

async function main(): Promise<void> {
  const admin = createPool({ connectionString: ADMIN_DATABASE_URL, ssl: false });
  const databaseName = `aac_e2e_jira_${randomUUID().replace(/-/g, "").slice(0, 14)}`;
  await admin.query(`CREATE DATABASE "${databaseName}"`);
  const databaseUrl = new URL(ADMIN_DATABASE_URL);
  databaseUrl.pathname = `/${databaseName}`;
  const pool = createPool({ connectionString: databaseUrl.toString(), ssl: false });
  await runMigrations(pool);

  const tempDir = mkdtempSync(join(tmpdir(), "aac-e2e-jira-"));
  const github = new FakeGitHubServer({
    codes: {
      "e2e-viewer-code": {
        accessToken: "oauth-viewer-token",
        user: { id: 101, login: "viewer" },
      },
      "e2e-admin-code": {
        accessToken: "oauth-admin-token",
        user: { id: 102, login: "admin" },
      },
    },
  });
  await github.listen();
  github.setRepositoryInfo("acme", "target", { id: 42, fork: false });
  github.setPermissionResolver((token, owner, name) => {
    if (owner.toLowerCase() !== "acme" || name.toLowerCase() !== "target") {
      return { repositoryId: 42, permission: "none" };
    }
    if (token === "oauth-admin-token") {
      return { repositoryId: 42, permission: "admin" };
    }
    if (token === "oauth-viewer-token") {
      return { repositoryId: 42, permission: "read" };
    }
    return { repositoryId: 42, permission: "none" };
  });
  const jira = new FakeJiraServer({
    serviceAccountEmail: "jira-service@example.com",
    apiToken: E2E_JIRA_API_TOKEN,
    readyStatus: STATUS.ready,
    toDoStatus: STATUS.todo,
    transitions: TRANSITIONS,
  });
  await jira.listen();

  const waitingIssue = jira.addIssue({ key: "PROJ-1001", status: { ...STATUS.waiting } });
  const deadIssue = jira.addIssue({ key: "PROJ-1002", status: { ...STATUS.queued } });
  const verifiedIssue = jira.addIssue({ key: "PROJ-1003", status: { ...STATUS.inReview } });
  const viewerDeadIssue = jira.addIssue({ key: "PROJ-1004", status: { ...STATUS.queued } });

  const config = createControlPlaneConfig(
    {
      databaseUrl: databaseUrl.toString(),
      operatorToken: "e2e-jira-operator-token-0123456789abcdef",
      runnerToken: "e2e-jira-runner-token-0123456789abcdefghij",
      host: "127.0.0.1",
      port: E2E_JIRA_PORT,
      artifactStoreDir: join(tempDir, "encrypted-artifacts"),
      artifactEncryptionKey: randomBytes(32).toString("base64"),
      publicUrl: `http://127.0.0.1:${E2E_JIRA_PORT}`,
      webDir: join(ROOT, "apps/web/dist"),
      allowedRepositories: [{ owner: "acme", name: "target", id: 42 }],
      allowedWorkflowRefs: ["refs/heads/main"],
      allowedModels: ["fake-model"],
      heartbeatIntervalMs: 200,
      runnerOfflineTimeoutMs: 10_000,
      defaultPageLimit: 50,
      maxPageLimit: 200,
      githubOAuth: {
        clientId: "e2e-client-id",
        clientSecret: "e2e-oauth-client-secret-0123456789",
        baseUrl: github.url,
        apiBaseUrl: github.url,
        redirectUrl: `http://127.0.0.1:${E2E_JIRA_PORT}/api/auth/github/callback`,
        scope: "read:org",
      },
      jira: {
        enabled: true,
        siteKey: "primary",
        siteUrl: jira.url,
        webhookSecret: E2E_JIRA_WEBHOOK_SECRET,
        serviceAccountEmail: "jira-service@example.com",
        apiToken: E2E_JIRA_API_TOKEN,
        serviceAccountAccountId: "svc-account-id",
        readyStatusName: STATUS.ready.name,
        readyStatusId: STATUS.ready.id,
        allowedIssueTypes: ["Task"],
        projectMappings: [
          {
            projectKey: "PROJ",
            repository: "acme/target",
            baseRef: "refs/heads/main",
            model: "fake-model",
            executionMode: "inline",
            acceptanceCriteriaFieldId: "customfield_10042",
          },
        ],
        syncMode: "enabled",
        syncTargets: SYNC_TARGETS,
        syncIntervalMs: 100,
        syncLeaseMs: 1_000,
        syncMaxAttempts: 3,
        syncRetryBaseDelayMs: 100,
        syncRetryMaxDelayMs: 200,
        schedulerIntervalMs: 500,
        reconcileIntervalMs: 60_000,
      },
    },
    ROOT,
  );

  const waitingSnapshot = snapshot({
    category: "waiting_for_human",
    reasonCode: "waiting_for_human",
    workItemId: FIXED_WORK_ITEMS.waiting,
    runId: FIXED_RUNS.waiting,
    issueId: waitingIssue.id,
    issueKey: waitingIssue.key,
  });
  await seedRun(pool, {
    runId: FIXED_RUNS.waiting,
    workItemId: FIXED_WORK_ITEMS.waiting,
    issueId: waitingIssue.id,
    issueKey: waitingIssue.key,
    runStatus: "waiting_for_input",
    runEnded: false,
    result: null,
    runPullRequest: null,
    factoryState: "waiting_for_approval",
    factoryStateReason: "approval_pending",
    finishOption: null,
    workItemState: "dispatched",
    desiredState: "waiting_for_human",
    desiredVersion: 4,
    appliedState: "waiting_for_human",
    appliedVersion: 4,
    lastTransitionId: "23",
    lastTransitionName: "Wait",
    outboxState: "completed",
    outboxAttempts: 1,
    lastErrorCategory: null,
    lastErrorCode: null,
    payloadSnapshot: waitingSnapshot,
    externalResult: { transitionId: "23", transitionName: "Wait", commentReused: false },
  });

  const deadSnapshot = snapshot({
    category: "in_progress",
    reasonCode: "in_progress",
    workItemId: FIXED_WORK_ITEMS.dead,
    runId: FIXED_RUNS.dead,
    issueId: deadIssue.id,
    issueKey: deadIssue.key,
  });
  await seedRun(pool, {
    runId: FIXED_RUNS.dead,
    workItemId: FIXED_WORK_ITEMS.dead,
    issueId: deadIssue.id,
    issueKey: deadIssue.key,
    runStatus: "queued",
    runEnded: false,
    result: null,
    runPullRequest: null,
    factoryState: "bootstrapping",
    factoryStateReason: "bootstrap_pending",
    finishOption: null,
    workItemState: "dispatched",
    desiredState: "in_progress",
    desiredVersion: 2,
    appliedState: "queued",
    appliedVersion: 1,
    lastTransitionId: "21",
    lastTransitionName: "Queue",
    outboxState: "dead_letter",
    outboxAttempts: 3,
    lastErrorCategory: "validation",
    lastErrorCode: "http_422",
    payloadSnapshot: deadSnapshot,
    externalResult: null,
  });

  const verifiedBase = {
    runId: FIXED_RUNS.verified,
    workItemId: FIXED_WORK_ITEMS.verified,
    issueId: verifiedIssue.id,
    issueKey: verifiedIssue.key,
    runStatus: "completed",
    runEnded: true,
    result: {
      status: "completed",
      reason: "normal_completion",
      summary: "Verified publication fixture",
      branch: "feature/demo",
      commit: "a".repeat(40),
      pullRequest: {
        url: E2E_REPORTED_PR_URL,
        number: 999,
        verified: false,
        source: "reported",
      },
      artifacts: [],
      error: null,
      messageCount: 1,
      sessionId: "seed",
      finishOption: "push_pr",
      publicationReceipt: null,
    },
    runPullRequest: {
      url: E2E_REPORTED_PR_URL,
      number: 999,
      verified: false,
      source: "reported",
    },
    factoryState: "completed",
    factoryStateReason: "normal_completion",
    finishOption: "push_pr",
    workItemState: "completed",
    desiredState: "in_progress",
    desiredVersion: 1,
    appliedState: "in_progress",
    appliedVersion: 1,
    lastTransitionId: "22",
    lastTransitionName: "Start Progress",
    outboxState: "completed" as const,
    outboxAttempts: 1,
    lastErrorCategory: null,
    lastErrorCode: null,
    payloadSnapshot: snapshot({
      category: "in_progress",
      reasonCode: "in_progress",
      workItemId: FIXED_WORK_ITEMS.verified,
      runId: FIXED_RUNS.verified,
      issueId: verifiedIssue.id,
      issueKey: verifiedIssue.key,
    }),
    externalResult: null,
    publicationRef: null,
  };
  await seedRun(pool, verifiedBase);
  const publication = await seedPublication(pool, {
    runId: FIXED_RUNS.verified,
    workItemId: FIXED_WORK_ITEMS.verified,
    issueId: verifiedIssue.id,
    issueKey: verifiedIssue.key,
  });
  await withTransaction(pool, async (client) => {
    await overrideSyncState(client, {
      ...verifiedBase,
      desiredState: "in_review",
      desiredVersion: 5,
      appliedState: "in_review",
      appliedVersion: 5,
      lastTransitionId: "28",
      lastTransitionName: "Review",
      payloadSnapshot: publication.snapshot,
      externalResult: {
        transitionId: "28",
        transitionName: "Review",
        commentReused: false,
        verifiedPublicationReceiptId: publication.receiptId,
      },
      publicationRef: publication.publicationRef,
    });
  });

  const viewerDeadSnapshot = snapshot({
    category: "in_progress",
    reasonCode: "in_progress",
    workItemId: FIXED_WORK_ITEMS.viewerDead,
    runId: FIXED_RUNS.viewerDead,
    issueId: viewerDeadIssue.id,
    issueKey: viewerDeadIssue.key,
  });
  await seedRun(pool, {
    runId: FIXED_RUNS.viewerDead,
    workItemId: FIXED_WORK_ITEMS.viewerDead,
    issueId: viewerDeadIssue.id,
    issueKey: viewerDeadIssue.key,
    runStatus: "queued",
    runEnded: false,
    result: null,
    runPullRequest: null,
    factoryState: "bootstrapping",
    factoryStateReason: "bootstrap_pending",
    finishOption: null,
    workItemState: "dispatched",
    desiredState: "in_progress",
    desiredVersion: 2,
    appliedState: "queued",
    appliedVersion: 1,
    lastTransitionId: "21",
    lastTransitionName: "Queue",
    outboxState: "dead_letter",
    outboxAttempts: 3,
    lastErrorCategory: "server_error",
    lastErrorCode: "http_500",
    payloadSnapshot: viewerDeadSnapshot,
    externalResult: null,
  });

  const server = new ControlPlaneServer({ config, pool });
  await server.listen();

  // A live, standalone factory run for the repository-scoped exception controls.
  const targetDir = join(tempDir, "verification-target");
  cpSync(join(ROOT, "tests/fixtures/target-repo"), targetDir, { recursive: true });
  const verificationRunId = "55555555-5555-4555-8555-555555555555";
  const sha = "a".repeat(40);
  await server.runs.create({
    id: verificationRunId, repository: { owner: "acme", name: "target", id: 42 },
    githubRunId: 70017, githubRunAttempt: 1, ref: "main", sha, status: "runner_connecting",
  });
  await server.orchestrationRepo.ensure(verificationRunId, { startMode: "manual", supervisionPolicy: "factory_v1" });
  const runner = new RemoteRunner({
    bridgeConfig: createBridgeConfig({
      cwd: targetDir, piBin: join(ROOT, "tests/fixtures/fake-pi.ts"), sessionDir: join(tempDir, "sessions"),
      extensions: [join(ROOT, "packages/pi-extension/src/index.ts")], port: 0,
    }, ROOT),
    remoteConfig: createRemoteConfig({
      controlPlaneUrl: server.url, repositoryOwner: "acme", repositoryName: "target", repositoryId: 42,
      githubRunId: 70017, githubRunAttempt: 1, ref: "main", sha, controlPlaneRunId: verificationRunId,
      model: "fake-model", startMode: "manual", supervisionPolicy: "factory_v1", executionMode: "inline",
      artifactDir: join(tempDir, "artifacts"), inactivityTimeoutMs: 240_000,
    }, { CONTROL_PLANE_RUNNER_TOKEN: config.runnerToken }, ROOT),
  });
  runner.start();

  let cleaning = false;
  const cleanup = async (): Promise<void> => {
    if (cleaning) return;
    cleaning = true;
    process.stdout.write("e2e jira fixture shutting down\n");
    if (runner.currentRunId) await runner.cancel("fixture shutdown").catch(() => undefined);
    await server.close().catch(() => undefined);
    await jira.close().catch(() => undefined);
    await github.close().catch(() => undefined);
    await pool.end().catch(() => undefined);
    await admin.query(`DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`).catch(() => undefined);
    await admin.end().catch(() => undefined);
    rmSync(tempDir, { recursive: true, force: true });
    process.exit(0);
  };
  process.on("SIGTERM", () => void cleanup());
  process.on("SIGINT", () => void cleanup());
  process.stdout.write(`e2e jira fixture ready on http://127.0.0.1:${E2E_JIRA_PORT}\n`);
  void FIXED_RUNS;
  void FIXED_WORK_ITEMS;
}

main().catch((error: unknown) => {
  process.stderr.write(
    `e2e jira fixture failed: ${error instanceof Error ? error.message : String(error)}\n`,
  );
  process.exit(1);
});
