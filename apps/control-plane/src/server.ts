import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import fastifyStatic from "@fastify/static";
import websocket from "@fastify/websocket";
import type { Pool } from "pg";
import type { WebSocket } from "ws";
import { LIMITS, PROTOCOL_VERSION } from "@agent-actions-console/protocol";
import {
  buildClearSessionCookie,
  buildSessionCookie,
  hasTokenQueryParameter,
  isAllowedOrigin,
  isOperatorAuthorized,
  isRunnerAuthorized,
  safeEqual,
} from "./auth.js";
import { CommandsRepository } from "./commands/repository.js";
import type { ControlPlaneConfig } from "./config.js";
import { createPool } from "./db/pool.js";
import { runMigrations } from "./db/migrations.js";
import { EventsRepository } from "./events/repository.js";
import { OperatorSocketManager } from "./relay/operator-socket.js";
import { RunnerSocketManager } from "./relay/runner-socket.js";
import { RunRegistry } from "./relay/run-registry.js";
import { RunsRepository, toRunDetail, toRunSummary } from "./runs/repository.js";

export interface ControlPlaneServerOptions {
  config: ControlPlaneConfig;
  pool?: Pool;
  skipMigrations?: boolean;
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function hasHtmlAccept(accept: string | undefined): boolean {
  return accept !== undefined && (accept.includes("text/html") || accept.includes("*/*"));
}

export class ControlPlaneServer {
  readonly config: ControlPlaneConfig;
  readonly pool: Pool;
  readonly registry = new RunRegistry();
  readonly runs: RunsRepository;
  readonly events: EventsRepository;
  readonly commands: CommandsRepository;
  readonly runnerManager: RunnerSocketManager;
  readonly operatorManager: OperatorSocketManager;
  private readonly app: FastifyInstance;
  private readonly ownsPool: boolean;
  private readonly skipMigrations: boolean;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private listening = false;
  private closing = false;
  private actualPort = 0;
  private indexHtml: string | null = null;
  private readonly resolveClosed: () => void;
  readonly closed: Promise<void>;
  private closePromise: Promise<void> | null = null;

  constructor(options: ControlPlaneServerOptions) {
    this.config = options.config;
    this.ownsPool = options.pool === undefined;
    this.pool = options.pool ?? createPool({
      connectionString: this.config.databaseUrl,
      ssl: this.config.databaseSsl,
    });
    this.skipMigrations = options.skipMigrations === true;

    this.runs = new RunsRepository(this.pool);
    this.events = new EventsRepository(this.pool);
    this.commands = new CommandsRepository(this.pool);
    const deps = {
      config: this.config,
      pool: this.pool,
      registry: this.registry,
      runs: this.runs,
      events: this.events,
      commands: this.commands,
    };
    this.runnerManager = new RunnerSocketManager(deps);
    this.operatorManager = new OperatorSocketManager(deps);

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
      this.operatorManager.closeAll();
      this.runnerManager.closeAll();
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

  private operatorAuth(request: FastifyRequest, reply: FastifyReply): boolean {
    if (hasTokenQueryParameter(request.raw.url)) {
      reply.code(400).send({ error: "TOKEN_IN_QUERY_NOT_ALLOWED" });
      return false;
    }
    if (!isOperatorAuthorized(request.headers, this.config.operatorToken)) {
      reply.code(401).send({ error: "UNAUTHORIZED" });
      return false;
    }
    if (!isAllowedOrigin(request.headers.origin, this.config.publicUrl, request.headers.host)) {
      reply.code(403).send({ error: "ORIGIN_NOT_ALLOWED" });
      return false;
    }
    return true;
  }

  private registerRoutes(): void {
    this.app.get("/healthz", async () => ({
      ok: true,
      service: "agent-actions-console-control-plane",
      protocolVersion: PROTOCOL_VERSION,
      timestamp: new Date().toISOString(),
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

    this.app.get("/api/session", async (request) => ({
      authenticated: isOperatorAuthorized(request.headers, this.config.operatorToken),
    }));

    this.app.post("/api/session", async (request, reply) => {
      if (!isAllowedOrigin(request.headers.origin, this.config.publicUrl, request.headers.host)) {
        reply.code(403).send({ error: "ORIGIN_NOT_ALLOWED" });
        return;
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
        return;
      }
      if (!safeEqual(body.token, this.config.operatorToken)) {
        reply.code(401).send({ error: "INVALID_TOKEN" });
        return;
      }
      reply.header(
        "set-cookie",
        buildSessionCookie(this.config.operatorToken, { secure: this.config.cookieSecure }),
      );
      return { authenticated: true };
    });

    this.app.delete("/api/session", async (request, reply) => {
      if (!isAllowedOrigin(request.headers.origin, this.config.publicUrl, request.headers.host)) {
        reply.code(403).send({ error: "ORIGIN_NOT_ALLOWED" });
        return;
      }
      reply.header("set-cookie", buildClearSessionCookie({ secure: this.config.cookieSecure }));
      reply.code(204).send();
      return;
    });

    const requireOperator = async (
      request: FastifyRequest,
      reply: FastifyReply,
    ): Promise<FastifyReply | undefined> => {
      if (!this.operatorAuth(request, reply)) return reply;
      return undefined;
    };

    this.app.get("/api/runs", { preHandler: requireOperator }, async (request, reply) => {
      const query = request.query as { limit?: unknown };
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
      const runs = await this.runs.listSummaries(limit);
      return { runs };
    });

    this.app.get(
      "/api/runs/:id",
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
        return { run: toRunDetail(run) };
      },
    );

    this.app.get(
      "/api/runs/:id/events",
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

    this.app.get(
      "/ws",
      {
        websocket: true,
        preValidation: async (request, reply) => {
          if (hasTokenQueryParameter(request.raw.url)) {
            reply.code(400).send({ error: "TOKEN_IN_QUERY_NOT_ALLOWED" });
            return;
          }
          if (!isOperatorAuthorized(request.headers, this.config.operatorToken)) {
            reply.code(401).send({ error: "UNAUTHORIZED" });
            return;
          }
          if (!isAllowedOrigin(request.headers.origin, this.config.publicUrl, request.headers.host)) {
            reply.code(403).send({ error: "ORIGIN_NOT_ALLOWED" });
            return;
          }
          const query = request.query as { runId?: unknown };
          if (typeof query.runId !== "string" || !UUID_PATTERN.test(query.runId)) {
            reply.code(400).send({ error: "RUN_ID_REQUIRED" });
            return;
          }
          const exists = await this.pool.query("SELECT 1 FROM runs WHERE id = $1", [query.runId]);
          if (exists.rowCount === 0) {
            reply.code(404).send({ error: "RUN_NOT_FOUND" });
            return;
          }
        },
      },
      (socket: WebSocket, request: FastifyRequest) => {
        const query = request.query as { runId?: string };
        if (typeof query.runId !== "string") {
          try {
            socket.close(1008, "runId required");
          } catch {
            // Ignore.
          }
          return;
        }
        void this.operatorManager.handleConnection(socket, query.runId);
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
          if (!isRunnerAuthorized(request.headers, this.config.runnerToken)) {
            reply.code(401).send({ error: "UNAUTHORIZED" });
            return;
          }
          if (
            request.headers.origin !== undefined &&
            !isAllowedOrigin(request.headers.origin, this.config.publicUrl, request.headers.host)
          ) {
            reply.code(403).send({ error: "ORIGIN_NOT_ALLOWED" });
            return;
          }
        },
      },
      (socket: WebSocket) => {
        this.runnerManager.handleConnection(socket);
      },
    );
  }
}

export function toSummary(run: Parameters<typeof toRunSummary>[0]): ReturnType<typeof toRunSummary> {
  return toRunSummary(run);
}

export function isUuid(value: string): boolean {
  return UUID_PATTERN.test(value);
}

export function configHasWebDir(config: ControlPlaneConfig): boolean {
  return config.webDir !== undefined;
}
