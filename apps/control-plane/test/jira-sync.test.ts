import { describe, expect, it } from "vitest";
import {
  mapJiraSyncState,
  type JiraSyncSourceFacts,
  type JiraSyncTarget,
} from "@agent-actions-console/protocol";
import {
  ControlPlaneConfigError,
  JiraApiError,
  JiraClient,
  buildJiraSyncCommentBody,
  createControlPlaneConfig,
  describeConfig,
  isAuthorizedForAction,
  jiraCommentText,
  jiraSyncCommentMarker,
  loadControlPlaneConfigFromEnv,
  type ControlPlaneConfigInput,
} from "../src/index.js";
import {
  DEFAULT_JIRA_READY_STATUS,
  DEFAULT_JIRA_TODO_STATUS,
  FakeJiraServer,
} from "../../../tests/fixtures/fake-jira.js";

const WEBHOOK_SECRET = "jira-webhook-secret-0123456789abcdef";
const API_TOKEN = "jira-api-token-0123456789abcdef";
const SERVICE_EMAIL = "jira-service@example.com";

const baseFacts: JiraSyncSourceFacts = {
  workItemState: "dispatched",
  runId: "run-1",
  runStatus: "running",
  runEnded: false,
  runHasResult: false,
  runReason: null,
  bootstrapState: "prompt_accepted",
  factoryState: "active",
  factoryStateReason: "agent_active",
  finishOption: null,
  publicationState: "not_required",
  hasVerifiedPublication: false,
  lastErrorCode: null,
  withdrawnAfterDispatch: false,
};

const ALL_TARGETS: Record<
  "queued" | "in_progress" | "waiting_for_human" | "checkpointed" | "cancelled" | "failed" | "completed" | "in_review",
  JiraSyncTarget
> = {
  queued: { statusName: "Agent Queued", statusId: "10010", transitionId: "21" },
  in_progress: { statusName: "In Progress", statusId: "10011", transitionId: "22" },
  waiting_for_human: { statusName: "Waiting for Human", statusId: "10012", transitionId: "23" },
  checkpointed: { statusName: "Agent Paused", statusId: "10013", transitionId: "24" },
  cancelled: { statusName: "Cancelled", statusId: "10014", transitionId: "25" },
  failed: { statusName: "Agent Failed", statusId: "10015", transitionId: "26" },
  completed: { statusName: "Completed", statusId: "10016", transitionId: "27" },
  in_review: { statusName: "In Review", statusId: "10017", transitionId: "28" },
};

function baseInput(overrides: Partial<ControlPlaneConfigInput> = {}): ControlPlaneConfigInput {
  return {
    databaseUrl: "postgres://user:pass@127.0.0.1:5432/aac",
    operatorToken: "operator-token-0123456789abcdef",
    runnerToken: "runner-token-0123456789abcdefghij",
    allowedRepositories: [{ owner: "acme", name: "target", id: 42 }],
    allowedWorkflowRefs: ["refs/heads/main"],
    allowedModels: ["kimi-k3.1-pro"],
    ...overrides,
  };
}

function validJira(overrides: Record<string, unknown> = {}): NonNullable<ControlPlaneConfigInput["jira"]> {
  return {
    enabled: true,
    siteKey: "primary",
    siteUrl: "https://jira.example.com",
    webhookSecret: WEBHOOK_SECRET,
    serviceAccountEmail: SERVICE_EMAIL,
    apiToken: API_TOKEN,
    readyStatusName: "Ready for Agent",
    readyStatusId: "10001",
    allowedIssueTypes: ["Task", "Story", "Bug"],
    projectMappings: [
      "PROJ=acme/target|refs/heads/main|kimi-k3.1-pro|inline|customfield_10042",
    ],
    ...overrides,
  };
}

describe("durable factory state to Jira mapping policy", () => {
  it("maps every durable lifecycle category and reason explicitly", () => {
    const cases: Array<[Partial<JiraSyncSourceFacts>, string, string]> = [
      [{ workItemState: "queued", runId: null, runStatus: null }, "queued", "queued"],
      [{ workItemState: "dispatching", runId: null, runStatus: null }, "queued", "queued"],
      [{ workItemState: "dispatched" }, "in_progress", "in_progress"],
      [{ runStatus: "runner_connecting" }, "in_progress", "in_progress"],
      [{ runStatus: "waiting_for_input" }, "waiting_for_human", "waiting_for_human"],
      [{ factoryState: "waiting_for_approval", factoryStateReason: "approval_pending" }, "waiting_for_human", "waiting_for_human"],
      [{ factoryState: "waiting_for_human_input" }, "waiting_for_human", "waiting_for_human"],
      [{ runStatus: "checkpointed" }, "checkpointed", "checkpointed"],
      [{ workItemState: "checkpointed" }, "checkpointed", "checkpointed"],
      [{ workItemState: "cancelled", lastErrorCode: "ready_withdrawn_before_dispatch" }, "cancelled", "ready_withdrawn_before_dispatch"],
      [{ runStatus: "cancelled", runEnded: true }, "cancelled", "cancelled"],
      [{ workItemState: "failed", runEnded: true, runStatus: "failed", runReason: "workflow_incomplete" }, "failed", "workflow_incomplete"],
      [{ workItemState: "failed", lastErrorCode: "dispatch_retry_exhausted" }, "failed", "dispatch_retry_exhausted"],
      [{ bootstrapState: "failed" }, "failed", "bootstrap_failed"],
      [{ factoryState: "failed", factoryStateReason: "workflow_incomplete" }, "failed", "workflow_incomplete"],
      [{ publicationState: "failed" }, "failed", "publication_failed"],
      [{ factoryStateReason: "publication_failed" }, "failed", "publication_failed"],
      [{ runEnded: true, runHasResult: true, runStatus: "failed", runReason: "workflow_incomplete" }, "failed", "workflow_incomplete"],
      [{ runEnded: true, runHasResult: true, runStatus: "completed", finishOption: "keep_branch" }, "completed", "keep_branch"],
      [{ runEnded: true, runHasResult: true, runStatus: "completed", finishOption: null }, "completed", "completed"],
      [{ workItemState: "completed", runEnded: true, runHasResult: true, runStatus: "completed", finishOption: "keep_branch" }, "completed", "keep_branch"],
      [{ workItemState: "completed", runEnded: true, runHasResult: true, runStatus: "completed", finishOption: "push_pr" }, "failed", "publication_unverified"],
      [{ runEnded: true, runHasResult: true, runStatus: "completed", finishOption: "push_pr" }, "failed", "publication_unverified"],
      [{ hasVerifiedPublication: true }, "in_review", "verified_pr"],
      [{ workItemState: "completed", runEnded: true, runHasResult: true, runStatus: "completed", finishOption: "push_pr", hasVerifiedPublication: true }, "in_review", "verified_pr"],
      // Verified receipt never overrides failure/cancellation/checkpoint terminal states.
      [{ workItemState: "failed", hasVerifiedPublication: true, runEnded: true, runStatus: "failed", runReason: "workflow_incomplete" }, "failed", "workflow_incomplete"],
      [{ workItemState: "cancelled", hasVerifiedPublication: true }, "cancelled", "cancelled"],
      [{ workItemState: "checkpointed", hasVerifiedPublication: true }, "checkpointed", "checkpointed"],
      // Provisional transport completed/stopped without finalization stays in progress.
      [{ runStatus: "completed", runEnded: false, runHasResult: false, finishOption: "push_pr" }, "in_progress", "in_progress"],
      // Withdrawal after dispatch does not alter the run-derived category.
      [{ withdrawnAfterDispatch: true }, "in_progress", "in_progress"],
    ];
    for (const [patch, category, reasonCode] of cases) {
      expect(mapJiraSyncState({ ...baseFacts, ...patch })).toEqual({ category, reasonCode });
    }
  });

  it("sanitizes bounded failure reason codes", () => {
    const mapped = mapJiraSyncState({
      ...baseFacts,
      workItemState: "failed",
      lastErrorCode: `Bad Reason\nWith Spaces ${"x".repeat(100)}`,
    });
    expect(mapped.category).toBe("failed");
    expect(mapped.reasonCode).toMatch(/^[a-z0-9_-]{1,64}$/);
    expect(mapJiraSyncState({ ...baseFacts, workItemState: "failed", lastErrorCode: "!!!" })).toEqual({
      category: "failed",
      reasonCode: "___",
    });
  });
});

describe("Jira sync rollout configuration", () => {
  it("requires complete targets when sync is enabled and supports per-project overrides", () => {
    expect(() =>
      createControlPlaneConfig(baseInput({ jira: validJira({ syncMode: "enabled" }) })),
    ).toThrow(/syncTargets must configure every Jira sync category/);
    expect(() =>
      createControlPlaneConfig(
        baseInput({ jira: validJira({ syncMode: "enabled", syncTargets: { queued: ALL_TARGETS.queued } }) }),
      ),
    ).toThrow(/missing in_progress/);
    const enabled = createControlPlaneConfig(
      baseInput({ jira: validJira({ syncMode: "enabled", syncTargets: ALL_TARGETS }) }),
    );
    expect(enabled.jira?.syncMode).toBe("enabled");
    expect(enabled.jira?.syncTargets).toEqual(ALL_TARGETS);
    expect(describeConfig(enabled)).toContain("jiraSyncMode=enabled");
    expect(describeConfig(enabled)).not.toContain(WEBHOOK_SECRET);
    expect(describeConfig(enabled)).not.toContain(API_TOKEN);

    const perProject = createControlPlaneConfig(
      baseInput({
        jira: validJira({
          syncMode: "enabled",
          projectMappings: [
            {
              projectKey: "PROJ",
              repository: "acme/target",
              baseRef: "refs/heads/main",
              model: "kimi-k3.1-pro",
              executionMode: "inline",
              acceptanceCriteriaFieldId: "customfield_10042",
              syncTargets: ALL_TARGETS,
            },
          ],
        }),
      }),
    );
    expect(perProject.jira?.projectMappings[0]?.syncTargets).toEqual(ALL_TARGETS);
  });

  it("rejects invalid target categories, status ids, and transition ids", () => {
    const cases: Array<[Record<string, unknown>, RegExp]> = [
      [{ syncMode: "invalid" }, /jira\.syncMode/],
      [{ syncMode: "enabled", syncTargets: { unknown: ALL_TARGETS.queued } }, /unknown sync category/],
      [
        { syncMode: "enabled", syncTargets: { ...ALL_TARGETS, queued: { statusName: "" } } },
        /statusName/,
      ],
      [
        {
          syncMode: "enabled",
          syncTargets: { ...ALL_TARGETS, queued: { statusName: "Agent Queued", statusId: "abc" } },
        },
        /statusId/,
      ],
      [
        {
          syncMode: "enabled",
          syncTargets: {
            ...ALL_TARGETS,
            queued: { statusName: "Agent Queued", transitionId: "not-a-number" },
          },
        },
        /transitionId/,
      ],
    ];
    for (const [overrides, pattern] of cases) {
      expect(() =>
        createControlPlaneConfig(baseInput({ jira: validJira(overrides) })),
      ).toThrow(pattern);
    }
  });

  it("dries run and validates intake without requiring sync writes", () => {
    const dry = createControlPlaneConfig(
      baseInput({ jira: validJira({ dryRun: true, syncMode: "enabled" }) }),
    );
    expect(dry.jira?.dryRun).toBe(true);
    expect(dry.jira?.syncMode).toBe("dry_run");
    expect(describeConfig(dry)).toContain("jiraDryRun=true");

    const env = loadControlPlaneConfigFromEnv({
      HOST: "127.0.0.1",
      DATABASE_URL: "postgres://user:pass@127.0.0.1:5432/aac",
      CONTROL_PLANE_OPERATOR_TOKEN: "operator-token-0123456789abcdef",
      CONTROL_PLANE_RUNNER_TOKEN: "runner-token-0123456789abcdefghij",
      ALLOWED_REPOSITORIES: "acme/target=42",
      ALLOWED_WORKFLOW_REFS: "refs/heads/main",
      ALLOWED_MODELS: "kimi-k3.1-pro",
      JIRA_ENABLED: "true",
      JIRA_SITE_KEY: "primary",
      JIRA_SITE_URL: "https://jira.example.com",
      JIRA_WEBHOOK_SECRET: WEBHOOK_SECRET,
      JIRA_SERVICE_ACCOUNT_EMAIL: SERVICE_EMAIL,
      JIRA_API_TOKEN: API_TOKEN,
      JIRA_READY_STATUS: "Ready for Agent",
      JIRA_READY_STATUS_ID: "10001",
      JIRA_PROJECT_MAPPINGS: "PROJ=acme/target|refs/heads/main|kimi-k3.1-pro|inline|customfield_10042",
      JIRA_SYNC_MODE: "enabled",
      JIRA_SYNC_TARGETS:
        "queued=Agent Queued#10010@21,in_progress=In Progress#10011@22,waiting_for_human=Waiting for Human#10012@23,checkpointed=Agent Paused#10013@24,cancelled=Cancelled#10014@25,failed=Agent Failed#10015@26,completed=Completed#10016@27,in_review=In Review#10017@28",
      JIRA_SYNC_CONCURRENCY: "3",
      JIRA_SYNC_MAX_ATTEMPTS: "5",
    });
    expect(env.jira?.syncMode).toBe("enabled");
    expect(env.jira?.syncTargets.in_review).toEqual({
      statusName: "In Review",
      statusId: "10017",
      transitionId: "28",
    });
    expect(env.jira?.syncConcurrency).toBe(3);
    expect(env.jira?.syncMaxAttempts).toBe(5);
    expect(() =>
      loadControlPlaneConfigFromEnv({
        HOST: "127.0.0.1",
        DATABASE_URL: "postgres://user:pass@127.0.0.1:5432/aac",
        CONTROL_PLANE_OPERATOR_TOKEN: "operator-token-0123456789abcdef",
        CONTROL_PLANE_RUNNER_TOKEN: "runner-token-0123456789abcdefghij",
        ALLOWED_REPOSITORIES: "acme/target=42",
        ALLOWED_WORKFLOW_REFS: "refs/heads/main",
        ALLOWED_MODELS: "kimi-k3.1-pro",
        JIRA_ENABLED: "true",
        JIRA_SITE_KEY: "primary",
        JIRA_SITE_URL: "https://jira.example.com",
        JIRA_WEBHOOK_SECRET: WEBHOOK_SECRET,
        JIRA_SERVICE_ACCOUNT_EMAIL: SERVICE_EMAIL,
        JIRA_API_TOKEN: API_TOKEN,
        JIRA_READY_STATUS: "Ready for Agent",
        JIRA_PROJECT_MAPPINGS: "PROJ=acme/target|refs/heads/main|kimi-k3.1-pro|inline|customfield_10042",
        JIRA_SYNC_MODE: "enabled",
        JIRA_SYNC_TARGETS: "in_progress=In Progress",
      }),
    ).toThrow(ControlPlaneConfigError);
  });

  it("restricts manual dead-letter retry to admins", () => {
    expect(isAuthorizedForAction("admin", "jira_sync_retry")).toBe(true);
    expect(isAuthorizedForAction("approver", "jira_sync_retry")).toBe(false);
    expect(isAuthorizedForAction("operator", "jira_sync_retry")).toBe(false);
    expect(isAuthorizedForAction("viewer", "jira_sync_retry")).toBe(false);
    expect(isAuthorizedForAction(null, "jira_sync_retry")).toBe(false);
  });
});

describe("Jira write client and bounded sync comments", () => {
  it("performs transitions/comments, lists comments, and classifies errors with Retry-After", async () => {
    const jira = new FakeJiraServer({
      serviceAccountEmail: SERVICE_EMAIL,
      apiToken: API_TOKEN,
      readyStatus: DEFAULT_JIRA_READY_STATUS,
      toDoStatus: DEFAULT_JIRA_TODO_STATUS,
      transitions: [
        { id: "22", name: "Start Progress", to: { id: "10002", name: "In Progress" } },
      ],
    });
    const url = await jira.listen();
    try {
      const issue = jira.addIssue({ key: "PROJ-1", projectKey: "PROJ" });
      const config = createControlPlaneConfig(
        baseInput({
          jira: validJira({
            siteUrl: url,
            syncMode: "enabled",
            syncTargets: ALL_TARGETS,
          }),
        }),
      ).jira!;
      const client = new JiraClient(config);
      await client.transitionIssue(issue.id, "22");
      expect(jira.issueStatus(issue.id)).toEqual({ id: "10002", name: "In Progress" });
      const created = await client.addIssueComment(issue.id, {
        type: "doc",
        version: 1,
        content: [{ type: "paragraph", content: [{ type: "text", text: "bounded comment" }] }],
      });
      expect(created.id).toBe("comment-1");
      const comments = await client.listIssueComments(issue.id);
      expect(comments).toHaveLength(1);
      expect(jiraCommentText(comments[0]?.body)).toContain("bounded comment");
      expect(jiraCommentText({ type: "doc", content: [{ type: "text", text: "abc" }] })).toBe("abc");

      jira.failNextTransitionPosts(1, 429, { retryAfterSeconds: 2 });
      await expect(client.transitionIssue(issue.id, "22")).rejects.toMatchObject({
        status: 429,
        retryable: true,
        retryAfterMs: 2_000,
        errorCode: "http_429",
      });
      for (const status of [401, 403, 404, 422]) {
        jira.failNextTransitionPosts(1, status);
        let caught: unknown;
        try {
          await client.transitionIssue(issue.id, "22");
        } catch (error) {
          caught = error;
        }
        expect(caught).toBeInstanceOf(JiraApiError);
        expect(caught).toMatchObject({ status, retryable: false });
      }
      for (const status of [409, 500, 503]) {
        jira.failNextTransitionPosts(1, status);
        let caught: unknown;
        try {
          await client.transitionIssue(issue.id, "22");
        } catch (error) {
          caught = error;
        }
        expect(caught).toBeInstanceOf(JiraApiError);
        expect(caught).toMatchObject({ status, retryable: true });
      }
      jira.failNextTransitionPosts(1, 0);
      await expect(client.transitionIssue(issue.id, "22")).rejects.toMatchObject({
        status: 0,
        retryable: true,
        errorCode: "network",
      });
    } finally {
      await jira.close();
    }
  });

  it("builds deterministic bounded metadata-only comments with markers", () => {
    const operation = {
      workItemId: "11111111-2222-3333-4444-555555555555",
      dedupeKey: "jira-state-sync:11111111-2222-3333-4444-555555555555:v4",
      desiredState: "in_review" as const,
      desiredVersion: 4,
    };
    const marker = jiraSyncCommentMarker(operation);
    expect(marker).toBe(jiraSyncCommentMarker(operation));
    expect(marker.length).toBeLessThan(100);
    const payload = {
      schemaVersion: 1,
      category: "in_review" as const,
      reasonCode: "verified_pr",
      workItemId: operation.workItemId,
      siteKey: "primary",
      siteUrl: "https://jira.example.com",
      issueId: "10001",
      issueKey: "PROJ-1",
      projectKey: "PROJ",
      repositoryId: 42,
      repositoryOwner: "acme",
      repositoryName: "target",
      issueRevision: "2026-01-01T00:00:00.000Z",
      runId: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
      withdrawnAfterDispatch: true,
      branch: "feature/demo",
      commit: "a".repeat(40),
      publication: {
        receiptId: "99999999-2222-3333-4444-555555555555",
        runId: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
        repositoryId: 42,
        prNumber: 7,
        prUrl: "https://github.com/acme/target/pull/7",
        branch: "feature/demo",
        headSha: "a".repeat(40),
        candidateHash: "b".repeat(64),
        verifiedAt: "2026-01-01T00:00:00.000Z",
      },
    };
    const built = buildJiraSyncCommentBody({
      operation,
      payload,
      publicUrl: "https://console.example.com",
    });
    expect(built.marker).toBe(marker);
    expect(built.text).toContain("State: In Review (verified_pr)");
    expect(built.text).toContain("Console: https://console.example.com/runs/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee");
    expect(built.text).toContain("Branch: feature/demo");
    expect(built.text).toContain(`Commit: ${"a".repeat(40)}`);
    expect(built.text).toContain("Pull request (GitHub-verified): https://github.com/acme/target/pull/7");
    expect(built.text).toContain("left Ready after dispatch");
    expect(built.text).toContain(`Sync marker: ${marker}`);
    expect(built.text.length).toBeLessThanOrEqual(1_800);
    expect(built.text).not.toContain("\u0000");
    // Non-https PR URLs are never emitted.
    const unsafe = buildJiraSyncCommentBody({
      operation,
      payload: {
        ...payload,
        publication: { ...payload.publication, prUrl: "http://insecure.example/pr/7" },
      },
      publicUrl: "https://console.example.com",
    });
    expect(unsafe.text).not.toContain("insecure.example");
  });
});
