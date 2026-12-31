import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import type { ControlPlaneConfig } from "../config.js";
import { GitHubApiError, type GitHubClient } from "./github-api.js";
import { decryptSecret, encryptSecret, hashSecret, randomToken, sha256Hex } from "./crypto.js";
import { findAllowedRepository, roleFromGitHubPermission, type Role } from "./policy.js";

export const OPERATOR_SESSION_COOKIE = "aac_operator_session";
export const OAUTH_STATE_COOKIE = "aac_oauth_state";
export const OPERATOR_SESSION_PREFIX = "aac_os_";
export const DEFAULT_OAUTH_REFRESH_LEEWAY_MS = 5 * 60 * 1000;

export class OperatorSessionExpiredError extends Error {
  constructor(message: string = "Operator session has expired") {
    super(message);
    this.name = "OperatorSessionExpiredError";
  }
}

export interface OperatorSessionRecord {
  id: string;
  githubUserId: number;
  githubLogin: string;
  oauthAccessToken: string;
  oauthRefreshToken: string | null;
  oauthExpiresAt: string | null;
  createdAt: string;
  expiresAt: string;
  revokedAt: string | null;
}

interface OperatorSessionRow {
  id: string;
  github_user_id: string | number;
  github_login: string;
  oauth_token_encrypted: string;
  oauth_refresh_token_encrypted: string | null;
  oauth_expires_at: Date | string | null;
  created_at: Date | string;
  expires_at: Date | string;
  revoked_at: Date | string | null;
}

function iso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

export class OperatorSessionStore {
  constructor(
    private readonly pool: Pool,
    private readonly config: ControlPlaneConfig,
  ) {}

  private hashSessionToken(token: string): string {
    return hashSecret(this.config.sessionSecret, `operator-session:v1:${token}`);
  }

  private hashState(value: string): string {
    return hashSecret(this.config.sessionSecret, `oauth-state:v1:${value}`);
  }

  isOperatorSessionToken(token: string): boolean {
    return token.startsWith(OPERATOR_SESSION_PREFIX);
  }

  async createSession(input: {
    githubUserId: number;
    githubLogin: string;
    oauthAccessToken: string;
    oauthRefreshToken?: string | null;
    oauthExpiresInSeconds?: number | null;
    rotatedFrom?: string | null;
    nowMs?: number;
  }): Promise<{ id: string; token: string; expiresAt: string; oauthExpiresAt: string | null }> {
    const id = randomUUID();
    const token = `${OPERATOR_SESSION_PREFIX}${randomToken(32)}`;
    const nowMs = input.nowMs ?? Date.now();
    const refreshToken =
      typeof input.oauthRefreshToken === "string" && input.oauthRefreshToken.length > 0
        ? input.oauthRefreshToken
        : null;
    const oauthExpiresAtMs =
      typeof input.oauthExpiresInSeconds === "number" &&
      Number.isFinite(input.oauthExpiresInSeconds) &&
      input.oauthExpiresInSeconds > 0
        ? nowMs + Math.floor(input.oauthExpiresInSeconds) * 1000
        : null;
    const oauthExpiresAt = oauthExpiresAtMs !== null ? new Date(oauthExpiresAtMs).toISOString() : null;
    // When GitHub issues an expiring token without a refresh token, cap the
    // operator session TTL so it never outlives the underlying OAuth token.
    const defaultExpiresAtMs = nowMs + this.config.sessionTtlMs;
    const effectiveExpiresAtMs =
      oauthExpiresAtMs !== null && refreshToken === null
        ? Math.min(defaultExpiresAtMs, oauthExpiresAtMs)
        : defaultExpiresAtMs;
    const expiresAt = new Date(effectiveExpiresAtMs).toISOString();
    const encrypted = encryptSecret(input.oauthAccessToken, this.config.sessionSecret);
    const encryptedRefresh =
      refreshToken !== null ? encryptSecret(refreshToken, this.config.sessionSecret) : null;
    await this.pool.query(
      `INSERT INTO operator_sessions
         (id, token_hash, github_user_id, github_login, oauth_token_encrypted,
          oauth_refresh_token_encrypted, oauth_expires_at, expires_at, rotated_from)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [
        id,
        this.hashSessionToken(token),
        input.githubUserId,
        input.githubLogin,
        encrypted,
        encryptedRefresh,
        oauthExpiresAt,
        expiresAt,
        input.rotatedFrom ?? null,
      ],
    );
    return { id, token, expiresAt, oauthExpiresAt };
  }

  async updateOAuthTokens(
    id: string,
    input: {
      oauthAccessToken: string;
      oauthRefreshToken?: string | null;
      oauthExpiresInSeconds?: number | null;
      nowMs?: number;
    },
  ): Promise<{ oauthExpiresAt: string | null }> {
    const nowMs = input.nowMs ?? Date.now();
    const encryptedAccess = encryptSecret(input.oauthAccessToken, this.config.sessionSecret);
    const refreshToken =
      typeof input.oauthRefreshToken === "string" && input.oauthRefreshToken.length > 0
        ? input.oauthRefreshToken
        : null;
    const encryptedRefresh =
      refreshToken !== null ? encryptSecret(refreshToken, this.config.sessionSecret) : null;
    const oauthExpiresAt =
      typeof input.oauthExpiresInSeconds === "number" &&
      Number.isFinite(input.oauthExpiresInSeconds) &&
      input.oauthExpiresInSeconds > 0
        ? new Date(nowMs + Math.floor(input.oauthExpiresInSeconds) * 1000).toISOString()
        : null;
    await this.pool.query(
      `UPDATE operator_sessions
       SET oauth_token_encrypted = $2,
           oauth_refresh_token_encrypted = COALESCE($3, oauth_refresh_token_encrypted),
           oauth_expires_at = $4
       WHERE id = $1 AND revoked_at IS NULL`,
      [id, encryptedAccess, encryptedRefresh, oauthExpiresAt],
    );
    return { oauthExpiresAt };
  }

  private mapRow(row: OperatorSessionRow): OperatorSessionRecord | null {
    const oauthAccessToken = decryptSecret(row.oauth_token_encrypted, this.config.sessionSecret);
    if (oauthAccessToken === null) return null;
    const oauthRefreshToken =
      row.oauth_refresh_token_encrypted !== null && row.oauth_refresh_token_encrypted !== undefined
        ? decryptSecret(row.oauth_refresh_token_encrypted, this.config.sessionSecret)
        : null;
    return {
      id: row.id,
      githubUserId: Number(row.github_user_id),
      githubLogin: row.github_login,
      oauthAccessToken,
      oauthRefreshToken,
      oauthExpiresAt:
        row.oauth_expires_at !== null && row.oauth_expires_at !== undefined
          ? iso(row.oauth_expires_at)
          : null,
      createdAt: iso(row.created_at),
      expiresAt: iso(row.expires_at),
      revokedAt: row.revoked_at === null ? null : iso(row.revoked_at),
    };
  }

  async findValidByToken(token: string, nowMs: number = Date.now()): Promise<OperatorSessionRecord | null> {
    if (!this.isOperatorSessionToken(token)) return null;
    const result = await this.pool.query<OperatorSessionRow>(
      `SELECT * FROM operator_sessions
       WHERE token_hash = $1 AND revoked_at IS NULL AND expires_at > $2`,
      [this.hashSessionToken(token), new Date(nowMs).toISOString()],
    );
    const row = result.rows[0];
    return row ? this.mapRow(row) : null;
  }

  async findValidById(id: string, nowMs: number = Date.now()): Promise<OperatorSessionRecord | null> {
    const result = await this.pool.query<OperatorSessionRow>(
      `SELECT * FROM operator_sessions
       WHERE id = $1 AND revoked_at IS NULL AND expires_at > $2`,
      [id, new Date(nowMs).toISOString()],
    );
    const row = result.rows[0];
    return row ? this.mapRow(row) : null;
  }

  async touch(id: string): Promise<void> {
    await this.pool
      .query("UPDATE operator_sessions SET last_seen_at = now() WHERE id = $1", [id])
      .catch(() => undefined);
  }

  async revokeById(id: string): Promise<void> {
    await this.pool.query(
      `UPDATE operator_sessions SET revoked_at = COALESCE(revoked_at, now()) WHERE id = $1`,
      [id],
    );
  }

  async revokeByToken(token: string): Promise<void> {
    if (!this.isOperatorSessionToken(token)) return;
    await this.pool.query(
      `UPDATE operator_sessions SET revoked_at = COALESCE(revoked_at, now())
       WHERE token_hash = $1`,
      [this.hashSessionToken(token)],
    );
  }

  async createOAuthState(): Promise<{ state: string; nonceCookie: string; expiresAt: string }> {
    const state = randomToken(32);
    const nonceCookie = randomToken(32);
    const expiresAt = new Date(Date.now() + this.config.oauthStateTtlMs).toISOString();
    await this.pool.query(
      `INSERT INTO oauth_states (state_hash, nonce_cookie_hash, expires_at)
       VALUES ($1,$2,$3)`,
      [this.hashState(`state:${state}`), this.hashState(`nonce:${nonceCookie}`), expiresAt],
    );
    return { state, nonceCookie, expiresAt };
  }

  async consumeOAuthState(state: string, nonceCookie: string): Promise<boolean> {
    if (state.length < 16 || state.length > 256 || nonceCookie.length < 16 || nonceCookie.length > 256) {
      return false;
    }
    const result = await this.pool.query<{ state_hash: string }>(
      `UPDATE oauth_states SET consumed_at = now()
       WHERE state_hash = $1 AND nonce_cookie_hash = $2
         AND consumed_at IS NULL AND expires_at > now()
       RETURNING state_hash`,
      [this.hashState(`state:${state}`), this.hashState(`nonce:${nonceCookie}`)],
    );
    return (result.rowCount ?? 0) === 1;
  }

  async pruneExpired(nowMs: number = Date.now()): Promise<number> {
    const nowIso = new Date(nowMs).toISOString();
    const sessions = await this.pool.query(
      "DELETE FROM operator_sessions WHERE expires_at < $1",
      [nowIso],
    );
    const states = await this.pool.query("DELETE FROM oauth_states WHERE expires_at < $1", [nowIso]);
    return (sessions.rowCount ?? 0) + (states.rowCount ?? 0);
  }
}

export interface OperatorActor {
  type: "operator" | "dev-token";
  sessionId: string;
  userId: string;
  login: string;
}

interface CacheEntry {
  role: Role | null;
  expiresAtMs: number;
}

function isTransientGitHubPermissionError(error: unknown): boolean {
  if (error instanceof GitHubApiError) {
    return error.status === 0 || error.status === 429 || error.status >= 500;
  }
  return true;
}

function sleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

export class PermissionService {
  private readonly cache = new Map<string, CacheEntry>();
  private readonly inFlight = new Map<string, Promise<Role | null>>();
  private readonly refreshInFlight = new Map<string, Promise<OperatorSessionRecord>>();
  private readonly retryDelayMs: number;
  private readonly oauthRefreshLeewayMs: number;

  constructor(
    private readonly config: ControlPlaneConfig,
    private readonly github: GitHubClient,
    private readonly sessions: OperatorSessionStore,
    private readonly now: () => number = Date.now,
    options: { retryDelayMs?: number; oauthRefreshLeewayMs?: number } = {},
  ) {
    this.retryDelayMs = options.retryDelayMs ?? 250;
    this.oauthRefreshLeewayMs = options.oauthRefreshLeewayMs ?? DEFAULT_OAUTH_REFRESH_LEEWAY_MS;
  }

  clearCache(): void {
    this.cache.clear();
  }

  clearSessionCache(sessionId: string): void {
    const prefix = `${sessionId}:`;
    for (const key of this.cache.keys()) {
      if (key.startsWith(prefix)) this.cache.delete(key);
    }
  }

  private async expireSession(sessionId: string, reason: string): Promise<never> {
    await this.sessions.revokeById(sessionId);
    this.clearSessionCache(sessionId);
    throw new OperatorSessionExpiredError(reason);
  }

  private async refreshSessionOAuthToken(
    session: OperatorSessionRecord,
  ): Promise<OperatorSessionRecord> {
    const existing = this.refreshInFlight.get(session.id);
    if (existing !== undefined) return existing;

    const refresh = (async (): Promise<OperatorSessionRecord> => {
      if (session.oauthRefreshToken === null) {
        return this.expireSession(session.id, "GitHub OAuth token expired without refresh token");
      }
      let tokens;
      try {
        tokens = await this.github.refreshOAuthToken(session.oauthRefreshToken);
      } catch (error) {
        if (isTransientGitHubPermissionError(error)) {
          throw error;
        }
        return this.expireSession(session.id, "GitHub OAuth token refresh failed");
      }
      const updated = await this.sessions.updateOAuthTokens(session.id, {
        oauthAccessToken: tokens.accessToken,
        oauthRefreshToken: tokens.refreshToken,
        oauthExpiresInSeconds: tokens.expiresInSeconds,
        nowMs: this.now(),
      });
      return {
        ...session,
        oauthAccessToken: tokens.accessToken,
        oauthRefreshToken: tokens.refreshToken ?? session.oauthRefreshToken,
        oauthExpiresAt: updated.oauthExpiresAt,
      };
    })().finally(() => {
      if (this.refreshInFlight.get(session.id) === refresh) {
        this.refreshInFlight.delete(session.id);
      }
    });

    this.refreshInFlight.set(session.id, refresh);
    return refresh;
  }

  private cacheKey(actor: OperatorActor, owner: string, name: string): string {
    return `${actor.sessionId}:${actor.userId}:${owner.toLowerCase()}/${name.toLowerCase()}`;
  }

  private pruneCache(nowMs: number): void {
    for (const [key, entry] of this.cache) {
      if (entry.expiresAtMs <= nowMs) this.cache.delete(key);
    }
    while (this.cache.size > 10_000) {
      const oldest = this.cache.keys().next();
      if (oldest.done) break;
      this.cache.delete(oldest.value);
    }
  }

  async getRole(
    actor: OperatorActor,
    repository: { owner: string; name: string; id?: number },
  ): Promise<Role | null> {
    if (actor.type === "dev-token") {
      return this.config.production ? null : "admin";
    }
    const allowed = findAllowedRepository(this.config, repository.owner, repository.name);
    if (allowed === null) return null;
    if (
      allowed.id !== undefined &&
      repository.id !== undefined &&
      allowed.id !== repository.id
    ) {
      return null;
    }
    const nowMs = this.now();
    this.pruneCache(nowMs);
    const key = this.cacheKey(actor, allowed.owner, allowed.name);
    const cached = this.cache.get(key);
    if (cached !== undefined && cached.expiresAtMs > nowMs) return cached.role;

    const existing = this.inFlight.get(key);
    if (existing !== undefined) return existing;

    const refresh = this.refreshRole(actor, allowed, repository.id, key).finally(() => {
      if (this.inFlight.get(key) === refresh) this.inFlight.delete(key);
    });
    this.inFlight.set(key, refresh);
    return refresh;
  }

  private async fetchRepositoryAccessWithRetry(
    accessToken: string,
    owner: string,
    name: string,
    login: string,
  ) {
    try {
      return await this.github.getRepositoryAccess(accessToken, owner, name, login);
    } catch (firstError) {
      if (!isTransientGitHubPermissionError(firstError)) throw firstError;
      await sleep(this.retryDelayMs);
      return await this.github.getRepositoryAccess(accessToken, owner, name, login);
    }
  }

  private async refreshRole(
    actor: OperatorActor,
    allowed: { owner: string; name: string; id?: number },
    requestedRepositoryId: number | undefined,
    key: string,
  ): Promise<Role | null> {
    const nowMs = this.now();
    let role: Role | null = null;
    let transientError = false;
    try {
      let session = await this.sessions.findValidById(actor.sessionId, nowMs);
      if (session === null) {
        this.clearSessionCache(actor.sessionId);
        throw new OperatorSessionExpiredError("Operator session is expired or revoked");
      }
      if (session.githubLogin.toLowerCase() === actor.login.toLowerCase()) {
        let refreshedThisCall = false;
        const oauthExpiresAtMs =
          session.oauthExpiresAt !== null ? Date.parse(session.oauthExpiresAt) : null;
        if (
          oauthExpiresAtMs !== null &&
          !Number.isNaN(oauthExpiresAtMs) &&
          oauthExpiresAtMs - this.oauthRefreshLeewayMs <= nowMs
        ) {
          if (session.oauthRefreshToken !== null) {
            try {
              session = await this.refreshSessionOAuthToken(session);
              refreshedThisCall = true;
            } catch (refreshError) {
              if (refreshError instanceof OperatorSessionExpiredError) throw refreshError;
              // If refresh failed transiently and the current token hasn't expired yet,
              // try the current token; otherwise propagate transient failure without revoking.
              if (oauthExpiresAtMs <= nowMs) throw refreshError;
            }
          } else if (oauthExpiresAtMs <= nowMs) {
            return await this.expireSession(
              session.id,
              "GitHub OAuth token expired without refresh token",
            );
          }
        }

        let access;
        try {
          access = await this.fetchRepositoryAccessWithRetry(
            session.oauthAccessToken,
            allowed.owner,
            allowed.name,
            session.githubLogin,
          );
        } catch (accessError) {
          if (accessError instanceof GitHubApiError && accessError.status === 401) {
            if (!refreshedThisCall && session.oauthRefreshToken !== null) {
              session = await this.refreshSessionOAuthToken(session);
              refreshedThisCall = true;
              try {
                access = await this.fetchRepositoryAccessWithRetry(
                  session.oauthAccessToken,
                  allowed.owner,
                  allowed.name,
                  session.githubLogin,
                );
              } catch (retryError) {
                if (retryError instanceof GitHubApiError && retryError.status === 401) {
                  return await this.expireSession(
                    session.id,
                    "GitHub OAuth token rejected after refresh",
                  );
                }
                throw retryError;
              }
            } else {
              return await this.expireSession(
                session.id,
                "GitHub OAuth token is expired or invalid",
              );
            }
          } else {
            throw accessError;
          }
        }

        if (
          access.permission !== "none" &&
          (allowed.id === undefined ||
            access.repositoryId === null ||
            access.repositoryId === allowed.id) &&
          (requestedRepositoryId === undefined ||
            access.repositoryId === null ||
            access.repositoryId === requestedRepositoryId)
        ) {
          role = roleFromGitHubPermission(access.permission, session.githubLogin, this.config);
        }
      }
    } catch (error) {
      if (error instanceof OperatorSessionExpiredError) throw error;
      role = null;
      transientError = isTransientGitHubPermissionError(error);
    }
    if (!transientError) {
      const resolvedAt = this.now();
      const expires =
        resolvedAt +
        (role === null
          ? Math.min(this.config.permissionCacheTtlMs, 10_000)
          : this.config.permissionCacheTtlMs);
      this.cache.set(key, { role, expiresAtMs: expires });
    }
    return role;
  }

}

function buildOpaqueCookie(
  name: string,
  value: string,
  options: { secure: boolean; maxAgeSeconds: number; sameSite: "Strict" | "Lax"; path?: string },
): string {
  const parts = [
    `${name}=${encodeURIComponent(value)}`,
    "HttpOnly",
    `SameSite=${options.sameSite}`,
    `Path=${options.path ?? "/"}`,
    `Max-Age=${options.maxAgeSeconds}`,
  ];
  if (options.secure) parts.push("Secure");
  return parts.join("; ");
}

export function buildOperatorSessionCookie(
  token: string,
  options: { secure: boolean; maxAgeSeconds: number },
): string {
  return buildOpaqueCookie(OPERATOR_SESSION_COOKIE, token, {
    secure: options.secure,
    maxAgeSeconds: options.maxAgeSeconds,
    sameSite: "Strict",
  });
}

export function buildClearOperatorSessionCookie(options: { secure: boolean }): string {
  return buildOpaqueCookie(OPERATOR_SESSION_COOKIE, "", {
    secure: options.secure,
    maxAgeSeconds: 0,
    sameSite: "Strict",
  });
}

export function buildOAuthStateCookie(
  nonce: string,
  options: { secure: boolean; maxAgeSeconds: number },
): string {
  return buildOpaqueCookie(OAUTH_STATE_COOKIE, nonce, {
    secure: options.secure,
    maxAgeSeconds: options.maxAgeSeconds,
    sameSite: "Lax",
    path: "/api/auth/github",
  });
}

export function buildClearOAuthStateCookie(options: { secure: boolean }): string {
  return buildOpaqueCookie(OAUTH_STATE_COOKIE, "", {
    secure: options.secure,
    maxAgeSeconds: 0,
    sameSite: "Lax",
    path: "/api/auth/github",
  });
}

export function githubLoginHash(login: string): string {
  return sha256Hex(`github-login:${login.toLowerCase()}`);
}
