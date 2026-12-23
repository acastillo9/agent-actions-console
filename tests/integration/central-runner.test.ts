import { afterEach, describe, expect, it } from "vitest";
import {
  PROTOCOL_VERSION,
  type RunnerCheckoutGrantRequest,
} from "@agent-actions-console/protocol";
import {
  createProductionHarness,
  waitForCondition,
  type ProductionHarness,
} from "./phase4-helpers.js";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const cleanup = cleanups.pop();
    if (cleanup) await Promise.resolve(cleanup()).catch(() => undefined);
  }
});

async function grantRequest(
  harness: ProductionHarness,
  body: RunnerCheckoutGrantRequest,
  token: string,
): Promise<{ status: number; body: Record<string, unknown>; text: string }> {
  const response = await fetch(`${harness.server.url}/api/runner/checkout-grant`, {
    method: "POST",
    headers: {
      Accept: "application/json",
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  return {
    status: response.status,
    body: JSON.parse(text) as Record<string, unknown>,
    text,
  };
}

describe("central workflow repository and brokered target checkout", () => {
  it("dispatches from the trusted repository, brokers a one-time read-only target token, and cancels centrally", async () => {
    const harness = await createProductionHarness();
    cleanups.push(harness.cleanup);

    const dispatched = await harness.server.dispatchService.dispatch(
      {
        repository: "acastillo9/other",
        targetRef: "main",
        objective: "Exercise a private target checkout through the central workflow",
        model: "kimi-k3.1-pro",
        executionMode: "inline",
      },
      { id: "explicit-admin", login: "explicit-admin", type: "operator" },
      "central-runner-dispatch-1",
    );
    const runId = dispatched.body.run.id;
    expect(dispatched.statusCode).toBe(202);
    expect(dispatched.body.run.workflowRepository).toEqual({
      owner: "acastillo9",
      name: "demo",
      id: 12345,
    });
    expect(dispatched.body.run.repository).toEqual({
      owner: "acastillo9",
      name: "other",
      id: 67890,
    });

    expect(harness.github.dispatchRequests).toHaveLength(1);
    const dispatch = harness.github.dispatchRequests[0]!;
    expect(dispatch).toMatchObject({
      owner: "acastillo9",
      name: "demo",
      workflow: "superpowers-agent.yml",
      ref: "main",
      inputs: {
        target_repository_owner: "acastillo9",
        target_repository_name: "other",
        target_repository_id: "67890",
        target_ref: "main",
        control_plane_run_id: runId,
      },
    });

    const workflowSha = "b".repeat(40);
    const targetSha = "a".repeat(40);
    const runOidc = harness.oidcToken({
      repoName: "demo",
      repoId: 12345,
      runId: 9100,
      attempt: 1,
      workflowSha,
    });
    const checkoutNonce = dispatch.inputs.checkout_nonce ?? "";
    expect(checkoutNonce).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const baseRequest: RunnerCheckoutGrantRequest = {
      protocolVersion: PROTOCOL_VERSION,
      controlPlaneRunId: runId,
      checkoutNonce,
      repository: { owner: "acastillo9", name: "other", id: 67890 },
      ref: "main",
      githubRunId: 9100,
      githubRunAttempt: 1,
    };

    // A request for a different target is rejected without consuming the OIDC token.
    const wrongTarget = await grantRequest(
      harness,
      { ...baseRequest, repository: { owner: "acastillo9", name: "demo", id: 12345 } },
      runOidc,
    );
    expect(wrongTarget.status).toBe(403);
    expect(wrongTarget.body.error).toBe("INVALID_REGISTRATION");

    const wrongNonce = await grantRequest(
      harness,
      { ...baseRequest, checkoutNonce: "x".repeat(43) },
      runOidc,
    );
    expect(wrongNonce.status).toBe(403);
    expect(wrongNonce.body.error).toBe("CHECKOUT_BINDING_INVALID");

    const issued = await grantRequest(harness, baseRequest, runOidc);
    expect(issued.status).toBe(200);
    expect(issued.body).toMatchObject({
      repository: { owner: "acastillo9", name: "other", id: 67890 },
      permission: "contents:read",
    });
    const checkoutToken = String(issued.body.token);
    expect(checkoutToken).toMatch(/^inst-token-/);
    expect(issued.body.token).not.toBe(runOidc);
    const checkoutTokenRequest = harness.github.installationTokenRequests.find(
      (request) => request.token === checkoutToken,
    );
    expect(checkoutTokenRequest?.permissions).toEqual({ contents: "read" });
    expect(checkoutTokenRequest?.repositories).toEqual(["other"]);

    // The same OIDC token cannot mint a second grant.
    const replay = await grantRequest(harness, baseRequest, runOidc);
    expect(replay.status).toBe(401);
    // A fresh OIDC token for the same workflow attempt also cannot mint a second grant.
    const freshAttemptToken = harness.oidcToken({
      repoName: "demo",
      repoId: 12345,
      runId: 9100,
      attempt: 1,
      workflowSha,
    });
    const duplicateAttempt = await grantRequest(harness, baseRequest, freshAttemptToken);
    expect(duplicateAttempt.status).toBe(409);
    expect(duplicateAttempt.body.error).toBe("CHECKOUT_GRANT_ALREADY_USED");
    const grants = await harness.db.pool.query<{ count: string }>(
      "SELECT COUNT(*)::text AS count FROM runner_checkout_grants WHERE run_id = $1",
      [runId],
    );
    expect(grants.rows[0]?.count).toBe("1");

    // The runner must use a separate fresh OIDC token and pass the grant gate.
    const runnerOidc = harness.oidcToken({
      repoName: "demo",
      repoId: 12345,
      runId: 9100,
      attempt: 1,
      workflowSha,
    });
    const runnerSocket = await harness.connectRunnerSocket(runnerOidc);
    const registered = await runnerSocket.register({
      repository: { owner: "acastillo9", name: "other", id: 67890 },
      controlPlaneRunId: runId,
      githubRunId: 9100,
      githubRunAttempt: 1,
      ref: "main",
      sha: targetSha,
      workflowRef: "refs/heads/main",
      workflowSha,
    });
    expect(registered).toMatchObject({
      type: "runner_registered",
      runId,
    });
    if (registered.type !== "runner_registered") {
      throw new Error(`Expected central target registration, got ${registered.type}`);
    }
    const updated = await harness.server.runs.findById(runId);
    expect(updated).toMatchObject({
      githubRunId: 9100,
      githubRunAttempt: 1,
      sha: targetSha,
      workflowRepository: { owner: "acastillo9", name: "demo", id: 12345 },
      repositoryOwner: "acastillo9",
      repositoryName: "other",
      repositoryId: 67890,
    });

    // Tokens never enter persisted audit records.
    const audit = await harness.db.pool.query<{ row: string }>(
      "SELECT row_to_json(a)::text AS row FROM audit_log a",
    );
    const persisted = audit.rows.map((row) => row.row).join("\n");
    expect(persisted).not.toContain(checkoutToken);
    expect(persisted).not.toContain(runOidc);
    expect(persisted).not.toContain(runnerOidc);
    expect(persisted).toContain("checkout_grant");

    // Cancellation targets the trusted workflow repository, not the checkout target.
    await harness.server.dispatchService.cancelRun(
      runId,
      { id: "explicit-admin", login: "explicit-admin", type: "operator" },
      "central-cancel",
    );
    expect(harness.github.cancelRequests.at(-1)).toMatchObject({
      owner: "acastillo9",
      name: "demo",
      runId: "9100",
    });
    await runnerSocket.close();
    await waitForCondition(
      async () => (await harness.server.runs.findById(runId))?.cancelRequestedAt !== null,
      2_000,
      "central cancellation recorded",
    );
  });

  it("rejects a central OIDC runner that tries to skip the grant for a cross-repository target", async () => {
    const harness = await createProductionHarness();
    cleanups.push(harness.cleanup);
    const dispatched = await harness.server.dispatchService.dispatch(
      {
        repository: "acastillo9/other",
        targetRef: "main",
        objective: "Ensure cross-repository registration cannot bypass checkout authorization",
        model: "kimi-k3.1-pro",
        executionMode: "inline",
      },
      { id: "explicit-admin", login: "explicit-admin", type: "operator" },
      "central-runner-dispatch-no-grant",
    );
    const token = harness.oidcToken({
      repoName: "demo",
      repoId: 12345,
      runId: 9200,
      attempt: 1,
    });
    const socket = await harness.connectRunnerSocket(token);
    const frame = await socket.register({
      repository: { owner: "acastillo9", name: "other", id: 67890 },
      controlPlaneRunId: dispatched.body.run.id,
      githubRunId: 9200,
      githubRunAttempt: 1,
      ref: "main",
      sha: "c".repeat(40),
      workflowRef: "refs/heads/main",
      workflowSha: "b".repeat(40),
    });
    expect(frame).toMatchObject({
      type: "runner_error",
      code: "INVALID_REGISTRATION",
      fatal: true,
    });
    expect((frame as { message?: string }).message).toMatch(/checkout grant/i);
    await socket.close();
  });
});
