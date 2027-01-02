import { randomUUID } from "node:crypto";
import { WebSocketServer, type WebSocket } from "ws";
import { afterEach, describe, expect, it } from "vitest";
import {
  PROTOCOL_VERSION,
  type BrowserCommand,
  type ControlToRunnerFrame,
  type RunnerToControlFrame,
} from "@agent-actions-console/protocol";
import { RemoteClient, type RemoteClientFatalError } from "../../src/remote/client.js";
import { Outbox } from "../../src/remote/outbox.js";
import type { RemoteRegistrationFields } from "../../src/remote/registration.js";
import type { BridgeEvent } from "@agent-actions-console/protocol";

const TOKEN = "runner-token-0123456789abcdefghij";
const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const cleanup = cleanups.pop();
    if (cleanup) await cleanup();
  }
});

const registration: RemoteRegistrationFields = {
  repository: { owner: "acme", name: "target", id: 42 },
  githubRunId: 1000,
  githubRunAttempt: 1,
  ref: "main",
  sha: "a".repeat(40),
  model: "fake-model",
};

function event(sequence: number, runId: string, message = `event-${sequence}`): BridgeEvent {
  return {
    protocolVersion: PROTOCOL_VERSION,
    runId,
    sequence,
    timestamp: new Date(1_700_000_000_000 + sequence * 1000).toISOString(),
    type: "diagnostic",
    payload: { level: "info", source: "process", message },
  };
}

async function waitFor(predicate: () => boolean, timeoutMs = 3_000, label = "condition"): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

interface FakeServer {
  url: string;
  close: () => Promise<void>;
  connections: number;
}

function startFakeServer(handlers: {
  onConnection?: (socket: WebSocket, requestUrl: string, authorization: string | undefined, connectionIndex: number) => void;
  rejectStatus?: number | (() => number | undefined);
}): Promise<FakeServer> {
  const wss = new WebSocketServer({
    host: "127.0.0.1",
    port: 0,
    path: "/runner",
    verifyClient: (info, callback) => {
      const rejectStatus =
        typeof handlers.rejectStatus === "function"
          ? handlers.rejectStatus()
          : handlers.rejectStatus;
      if (rejectStatus !== undefined) {
        callback(false, rejectStatus, "Rejected");
        return;
      }
      if (info.req.headers.authorization !== `Bearer ${TOKEN}`) {
        callback(false, 401, "Unauthorized");
        return;
      }
      callback(true);
    },
  });
  const state: FakeServer = {
    url: "",
    connections: 0,
    close: async () => {
      for (const client of wss.clients) client.terminate();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
    },
  };
  wss.on("connection", (socket, request) => {
    state.connections += 1;
    handlers.onConnection?.(socket, request.url ?? "", request.headers.authorization, state.connections);
  });
  return new Promise((resolve, reject) => {
    wss.once("listening", () => {
      const address = wss.address();
      if (address === null || typeof address === "string") {
        reject(new Error("no address"));
        return;
      }
      state.url = `ws://127.0.0.1:${address.port}/runner`;
      cleanups.push(state.close);
      resolve(state);
    });
    wss.once("error", reject);
  });
}

describe("remote runner client", () => {
  it("keeps heartbeats compatible with a control plane that has not negotiated timers", async () => {
    const heartbeats: RunnerToControlFrame[] = [];
    const server = await startFakeServer({
      onConnection: (socket) => {
        socket.on("message", (data) => {
          const frame = JSON.parse(data.toString()) as RunnerToControlFrame;
          if (frame.type === "runner_register") {
            socket.send(JSON.stringify({ protocolVersion: PROTOCOL_VERSION, type: "runner_registered",
              runId: randomUUID(), lastPersistedSequence: 0, heartbeatIntervalMs: 100 }));
          } else if (frame.type === "runner_heartbeat") {
            heartbeats.push(frame);
          }
        });
      },
    });
    const client = new RemoteClient({
      url: server.url, token: TOKEN, registration, outbox: new Outbox(),
      timerSnapshot: () => ({ reason: "inactivity_timeout", remainingMs: 60_000 }),
      onCommand: () => undefined, onRegistered: () => undefined,
    });
    cleanups.push(() => client.stop());
    client.start();
    await waitFor(() => heartbeats.length > 0);
    expect(heartbeats[0]).toEqual({ protocolVersion: 1, type: "runner_heartbeat" });
  });

  it("reconnects, resyncs to durable high-water mark, and redelivers only unpersisted events", async () => {
    const runId = randomUUID();
    const framesByConnection: RunnerToControlFrame[][] = [];
    const urls: string[] = [];
    const auths: Array<string | undefined> = [];
    let registeredOnce = false;
    const server = await startFakeServer({
      onConnection: (socket, url, authorization, connectionIndex) => {
        urls.push(url);
        auths.push(authorization);
        const frames: RunnerToControlFrame[] = [];
        framesByConnection[connectionIndex] = frames;
        socket.on("message", (data) => {
          const frame = JSON.parse(data.toString()) as RunnerToControlFrame;
          frames.push(frame);
          if (frame.type === "runner_register") {
            const persisted = registeredOnce ? 2 : 0;
            registeredOnce = true;
            socket.send(
              JSON.stringify({
                protocolVersion: PROTOCOL_VERSION,
                type: "runner_registered",
                runId,
                lastPersistedSequence: persisted,
                heartbeatIntervalMs: 1_000,
              } satisfies ControlToRunnerFrame),
            );
            return;
          }
          if (frame.type === "runner_event") {
            const sequence = frame.event.sequence;
            if (connectionIndex === 1 && sequence === 1) {
              socket.send(
                JSON.stringify({
                  protocolVersion: PROTOCOL_VERSION,
                  type: "runner_event_ack",
                  sequence: 1,
                } satisfies ControlToRunnerFrame),
              );
              return;
            }
            if (connectionIndex === 1 && sequence === 2) {
              // Simulate durable persistence whose ack was lost, then drop the socket.
              socket.terminate();
              return;
            }
            socket.send(
              JSON.stringify({
                protocolVersion: PROTOCOL_VERSION,
                type: "runner_event_ack",
                sequence,
              } satisfies ControlToRunnerFrame),
            );
          }
        });
      },
    });

    const outbox = new Outbox();
    const registeredEvents: Array<{ runId: string; first: boolean }> = [];
    const errors: string[] = [];
    const client = new RemoteClient({
      url: server.url,
      token: TOKEN,
      registration,
      outbox,
      reconnectBaseDelayMs: 20,
      reconnectMaxDelayMs: 50,
      onRegistered: (info) => {
        registeredEvents.push({ runId: info.runId, first: info.firstRegistration });
      },
      onCommand: () => undefined,
      onError: (message) => errors.push(message),
    });
    cleanups.push(() => client.stop());
    client.start();
    await waitFor(() => registeredEvents.length === 1, 2_000, "first registration");

    outbox.enqueue(event(1, runId));
    outbox.enqueue(event(2, runId));
    outbox.enqueue(event(3, runId));
    client.flushOutbox();

    await waitFor(() => server.connections >= 2, 3_000, "reconnect");
    await waitFor(() => outbox.lastAckedSequence === 3, 3_000, "all events acked");
    expect(outbox.pendingCount).toBe(0);

    const conn1Events = (framesByConnection[1] ?? [])
      .filter((frame) => frame.type === "runner_event")
      .map((frame) => (frame.type === "runner_event" ? frame.event.sequence : 0));
    const conn2Events = (framesByConnection[2] ?? [])
      .filter((frame) => frame.type === "runner_event")
      .map((frame) => (frame.type === "runner_event" ? frame.event.sequence : 0));
    expect(conn1Events.slice(0, 2)).toEqual([1, 2]);
    // The second connection resyncs to lastPersistedSequence=2, so only event 3 is sent.
    expect(conn2Events).toEqual([3]);

    const conn2Register = (framesByConnection[2] ?? []).find(
      (frame) => frame.type === "runner_register",
    );
    expect(conn2Register).toMatchObject({
      type: "runner_register",
      registration: { runId, lastAckedSequence: 1 },
    });
    expect(urls.every((url) => url === "/runner")).toBe(true);
    expect(urls.join("")).not.toContain(TOKEN);
    expect(auths.every((auth) => auth === `Bearer ${TOKEN}`)).toBe(true);
    expect(registeredEvents[0]?.first).toBe(true);
    expect(registeredEvents[1]?.first).toBe(false);
  });

  it("delivers commands and stops reconnecting on fatal runner errors or handshake rejection", async () => {
    const runId = randomUUID();
    const commands: BrowserCommand[] = [];
    const socketHolder: { socket: WebSocket | null } = { socket: null };
    const server = await startFakeServer({
      onConnection: (socket) => {
        socketHolder.socket = socket;
        socket.on("message", (data) => {
          const frame = JSON.parse(data.toString()) as RunnerToControlFrame;
          if (frame.type === "runner_register") {
            socket.send(
              JSON.stringify({
                protocolVersion: PROTOCOL_VERSION,
                type: "runner_registered",
                runId,
                lastPersistedSequence: 0,
                heartbeatIntervalMs: 1_000,
              } satisfies ControlToRunnerFrame),
            );
          }
        });
      },
    });
    const outbox = new Outbox();
    const fatalErrors: RemoteClientFatalError[] = [];
    const client = new RemoteClient({
      url: server.url,
      token: TOKEN,
      registration,
      outbox,
      reconnectBaseDelayMs: 10,
      reconnectMaxDelayMs: 20,
      onRegistered: () => undefined,
      onCommand: (command) => {
        commands.push(command);
      },
      onFatalError: (error) => fatalErrors.push(error),
    });
    cleanups.push(() => client.stop());
    client.start();
    await waitFor(() => client.isRegistered, 2_000, "registration");
    const command: BrowserCommand = {
      protocolVersion: PROTOCOL_VERSION,
      commandId: "cmd-1",
      type: "prompt",
      message: "hello",
    };
    socketHolder.socket?.send(
      JSON.stringify({
        protocolVersion: PROTOCOL_VERSION,
        type: "runner_command",
        command,
      } satisfies ControlToRunnerFrame),
    );
    await waitFor(() => commands.length === 1, 2_000, "command delivery");
    expect(commands[0]).toEqual(command);

    socketHolder.socket?.send(
      JSON.stringify({
        protocolVersion: PROTOCOL_VERSION,
        type: "runner_error",
        code: "RUN_ALREADY_CONNECTED",
        message: "another writer",
        fatal: true,
      } satisfies ControlToRunnerFrame),
    );
    await waitFor(() => fatalErrors.length === 1, 2_000, "fatal error");
    expect(fatalErrors[0]?.code).toBe("RUN_ALREADY_CONNECTED");
    const connectionsAfterFatal = server.connections;
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(server.connections).toBe(connectionsAfterFatal);

    const rejectingServer = await startFakeServer({ rejectStatus: 401 });
    const rejectedFatal: RemoteClientFatalError[] = [];
    const rejectedClient = new RemoteClient({
      url: rejectingServer.url,
      token: TOKEN,
      registration,
      outbox: new Outbox(),
      reconnectBaseDelayMs: 10,
      reconnectMaxDelayMs: 20,
      onRegistered: () => undefined,
      onCommand: () => undefined,
      onFatalError: (error) => rejectedFatal.push(error),
    });
    cleanups.push(() => rejectedClient.stop());
    rejectedClient.start();
    await waitFor(() => rejectedFatal.length === 1, 2_000, "handshake rejection");
    expect(rejectedFatal[0]?.code).toBe("HANDSHAKE_FAILED");
    expect(rejectedFatal[0]?.message).toContain("401");
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(rejectingServer.connections).toBe(0);
  });

  it("refreshes auth once on a 401 handshake and reconnects with the new token", async () => {
    const runId = randomUUID();
    let rejectFirst = true;
    const server = await startFakeServer({
      rejectStatus: () => {
        if (!rejectFirst) return undefined;
        rejectFirst = false;
        return 401;
      },
      onConnection: (socket) => {
        socket.on("message", (data) => {
          const frame = JSON.parse(data.toString()) as RunnerToControlFrame;
          if (frame.type === "runner_register") {
            socket.send(
              JSON.stringify({
                protocolVersion: PROTOCOL_VERSION,
                type: "runner_registered",
                runId,
                lastPersistedSequence: 0,
                heartbeatIntervalMs: 1_000,
              } satisfies ControlToRunnerFrame),
            );
          }
        });
      },
    });
    const authCalls: boolean[] = [];
    const client = new RemoteClient({
      url: server.url,
      authProvider: async (forceRefresh) => {
        authCalls.push(forceRefresh);
        return TOKEN;
      },
      registration,
      outbox: new Outbox(),
      reconnectBaseDelayMs: 10,
      reconnectMaxDelayMs: 20,
      onRegistered: () => undefined,
      onCommand: () => undefined,
    });
    cleanups.push(() => client.stop());
    client.start();
    await waitFor(() => client.isRegistered, 2_000, "auth refresh registration");
    expect(authCalls).toEqual([false, true]);
  });

  it("detects a half-open connection via missing heartbeats and reconnects", async () => {
    const runId = randomUUID();
    const server = await startFakeServer({
      onConnection: (socket) => {
        socket.on("message", (data) => {
          const frame = JSON.parse(data.toString()) as RunnerToControlFrame;
          if (frame.type === "runner_register") {
            socket.send(
              JSON.stringify({
                protocolVersion: PROTOCOL_VERSION,
                type: "runner_registered",
                runId,
                lastPersistedSequence: 0,
                heartbeatIntervalMs: 40,
              } satisfies ControlToRunnerFrame),
            );
          }
          // Deliberately do not ack events or send any frames/heartbeats after registration.
        });
      },
    });
    const outbox = new Outbox();
    const client = new RemoteClient({
      url: server.url,
      token: TOKEN,
      registration,
      outbox,
      reconnectBaseDelayMs: 20,
      reconnectMaxDelayMs: 40,
      onRegistered: () => undefined,
      onCommand: () => undefined,
    });
    cleanups.push(() => client.stop());
    client.start();
    await waitFor(() => client.isRegistered, 2_000, "registration");
    await waitFor(() => server.connections >= 2, 3_000, "half-open reconnect");
    expect(server.connections).toBeGreaterThanOrEqual(2);
  });

  it("refreshes the runner session token with a forced auth reconnect and shares one refresh", async () => {
    const runId = randomUUID();
    const wss = new WebSocketServer({
      host: "127.0.0.1",
      port: 0,
      path: "/runner",
    });
    await new Promise<void>((resolveListen, reject) => {
      wss.once("listening", () => resolveListen());
      wss.once("error", reject);
    });
    const address = wss.address();
    if (address === null || typeof address === "string") throw new Error("no address");
    const url = `ws://127.0.0.1:${address.port}/runner`;
    cleanups.push(async () => {
      for (const socket of wss.clients) socket.terminate();
      await new Promise<void>((resolveClose) => wss.close(() => resolveClose()));
    });
    let connections = 0;
    const authHeaders: Array<string | undefined> = [];
    wss.on("connection", (socket, request) => {
      connections += 1;
      const connection = connections;
      authHeaders.push(request.headers.authorization);
      socket.on("error", () => undefined);
      socket.on("message", (data) => {
        const frame = JSON.parse(data.toString()) as RunnerToControlFrame;
        if (frame.type !== "runner_register") return;
        socket.send(
          JSON.stringify({
            protocolVersion: PROTOCOL_VERSION,
            type: "runner_registered",
            runId,
            lastPersistedSequence: 0,
            heartbeatIntervalMs: 1_000,
            sessionToken: `aac_rs_refresh_${connection}_${"0".repeat(32)}`,
          } satisfies ControlToRunnerFrame),
        );
      });
    });
    const authCalls: boolean[] = [];
    const errors: string[] = [];
    const client = new RemoteClient({
      url,
      authProvider: async (forceRefresh) => {
        authCalls.push(forceRefresh);
        return `oidc-token-${authCalls.length}`;
      },
      registration,
      outbox: new Outbox(),
      reconnectBaseDelayMs: 10,
      reconnectMaxDelayMs: 20,
      onRegistered: () => undefined,
      onCommand: () => undefined,
      onError: (message) => errors.push(message),
      onFatalError: (error) => errors.push(`${error.code}:${error.message}`),
    });
    cleanups.push(() => client.stop());
    client.start();
    try {
      await waitFor(() => client.isRegistered, 2_000, "initial registration");
    } catch (error) {
      throw new Error(`${(error as Error).message}; errors=${errors.join("|")}; authCalls=${authCalls.join(",")}; connections=${connections}`);
    }
    expect(client.getSessionToken()).toBe("aac_rs_refresh_1_00000000000000000000000000000000");

    const [first, second] = await Promise.all([
      client.refreshSessionToken(2_000),
      client.refreshSessionToken(2_000),
    ]);
    expect(first).toBe("aac_rs_refresh_2_00000000000000000000000000000000");
    expect(second).toBe("aac_rs_refresh_2_00000000000000000000000000000000");
    expect(client.getSessionToken()).toBe("aac_rs_refresh_2_00000000000000000000000000000000");
    expect(authCalls).toEqual([false, true]);
    expect(authHeaders).toEqual(["Bearer oidc-token-1", "Bearer oidc-token-2"]);
    expect(connections).toBe(2);
  });

  it("retries transient 502/503/504 handshake failures during a restart instead of failing fatally", async () => {
    const runId = randomUUID();
    let rejectRemaining = 2;
    const rejected: number[] = [];
    const server = await startFakeServer({
      rejectStatus: () => {
        if (rejectRemaining <= 0) return undefined;
        rejectRemaining -= 1;
        rejected.push(502);
        return 502;
      },
      onConnection: (socket) => {
        socket.on("message", (data) => {
          const frame = JSON.parse(data.toString()) as RunnerToControlFrame;
          if (frame.type === "runner_register") {
            socket.send(
              JSON.stringify({
                protocolVersion: PROTOCOL_VERSION,
                type: "runner_registered",
                runId,
                lastPersistedSequence: 0,
                heartbeatIntervalMs: 1_000,
                sessionToken: `aac_rs_transient_${"0".repeat(32)}`,
              } satisfies ControlToRunnerFrame),
            );
          }
        });
      },
    });
    const fatalErrors: RemoteClientFatalError[] = [];
    const client = new RemoteClient({
      url: server.url,
      token: TOKEN,
      registration,
      outbox: new Outbox(),
      reconnectBaseDelayMs: 10,
      reconnectMaxDelayMs: 20,
      onRegistered: () => undefined,
      onCommand: () => undefined,
      onFatalError: (error) => fatalErrors.push(error),
    });
    cleanups.push(() => client.stop());
    client.start();
    await waitFor(() => client.isRegistered, 2_000, "reconnect after transient 502");
    expect(rejected).toEqual([502, 502]);
    expect(fatalErrors).toEqual([]);
    expect(client.getSessionToken()).toBe(`aac_rs_transient_${"0".repeat(32)}`);
  });
});
