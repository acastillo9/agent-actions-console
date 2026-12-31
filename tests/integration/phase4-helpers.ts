import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import WebSocket from "ws";
import {
  PROTOCOL_VERSION,
  type BridgeEvent,
  type ControlToRunnerFrame,
  type EventPayloads,
  type EventType,
  type RunnerRegistration,
  type RunnerToControlFrame,
} from "@agent-actions-console/protocol";
import {
  ControlPlaneServer,
  createControlPlaneConfig,
  type ControlPlaneConfig,
  type ControlPlaneConfigInput,
  type OperatorActor,
} from "@agent-actions-console/control-plane";
import { FakeGitHubServer, type FakeOAuthUser } from "../../tests/fixtures/fake-github.js";
import {
  baseOidcClaims,
  generateTestRsaKeyPair,
  signRs256Jwt,
} from "../../apps/control-plane/test/security/fixtures.js";
import { createTestDatabase, type TestDatabase } from "../../apps/control-plane/test/db-helper.js";

export const DEV_OPERATOR_TOKEN = "operator-token-0123456789abcdef";
export const DEV_RUNNER_TOKEN = "runner-token-0123456789abcdefghij";

export function waitForCondition(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 5_000,
  label = "condition",
): Promise<void> {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const tick = async (): Promise<void> => {
      try {
        if (await predicate()) {
          resolve();
          return;
        }
      } catch (error) {
        reject(error);
        return;
      }
      if (Date.now() - start > timeoutMs) {
        reject(new Error(`Timed out waiting for ${label}`));
        return;
      }
      setTimeout(() => void tick(), 10);
    };
    void tick();
  });
}

function rawDataToString(data: WebSocket.RawData): string {
  if (typeof data === "string") return data;
  if (Buffer.isBuffer(data)) return data.toString("utf8");
  if (Array.isArray(data)) return Buffer.concat(data).toString("utf8");
  return Buffer.from(data as ArrayBuffer).toString("utf8");
}

interface Waiter<T> {
  predicate: (value: T) => boolean;
  resolve: (value: T) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  origin?: string;
}

export class CollectingSocket<T> {
  readonly values: T[] = [];
  readonly rawValues: string[] = [];
  readonly ws: WebSocket;
  private readonly waiters = new Set<Waiter<T>>();
  private readonly closeWaiters: Array<(code: number, reason: string) => void> = [];
  private closeInfo: { code: number; reason: string } | null = null;
  readonly closed: Promise<{ code: number; reason: string }>;

  constructor(ws: WebSocket) {
    this.ws = ws;
    this.closed = new Promise((resolve) => {
      ws.on("close", (code, reason) => {
        const info = { code, reason: reason.toString() };
        this.closeInfo = info;
        resolve(info);
        for (const waiter of this.waiters) {
          clearTimeout(waiter.timer);
          waiter.reject(new Error(`socket closed (${code}) while waiting ${waiter.origin ?? ""}`));
        }
        this.waiters.clear();
        for (const resolveClose of this.closeWaiters) resolveClose(info.code, info.reason);
        this.closeWaiters.length = 0;
      });
    });
    ws.on("message", (data) => {
      const text = rawDataToString(data);
      this.rawValues.push(text);
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        return;
      }
      this.pushValue(parsed as T);
    });
    ws.on("error", () => undefined);
  }

  private pushValue(value: T): void {
    this.values.push(value);
    for (const waiter of [...this.waiters]) {
      if (waiter.predicate(value)) {
        clearTimeout(waiter.timer);
        this.waiters.delete(waiter);
        waiter.resolve(value);
      }
    }
  }

  get isOpen(): boolean {
    return this.ws.readyState === WebSocket.OPEN;
  }

  sendJson(value: unknown): void {
    this.ws.send(JSON.stringify(value));
  }

  sendRaw(value: string): void {
    this.ws.send(value);
  }

  waitFor(predicate: (value: T) => boolean, timeoutMs = 4_000, from = 0): Promise<T> {
    const existing = this.values.slice(from).find(predicate);
    if (existing !== undefined) return Promise.resolve(existing);
    const origin = new Error("waitFor origin").stack;
    return new Promise<T>((resolve, reject) => {
      const waiter: Waiter<T> = {
        predicate,
        resolve,
        reject,
        origin,
        timer: setTimeout(() => {
          this.waiters.delete(waiter);
          reject(new Error(`Timed out waiting for socket frame ${origin ?? ""}`));
        }, timeoutMs),
      };
      this.waiters.add(waiter);
    });
  }

  waitClose(timeoutMs = 4_000): Promise<{ code: number; reason: string }> {
    if (this.closeInfo) return Promise.resolve(this.closeInfo);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Socket did not close")), timeoutMs);
      this.closeWaiters.push((code, reason) => {
        clearTimeout(timer);
        resolve({ code, reason });
      });
    });
  }

  async close(): Promise<void> {
    if (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING) {
      this.ws.close(1000, "test complete");
    }
    await Promise.race([this.closed, new Promise<void>((resolve) => setTimeout(resolve, 300))]);
  }
}

export function openSocket<T = unknown>(
  url: string,
  headers: Record<string, string>,
  options: { autoPong?: boolean } = {},
): Promise<{ ws: WebSocket; socket: CollectingSocket<T>; responseStatus: number | null }> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, {
      headers,
      ...(options.autoPong !== undefined ? { autoPong: options.autoPong } : {}),
    });
    // Attach message/close listeners before "open" resolves so immediate
    // server-pushed frames (such as operator connection_state) are never missed.
    const socket = new CollectingSocket<T>(ws);
    let settled = false;
    ws.once("open", () => {
      if (settled) return;
      settled = true;
      resolve({ ws, socket, responseStatus: 101 });
    });
    ws.once("unexpected-response", (_request, response) => {
      if (settled) return;
      settled = true;
      const status = response.statusCode ?? 0;
      response.resume();
      ws.terminate();
      resolve({ ws, socket, responseStatus: status });
    });
    ws.once("error", (error) => {
      if (settled) return;
      settled = true;
      reject(error);
    });
  });
}

export interface FetchJsonResult<T> {
  status: number;
  body: T;
  response: Response;
  text: string;
  setCookies: string[];
  location: string | null;
}

export async function fetchJson<T = unknown>(
  url: string,
  init: RequestInit = {},
): Promise<FetchJsonResult<T>> {
  const response = await fetch(url, { redirect: "manual", ...init });
  const text = await response.text();
  let body: T;
  try {
    body = JSON.parse(text) as T;
  } catch {
    body = text as unknown as T;
  }
  const headers = response.headers as Headers & { getSetCookie?: () => string[] };
  const setCookies =
    typeof headers.getSetCookie === "function"
      ? headers.getSetCookie()
      : response.headers.get("set-cookie") !== null
        ? [response.headers.get("set-cookie") as string]
        : [];
  return {
    status: response.status,
    body,
    response,
    text,
    setCookies,
    location: response.headers.get("location"),
  };
}

export function cookieValue(setCookies: string[], name: string): string | null {
  for (const cookie of setCookies) {
    const first = cookie.split(";")[0]?.trim() ?? "";
    if (first.startsWith(`${name}=`)) return first;
  }
  return null;
}

export interface OAuthStartResult {
  status: number;
  state: string;
  stateCookie: string;
  authorizeLocation: string;
  authorizeUrl: URL;
}

export async function beginOAuth(controlPlaneUrl: string): Promise<OAuthStartResult> {
  const result = await fetchJson<Record<string, unknown>>(
    `${controlPlaneUrl}/api/auth/github/start`,
  );
  const stateCookie = cookieValue(result.setCookies, "aac_oauth_state") ?? "";
  const authorizeLocation = result.location ?? "";
  const authorizeUrl = new URL(authorizeLocation);
  return {
    status: result.status,
    state: authorizeUrl.searchParams.get("state") ?? "",
    stateCookie,
    authorizeLocation,
    authorizeUrl,
  };
}

export interface OAuthCompleteResult {
  status: number;
  sessionCookie: string | null;
  setCookies: string[];
  location: string | null;
  body: unknown;
}

export async function completeOAuth(
  controlPlaneUrl: string,
  input: {
    code: string;
    state: string;
    stateCookie: string | undefined;
    extraHeaders?: Record<string, string>;
  },
): Promise<OAuthCompleteResult> {
  const url = new URL(`${controlPlaneUrl}/api/auth/github/callback`);
  url.searchParams.set("code", input.code);
  url.searchParams.set("state", input.state);
  const headers: Record<string, string> = { ...(input.extraHeaders ?? {}) };
  if (input.stateCookie !== undefined && input.stateCookie.length > 0) {
    headers.Cookie = [headers.Cookie, input.stateCookie].filter(Boolean).join("; ");
  }
  const result = await fetchJson<unknown>(url.toString(), { headers });
  return {
    status: result.status,
    sessionCookie: cookieValue(result.setCookies, "aac_operator_session"),
    setCookies: result.setCookies,
    location: result.location,
    body: result.body,
  };
}

export async function loginViaGitHub(
  controlPlaneUrl: string,
  code: string,
): Promise<{ sessionCookie: string; start: OAuthStartResult; complete: OAuthCompleteResult }> {
  const start = await beginOAuth(controlPlaneUrl);
  if (start.status !== 302 || start.stateCookie.length === 0) {
    throw new Error(`OAuth start failed with HTTP ${start.status}`);
  }
  const complete = await completeOAuth(controlPlaneUrl, {
    code,
    state: start.state,
    stateCookie: start.stateCookie,
  });
  if (complete.status !== 302 || complete.sessionCookie === null) {
    throw new Error(`OAuth callback failed with HTTP ${complete.status}`);
  }
  return { sessionCookie: complete.sessionCookie, start, complete };
}

export function makeEvent<T extends EventType>(
  runId: string,
  sequence: number,
  type: T,
  payload: EventPayloads[T],
): Extract<BridgeEvent, { type: T }> {
  return {
    protocolVersion: PROTOCOL_VERSION,
    runId,
    sequence,
    timestamp: new Date(1_700_000_000_000 + sequence * 1000).toISOString(),
    type,
    payload,
  } as Extract<BridgeEvent, { type: T }>;
}

export class RunnerCollectingSocket extends CollectingSocket<ControlToRunnerFrame> {
  runId = "";
  nextSequence = 1;

  sendRegistration(registration: RunnerRegistration): void {
    this.sendJson({
      protocolVersion: PROTOCOL_VERSION,
      type: "runner_register",
      registration,
    } satisfies RunnerToControlFrame);
  }

  async register(registration: RunnerRegistration): Promise<ControlToRunnerFrame> {
    this.sendRegistration(registration);
    const frame = await this.waitFor(
      (candidate) =>
        candidate.type === "runner_registered" || candidate.type === "runner_error",
    );
    if (frame.type === "runner_registered") this.runId = frame.runId;
    return frame;
  }

  async sendEvent(event: BridgeEvent): Promise<void> {
    this.sendJson({
      protocolVersion: PROTOCOL_VERSION,
      type: "runner_event",
      event,
    } satisfies RunnerToControlFrame);
    await this.waitFor(
      (frame) => frame.type === "runner_event_ack" && frame.sequence === event.sequence,
      5_000,
    );
  }

  async sendEventExpectError(event: BridgeEvent): Promise<ControlToRunnerFrame> {
    this.sendJson({
      protocolVersion: PROTOCOL_VERSION,
      type: "runner_event",
      event,
    } satisfies RunnerToControlFrame);
    return this.waitFor(
      (frame) => frame.type === "runner_error",
      5_000,
    );
  }
}

export async function openRunnerSocket(
  runnerWsUrl: string,
  authorizationToken: string,
  headers: Record<string, string> = {},
): Promise<RunnerCollectingSocket> {
  const opened = await openSocket(runnerWsUrl, {
    Authorization: `Bearer ${authorizationToken}`,
    ...headers,
  });
  if (opened.responseStatus !== 101) {
    throw new Error(`Runner handshake rejected with HTTP ${opened.responseStatus}`);
  }
  return new RunnerCollectingSocket(opened.ws);
}

export interface ProductionHarnessOptions {
  now?: () => number;
  configOverrides?: Partial<ControlPlaneConfigInput>;
  codes?: Record<string, { accessToken: string; user: FakeOAuthUser }>;
}

export interface ProductionHarness {
  db: TestDatabase;
  server: ControlPlaneServer;
  config: ControlPlaneConfig;
  github: FakeGitHubServer;
  tempDir: string;
  cleanup: () => Promise<void>;
  oidcKey: ReturnType<typeof generateTestRsaKeyPair>;
  appPublicKeyPem: string;
  oidcToken: (input?: {
    repoName?: string;
    repoId?: number;
    runId?: number;
    attempt?: number;
    workflowRef?: string;
    workflowSha?: string;
    overrides?: Record<string, unknown>;
  }) => string;
  registration: (overrides?: Partial<RunnerRegistration>) => RunnerRegistration;
  login: (code: string) => Promise<string>;
  connectRunnerSocket: (token: string, headers?: Record<string, string>) => Promise<RunnerCollectingSocket>;
  connectOperatorSocket: (sessionCookie: string, runId: string) => Promise<CollectingSocket<BridgeEvent>>;
  fetchWithCookie: <T = unknown>(
    path: string,
    sessionCookie: string,
    init?: RequestInit,
  ) => Promise<FetchJsonResult<T>>;
}

export async function createProductionHarness(
  options: ProductionHarnessOptions = {},
): Promise<ProductionHarness> {
  const db = await createTestDatabase();
  const tempDir = mkdtempSync(join(tmpdir(), "aac-phase4-prod-"));
  const oidcKey = generateTestRsaKeyPair("oidc-key-1");
  const appKeys = generateTestRsaKeyPair("app-key-1");
  const github = new FakeGitHubServer({
    jwks: { keys: [oidcKey.jwk] },
    appPublicKeyPem: appKeys.publicKeyPem,
    codes: options.codes ?? {},
  });
  await github.listen();
  github.setRepositoryInfo("acastillo9", "demo", { id: 12345, fork: false });
  github.setRepositoryInfo("acastillo9", "other", { id: 67890, fork: false });

  const config = createControlPlaneConfig(
    {
      production: true,
      databaseUrl: db.url,
      host: "127.0.0.1",
      port: 0,
      publicUrl: "https://console.example.com",
      sessionSecret: "production-session-secret-0123456789abcdef",
      githubOAuth: {
        clientId: "client-id",
        clientSecret: "oauth-client-secret-0123456789",
        baseUrl: github.url,
        apiBaseUrl: github.url,
        redirectUrl: "https://console.example.com/api/auth/github/callback",
      },
      githubOidc: {
        audience: "agent-actions-console-test",
        jwksUrl: `${github.url}/jwks`,
        allowedWorkflowRefs: ["refs/heads/main"],
      },
      githubApp: {
        appId: "12345",
        privateKeyPem: appKeys.privateKeyPem,
        apiBaseUrl: github.url,
      },
      githubWorkflowRepository: { owner: "acastillo9", name: "demo", id: 12345 },
      allowedRepositories: [
        { owner: "acastillo9", name: "demo", id: 12345 },
        { owner: "acastillo9", name: "other", id: 67890 },
      ],
      allowedWorkflowRefs: ["refs/heads/main"],
      allowedModels: ["kimi-k3.1-pro"],
      approverLogins: ["approver", "explicit-approver"],
      adminLogins: ["explicit-admin"],
      artifactStoreDir: join(tempDir, "artifacts"),
      artifactEncryptionKey: randomBytes(32).toString("base64"),
      heartbeatIntervalMs: 15_000,
      runnerOfflineTimeoutMs: 2_000,
      dispatchTimeoutMs: 500,
      permissionCacheTtlMs: 150,
      maxRunsPerRepository: 10,
      maxDispatchesPerUserPerHour: 50,
      ...options.configOverrides,
    },
    process.cwd(),
  );
  const server = new ControlPlaneServer({ config, pool: db.pool, now: options.now });
  await server.listen();
  const cleanups: Array<() => Promise<void> | void> = [
    async () => server.close().catch(() => undefined),
    async () => github.close().catch(() => undefined),
    () => rmSync(tempDir, { recursive: true, force: true }),
    db.cleanup,
  ];
  let cleaned = false;
  const cleanup = async (): Promise<void> => {
    if (cleaned) return;
    cleaned = true;
    for (const fn of cleanups) await Promise.resolve(fn()).catch(() => undefined);
  };

  const harness: ProductionHarness = {
    db,
    server,
    config,
    github,
    tempDir,
    cleanup,
    oidcKey,
    appPublicKeyPem: appKeys.publicKeyPem,
    oidcToken(input = {}) {
      const repoName = input.repoName ?? "demo";
      const repoId = input.repoId ?? (repoName === "other" ? 67890 : 12345);
      const workflowRef = input.workflowRef ?? "refs/heads/main";
      const workflowSha = input.workflowSha ?? "b".repeat(40);
      const claims = baseOidcClaims({
        repository: `acastillo9/${repoName}`,
        repository_id: String(repoId),
        repository_owner: "acastillo9",
        run_id: String(input.runId ?? 1000),
        run_attempt: String(input.attempt ?? 1),
        ref: workflowRef,
        sha: workflowSha,
        jti: `jti-${randomUUID()}`,
        ...(input.overrides ?? {}),
      });
      return signRs256Jwt(oidcKey.privateKeyPem, oidcKey.kid, claims);
    },
    registration(overrides = {}) {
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
    },
    async login(code) {
      const result = await loginViaGitHub(server.url, code);
      return result.sessionCookie;
    },
    async connectRunnerSocket(token, headers = {}) {
      return openRunnerSocket(server.runnerWsUrl, token, headers);
    },
    async connectOperatorSocket(sessionCookie, runId) {
      const opened = await openSocket<BridgeEvent>(
        `${server.wsUrl}?runId=${encodeURIComponent(runId)}`,
        { Cookie: sessionCookie },
      );
      if (opened.responseStatus !== 101) {
        throw new Error(`Operator handshake rejected with HTTP ${opened.responseStatus}`);
      }
      return opened.socket;
    },
    fetchWithCookie(path, sessionCookie, init = {}) {
      const url = path.startsWith("http") ? path : `${server.url}${path}`;
      return fetchJson(url, {
        ...init,
        headers: { Cookie: sessionCookie, ...(init.headers ?? {}) },
      });
    },
  };
  return harness;
}

export interface DevHarnessOptions {
  configOverrides?: Partial<ControlPlaneConfigInput>;
  envSecrets?: string[];
}

export interface DevHarness {
  db: TestDatabase;
  server: ControlPlaneServer;
  config: ControlPlaneConfig;
  tempDir: string;
  cleanup: () => Promise<void>;
  fetchWithBearer: <T = unknown>(
    path: string,
    token: string,
    init?: RequestInit,
  ) => Promise<FetchJsonResult<T>>;
  connectRunner: (token?: string) => Promise<RunnerCollectingSocket>;
  connectOperator: (
    runId: string,
    token?: string,
  ) => Promise<CollectingSocket<BridgeEvent>>;
}

export async function createDevHarness(options: DevHarnessOptions = {}): Promise<DevHarness> {
  const db = await createTestDatabase();
  const tempDir = mkdtempSync(join(tmpdir(), "aac-phase4-dev-"));
  const config = createControlPlaneConfig(
    {
      databaseUrl: db.url,
      operatorToken: DEV_OPERATOR_TOKEN,
      runnerToken: DEV_RUNNER_TOKEN,
      host: "127.0.0.1",
      port: 0,
      heartbeatIntervalMs: 15_000,
      runnerOfflineTimeoutMs: 2_000,
      maxPageLimit: 100,
      defaultPageLimit: 50,
      sessionSecret: "canary-session-secret-0123456789abcdef",
      artifactStoreDir: join(tempDir, "artifacts"),
      artifactEncryptionKey: randomBytes(32).toString("base64"),
      ...options.configOverrides,
    },
    process.cwd(),
  );
  const server = new ControlPlaneServer({ config, pool: db.pool });
  await server.listen();
  let cleaned = false;
  const cleanup = async (): Promise<void> => {
    if (cleaned) return;
    cleaned = true;
    await server.close().catch(() => undefined);
    await db.cleanup().catch(() => undefined);
    rmSync(tempDir, { recursive: true, force: true });
  };
  return {
    db,
    server,
    config,
    tempDir,
    cleanup,
    fetchWithBearer: (path, token, init = {}) => {
      const url = path.startsWith("http") ? path : `${server.url}${path}`;
      return fetchJson(url, {
        ...init,
        headers: { Authorization: `Bearer ${token}`, ...(init.headers ?? {}) },
      });
    },
    async connectRunner(token = DEV_RUNNER_TOKEN) {
      return openRunnerSocket(server.runnerWsUrl, token);
    },
    async connectOperator(runId, token = DEV_OPERATOR_TOKEN) {
      const opened = await openSocket<BridgeEvent>(
        `${server.wsUrl}?runId=${encodeURIComponent(runId)}`,
        { Authorization: `Bearer ${token}` },
      );
      if (opened.responseStatus !== 101) {
        throw new Error(`Operator handshake rejected with HTTP ${opened.responseStatus}`);
      }
      return opened.socket;
    },
  };
}

export function operatorActorForTest(overrides: Partial<OperatorActor> = {}): OperatorActor {
  return {
    type: "operator",
    sessionId: "session-1",
    userId: "1",
    login: "alice",
    ...overrides,
  };
}

export async function collectAudit(
  db: TestDatabase,
  sql: string,
  timeoutMs: number = 3_000,
): Promise<Array<Record<string, unknown>>> {
  const started = Date.now();
  for (;;) {
    const result = await db.pool.query<Record<string, unknown>>(sql);
    if (result.rows.length > 0 || Date.now() - started >= timeoutMs) {
      return result.rows;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}
