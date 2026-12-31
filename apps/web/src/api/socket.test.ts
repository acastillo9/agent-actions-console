// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PROTOCOL_VERSION } from "@agent-actions-console/protocol";
import { ConsoleSocket } from "./socket";

class FakeWebSocket {
  static instances: FakeWebSocket[] = [];
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;

  readonly url: string;
  readyState = FakeWebSocket.CONNECTING;
  onopen: ((event: Event) => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onclose: ((event: CloseEvent) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  sent: string[] = [];

  constructor(url: string) {
    this.url = url;
    FakeWebSocket.instances.push(this);
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(code = 1000, reason = ""): void {
    this.readyState = FakeWebSocket.CLOSED;
    this.onclose?.({ code, reason } as CloseEvent);
  }

  triggerOpen(): void {
    this.readyState = FakeWebSocket.OPEN;
    this.onopen?.(new Event("open"));
  }

  triggerMessage(data: unknown): void {
    this.onmessage?.({ data: JSON.stringify(data) } as MessageEvent);
  }

  triggerClose(code = 1006, reason = ""): void {
    this.readyState = FakeWebSocket.CLOSED;
    this.onclose?.({ code, reason } as CloseEvent);
  }
}

describe("ConsoleSocket backoff, auth halt, and terminal halt", () => {
  const originalWebSocket = globalThis.WebSocket;

  beforeEach(() => {
    vi.useFakeTimers();
    FakeWebSocket.instances = [];
    (globalThis as unknown as { WebSocket: unknown }).WebSocket = FakeWebSocket;
  });

  afterEach(() => {
    vi.useRealTimers();
    (globalThis as unknown as { WebSocket: unknown }).WebSocket = originalWebSocket;
  });

  it("uses exponential backoff with jitter capped at 30s", () => {
    const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");
    const socket = new ConsoleSocket({
      url: "ws://127.0.0.1:4318/ws?runId=r1",
      runId: "r1",
      onEvent: vi.fn(),
      onConnectionChange: vi.fn(),
      probeSession: vi.fn(async () => true),
      authProbeThreshold: 100,
      random: () => 0.5, // factor = 0.75
    });

    socket.connect();
    expect(FakeWebSocket.instances).toHaveLength(1);

    const delays: number[] = [];
    for (let attempt = 0; attempt < 9; attempt += 1) {
      const ws = FakeWebSocket.instances[FakeWebSocket.instances.length - 1]!;
      ws.triggerClose(1006);
      const lastCall = setTimeoutSpy.mock.calls[setTimeoutSpy.mock.calls.length - 1];
      delays.push(Number(lastCall?.[1] ?? 0));
      vi.advanceTimersByTime(Number(lastCall?.[1] ?? 0));
    }

    // 300*0.75=225, 600*0.75=450, 1200*0.75=900, 2400*0.75=1800, 4800*0.75=3600,
    // 9600*0.75=7200, 19200*0.75=14400, 30000*0.75=22500, 30000*0.75=22500
    expect(delays).toEqual([225, 450, 900, 1800, 3600, 7200, 14400, 22500, 22500]);
    for (const delay of delays) {
      expect(delay).toBeLessThanOrEqual(30_000);
    }

    socket.close();
  });

  it("halts immediately and calls onUnauthorized on close code 4401", () => {
    const onUnauthorized = vi.fn();
    const socket = new ConsoleSocket({
      url: "ws://127.0.0.1:4318/ws?runId=r1",
      runId: "r1",
      onEvent: vi.fn(),
      onConnectionChange: vi.fn(),
      onUnauthorized,
    });

    socket.connect();
    const ws = FakeWebSocket.instances[0]!;
    ws.triggerOpen();
    ws.triggerClose(4401, "session expired");

    expect(onUnauthorized).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(60_000);
    expect(FakeWebSocket.instances).toHaveLength(1);
  });

  it("halts without reconnecting on close code 1008", () => {
    const onUnauthorized = vi.fn();
    const socket = new ConsoleSocket({
      url: "ws://127.0.0.1:4318/ws?runId=r1",
      runId: "r1",
      onEvent: vi.fn(),
      onConnectionChange: vi.fn(),
      onUnauthorized,
    });

    socket.connect();
    FakeWebSocket.instances[0]!.triggerClose(1008, "repository access denied");

    expect(onUnauthorized).not.toHaveBeenCalled();
    vi.advanceTimersByTime(60_000);
    expect(FakeWebSocket.instances).toHaveLength(1);
  });

  it("probes /api/session after repeated failed opens and invokes onUnauthorized when unauthenticated", async () => {
    const onUnauthorized = vi.fn();
    const probeSession = vi.fn(async () => false);
    const socket = new ConsoleSocket({
      url: "ws://127.0.0.1:4318/ws?runId=r1",
      runId: "r1",
      onEvent: vi.fn(),
      onConnectionChange: vi.fn(),
      onUnauthorized,
      probeSession,
      authProbeThreshold: 2,
      random: () => 1,
    });

    socket.connect();
    // 1st failed open -> schedules reconnect without probing yet
    FakeWebSocket.instances[0]!.triggerClose(1006);
    expect(probeSession).not.toHaveBeenCalled();
    vi.advanceTimersByTime(300);
    expect(FakeWebSocket.instances).toHaveLength(2);

    // 2nd failed open -> probes session, gets false, halts and calls onUnauthorized
    FakeWebSocket.instances[1]!.triggerClose(1006);
    await Promise.resolve();
    await Promise.resolve();

    expect(probeSession).toHaveBeenCalledTimes(1);
    expect(onUnauthorized).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(60_000);
    expect(FakeWebSocket.instances).toHaveLength(2);
  });

  it("stops reconnecting once a terminal run_finalized event is received", () => {
    const socket = new ConsoleSocket({
      url: "ws://127.0.0.1:4318/ws?runId=r1",
      runId: "r1",
      onEvent: vi.fn(),
      onConnectionChange: vi.fn(),
    });

    socket.connect();
    const ws = FakeWebSocket.instances[0]!;
    ws.triggerOpen();
    ws.triggerMessage({
      protocolVersion: PROTOCOL_VERSION,
      runId: "r1",
      sequence: 1,
      type: "run_finalized",
      timestamp: "2026-12-30T12:00:00.000Z",
      payload: {
        status: "completed",
        reason: "normal_completion",
        summary: "done",
        branch: null,
        pullRequest: null,
        artifacts: [],
        error: null,
      },
    });

    ws.triggerClose(1006);
    vi.advanceTimersByTime(60_000);
    expect(FakeWebSocket.instances).toHaveLength(1);
  });
});
