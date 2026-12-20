import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import Fastify, { type FastifyInstance } from "fastify";
import fastifyStatic from "@fastify/static";
import websocket, { type WebSocket } from "@fastify/websocket";
import { LIMITS, PROTOCOL_VERSION, type BridgeEvent } from "@agent-actions-console/protocol";
import type { BridgeConfig } from "./config.js";
import { LocalRun } from "./run.js";

const MAX_WS_BUFFERED_BYTES = 8 * 1024 * 1024;
const MAX_BUFFERED_CLIENT_EVENTS = 5_000;
const HEARTBEAT_INTERVAL_MS = 15_000;

export interface BridgeServerOptions {
  config: BridgeConfig;
  run?: LocalRun;
  env?: NodeJS.ProcessEnv;
  heartbeatIntervalMs?: number;
}

interface ClientRecord {
  clientId: string;
  socket: WebSocket;
  alive: boolean;
  active: boolean;
  bufferedEvents: BridgeEvent[];
  lastSentSequence: number;
  unsubscribe: () => void;
}

function isResumeMessage(raw: string | Uint8Array): boolean {
  try {
    const text =
      typeof raw === "string"
        ? raw
        : new TextDecoder("utf-8", { fatal: false }).decode(raw);
    if (text.length > 4_096) return false;
    const parsed: unknown = JSON.parse(text);
    return (
      typeof parsed === "object" &&
      parsed !== null &&
      (parsed as Record<string, unknown>).type === "resume"
    );
  } catch {
    return false;
  }
}

function rawDataToBytes(data: unknown): Uint8Array | string {
  if (typeof data === "string") return data;
  if (Buffer.isBuffer(data)) return data;
  if (Array.isArray(data)) return Buffer.concat(data as Buffer[]);
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data)) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  }
  return new Uint8Array(0);
}

export class BridgeServer {
  readonly run: LocalRun;
  private readonly config: BridgeConfig;
  private readonly app: FastifyInstance;
  private readonly clients = new Map<WebSocket, ClientRecord>();
  private readonly heartbeatIntervalMs: number;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private listening = false;
  private closing = false;
  private closePromise: Promise<void> | null = null;
  private resolveClosed!: () => void;
  readonly closed: Promise<void>;
  private actualPort = 0;

  constructor(options: BridgeServerOptions) {
    this.config = options.config;
    this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? HEARTBEAT_INTERVAL_MS;
    this.closed = new Promise<void>((resolve) => {
      this.resolveClosed = resolve;
    });

    this.app = Fastify({
      logger: false,
      bodyLimit: 1024,
      forceCloseConnections: true,
    });

    this.run =
      options.run ??
      new LocalRun({
        config: this.config,
        ...(options.env !== undefined ? { env: options.env } : {}),
        onShutdownRequested: () => {
          setImmediate(() => {
            void this.close().catch(() => undefined);
          });
        },
      });
  }

  get port(): number {
    return this.actualPort;
  }

  get url(): string {
    return `http://${this.config.host}:${this.actualPort}`;
  }

  get wsUrl(): string {
    return `ws://${this.config.host}:${this.actualPort}/ws`;
  }

  async listen(): Promise<{ host: string; port: number; url: string }> {
    if (this.listening) throw new Error("Bridge server is already listening");
    if (this.closing) throw new Error("Bridge server is closing");

    await this.app.register(websocket, {
      options: {
        maxPayload: LIMITS.maxCommandBytes + 1024,
      },
    });

    this.app.get("/healthz", async () => ({
      ok: true,
      protocolVersion: PROTOCOL_VERSION,
      runId: this.run.runId,
      latestSequence: this.run.latestSequence,
      activeClients: this.run.activeClientCount,
    }));

    this.app.get(
      "/ws",
      { websocket: true },
      (socket: WebSocket, _request) => {
        this.handleSocket(socket);
      },
    );

    if (this.config.webDir !== undefined) {
      if (!existsSync(this.config.webDir)) {
        throw new Error(`webDir does not exist: ${this.config.webDir}`);
      }
      await this.app.register(fastifyStatic, {
        root: this.config.webDir,
        prefix: "/",
      });
    }

    await this.app.listen({ host: this.config.host, port: this.config.port });
    const address = this.app.server.address();
    if (address === null || typeof address === "string") {
      throw new Error("Bridge server did not bind to a TCP address");
    }
    this.actualPort = address.port;
    this.listening = true;

    this.heartbeatTimer = setInterval(() => {
      this.runHeartbeat();
    }, this.heartbeatIntervalMs);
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

      const sockets = [...this.clients.keys()];
      for (const socket of sockets) {
        try {
          socket.close(1000, "server shutting down");
        } catch {
          // Ignore close errors.
        }
      }

      if (sockets.length > 0) {
        await Promise.race([
          Promise.all(
            sockets.map(
              (socket) =>
                new Promise<void>((resolve) => {
                  if (socket.readyState === socket.CLOSED) {
                    resolve();
                    return;
                  }
                  socket.once("close", () => resolve());
                }),
            ),
          ),
          new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, 500);
            timer.unref?.();
          }),
        ]);
        for (const socket of sockets) {
          if (socket.readyState !== socket.CLOSED) {
            try {
              socket.terminate();
            } catch {
              // Ignore terminate errors.
            }
          }
        }
      }

      for (const [socket, client] of this.clients) {
        client.unsubscribe();
        client.bufferedEvents = [];
        this.clients.delete(socket);
      }

      if (this.listening) {
        try {
          await this.app.close();
        } catch {
          // Fastify may throw when closing an already-closed server.
        }
        this.listening = false;
      }
      this.resolveClosed();
    })();
    return this.closePromise;
  }

  async shutdown(): Promise<void> {
    await this.run.shutdownDirect();
    await this.close();
  }

  private handleSocket(socket: WebSocket): void {
    if (this.closing) {
      try {
        socket.close(1012, "server shutting down");
      } catch {
        // Ignore.
      }
      return;
    }

    const clientId = randomUUID();
    const record: ClientRecord = {
      clientId,
      socket,
      alive: true,
      // Live delivery starts only after the first resume is replayed, so a
      // reconnect can never interleave live broadcasts with older replay
      // events or send the same sequence twice.
      active: false,
      bufferedEvents: [],
      lastSentSequence: 0,
      unsubscribe: () => undefined,
    };
    record.unsubscribe = this.run.subscribe((event) => {
      this.deliverEvent(record, event);
    });
    this.clients.set(socket, record);

    this.sendEvent(socket, this.run.createConnectionStateEvent());

    socket.on("pong", () => {
      record.alive = true;
    });

    socket.on("message", (data: unknown) => {
      if (this.closing) return;
      const raw = rawDataToBytes(data);
      if (!record.active && !isResumeMessage(raw)) {
        // Commands other than a valid resume (including malformed first
        // messages) activate delivery immediately so their ack/error is sent.
        this.activateClient(record);
      }
      this.run
        .handleClientMessage(raw, {
          sendDirect: (event: BridgeEvent) => this.sendEventToRecord(record, event),
          completeResume: () => this.activateClient(record),
        })
        .catch(() => undefined);
    });

    const cleanup = (): void => {
      if (!this.clients.has(socket)) return;
      this.clients.delete(socket);
      record.bufferedEvents = [];
      record.unsubscribe();
    };
    socket.on("close", cleanup);
    socket.on("error", cleanup);
  }

  private deliverEvent(record: ClientRecord, event: BridgeEvent): void {
    if (!record.active) {
      if (record.bufferedEvents.length >= MAX_BUFFERED_CLIENT_EVENTS) {
        record.bufferedEvents.shift();
      }
      record.bufferedEvents.push(event);
      return;
    }
    this.sendEventToRecord(record, event);
  }

  private sendEventToRecord(record: ClientRecord, event: BridgeEvent): void {
    if (event.sequence > 0) {
      if (event.sequence <= record.lastSentSequence) return;
      record.lastSentSequence = event.sequence;
    }
    this.sendEvent(record.socket, event);
  }

  private activateClient(record: ClientRecord): void {
    if (record.active) return;
    record.active = true;
    const buffered = record.bufferedEvents;
    record.bufferedEvents = [];
    buffered.sort((a, b) => a.sequence - b.sequence);
    for (const event of buffered) {
      this.sendEventToRecord(record, event);
    }
  }

  private sendEvent(socket: WebSocket, event: BridgeEvent): void {
    if (socket.readyState !== socket.OPEN) return;
    if (socket.bufferedAmount > MAX_WS_BUFFERED_BYTES) {
      try {
        socket.close(1013, "slow consumer; reconnect with resume");
      } catch {
        // Ignore.
      }
      return;
    }
    try {
      socket.send(JSON.stringify(event));
    } catch {
      // Broken clients are cleaned up by close/error handlers; never stall Pi.
    }
  }

  private runHeartbeat(): void {
    for (const [socket, record] of this.clients) {
      if (!record.alive) {
        try {
          socket.terminate();
        } catch {
          // Ignore.
        }
        continue;
      }
      record.alive = false;
      try {
        socket.ping();
      } catch {
        try {
          socket.terminate();
        } catch {
          // Ignore.
        }
      }
    }
  }
}
