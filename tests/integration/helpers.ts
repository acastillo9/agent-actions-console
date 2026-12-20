import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import WebSocket from "ws";
import {
  PROTOCOL_VERSION,
  validateBridgeEvent,
  type BridgeEvent,
  type BrowserCommand,
  type EventType,
} from "@agent-actions-console/protocol";
import {
  BridgeServer,
  createBridgeConfig,
  type BridgeConfigInput,
} from "@agent-actions-console/runner-bridge";

export const fakePi = resolve(process.cwd(), "tests/fixtures/fake-pi.ts");
export const targetRepo = resolve(process.cwd(), "tests/fixtures/target-repo");
export const dialogExtension = resolve(process.cwd(), "tests/fixtures/extensions/rpc-dialogs.ts");

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
type CommandInput = DistributiveOmit<BrowserCommand, "protocolVersion" | "commandId">;

let idCounter = 0;
function nextId(prefix = "cmd"): string {
  idCounter += 1;
  return `${prefix}-${idCounter}`;
}

interface Waiter {
  predicate: (event: BridgeEvent) => boolean;
  after: number;
  resolve: (event: BridgeEvent) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

export class TestClient {
  readonly events: BridgeEvent[] = [];
  readonly invalidEvents: string[] = [];
  private readonly ws: WebSocket;
  private readonly waiters = new Set<Waiter>();
  private closedPromise: Promise<void>;
  private resolveClosed!: () => void;

  private constructor(url: string) {
    this.closedPromise = new Promise<void>((resolve) => {
      this.resolveClosed = resolve;
    });
    this.ws = new WebSocket(url);
    this.ws.on("close", () => {
      this.resolveClosed();
      for (const waiter of this.waiters) {
        clearTimeout(waiter.timer);
        waiter.reject(new Error("WebSocket closed while waiting for event"));
      }
      this.waiters.clear();
    });
    this.ws.on("error", () => {
      // Close handler follows.
    });
    this.ws.on("message", (data: WebSocket.RawData) => {
      const text = rawDataToString(data);
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        this.invalidEvents.push(text);
        return;
      }
      const validated = validateBridgeEvent(parsed);
      if (!validated.ok) {
        this.invalidEvents.push(`${validated.error}: ${text.slice(0, 200)}`);
        return;
      }
      this.events.push(validated.event);
      for (const waiter of [...this.waiters]) {
        if (this.events.length - 1 < waiter.after) continue;
        if (waiter.predicate(validated.event)) {
          clearTimeout(waiter.timer);
          this.waiters.delete(waiter);
          waiter.resolve(validated.event);
        }
      }
    });
  }

  static async connect(url: string): Promise<TestClient> {
    const client = new TestClient(url);
    await new Promise<void>((resolveOpen, rejectOpen) => {
      const timer = setTimeout(() => rejectOpen(new Error("WebSocket open timed out")), 3_000);
      client.ws.once("open", () => {
        clearTimeout(timer);
        resolveOpen();
      });
      client.ws.once("error", (error) => {
        clearTimeout(timer);
        rejectOpen(error);
      });
    });
    return client;
  }

  get isOpen(): boolean {
    return this.ws.readyState === WebSocket.OPEN;
  }

  waitFor(
    predicate: (event: BridgeEvent) => boolean,
    options: { timeoutMs?: number; after?: number } = {},
  ): Promise<BridgeEvent> {
    const after = options.after ?? 0;
    const existing = this.events.slice(after).find(predicate);
    if (existing) return Promise.resolve(existing);

    return new Promise<BridgeEvent>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiters.delete(waiter);
        reject(new Error("Timed out waiting for bridge event"));
      }, options.timeoutMs ?? 3_000);
      const waiter: Waiter = {
        predicate,
        after,
        resolve,
        reject,
        timer,
      };
      this.waiters.add(waiter);
    });
  }

  waitForType<T extends EventType>(
    type: T,
    predicate: (event: Extract<BridgeEvent, { type: T }>) => boolean = () => true,
    options: { timeoutMs?: number; after?: number } = {},
  ): Promise<Extract<BridgeEvent, { type: T }>> {
    return this.waitFor(
      (event) => event.type === type && predicate(event as Extract<BridgeEvent, { type: T }>),
      options,
    ) as Promise<Extract<BridgeEvent, { type: T }>>;
  }

  send(command: CommandInput, commandId: string = nextId()): string {
    this.ws.send(
      JSON.stringify({
        ...command,
        protocolVersion: PROTOCOL_VERSION,
        commandId,
      }),
    );
    return commandId;
  }

  sendEnvelope(command: BrowserCommand): void {
    this.ws.send(JSON.stringify(command));
  }

  sendRaw(data: string): void {
    this.ws.send(data);
  }

  async request(
    command: CommandInput,
    options: { commandId?: string; timeoutMs?: number; after?: number } = {},
  ): Promise<Extract<BridgeEvent, { type: "command_ack" | "command_error" }>> {
    const after = options.after ?? this.events.length;
    const commandId = this.send(command, options.commandId);
    const event = await this.waitFor(
      (candidate) =>
        (candidate.type === "command_ack" || candidate.type === "command_error") &&
        candidate.payload.commandId === commandId,
      { after, timeoutMs: options.timeoutMs ?? 4_000 },
    );
    return event as Extract<BridgeEvent, { type: "command_ack" | "command_error" }>;
  }

  async resume(afterSequence = 0, runId?: string): Promise<Extract<BridgeEvent, { type: "command_ack" }>> {
    const event = await this.request({
      type: "resume",
      afterSequence,
      ...(runId !== undefined ? { runId } : {}),
    });
    if (event.type !== "command_ack") throw new Error(`resume failed: ${event.payload.message}`);
    return event;
  }

  async close(): Promise<void> {
    if (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING) {
      this.ws.close(1000, "test done");
    }
    await Promise.race([
      this.closedPromise,
      new Promise<void>((resolve) => setTimeout(resolve, 300)),
    ]);
  }

  async waitClosed(timeoutMs = 3_000): Promise<void> {
    await Promise.race([
      this.closedPromise,
      new Promise<void>((_, reject) =>
        setTimeout(() => reject(new Error("WebSocket did not close")), timeoutMs),
      ),
    ]);
  }
}

function rawDataToString(data: WebSocket.RawData): string {
  if (typeof data === "string") return data;
  if (Buffer.isBuffer(data)) return data.toString("utf8");
  if (Array.isArray(data)) return Buffer.concat(data).toString("utf8");
  return Buffer.from(data as ArrayBuffer).toString("utf8");
}

export interface TestContext {
  server: BridgeServer;
  config: ReturnType<typeof createBridgeConfig>;
  tempDir: string;
  argvLog: string;
  connect: () => Promise<TestClient>;
  cleanup: () => Promise<void>;
}

export async function createTestContext(options: {
  config?: Partial<BridgeConfigInput>;
  env?: Record<string, string>;
} = {}): Promise<TestContext> {
  const tempDir = mkdtempSync(join(tmpdir(), "agent-console-int-"));
  const argvLog = join(tempDir, "argv.jsonl");
  const config = createBridgeConfig(
    {
      cwd: targetRepo,
      piBin: fakePi,
      sessionDir: join(tempDir, "sessions"),
      extensions: [dialogExtension],
      port: 0,
      shutdownGraceMs: 150,
      shutdownTermMs: 200,
      shutdownKillMs: 200,
      requestTimeoutMs: 2_000,
      startupTimeoutMs: 2_000,
      ...options.config,
    },
    process.cwd(),
  );
  const server = new BridgeServer({
    config,
    env: { FAKE_PI_ARGV_LOG: argvLog, ...options.env },
  });
  await server.listen();
  const clients: TestClient[] = [];
  const connect = async (): Promise<TestClient> => {
    const client = await TestClient.connect(server.wsUrl);
    clients.push(client);
    return client;
  };
  const cleanup = async (): Promise<void> => {
    for (const client of clients) await client.close().catch(() => undefined);
    await server.run.shutdownDirect().catch(() => undefined);
    await server.close().catch(() => undefined);
    rmSync(tempDir, { recursive: true, force: true });
  };
  return { server, config, tempDir, argvLog, connect, cleanup };
}

export async function waitForCondition(
  predicate: () => boolean,
  timeoutMs = 3_000,
  description = "condition",
): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error(`Timed out waiting for ${description}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

export function pidExists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export function loggedPid(argvLog: string): number {
  const firstLine = readFileSync(argvLog, "utf8").trim().split("\n")[0];
  if (!firstLine) throw new Error("argv log is empty");
  const parsed = JSON.parse(firstLine) as { pid: number };
  return parsed.pid;
}
