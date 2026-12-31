import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import type { RunnerRegistration } from "@agent-actions-console/protocol";
import {
  GitHubApiError,
  GitHubOidcError,
  GitHubOidcVerifier,
  OidcReplayRepository,
  OperatorSessionExpiredError,
  OperatorSessionStore,
  PermissionService,
  RunnerSessionStore,
  commandAction,
  createControlPlaneConfig,
  isAuthorizedForAction,
  roleFromGitHubPermission,
  validateOidcRegistration,
  type GitHubClient,
  type OidcClaims,
} from "../../src/index.js";
import { RunsRepository } from "../../src/runs/repository.js";
import { createTestDatabase, type TestDatabase } from "../db-helper.js";
import {
  baseOidcClaims,
  generateTestRsaKeyPair,
  signRs256Jwt,
} from "./fixtures.js";

const key = generateTestRsaKeyPair("key-1");
const otherKey = generateTestRsaKeyPair("key-1");
const databases: TestDatabase[] = [];

afterEach(async () => {
  while (databases.length > 0) {
    const db = databases.pop();
    if (db) await db.cleanup();
  }
});

async function setupDb(): Promise<TestDatabase> {
  const db = await createTestDatabase();
  databases.push(db);
  return db;
}

const verifierOptions = {
  audience: "agent-actions-console-test",
  issuer: "https://token.actions.githubusercontent.com",
  jwksUrl: "https://token.actions.githubusercontent.com/.well-known/jwks",
  allowedWorkflowRefs: ["refs/heads/main"],
  workflowFile: ".github/workflows/superpowers-agent.yml",
  expectedRepositories: [{ owner: "acastillo9", name: "demo", id: 12345 }],
};

function verifier(onFetch?: () => void): GitHubOidcVerifier {
  return new GitHubOidcVerifier({
    ...verifierOptions,
    fetchImpl: async () => {
      onFetch?.();
      return new Response(JSON.stringify({ keys: [key.jwk] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    },
  });
}

function token(
  claims: Record<string, unknown> = baseOidcClaims(),
  signingKey = key,
): string {
  return signRs256Jwt(signingKey.privateKeyPem, signingKey.kid, claims);
}

function registration(overrides: Partial<RunnerRegistration> = {}): RunnerRegistration {
  return {
    repository: { owner: "acastillo9", name: "demo", id: 12345 },
    githubRunId: 1000,
    githubRunAttempt: 1,
    ref: "main",
    sha: "a".repeat(40),
    workflowRef: "refs/heads/main",
    workflowSha: "b".repeat(40),
    ...overrides,
  };
}

function devConfigWithOidc() {
  return createControlPlaneConfig({
    databaseUrl: "postgres://user:pass@127.0.0.1:5432/aac",
    operatorToken: "operator-token-0123456789abcdef",
    runnerToken: "runner-token-0123456789abcdefghij",
    allowedRepositories: [{ owner: "acastillo9", name: "demo", id: 12345 }],
    allowedWorkflowRefs: ["refs/heads/main"],
    githubOidc: {
      audience: "agent-actions-console-test",
      allowedWorkflowRefs: ["refs/heads/main"],
    },
  });
}

describe("GitHub OIDC verification", () => {
  it("verifies a signed token against cached JWKS and rejects every claim substitution", async () => {
    let fetches = 0;
    const oidc = verifier(() => {
      fetches += 1;
    });
    const validToken = token();
    const claims = await oidc.verify(validToken);
    expect(claims.repository).toBe("acastillo9/demo");
    expect(claims.repositoryId).toBe(12345);
    expect(claims.runId).toBe(1000);
    expect(claims.runAttempt).toBe(1);
    await oidc.verify(token(baseOidcClaims({ jti: "unique-jti-2" })));
    expect(fetches).toBe(1);
    const immutableClaims = await oidc.verify(
      token(
        baseOidcClaims({
          sub: "repo:acastillo9@12093565/demo@12345:ref:refs/heads/main",
          repository_owner_id: "12093565",
          jti: "immutable-subject",
        }),
      ),
    );
    expect(immutableClaims.repository).toBe("acastillo9/demo");
    expect(immutableClaims.repositoryId).toBe(12345);
    expect(fetches).toBe(1);

    const nowSeconds = Math.floor(Date.now() / 1000);
    const invalidCases: Array<[string, Record<string, unknown>]> = [
      ["issuer", { iss: "https://evil.example.com" }],
      ["audience", { aud: "wrong-audience" }],
      ["repository not allowlisted", { repository: "evil/other", sub: "repo:evil/other:ref:refs/heads/main", workflow_ref: "evil/other/.github/workflows/superpowers-agent.yml@refs/heads/main", job_workflow_ref: "evil/other/.github/workflows/superpowers-agent.yml@refs/heads/main" }],
      ["repository id", { repository_id: "999" }],
      ["repository owner", { repository_owner: "evil" }],
      ["event", { event_name: "push" }],
      ["ref not allowlisted", { ref: "refs/heads/feature" }],
      ["workflow ref path", { workflow_ref: "acastillo9/demo/.github/workflows/other.yml@refs/heads/main", job_workflow_ref: "acastillo9/demo/.github/workflows/other.yml@refs/heads/main" }],
      ["job workflow ref", { job_workflow_ref: "acastillo9/demo/.github/workflows/other.yml@refs/heads/main" }],
      ["subject", { sub: "repo:other/repo:ref:refs/heads/main" }],
      ["subject ref mismatch", { sub: "repo:acastillo9/demo:ref:refs/heads/feature" }],
      [
        "immutable subject repository id",
        {
          sub: "repo:acastillo9@12093565/demo@999:ref:refs/heads/main",
          repository_owner_id: "12093565",
        },
      ],
      [
        "immutable subject owner id",
        {
          sub: "repo:acastillo9@999/demo@12345:ref:refs/heads/main",
          repository_owner_id: "12093565",
        },
      ],
      [
        "immutable subject partial ids",
        {
          sub: "repo:acastillo9@12093565/demo:ref:refs/heads/main",
          repository_owner_id: "12093565",
        },
      ],
      ["expired", { exp: nowSeconds - 1 }],
      ["not before", { nbf: nowSeconds + 3600 }],
      ["issued in future", { iat: nowSeconds + 3600 }],
    ];
    for (const [label, override] of invalidCases) {
      const invalidToken = token(baseOidcClaims({ ...override, jti: `bad-${label}` }));
      await expect(oidc.verify(invalidToken), label).rejects.toBeInstanceOf(GitHubOidcError);
    }

    await expect(
      oidc.verify(token(baseOidcClaims({ jti: "bad-sig" }), otherKey)),
    ).rejects.toBeInstanceOf(GitHubOidcError);
    const hsToken = `${Buffer.from(JSON.stringify({ alg: "HS256", kid: key.kid })).toString("base64url")}.${Buffer.from(JSON.stringify(baseOidcClaims({ jti: "hs" }))).toString("base64url")}.sig`;
    await expect(oidc.verify(hsToken)).rejects.toBeInstanceOf(GitHubOidcError);
    await expect(oidc.verify("not-a-jwt")).rejects.toBeInstanceOf(GitHubOidcError);
  });

  it("binds OIDC repository/run/attempt/workflow claims to registration without trusting bare run ids", async () => {
    const config = devConfigWithOidc();
    const claims = await verifier().verify(token());
    expect(() => validateOidcRegistration(config, claims, registration())).not.toThrow();

    const mismatches: Array<[string, RunnerRegistration, OidcClaims?]> = [
      ["repo A token cannot register B", registration({ repository: { owner: "acastillo9", name: "other", id: 12345 } })],
      ["repository id", registration({ repository: { owner: "acastillo9", name: "demo", id: 999 } })],
      ["run id", registration({ githubRunId: 999 })],
      ["attempt", registration({ githubRunAttempt: 2 })],
      ["missing workflow ref", { ...registration(), workflowRef: undefined }],
      ["workflow ref", registration({ workflowRef: "refs/heads/feature" })],
      ["missing workflow sha", { ...registration(), workflowSha: undefined }],
      ["workflow sha", registration({ workflowSha: "c".repeat(40) })],
    ];
    for (const [label, candidate] of mismatches) {
      expect(() => validateOidcRegistration(config, claims, candidate), label).toThrow(
        GitHubOidcError,
      );
    }
    expect(() =>
      validateOidcRegistration(
        config,
        { ...claims, repositoryId: 12345 },
        registration({ repository: { owner: "acastillo9", name: "demo", id: 12345 } }),
      ),
    ).not.toThrow();
  });

  it("rejects replayed OIDC jti/token and prunes expired replay rows", async () => {
    const db = await setupDb();
    const replays = new OidcReplayRepository(db.pool);
    const claims = (await verifier().verify(token())) as OidcClaims;
    const rawToken = token();
    const consumed = await db.pool.query("SELECT 1").then(() =>
      db.pool.connect().then(async (client) => {
        try {
          await client.query("BEGIN");
          const first = await replays.consume(client, claims, rawToken, Date.now());
          const second = await replays.consume(client, claims, rawToken, Date.now());
          await client.query("COMMIT");
          return { first, second };
        } catch (error) {
          await client.query("ROLLBACK");
          throw error;
        } finally {
          client.release();
        }
      }),
    );
    expect(consumed.first).toBe(true);
    expect(consumed.second).toBe(false);
    const stored = await db.pool.query<{ jti_hash: string; token_hash: string }>(
      "SELECT jti_hash, token_hash FROM oidc_replays",
    );
    expect(stored.rows[0]?.jti_hash).not.toContain(claims.jti);
    expect(stored.rows[0]?.token_hash).not.toContain(rawToken);
    expect(await replays.pruneExpired(Date.now() + 24 * 60 * 60 * 1000)).toBe(1);
  });
});

describe("runner and operator session storage", () => {
  it("stores hashed short-lived bound runner sessions and revokes with grace", async () => {
    const db = await setupDb();
    const config = devConfigWithOidc();
    const runs = new RunsRepository(db.pool);
    const run = await runs.create({
      id: randomUUID(),
      repository: { owner: "acastillo9", name: "demo", id: 12345 },
      githubRunId: 1000,
      githubRunAttempt: 1,
      ref: "main",
      sha: "a".repeat(40),
    });
    const sessions = new RunnerSessionStore(db.pool, config.sessionSecret);
    const created = await sessions.create({
      runId: run.id,
      repositoryId: 12345,
      githubRunId: 1000,
      githubRunAttempt: 1,
      ttlMs: 1_000,
    });
    expect(created.token.startsWith("aac_rs_")).toBe(true);
    const stored = await db.pool.query<{ token_hash: string }>(
      "SELECT token_hash FROM runner_sessions WHERE id = $1",
      [created.id],
    );
    expect(stored.rows[0]?.token_hash).not.toContain(created.token);
    const found = await sessions.findValidByToken(created.token, Date.now());
    expect(found?.runId).toBe(run.id);
    expect(found?.repositoryId).toBe(12345);
    expect(await sessions.findValidByToken(created.token, Date.now() + 2_000)).toBeNull();
    await sessions.revokeForRun(run.id, 60_000);
    expect(await sessions.findValidByToken(created.token, Date.now())).toBeNull();
    const revoked = await sessions.findById(created.id);
    expect(revoked?.revokedAt).not.toBeNull();
    expect(revoked?.graceUntil).not.toBeNull();
  });

  it("stores encrypted OAuth tokens, consumes OAuth state once, and supports rotation/revocation", async () => {
    const db = await setupDb();
    const config = devConfigWithOidc();
    const store = new OperatorSessionStore(db.pool, config);
    const created = await store.createSession({
      githubUserId: 77,
      githubLogin: "alice",
      oauthAccessToken: "oauth-access-token-secret-value",
    });
    expect(created.token.startsWith("aac_os_")).toBe(true);
    const raw = await db.pool.query<{ token_hash: string; oauth_token_encrypted: string }>(
      "SELECT token_hash, oauth_token_encrypted FROM operator_sessions WHERE id = $1",
      [created.id],
    );
    expect(raw.rows[0]?.token_hash).not.toContain(created.token);
    expect(raw.rows[0]?.oauth_token_encrypted).not.toContain("oauth-access-token-secret-value");
    const valid = await store.findValidByToken(created.token, Date.now());
    expect(valid?.githubLogin).toBe("alice");
    expect(valid?.oauthAccessToken).toBe("oauth-access-token-secret-value");
    expect(
      await store.findValidByToken(created.token, Date.parse(created.expiresAt) + 1_000),
    ).toBeNull();

    const state = await store.createOAuthState();
    expect(await store.consumeOAuthState(state.state, "wrong-nonce")).toBe(false);
    expect(await store.consumeOAuthState(state.state, state.nonceCookie)).toBe(true);
    expect(await store.consumeOAuthState(state.state, state.nonceCookie)).toBe(false);

    await store.revokeByToken(created.token);
    expect(await store.findValidByToken(created.token, Date.now())).toBeNull();
  });

  it("maps GitHub permissions and explicit lists to roles with bounded permission caching", async () => {
    const config = createControlPlaneConfig({
      databaseUrl: "postgres://user:pass@127.0.0.1:5432/aac",
      operatorToken: "operator-token-0123456789abcdef",
      runnerToken: "runner-token-0123456789abcdefghij",
      allowedRepositories: [{ owner: "acastillo9", name: "demo", id: 12345 }],
      approverLogins: ["carol"],
      adminLogins: ["dave"],
      permissionCacheTtlMs: 100,
    });
    expect(roleFromGitHubPermission("read", "alice", config)).toBe("viewer");
    expect(roleFromGitHubPermission("triage", "alice", config)).toBe("viewer");
    expect(roleFromGitHubPermission("write", "alice", config)).toBe("operator");
    expect(roleFromGitHubPermission("maintain", "alice", config)).toBe("operator");
    expect(roleFromGitHubPermission("admin", "alice", config)).toBe("admin");
    expect(roleFromGitHubPermission("read", "carol", config)).toBe("approver");
    expect(roleFromGitHubPermission("read", "dave", config)).toBe("admin");
    expect(roleFromGitHubPermission("none", "dave", config)).toBeNull();

    let nowMs = 1_000_000;
    let permission: "read" | "write" | "none" = "read";
    let repositoryId = 12345;
    const fakeGithub = {
      async getRepositoryAccess() {
        return { permission, repositoryId };
      },
    } as unknown as GitHubClient;
    const fakeSessions = {
      async findValidById() {
        return {
          id: "session-1",
          githubUserId: 1,
          githubLogin: "alice",
          oauthAccessToken: "token",
          createdAt: "",
          expiresAt: "",
          revokedAt: null,
        };
      },
    };
    const permissions = new PermissionService(
      config,
      fakeGithub,
      fakeSessions as unknown as OperatorSessionStore,
      () => nowMs,
    );
    const actor = { type: "operator" as const, sessionId: "session-1", userId: "1", login: "alice" };
    const repo = { owner: "acastillo9", name: "demo", id: 12345 };
    expect(await permissions.getRole(actor, repo)).toBe("viewer");
    expect(await permissions.getRole(actor, { owner: "other", name: "repo", id: 1 })).toBeNull();
    expect(await permissions.getRole(actor, { owner: "acastillo9", name: "demo", id: 999 })).toBeNull();
    permission = "none";
    expect(await permissions.getRole(actor, repo)).toBe("viewer"); // within cache bound
    nowMs += 150;
    expect(await permissions.getRole(actor, repo)).toBeNull(); // removed access denied after bound
    permission = "write";
    nowMs += 150;
    expect(await permissions.getRole(actor, repo)).toBe("operator");
    repositoryId = 999;
    nowMs += 150;
    expect(await permissions.getRole(actor, repo)).toBeNull(); // immutable id mismatch

    expect(commandAction({ protocolVersion: 1, commandId: "c1", type: "dialog_response", requestId: "r", response: { confirmed: true } })).toBe("dialog_response");
    expect(commandAction({ protocolVersion: 1, commandId: "c2", type: "dialog_response", requestId: "r", response: { confirmed: true } }, { approvalKind: "finish" })).toBe("approval");
    expect(commandAction({ protocolVersion: 1, commandId: "c3", type: "dialog_response", requestId: "r", response: { confirmed: true } }, { approvalKind: "security_sensitive" })).toBe("approval");
    expect(isAuthorizedForAction("viewer", "prompt")).toBe(false);
    expect(isAuthorizedForAction("operator", "prompt")).toBe(true);
    expect(isAuthorizedForAction("operator", "approval")).toBe(false);
    expect(isAuthorizedForAction("approver", "approval")).toBe(true);
    expect(isAuthorizedForAction("operator", "verification_exception")).toBe(false);
    expect(isAuthorizedForAction("approver", "verification_exception")).toBe(true);
    expect(isAuthorizedForAction("approver", "dispatch")).toBe(false);
    expect(isAuthorizedForAction("admin", "dispatch")).toBe(true);
  });

  it("coalesces concurrent refreshes, retries transient GitHub errors once without negative caching, and fails closed without retrying 401/403", async () => {
    const config = createControlPlaneConfig({
      databaseUrl: "postgres://user:pass@127.0.0.1:5432/aac",
      operatorToken: "operator-token-0123456789abcdef",
      runnerToken: "runner-token-0123456789abcdefghij",
      allowedRepositories: [{ owner: "acastillo9", name: "demo", id: 12345 }],
      permissionCacheTtlMs: 60_000,
    });
    let nowMs = 2_000_000;
    let calls = 0;
    let revokedSessionId: string | null = null;
    let behavior: "ok" | "transient-once" | "transient-always" | "forbidden" | "unauthorized" =
      "ok";
    const fakeGithub = {
      async getRepositoryAccess() {
        calls += 1;
        await new Promise((resolve) => setTimeout(resolve, 10));
        if (behavior === "transient-once") {
          behavior = "ok";
          throw new GitHubApiError("GitHub API request failed", 502);
        }
        if (behavior === "transient-always") {
          throw new GitHubApiError("GitHub API request failed", 0);
        }
        if (behavior === "forbidden") {
          throw new GitHubApiError("GitHub repository lookup failed with HTTP 403", 403);
        }
        if (behavior === "unauthorized") {
          throw new GitHubApiError("GitHub repository lookup failed with HTTP 401", 401);
        }
        return { permission: "admin" as const, repositoryId: 12345 };
      },
    } as unknown as GitHubClient;
    const fakeSessions = {
      async findValidById() {
        if (revokedSessionId !== null) return null;
        return {
          id: "session-1",
          githubUserId: 1,
          githubLogin: "alice",
          oauthAccessToken: "token",
          oauthRefreshToken: null,
          oauthExpiresAt: null,
          createdAt: "",
          expiresAt: "",
          revokedAt: null,
        };
      },
      async revokeById(id: string) {
        revokedSessionId = id;
      },
    };
    const permissions = new PermissionService(
      config,
      fakeGithub,
      fakeSessions as unknown as OperatorSessionStore,
      () => nowMs,
      { retryDelayMs: 5 },
    );
    const actor = { type: "operator" as const, sessionId: "session-1", userId: "1", login: "alice" };
    const repo = { owner: "acastillo9", name: "demo", id: 12345 };

    // Singleflight: 4 concurrent requests trigger only 1 GitHub API call.
    const concurrent = await Promise.all([
      permissions.getRole(actor, repo),
      permissions.getRole(actor, repo),
      permissions.getRole(actor, repo),
      permissions.getRole(actor, repo),
    ]);
    expect(concurrent).toEqual(["admin", "admin", "admin", "admin"]);
    expect(calls).toBe(1);

    // Transient 502 retries once and recovers seamlessly without false denial.
    nowMs += 65_000;
    calls = 0;
    behavior = "transient-once";
    expect(await permissions.getRole(actor, repo)).toBe("admin");
    expect(calls).toBe(2);

    // Persistent transient failure fails closed (null) but is NOT negative-cached for 10s.
    nowMs += 65_000;
    calls = 0;
    behavior = "transient-always";
    expect(await permissions.getRole(actor, repo)).toBeNull();
    expect(calls).toBe(2);
    behavior = "ok";
    nowMs += 100; // Well under 10s: must recover immediately on next call.
    expect(await permissions.getRole(actor, repo)).toBe("admin");
    expect(calls).toBe(3);

    // Definitive 403 fails closed immediately with no retry and IS negative-cached.
    nowMs += 65_000;
    calls = 0;
    behavior = "forbidden";
    expect(await permissions.getRole(actor, repo)).toBeNull();
    expect(calls).toBe(1);
    expect(revokedSessionId).toBeNull();
    behavior = "ok";
    nowMs += 100;
    expect(await permissions.getRole(actor, repo)).toBeNull();
    expect(calls).toBe(1);
    nowMs += 10_500;
    expect(await permissions.getRole(actor, repo)).toBe("admin");
    expect(calls).toBe(2);

    // Definitive 401 without refresh token revokes the session immediately without retry.
    nowMs += 65_000;
    calls = 0;
    behavior = "unauthorized";
    await expect(permissions.getRole(actor, repo)).rejects.toBeInstanceOf(
      OperatorSessionExpiredError,
    );
    expect(calls).toBe(1);
    expect(revokedSessionId).toBe("session-1");
  });
});
