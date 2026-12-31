import { afterEach, describe, expect, it, vi } from "vitest";
import { loadControlPlaneConfigFromEnv } from "../../src/config.js";
import { GitHubClient, type GitHubApiError } from "../../src/auth/github-api.js";
import {
  OperatorSessionExpiredError,
  OperatorSessionStore,
  PermissionService,
} from "../../src/auth/operator-session.js";
import { createTestDatabase, type TestDatabase } from "../db-helper.js";

const databases: TestDatabase[] = [];

afterEach(async () => {
  while (databases.length > 0) {
    const db = databases.pop();
    if (db) await db.cleanup();
  }
});

function makeConfig(databaseUrl: string) {
  return loadControlPlaneConfigFromEnv({
    NODE_ENV: "test",
    DATABASE_URL: databaseUrl,
    PUBLIC_URL: "https://console.example.test",
    CONTROL_PLANE_OPERATOR_TOKEN: "dev-operator-token-0123456789abcdef",
    CONTROL_PLANE_RUNNER_TOKEN: "dev-runner-token-0123456789abcdefgh",
    SESSION_SECRET: "session-secret-0123456789abcdef0123456789abcdef",
    SESSION_TTL_MS: String(12 * 60 * 60 * 1000),
    PERMISSION_CACHE_TTL_MS: "60000",
    ALLOWED_REPOSITORIES: "acme/target=42",
    GITHUB_OAUTH_CLIENT_ID: "client-id",
    GITHUB_OAUTH_CLIENT_SECRET: "client-secret",
    GITHUB_OAUTH_BASE_URL: "https://github.example.test",
    GITHUB_API_BASE_URL: "https://api.github.example.test",
  });
}

describe("OAuth refresh storage and GitHub 401 session revocation", () => {
  it("encrypts refresh_token at rest and caps session expiry when no refresh token is issued", async () => {
    const db = await createTestDatabase();
    databases.push(db);
    const config = makeConfig(db.url);
    const store = new OperatorSessionStore(db.pool, config);
    const nowMs = Date.parse("2026-12-30T12:00:00.000Z");

    const withRefresh = await store.createSession({
      githubUserId: 101,
      githubLogin: "alice",
      oauthAccessToken: "ghu_access_secret_1",
      oauthRefreshToken: "ghr_refresh_secret_1",
      oauthExpiresInSeconds: 8 * 3600,
      nowMs,
    });
    expect(Date.parse(withRefresh.expiresAt)).toBe(nowMs + 12 * 3600 * 1000);
    expect(Date.parse(withRefresh.oauthExpiresAt!)).toBe(nowMs + 8 * 3600 * 1000);

    const rawRow = await db.pool.query<{
      oauth_token_encrypted: string;
      oauth_refresh_token_encrypted: string | null;
      oauth_expires_at: Date | null;
    }>(
      "SELECT oauth_token_encrypted, oauth_refresh_token_encrypted, oauth_expires_at FROM operator_sessions WHERE id = $1",
      [withRefresh.id],
    );
    expect(rawRow.rows[0]?.oauth_token_encrypted).not.toContain("ghu_access_secret_1");
    expect(rawRow.rows[0]?.oauth_refresh_token_encrypted).toBeTruthy();
    expect(rawRow.rows[0]?.oauth_refresh_token_encrypted).not.toContain("ghr_refresh_secret_1");

    const loaded = await store.findValidById(withRefresh.id, nowMs);
    expect(loaded?.oauthAccessToken).toBe("ghu_access_secret_1");
    expect(loaded?.oauthRefreshToken).toBe("ghr_refresh_secret_1");
    expect(loaded?.oauthExpiresAt).toBe(new Date(nowMs + 8 * 3600 * 1000).toISOString());

    const withoutRefresh = await store.createSession({
      githubUserId: 102,
      githubLogin: "bob",
      oauthAccessToken: "ghu_access_no_refresh",
      oauthRefreshToken: null,
      oauthExpiresInSeconds: 8 * 3600,
      nowMs,
    });
    expect(Date.parse(withoutRefresh.expiresAt)).toBe(nowMs + 8 * 3600 * 1000);
  });

  it("proactively refreshes expiring OAuth tokens with single-flight deduplication", async () => {
    const db = await createTestDatabase();
    databases.push(db);
    const config = makeConfig(db.url);
    const store = new OperatorSessionStore(db.pool, config);
    let nowMs = Date.parse("2026-12-30T12:00:00.000Z");

    const created = await store.createSession({
      githubUserId: 201,
      githubLogin: "alice",
      oauthAccessToken: "ghu_initial",
      oauthRefreshToken: "ghr_initial",
      oauthExpiresInSeconds: 600, // 10 minutes
      nowMs,
    });

    const refreshCalls: string[] = [];
    const repoTokens: string[] = [];
    const fetchMock = vi.fn(
      async (
        input: string,
        init?: RequestInit,
      ): Promise<{ ok: boolean; status: number; json(): Promise<unknown>; text(): Promise<string> }> => {
        if (input.endsWith("/login/oauth/access_token")) {
          const params = new URLSearchParams(String(init?.body ?? ""));
          refreshCalls.push(params.get("refresh_token") ?? "");
          return {
            ok: true,
            status: 200,
            json: async () => ({
              access_token: "ghu_refreshed",
              refresh_token: "ghr_rotated",
              expires_in: 28800,
              token_type: "bearer",
              scope: "",
            }),
            text: async () => "",
          };
        }
        const auth = (init?.headers as Record<string, string> | undefined)?.Authorization ?? "";
        repoTokens.push(auth);
        return {
          ok: true,
          status: 200,
          json: async () => ({
            id: 42,
            role_name: "write",
          }),
          text: async () => "",
        };
      },
    );

    const github = new GitHubClient(config, { fetchImpl: fetchMock, now: () => nowMs });
    const permissions = new PermissionService(config, github, store, () => nowMs, {
      retryDelayMs: 0,
      oauthRefreshLeewayMs: 5 * 60 * 1000,
    });

    // Advance into the 5-minute refresh leeway window.
    nowMs += 6 * 60 * 1000;
    const actor = { type: "operator" as const, sessionId: created.id, userId: "201", login: "alice" };
    const [role1, role2] = await Promise.all([
      permissions.getRole(actor, { owner: "acme", name: "target", id: 42 }),
      permissions.getRole(actor, { owner: "acme", name: "target", id: 42 }),
    ]);

    expect(role1).toBe("operator");
    expect(role2).toBe("operator");
    expect(refreshCalls).toEqual(["ghr_initial"]);
    expect(repoTokens).toEqual(["Bearer ghu_refreshed"]);

    const persisted = await store.findValidById(created.id, nowMs);
    expect(persisted?.oauthAccessToken).toBe("ghu_refreshed");
    expect(persisted?.oauthRefreshToken).toBe("ghr_rotated");
  });

  it("revokes session and throws OperatorSessionExpiredError on unrecoverable GitHub 401, while keeping 403 fail-closed", async () => {
    const db = await createTestDatabase();
    databases.push(db);
    const config = makeConfig(db.url);
    const store = new OperatorSessionStore(db.pool, config);
    const nowMs = Date.parse("2026-12-30T12:00:00.000Z");

    const session401 = await store.createSession({
      githubUserId: 301,
      githubLogin: "expired-user",
      oauthAccessToken: "ghu_dead",
      oauthRefreshToken: "ghr_dead",
      oauthExpiresInSeconds: 28800,
      nowMs,
    });
    const session403 = await store.createSession({
      githubUserId: 302,
      githubLogin: "removed-user",
      oauthAccessToken: "ghu_valid_no_access",
      oauthRefreshToken: null,
      oauthExpiresInSeconds: null,
      nowMs,
    });

    const fetchMock = vi.fn(
      async (
        input: string,
        init?: RequestInit,
      ): Promise<{ ok: boolean; status: number; json(): Promise<unknown>; text(): Promise<string> }> => {
        if (input.endsWith("/login/oauth/access_token")) {
          return {
            ok: true,
            status: 200,
            json: async () => ({ error: "bad_refresh_token" }),
            text: async () => "",
          };
        }
        const auth = (init?.headers as Record<string, string> | undefined)?.Authorization ?? "";
        if (auth === "Bearer ghu_dead") {
          return {
            ok: false,
            status: 401,
            json: async () => ({ message: "Bad credentials" }),
            text: async () => "Bad credentials",
          };
        }
        return {
          ok: false,
          status: 403,
          json: async () => ({ message: "Forbidden" }),
          text: async () => "Forbidden",
        };
      },
    );

    const github = new GitHubClient(config, { fetchImpl: fetchMock, now: () => nowMs });
    const permissions = new PermissionService(config, github, store, () => nowMs, {
      retryDelayMs: 0,
    });

    // Unrecoverable 401 -> revokes session & throws OperatorSessionExpiredError.
    await expect(
      permissions.getRole(
        { type: "operator", sessionId: session401.id, userId: "301", login: "expired-user" },
        { owner: "acme", name: "target", id: 42 },
      ),
    ).rejects.toBeInstanceOf(OperatorSessionExpiredError);

    expect(await store.findValidById(session401.id, nowMs)).toBeNull();

    // Real 403 -> fail-closed role=null, session remains valid (not revoked).
    const role403 = await permissions.getRole(
      { type: "operator", sessionId: session403.id, userId: "302", login: "removed-user" },
      { owner: "acme", name: "target", id: 42 },
    );
    expect(role403).toBeNull();
    expect(await store.findValidById(session403.id, nowMs)).not.toBeNull();

    // Verify GitHubClient.refreshOAuthToken maps HTTP 200 { error } to status 401.
    await expect(github.refreshOAuthToken("ghr_dead")).rejects.toMatchObject({
      status: 401,
    } satisfies Partial<GitHubApiError>);
  });
});
