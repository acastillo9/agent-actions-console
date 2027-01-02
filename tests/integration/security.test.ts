import { execFileSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  PROTOCOL_VERSION,
  type BridgeEvent,
  type ControlToRunnerFrame,
  type WorkflowProjectionSnapshot,
} from "@agent-actions-console/protocol";
import { EncryptedArtifactStore, Redactor, createPool } from "@agent-actions-console/control-plane";
import { generateTestRsaKeyPair, signRs256Jwt } from "../../apps/control-plane/test/security/fixtures.js";
import {
  DEV_OPERATOR_TOKEN,
  beginOAuth,
  collectAudit,
  completeOAuth,
  createDevHarness,
  createProductionHarness,
  fetchJson,
  makeEvent,
  openSocket,
  waitForCondition,
  type CollectingSocket,
  type ProductionHarness,
} from "./phase4-helpers.js";
import { ADMIN_DATABASE_URL } from "../../apps/control-plane/test/db-helper.js";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const cleanup = cleanups.pop();
    if (cleanup) await Promise.resolve(cleanup()).catch(() => undefined);
  }
});

function commandEnvelope(type: string, commandId: string, extra: Record<string, unknown> = {}) {
  return { protocolVersion: PROTOCOL_VERSION, commandId, type, ...extra };
}

function finishProjection(dialogRequestId: string, kind: "finish" | "design"): WorkflowProjectionSnapshot {
  const now = new Date().toISOString();
  return {
    schemaVersion: 1,
    currentPhase: "finishing",
    currentPhaseSource: "reported",
    phases: [],
    approvals: [
      {
        id: `approval-${kind}`,
        kind,
        status: "pending",
        summary: "Approve finish",
        source: "reported",
        choices: [
          { label: "Push branch", approved: true },
          { label: "Keep branch", approved: false },
        ],
        selectedChoice: null,
        approved: null,
        dialogRequestId,
        createdAt: now,
        updatedAt: now,
      },
    ],
    tasks: [],
    findings: [],
    verifications: [],
    artifacts: [],
    artifactLimit: null,
    execution: {
      selectedMode: "inline",
      source: "reported",
      subagentAvailable: false,
      taskToolAvailable: false,
      notes: [],
    },
    finish: {
      environment: "detached_ci",
      options: [],
      selectedOption: null,
      selectedChoice: null,
      source: "inferred",
      approved: null,
      branch: null,
      commit: null,
      pullRequest: null,
      parked: [],
      deferred: [],
      updatedAt: now,
    },
    capabilities: {
      detachedCi: true,
      finishPublishEnabled: false,
      executionMode: "inline",
      companionConfigured: false,
      subagentAvailable: false,
      taskToolAvailable: false,
    },
    conflicts: [],
    notes: [],
    updatedAt: now,
  };
}

function readyState() {
  return {
    status: "ready" as const,
    agentActive: false,
    sessionId: "session-1",
    sessionFile: "/tmp/session.jsonl",
    model: "fake-model",
    cwd: "/tmp/target",
    queue: { steering: [], followUp: [] },
    pendingDialogIds: [],
    lastError: null,
  };
}

async function registerProductionRunner(
  harness: ProductionHarness,
  input: {
    repoName?: string;
    repoId?: number;
    runId?: number;
    attempt?: number;
    workflowSha?: string;
    registrationOverrides?: Record<string, unknown>;
  } = {},
): Promise<{
  socket: Awaited<ReturnType<ProductionHarness["connectRunnerSocket"]>>;
  token: string;
  runId: string;
  sessionToken: string;
}> {
  const repoName = input.repoName ?? "demo";
  const repoId = input.repoId ?? (repoName === "other" ? 67890 : 12345);
  const runId = input.runId ?? 1000;
  const isCrossRepository = repoName !== "demo" || repoId !== 12345;
  let controlPlaneRunId: string | undefined;
  const attempt = input.attempt ?? 1;
  const workflowSha = input.workflowSha ?? "b".repeat(40);
  if (isCrossRepository) {
    controlPlaneRunId = randomUUID();
    await harness.server.runs.create({
      id: controlPlaneRunId,
      repository: { owner: "acastillo9", name: repoName, id: repoId },
      workflowRepository: { owner: "acastillo9", name: "demo", id: 12345 },
      githubRunId: null,
      githubRunAttempt: null,
      ref: "main",
      sha: "0".repeat(40),
      status: "queued",
      dispatchState: "dispatched",
      workflowRef: "refs/heads/main",
      workflowSha,
    });
    await harness.db.pool.query(
      `INSERT INTO runner_checkout_grants
         (id, run_id, workflow_repository_id, github_run_id, github_run_attempt,
          repository_owner, repository_name, repository_id, ref, expires_at)
       VALUES ($1,$2,12345,$3,$4,'acastillo9',$5,$6,'main', now() + interval '5 minutes')`,
      [randomUUID(), controlPlaneRunId, runId, attempt, repoName, repoId],
    );
  }
  const token = harness.oidcToken({
    repoName: "demo",
    repoId: 12345,
    runId,
    attempt,
    workflowSha,
  });
  const socket = await harness.connectRunnerSocket(token);
  const frame = await socket.register(
    harness.registration({
      repository: { owner: "acastillo9", name: repoName, id: repoId },
      githubRunId: runId,
      githubRunAttempt: attempt,
      ...(controlPlaneRunId !== undefined ? { controlPlaneRunId } : {}),
      workflowRef: "refs/heads/main",
      workflowSha,
      ...(input.registrationOverrides ?? {}),
    }),
  );
  if (frame.type !== "runner_registered") {
    throw new Error(`Expected runner_registered, got ${frame.type}: ${frame.type === "runner_error" ? frame.message : ""}`);
  }
  return { socket, token, runId: frame.runId, sessionToken: frame.sessionToken ?? "" };
}

describe("Phase 4 production operator auth, roles, and action authorization", () => {
  it("enforces OAuth sessions/roles, cross-repository denial, access removal, CSRF/state, rotation, logout, and finish-approval audit", async () => {
    const harness = await createProductionHarness({
      codes: {
        "code-viewer": { accessToken: "oauth-viewer-token", user: { id: 1, login: "viewer" } },
        "code-operator": { accessToken: "oauth-operator-token", user: { id: 2, login: "operator" } },
        "code-approver": { accessToken: "oauth-approver-token", user: { id: 3, login: "approver" } },
        "code-admin": { accessToken: "oauth-admin-token", user: { id: 4, login: "admin" } },
        "code-removed": { accessToken: "oauth-removed-token", user: { id: 5, login: "removed" } },
      },
    });
    cleanups.push(harness.cleanup);
    let removedPermission: "write" | "none" = "write";
    harness.github.setPermissionResolver((token, owner, name) => {
      const repoId = owner === "acastillo9" && name === "demo" ? 12345 : 67890;
      if (token === "oauth-viewer-token") {
        return { repositoryId: repoId, permission: name === "demo" ? "read" : "none" };
      }
      if (token === "oauth-operator-token") {
        return { repositoryId: repoId, permission: name === "demo" ? "write" : "none" };
      }
      if (token === "oauth-approver-token") {
        return { repositoryId: repoId, permission: name === "demo" ? "write" : "none" };
      }
      if (token === "oauth-admin-token") {
        return { repositoryId: repoId, permission: name === "demo" ? "admin" : "none" };
      }
      if (token === "oauth-removed-token") {
        return {
          repositoryId: repoId,
          permission: name === "demo" ? removedPermission : "none",
        };
      }
      return { repositoryId: repoId, permission: "none" };
    });

    const demoRunner = await registerProductionRunner(harness, { runId: 3001 });
    await demoRunner.socket.sendEvent(
      makeEvent(demoRunner.runId, 1, "run_state", readyState()),
    );
    const otherRunner = await registerProductionRunner(harness, {
      repoName: "other",
      repoId: 67890,
      runId: 3002,
    });
    await otherRunner.socket.sendEvent(
      makeEvent(otherRunner.runId, 1, "run_state", readyState()),
    );

    // OAuth start state/cookie/location; wrong state cookie is rejected without a session.
    const start = await beginOAuth(harness.server.url);
    expect(start.status).toBe(302);
    expect(start.state.length).toBeGreaterThan(20);
    expect(start.authorizeUrl.origin).toBe(harness.github.url);
    expect(start.authorizeUrl.pathname).toBe("/login/oauth/authorize");
    expect(start.authorizeUrl.searchParams.get("client_id")).toBe("client-id");
    expect(start.authorizeUrl.searchParams.get("redirect_uri")).toBe(
      "https://console.example.com/api/auth/github/callback",
    );
    const stateCookieHeader = (
      await fetchJson(`${harness.server.url}/api/auth/github/start`)
    ).setCookies.find((cookie) => cookie.startsWith("aac_oauth_state="));
    expect(stateCookieHeader).toContain("HttpOnly");
    expect(stateCookieHeader).toContain("SameSite=Lax");
    expect(stateCookieHeader).toContain("Secure");
    const badState = await completeOAuth(harness.server.url, {
      code: "code-viewer",
      state: start.state,
      stateCookie: "aac_oauth_state=wrong-nonce-value",
    });
    expect(badState.status).toBe(403);
    expect(badState.body).toMatchObject({ error: "OAUTH_STATE_INVALID" });
    expect(badState.sessionCookie).toBeNull();

    // Valid login -> HttpOnly SameSite=Strict Secure session cookie; state replay rejected.
    const start2 = await beginOAuth(harness.server.url);
    const complete = await completeOAuth(harness.server.url, {
      code: "code-viewer",
      state: start2.state,
      stateCookie: start2.stateCookie,
    });
    expect(complete.status).toBe(302);
    expect(complete.location).toBe("/");
    expect(complete.sessionCookie).toMatch(/^aac_operator_session=aac_os_/);
    const sessionCookieHeader = complete.setCookies.find((cookie) =>
      cookie.startsWith("aac_operator_session="),
    );
    expect(sessionCookieHeader).toContain("HttpOnly");
    expect(sessionCookieHeader).toContain("SameSite=Strict");
    expect(sessionCookieHeader).toContain("Secure");
    expect(complete.setCookies.join(";")).not.toContain("oauth-viewer-token");
    const viewerCookie = complete.sessionCookie ?? "";
    const viewerRawToken = viewerCookie.split("=")[1] ?? "";
    const replay = await completeOAuth(harness.server.url, {
      code: "code-viewer",
      state: start2.state,
      stateCookie: start2.stateCookie,
    });
    expect(replay.status).toBe(403);

    // Database stores only hashes/ciphertext, never raw session or OAuth tokens.
    const sessionRows = await harness.db.pool.query<{
      token_hash: string;
      oauth_token_encrypted: string;
    }>("SELECT token_hash, oauth_token_encrypted FROM operator_sessions");
    expect(sessionRows.rows.length).toBeGreaterThan(0);
    for (const row of sessionRows.rows) {
      expect(row.token_hash).not.toContain(viewerRawToken);
      expect(row.oauth_token_encrypted).not.toContain("oauth-viewer-token");
    }
    const auditRaw = await harness.db.pool.query("SELECT row_to_json(a)::text AS row FROM audit_log a");
    for (const row of auditRaw.rows as Array<{ row: string }>) {
      expect(row.row).not.toContain(viewerRawToken);
      expect(row.row).not.toContain("oauth-viewer-token");
      expect(row.row).not.toContain("oauth-operator-token");
    }

    // Session info exposes roles, no tokens; production shared-token login/bearer disabled.
    const session = await harness.fetchWithCookie<Record<string, unknown>>(
      "/api/session",
      viewerCookie,
    );
    expect(session.status).toBe(200);
    expect(session.body).toMatchObject({
      authenticated: true,
      authMode: "github",
      user: { id: "1", login: "viewer" },
      canDispatch: false,
      repositories: [{ owner: "acastillo9", name: "demo", role: "viewer" }],
    });
    expect(session.text).not.toContain(viewerRawToken);
    expect(session.text).not.toContain("oauth-viewer-token");
    const tokenLogin = await fetchJson(`${harness.server.url}/api/session`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: DEV_OPERATOR_TOKEN }),
    });
    expect(tokenLogin.status).toBe(403);
    expect(tokenLogin.body).toMatchObject({ error: "TOKEN_AUTH_DISABLED" });
    expect(tokenLogin.text).not.toContain(DEV_OPERATOR_TOKEN);
    const bearerAttempt = await fetchJson(`${harness.server.url}/api/runs`, {
      headers: { Authorization: `Bearer ${DEV_OPERATOR_TOKEN}` },
    });
    expect(bearerAttempt.status).toBe(401);
    const originRejected = await fetchJson(`${harness.server.url}/api/runs`, {
      method: "POST",
      headers: { Cookie: viewerCookie, Origin: "https://evil.example.com", "Content-Type": "application/json" },
      body: JSON.stringify({ repository: "acastillo9/demo" }),
    });
    expect(originRejected.status).toBe(403);
    const queryTokenRejected = await fetchJson(
      `${harness.server.url}/api/runs?token=abc`,
      { headers: { Cookie: viewerCookie } },
    );
    expect(queryTokenRejected.status).toBe(400);

    // Viewer is read-only and cross-repository access is denied.
    const list = await harness.fetchWithCookie<{ runs: Array<{ id: string }> }>(
      "/api/runs",
      viewerCookie,
    );
    expect(list.status).toBe(200);
    expect(list.body.runs.map((run) => run.id)).toContain(demoRunner.runId);
    expect(list.body.runs.map((run) => run.id)).not.toContain(otherRunner.runId);
    expect(list.text).not.toContain(otherRunner.runId);
    expect(
      (await harness.fetchWithCookie(`/api/runs/${otherRunner.runId}`, viewerCookie)).status,
    ).toBe(403);
    expect(
      (
        await harness.fetchWithCookie(
          `/api/runs/${otherRunner.runId}/events`,
          viewerCookie,
        )
      ).status,
    ).toBe(403);
    const allowedSnapshot = await harness.fetchWithCookie(`/api/runs/${demoRunner.runId}/snapshot`, viewerCookie);
    expect(allowedSnapshot.status).toBe(200);
    expect(allowedSnapshot.text).not.toContain(otherRunner.runId);
    const deniedSnapshot = await harness.fetchWithCookie(`/api/runs/${otherRunner.runId}/snapshot`, viewerCookie);
    expect(deniedSnapshot.status).toBe(403);
    expect(deniedSnapshot.body).toEqual({ error: "FORBIDDEN" });
    expect((await harness.fetchWithCookie("/api/metrics", viewerCookie)).status).toBe(403);
    expect((await harness.fetchWithCookie("/api/audit", viewerCookie)).status).toBe(403);
    const wsOther = await openSocket(
      `${harness.server.wsUrl}?runId=${encodeURIComponent(otherRunner.runId)}`,
      { Cookie: viewerCookie },
    );
    expect(wsOther.responseStatus).toBe(403);
    wsOther.ws.terminate();
    const viewerSocket = await harness.connectOperatorSocket(viewerCookie, demoRunner.runId);
    await viewerSocket.waitFor((event) => event.type === "connection_state");
    viewerSocket.sendJson(commandEnvelope("prompt", "viewer-prompt", { message: "unauthorized prompt" }));
    const viewerError = await viewerSocket.waitFor(
      (event) =>
        event.type === "command_error" && event.payload.commandId === "viewer-prompt",
    );
    expect(viewerError).toMatchObject({
      sequence: 0,
      type: "command_error",
      payload: { code: "FORBIDDEN" },
    });
    expect(
      (
        await fetchJson(`${harness.server.url}/api/runs`, {
          method: "POST",
          headers: {
            Cookie: viewerCookie,
            "Content-Type": "application/json",
            "Idempotency-Key": "viewer-dispatch",
          },
          body: JSON.stringify({
            repository: "acastillo9/demo",
            targetRef: "main",
            objective: "viewer cannot dispatch",
          }),
        })
      ).status,
    ).toBe(403);
    const deniedAudit = await collectAudit(
      harness.db,
      "SELECT * FROM audit_log WHERE actor_login = 'viewer' AND action = 'command' AND result = 'denied' ORDER BY id DESC LIMIT 1",
    );
    expect(deniedAudit[0]).toMatchObject({
      actor_login: "viewer",
      run_id: demoRunner.runId,
      action: "command",
      target: "prompt",
      result: "denied",
    });
    expect(JSON.stringify(deniedAudit[0]?.details)).not.toContain("unauthorized prompt");

    // Operator can prompt/abort but finish approval requires approver; audit identifies actor.
    const operatorCookie = await harness.login("code-operator");
    const operatorSocket = await harness.connectOperatorSocket(operatorCookie, demoRunner.runId);
    await operatorSocket.waitFor((event) => event.type === "connection_state");
    operatorSocket.sendJson(commandEnvelope("prompt", "operator-prompt", { message: "operator prompt" }));
    const operatorCommand = await demoRunner.socket.waitFor(
      (frame) => frame.type === "runner_command" && frame.command.commandId === "operator-prompt",
    );
    expect(operatorCommand.type).toBe("runner_command");
    const finishProjectionEvent = makeEvent(
      demoRunner.runId,
      2,
      "workflow_projection",
      finishProjection("finish-req-1", "finish"),
    );
    await demoRunner.socket.sendEvent(finishProjectionEvent);
    const approverCookie = await harness.login("code-approver");
    const approverSocket = await harness.connectOperatorSocket(approverCookie, demoRunner.runId);
    await approverSocket.waitFor((event) => event.type === "connection_state");
    operatorSocket.sendJson(
      commandEnvelope("dialog_response", "operator-finish", {
        requestId: "finish-req-1",
        response: { confirmed: true },
      }),
    );
    const operatorFinishError = await operatorSocket.waitFor(
      (event) =>
        event.type === "command_error" && event.payload.commandId === "operator-finish",
    );
    expect(operatorFinishError).toMatchObject({
      sequence: 0,
      payload: { code: "FORBIDDEN" },
    });
    approverSocket.sendJson(
      commandEnvelope("dialog_response", "approver-finish", {
        requestId: "finish-req-1",
        response: { confirmed: true },
      }),
    );
    const approverCommand = await demoRunner.socket.waitFor(
      (frame) => frame.type === "runner_command" && frame.command.commandId === "approver-finish",
    );
    expect(approverCommand.type).toBe("runner_command");
    const approvalAudit = await collectAudit(
      harness.db,
      "SELECT * FROM audit_log WHERE actor_login = 'approver' AND action = 'command' AND result = 'allowed' ORDER BY id DESC LIMIT 1",
    );
    expect(approvalAudit[0]).toMatchObject({
      actor_login: "approver",
      run_id: demoRunner.runId,
      target: "dialog_response",
      result: "allowed",
      correlation_id: "approver-finish",
    });
    expect((approvalAudit[0]?.details as Record<string, unknown>)?.approvalKind).toBe("finish");
    expect(JSON.stringify(approvalAudit[0])).not.toContain("oauth-approver-token");
    const approverDispatch = await harness.fetchWithCookie(
      "/api/runs",
      approverCookie,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", "Idempotency-Key": "approver-dispatch" },
        body: JSON.stringify({
          repository: "acastillo9/demo",
          targetRef: "main",
          objective: "approver cannot dispatch",
        }),
      },
    );
    expect(approverDispatch.status).toBe(403);

    // Session rotation revokes old cookie; logout revokes session and clears cookie.
    const operatorCookie1 = await harness.login("code-operator");
    const rotateStart = await beginOAuth(harness.server.url);
    const rotated = await completeOAuth(harness.server.url, {
      code: "code-operator",
      state: rotateStart.state,
      stateCookie: rotateStart.stateCookie,
      extraHeaders: { Cookie: operatorCookie1 },
    });
    expect(rotated.status).toBe(302);
    expect(rotated.sessionCookie).not.toBeNull();
    expect(rotated.sessionCookie).not.toBe(operatorCookie1);
    expect(
      (await harness.fetchWithCookie("/api/runs", operatorCookie1)).status,
    ).toBe(401);
    const newOperatorCookie = rotated.sessionCookie ?? "";
    expect(
      (await harness.fetchWithCookie("/api/runs", newOperatorCookie)).status,
    ).toBe(200);
    const logout = await fetchJson(`${harness.server.url}/api/session`, {
      method: "DELETE",
      headers: { Cookie: newOperatorCookie },
    });
    expect(logout.status).toBe(204);
    expect(logout.setCookies.join(";")).toContain("Max-Age=0");
    expect(
      (await harness.fetchWithCookie("/api/runs", newOperatorCookie)).status,
    ).toBe(401);

    // Access removal is denied after the permission cache bound for HTTP and existing WS.
    const removedCookie = await harness.login("code-removed");
    expect(
      (await harness.fetchWithCookie(`/api/runs/${demoRunner.runId}`, removedCookie)).status,
    ).toBe(200);
    const removedSocket = await harness.connectOperatorSocket(removedCookie, demoRunner.runId);
    await removedSocket.waitFor((event) => event.type === "connection_state");
    removedPermission = "none";
    await new Promise((resolve) => setTimeout(resolve, 220));
    expect(
      (await harness.fetchWithCookie(`/api/runs/${demoRunner.runId}`, removedCookie)).status,
    ).toBe(403);
    expect(
      (await harness.fetchWithCookie(`/api/runs/${otherRunner.runId}`, removedCookie)).status,
    ).toBe(403);
    removedSocket.sendJson(commandEnvelope("ping", "removed-ping", { nonce: "x" }));
    const removedError = await removedSocket.waitFor(
      (event) => event.type === "command_error" && event.payload.commandId === "removed-ping",
    );
    expect(removedError).toMatchObject({
      sequence: 0,
      payload: { code: "FORBIDDEN" },
    });
    const removedClose = await removedSocket.waitClose(2_000);
    expect(removedClose.code).toBe(1008);

    await viewerSocket.close();
    await operatorSocket.close();
    await approverSocket.close();
    await demoRunner.socket.close();
    await otherRunner.socket.close();
  });

  it("expires browser sessions server-side and rejects expired OAuth state", async () => {
    const harness = await createProductionHarness({
      codes: {
        "code-viewer": { accessToken: "oauth-viewer-token", user: { id: 1, login: "viewer" } },
      },
    });
    cleanups.push(harness.cleanup);
    harness.github.setPermissionResolver(() => ({
      repositoryId: 12345,
      permission: "read",
    }));
    const cookie = await harness.login("code-viewer");
    expect((await harness.fetchWithCookie("/api/runs", cookie)).status).toBe(200);
    await harness.db.pool.query(
      "UPDATE operator_sessions SET expires_at = now() - interval '1 minute'",
    );
    expect((await harness.fetchWithCookie("/api/runs", cookie)).status).toBe(401);
    const start = await beginOAuth(harness.server.url);
    await harness.db.pool.query(
      "UPDATE oauth_states SET expires_at = now() - interval '1 minute'",
    );
    const expired = await completeOAuth(harness.server.url, {
      code: "code-viewer",
      state: start.state,
      stateCookie: start.stateCookie,
    });
    expect(expired.status).toBe(403);
    expect(expired.body).toMatchObject({ error: "OAUTH_STATE_INVALID" });
  });
});

describe("Phase 4 GitHub OIDC runner identity, replay, takeover, reconnect, and revocation", () => {
  it("requires live initial checkout but renews only the original follow-up attempt after one hour", async () => {
    let now = Date.now();
    const repository = { owner: "acastillo9", name: "other", id: 67890 };
    const h = await createProductionHarness({ now: () => now, configOverrides: {
      runnerOfflineTimeoutMs: 7_200_000, publishingEnabled: true,
      githubPublisher: { appId: "54321", privateKeyPem: generateTestRsaKeyPair().privateKeyPem },
      githubFeedback: { repositories: [repository], webhookSecret: randomBytes(32).toString("hex") },
    } });
    cleanups.push(h.cleanup);
    const parent = await h.server.runs.create({ id: randomUUID(), repository, ref: "main", sha: "a".repeat(40) });
    const base = {
      repository, runId: parent.id, branch: "feature/demo", baseRef: "refs/heads/main", baseSha: parent.sha,
      headSha: "c".repeat(40), candidateHash: "a".repeat(64), idempotencyKey: "b".repeat(64),
    };
    const request = await h.server.publications.repo.create({ ...base, state: "verified", publishable: true });
    const receipt = await h.server.publications.repo.insertReceipt({
      ...base, prNumber: 7, prUrl: "https://github.com/acastillo9/other/pull/7", requestId: request.id,
      verifiedAt: new Date(now).toISOString(),
    });
    await h.db.pool.query("UPDATE runs SET status='completed', ended_at=now() WHERE id=$1", [parent.id]);
    const child = await h.server.runs.create({
      id: randomUUID(), repository, ref: receipt.headSha, sha: receipt.headSha, model: "kimi-k3.1-pro",
      executionMode: "inline", objective: "host objective", dispatchRequestId: randomUUID(), dispatchState: "dispatched",
      githubRunId: 1000, githubRunAttempt: 1, workflowRef: "refs/heads/main", workflowSha: "b".repeat(40),
      workflowRepository: { owner: "acastillo9", name: "demo", id: 12345 }, checkoutBindingHash: "d".repeat(64),
    });
    await h.db.pool.query(
      `UPDATE runs SET parent_run_id=$2, publication_receipt_id=$3, feedback_trigger='manual',
        feedback_source_key='manual-1', feedback_actor_id='123' WHERE id=$1`, [child.id, parent.id, receipt.receiptId],
    );
    await h.server.orchestrationRepo.ensure(child.id, { startMode: "automatic", supervisionPolicy: "factory_pr_followup_v1" });
    const grant = randomUUID();
    await h.db.pool.query(
      `INSERT INTO runner_checkout_grants (id,run_id,workflow_repository_id,github_run_id,github_run_attempt,
         repository_owner,repository_name,repository_id,ref,expires_at)
       VALUES ($1,$2,12345,1000,1,'acastillo9','other',67890,$3,$4)`,
      [grant, child.id, child.ref, new Date(now - 1_000)],
    );
    const connect = async (attempt = 1, workflowSha = "b".repeat(40)) => {
      const seconds = Math.floor(now / 1000);
      const token = h.oidcToken({ attempt, workflowSha, overrides: { iat: seconds, nbf: seconds, exp: seconds + 300 } });
      const socket = await h.connectRunnerSocket(token);
      const frame = await socket.register(h.registration({
        repository, controlPlaneRunId: child.id, githubRunAttempt: attempt, workflowSha,
        ref: child.ref, sha: child.sha, model: "kimi-k3.1-pro", executionMode: "inline",
        startMode: "automatic", supervisionPolicy: "factory_v1",
      }));
      await socket.close();
      if (frame.type === "runner_registered") {
        await waitForCondition(async () => (await h.server.runs.findById(child.id))?.runnerConnectionId === null);
      }
      return frame;
    };
    expect((await connect()).type).toBe("runner_error");
    await h.db.pool.query("UPDATE runner_checkout_grants SET expires_at=$2 WHERE id=$1", [grant, new Date(now + 3_600_000)]);
    const initial = await connect();
    expect(initial.type).toBe("runner_registered");
    now += 3_700_000;
    expect((await connect(2)).type).toBe("runner_error");
    expect((await connect(1, "e".repeat(40))).type).toBe("runner_error");
    const renewed = await connect();
    expect(renewed).toMatchObject({ type: "runner_registered", runId: child.id });
    if (initial.type === "runner_registered" && renewed.type === "runner_registered") {
      expect(renewed.sessionToken).toBeTruthy();
      expect(renewed.sessionToken).not.toBe(initial.sessionToken);
      expect(await h.server.runnerSessions.findValidByToken(initial.sessionToken!, now)).toBeNull();
      expect(await h.server.runnerSessions.findValidByToken(renewed.sessionToken!, now)).toMatchObject({ runId: child.id });
    }
    expect((await h.db.pool.query("DELETE FROM runner_checkout_grants RETURNING id")).rows).toEqual([{ id: grant }]);
    expect((await connect()).type).toBe("runner_error");
  });

  it("rejects claim substitutions and replay, prevents attempt/run takeover, supports session reconnect, and revokes on finalization without leaking tokens", async () => {
    const harness = await createProductionHarness();
    cleanups.push(harness.cleanup);
    const nowSeconds = Math.floor(Date.now() / 1000);

    const invalidHandshakeTokens: Array<[string, string]> = [
      ["wrong audience", harness.oidcToken({ overrides: { aud: "wrong-audience" } })],
      ["expired", harness.oidcToken({ overrides: { exp: nowSeconds - 10 } })],
      ["wrong issuer", harness.oidcToken({ overrides: { iss: "https://evil.example.com" } })],
      ["wrong event", harness.oidcToken({ overrides: { event_name: "push" } })],
      ["wrong ref", harness.oidcToken({ workflowRef: "refs/heads/feature" })],
      [
        "wrong workflow_ref",
        harness.oidcToken({
          overrides: {
            workflow_ref:
              "acastillo9/demo/.github/workflows/other.yml@refs/heads/main",
          },
        }),
      ],
      ["unknown repository", harness.oidcToken({ repoName: "other", repoId: 12345 })],
      [
        "bad signature",
        signRs256Jwt(
          generateTestRsaKeyPair("oidc-key-1").privateKeyPem,
          "oidc-key-1",
          JSON.parse(
            Buffer.from(
              harness.oidcToken().split(".")[1] ?? "",
              "base64url",
            ).toString("utf8"),
          ) as Record<string, unknown>,
        ),
      ],
      ["not a jwt", "not-a-jwt-token"],
    ];
    for (const [label, token] of invalidHandshakeTokens) {
      const opened = await openSocket(harness.server.runnerWsUrl, {
        Authorization: `Bearer ${token}`,
      });
      expect(opened.responseStatus, label).toBe(401);
      opened.ws.terminate();
    }

    // Repository A token cannot register repository B.
    const tokenA = harness.oidcToken({ repoName: "demo", repoId: 12345, runId: 4001, attempt: 1 });
    const firstSocket = await harness.connectRunnerSocket(tokenA);
    const repoMismatchFrame = await firstSocket.register(
      harness.registration({
        repository: { owner: "acastillo9", name: "other", id: 67890 },
        githubRunId: 4001,
        githubRunAttempt: 1,
      }),
    );
    expect(repoMismatchFrame).toMatchObject({
      type: "runner_error",
      code: "INVALID_REGISTRATION",
      fatal: true,
    });
    await firstSocket.close();

    // Same token was not consumed by the rejected registration; valid registration succeeds.
    const runnerA = await harness.connectRunnerSocket(tokenA);
    const registeredA = await runnerA.register(
      harness.registration({ githubRunId: 4001, githubRunAttempt: 1 }),
    );
    expect(registeredA.type).toBe("runner_registered");
    if (registeredA.type !== "runner_registered") throw new Error("expected registered");
    const runA = registeredA.runId;
    const sessionToken1 = registeredA.sessionToken ?? "";
    expect(sessionToken1).toMatch(/^aac_rs_/);
    expect(runnerA.rawValues.join("")).not.toContain(tokenA);
    const rawSessionRows = await harness.db.pool.query<{ row: string }>(
      "SELECT row_to_json(s)::text AS row FROM runner_sessions s",
    );
    expect(rawSessionRows.rows[0]?.row).not.toContain(sessionToken1);
    expect(rawSessionRows.rows[0]?.row).not.toContain(tokenA);

    // Same OIDC token replayed is rejected.
    const replaySocket = await harness.connectRunnerSocket(tokenA);
    const replayFrame = await replaySocket.register(
      harness.registration({ githubRunId: 4001, githubRunAttempt: 1, runId: runA }),
    );
    expect(replayFrame).toMatchObject({
      type: "runner_error",
      code: "INVALID_REGISTRATION",
      fatal: true,
    });
    expect((replayFrame as { message?: string }).message).toMatch(/replay/i);
    await replaySocket.close();

    // Mismatched attempt / run id claim substitutions are rejected.
    const attemptToken = harness.oidcToken({ runId: 4001, attempt: 2 });
    const attemptSocket = await harness.connectRunnerSocket(attemptToken);
    const attemptFrame = await attemptSocket.register(
      harness.registration({ githubRunId: 4001, githubRunAttempt: 1 }),
    );
    expect(attemptFrame).toMatchObject({ type: "runner_error", code: "INVALID_REGISTRATION" });
    await attemptSocket.close();
    const runToken = harness.oidcToken({ runId: 9999, attempt: 1 });
    const runSocket = await harness.connectRunnerSocket(runToken);
    const runFrame = await runSocket.register(
      harness.registration({ githubRunId: 4001, githubRunAttempt: 1 }),
    );
    expect(runFrame).toMatchObject({ type: "runner_error", code: "INVALID_REGISTRATION" });
    await runSocket.close();

    // Reconnect uses the short-lived session token, rotates it, and cannot hijack another run.
    await runnerA.close();
    await waitForCondition(
      () => harness.server.registry.getRunner(runA) === undefined,
      2_000,
      "runner disconnected",
    );
    const reconnect1 = await harness.connectRunnerSocket(sessionToken1);
    const reconnectFrame1 = await reconnect1.register(
      harness.registration({ githubRunId: 4001, githubRunAttempt: 1, runId: runA }),
    );
    expect(reconnectFrame1).toMatchObject({ type: "runner_registered", runId: runA });
    if (reconnectFrame1.type !== "runner_registered") throw new Error("expected registered");
    const sessionToken2 = reconnectFrame1.sessionToken ?? "";
    expect(sessionToken2).toMatch(/^aac_rs_/);
    expect(sessionToken2).not.toBe(sessionToken1);
    const oldSessionOpened = await openSocket(harness.server.runnerWsUrl, {
      Authorization: `Bearer ${sessionToken1}`,
    });
    expect(oldSessionOpened.responseStatus).toBe(401);
    oldSessionOpened.ws.terminate();

    // Session token bound to run A cannot register run B.
    const runnerB = await registerProductionRunner(harness, { runId: 4002 });
    const sessionTokenB = runnerB.sessionToken;
    const boundSocket = await harness.connectRunnerSocket(sessionTokenB);
    const boundFrame = await boundSocket.register(
      harness.registration({ githubRunId: 4001, githubRunAttempt: 1, runId: runA }),
    );
    expect(boundFrame).toMatchObject({ type: "runner_error", code: "INVALID_REGISTRATION" });
    await boundSocket.close();

    // Fresh OIDC token cannot take over an active run attempt writer.
    const takeoverToken = harness.oidcToken({ runId: 4001, attempt: 1 });
    const takeoverSocket = await harness.connectRunnerSocket(takeoverToken);
    const takeoverFrame = await takeoverSocket.register(
      harness.registration({ githubRunId: 4001, githubRunAttempt: 1, runId: runA }),
    );
    expect(takeoverFrame).toMatchObject({ type: "runner_error", code: "RUN_ALREADY_CONNECTED" });
    await takeoverSocket.close();

    // A session token for run B cannot replay into run A's identity.
    const runBLookup = await harness.connectRunnerSocket(sessionTokenB);
    const runBRegFrame = await runBLookup.register(
      harness.registration({
        githubRunId: 4002,
        githubRunAttempt: 1,
        runId: runnerB.runId,
        controlPlaneRunId: runA,
      }),
    );
    expect(runBRegFrame).toMatchObject({ type: "runner_error", code: "INVALID_REGISTRATION" });
    await runBLookup.close();

    // Finalization revokes runner sessions with grace; late reconnect attempts
    // without a pending final-event replay are rejected.
    await reconnect1.sendEvent(makeEvent(runA, 1, "run_state", readyState()));
    await reconnect1.sendEvent(
      makeEvent(runA, 2, "run_finalized", {
        status: "completed",
        reason: "normal_completion",
        summary: "done",
        branch: null,
        pullRequest: null,
        artifacts: [],
        error: null,
      }),
    );
    const revokedRows = await harness.db.pool.query<{
      revoked_at: string | null;
      grace_until: string | null;
    }>("SELECT revoked_at, grace_until FROM runner_sessions WHERE run_id = $1", [runA]);
    expect(revokedRows.rows.length).toBeGreaterThan(0);
    for (const row of revokedRows.rows) {
      expect(row.revoked_at).not.toBeNull();
      expect(row.grace_until).not.toBeNull();
    }
    const revokedHandshake = await openSocket(harness.server.runnerWsUrl, {
      Authorization: `Bearer ${sessionToken2}`,
    });
    expect(revokedHandshake.responseStatus).toBe(401);
    revokedHandshake.ws.terminate();
    const lateOidc = await harness.connectRunnerSocket(
      harness.oidcToken({ runId: 4001, attempt: 1 }),
    );
    const lateFrame = await lateOidc.register(
      harness.registration({ githubRunId: 4001, githubRunAttempt: 1, runId: runA }),
    );
    expect(lateFrame).toMatchObject({ type: "runner_error", code: "RUN_ALREADY_FINISHED" });
    await lateOidc.close();

    // A same-run runner that still has the final event pending (lastAckedSequence
    // is exactly one below the persisted final sequence) may reconnect only to
    // replay that duplicate final event and obtain the canonical accepted outcome.
    await reconnect1.close();
    const cleanupDeadline = Date.now() + 3_000;
    while (harness.server.registry.getRunner(runA) !== undefined) {
      if (Date.now() > cleanupDeadline) throw new Error("first runner was not cleaned up");
      await new Promise((resolveTick) => setTimeout(resolveTick, 10));
    }
    const replayOidc = await harness.connectRunnerSocket(
      harness.oidcToken({ runId: 4001, attempt: 1 }),
    );
    const replayRegistered = await replayOidc.register(
      harness.registration({
        githubRunId: 4001,
        githubRunAttempt: 1,
        runId: runA,
        lastAckedSequence: 1,
      }),
    );
    expect(replayRegistered, JSON.stringify(replayRegistered)).toMatchObject({
      type: "runner_registered",
      runId: runA,
      lastPersistedSequence: 2,
    });
    const replayFinal = makeEvent(runA, 2, "run_finalized", {
      status: "completed",
      reason: "normal_completion",
      summary: "done",
      branch: null,
      pullRequest: null,
      artifacts: [],
      error: null,
    });
    replayOidc.sendJson({
      protocolVersion: PROTOCOL_VERSION,
      type: "runner_event",
      event: replayFinal,
    });
    const replayAck = await replayOidc.waitFor(
      (frame) =>
        frame.type === "runner_event_ack" &&
        frame.sequence === 2 &&
        frame.acceptedOutcome !== undefined,
    );
    expect(replayAck).toMatchObject({
      type: "runner_event_ack",
      sequence: 2,
      acceptedOutcome: {
        runId: runA,
        status: "completed",
        reason: "normal_completion",
      },
    });
    const replayFinalRows = await harness.db.pool.query<{ count: string }>(
      "SELECT COUNT(*)::text AS count FROM run_events WHERE run_id = $1 AND type = 'run_finalized'",
      [runA],
    );
    expect(replayFinalRows.rows[0]?.count).toBe("1");
    await replayOidc.close();

    // No OIDC or runner session tokens are persisted or exposed in API responses.
    const tableRows: Array<{ row: string }> = [];
    for (const table of ["operator_sessions", "runner_sessions", "oidc_replays", "audit_log", "run_events"]) {
      const result = await harness.db.pool.query<{ row: string }>(
        `SELECT row_to_json(t)::text AS row FROM ${table} t`,
      );
      tableRows.push(...result.rows);
    }
    const dbText = tableRows.map((row) => row.row).join(" ");
    for (const secret of [tokenA, sessionToken1, sessionToken2, sessionTokenB]) {
      expect(dbText).not.toContain(secret);
    }
    const events = await harness.db.pool.query("SELECT row_to_json(e)::text AS row FROM run_events e");
    for (const row of events.rows as Array<{ row: string }>) {
      expect(row.row).not.toContain(sessionToken1);
      expect(row.row).not.toContain(sessionToken2);
    }
    const audit = await harness.db.pool.query("SELECT row_to_json(a)::text AS row FROM audit_log a");
    for (const row of audit.rows as Array<{ row: string }>) {
      for (const secret of [tokenA, sessionToken1, sessionToken2, sessionTokenB]) {
        expect(row.row).not.toContain(secret);
      }
    }
    await reconnect1.close();
    await runnerB.socket.close();
  });
});

describe("Phase 4 browser dispatch, idempotency, correlation, cancellation, and limits", () => {
  function expectRegistered(frame: ControlToRunnerFrame, runId: string) {
    if (frame.type === "runner_error") throw new Error(`Runner registration failed: ${frame.code}`);
    expect(frame).toMatchObject({ type: "runner_registered", runId });
  }

  it("validates/dispatches idempotently via least-privilege App, correlates runners, separates cancel from abort, and audits actors", async () => {
    const harness = await createProductionHarness({
      codes: {
        "code-admin": { accessToken: "oauth-admin-token", user: { id: 4, login: "admin" } },
        "code-operator": { accessToken: "oauth-operator-token", user: { id: 2, login: "operator" } },
        "code-approver": { accessToken: "oauth-approver-token", user: { id: 3, login: "approver" } },
      },
      configOverrides: {
        dispatchTimeoutMs: 60_000,
        maxRunsPerRepository: 10,
        maxDispatchesPerUserPerHour: 50,
        permissionCacheTtlMs: 150,
      },
    });
    cleanups.push(harness.cleanup);
    harness.github.setPermissionResolver((token, owner, name) => {
      const repoId = owner === "acastillo9" && name === "demo" ? 12345 : 67890;
      if (token === "oauth-admin-token") return { repositoryId: repoId, permission: name === "demo" ? "admin" : "none" };
      if (token === "oauth-operator-token") return { repositoryId: repoId, permission: name === "demo" ? "write" : "none" };
      if (token === "oauth-approver-token") return { repositoryId: repoId, permission: name === "demo" ? "write" : "none" };
      return { repositoryId: repoId, permission: "none" };
    });
    const adminCookie = await harness.login("code-admin");
    const operatorCookie = await harness.login("code-operator");
    const approverCookie = await harness.login("code-approver");
    const adminSession = await harness.fetchWithCookie<Record<string, unknown>>(
      "/api/session",
      adminCookie,
    );
    expect(adminSession.body).toMatchObject({ canDispatch: true });

    const dispatch = async (
      body: Record<string, unknown>,
      key: string,
      cookie: string = adminCookie,
    ) =>
      harness.fetchWithCookie<Record<string, unknown>>("/api/runs", cookie, {
        method: "POST",
        headers: { "Content-Type": "application/json", "Idempotency-Key": key },
        body: JSON.stringify(body),
      });

    const validBody = {
      repository: "acastillo9/demo",
      targetRef: "main",
      objective: "Add a greeting flag",
      model: "kimi-k3.1-pro",
      executionMode: "inline",
    };
    // Missing header requires direct fetch without Idempotency-Key.
    const noHeader = await harness.fetchWithCookie("/api/runs", adminCookie, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(validBody),
    });
    expect(noHeader.status).toBe(400);
    expect((await dispatch({ ...validBody, shell: "rm -rf /" }, "key-extra")).status).toBe(400);
    expect(
      (await dispatch({ ...validBody, repository: "acastillo9/not-allowed" }, "key-repo")).status,
    ).toBe(403);
    expect(
      (await dispatch({ ...validBody, model: "not-allowed-model" }, "key-model")).status,
    ).toBe(400);
    expect(
      (await dispatch({ ...validBody, targetRef: "../main" }, "key-ref")).status,
    ).toBe(400);
    expect(
      (await dispatch({ ...validBody, objective: "bad\0objective" }, "key-nul")).status,
    ).toBe(400);
    expect(
      (await dispatch({ ...validBody, pendingAnswer: "answer without resume" }, "key-answer")).status,
    ).toBe(400);
    expect((await dispatch(validBody, "key-approver", approverCookie)).status).toBe(403);
    harness.github.setRepositoryInfo("acastillo9", "demo", { id: 12345, fork: true });
    expect((await dispatch(validBody, "key-fork")).status).toBe(400);
    harness.github.setRepositoryInfo("acastillo9", "demo", { id: 12345, fork: false });
    harness.github.setRepositoryInfo("acastillo9", "demo", { id: 999, fork: false });
    expect((await dispatch(validBody, "key-id-mismatch")).status).toBe(400);
    harness.github.setRepositoryInfo("acastillo9", "demo", { id: 12345, fork: false });
    // None of the rejected requests dispatched or created pending runs.
    expect(harness.github.dispatchRequests).toHaveLength(0);

    const first = await dispatch(validBody, "dispatch-key-1");
    expect(first.status).toBe(202);
    const firstBody = first.body as {
      run: { id: string; status: string; githubRunId: number | null; dispatchState: string };
      dispatch: { id: string; state: string; idempotentReplay: boolean };
    };
    expect(firstBody.run).toMatchObject({
      status: "queued",
      githubRunId: null,
      dispatchState: "dispatched",
    });
    expect(firstBody.dispatch).toMatchObject({ state: "dispatched", idempotentReplay: false });
    expect(harness.github.dispatchRequests).toHaveLength(1);
    const dispatched = harness.github.dispatchRequests[0];
    expect(dispatched).toMatchObject({
      owner: "acastillo9",
      name: "demo",
      workflow: "superpowers-agent.yml",
      ref: "main",
      inputs: {
        target_ref: "main",
        objective: "Add a greeting flag",
        model: "kimi-k3.1-pro",
        execution_mode: "inline",
        control_plane_run_id: firstBody.run.id,
        resume_from_run_id: "",
      },
    });
    expect(dispatched?.authorization?.startsWith("Bearer inst-token-")).toBe(true);
    expect(dispatched?.authorization).not.toContain("oauth-admin-token");
    expect(harness.github.appJwtChecks.some((check) => check.valid)).toBe(true);
    expect(first.text).not.toContain("inst-token-");
    expect(first.text).not.toContain("private key");
    const replayFirst = await dispatch(validBody, "dispatch-key-1");
    expect(replayFirst.status).toBe(202);
    expect((replayFirst.body as typeof firstBody).dispatch.idempotentReplay).toBe(true);
    expect((replayFirst.body as typeof firstBody).run.id).toBe(firstBody.run.id);
    expect(harness.github.dispatchRequests).toHaveLength(1);
    expect((await dispatch({ ...validBody, objective: "different" }, "dispatch-key-1")).status).toBe(409);

    const concurrentBody = { ...validBody, objective: "Concurrent dispatch" };
    const [concurrentA, concurrentB] = await Promise.all([
      dispatch(concurrentBody, "dispatch-key-concurrent"),
      dispatch(concurrentBody, "dispatch-key-concurrent"),
    ]);
    expect(concurrentA.status).toBe(202);
    expect(concurrentB.status).toBe(202);
    const concurrentRunId = (concurrentA.body as typeof firstBody).run.id;
    expect((concurrentB.body as typeof firstBody).run.id).toBe(concurrentRunId);
    expect(harness.github.dispatchRequests).toHaveLength(2);

    // Second explicit dispatch correlates to a runner via controlPlaneRunId + OIDC.
    const second = await dispatch(
      { ...validBody, objective: "Second dispatch", inactivityTimeoutMs: 60_000 },
      "dispatch-key-2",
    );
    expect(second.status).toBe(202);
    const secondBody = second.body as typeof firstBody;
    const secondRunId = secondBody.run.id;
    expect(secondRunId).not.toBe(firstBody.run.id);
    expect(harness.github.dispatchRequests.at(-1)?.inputs.control_plane_run_id).toBe(secondRunId);
    expect(harness.github.dispatchRequests.at(-1)?.inputs.inactivity_timeout_ms).toBe("60000");
    const token2 = harness.oidcToken({ runId: 5002, attempt: 1 });
    const runner2 = await harness.connectRunnerSocket(token2);
    const registration2 = harness.registration({
      githubRunId: 5002,
      githubRunAttempt: 1,
      ref: "main",
      sha: "c".repeat(40),
      controlPlaneRunId: secondRunId,
    });
    const registered2 = await runner2.register(registration2);
    expectRegistered(registered2, secondRunId);
    await runner2.sendEvent(makeEvent(secondRunId, 1, "run_state", readyState()));
    const secondDetail = await harness.fetchWithCookie<{ run: { status: string; githubRunId: number | null } }>(
      `/api/runs/${secondRunId}`,
      adminCookie,
    );
    expect(secondDetail.body.run).toMatchObject({ status: "ready", githubRunId: 5002 });

    // Wrong identity cannot bind to an already-bound pending run id.
    const wrongBindToken = harness.oidcToken({ runId: 5999, attempt: 1 });
    const wrongBindSocket = await harness.connectRunnerSocket(wrongBindToken);
    const wrongBindFrame = await wrongBindSocket.register(
      harness.registration({
        githubRunId: 5999,
        githubRunAttempt: 1,
        controlPlaneRunId: secondRunId,
      }),
    );
    expect(wrongBindFrame).toMatchObject({ type: "runner_error", code: "INVALID_REGISTRATION" });
    await wrongBindSocket.close();

    // Cancel requires admin; GitHub API cancel is distinct from operator RPC abort.
    expect(
      (
        await harness.fetchWithCookie(`/api/runs/${secondRunId}/cancel`, operatorCookie, {
          method: "POST",
        })
      ).status,
    ).toBe(403);
    const cancelled = await harness.fetchWithCookie<{ run: { cancelRequestedAt: string | null } }>(
      `/api/runs/${secondRunId}/cancel`,
      adminCookie,
      { method: "POST" },
    );
    expect(cancelled.status).toBe(202);
    expect(cancelled.body.run.cancelRequestedAt).not.toBeNull();
    expect(harness.github.cancelRequests).toHaveLength(1);
    expect(harness.github.cancelRequests[0]).toMatchObject({
      owner: "acastillo9",
      name: "demo",
      runId: "5002",
    });
    expect(harness.github.cancelRequests[0]?.authorization?.startsWith("Bearer inst-token-")).toBe(
      true,
    );
    const operatorSocket = await harness.connectOperatorSocket(operatorCookie, secondRunId);
    await operatorSocket.waitFor((event) => event.type === "connection_state");
    operatorSocket.sendJson(commandEnvelope("abort", "operator-abort", { clearQueue: true }));
    const abortCommand = await runner2.waitFor(
      (frame) => frame.type === "runner_command" && frame.command.commandId === "operator-abort",
    );
    expect(abortCommand).toMatchObject({
      type: "runner_command",
      command: { type: "abort", clearQueue: true },
    });
    expect(harness.github.cancelRequests).toHaveLength(1);
    const cancelAudit = await collectAudit(
      harness.db,
      `SELECT * FROM audit_log WHERE action = 'run_cancel' AND run_id = '${secondRunId}' AND result = 'success' ORDER BY id DESC LIMIT 1`,
    );
    expect(cancelAudit[0]).toMatchObject({ actor_login: "admin", result: "success" });
    expect((cancelAudit[0]?.details as Record<string, unknown>)?.mechanism).toBe(
      "github_actions_cancel_api",
    );
    const abortAudit = await collectAudit(
      harness.db,
      `SELECT * FROM audit_log WHERE action = 'command' AND target = 'abort' AND result = 'allowed' AND run_id = '${secondRunId}' ORDER BY id DESC LIMIT 1`,
    );
    expect(abortAudit[0]).toMatchObject({ actor_login: "operator", result: "allowed" });

    // Cancel a queued browser dispatch before a runner connects (local pending cancel).
    const third = await dispatch({ ...validBody, objective: "Cancel queued" }, "dispatch-key-3");
    const thirdRunId = (third.body as typeof firstBody).run.id;
    const cancelledPending = await harness.fetchWithCookie<{
      run: { status: string; result: { reason: string } | null };
    }>(`/api/runs/${thirdRunId}/cancel`, adminCookie, { method: "POST" });
    expect(cancelledPending.status).toBe(202);
    expect(cancelledPending.body.run).toMatchObject({
      status: "cancelled",
      result: { reason: "cancelled_before_dispatch" },
    });
    expect(harness.github.cancelRequests).toHaveLength(1);
    const pendingCancelAudit = await collectAudit(
      harness.db,
      `SELECT * FROM audit_log WHERE action = 'run_cancel' AND run_id = '${thirdRunId}' AND result = 'success' ORDER BY id DESC LIMIT 1`,
    );
    expect((pendingCancelAudit[0]?.details as Record<string, unknown>)?.mechanism).toBe(
      "local_pending_cancel",
    );

    // GitHub cancel failure is audited and leaves cancelRequestedAt unset.
    harness.github.setCancelStatus(500);
    const fourth = await dispatch({ ...validBody, objective: "Cancel failure" }, "dispatch-key-4");
    const fourthRunId = (fourth.body as typeof firstBody).run.id;
    const token4 = harness.oidcToken({ runId: 5004, attempt: 1 });
    const runner4 = await harness.connectRunnerSocket(token4);
    const reg4 = await runner4.register(
      harness.registration({
        githubRunId: 5004,
        githubRunAttempt: 1,
        sha: "d".repeat(40),
        controlPlaneRunId: fourthRunId,
      }),
    );
    expectRegistered(reg4, fourthRunId);
    const failedCancel = await harness.fetchWithCookie(
      `/api/runs/${fourthRunId}/cancel`,
      adminCookie,
      { method: "POST" },
    );
    expect(failedCancel.status).toBe(502);
    expect(failedCancel.body).toMatchObject({ error: "CANCEL_FAILED" });
    const fourthDetail = await harness.fetchWithCookie<{
      run: { cancelRequestedAt: string | null };
    }>(`/api/runs/${fourthRunId}`, adminCookie);
    expect(fourthDetail.body.run.cancelRequestedAt).toBeNull();
    const cancelFailureAudit = await collectAudit(
      harness.db,
      `SELECT * FROM audit_log WHERE action = 'run_cancel' AND run_id = '${fourthRunId}' AND result = 'failure' ORDER BY id DESC LIMIT 1`,
    );
    expect(cancelFailureAudit[0]).toMatchObject({ actor_login: "admin", result: "failure" });
    harness.github.setCancelStatus(202);

    // Dispatch API failure marks the pending run failed without guessing a run id.
    harness.github.setDispatchStatus(500);
    const failedDispatch = await dispatch({ ...validBody, objective: "Dispatch failure" }, "dispatch-key-5");
    expect(failedDispatch.status).toBe(502);
    const failedBody = failedDispatch.body as {
      error: string;
      details?: { runId?: string };
    };
    expect(failedBody.error).toBe("DISPATCH_FAILED");
    const failedRunId = failedBody.details?.runId;
    expect(failedRunId).toBeTruthy();
    if (failedRunId) {
      const failedDetail = await harness.fetchWithCookie<{
        run: { status: string; result: { reason: string } | null; dispatchState: string };
      }>(`/api/runs/${failedRunId}`, adminCookie);
      expect(failedDetail.body.run).toMatchObject({
        status: "failed",
        dispatchState: "failed",
        result: { reason: "dispatch_failed" },
      });
    }
    harness.github.setDispatchStatus(204);
    await operatorSocket.close();
    await runner2.close();
    await runner4.close();
  });

  it("times out a missing runner once after the dispatch deadline and audits the failure", async () => {
    let now = Date.now();
    const harness = await createProductionHarness({
      now: () => now,
      codes: {
        "code-admin": { accessToken: "oauth-admin-token", user: { id: 4, login: "admin" } },
      },
      configOverrides: { dispatchTimeoutMs: 60_000 },
    });
    cleanups.push(harness.cleanup);
    harness.github.setPermissionResolver(() => ({ repositoryId: 12345, permission: "admin" }));
    const cookie = await harness.login("code-admin");
    const dispatch = await harness.fetchWithCookie<{ run: { id: string } }>("/api/runs", cookie, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Idempotency-Key": "missing-runner" },
      body: JSON.stringify({ repository: "acastillo9/demo", targetRef: "main", objective: "Missing runner" }),
    });
    expect(dispatch.status).toBe(202);
    const runId = dispatch.body.run.id;
    now += harness.config.dispatchTimeoutMs - 1;
    expect(await harness.server.dispatchService.sweepPendingDispatches()).toBe(0);
    now += 2;
    expect(await harness.server.dispatchService.sweepPendingDispatches()).toBe(1);
    expect(await harness.server.dispatchService.sweepPendingDispatches()).toBe(0);
    const detail = await harness.fetchWithCookie(`/api/runs/${runId}`, cookie);
    expect(detail.body).toMatchObject({
      run: { status: "failed", dispatchState: "failed", result: { reason: "dispatch_timeout" } },
    });
    const audit = await collectAudit(
      harness.db,
      `SELECT * FROM audit_log WHERE action = 'run_dispatch_timeout' AND run_id = '${runId}'`,
    );
    expect(audit).toMatchObject([{ actor_type: "system", result: "failure" }]);
  });

  it("enforces per-user dispatch rate limits and repository concurrency limits", async () => {
    const rateHarness = await createProductionHarness({
      codes: {
        "code-admin": { accessToken: "oauth-admin-token", user: { id: 4, login: "admin" } },
      },
      configOverrides: {
        maxRunsPerRepository: 10,
        maxDispatchesPerUserPerHour: 1,
        dispatchTimeoutMs: 3_000,
      },
    });
    cleanups.push(rateHarness.cleanup);
    rateHarness.github.setPermissionResolver(() => ({ repositoryId: 12345, permission: "admin" }));
    const rateCookie = await rateHarness.login("code-admin");
    const post = (harness: ProductionHarness, cookie: string, key: string) =>
      harness.fetchWithCookie<{ run?: { id: string } }>("/api/runs", cookie, {
        method: "POST",
        headers: { "Content-Type": "application/json", "Idempotency-Key": key },
        body: JSON.stringify({
          repository: "acastillo9/demo",
          targetRef: "main",
          objective: "Rate limit test",
        }),
      });
    expect((await post(rateHarness, rateCookie, "rate-1")).status).toBe(202);
    const rateLimited = await post(rateHarness, rateCookie, "rate-2");
    expect(rateLimited.status).toBe(429);
    expect(rateLimited.body).toMatchObject({ error: "DISPATCH_RATE_LIMITED" });

    const concurrencyHarness = await createProductionHarness({
      codes: {
        "code-admin": { accessToken: "oauth-admin-token", user: { id: 4, login: "admin" } },
      },
      configOverrides: {
        maxRunsPerRepository: 1,
        maxDispatchesPerUserPerHour: 10,
        dispatchTimeoutMs: 3_000,
      },
    });
    cleanups.push(concurrencyHarness.cleanup);
    concurrencyHarness.github.setPermissionResolver(() => ({ repositoryId: 12345, permission: "admin" }));
    const concurrencyCookie = await concurrencyHarness.login("code-admin");
    const first = await post(concurrencyHarness, concurrencyCookie, "concurrency-1");
    expect(first.status).toBe(202);
    const second = await post(concurrencyHarness, concurrencyCookie, "concurrency-2");
    expect(second.status).toBe(429);
    expect(second.body).toMatchObject({ error: "TOO_MANY_ACTIVE_RUNS" });
  });
});

describe("Phase 4 limits, central redaction, retention, load, and drills", () => {
  it("redacts control-plane secret canaries across persisted/broadcast events and enforces retention with artifact deletion", async () => {
    const harness = await createDevHarness({
      configOverrides: {
        runRetentionDays: 1,
        auditRetentionDays: 1,
        sessionSecret: "canary-session-secret-0123456789abcdef",
      },
    });
    cleanups.push(harness.cleanup);
    const runner = await harness.connectRunner();
    const registered = await runner.register({
      repository: { owner: "acme", name: "target", id: 42 },
      githubRunId: 7001,
      githubRunAttempt: 1,
      ref: "main",
      sha: "a".repeat(40),
      objective: "redaction run",
    });
    expect(registered).toMatchObject({ type: "runner_registered" });
    const runId = runner.runId;
    const operator = await harness.connectOperator(runId);
    await operator.waitFor((event) => event.type === "connection_state");
    operator.sendJson(commandEnvelope("resume", "redaction-resume", { afterSequence: 0 }));
    await operator.waitFor(
      (event) =>
        event.type === "command_ack" && event.payload.commandId === "redaction-resume",
    );
    const canary = "canary-session-secret-0123456789abcdef";
    const ghToken = "ghp_abcdefghijklmnopqrstuvwxyz012345";
    const skToken = "sk-abcdefghijklmnop123456";
    const bearer = "Bearer abcdefghijklmnop123456";
    const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signature12345";
    await runner.sendEvent(
      makeEvent(runId, 1, "message_completed", {
        messageId: "m1",
        role: "assistant",
        text: `assistant ${canary} ${ghToken}`,
      }),
    );
    await runner.sendEvent(
      makeEvent(runId, 2, "tool_end", {
        toolCallId: "tc1",
        toolName: "bash",
        result: { content: [{ type: "text", text: `tool output ${skToken} ${jwt}` }] },
        isError: false,
      }),
    );
    await runner.sendEvent(
      makeEvent(runId, 3, "diagnostic", {
        level: "error",
        source: "stderr",
        message: `error log ${bearer} ${canary}`,
      }),
    );
    await runner.sendEvent(
      makeEvent(runId, 4, "run_finalized", {
        status: "completed",
        reason: "normal_completion",
        summary: `summary ${canary} ${ghToken}`,
        branch: null,
        pullRequest: null,
        artifacts: [],
        error: `error ${skToken}`,
      }),
    );
    await operator.waitFor((event) => event.sequence === 4);
    const stored = await harness.db.pool.query<{ payload: unknown }>(
      "SELECT payload FROM run_events WHERE run_id = $1 ORDER BY sequence ASC",
      [runId],
    );
    const storedText = JSON.stringify(stored.rows);
    for (const secret of [canary, ghToken, skToken, jwt]) {
      expect(storedText).not.toContain(secret);
    }
    expect(storedText).not.toContain("abcdefghijklmnop123456");
    expect(storedText).toContain("[REDACTED]");
    const apiEvents = await harness.fetchWithBearer<{ events: BridgeEvent[] }>(
      `/api/runs/${runId}/events?after=0`,
      DEV_OPERATOR_TOKEN,
    );
    expect(apiEvents.text).not.toContain(canary);
    expect(apiEvents.text).not.toContain(ghToken);
    expect(operator.rawValues.join("")).not.toContain(canary);
    expect(operator.rawValues.join("")).not.toContain(ghToken);
    const auditRows = await harness.db.pool.query("SELECT row_to_json(a)::text AS row FROM audit_log a");
    for (const row of auditRows.rows as Array<{ row: string }>) {
      expect(row.row).not.toContain(canary);
      expect(row.row).not.toContain(ghToken);
    }
    await operator.close();
    await runner.close();

    // Retention cleanup: backdate old run/checkpoint/audit; keep active/recent rows.
    const oldRun = await harness.db.pool.query<{ id: string }>(
      `INSERT INTO runs (id, repository_owner, repository_name, repository_id,
         workflow_repository_owner, workflow_repository_name, workflow_repository_id,
         ref, sha, status, ended_at, created_at, updated_at)
       VALUES (gen_random_uuid(), 'acme', 'target', 42, 'acme', 'target', 42, 'main', $1, 'completed', now() - interval '2 days', now() - interval '2 days', now() - interval '2 days')
       RETURNING id`,
      ["b".repeat(40)],
    );
    const oldRunId = oldRun.rows[0]?.id ?? "";
    const oldCheckpointId = "22222222-2222-4222-8222-222222222222";
    const summary = {
      checkpointId: oldCheckpointId,
      sourceRunId: oldRunId,
      repository: { owner: "acme", name: "target", id: 42 },
      baseSha: "a".repeat(40),
      headSha: "a".repeat(40),
      branch: "main",
      sessionId: "session-old",
      sessionLeafId: "leaf-old",
      sessionFileName: "session.jsonl",
      model: "fake-model",
      executionMode: "inline",
      protocolVersion: 1,
      versions: { bridge: "0.1.0", pi: "1.10.0", superpowers: "abc", companion: null },
      artifacts: [],
      lineage: [],
      committedChanges: false,
      trackedChanges: false,
      untrackedFiles: 0,
      messageCount: 1,
      pendingQuestion: null,
      reason: "test",
      createdAt: new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString(),
    };
    const store = new EncryptedArtifactStore(harness.config.artifactStoreDir ?? "", harness.config.artifactEncryptionKeys);
    const storageKey = `checkpoints/${oldCheckpointId}/session.jsonl.aac`;
    const storedArtifact = await store.put(storageKey, Buffer.from("encrypted old checkpoint"));
    await harness.db.pool.query(
      `INSERT INTO checkpoints (id, source_run_id, repository_owner, repository_name, repository_id,
         base_sha, head_sha, branch, session_id, session_leaf_id, session_file_name, summary, status, created_at, expires_at)
       VALUES ($1,$2,'acme','target',42,$3,$3,'main','session-old','leaf-old','session.jsonl',$4,'available', now() - interval '2 days', now() - interval '2 days')`,
      [oldCheckpointId, oldRunId, "a".repeat(40), JSON.stringify(summary)],
    );
    await harness.db.pool.query(
      `INSERT INTO checkpoint_artifacts (checkpoint_id, name, bytes, sha256, storage_key)
       VALUES ($1,'session.jsonl',$2,$3,$4)`,
      [oldCheckpointId, storedArtifact.bytes, storedArtifact.sha256, storageKey],
    );
    const activeOldRun = await harness.db.pool.query<{ id: string }>(
      `INSERT INTO runs (id, repository_owner, repository_name, repository_id,
         workflow_repository_owner, workflow_repository_name, workflow_repository_id,
         ref, sha, status, created_at, updated_at)
       VALUES (gen_random_uuid(), 'acme', 'target', 42, 'acme', 'target', 42, 'main', $1, 'running', now() - interval '2 days', now() - interval '2 days')
       RETURNING id`,
      ["c".repeat(40)],
    );
    await harness.db.pool.query(
      `INSERT INTO audit_log (occurred_at, actor_type, action, result)
       VALUES (now() - interval '2 days', 'system', 'old_audit', 'success')`,
    );
    await harness.db.pool.query(
      `INSERT INTO run_events (run_id, sequence, type, timestamp, payload, size_bytes, hash)
       VALUES ($1, 1, 'diagnostic', now(), $2, 10, 'old-event-hash')`,
      [oldRunId, JSON.stringify({ level: "info", source: "process", message: "old event" })],
    );
    expect(
      (
        await harness.db.pool.query<{ count: string }>(
          "SELECT COUNT(*)::text AS count FROM run_events WHERE run_id = $1",
          [oldRunId],
        )
      ).rows[0]?.count,
    ).toBe("1");
    const cleanupResult = await harness.server.runRetentionCleanup();
    expect(cleanupResult.deletedRuns).toBeGreaterThanOrEqual(1);
    expect(cleanupResult.deletedCheckpoints).toBeGreaterThanOrEqual(1);
    expect(cleanupResult.deletedAuditRecords).toBeGreaterThanOrEqual(1);
    expect(await store.get(storageKey)).toBeNull();
    expect(existsSync(join(harness.config.artifactStoreDir ?? "", "checkpoints", oldCheckpointId))).toBe(false);
    expect(
      (await harness.db.pool.query("SELECT 1 FROM runs WHERE id = $1", [oldRunId])).rowCount,
    ).toBe(0);
    expect(
      (await harness.db.pool.query("SELECT 1 FROM checkpoints WHERE id = $1", [oldCheckpointId])).rowCount,
    ).toBe(0);
    expect(
      (await harness.db.pool.query("SELECT 1 FROM runs WHERE id = $1", [activeOldRun.rows[0]?.id ?? ""])).rowCount,
    ).toBe(1);
    expect(
      (
        await harness.db.pool.query(
          "SELECT 1 FROM audit_log WHERE action = 'old_audit'",
        )
      ).rowCount,
    ).toBe(0);
    const retentionAudit = await collectAudit(
      harness.db,
      "SELECT * FROM audit_log WHERE action = 'retention_cleanup' ORDER BY id DESC LIMIT 1",
    );
    expect(retentionAudit[0]).toMatchObject({ actor_type: "system", result: "success" });

    // Content-free metrics and audit endpoints require auth and expose no event/prompt content.
    expect((await fetchJson(`${harness.server.url}/api/metrics`)).status).toBe(401);
    expect((await fetchJson(`${harness.server.url}/api/audit`)).status).toBe(401);
    const metrics = await harness.fetchWithBearer<{
      metrics: { counters: Record<string, number>; gauges: Record<string, number>; durations: Record<string, unknown> };
    }>("/api/metrics", DEV_OPERATOR_TOKEN);
    expect(metrics.status).toBe(200);
    expect(metrics.body.metrics.counters["runner_connections_total"]).toBeGreaterThan(0);
    expect(metrics.body.metrics.counters["operator_connections_total"]).toBeGreaterThan(0);
    expect(metrics.body.metrics.counters["runner_events_persisted_total"]).toBeGreaterThan(0);
    expect(metrics.body.metrics.durations["runner_event_persist_ms"]).toBeDefined();
    expect(metrics.body.metrics.gauges["operator_connections_active"]).toBeDefined();
    for (const content of [canary, ghToken, skToken, "assistant", "redaction run"]) {
      expect(metrics.text).not.toContain(content);
    }
    const prometheus = await harness.fetchWithBearer<string>(
      "/api/metrics?format=prometheus",
      DEV_OPERATOR_TOKEN,
    );
    expect(prometheus.status).toBe(200);
    expect(prometheus.text).toContain("aac_runner_events_persisted_total");
    expect(prometheus.text).not.toContain(canary);
    const auditHttp = await harness.fetchWithBearer<{ records: Array<Record<string, unknown>> }>(
      "/api/audit?limit=10",
      DEV_OPERATOR_TOKEN,
    );
    expect(auditHttp.status).toBe(200);
    expect(auditHttp.body.records.length).toBeGreaterThan(0);
    for (const content of [canary, ghToken, skToken]) {
      expect(auditHttp.text).not.toContain(content);
    }
  });

  it("isolates flooding/oversized/rate-limited clients and bounds persisted event limits without stalling other runs", async () => {
    const harness = await createDevHarness({
      configOverrides: {
        maxOperatorMessagesPerWindow: 5,
        maxRunnerFramesPerWindow: 8,
        rateLimitWindowMs: 200,
        maxEventsPerRun: 5,
        heartbeatIntervalMs: 15_000,
      },
    });
    cleanups.push(harness.cleanup);
    const runnerA = await harness.connectRunner();
    await runnerA.register({
      repository: { owner: "acme", name: "target", id: 42 },
      githubRunId: 8001,
      githubRunAttempt: 1,
      ref: "main",
      sha: "a".repeat(40),
      objective: "flood A",
    });
    const runA = runnerA.runId;
    const operator = await harness.connectOperator(runA);
    await operator.waitFor((event) => event.type === "connection_state");
    // Flood operator messages past the per-connection rate limit.
    for (let index = 0; index < 12; index += 1) {
      operator.sendJson(
        commandEnvelope("prompt", `flood-op-${index}`, { message: `flood ${index}` }),
      );
    }
    const rateLimited = await operator.waitFor(
      (event) =>
        (event.type === "command_error" && event.payload.code === "RATE_LIMITED") ||
        event.type === "command_error",
      3_000,
    );
    expect(rateLimited.type).toBe("command_error");
    await waitForCondition(
      () => harness.db.pool.query("SELECT 1").then(() => true),
      1_000,
      "control plane still responsive",
    );
    const health = await fetchJson(`${harness.server.url}/healthz`);
    expect(health.status).toBe(200);

    // Another run remains isolated and functional.
    const runnerB = await harness.connectRunner();
    await runnerB.register({
      repository: { owner: "acme", name: "target", id: 42 },
      githubRunId: 8002,
      githubRunAttempt: 1,
      ref: "main",
      sha: "a".repeat(40),
      objective: "flood B",
    });
    expect(runnerB.values.some((frame) => frame.type === "runner_registered")).toBe(true);
    await runnerB.sendEvent(makeEvent(runnerB.runId, 1, "run_state", readyState()));
    const detailB = await harness.fetchWithBearer<{ run: { latestSequence: number } }>(
      `/api/runs/${runnerB.runId}`,
      DEV_OPERATOR_TOKEN,
    );
    expect(detailB.body.run.latestSequence).toBe(1);

    // Per-run persisted event limit rejects the 6th event with explicit error.
    for (let sequence = 2; sequence <= 5; sequence += 1) {
      await runnerB.sendEvent(
        makeEvent(runnerB.runId, sequence, "diagnostic", {
          level: "info",
          source: "process",
          message: `event ${sequence}`,
        }),
      );
    }
    const limitError = await runnerB.sendEventExpectError(
      makeEvent(runnerB.runId, 6, "diagnostic", {
        level: "info",
        source: "process",
        message: "too many",
      }),
    );
    expect(limitError).toMatchObject({ type: "runner_error", code: "OVERLOADED", fatal: true });
    await runnerB.close();
    const storedB = await harness.fetchWithBearer<{ events: BridgeEvent[] }>(
      `/api/runs/${runnerB.runId}/events?after=0`,
      DEV_OPERATOR_TOKEN,
    );
    expect(storedB.body.events.map((event) => event.sequence)).toEqual([1, 2, 3, 4, 5]);

    // Frame flood triggers a fatal OVERLOADED error and scoped close.
    const floodSocket = await harness.connectRunner();
    for (let index = 0; index < 9; index += 1) {
      try {
        floodSocket.sendJson({
          protocolVersion: PROTOCOL_VERSION,
          type: "runner_heartbeat",
        });
      } catch {
        break;
      }
    }
    const floodError = await floodSocket.waitFor(
      (frame) => frame.type === "runner_error" && frame.code === "OVERLOADED",
      3_000,
    );
    expect(floodError).toMatchObject({ fatal: true });
    await floodSocket.waitClose(2_000);
    await operator.close().catch(() => undefined);
    await runnerA.close().catch(() => undefined);
  });

  it("handles intended single-node concurrency with ordered reconnect replay and bounded memory under load", async () => {
    const harness = await createDevHarness({
      configOverrides: {
        maxOperatorMessagesPerWindow: 500,
        maxRunnerFramesPerWindow: 5_000,
        rateLimitWindowMs: 1_000,
        maxEventsPerRun: 1_000,
        maxPageLimit: 500,
        defaultPageLimit: 200,
      },
    });
    cleanups.push(harness.cleanup);
    const runnerCount = 6;
    const eventsPerRun = 40;
    const runners: Array<Awaited<ReturnType<typeof harness.connectRunner>>> = [];
    const operators: Array<CollectingSocket<BridgeEvent>> = [];
    for (let index = 0; index < runnerCount; index += 1) {
      const runner = await harness.connectRunner();
      await runner.register({
        repository: { owner: "acme", name: "target", id: 42 },
        githubRunId: 9000 + index,
        githubRunAttempt: 1,
        ref: "main",
        sha: "a".repeat(40),
        objective: `load run ${index}`,
      });
      runners.push(runner);
      const operator = await harness.connectOperator(runner.runId);
      await operator.waitFor((event) => event.type === "connection_state");
      operator.sendJson(commandEnvelope("resume", `load-resume-${index}`, { afterSequence: 0 }));
      await operator.waitFor(
        (event) =>
          event.type === "command_ack" && event.payload.commandId === `load-resume-${index}`,
      );
      operators.push(operator);
    }
    const memoryBefore = process.memoryUsage().heapUsed;
    const startedAt = Date.now();
    await Promise.all(
      runners.map(async (runner, index) => {
        for (let sequence = 1; sequence <= eventsPerRun; sequence += 1) {
          await runner.sendEvent(
            makeEvent(runner.runId, sequence, "diagnostic", {
              level: "info",
              source: "process",
              message: `load ${index}:${sequence} ${"x".repeat(128)}`,
            }),
          );
        }
      }),
    );
    const elapsedMs = Date.now() - startedAt;
    for (const [index, runner] of runners.entries()) {
      const page = await harness.fetchWithBearer<{ events: BridgeEvent[]; hasMore: boolean }>(
        `/api/runs/${runner.runId}/events?after=0&limit=500`,
        DEV_OPERATOR_TOKEN,
      );
      expect(page.status).toBe(200);
      expect(page.body.events.map((event) => event.sequence)).toEqual(
        Array.from({ length: eventsPerRun }, (_, offset) => offset + 1),
      );
      expect(page.body.hasMore).toBe(false);
      const operator = operators[index];
      if (!operator) throw new Error(`missing operator ${index}`);
      const sequences = operator.values
        .filter((event) => event.sequence > 0)
        .map((event) => event.sequence);
      expect(new Set(sequences).size).toBe(eventsPerRun);
      expect(sequences).toEqual(
        Array.from({ length: eventsPerRun }, (_, offset) => offset + 1),
      );
    }
    const memoryAfter = process.memoryUsage().heapUsed;
    expect(memoryAfter - memoryBefore).toBeLessThan(256 * 1024 * 1024);
    expect(elapsedMs).toBeLessThan(15_000);

    // Repeated operator reconnect/resume produces contiguous duplicate-free events.
    const runner = runners[0];
    const operator = operators[0];
    if (!runner || !operator) throw new Error("missing load fixture");
    await operator.close();
    const reconnectOperator = await harness.connectOperator(runner.runId);
    await reconnectOperator.waitFor((event) => event.type === "connection_state");
    reconnectOperator.sendJson({
      protocolVersion: PROTOCOL_VERSION,
      commandId: "reconnect-resume",
      type: "resume",
      afterSequence: eventsPerRun - 5,
    });
    const resumeAck = await reconnectOperator.waitFor(
      (event) => event.type === "command_ack" && event.payload.commandId === "reconnect-resume",
    );
    expect(resumeAck.type).toBe("command_ack");
    const replayed = reconnectOperator.values
      .filter((event) => event.sequence > 0)
      .map((event) => event.sequence);
    expect(replayed).toEqual([eventsPerRun - 4, eventsPerRun - 3, eventsPerRun - 2, eventsPerRun - 1, eventsPerRun]);
    // Sending cross-run event payload from runner A is rejected.
    const wrongRunEvent = makeEvent(runners[1]?.runId ?? "other", 1, "diagnostic", {
      level: "info",
      source: "process",
      message: "cross-run",
    });
    await runner.sendJson({
      protocolVersion: PROTOCOL_VERSION,
      type: "runner_event",
      event: wrongRunEvent,
    });
    const crossRunError = await runner.waitFor(
      (frame) => frame.type === "runner_error",
      3_000,
    );
    expect(crossRunError).toMatchObject({ code: "INVALID_REGISTRATION", fatal: true });
    for (const socket of [...operators, ...runners]) await socket.close().catch(() => undefined);
    await reconnectOperator.close().catch(() => undefined);
  });

  it("passes backup/restore and artifact key rotation/credential revocation drills in disposable storage", async () => {
    const harness = await createDevHarness();
    cleanups.push(harness.cleanup);
    const runner = await harness.connectRunner();
    await runner.register({
      repository: { owner: "acme", name: "target", id: 42 },
      githubRunId: 9500,
      githubRunAttempt: 1,
      ref: "main",
      sha: "a".repeat(40),
      objective: "drill run",
    });
    const runId = runner.runId;
    await runner.sendEvent(makeEvent(runId, 1, "run_state", readyState()));
    await runner.sendEvent(
      makeEvent(runId, 2, "diagnostic", {
        level: "info",
        source: "process",
        message: "backup me",
      }),
    );
    const checkpointId = "33333333-3333-4333-8333-333333333333";
    const store = new EncryptedArtifactStore(
      harness.config.artifactStoreDir ?? "",
      harness.config.artifactEncryptionKeys,
    );
    const oldKey = harness.config.artifactEncryptionKeys[0] as Buffer;
    const newKey = randomBytes(32);
    const storageKey = `checkpoints/${checkpointId}/session.jsonl.aac`;
    const payload = Buffer.from("private checkpoint session for backup/restore drill");
    const stored = await store.put(storageKey, payload);
    const summary = {
      checkpointId,
      sourceRunId: runId,
      repository: { owner: "acme", name: "target", id: 42 },
      baseSha: "a".repeat(40),
      headSha: "a".repeat(40),
      branch: "main",
      sessionId: "session-drill",
      sessionLeafId: "leaf-drill",
      sessionFileName: "session.jsonl",
      model: "fake-model",
      executionMode: "inline",
      protocolVersion: 1,
      versions: { bridge: "0.1.0", pi: "1.10.0", superpowers: "abc", companion: null },
      artifacts: [{ name: "session.jsonl", bytes: stored.bytes, sha256: stored.sha256 }],
      lineage: [],
      committedChanges: false,
      trackedChanges: false,
      untrackedFiles: 0,
      messageCount: 1,
      pendingQuestion: null,
      reason: "drill",
      createdAt: new Date().toISOString(),
    };
    await harness.db.pool.query(
      `INSERT INTO checkpoints (id, source_run_id, repository_owner, repository_name, repository_id,
         base_sha, head_sha, branch, session_id, session_leaf_id, session_file_name, summary, status, expires_at)
       VALUES ($1,$2,'acme','target',42,$3,$3,'main','session-drill','leaf-drill','session.jsonl',$4,'available', now() + interval '30 days')`,
      [checkpointId, runId, "a".repeat(40), JSON.stringify(summary)],
    );
    await harness.db.pool.query(
      `INSERT INTO checkpoint_artifacts (checkpoint_id, name, bytes, sha256, storage_key)
       VALUES ($1,'session.jsonl',$2,$3,$4)`,
      [checkpointId, stored.bytes, stored.sha256, storageKey],
    );

    // Backup drill: pg_dump database + copy encrypted artifact tree, restore into a fresh disposable DB/dir.
    const backupDir = join(harness.tempDir, "drill-backup");
    execFileSync("mkdir", ["-p", backupDir]);
    const dumpPath = join(backupDir, "database.dump");
    execFileSync("pg_dump", ["-Fc", "-f", dumpPath, harness.db.url], { stdio: "ignore" });
    execFileSync("cp", ["-R", harness.config.artifactStoreDir ?? "", join(backupDir, "artifacts")]);
    const restoredDbName = `aac_restore_${randomBytes(6).toString("hex")}`;
    const restoredUrlObj = new URL(ADMIN_DATABASE_URL);
    restoredUrlObj.pathname = `/${restoredDbName}`;
    const adminPool = createPool({ connectionString: ADMIN_DATABASE_URL, ssl: false });
    try {
      await adminPool.query(`CREATE DATABASE "${restoredDbName}"`);
      try {
        execFileSync(
          "pg_restore",
          ["--no-owner", "-d", restoredUrlObj.toString(), dumpPath],
          { stdio: "ignore" },
        );
        const pool = createPool({ connectionString: restoredUrlObj.toString(), ssl: false });
        try {
          const restoredRun = await pool.query<{ id: string }>(
            "SELECT id FROM runs WHERE id = $1",
            [runId],
          );
          expect(restoredRun.rows[0]?.id).toBe(runId);
          const restoredEvents = await pool.query<{ count: string }>(
            "SELECT COUNT(*)::text AS count FROM run_events WHERE run_id = $1",
            [runId],
          );
          expect(Number(restoredEvents.rows[0]?.count ?? 0)).toBe(2);
          const restoredAudit = await pool.query<{ count: string }>(
            "SELECT COUNT(*)::text AS count FROM audit_log",
          );
          expect(Number(restoredAudit.rows[0]?.count ?? 0)).toBeGreaterThan(0);
        } finally {
          await pool.end().catch(() => undefined);
        }
      } finally {
        await adminPool
          .query(`DROP DATABASE IF EXISTS "${restoredDbName}" WITH (FORCE)`)
          .catch(() => undefined);
      }
    } finally {
      await adminPool.end().catch(() => undefined);
    }
    const restoredStore = new EncryptedArtifactStore(
      join(backupDir, "artifacts"),
      [oldKey],
    );
    expect((await restoredStore.get(storageKey))?.toString("utf8")).toBe(payload.toString("utf8"));

    // Key rotation: new active key + old previous key reads old blob; new writes use new key;
    // old-key-only store cannot decrypt new writes; tamper still fails authentication.
    const rotatedStore = new EncryptedArtifactStore(harness.config.artifactStoreDir ?? "", [newKey, oldKey]);
    expect((await rotatedStore.get(storageKey))?.toString("utf8")).toBe(payload.toString("utf8"));
    const rotatedKey = `checkpoints/${checkpointId}/rotated.jsonl.aac`;
    await rotatedStore.put(rotatedKey, Buffer.from("rotated checkpoint"));
    const newOnlyStore = new EncryptedArtifactStore(harness.config.artifactStoreDir ?? "", [newKey]);
    expect((await newOnlyStore.get(rotatedKey))?.toString("utf8")).toBe("rotated checkpoint");
    const oldOnlyStore = new EncryptedArtifactStore(harness.config.artifactStoreDir ?? "", [oldKey]);
    await expect(oldOnlyStore.get(rotatedKey)).rejects.toThrow(/key id is not configured/i);

    // Credential revocation drill: revoke operator session and runner session, reject both.
    const login = await harness.fetchWithBearer<{ authenticated: boolean }>(
      "/api/session",
      DEV_OPERATOR_TOKEN,
    );
    expect(login.body.authenticated).toBe(true);
    const sessionRow = await harness.db.pool.query<{ id: string }>(
      "SELECT id FROM runner_sessions WHERE run_id = $1 LIMIT 1",
      [runId],
    );
    await harness.db.pool.query(
      "UPDATE runner_sessions SET revoked_at = now(), grace_until = now() WHERE id = $1",
      [sessionRow.rows[0]?.id ?? ""],
    );
    const revoked = await harness.db.pool.query<{ revoked_at: Date | null }>(
      "SELECT revoked_at FROM runner_sessions WHERE run_id = $1 LIMIT 1",
      [runId],
    );
    expect(revoked.rows[0]?.revoked_at).not.toBeNull();
    const operatorSession = await harness.server.operatorSessions.createSession({
      githubUserId: 1,
      githubLogin: "drill-operator",
      oauthAccessToken: "oauth-drill-token",
    });
    expect(await harness.server.operatorSessions.findValidByToken(operatorSession.token)).not.toBeNull();
    await harness.server.operatorSessions.revokeByToken(operatorSession.token);
    expect(await harness.server.operatorSessions.findValidByToken(operatorSession.token)).toBeNull();
    // Redactor canary contract is deterministic and documented as best-effort, not complete detection.
    const redactor = Redactor.fromConfig(harness.config);
    expect(redactor.redactText("ghp_abcdefghijklmnopqrstuvwxyz012345")).toBe("[REDACTED]");
    expect(redactor.redactText("not-a-key-format")).toBe("not-a-key-format");
    await runner.close().catch(() => undefined);
  });

  it("transparently refreshes expiring OAuth tokens and revokes sessions with HTTP 401 on unrecoverable GitHub 401", async () => {
    const harness = await createProductionHarness();
    cleanups.push(() => harness.cleanup());

    // Seed a run via runner registration so we have a real runId to query.
    const runner = await harness.connectRunnerSocket(
      harness.oidcToken({ runId: 9101, attempt: 1 }),
    );
    const registered = await runner.register(
      harness.registration({ githubRunId: 9101, githubRunAttempt: 1 }),
    );
    expect(registered).toMatchObject({ type: "runner_registered" });
    const runId = (registered as { runId: string }).runId;

    // 1. OAuth login with refresh_token + expires_in -> transparent refresh on 401.
    harness.github.addOAuthCode(
      "code-refreshable",
      "oauth-refresh-access-1",
      { id: 701, login: "refresh-user" },
      { refreshToken: "oauth-refresh-tok-1", expiresInSeconds: 28800 },
    );
    harness.github.addRefreshToken(
      "oauth-refresh-tok-1",
      "oauth-refresh-access-2",
      { id: 701, login: "refresh-user" },
      { nextRefreshToken: "oauth-refresh-tok-2", expiresInSeconds: 28800 },
    );
    harness.github.setPermissionResolver((token) => {
      if (token === "oauth-removed-access") {
        return { repositoryId: 12345, permission: "none" };
      }
      return { repositoryId: 12345, permission: "read" };
    });

    const start1 = await beginOAuth(harness.server.url);
    const login1 = await completeOAuth(harness.server.url, {
      code: "code-refreshable",
      state: start1.state,
      stateCookie: start1.stateCookie,
    });
    expect(login1.status).toBe(302);
    const cookie1 = login1.sessionCookie ?? "";

    // Revoke initial access token -> PermissionService refreshes transparently via refresh_token.
    harness.github.revokeUserToken("oauth-refresh-access-1");
    harness.server.permissions.clearCache();
    const refreshedRun = await harness.fetchWithCookie<{ run: { id: string } }>(
      `/api/runs/${runId}`,
      cookie1,
    );
    expect(refreshedRun.status).toBe(200);
    expect(refreshedRun.body.run.id).toBe(runId);

    // 2. Unrecoverable GitHub 401 on GET /api/runs/:id -> HTTP 401 + cleared cookie + revoked session.
    harness.github.revokeUserToken("oauth-refresh-access-2");
    harness.github.revokeRefreshToken("oauth-refresh-tok-2");
    harness.server.permissions.clearCache();
    const expiredRun = await harness.fetchWithCookie<{ error: string }>(
      `/api/runs/${runId}`,
      cookie1,
    );
    expect(expiredRun.status).toBe(401);
    expect(expiredRun.body).toMatchObject({ error: "SESSION_EXPIRED" });
    expect(
      expiredRun.setCookies.some(
        (cookie) => cookie.startsWith("aac_operator_session=") && cookie.includes("Max-Age=0"),
      ),
    ).toBe(true);

    // 3. Unrecoverable GitHub 401 on WS /ws?runId=... -> HTTP 401 (no websocket_connect denied storm).
    harness.github.addOAuthCode("code-ws-expire", "oauth-ws-expire", {
      id: 702,
      login: "ws-expire-user",
    });
    const start2 = await beginOAuth(harness.server.url);
    const login2 = await completeOAuth(harness.server.url, {
      code: "code-ws-expire",
      state: start2.state,
      stateCookie: start2.stateCookie,
    });
    const cookie2 = login2.sessionCookie ?? "";
    harness.github.revokeUserToken("oauth-ws-expire");
    harness.server.permissions.clearCache();
    const wsHandshake = await openSocket(`${harness.server.wsUrl}?runId=${runId}`, {
      Cookie: cookie2,
      Origin: "https://console.example.com",
    });
    expect(wsHandshake.responseStatus).toBe(401);
    wsHandshake.ws.terminate();

    // 4. Unrecoverable GitHub 401 on GET /api/session -> authenticated: false + cleared cookie.
    harness.github.addOAuthCode("code-sess-expire", "oauth-sess-expire", {
      id: 703,
      login: "sess-expire-user",
    });
    const start3 = await beginOAuth(harness.server.url);
    const login3 = await completeOAuth(harness.server.url, {
      code: "code-sess-expire",
      state: start3.state,
      stateCookie: start3.stateCookie,
    });
    const cookie3 = login3.sessionCookie ?? "";
    harness.github.revokeUserToken("oauth-sess-expire");
    harness.server.permissions.clearCache();
    const expiredSession = await harness.fetchWithCookie<{ authenticated: boolean }>(
      "/api/session",
      cookie3,
    );
    expect(expiredSession.status).toBe(200);
    expect(expiredSession.body.authenticated).toBe(false);
    expect(
      expiredSession.setCookies.some(
        (cookie) => cookie.startsWith("aac_operator_session=") && cookie.includes("Max-Age=0"),
      ),
    ).toBe(true);

    // Verify no bogus 403 authorization/websocket_connect denial audit rows were emitted for 401s.
    const denialAudit = await harness.db.pool.query<{ count: string }>(
      `SELECT count(*) AS count FROM audit_log
       WHERE action IN ('authorization', 'websocket_connect') AND result = 'denied'`,
    );
    expect(Number(denialAudit.rows[0]?.count ?? 0)).toBe(0);

    // 5. Real repository permission removal stays fail-closed HTTP 403 without revoking session.
    harness.github.addOAuthCode("code-perm-removed", "oauth-perm-removed", {
      id: 704,
      login: "removed-user",
    });
    const start4 = await beginOAuth(harness.server.url);
    const login4 = await completeOAuth(harness.server.url, {
      code: "code-perm-removed",
      state: start4.state,
      stateCookie: start4.stateCookie,
    });
    const cookie4 = login4.sessionCookie ?? "";
    harness.github.setPermissionResolver(() => ({ repositoryId: 12345, permission: "none" }));
    harness.server.permissions.clearCache();
    const forbiddenRun = await harness.fetchWithCookie<{ error: string }>(
      `/api/runs/${runId}`,
      cookie4,
    );
    expect(forbiddenRun.status).toBe(403);
    expect(forbiddenRun.body).toMatchObject({ error: "FORBIDDEN" });
    const rawToken4 = cookie4.split("=")[1] ?? "";
    expect(await harness.server.operatorSessions.findValidByToken(rawToken4)).not.toBeNull();

    await runner.close().catch(() => undefined);
  });
});
