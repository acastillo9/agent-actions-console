import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import fastifyStatic from "@fastify/static";
import websocket from "@fastify/websocket";
import type { Pool } from "pg";
import type { WebSocket } from "ws";
import {
  CHECKPOINT_LIMITS,
  CheckpointSummarySchema,
  LIMITS,
  MAX_RUN_TIMER_MS,
  PROTOCOL_VERSION,
  PUBLICATION_LIMITS,
  RUN_TIMER_HEADER,
  RunnerPublicationCandidateSubmissionSchema,
  SAFE_CHECKPOINT_ARTIFACT_NAME,
  THINKING_LEVELS,
} from "@agent-actions-console/protocol";
import {
  buildSessionCookie,
  hasTokenQueryParameter,
  isAllowedOrigin,
  isOperatorAuthorized,
  parseBearerToken,
  parseCookies,
  safeEqual,
} from "./auth.js";
import { AuditRepository } from "./audit.js";
import { EncryptedArtifactStore } from "./artifacts/store.js";
import { CheckpointsRepository } from "./checkpoints/repository.js";
import { CheckoutGrantError, CheckoutGrantService } from "./checkout/grants.js";
import type { ControlPlaneConfig } from "./config.js";
import { GitHubClient, GitHubApiError } from "./auth/github-api.js";
import {
  GitHubOidcError,
  GitHubOidcVerifier,
  OidcReplayRepository,
} from "./auth/github-oidc.js";
import {
  OperatorSessionExpiredError,
  OperatorSessionStore,
  OPERATOR_SESSION_COOKIE,
  OAUTH_STATE_COOKIE,
  PermissionService,
  buildClearOAuthStateCookie,
  buildClearOperatorSessionCookie,
  buildOAuthStateCookie,
  buildOperatorSessionCookie,
  type OperatorActor,
} from "./auth/operator-session.js";
import { runRetentionCleanup, type RetentionDeps } from "./retention.js";
import { DispatchError, DispatchService } from "./dispatch/service.js";
import { DispatchRepository } from "./dispatch/repository.js";
import { CommandsRepository } from "./commands/repository.js";
import { createPool } from "./db/pool.js";
import { runMigrations, withTransaction } from "./db/migrations.js";
import { EventsRepository } from "./events/repository.js";
import { SnapshotError, reduceRunSnapshot, serializeRunSnapshot } from "./events/snapshot.js";
import { MetricsRegistry } from "./metrics.js";
import { Redactor } from "./redaction.js";
import { OperatorSocketManager } from "./relay/operator-socket.js";
import { RunnerSocketManager } from "./relay/runner-socket.js";
import { RunRegistry } from "./relay/run-registry.js";
import {
  findAllowedRepository,
  isAuthorizedForAction,
  requiredRoleForAction,
  type PermissionAction,
  type Role,
} from "./auth/policy.js";
import {
  RunnerSessionStore,
  type RunnerAuthContext,
  type RunnerSessionRecord,
} from "./auth/run-session.js";
import {
  RunsRepository,
  toRunDetail,
  toRunSummary,
  type Queryable,
  type RunRecord,
  type RunSummary,
} from "./runs/repository.js";
import { OrchestrationRepository } from "./orchestration/repository.js";
import { OrchestrationService } from "./orchestration/service.js";
import { PublicationService } from "./publication/service.js";
import { PublicationError } from "./publication/errors.js";
import type { JiraSyncRunSnapshot } from "@agent-actions-console/protocol";
import { FeedbackClient } from "./github/client.js";
import { FeedbackRepository } from "./github/repository.js";
import { FeedbackService } from "./github/service.js";
import { GITHUB_WEBHOOK_MAX_BYTES, GitHubWebhookError, parseGitHubWebhook } from "./github/webhook.js";
import { JiraClient } from "./jira/client.js";
import { JiraOutboxRepository } from "./jira/outbox.js";
import { JiraRepository } from "./jira/repository.js";
import { JiraService } from "./jira/service.js";
import { JiraSyncService } from "./jira/sync.js";

export interface ControlPlaneServerOptions {
  config: ControlPlaneConfig;
  pool?: Pool;
  skipMigrations?: boolean;
  githubClient?: GitHubClient;
  oidcVerifier?: GitHubOidcVerifier;
  /** Test-only local bare remote override for Git publication transport. */
  publisherRemoteUrlFor?: (repository: { owner: string; name: string; id: number }) => string;
  /** Optional override for post-cancel disconnected runner finalization grace (default 5000ms). */
  cancelledOfflineGraceMs?: number;
  now?: () => number;
}

type AuthenticatedRequest = FastifyRequest & {
  aacActor?: OperatorActor;
  aacRole?: Role | null;
  aacRunnerAuth?: RunnerAuthContext;
};

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CHECKPOINT_ARTIFACT_DATA_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/;

function hasHtmlAccept(accept: string | undefined): boolean {
  return accept !== undefined && (accept.includes("text/html") || accept.includes("*/*"));
}

const CheckpointUploadArtifactSchema = z
  .object({
    name: z.string().min(1).max(CHECKPOINT_LIMITS.maxArtifactNameChars).regex(SAFE_CHECKPOINT_ARTIFACT_NAME),
    data: z.string().min(1),
  })
  .strict();

const CheckpointUploadSchema = z
  .object({
    summary: CheckpointSummarySchema,
    artifacts: z.array(CheckpointUploadArtifactSchema).min(1).max(CHECKPOINT_LIMITS.maxArtifacts),
  })
  .strict();

const DispatchFirstPassSchema = z
  .object({
    repository: z.string().min(3).max(201),
  })
  .passthrough();

export class ControlPlaneServer {
  readonly config: ControlPlaneConfig;
  readonly pool: Pool;
  readonly registry = new RunRegistry();
  readonly runs: RunsRepository;
  readonly events: EventsRepository;
  readonly commands: CommandsRepository;
  readonly checkpoints: CheckpointsRepository;
  readonly dispatchRepo: DispatchRepository;
  readonly orchestrationRepo: OrchestrationRepository;
  readonly orchestration: OrchestrationService;
  readonly publications: PublicationService;
  readonly redactor: Redactor;
  readonly audit: AuditRepository;
  readonly metrics = new MetricsRegistry();
  readonly githubClient: GitHubClient;
  readonly operatorSessions: OperatorSessionStore;
  readonly runnerSessions: RunnerSessionStore;
  readonly oidcReplays: OidcReplayRepository;
  readonly permissions: PermissionService;
  readonly artifactStore: EncryptedArtifactStore | null;
  readonly oidcVerifier?: GitHubOidcVerifier;
  readonly dispatchService: DispatchService;
  readonly checkoutGrants: CheckoutGrantService;
  readonly feedbackService: FeedbackService | null;
  readonly jiraRepo: JiraRepository;
  readonly jiraOutbox: JiraOutboxRepository;
  readonly jiraService: JiraService | null;
  readonly jiraSyncService: JiraSyncService | null;
  readonly runnerManager: RunnerSocketManager;
  readonly operatorManager: OperatorSocketManager;
  private readonly app: FastifyInstance;
  private readonly ownsPool: boolean;
  private readonly skipMigrations: boolean;
  private readonly now: () => number;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private maintenanceTimer: NodeJS.Timeout | null = null;
  private maintenanceRunning = false;
  private lastPruneAt = 0;
  private listening = false;
  private closing = false;
  private actualPort = 0;
  private indexHtml: string | null = null;
  private readonly resolveClosed: () => void;
  readonly closed: Promise<void>;
  private closePromise: Promise<void> | null = null;

  constructor(options: ControlPlaneServerOptions) {
    this.config = options.config;
    this.now = options.now ?? Date.now;
    this.ownsPool = options.pool === undefined;
    this.pool = options.pool ?? createPool({
      connectionString: this.config.databaseUrl,
      ssl: this.config.databaseSsl,
    });
    this.skipMigrations = options.skipMigrations === true;

    this.redactor = Redactor.fromConfig(this.config);
    this.metrics = new MetricsRegistry();
    this.audit = new AuditRepository(this.pool, this.redactor);
    this.githubClient = options.githubClient ?? new GitHubClient(this.config, { now: this.now });
    this.operatorSessions = new OperatorSessionStore(this.pool, this.config);
    this.runnerSessions = new RunnerSessionStore(this.pool, this.config.sessionSecret);
    this.oidcReplays = new OidcReplayRepository(this.pool);
    this.checkpoints = new CheckpointsRepository(this.pool);
    this.dispatchRepo = new DispatchRepository(this.pool);
    this.permissions = new PermissionService(
      this.config,
      this.githubClient,
      this.operatorSessions,
      this.now,
    );
    this.artifactStore =
      this.config.artifactStoreDir !== undefined && this.config.artifactEncryptionKeys.length > 0
        ? new EncryptedArtifactStore(this.config.artifactStoreDir, this.config.artifactEncryptionKeys)
        : null;
    this.oidcVerifier =
      options.oidcVerifier ??
      (this.config.githubOidc !== undefined
        ? new GitHubOidcVerifier({
            audience: this.config.githubOidc.audience,
            issuer: this.config.githubOidc.issuer,
            jwksUrl: this.config.githubOidc.jwksUrl,
            allowedWorkflowRefs: this.config.githubOidc.allowedWorkflowRefs,
            workflowFile: this.config.githubOidc.workflowFile,
            expectedRepositories:
              this.config.githubWorkflowRepository !== undefined
                ? [this.config.githubWorkflowRepository]
                : this.config.allowedRepositories,
            now: this.now,
          })
        : undefined);
    this.runs = new RunsRepository(this.pool);
    this.events = new EventsRepository(this.pool, this.config.runProjectionCompactionEnabled);
    this.commands = new CommandsRepository(this.pool);
    this.orchestrationRepo = new OrchestrationRepository(this.pool);
    this.publications = new PublicationService({
      config: this.config,
      pool: this.pool,
      runs: this.runs,
      events: this.events,
      orchestrationRepo: this.orchestrationRepo,
      audit: this.audit,
      redactor: this.redactor,
      metrics: this.metrics,
      artifactStore: this.artifactStore,
      registry: this.registry,
      ...(options.publisherRemoteUrlFor !== undefined
        ? { publisherRemoteUrlFor: options.publisherRemoteUrlFor }
        : {}),
      now: this.now,
    });
    this.orchestration = new OrchestrationService({
      runs: this.runs,
      events: this.events,
      commands: this.commands,
      orchestration: this.orchestrationRepo,
      registry: this.registry,
      audit: this.audit,
      redactor: this.redactor,
      publications: this.publications,
      now: this.now,
    });
    this.publications.setOnRunChanged((runId) => this.orchestration.refreshRun(runId));
    this.jiraRepo = new JiraRepository(this.pool);
    this.jiraOutbox = new JiraOutboxRepository(this.pool);
    const jiraClient =
      this.config.jira !== undefined ? new JiraClient(this.config.jira) : null;
    this.dispatchService = new DispatchService({
      config: this.config,
      pool: this.pool,
      runs: this.runs,
      events: this.events,
      dispatch: this.dispatchRepo,
      checkpoints: this.checkpoints,
      audit: this.audit,
      metrics: this.metrics,
      github: this.githubClient,
      orchestration: this.orchestrationRepo,
      orchestrationService: this.orchestration,
      publications: this.publications,
      jira: this.jiraRepo,
      onCancelRequested: (runId) => this.runnerManager.onCancelRequested(runId),
      now: this.now,
    });
    this.feedbackService = this.config.githubFeedback ? new FeedbackService({
      config: this.config.githubFeedback,
      pool: this.pool,
      client: new FeedbackClient(this.config, this.githubClient),
      dispatch: this.dispatchService,
      audit: this.audit,
    }) : null;
    this.checkoutGrants = new CheckoutGrantService({
      config: this.config,
      pool: this.pool,
      runs: this.runs,
      github: this.githubClient,
      ...(this.oidcVerifier !== undefined ? { oidcVerifier: this.oidcVerifier } : {}),
      oidcReplays: this.oidcReplays,
      audit: this.audit,
      metrics: this.metrics,
      now: this.now,
    });
    this.jiraService =
      this.config.jira !== undefined && jiraClient !== null
        ? new JiraService({
            config: this.config,
            pool: this.pool,
            runs: this.runs,
            dispatchService: this.dispatchService,
            jiraRepository: this.jiraRepo,
            client: jiraClient,
            audit: this.audit,
            metrics: this.metrics,
            redactor: this.redactor,
            now: this.now,
          })
        : null;
    this.jiraSyncService =
      this.config.jira !== undefined && jiraClient !== null
        ? new JiraSyncService({
            config: this.config,
            jira: this.config.jira,
            pool: this.pool,
            client: jiraClient,
            jiraRepository: this.jiraRepo,
            outbox: this.jiraOutbox,
            audit: this.audit,
            metrics: this.metrics,
            now: this.now,
          })
        : null;
    this.runnerManager = new RunnerSocketManager({
      config: this.config,
      pool: this.pool,
      registry: this.registry,
      runs: this.runs,
      events: this.events,
      commands: this.commands,
      runnerSessions: this.runnerSessions,
      oidcReplays: this.oidcReplays,
      ...(this.oidcVerifier !== undefined ? { oidcVerifier: this.oidcVerifier } : {}),
      checkpoints: this.checkpoints,
      redactor: this.redactor,
      audit: this.audit,
      metrics: this.metrics,
      orchestration: this.orchestration,
      publications: this.publications,
      ...(options.cancelledOfflineGraceMs !== undefined
        ? { cancelledOfflineGraceMs: options.cancelledOfflineGraceMs }
        : {}),
      now: this.now,
    });
    this.operatorManager = new OperatorSocketManager({
      config: this.config,
      registry: this.registry,
      runs: this.runs,
      events: this.events,
      commands: this.commands,
      audit: this.audit,
      metrics: this.metrics,
      permissions: this.permissions,
      orchestration: this.orchestration,
      publications: this.publications,
      now: this.now,
    });

    let resolveClosed!: () => void;
    this.closed = new Promise<void>((resolve) => {
      resolveClosed = resolve;
    });
    this.resolveClosed = resolveClosed;

    this.app = Fastify({
      logger: false,
      bodyLimit: 4_096,
      forceCloseConnections: true,
    });
    this.app.setErrorHandler((error, _request, reply) => {
      const statusCode =
        typeof (error as { statusCode?: unknown }).statusCode === "number"
          ? (error as { statusCode: number }).statusCode
          : 500;
      if (statusCode === 413) {
        reply.code(413).send({ error: "PAYLOAD_TOO_LARGE" });
        return;
      }
      if (statusCode >= 400 && statusCode < 500) {
        reply.code(statusCode).send({ error: "INVALID_REQUEST" });
        return;
      }
      reply.code(500).send({ error: "INTERNAL_ERROR" });
    });
  }

  get port(): number {
    return this.actualPort;
  }

  get url(): string {
    return `http://${this.config.host === "::1" ? "[::1]" : this.config.host}:${this.actualPort}`;
  }

  get wsUrl(): string {
    return `ws://${this.config.host === "::1" ? "[::1]" : this.config.host}:${this.actualPort}/ws`;
  }

  get runnerWsUrl(): string {
    return `ws://${this.config.host === "::1" ? "[::1]" : this.config.host}:${this.actualPort}/runner`;
  }

  async listen(): Promise<{ host: string; port: number; url: string }> {
    if (this.listening) throw new Error("Control plane server is already listening");
    if (this.closing) throw new Error("Control plane server is closing");

    if (!this.skipMigrations) {
      await runMigrations(this.pool);
    }

    await this.app.register(websocket, {
      options: {
        maxPayload: Math.max(LIMITS.maxCommandBytes, this.config.maxEventBytes) + 4_096,
      },
    });

    this.registerRoutes();

    if (this.config.webDir !== undefined) {
      const indexPath = join(this.config.webDir, "index.html");
      if (!existsSync(indexPath)) {
        throw new Error("WEB_DIR is missing index.html");
      }
      this.indexHtml = readFileSync(indexPath, "utf8");
      await this.app.register(fastifyStatic, {
        root: this.config.webDir,
        prefix: "/",
      });
    }

    this.app.setNotFoundHandler((request, reply) => {
      const pathname = request.url.split("?")[0] ?? "/";
      if (
        this.indexHtml !== null &&
        (request.method === "GET" || request.method === "HEAD") &&
        !pathname.startsWith("/api/") &&
        pathname !== "/ws" &&
        pathname !== "/runner" &&
        pathname !== "/healthz" &&
        pathname !== "/readyz" &&
        hasHtmlAccept(request.headers.accept)
      ) {
        reply.type("text/html; charset=utf-8").send(this.indexHtml);
        return;
      }
      reply.code(404).send({ error: "NOT_FOUND" });
    });

    await this.app.listen({ host: this.config.host, port: this.config.port });
    const address = this.app.server.address();
    if (address === null || typeof address === "string") {
      throw new Error("Control plane server did not bind to a TCP address");
    }
    this.actualPort = address.port;
    this.listening = true;

    this.heartbeatTimer = setInterval(() => {
      this.runnerManager.sweepHeartbeats();
      this.operatorManager.sweepHeartbeats();
    }, this.config.heartbeatIntervalMs);
    this.heartbeatTimer.unref?.();

    const maintenanceInterval = Math.max(
      25,
      Math.min(
        60_000,
        Math.min(this.config.heartbeatIntervalMs, this.config.dispatchTimeoutMs),
      ),
    );
    this.maintenanceTimer = setInterval(() => {
      void this.runMaintenance();
    }, maintenanceInterval);
    this.maintenanceTimer.unref?.();
    void this.runMaintenance();
    this.feedbackService?.start();
    this.jiraService?.start();
    this.jiraSyncService?.start();

    return { host: this.config.host, port: this.actualPort, url: this.url };
  }

  async close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closing = true;
    this.closePromise = (async () => {
      if (this.heartbeatTimer) {
        clearInterval(this.heartbeatTimer);
        this.heartbeatTimer = null;
      }
      if (this.maintenanceTimer) {
        clearInterval(this.maintenanceTimer);
        this.maintenanceTimer = null;
      }
      this.operatorManager.closeAll();
      this.runnerManager.closeAll();
      await this.feedbackService?.close();
      await this.jiraService?.close().catch(() => undefined);
      await this.jiraSyncService?.close().catch(() => undefined);
      await this.publications.close().catch(() => undefined);
      if (this.listening) {
        try {
          await this.app.close();
        } catch {
          // Fastify can throw when closing an already-closed server.
        }
        this.listening = false;
      }
      if (this.ownsPool) {
        await this.pool.end().catch(() => undefined);
      }
      this.resolveClosed();
    })();
    return this.closePromise;
  }

  private async runMaintenance(): Promise<void> {
    if (this.closing || this.maintenanceRunning) return;
    this.maintenanceRunning = true;
    try {
      await this.dispatchService.sweepPendingDispatches().catch(() => 0);
      await this.runnerManager.sweepStaleDisconnectedRuns().catch(() => 0);
      await this.orchestration.reconcileActiveAutomaticRuns().catch(() => 0);
      await this.publications.reconcile().catch(() => undefined);
      await this.jiraService?.tick().catch(() => undefined);
      await this.jiraSyncService?.tick().catch(() => undefined);
      const nowMs = this.now();
      if (nowMs - this.lastPruneAt >= 60_000) {
        this.lastPruneAt = nowMs;
        await this.operatorSessions.pruneExpired(nowMs).catch(() => 0);
        await this.runnerSessions.pruneExpired(nowMs).catch(() => 0);
        await this.oidcReplays.pruneExpired(nowMs).catch(() => 0);
      }
    } finally {
      this.maintenanceRunning = false;
    }
  }

  // -------------------------------------------------------------------------
  // Operator authentication and authorization
  // -------------------------------------------------------------------------

  private async authenticateOperator(request: FastifyRequest): Promise<OperatorActor | null> {
    const headers = request.headers;
    const cookies = parseCookies(headers.cookie);
    const sessionCookie = cookies[OPERATOR_SESSION_COOKIE];
    if (sessionCookie !== undefined && sessionCookie.startsWith("aac_os_")) {
      const session = await this.operatorSessions.findValidByToken(sessionCookie, this.now());
      if (session !== null) {
        void this.operatorSessions.touch(session.id);
        return {
          type: "operator",
          sessionId: session.id,
          userId: String(session.githubUserId),
          login: session.githubLogin,
        };
      }
      return null;
    }
    if (this.config.production) return null;
    if (
      this.config.operatorToken !== undefined &&
      isOperatorAuthorized(
        {
          authorization: headers.authorization,
          cookie: headers.cookie,
        },
        this.config.operatorToken,
      )
    ) {
      return {
        type: "dev-token",
        sessionId: "dev-token",
        userId: "dev",
        login: "dev-operator",
      };
    }
    return null;
  }

  private checkOriginAndQuery(
    request: FastifyRequest,
    reply: FastifyReply,
  ): boolean {
    if (hasTokenQueryParameter(request.raw.url)) {
      reply.code(400).send({ error: "TOKEN_IN_QUERY_NOT_ALLOWED" });
      return false;
    }
    if (!isAllowedOrigin(request.headers.origin, this.config.publicUrl, request.headers.host)) {
      reply.code(403).send({ error: "ORIGIN_NOT_ALLOWED" });
      return false;
    }
    return true;
  }

  private readonly requireOperator = async (
    request: FastifyRequest,
    reply: FastifyReply,
  ): Promise<void> => {
    if (!this.checkOriginAndQuery(request, reply)) return reply;
    const actor = await this.authenticateOperator(request);
    if (actor === null) {
      reply.code(401).send({ error: "UNAUTHORIZED" });
      return reply;
    }
    (request as AuthenticatedRequest).aacActor = actor;
    return undefined;
  };

  private actorOf(request: FastifyRequest): OperatorActor {
    const actor = (request as AuthenticatedRequest).aacActor;
    if (!actor) throw new Error("Authenticated actor missing");
    return actor;
  }

  private async roleFor(
    actor: OperatorActor,
    repository: { owner: string; name: string; id?: number },
  ): Promise<Role | null> {
    return this.permissions.getRole(actor, repository);
  }

  private async handleSessionExpired(
    reply: FastifyReply,
    actor: OperatorActor,
    target: string,
    runId?: string | null,
  ): Promise<void> {
    reply.header(
      "set-cookie",
      buildClearOperatorSessionCookie({ secure: this.config.cookieSecure }),
    );
    await this.audit.recordBestEffort({
      actor: { type: actor.type, id: actor.userId, login: actor.login },
      runId: runId ?? null,
      action: "auth_session_expired",
      target,
      result: "success",
      details: { reason: "github_oauth_token_invalid_or_expired", outcome: "revoked" },
    });
    reply.code(401).send({ error: "SESSION_EXPIRED" });
  }

  private async requireRole(
    request: FastifyRequest,
    reply: FastifyReply,
    repository: { owner: string; name: string; id?: number },
    action: PermissionAction,
    runId?: string | null,
  ): Promise<Role | null> {
    const actor = this.actorOf(request);
    let role: Role | null;
    try {
      role = await this.roleFor(actor, repository);
    } catch (error) {
      if (error instanceof OperatorSessionExpiredError) {
        await this.handleSessionExpired(reply, actor, action, runId);
        return null;
      }
      throw error;
    }
    if (!isAuthorizedForAction(role, action)) {
      await this.audit.recordBestEffort({
        actor: { type: actor.type, id: actor.userId, login: actor.login },
        runId: runId ?? null,
        action: "authorization",
        target: action,
        result: "denied",
        details: {
          requiredRole: requiredRoleForAction(action),
          actualRole: role,
          repository: `${repository.owner}/${repository.name}`,
        },
      });
      reply.code(403).send({ error: "FORBIDDEN" });
      return null;
    }
    return role;
  }

  private handleDispatchError(reply: FastifyReply, error: unknown): void {
    if (error instanceof DispatchError) {
      reply.code(error.status).send({
        error: error.code,
        message: error.message,
        ...(error.details !== undefined ? { details: error.details } : {}),
      });
      return;
    }
    reply.code(500).send({ error: "INTERNAL_ERROR" });
  }

  private handlePublicationError(reply: FastifyReply, error: unknown): void {
    if (error instanceof PublicationError) {
      const status =
        error.code === "internal_error"
          ? 500
          : error.code === "publication_disabled" || error.code === "publication_not_configured"
            ? 409
            : error.code === "candidate_invalid" ||
                error.code === "candidate_repository_mismatch" ||
                error.code === "bundle_invalid" ||
                error.code === "bundle_corrupt"
              ? 400
              : 409;
      reply.code(status).send({ error: error.code, message: error.message });
      return;
    }
    reply.code(500).send({ error: "INTERNAL_ERROR" });
  }

  private async requireAdminAnyRepository(
    request: FastifyRequest,
    reply: FastifyReply,
  ): Promise<boolean> {
    const actor = this.actorOf(request);
    if (actor.type === "dev-token" && !this.config.production) return true;
    try {
      for (const repo of this.config.allowedRepositories) {
        const role = await this.roleFor(actor, repo);
        if (role === "admin") return true;
      }
    } catch (error) {
      if (error instanceof OperatorSessionExpiredError) {
        await this.handleSessionExpired(reply, actor, "admin");
        return false;
      }
      throw error;
    }
    reply.code(403).send({ error: "FORBIDDEN" });
    return false;
  }

  private async authenticateRunnerSession(
    request: FastifyRequest,
    reply: FastifyReply,
  ): Promise<{ session: RunnerSessionRecord; token: string } | null> {
    if (hasTokenQueryParameter(request.raw.url)) {
      reply.code(400).send({ error: "TOKEN_IN_QUERY_NOT_ALLOWED" });
      return null;
    }
    const bearer = parseBearerToken(request.headers.authorization);
    if (bearer === undefined || !this.runnerSessions.isSessionToken(bearer)) {
      reply.code(401).send({ error: "UNAUTHORIZED" });
      return null;
    }
    const session = await this.runnerSessions.findValidByToken(bearer, this.now());
    if (session === null) {
      reply.code(401).send({ error: "UNAUTHORIZED" });
      return null;
    }
    return { session, token: bearer };
  }

  private async resolveRunnerHandshakeAuth(
    request: FastifyRequest,
  ): Promise<RunnerAuthContext | null> {
    const bearer = parseBearerToken(request.headers.authorization);
    if (bearer === undefined || bearer.length === 0 || bearer.length > 8_192) return null;
    if (this.runnerSessions.isSessionToken(bearer)) {
      const session = await this.runnerSessions.findValidByToken(bearer, this.now());
      if (session === null) return null;
      return { kind: "session", session, token: bearer };
    }
    if (bearer.split(".").length === 3) {
      if (this.oidcVerifier === undefined) return null;
      try {
        const claims = await this.oidcVerifier.verify(bearer);
        return { kind: "oidc", claims, token: bearer };
      } catch (error) {
        if (error instanceof GitHubOidcError) return null;
        return null;
      }
    }
    if (!this.config.production && this.config.runnerToken !== undefined) {
      if (safeEqual(bearer, this.config.runnerToken)) return { kind: "dev-token" };
    }
    return null;
  }

  private async viewRepositoriesFor(
    actor: OperatorActor,
  ): Promise<Array<{ owner: string; name: string; id: number; role: Role }>> {
    if (actor.type === "dev-token" && !this.config.production && !this.config.githubFeedback) return [];
    const result: Array<{ owner: string; name: string; id: number; role: Role }> = [];
    for (const repo of this.config.allowedRepositories) {
      const role = await this.roleFor(actor, repo);
      if (role !== null && repo.id !== undefined) {
        result.push({ owner: repo.owner, name: repo.name, id: repo.id, role });
      } else if (role !== null) {
        // Dev allowlists may omit ids; include with placeholder id 0 for filtering only.
        result.push({ owner: repo.owner, name: repo.name, id: repo.id ?? 0, role });
      }
    }
    return result;
  }

  // -------------------------------------------------------------------------
  // Routes
  // -------------------------------------------------------------------------

  private rolloutInfo(): {
    jiraEnabled: boolean;
    jiraDryRun: boolean;
    jiraSyncMode: "disabled" | "dry_run" | "enabled";
    publishingEnabled: boolean;
  } {
    return {
      jiraEnabled: this.config.jira !== undefined,
      jiraDryRun: this.config.jira?.dryRun === true,
      jiraSyncMode: this.config.jira?.syncMode ?? "disabled",
      publishingEnabled: this.config.publishingEnabled,
    };
  }

  private enrichJiraSync(
    sync: JiraSyncRunSnapshot | null | undefined,
  ): JiraSyncRunSnapshot | undefined {
    if (sync === null || sync === undefined) return undefined;
    return { ...sync, mode: this.config.jira?.syncMode ?? "disabled" };
  }

  private async feedbackFor(runs: RunSummary[], roleFor: (run: RunSummary) => Role | null, db: Queryable) {
    const config = this.config.githubFeedback;
    if (!config) return;
    const eligible = runs.flatMap((run) => {
      const matches = (repo: RunSummary["repository"]) => repo.id === run.repository.id &&
        repo.owner === run.repository.owner && repo.name === run.repository.name;
      if (!config.repositories.some(matches)) return [];
      const role = roleFor(run);
      if (!role) return [];
      return [{
        id: run.id,
        ciRepairEnabled: config.ciRepositories.some(matches),
        canIterate: isAuthorizedForAction(role, "iterate") && run.model !== null &&
          this.config.allowedModels.includes(run.model) && (run.executionMode === "inline" || run.executionMode === "subagent"),
      }];
    });
    return new FeedbackRepository(this.pool).snapshotsForRuns(eligible, db);
  }

  private async viewableRun(request: FastifyRequest, reply: FastifyReply) {
    const { id } = request.params as { id?: string };
    const run = id && UUID_PATTERN.test(id) ? await this.runs.findById(id) : null;
    if (!run) {
      reply.code(404).send({ error: "RUN_NOT_FOUND" });
      return null;
    }
    const role = await this.requireRole(
      request,
      reply,
      { owner: run.repositoryOwner, name: run.repositoryName, id: run.repositoryId },
      "view",
      run.id,
    );
    return role ? { run, role } : null;
  }

  private async runDetail(run: RunRecord, role: Role, db: Queryable = this.pool) {
    const checkpoint = await this.checkpoints.findLatestBySourceRun(run.id, db).catch(() => null);
    const orchestration = await this.orchestrationRepo.snapshot(run.id, db).catch(() => null);
    const publication = await this.publications.snapshotForRun(run.id, db);
    const enrichedSync = this.enrichJiraSync(run.jiraSync);
    const detail = toRunDetail(run);
    const prFeedback = (await this.feedbackFor([detail], () => role, db))?.get(run.id);
    const runner = this.registry.getRunner(run.id);
    const timer = detail.runnerConnected && !run.endedAt && !run.cancelRequestedAt &&
      runner?.connectionId === run.runnerConnectionId ? runner?.timer : undefined;
    return {
      ...detail,
      ...(timer ? { timer: {
        reason: timer.reason, remainingMs: Math.max(0, Math.min(MAX_RUN_TIMER_MS, timer.expiresAt - this.now())),
      } } : {}),
      ...(prFeedback ? { prFeedback } : {}),
      ...(enrichedSync !== undefined ? { jiraSync: enrichedSync } : {}),
      orchestration,
      publication,
      checkpoint: checkpoint?.summary ?? null,
      checkpointStatus: checkpoint?.status ?? null,
    };
  }

  private registerRoutes(): void {
    this.app.get("/healthz", async () => ({
      ok: true,
      service: "agent-actions-console-control-plane",
      protocolVersion: PROTOCOL_VERSION,
      timestamp: new Date().toISOString(),
      rollout: this.rolloutInfo(),
    }));

    this.app.get("/readyz", async (_request, reply) => {
      try {
        await this.pool.query("SELECT 1");
        return { ready: true };
      } catch {
        reply.code(503);
        return { ready: false };
      }
    });

    this.app.get("/api/session", async (request, reply) => {
      if (hasTokenQueryParameter(request.raw.url)) {
        reply.code(400).send({ error: "TOKEN_IN_QUERY_NOT_ALLOWED" });
        return;
      }
      const actor = await this.authenticateOperator(request);
      const authMode = this.config.production ? "github" : "token";
      if (actor === null) {
        return {
          authenticated: false,
          authMode,
          rollout: this.rolloutInfo(),
          ...(this.config.githubOAuth !== undefined
            ? { loginUrl: "/api/auth/github/start" }
            : {}),
        };
      }
      let repositories;
      try {
        repositories = await this.viewRepositoriesFor(actor);
      } catch (error) {
        if (error instanceof OperatorSessionExpiredError) {
          reply.header(
            "set-cookie",
            buildClearOperatorSessionCookie({ secure: this.config.cookieSecure }),
          );
          await this.audit.recordBestEffort({
            actor: { type: actor.type, id: actor.userId, login: actor.login },
            action: "auth_session_expired",
            target: "session",
            result: "success",
            details: { reason: "github_oauth_token_invalid_or_expired", outcome: "revoked" },
          });
          return {
            authenticated: false,
            authMode,
            rollout: this.rolloutInfo(),
            ...(this.config.githubOAuth !== undefined
              ? { loginUrl: "/api/auth/github/start" }
              : {}),
          };
        }
        throw error;
      }
      return {
        authenticated: true,
        authMode,
        user: { id: actor.userId, login: actor.login },
        repositories: repositories.map((repo) => ({
          owner: repo.owner,
          name: repo.name,
          role: repo.role,
        })),
        canDispatch: actor.type === "dev-token" || repositories.some((repo) => repo.role === "admin"),
        allowedModels: this.config.allowedModels,
        thinkingLevels: [...THINKING_LEVELS],
        rollout: this.rolloutInfo(),
        ...(this.config.githubOAuth !== undefined
          ? { loginUrl: "/api/auth/github/start" }
          : {}),
      };
    });

    this.app.post("/api/session", async (request, reply) => {
      if (!this.checkOriginAndQuery(request, reply)) return reply;
      if (this.config.production) {
        await this.audit.recordBestEffort({
          actor: { type: "operator", login: "anonymous" },
          action: "auth_login",
          target: "token",
          result: "denied",
          details: { reason: "token_auth_disabled" },
        });
        reply.code(403).send({ error: "TOKEN_AUTH_DISABLED" });
        return reply;
      }
      const body = request.body as { token?: unknown } | null | undefined;
      if (
        typeof body !== "object" ||
        body === null ||
        typeof body.token !== "string" ||
        body.token.length === 0 ||
        body.token.length > 512
      ) {
        reply.code(400).send({ error: "INVALID_REQUEST" });
        return reply;
      }
      if (this.config.operatorToken === undefined || !safeEqual(body.token, this.config.operatorToken)) {
        await this.audit.recordBestEffort({
          actor: { type: "operator", login: "anonymous" },
          action: "auth_login",
          target: "token",
          result: "denied",
          details: { reason: "invalid_token" },
        });
        reply.code(401).send({ error: "INVALID_TOKEN" });
        return reply;
      }
      reply.header(
        "set-cookie",
        buildSessionCookie(this.config.operatorToken, { secure: this.config.cookieSecure }),
      );
      await this.audit.recordBestEffort({
        actor: { type: "dev-token", id: "dev", login: "dev-operator" },
        action: "auth_login",
        target: "token",
        result: "success",
      });
      return { authenticated: true };
    });

    this.app.delete("/api/session", async (request, reply) => {
      if (!this.checkOriginAndQuery(request, reply)) return reply;
      const cookies = parseCookies(request.headers.cookie);
      const sessionCookie = cookies[OPERATOR_SESSION_COOKIE];
      if (sessionCookie !== undefined && sessionCookie.startsWith("aac_os_")) {
        const session = await this.operatorSessions.findValidByToken(sessionCookie, this.now());
        await this.operatorSessions.revokeByToken(sessionCookie);
        if (session !== null) {
          await this.audit.recordBestEffort({
            actor: { type: "operator", id: String(session.githubUserId), login: session.githubLogin },
            action: "auth_logout",
            target: "session",
            result: "success",
          });
        }
      }
      reply.header("set-cookie", buildClearOperatorSessionCookie({ secure: this.config.cookieSecure }));
      reply.code(204).send();
      return reply;
    });

    this.app.get("/api/auth/github/start", async (request, reply) => {
      if (this.config.githubOAuth === undefined) {
        reply.code(404).send({ error: "OAUTH_NOT_CONFIGURED" });
        return reply;
      }
      if (!isAllowedOrigin(request.headers.origin, this.config.publicUrl, request.headers.host)) {
        reply.code(403).send({ error: "ORIGIN_NOT_ALLOWED" });
        return reply;
      }
      if (hasTokenQueryParameter(request.raw.url)) {
        reply.code(400).send({ error: "TOKEN_IN_QUERY_NOT_ALLOWED" });
        return reply;
      }
      const state = await this.operatorSessions.createOAuthState();
      const authorizeUrl = this.githubClient.buildAuthorizeUrl(state.state);
      reply.header(
        "set-cookie",
        buildOAuthStateCookie(state.nonceCookie, {
          secure: this.config.cookieSecure,
          maxAgeSeconds: Math.floor(this.config.oauthStateTtlMs / 1000),
        }),
      );
      reply.header("cache-control", "no-store");
      reply.code(302).header("location", authorizeUrl).send();
      return reply;
    });

    this.app.get("/api/auth/github/callback", async (request, reply) => {
      if (this.config.githubOAuth === undefined) {
        reply.code(404).send({ error: "OAUTH_NOT_CONFIGURED" });
        return reply;
      }
      if (!isAllowedOrigin(request.headers.origin, this.config.publicUrl, request.headers.host)) {
        reply.code(403).send({ error: "ORIGIN_NOT_ALLOWED" });
        return reply;
      }
      const query = request.query as { code?: unknown; state?: unknown; error?: unknown };
      const cookies = parseCookies(request.headers.cookie);
      const nonceCookie = cookies[OAUTH_STATE_COOKIE];
      const clearState = buildClearOAuthStateCookie({ secure: this.config.cookieSecure });
      if (typeof query.error === "string" && query.error.length > 0) {
        reply.header("set-cookie", clearState);
        await this.audit.recordBestEffort({
          actor: { type: "operator", login: "anonymous" },
          action: "auth_login",
          target: "github",
          result: "denied",
          details: { reason: "oauth_denied" },
        });
        reply.code(403).send({ error: "OAUTH_DENIED" });
        return reply;
      }
      if (
        typeof query.code !== "string" ||
        query.code.length === 0 ||
        query.code.length > 512 ||
        typeof query.state !== "string" ||
        query.state.length < 16 ||
        query.state.length > 256 ||
        nonceCookie === undefined ||
        nonceCookie.length === 0
      ) {
        reply.header("set-cookie", clearState);
        reply.code(400).send({ error: "INVALID_REQUEST" });
        return reply;
      }
      const stateValid = await this.operatorSessions.consumeOAuthState(query.state, nonceCookie);
      if (!stateValid) {
        reply.header("set-cookie", clearState);
        await this.audit.recordBestEffort({
          actor: { type: "operator", login: "anonymous" },
          action: "auth_login",
          target: "github",
          result: "denied",
          details: { reason: "oauth_state_invalid" },
        });
        reply.code(403).send({ error: "OAUTH_STATE_INVALID" });
        return reply;
      }
      let user;
      let accessToken: string;
      let refreshToken: string | null = null;
      let expiresInSeconds: number | null = null;
      try {
        const tokens = await this.githubClient.exchangeOAuthCode(query.code);
        accessToken = tokens.accessToken;
        refreshToken = tokens.refreshToken;
        expiresInSeconds = tokens.expiresInSeconds;
        user = await this.githubClient.getAuthenticatedUser(accessToken);
      } catch {
        reply.header("set-cookie", clearState);
        await this.audit.recordBestEffort({
          actor: { type: "operator", login: "anonymous" },
          action: "auth_login",
          target: "github",
          result: "failure",
          details: { reason: "oauth_exchange_failed" },
        });
        reply.code(401).send({ error: "OAUTH_FAILED" });
        return reply;
      }
      let hasRepositoryAccess = false;
      for (const repo of this.config.allowedRepositories) {
        try {
          const access = await this.githubClient.getRepositoryAccess(
            accessToken,
            repo.owner,
            repo.name,
            user.login,
          );
          if (
            access.permission !== "none" &&
            (repo.id === undefined || access.repositoryId === repo.id)
          ) {
            hasRepositoryAccess = true;
            break;
          }
        } catch {
          // Fail closed for this repository; continue checking other allowlisted repos.
        }
      }
      if (!hasRepositoryAccess) {
        reply.header("set-cookie", clearState);
        await this.audit.recordBestEffort({
          actor: { type: "github", id: String(user.id), login: user.login },
          action: "auth_login",
          target: "github",
          result: "denied",
          details: { reason: "no_allowlisted_repository_access" },
        });
        reply.code(403).send({ error: "NOT_AUTHORIZED" });
        return reply;
      }
      const existingSessionCookie = cookies[OPERATOR_SESSION_COOKIE];
      let rotatedFrom: string | null = null;
      if (existingSessionCookie !== undefined && existingSessionCookie.startsWith("aac_os_")) {
        const existing = await this.operatorSessions.findValidByToken(existingSessionCookie, this.now());
        if (existing !== null) {
          rotatedFrom = existing.id;
          await this.operatorSessions.revokeById(existing.id);
        }
      }
      const session = await this.operatorSessions.createSession({
        githubUserId: user.id,
        githubLogin: user.login,
        oauthAccessToken: accessToken,
        oauthRefreshToken: refreshToken,
        oauthExpiresInSeconds: expiresInSeconds,
        rotatedFrom,
        nowMs: this.now(),
      });
      this.permissions.clearCache();
      const maxAgeSeconds = Math.max(
        1,
        Math.floor((Date.parse(session.expiresAt) - this.now()) / 1000),
      );
      const sessionCookie = buildOperatorSessionCookie(session.token, {
        secure: this.config.cookieSecure,
        maxAgeSeconds,
      });
      reply.header("set-cookie", [clearState, sessionCookie]);
      reply.header("cache-control", "no-store");
      await this.audit.recordBestEffort({
        actor: { type: "operator", id: String(user.id), login: user.login },
        action: "auth_login",
        target: "github",
        result: "success",
        details: { rotated: rotatedFrom !== null },
      });
      reply.code(302).header("location", "/").send();
      return reply;
    });

    this.app.register(async (instance) => {
      instance.addContentTypeParser("application/json", { parseAs: "buffer", bodyLimit: GITHUB_WEBHOOK_MAX_BYTES },
        (_request, body, done) => done(null, body));
      instance.post("/api/integrations/github/webhook", { bodyLimit: GITHUB_WEBHOOK_MAX_BYTES }, async (request, reply) => {
        if (!this.feedbackService || !this.config.githubFeedback) {
          return reply.code(404).send({ error: "FEEDBACK_DISABLED" });
        }
        try {
          if (!Buffer.isBuffer(request.body)) throw new GitHubWebhookError(415);
          const event = parseGitHubWebhook(request.body, request.headers, this.config.githubFeedback);
          const accepted = event && await this.feedbackService.enqueue(event);
          await this.audit.recordBestEffort({
            actor: { type: "github" }, action: "github_webhook", result: "success",
            correlationId: event?.deliveryId ?? null, details: { queued: Boolean(accepted) },
          });
          return reply.code(202).send({ accepted: true });
        } catch (error) {
          await this.audit.recordBestEffort({ actor: { type: "github" }, action: "github_webhook", result: "denied" });
          return reply.code(error instanceof GitHubWebhookError ? error.status : 500).send({ error: "WEBHOOK_REJECTED" });
        }
      });
    });

    const jiraWebhookBodyLimit = this.config.jira?.maxWebhookBytes ?? 256 * 1024;
    this.app.register(async (instance) => {
      instance.addContentTypeParser(
        "application/json",
        { parseAs: "buffer", bodyLimit: jiraWebhookBodyLimit },
        (_request, body, done) => {
          done(null, body);
        },
      );
      instance.post(
        "/api/integrations/jira/webhook",
        { bodyLimit: jiraWebhookBodyLimit },
        async (request, reply) => {
          if (this.config.jira === undefined || this.jiraService === null) {
            reply.code(404).send({ error: "JIRA_NOT_CONFIGURED" });
            return;
          }
          const rawContentType = request.headers["content-type"];
          const contentType = Array.isArray(rawContentType)
            ? rawContentType[0]
            : rawContentType;
          const mediaType = (contentType ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
          if (mediaType !== "application/json") {
            reply.code(415).send({ error: "UNSUPPORTED_MEDIA_TYPE" });
            return;
          }
          if (!Buffer.isBuffer(request.body)) {
            reply.code(400).send({ error: "INVALID_REQUEST" });
            return;
          }
          const result = await this.jiraService.ingestWebhook({
            rawBody: request.body,
            signature: request.headers["x-hub-signature"],
            deliveryId: request.headers["x-atlassian-webhook-identifier"],
            contentType: request.headers["content-type"],
          });
          reply.code(result.statusCode).send(result.body);
        },
      );
    });

    const requireOperator = this.requireOperator;

    this.app.get("/api/runs", { preHandler: requireOperator }, async (request, reply) => {
      const query = request.query as {
        limit?: unknown;
        jiraIssueId?: unknown;
        jiraIssueKey?: unknown;
        jiraSiteKey?: unknown;
      };
      let limit = this.config.defaultPageLimit;
      if (query.limit !== undefined) {
        if (typeof query.limit !== "string" || !/^\d+$/.test(query.limit)) {
          reply.code(400).send({ error: "INVALID_QUERY" });
          return;
        }
        const parsed = Number(query.limit);
        if (parsed < 1) {
          reply.code(400).send({ error: "INVALID_QUERY" });
          return;
        }
        limit = Math.min(parsed, this.config.maxPageLimit);
      }
      const jiraFilter: {
        jiraIssueId?: string;
        jiraIssueKey?: string;
        jiraSiteKey?: string;
      } = {};
      if (query.jiraIssueId !== undefined) {
        if (
          typeof query.jiraIssueId !== "string" ||
          !/^[A-Za-z0-9_.:-]{1,100}$/.test(query.jiraIssueId)
        ) {
          reply.code(400).send({ error: "INVALID_QUERY" });
          return;
        }
        jiraFilter.jiraIssueId = query.jiraIssueId;
      }
      if (query.jiraIssueKey !== undefined) {
        if (
          typeof query.jiraIssueKey !== "string" ||
          !/^[A-Za-z0-9_-]{1,100}$/.test(query.jiraIssueKey)
        ) {
          reply.code(400).send({ error: "INVALID_QUERY" });
          return;
        }
        jiraFilter.jiraIssueKey = query.jiraIssueKey;
      }
      if (query.jiraSiteKey !== undefined) {
        if (
          typeof query.jiraSiteKey !== "string" ||
          !/^[A-Za-z0-9._-]{1,64}$/.test(query.jiraSiteKey)
        ) {
          reply.code(400).send({ error: "INVALID_QUERY" });
          return;
        }
        jiraFilter.jiraSiteKey = query.jiraSiteKey;
      }
      const enrich = async (runs: RunSummary[], roleFor: (run: RunSummary) => Role | null) => {
        const feedback = await this.feedbackFor(runs, roleFor, this.pool);
        return runs.map((run) => {
          const jiraSync = this.enrichJiraSync(run.jiraSync);
          const prFeedback = feedback?.get(run.id);
          return { ...run, ...(jiraSync ? { jiraSync } : {}), ...(prFeedback ? { prFeedback } : {}) };
        });
      };
      const actor = this.actorOf(request);
      if (actor.type === "dev-token" && !this.config.production) {
        const runs = await this.runs.listSummaries(limit, jiraFilter);
        return { runs: await enrich(runs, () => "admin") };
      }
      let accessible: Array<{ owner: string; name: string; id: number; role: Role }>;
      try {
        accessible = await this.viewRepositoriesFor(actor);
      } catch (error) {
        if (error instanceof OperatorSessionExpiredError) {
          await this.handleSessionExpired(reply, actor, "list_runs");
          return;
        }
        throw error;
      }
      const runs = await this.runs.listSummaries(limit, {
        repositories: accessible.map((repo) => ({ owner: repo.owner, name: repo.name })),
        ...jiraFilter,
      });
      const roleFor = ({ repository }: RunSummary) => accessible.find((repo) =>
        repo.id === repository.id && repo.owner === repository.owner && repo.name === repository.name,
      )?.role ?? null;
      return { runs: await enrich(runs, roleFor) };
    });

    this.app.get("/api/runs/:id", { preHandler: requireOperator }, async (request, reply) => {
      const authorized = await this.viewableRun(request, reply);
      if (!authorized) return;
      return { run: await this.runDetail(authorized.run, authorized.role) };
    });

    this.app.get("/api/runs/:id/snapshot", { preHandler: requireOperator }, async (request, reply) => {
      reply.header("cache-control", "no-store");
      const authorized = await this.viewableRun(request, reply);
      if (!authorized) return;
      try {
        // Don't hold a DB transaction across the external permission check.
        const snapshot = await withTransaction(this.pool, async (client) => {
          await client.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY");
          const run = await this.runs.findById(authorized.run.id, client);
          if (
            !run ||
            run.repositoryId !== authorized.run.repositoryId ||
            run.repositoryOwner !== authorized.run.repositoryOwner ||
            run.repositoryName !== authorized.run.repositoryName
          ) {
            return null;
          }
          const detail = await this.runDetail(run, authorized.role, client);
          const state = await reduceRunSnapshot(client, run.id, run.latestSequence);
          return { run: detail, state, atSequence: run.latestSequence };
        });
        if (!snapshot) return reply.code(404).send({ error: "RUN_NOT_FOUND" });
        return reply.type("application/json").send(serializeRunSnapshot(snapshot));
      } catch (error) {
        if (!(error instanceof SnapshotError)) throw error;
        return reply.code(error.code === "SNAPSHOT_TOO_LARGE" ? 413 : 409).send({ error: error.code });
      }
    });

    this.app.get(
      "/api/runs/:id/events",
      { preHandler: requireOperator },
      async (request, reply) => {
        const authorized = await this.viewableRun(request, reply);
        if (!authorized) return;
        const { run } = authorized;
        const id = run.id;
        const query = request.query as { after?: unknown; limit?: unknown };
        let after = 0;
        if (query.after !== undefined) {
          if (typeof query.after !== "string" || !/^\d+$/.test(query.after)) {
            reply.code(400).send({ error: "INVALID_QUERY" });
            return;
          }
          const parsed = Number(query.after);
          if (!Number.isSafeInteger(parsed)) {
            reply.code(400).send({ error: "INVALID_QUERY" });
            return;
          }
          after = parsed;
        }
        let limit = this.config.defaultPageLimit;
        if (query.limit !== undefined) {
          if (typeof query.limit !== "string" || !/^\d+$/.test(query.limit)) {
            reply.code(400).send({ error: "INVALID_QUERY" });
            return;
          }
          const parsed = Number(query.limit);
          if (parsed < 1) {
            reply.code(400).send({ error: "INVALID_QUERY" });
            return;
          }
          limit = Math.min(parsed, this.config.maxPageLimit);
        }
        const page = await this.events.eventsAfter(id, after, limit);
        const lastSequence = page.events.at(-1)?.sequence ?? after;
        return {
          runId: id,
          events: page.events,
          after,
          limit,
          nextAfter: lastSequence,
          hasMore: page.hasMore,
          latestSequence: page.latestSequence,
          oldestSequence: page.oldestSequence,
        };
      },
    );

    this.app.post(
      "/api/runs",
      { preHandler: requireOperator },
      async (request, reply) => {
        const actor = this.actorOf(request);
        const first = DispatchFirstPassSchema.safeParse(request.body);
        if (!first.success) {
          reply.code(400).send({ error: "INVALID_REQUEST" });
          return;
        }
        const [owner, name] = first.data.repository.split("/");
        if (owner === undefined || name === undefined) {
          reply.code(400).send({ error: "INVALID_REQUEST" });
          return;
        }
        const allowed = findAllowedRepository(this.config, owner, name);
        if (allowed === null) {
          await this.audit.recordBestEffort({
            actor: { type: actor.type, id: actor.userId, login: actor.login },
            action: "run_dispatch",
            target: "dispatch",
            result: "denied",
            details: { reason: "repository_not_allowed" },
          });
          reply.code(403).send({ error: "REPOSITORY_NOT_ALLOWED" });
          return;
        }
        if (
          !(await this.requireRole(
            request,
            reply,
            { owner: allowed.owner, name: allowed.name, ...(allowed.id !== undefined ? { id: allowed.id } : {}) },
            "dispatch",
          ))
        ) {
          return;
        }
        const rawIdempotency = request.headers["idempotency-key"];
        const idempotencyKey = Array.isArray(rawIdempotency)
          ? rawIdempotency[0]
          : rawIdempotency;
        try {
          const result = await this.dispatchService.dispatch(
            request.body,
            { id: actor.userId, login: actor.login, type: actor.type },
            idempotencyKey,
          );
          reply.code(result.statusCode).send(result.body);
        } catch (error) {
          this.handleDispatchError(reply, error);
        }
      },
    );

    this.app.post(
      "/api/runs/:id/verification-exception",
      { preHandler: requireOperator },
      async (request, reply) => {
        const { id } = request.params as { id?: string };
        if (id === undefined || !UUID_PATTERN.test(id)) {
          reply.code(404).send({ error: "RUN_NOT_FOUND" });
          return;
        }
        const run = await this.runs.findById(id);
        if (!run) {
          reply.code(404).send({ error: "RUN_NOT_FOUND" });
          return;
        }
        if (run.endedAt !== null || run.result !== null) {
          reply.code(409).send({ error: "RUN_ALREADY_FINISHED" });
          return;
        }
        const role = await this.requireRole(
          request,
          reply,
          { owner: run.repositoryOwner, name: run.repositoryName, id: run.repositoryId },
          "verification_exception",
          run.id,
        );
        if (role === null) return;
        const body = request.body as { reason?: unknown } | null | undefined;
        if (
          typeof body !== "object" ||
          body === null ||
          typeof body.reason !== "string" ||
          body.reason.trim().length === 0 ||
          body.reason.length > 500 ||
          body.reason.includes("\0")
        ) {
          reply.code(400).send({ error: "INVALID_REQUEST" });
          return;
        }
        const actor = this.actorOf(request);
        const result = await this.orchestration.recordVerificationException(run.id, {
          reason: body.reason.trim(),
          actorType: actor.type === "dev-token" ? "dev-token" : "operator",
          actorId: actor.userId,
          actorLogin: actor.login,
          actorRole: role,
        });
        if (result === null) {
          await this.audit.recordBestEffort({
            actor: { type: actor.type, id: actor.userId, login: actor.login },
            runId: run.id,
            action: "verification_exception",
            target: run.id,
            result: "denied",
            details: { reason: "followup_requires_verification", role },
          });
          reply.code(409).send({ error: "FOLLOWUP_REQUIRES_VERIFICATION" });
          return;
        }
        await this.audit.recordBestEffort({
          actor: { type: actor.type, id: actor.userId, login: actor.login },
          runId: run.id,
          action: "verification_exception",
          target: run.id,
          result: "success",
          details: { exceptionId: result.exception.id, role },
        });
        const refreshed = (await this.runs.findById(run.id)) ?? run;
        return {
          run: {
            ...toRunDetail(refreshed),
            orchestration: result.snapshot,
          },
          exception: result.exception,
        };
      },
    );

    this.app.post("/api/runs/:id/iterate", { preHandler: requireOperator }, async (request, reply) => {
      const { id } = request.params as { id: string };
      const run = UUID_PATTERN.test(id) ? await this.runs.findById(id) : null;
      if (!run) return reply.code(404).send({ error: "RUN_NOT_FOUND" });
      const repository = { owner: run.repositoryOwner, name: run.repositoryName, id: run.repositoryId };
      if (!await this.requireRole(request, reply, repository, "iterate", run.id)) return;
      const { type, userId, login } = this.actorOf(request);
      const audit = { actor: { type, id: userId, login }, runId: run.id, action: "run_iterate" };
      try {
        if (!this.feedbackService || !this.config.githubFeedback?.repositories.some((repo) =>
          repo.id === repository.id && repo.owner === repository.owner && repo.name === repository.name)) {
          throw new DispatchError(404, "FEEDBACK_DISABLED", "Iteration unavailable");
        }
        const key = request.headers["idempotency-key"];
        if (typeof key !== "string" || !z.object({}).strict().optional().safeParse(request.body).success ||
            !z.object({}).strict().safeParse(request.query).success) {
          throw new DispatchError(400, "INVALID_REQUEST", "Provide only an Idempotency-Key header");
        }
        const runId = await this.feedbackService.iterate(run.id, audit.actor, key);
        await this.audit.recordBestEffort({ ...audit, result: "success", target: runId });
        return reply.code(202).send({ runId });
      } catch (error) {
        const code = error instanceof DispatchError ? error.code : "INTERNAL_ERROR";
        await this.audit.recordBestEffort({ ...audit, result: "denied", details: { code } });
        this.handleDispatchError(reply, error);
      }
    });

    this.app.post(
      "/api/runs/:id/cancel",
      { preHandler: requireOperator },
      async (request, reply) => {
        const { id } = request.params as { id?: string };
        if (id === undefined || !UUID_PATTERN.test(id)) {
          reply.code(404).send({ error: "RUN_NOT_FOUND" });
          return;
        }
        const run = await this.runs.findById(id);
        if (!run) {
          reply.code(404).send({ error: "RUN_NOT_FOUND" });
          return;
        }
        if (
          !(await this.requireRole(
            request,
            reply,
            { owner: run.repositoryOwner, name: run.repositoryName, id: run.repositoryId },
            "cancel",
            run.id,
          ))
        ) {
          return;
        }
        const actor = this.actorOf(request);
        try {
          const result = await this.dispatchService.cancelRun(
            run.id,
            { id: actor.userId, login: actor.login, type: actor.type },
            request.id,
          );
          reply.code(result.statusCode).send(result.body);
        } catch (error) {
          this.handleDispatchError(reply, error);
        }
      },
    );

    this.app.post(
      "/api/runs/:id/jira-sync/retry",
      { preHandler: requireOperator },
      async (request, reply) => {
        const { id } = request.params as { id?: string };
        if (id === undefined || !UUID_PATTERN.test(id)) {
          reply.code(404).send({ error: "RUN_NOT_FOUND" });
          return;
        }
        const run = await this.runs.findById(id);
        if (!run) {
          reply.code(404).send({ error: "RUN_NOT_FOUND" });
          return;
        }
        if (
          !(await this.requireRole(
            request,
            reply,
            { owner: run.repositoryOwner, name: run.repositoryName, id: run.repositoryId },
            "jira_sync_retry",
            run.id,
          ))
        ) {
          return;
        }
        if (this.config.jira === undefined || this.jiraSyncService === null) {
          reply.code(404).send({ error: "JIRA_NOT_CONFIGURED" });
          return;
        }
        if (run.workItemId === null) {
          reply.code(409).send({ error: "JIRA_SYNC_NOT_APPLICABLE" });
          return;
        }
        const actor = this.actorOf(request);
        const retried = await this.jiraSyncService.retryLatestDeadLetter(run.workItemId, {
          type: actor.type,
          id: actor.userId,
          login: actor.login,
        });
        if (retried === null) {
          reply.code(409).send({ error: "NO_DEAD_LETTER_OPERATION" });
          return;
        }
        const sync = await this.jiraOutbox.syncSnapshotForWorkItem(run.workItemId);
        const enriched = this.enrichJiraSync(sync);
        return {
          retried: true,
          operation: {
            id: retried.id,
            state: retried.state,
            desiredState: retried.desiredState,
            desiredVersion: retried.desiredVersion,
            attempts: retried.attempts,
          },
          ...(enriched !== undefined ? { sync: enriched } : {}),
        };
      },
    );

    this.app.get(
      "/api/audit",
      { preHandler: requireOperator },
      async (request, reply) => {
        const actor = this.actorOf(request);
        const query = request.query as { runId?: unknown; limit?: unknown };
        let limit = 100;
        if (query.limit !== undefined) {
          if (typeof query.limit !== "string" || !/^\d+$/.test(query.limit)) {
            reply.code(400).send({ error: "INVALID_QUERY" });
            return;
          }
          limit = Math.min(Math.max(Number(query.limit), 1), 1_000);
        }
        if (query.runId !== undefined) {
          if (typeof query.runId !== "string" || !UUID_PATTERN.test(query.runId)) {
            reply.code(400).send({ error: "INVALID_QUERY" });
            return;
          }
          const run = await this.runs.findById(query.runId);
          if (!run) {
            reply.code(404).send({ error: "RUN_NOT_FOUND" });
            return;
          }
          if (
            !(await this.requireRole(
              request,
              reply,
              { owner: run.repositoryOwner, name: run.repositoryName, id: run.repositoryId },
              "audit",
              run.id,
            ))
          ) {
            return;
          }
          const records = (await this.audit.listRecent(1_000)).filter((record) => record.runId === query.runId);
          return { records: records.slice(0, limit) };
        }
        if (!(await this.requireAdminAnyRepository(request, reply))) return;
        void actor;
        return { records: await this.audit.listRecent(limit) };
      },
    );

    this.app.get(
      "/api/metrics",
      { preHandler: requireOperator },
      async (request, reply) => {
        if (!(await this.requireAdminAnyRepository(request, reply))) return;
        const query = request.query as { format?: unknown };
        if (query.format === "prometheus") {
          reply.type("text/plain; version=0.0.4; charset=utf-8");
          return reply.send(this.metrics.renderPrometheus());
        }
        return { metrics: this.metrics.snapshot() };
      },
    );

    this.app.post(
      "/api/runner/checkout-grant",
      { bodyLimit: 16 * 1024 },
      async (request, reply) => {
        reply.header("cache-control", "no-store");
        const bearer = parseBearerToken(request.headers.authorization);
        try {
          const grant = await this.checkoutGrants.issue(request.body, bearer);
          reply.code(200).send(grant);
        } catch (error) {
          if (error instanceof CheckoutGrantError) {
            await this.audit.recordBestEffort({
              actor: { type: "runner", login: "checkout_grant" },
              action: "checkout_grant",
              target: "checkout_grant",
              result: error.status >= 500 ? "failure" : "denied",
              details: { code: error.code, status: error.status },
            });
            reply.code(error.status).send({ error: error.code, message: error.message });
            return;
          }
          reply.code(500).send({ error: "INTERNAL_ERROR" });
        }
      },
    );

    this.app.post(
      "/api/runner/publication/candidates",
      { bodyLimit: 512 * 1024 },
      async (request, reply) => {
        const auth = await this.authenticateRunnerSession(request, reply);
        if (auth === null) return;
        const run = await this.runs.findById(auth.session.runId);
        if (!run) {
          reply.code(404).send({ error: "RUN_NOT_FOUND" });
          return;
        }
        if (run.repositoryId !== auth.session.repositoryId) {
          reply.code(403).send({ error: "FORBIDDEN" });
          return;
        }
        const parsed = RunnerPublicationCandidateSubmissionSchema.safeParse(request.body);
        if (!parsed.success) {
          reply.code(400).send({ error: "PUBLICATION_INVALID" });
          return;
        }
        try {
          const result = await this.publications.createCandidateForRun(run, parsed.data);
          reply.code(result.created ? 201 : 200).send({ publication: result.snapshot });
        } catch (error) {
          this.handlePublicationError(reply, error);
        }
      },
    );

    this.app.put(
      "/api/runner/publication-requests/:requestId/bundle",
      { bodyLimit: Math.ceil(PUBLICATION_LIMITS.maxBundleBytes * 1.5) + 1_048_576 },
      async (request, reply) => {
        const { requestId } = request.params as { requestId?: string };
        if (requestId === undefined || !UUID_PATTERN.test(requestId)) {
          reply.code(400).send({ error: "INVALID_REQUEST" });
          return;
        }
        const auth = await this.authenticateRunnerSession(request, reply);
        if (auth === null) return;
        const run = await this.runs.findById(auth.session.runId);
        if (!run) {
          reply.code(404).send({ error: "RUN_NOT_FOUND" });
          return;
        }
        if (run.repositoryId !== auth.session.repositoryId) {
          reply.code(403).send({ error: "FORBIDDEN" });
          return;
        }
        try {
          const result = await this.publications.storeBundle(run, requestId, request.body);
          reply.code(result.idempotent ? 200 : 201).send({
            publication: result.snapshot,
            idempotent: result.idempotent,
          });
        } catch (error) {
          this.handlePublicationError(reply, error);
        }
      },
    );

    this.app.post(
      "/api/runner/publication-requests/:requestId/failure",
      { bodyLimit: 64 * 1024 },
      async (request, reply) => {
        const { requestId } = request.params as { requestId?: string };
        if (requestId === undefined || !UUID_PATTERN.test(requestId)) {
          reply.code(400).send({ error: "INVALID_REQUEST" });
          return;
        }
        const auth = await this.authenticateRunnerSession(request, reply);
        if (auth === null) return;
        const run = await this.runs.findById(auth.session.runId);
        if (!run) {
          reply.code(404).send({ error: "RUN_NOT_FOUND" });
          return;
        }
        if (run.repositoryId !== auth.session.repositoryId) {
          reply.code(403).send({ error: "FORBIDDEN" });
          return;
        }
        try {
          const snapshot = await this.publications.reportRunnerFailure(
            run,
            requestId,
            request.body,
          );
          reply.code(200).send({ publication: snapshot });
        } catch (error) {
          this.handlePublicationError(reply, error);
        }
      },
    );

    this.app.put(
      "/api/runner/checkpoints/:checkpointId",
      { bodyLimit: Math.ceil(CHECKPOINT_LIMITS.maxTotalBytes * 1.5) + 1_048_576 },
      async (request, reply) => {
        if (this.artifactStore === null) {
          reply.code(503).send({ error: "ARTIFACT_STORE_UNAVAILABLE" });
          return;
        }
        const { checkpointId } = request.params as { checkpointId?: string };
        if (checkpointId === undefined || !UUID_PATTERN.test(checkpointId)) {
          reply.code(400).send({ error: "INVALID_REQUEST" });
          return;
        }
        const auth = await this.authenticateRunnerSession(request, reply);
        if (auth === null) return;
        const run = await this.runs.findById(auth.session.runId);
        if (!run) {
          reply.code(404).send({ error: "RUN_NOT_FOUND" });
          return;
        }
        if (run.endedAt !== null || run.result !== null) {
          reply.code(409).send({ error: "RUN_ALREADY_FINISHED" });
          return;
        }
        const parsed = CheckpointUploadSchema.safeParse(request.body);
        if (!parsed.success) {
          reply.code(400).send({ error: "CHECKPOINT_INVALID" });
          return;
        }
        const { summary, artifacts } = parsed.data;
        if (summary.checkpointId !== checkpointId) {
          reply.code(400).send({ error: "CHECKPOINT_INVALID" });
          return;
        }
        if (summary.sourceRunId !== run.id) {
          reply.code(403).send({ error: "CHECKPOINT_INVALID" });
          return;
        }
        if (
          summary.baseSha !== run.sha ||
          summary.repository === null ||
          summary.repository.owner !== run.repositoryOwner ||
          summary.repository.name !== run.repositoryName ||
          summary.repository.id !== run.repositoryId
        ) {
          reply.code(400).send({ error: "CHECKPOINT_INVALID" });
          return;
        }
        const latestState = await this.events.latestRunState(run.id);
        if (latestState !== null) {
          const safe =
            (latestState.status === "ready" || latestState.status === "stopping") &&
            latestState.agentActive === false &&
            latestState.pendingDialogIds.length === 0 &&
            latestState.queue.steering.length === 0 &&
            latestState.queue.followUp.length === 0;
          if (!safe) {
            reply.code(409).send({ error: "CHECKPOINT_UNSAFE_BOUNDARY" });
            return;
          }
        }
        const manifestByName = new Map(summary.artifacts.map((artifact) => [artifact.name, artifact]));
        if (manifestByName.size !== summary.artifacts.length || manifestByName.size !== artifacts.length) {
          reply.code(400).send({ error: "CHECKPOINT_INVALID" });
          return;
        }
        const decoded: Array<{ name: string; data: Buffer; bytes: number; sha256: string }> = [];
        const names = new Set<string>();
        let totalBytes = 0;
        for (const artifact of artifacts) {
          if (names.has(artifact.name)) {
            reply.code(400).send({ error: "CHECKPOINT_INVALID" });
            return;
          }
          names.add(artifact.name);
          if (!CHECKPOINT_ARTIFACT_DATA_PATTERN.test(artifact.data)) {
            reply.code(400).send({ error: "CHECKPOINT_INVALID" });
            return;
          }
          let data: Buffer;
          try {
            data = Buffer.from(artifact.data, "base64");
          } catch {
            reply.code(400).send({ error: "CHECKPOINT_INVALID" });
            return;
          }
          if (data.byteLength > CHECKPOINT_LIMITS.maxArtifactBytes) {
            reply.code(413).send({ error: "CHECKPOINT_TOO_LARGE" });
            return;
          }
          totalBytes += data.byteLength;
          if (totalBytes > CHECKPOINT_LIMITS.maxTotalBytes) {
            reply.code(413).send({ error: "CHECKPOINT_TOO_LARGE" });
            return;
          }
          const sha256 = createHash("sha256").update(data).digest("hex");
          const manifest = manifestByName.get(artifact.name);
          if (
            manifest === undefined ||
            manifest.bytes !== data.byteLength ||
            manifest.sha256 !== sha256
          ) {
            reply.code(400).send({ error: "CHECKPOINT_INVALID" });
            return;
          }
          decoded.push({ name: artifact.name, data, bytes: data.byteLength, sha256 });
        }
        const existing = await this.checkpoints.findById(checkpointId);
        if (existing !== null) {
          if (existing.sourceRunId !== run.id) {
            reply.code(409).send({ error: "CHECKPOINT_INVALID" });
            return;
          }
          const existingByName = new Map(
            existing.artifacts.map((artifact) => [artifact.name, `${artifact.bytes}:${artifact.sha256}`]),
          );
          const sameManifest =
            existingByName.size === manifestByName.size &&
            summary.artifacts.every(
              (artifact) => existingByName.get(artifact.name) === `${artifact.bytes}:${artifact.sha256}`,
            );
          if (!sameManifest) {
            reply.code(409).send({ error: "CHECKPOINT_INVALID" });
            return;
          }
          reply.code(200).send({ checkpoint: existing.summary, idempotent: true });
          return;
        }
        // A failed upload must only clean up its own files, even if a retry has succeeded.
        const prefix = `checkpoints/${checkpointId}/${randomUUID()}`;
        const storedArtifacts: Array<{ name: string; bytes: number; sha256: string; storageKey: string }> = [];
        try {
          for (const artifact of decoded) {
            const storageKey = `${prefix}/${artifact.name}.aac`;
            const stored = await this.artifactStore.put(storageKey, artifact.data);
            storedArtifacts.push({
              name: artifact.name,
              bytes: stored.bytes,
              sha256: stored.sha256,
              storageKey,
            });
          }
          const expiresAt = new Date(
            this.now() + this.config.runRetentionDays * 24 * 60 * 60 * 1000,
          ).toISOString();
          // Only expose an available checkpoint once its complete manifest is durable.
          const saved = await withTransaction(this.pool, async (client) => {
            const locked = await this.publications.repo.lockRun(client, run.id);
            if (!locked?.active || locked.stopped) return false;
            if (summary.reason === "checkpoint_inactivity" && await this.publications.repo.lockActiveByRunId(client, run.id)) {
              return false;
            }
            await this.checkpoints.create(summary, storedArtifacts, expiresAt, client);
            return true;
          });
          if (!saved) {
            await this.artifactStore.deletePrefix(prefix).catch(() => undefined);
            reply.code(409).send({ error: "CHECKPOINT_UNSAFE_BOUNDARY" });
            return;
          }
        } catch {
          await this.artifactStore.deletePrefix(prefix).catch(() => undefined);
          reply.code(500).send({ error: "CHECKPOINT_STORE_FAILED" });
          return;
        }
        this.metrics.inc("checkpoints_created_total");
        this.metrics.inc("checkpoint_bytes_total", decoded.reduce((sum, item) => sum + item.bytes, 0));
        this.metrics.set(
          "artifact_store_bytes",
          await this.artifactStore.usageBytes().catch(() => 0),
        );
        await this.audit.recordBestEffort({
          actor: {
            type: "runner",
            id: String(run.repositoryId),
            login: `${run.repositoryOwner}/${run.repositoryName}`,
          },
          runId: run.id,
          action: "checkpoint_created",
          target: checkpointId,
          result: "success",
          details: {
            checkpointId,
            artifactCount: decoded.length,
            bytes: decoded.reduce((sum, item) => sum + item.bytes, 0),
            reason: summary.reason,
          },
        });
        reply.code(201).send({ checkpoint: summary });
      },
    );

    this.app.get(
      "/api/runner/checkpoints/:checkpointId",
      async (request, reply) => {
        if (this.artifactStore === null) {
          reply.code(503).send({ error: "ARTIFACT_STORE_UNAVAILABLE" });
          return;
        }
        const { checkpointId } = request.params as { checkpointId?: string };
        if (checkpointId === undefined || !UUID_PATTERN.test(checkpointId)) {
          reply.code(400).send({ error: "INVALID_REQUEST" });
          return;
        }
        const auth = await this.authenticateRunnerSession(request, reply);
        if (auth === null) return;
        const run = await this.runs.findById(auth.session.runId);
        if (!run) {
          reply.code(404).send({ error: "RUN_NOT_FOUND" });
          return;
        }
        if (run.resumeFromCheckpointId !== checkpointId) {
          reply.code(403).send({ error: "FORBIDDEN" });
          return;
        }
        const checkpoint = await this.checkpoints.findById(checkpointId);
        if (!checkpoint) {
          reply.code(404).send({ error: "CHECKPOINT_NOT_FOUND" });
          return;
        }
        if (
          checkpoint.status === "expired" ||
          checkpoint.status === "revoked" ||
          Date.parse(checkpoint.expiresAt) <= this.now()
        ) {
          reply.code(409).send({ error: "CHECKPOINT_UNAVAILABLE" });
          return;
        }
        if (
          checkpoint.summary.repository === null ||
          checkpoint.summary.repository.owner !== run.repositoryOwner ||
          checkpoint.summary.repository.name !== run.repositoryName ||
          checkpoint.summary.repository.id !== run.repositoryId
        ) {
          reply.code(403).send({ error: "CHECKPOINT_INVALID" });
          return;
        }
        const artifacts: Array<{ name: string; data: string }> = [];
        let totalBytes = 0;
        try {
          for (const artifact of checkpoint.artifacts) {
            const data = await this.artifactStore.get(artifact.storageKey);
            if (data === null) {
              reply.code(500).send({ error: "CHECKPOINT_CORRUPT" });
              return;
            }
            totalBytes += data.byteLength;
            if (
              data.byteLength !== artifact.bytes ||
              createHash("sha256").update(data).digest("hex") !== artifact.sha256 ||
              totalBytes > CHECKPOINT_LIMITS.maxTotalBytes
            ) {
              reply.code(500).send({ error: "CHECKPOINT_CORRUPT" });
              return;
            }
            artifacts.push({ name: artifact.name, data: data.toString("base64") });
          }
        } catch {
          reply.code(500).send({ error: "CHECKPOINT_CORRUPT" });
          return;
        }
        this.metrics.inc("checkpoint_downloads_total");
        await this.audit.recordBestEffort({
          actor: { type: "runner", login: `${run.repositoryOwner}/${run.repositoryName}` },
          runId: run.id,
          action: "checkpoint_download",
          target: checkpointId,
          result: "success",
          details: { checkpointId, artifactCount: artifacts.length, bytes: totalBytes },
        });
        return { checkpoint: checkpoint.summary, artifacts };
      },
    );

    this.app.get(
      "/ws",
      {
        websocket: true,
        preValidation: async (request, reply) => {
          if (!this.checkOriginAndQuery(request, reply)) return;
          const actor = await this.authenticateOperator(request);
          if (actor === null) {
            reply.code(401).send({ error: "UNAUTHORIZED" });
            return;
          }
          const query = request.query as { runId?: unknown };
          if (typeof query.runId !== "string" || !UUID_PATTERN.test(query.runId)) {
            reply.code(400).send({ error: "RUN_ID_REQUIRED" });
            return;
          }
          const run = await this.runs.findById(query.runId);
          if (!run) {
            reply.code(404).send({ error: "RUN_NOT_FOUND" });
            return;
          }
          let role: Role | null;
          try {
            role = await this.roleFor(actor, {
              owner: run.repositoryOwner,
              name: run.repositoryName,
              id: run.repositoryId,
            });
          } catch (error) {
            if (error instanceof OperatorSessionExpiredError) {
              await this.handleSessionExpired(reply, actor, "websocket_connect", run.id);
              return;
            }
            throw error;
          }
          if (!isAuthorizedForAction(role, "view")) {
            await this.audit.recordBestEffort({
              actor: { type: actor.type, id: actor.userId, login: actor.login },
              runId: run.id,
              action: "websocket_connect",
              target: run.id,
              result: "denied",
              details: { repository: `${run.repositoryOwner}/${run.repositoryName}` },
            });
            reply.code(403).send({ error: "FORBIDDEN" });
            return;
          }
          (request as AuthenticatedRequest).aacActor = actor;
          (request as AuthenticatedRequest).aacRole = role;
        },
      },
      (socket: WebSocket, request: FastifyRequest) => {
        const query = request.query as { runId?: string };
        const req = request as AuthenticatedRequest;
        if (typeof query.runId !== "string" || req.aacActor === undefined) {
          try {
            socket.close(1008, "runId required");
          } catch {
            // Ignore.
          }
          return;
        }
        void this.operatorManager.handleConnection(
          socket,
          query.runId,
          req.aacActor,
          req.aacRole ?? null,
        );
      },
    );

    this.app.get(
      "/runner",
      {
        websocket: true,
        preValidation: async (request, reply) => {
          if (hasTokenQueryParameter(request.raw.url)) {
            reply.code(400).send({ error: "TOKEN_IN_QUERY_NOT_ALLOWED" });
            return;
          }
          if (
            request.headers.origin !== undefined &&
            !isAllowedOrigin(request.headers.origin, this.config.publicUrl, request.headers.host)
          ) {
            reply.code(403).send({ error: "ORIGIN_NOT_ALLOWED" });
            return;
          }
          const auth = await this.resolveRunnerHandshakeAuth(request);
          if (auth === null) {
            this.metrics.inc("runner_handshake_rejected_total");
            reply.code(401).send({ error: "UNAUTHORIZED" });
            return;
          }
          (request as AuthenticatedRequest).aacRunnerAuth = auth;
        },
      },
      (socket: WebSocket, request: FastifyRequest) => {
        const req = request as AuthenticatedRequest;
        const runTimer = request.headers[RUN_TIMER_HEADER] === "1"
          ? { checkpointStorage: this.artifactStore !== null } : undefined;
        this.runnerManager.handleConnection(socket, req.aacRunnerAuth ?? { kind: "dev-token" }, runTimer);
      },
    );
  }

  async runRetentionCleanup(): Promise<ReturnType<typeof runRetentionCleanup>> {
    const deps: RetentionDeps = {
      pool: this.pool,
      config: this.config,
      store: this.artifactStore,
      audit: this.audit,
      now: this.now,
    };
    return runRetentionCleanup(deps);
  }
}

export { GitHubApiError };

export function toSummary(run: Parameters<typeof toRunSummary>[0]): ReturnType<typeof toRunSummary> {
  return toRunSummary(run);
}

export function isUuid(value: string): boolean {
  return UUID_PATTERN.test(value);
}

export function configHasWebDir(config: ControlPlaneConfig): boolean {
  return config.webDir !== undefined;
}
