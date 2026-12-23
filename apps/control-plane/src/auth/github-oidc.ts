import { createPublicKey, verify as cryptoVerify, type JsonWebKey, type KeyObject } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import type { RunnerRegistration } from "@agent-actions-console/protocol";
import type { ControlPlaneConfig } from "../config.js";
import { sha256Hex } from "./crypto.js";
import { findAllowedRepository } from "./policy.js";

export class GitHubOidcError extends Error {
  constructor(message: string, readonly code: string = "OIDC_INVALID") {
    super(message);
    this.name = "GitHubOidcError";
  }
}

export interface OidcClaims {
  iss: string;
  aud: string;
  sub: string;
  repository: string;
  repositoryId: number;
  repositoryOwner: string;
  ref: string;
  sha: string;
  workflowRef: string;
  jobWorkflowRef: string;
  eventName: "workflow_dispatch";
  runId: number;
  runAttempt: number;
  jti: string;
  exp: number;
  iat: number;
  nbf: number;
  raw: Record<string, unknown>;
}

interface JwtParts {
  header: Record<string, unknown>;
  payload: Record<string, unknown>;
  signingInput: string;
  signature: Buffer;
}

function decodeJsonPart(part: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(part, "base64url").toString("utf8"));
  } catch {
    throw new GitHubOidcError("OIDC token part is not valid JSON");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new GitHubOidcError("OIDC token part must be a JSON object");
  }
  return parsed as Record<string, unknown>;
}

function parseJwt(token: string): JwtParts {
  if (typeof token !== "string" || token.length < 32 || token.length > 8_192) {
    throw new GitHubOidcError("OIDC token has an invalid length");
  }
  const parts = token.split(".");
  if (parts.length !== 3) throw new GitHubOidcError("OIDC token must have three parts");
  const [headerPart, payloadPart, signaturePart] = parts;
  if (!headerPart || !payloadPart || !signaturePart) {
    throw new GitHubOidcError("OIDC token parts are missing");
  }
  if (!/^[A-Za-z0-9_-]+$/.test(headerPart) || !/^[A-Za-z0-9_-]+$/.test(payloadPart) || !/^[A-Za-z0-9_-]+$/.test(signaturePart)) {
    throw new GitHubOidcError("OIDC token is not base64url encoded");
  }
  return {
    header: decodeJsonPart(headerPart),
    payload: decodeJsonPart(payloadPart),
    signingInput: `${headerPart}.${payloadPart}`,
    signature: Buffer.from(signaturePart, "base64url"),
  };
}

function requiredString(record: Record<string, unknown>, key: string): string {
  const value = record[key];
  if (typeof value !== "string" || value.length === 0 || value.length > 1_024) {
    throw new GitHubOidcError(`OIDC claim ${key} is missing or invalid`);
  }
  return value;
}

function optionalString(record: Record<string, unknown>, key: string): string {
  const value = record[key];
  return typeof value === "string" ? value : "";
}

function requiredNumber(record: Record<string, unknown>, key: string): number {
  const value = record[key];
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && /^\d+$/.test(value)) return Number(value);
  throw new GitHubOidcError(`OIDC claim ${key} is missing or invalid`);
}

function audienceIncludes(aud: unknown, expected: string): boolean {
  if (typeof aud === "string") return aud === expected;
  if (Array.isArray(aud)) return aud.some((item) => item === expected);
  return false;
}

function normalizeClaims(payload: Record<string, unknown>): OidcClaims {
  const issuer = requiredString(payload, "iss");
  const audRaw = payload.aud;
  const aud = typeof audRaw === "string" ? audRaw : Array.isArray(audRaw) ? audRaw.join(",") : "";
  if (aud.length === 0) throw new GitHubOidcError("OIDC claim aud is missing or invalid");
  const repository = requiredString(payload, "repository");
  const repositoryId = requiredNumber(payload, "repository_id");
  if (!Number.isSafeInteger(repositoryId) || repositoryId <= 0) {
    throw new GitHubOidcError("OIDC claim repository_id is invalid");
  }
  const repositoryOwner = requiredString(payload, "repository_owner");
  const ref = requiredString(payload, "ref");
  const sha = requiredString(payload, "sha");
  if (!/^[0-9a-f]{40}$/.test(sha)) throw new GitHubOidcError("OIDC claim sha is invalid");
  const workflowRef = requiredString(payload, "workflow_ref");
  const jobWorkflowRef = optionalString(payload, "job_workflow_ref") || workflowRef;
  const eventName = requiredString(payload, "event_name");
  if (eventName !== "workflow_dispatch") {
    throw new GitHubOidcError("OIDC event_name must be workflow_dispatch");
  }
  const runId = requiredNumber(payload, "run_id");
  const runAttempt = requiredNumber(payload, "run_attempt");
  if (!Number.isSafeInteger(runId) || runId <= 0 || !Number.isSafeInteger(runAttempt) || runAttempt < 1) {
    throw new GitHubOidcError("OIDC run_id/run_attempt is invalid");
  }
  const jti = requiredString(payload, "jti");
  const exp = requiredNumber(payload, "exp");
  const iat = requiredNumber(payload, "iat");
  const nbf = requiredNumber(payload, "nbf");
  return {
    iss: issuer,
    aud,
    sub: requiredString(payload, "sub"),
    repository,
    repositoryId,
    repositoryOwner,
    ref,
    sha,
    workflowRef,
    jobWorkflowRef,
    eventName: "workflow_dispatch",
    runId,
    runAttempt,
    jti,
    exp,
    iat,
    nbf,
    raw: payload,
  };
}

function parseSubjectSegment(segment: string): { name: string; id: number | null } | null {
  if (segment.length === 0) return null;
  const at = segment.lastIndexOf("@");
  if (at === -1) return { name: segment, id: null };
  if (at === 0 || at === segment.length - 1) return null;
  const name = segment.slice(0, at);
  const rawId = segment.slice(at + 1);
  if (!/^\d+$/.test(rawId)) return null;
  const id = Number(rawId);
  if (!Number.isSafeInteger(id) || id <= 0) return null;
  return { name, id };
}

function optionalPositiveIntegerClaim(
  payload: Record<string, unknown>,
  key: string,
): number | null {
  const value = payload[key];
  if (value === undefined || value === null) return null;
  if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) return value;
  if (typeof value === "string" && /^\d+$/.test(value)) {
    const parsed = Number(value);
    if (Number.isSafeInteger(parsed) && parsed > 0) return parsed;
  }
  throw new GitHubOidcError(`OIDC claim ${key} is invalid`);
}

function subjectMatchesRepository(
  subject: string,
  repository: string,
  ref: string,
  repositoryId: number,
  repositoryOwnerId: number | null,
): boolean {
  if (!subject.startsWith("repo:")) return false;
  const rest = subject.slice("repo:".length);
  const delimiter = rest.indexOf(":");
  if (delimiter <= 0) return false;
  const identity = rest.slice(0, delimiter);
  const suffix = rest.slice(delimiter);
  const repoParts = repository.split("/");
  if (repoParts.length !== 2) return false;
  const [expectedOwner, expectedName] = repoParts;
  if (expectedOwner === undefined || expectedName === undefined) return false;
  const slash = identity.indexOf("/");
  if (slash <= 0 || identity.indexOf("/", slash + 1) !== -1) return false;
  const owner = parseSubjectSegment(identity.slice(0, slash));
  const name = parseSubjectSegment(identity.slice(slash + 1));
  if (owner === null || name === null) return false;
  // GitHub uses either legacy `owner/name` or immutable `owner@id/name@id`.
  if ((owner.id === null) !== (name.id === null)) return false;
  if (owner.name.toLowerCase() !== expectedOwner.toLowerCase()) return false;
  if (name.name.toLowerCase() !== expectedName.toLowerCase()) return false;
  if (name.id !== null && name.id !== repositoryId) return false;
  if (owner.id !== null && repositoryOwnerId !== null && owner.id !== repositoryOwnerId) {
    return false;
  }
  return suffix === `:ref:${ref}`;
}

export interface GitHubOidcVerifierOptions {
  audience: string;
  issuer: string;
  jwksUrl: string;
  allowedWorkflowRefs: string[];
  workflowFile: string;
  expectedRepositories: Array<{ owner: string; name: string; id?: number }>;
  fetchImpl?: (input: string, init?: RequestInit) => Promise<Response>;
  now?: () => number;
  clockSkewMs?: number;
  jwksCacheTtlMs?: number;
}

interface CachedJwks {
  keys: Map<string, KeyObject>;
  fetchedAtMs: number;
}

export class GitHubOidcVerifier {
  private readonly fetchImpl: (input: string, init?: RequestInit) => Promise<Response>;
  private readonly now: () => number;
  private readonly clockSkewMs: number;
  private readonly jwksCacheTtlMs: number;
  private jwks: CachedJwks | null = null;
  private inflightJwks: Promise<CachedJwks> | null = null;

  constructor(private readonly options: GitHubOidcVerifierOptions) {
    this.fetchImpl =
      options.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
    this.now = options.now ?? Date.now;
    this.clockSkewMs = options.clockSkewMs ?? 30_000;
    this.jwksCacheTtlMs = options.jwksCacheTtlMs ?? 5 * 60 * 1000;
  }

  async getKey(kid: string, forceRefresh: boolean = false): Promise<KeyObject> {
    const nowMs = this.now();
    if (
      !forceRefresh &&
      this.jwks !== null &&
      nowMs - this.jwks.fetchedAtMs < this.jwksCacheTtlMs
    ) {
      const cached = this.jwks.keys.get(kid);
      if (cached) return cached;
    }
    let pending = this.inflightJwks;
    if (pending === null) {
      pending = this.fetchJwks().finally(() => {
        this.inflightJwks = null;
      });
      this.inflightJwks = pending;
    }
    const fetched = await pending;
    this.jwks = fetched;
    const key = fetched.keys.get(kid);
    if (!key) throw new GitHubOidcError("OIDC signing key id is not present in GitHub JWKS");
    return key;
  }

  private async fetchJwks(): Promise<CachedJwks> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5_000);
    timer.unref?.();
    let response: Response;
    try {
      response = await this.fetchImpl(this.options.jwksUrl, {
        method: "GET",
        headers: { Accept: "application/json", "User-Agent": "agent-actions-console" },
        signal: controller.signal,
      });
    } catch {
      throw new GitHubOidcError("Failed to fetch GitHub JWKS", "OIDC_JWKS_UNAVAILABLE");
    } finally {
      clearTimeout(timer);
    }
    if (!response.ok) {
      throw new GitHubOidcError(`GitHub JWKS request failed with HTTP ${response.status}`, "OIDC_JWKS_UNAVAILABLE");
    }
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      throw new GitHubOidcError("GitHub JWKS response was not valid JSON", "OIDC_JWKS_UNAVAILABLE");
    }
    const keysRaw =
      typeof body === "object" && body !== null && Array.isArray((body as Record<string, unknown>).keys)
        ? ((body as Record<string, unknown>).keys as unknown[])
        : null;
    if (keysRaw === null) {
      throw new GitHubOidcError("GitHub JWKS response had no keys", "OIDC_JWKS_UNAVAILABLE");
    }
    const keys = new Map<string, KeyObject>();
    for (const candidate of keysRaw) {
      if (typeof candidate !== "object" || candidate === null) continue;
      const jwk = candidate as Record<string, unknown>;
      if (jwk.kty !== "RSA" || typeof jwk.kid !== "string" || jwk.kid.length === 0) continue;
      if (typeof jwk.use === "string" && jwk.use !== "sig") continue;
      try {
        const key = createPublicKey({ key: jwk as unknown as JsonWebKey, format: "jwk" });
        keys.set(jwk.kid, key);
      } catch {
        // Skip malformed keys; verification fails closed if no usable key exists.
      }
    }
    return { keys, fetchedAtMs: this.now() };
  }

  private validateClaims(payload: Record<string, unknown>): OidcClaims {
    const nowMs = this.now();
    const claims = normalizeClaims(payload);
    if (claims.iss !== this.options.issuer) {
      throw new GitHubOidcError("OIDC issuer mismatch");
    }
    if (!audienceIncludes(payload.aud, this.options.audience)) {
      throw new GitHubOidcError("OIDC audience mismatch");
    }
    if (nowMs >= claims.exp * 1000) throw new GitHubOidcError("OIDC token is expired");
    if (nowMs + this.clockSkewMs < claims.nbf * 1000) {
      throw new GitHubOidcError("OIDC token is not yet valid");
    }
    if (claims.iat * 1000 > nowMs + this.clockSkewMs + 60_000) {
      throw new GitHubOidcError("OIDC token issued-at is in the future");
    }
    if (!this.options.allowedWorkflowRefs.includes(claims.ref)) {
      throw new GitHubOidcError("OIDC workflow ref is not allowlisted");
    }
    const repoParts = claims.repository.split("/");
    if (repoParts.length !== 2) throw new GitHubOidcError("OIDC repository claim is malformed");
    const [claimOwner, claimName] = repoParts;
    if (claimOwner === undefined || claimName === undefined) {
      throw new GitHubOidcError("OIDC repository claim is malformed");
    }
    const allowed = this.options.expectedRepositories.find(
      (repo) =>
        repo.owner.toLowerCase() === claimOwner.toLowerCase() &&
        repo.name.toLowerCase() === claimName.toLowerCase(),
    );
    if (!allowed) throw new GitHubOidcError("OIDC repository is not allowlisted");
    if (allowed.id !== undefined && allowed.id !== claims.repositoryId) {
      throw new GitHubOidcError("OIDC repository_id does not match allowlist");
    }
    const expectedOwnerInClaim = allowed.owner;
    if (claims.repositoryOwner.toLowerCase() !== expectedOwnerInClaim.toLowerCase()) {
      throw new GitHubOidcError("OIDC repository_owner mismatch");
    }
    if (
      !subjectMatchesRepository(
        claims.sub,
        claims.repository,
        claims.ref,
        claims.repositoryId,
        optionalPositiveIntegerClaim(payload, "repository_owner_id"),
      )
    ) {
      throw new GitHubOidcError("OIDC subject does not match repository");
    }
    const expectedWorkflowRef = `${claims.repository}/${this.options.workflowFile}@${claims.ref}`;
    if (claims.workflowRef.toLowerCase() !== expectedWorkflowRef.toLowerCase()) {
      throw new GitHubOidcError("OIDC workflow_ref does not match the reviewed workflow");
    }
    if (claims.jobWorkflowRef.toLowerCase() !== expectedWorkflowRef.toLowerCase()) {
      throw new GitHubOidcError("OIDC job_workflow_ref does not match the reviewed workflow");
    }
    return claims;
  }

  async verify(token: string): Promise<OidcClaims> {
    const parsed = parseJwt(token);
    if (parsed.header.alg !== "RS256") {
      throw new GitHubOidcError("OIDC token must use RS256");
    }
    const kid = parsed.header.kid;
    if (typeof kid !== "string" || kid.length === 0) {
      throw new GitHubOidcError("OIDC token header is missing kid");
    }
    let key = await this.getKey(kid, false);
    let verified = cryptoVerify("RSA-SHA256", Buffer.from(parsed.signingInput), key, parsed.signature);
    if (!verified) {
      key = await this.getKey(kid, true);
      verified = cryptoVerify("RSA-SHA256", Buffer.from(parsed.signingInput), key, parsed.signature);
    }
    if (!verified) throw new GitHubOidcError("OIDC token signature is invalid");
    return this.validateClaims(parsed.payload);
  }
}

export function validateOidcRegistration(
  config: ControlPlaneConfig,
  claims: OidcClaims,
  registration: RunnerRegistration,
): void {
  if (config.githubOidc === undefined) {
    throw new GitHubOidcError("OIDC authentication is not configured");
  }
  const allowed = findAllowedRepository(config, registration.repository.owner, registration.repository.name);
  if (!allowed) throw new GitHubOidcError("Registration repository is not allowlisted");
  if (allowed.id !== undefined && allowed.id !== registration.repository.id) {
    throw new GitHubOidcError("Registration repository id does not match allowlist");
  }
  const workflowRepository = config.githubWorkflowRepository;
  if (workflowRepository === undefined) {
    throw new GitHubOidcError("Trusted workflow repository is not configured");
  }
  if (
    claims.repository.toLowerCase() !==
      `${workflowRepository.owner}/${workflowRepository.name}`.toLowerCase() ||
    claims.repositoryId !== workflowRepository.id ||
    claims.repositoryOwner.toLowerCase() !== workflowRepository.owner.toLowerCase()
  ) {
    throw new GitHubOidcError("OIDC repository does not match the trusted workflow repository");
  }
  if (claims.runId !== registration.githubRunId) {
    throw new GitHubOidcError("OIDC run_id does not match registration");
  }
  if (claims.runAttempt !== registration.githubRunAttempt) {
    throw new GitHubOidcError("OIDC run_attempt does not match registration");
  }
  if (registration.workflowRef === undefined || registration.workflowRef !== claims.ref) {
    throw new GitHubOidcError("Registration workflowRef does not match OIDC ref");
  }
  if (registration.workflowSha === undefined || registration.workflowSha !== claims.sha) {
    throw new GitHubOidcError("Registration workflowSha does not match OIDC sha");
  }
  if (!config.githubOidc.allowedWorkflowRefs.includes(claims.ref)) {
    throw new GitHubOidcError("OIDC ref is not allowlisted");
  }
  const expectedWorkflowRef = `${claims.repository}/${config.githubOidc.workflowFile}@${claims.ref}`;
  if (
    claims.workflowRef.toLowerCase() !== expectedWorkflowRef.toLowerCase() ||
    claims.jobWorkflowRef.toLowerCase() !== expectedWorkflowRef.toLowerCase()
  ) {
    throw new GitHubOidcError("OIDC workflow identity is not the reviewed workflow");
  }
}

export class OidcReplayRepository {
  constructor(private readonly pool: Pool) {}

  /**
   * Records a consumed OIDC token once. Returns false when the jti/token was
   * already exchanged (replay). Must run inside the registration transaction.
   */
  async consume(
    client: PoolClient,
    claims: OidcClaims,
    token: string,
    nowMs: number = Date.now(),
  ): Promise<boolean> {
    const jtiHash = sha256Hex(`jti:${claims.jti}`);
    const tokenHash = sha256Hex(`token:${token}`);
    const expiresAt = new Date(Math.max(nowMs, claims.exp * 1000)).toISOString();
    const result = await client.query<{ jti_hash: string }>(
      `INSERT INTO oidc_replays (jti_hash, token_hash, expires_at)
       VALUES ($1, $2, $3)
       ON CONFLICT DO NOTHING
       RETURNING jti_hash`,
      [jtiHash, tokenHash, expiresAt],
    );
    return (result.rowCount ?? 0) === 1;
  }

  async pruneExpired(nowMs: number = Date.now()): Promise<number> {
    const result = await this.pool.query("DELETE FROM oidc_replays WHERE expires_at < $1", [
      new Date(nowMs).toISOString(),
    ]);
    return result.rowCount ?? 0;
  }
}
