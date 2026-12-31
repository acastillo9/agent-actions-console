// @vitest-environment jsdom
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type * as RunsModule from "../api/runs";
import { ApiError, type RunDetail as RunDetailRecord } from "../api/runs";
import { RunDetail } from "./RunDetail";

const mocks = vi.hoisted(() => ({
  getRun: vi.fn(),
  hydrateRunEvents: vi.fn(),
  socketConnect: vi.fn(),
  socketClose: vi.fn(),
  socketMarkTerminal: vi.fn(),
}));

vi.mock("../api/runs", async (importOriginal) => {
  const actual = await importOriginal<typeof RunsModule>();
  return {
    ...actual,
    getRun: mocks.getRun,
    hydrateRunEvents: mocks.hydrateRunEvents,
  };
});

vi.mock("../api/socket", () => ({
  ConsoleSocket: class MockConsoleSocket {
    connect = mocks.socketConnect;
    close = mocks.socketClose;
    markTerminal = mocks.socketMarkTerminal;
    sendCommand = vi.fn(() => "cmd-1");
    getCursor = vi.fn(() => 0);
  },
}));

function makeRunDetail(overrides: Partial<RunDetailRecord> = {}): RunDetailRecord {
  return {
    id: "11111111-1111-4111-8111-111111111111",
    runId: "11111111-1111-4111-8111-111111111111",
    repository: { owner: "acme", name: "target", id: 42 },
    githubRunId: 5001,
    githubRunAttempt: 1,
    ref: "main",
    sha: "abcdef1234567890abcdef1234567890abcdef12",
    status: "running",
    model: "kimi-k3.1-pro",
    thinkingLevel: "high",
    executionMode: "inline",
    runnerConnected: true,
    createdAt: "2026-12-30T10:00:00.000Z",
    updatedAt: "2026-12-30T10:01:00.000Z",
    startedAt: "2026-12-30T10:00:30.000Z",
    endedAt: null,
    piSessionId: "sess-1",
    branch: null,
    pullRequest: null,
    target: null,
    objective: "Fix polling",
    piSessionFile: null,
    errorSummary: null,
    result: null,
    latestSequence: 0,
    ...overrides,
  };
}

function createMockMatchMedia(): MediaQueryList {
  return {
    media: "(prefers-color-scheme: dark)",
    matches: false,
    onchange: null,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    addListener: vi.fn(),
    removeListener: vi.fn(),
    dispatchEvent: vi.fn(() => true),
  } as unknown as MediaQueryList;
}

async function advancePolling(ms: number): Promise<void> {
  // Let React commit state updates from the async poll before reading the DOM.
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

describe("RunDetail polling lifecycle", () => {
  let visibility: DocumentVisibilityState = "visible";
  let originalVisibility: PropertyDescriptor | undefined;

  beforeEach(() => {
    vi.useFakeTimers();
    mocks.getRun.mockReset();
    mocks.hydrateRunEvents.mockReset().mockResolvedValue([]);
    mocks.socketConnect.mockReset();
    mocks.socketClose.mockReset();
    mocks.socketMarkTerminal.mockReset();
    window.matchMedia = vi.fn().mockReturnValue(createMockMatchMedia());
    visibility = "visible";
    originalVisibility = Object.getOwnPropertyDescriptor(document, "visibilityState");
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => visibility,
    });
  });

  afterEach(() => {
    cleanup();
    if (originalVisibility) {
      Object.defineProperty(document, "visibilityState", originalVisibility);
    } else {
      delete (document as unknown as Record<string, unknown>).visibilityState;
    }
    vi.useRealTimers();
  });

  it("stops 1s polling once a run reaches a terminal status", async () => {
    mocks.getRun
      .mockResolvedValueOnce(makeRunDetail({ status: "running" }))
      .mockResolvedValueOnce(makeRunDetail({ status: "completed", endedAt: "2026-12-30T10:02:00.000Z" }));

    render(
      <RunDetail
        runId="11111111-1111-4111-8111-111111111111"
        onBack={vi.fn()}
        onUnauthorized={vi.fn()}
      />,
    );

    await advancePolling(0);
    expect(mocks.getRun).toHaveBeenCalledTimes(1);

    // First 1s poll returns completed -> polling halts
    await advancePolling(1_000);
    expect(mocks.getRun).toHaveBeenCalledTimes(2);
    expect(mocks.socketMarkTerminal).toHaveBeenCalled();

    await advancePolling(5_000);
    expect(mocks.getRun).toHaveBeenCalledTimes(2);
  });

  it("stops polling and closes socket on HTTP 403", async () => {
    mocks.getRun
      .mockResolvedValueOnce(makeRunDetail({ status: "running" }))
      .mockRejectedValueOnce(new ApiError(403, "Forbidden"));

    render(
      <RunDetail
        runId="11111111-1111-4111-8111-111111111111"
        onBack={vi.fn()}
        onUnauthorized={vi.fn()}
      />,
    );

    await advancePolling(0);
    expect(mocks.getRun).toHaveBeenCalledTimes(1);

    await advancePolling(1_000);
    expect(mocks.getRun).toHaveBeenCalledTimes(2);
    expect(mocks.socketClose).toHaveBeenCalled();
    expect(screen.getByText(/not authorized to view this run/i)).toBeTruthy();

    await advancePolling(5_000);
    expect(mocks.getRun).toHaveBeenCalledTimes(2);
  });

  it("stops polling and invokes onUnauthorized on HTTP 401", async () => {
    const onUnauthorized = vi.fn();
    mocks.getRun
      .mockResolvedValueOnce(makeRunDetail({ status: "running" }))
      .mockRejectedValueOnce(new ApiError(401, "Session expired"));

    render(
      <RunDetail
        runId="11111111-1111-4111-8111-111111111111"
        onBack={vi.fn()}
        onUnauthorized={onUnauthorized}
      />,
    );

    await advancePolling(0);
    await advancePolling(1_000);
    expect(onUnauthorized).toHaveBeenCalledTimes(1);

    await advancePolling(5_000);
    expect(mocks.getRun).toHaveBeenCalledTimes(2);
  });

  it("pauses polling when document is hidden and refreshes immediately on visibility restore", async () => {
    mocks.getRun.mockResolvedValue(makeRunDetail({ status: "running" }));

    render(
      <RunDetail
        runId="11111111-1111-4111-8111-111111111111"
        onBack={vi.fn()}
        onUnauthorized={vi.fn()}
      />,
    );

    await advancePolling(0);
    expect(mocks.getRun).toHaveBeenCalledTimes(1);

    await advancePolling(1_000);
    expect(mocks.getRun).toHaveBeenCalledTimes(2);

    visibility = "hidden";
    document.dispatchEvent(new Event("visibilitychange"));
    await advancePolling(5_000);
    expect(mocks.getRun).toHaveBeenCalledTimes(2);

    visibility = "visible";
    document.dispatchEvent(new Event("visibilitychange"));
    await advancePolling(0);
    expect(mocks.getRun).toHaveBeenCalledTimes(3);

    await advancePolling(1_000);
    expect(mocks.getRun).toHaveBeenCalledTimes(4);
  });
});
