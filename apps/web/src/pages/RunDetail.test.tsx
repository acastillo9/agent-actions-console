// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StrictMode } from "react";
import { RunStore, type BridgeEventFor, type RunUiState } from "@agent-actions-console/protocol";
import type { ConsoleSocketOptions } from "../api/socket";
import type { RunDetail as RunDetailRecord } from "../api/runs";
import { RunDetail } from "./RunDetail";

const mocks = vi.hoisted(() => ({
  getRun: vi.fn(),
  socketOptions: vi.fn<(options: ConsoleSocketOptions) => void>(),
  socketConnect: vi.fn(),
  socketClose: vi.fn(),
  socketMarkTerminal: vi.fn(),
}));

vi.mock("../api/socket", () => ({
  ConsoleSocket: class MockConsoleSocket {
    constructor(options: ConsoleSocketOptions) { mocks.socketOptions(options); }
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

const finalEvent: BridgeEventFor<"run_finalized"> = {
  protocolVersion: 1, runId: makeRunDetail().id, sequence: 1,
  timestamp: "2026-12-30T10:02:00.000Z", type: "run_finalized",
  payload: {
    status: "completed", reason: "normal_completion", summary: "finished", branch: null,
    pullRequest: null, error: null, artifacts: [],
  },
};

function terminalFactoryDetail(factoryState: "active" | "completed"): RunDetailRecord {
  return makeRunDetail({
    status: "completed", latestSequence: 1, endedAt: finalEvent.timestamp, result: finalEvent.payload,
    supervisionPolicy: "factory_v1", factoryState,
    orchestration: {
      schemaVersion: 1, startMode: "manual", supervisionPolicy: "factory_v1", policyVersion: 1,
      bootstrapState: "not_required", bootstrapStartCommandId: null, bootstrapPromptCommandId: null,
      objectiveHash: null, bootstrapError: null, factoryState, factoryStateReason: null,
      gates: {
        bootstrap: "not_required", designApproval: "approved", planApproval: "approved",
        execution: "completed", review: "completed", verification: "passed", finish: "approved",
        finishOption: "keep_branch", publication: "not_required",
      },
      verificationFailures: [], approvals: [], verificationException: null,
      createdAt: finalEvent.timestamp, updatedAt: finalEvent.timestamp,
    },
  });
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

function blockedRun(): RunDetailRecord {
  const host = terminalFactoryDetail("active").orchestration!;
  return makeRunDetail({
    status: "ready", latestSequence: 1, supervisionPolicy: "factory_v1",
    timer: { reason: "checkpoint_inactivity", remainingMs: 301_000 },
    orchestration: {
      ...host, factoryState: "waiting_for_human_input", factoryStateReason: "workflow_incomplete: verification, finish",
      verificationFailures: ["pnpm exec playwright install chromium"],
      gates: { ...host.gates, verification: "failed", finish: "none", finishOption: null },
    },
  });
}

async function advancePolling(ms: number): Promise<void> {
  // Let React commit state updates from the async poll before reading the DOM.
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

describe("RunDetail polling lifecycle", () => {
  let visibility: DocumentVisibilityState = "visible";
  let initialState: RunUiState;
  let originalVisibility: PropertyDescriptor | undefined;

  beforeEach(() => {
    vi.useFakeTimers();
    mocks.getRun.mockReset();
    mocks.socketOptions.mockReset();
    initialState = new RunStore().getSnapshot();
    vi.stubGlobal("fetch", async (url: string) => {
      const run = await mocks.getRun(url) as RunDetailRecord | Response;
      if (run instanceof Response) return run;
      return Response.json(url.endsWith("/snapshot")
        ? { run, state: initialState, atSequence: initialState.lastSequence }
        : { run });
    });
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
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  function readySnapshot(run: RunDetailRecord) {
    const store = new RunStore();
    store.applyEvent({
      protocolVersion: 1, runId: run.id, sequence: 1, type: "run_state", timestamp: run.updatedAt,
      payload: { status: "ready", agentActive: false, cwd: "/work", model: null, sessionId: null,
        sessionFile: null, queue: { steering: [], followUp: [] }, pendingDialogIds: [], lastError: null },
    });
    initialState = store.getSnapshot();
    return { run, state: initialState, atSequence: 1 };
  }

  it("counts down a live idle checkpoint, warns at five minutes, and clears on disconnect", async () => {
    const run = blockedRun();
    readySnapshot(run);
    mocks.getRun.mockResolvedValue(run);
    render(<RunDetail runId={run.id} onBack={vi.fn()} onUnauthorized={vi.fn()} />);
    await advancePolling(0);
    expect(screen.getByRole("timer").textContent).toContain("05:01");
    expect(screen.getByTestId("run-timer").textContent).toContain("Idle checkpoint");
    expect(screen.queryByTestId("timer-warning")).toBeNull();
    visibility = "hidden";
    document.dispatchEvent(new Event("visibilitychange"));
    await advancePolling(2_000);
    expect(screen.getByRole("timer").textContent).toContain("04:59");
    expect(screen.getByTestId("timer-warning")).toBeTruthy();
    mocks.getRun.mockResolvedValue({ ...run, timer: { reason: "awaiting_human_timeout", remainingMs: 12_000 } });
    visibility = "visible";
    document.dispatchEvent(new Event("visibilitychange"));
    await advancePolling(0);
    expect(screen.getByTestId("run-timer").textContent).toContain("Dialog timeout");
    mocks.getRun.mockResolvedValue({ ...run, runnerConnected: false });
    await advancePolling(1_000);
    expect(screen.queryByRole("timer")).toBeNull();
  });

  it.each(["approver", "admin"] as const)("requires explicit confirmation and a bounded reason from an authorized %s", async (role) => {
    const run = blockedRun();
    const exception = { reason: "Verified using system Chromium", actorLogin: "maintainer", actorRole: role };
    const approved = { ...run, orchestration: {
      ...run.orchestration, verificationException: exception, factoryState: "ready_for_finish",
      gates: { ...run.orchestration!.gates, verification: "exception" },
    } };
    const request = vi.fn(async (url: string, _init?: RequestInit) =>
      url.endsWith("/snapshot") ? Response.json(readySnapshot(run)) : Response.json({ run: approved, exception }));
    vi.stubGlobal("fetch", request);
    render(<RunDetail runId={run.id} onBack={vi.fn()} onUnauthorized={vi.fn()}
      session={{ authenticated: true, repositories: [{ owner: "acme", name: "target", role }] }} />);
    await advancePolling(0);
    const open = screen.getByRole("button", { name: "Verification exception" });
    fireEvent.click(open);
    expect(screen.getByRole("form", { name: "Verification exception" }).textContent).toContain("playwright install chromium");
    const input = screen.getByLabelText("Reason for exception");
    expect(input.getAttribute("maxlength")).toBe("500");
    fireEvent.change(input, { target: { value: "   " } });
    expect(screen.getByRole("button", { name: "Record exception" }).hasAttribute("disabled")).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(request).toHaveBeenCalledTimes(1);
    fireEvent.click(open);
    fireEvent.change(screen.getByLabelText("Reason for exception"), { target: { value: ` ${exception.reason} ` } });
    fireEvent.click(screen.getByRole("button", { name: "Record exception" }));
    await advancePolling(0);
    const post = request.mock.calls[1];
    expect(post?.[0]).toBe(`/api/runs/${run.id}/verification-exception`);
    expect(post?.[1]).toMatchObject({ method: "POST", body: JSON.stringify({ reason: exception.reason }) });
    expect(screen.getByTestId("orchestration-verification-exception").textContent).toContain(exception.reason);
    expect(screen.queryByRole("button", { name: "Verification exception" })).toBeNull();
    expect(screen.queryByTestId("finish-card")).toBeNull();
    expect(request).toHaveBeenCalledTimes(2);
  });

  it("keeps the reason and shows the denial if authorization changed during confirmation", async () => {
    const run = blockedRun();
    const request = vi.fn(async (url: string) => url.endsWith("/snapshot")
      ? Response.json(readySnapshot(run)) : Response.json({ error: "FORBIDDEN" }, { status: 403 }));
    vi.stubGlobal("fetch", request);
    render(<RunDetail runId={run.id} onBack={vi.fn()} onUnauthorized={vi.fn()}
      session={{ authenticated: true, repositories: [{ owner: "acme", name: "target", role: "approver" }] }} />);
    await advancePolling(0);
    fireEvent.click(screen.getByRole("button", { name: "Verification exception" }));
    const input = screen.getByLabelText("Reason for exception") as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: "Reviewed the alternate runner" } });
    const submit = screen.getByRole("button", { name: "Record exception" });
    fireEvent.click(submit);
    fireEvent.click(submit);
    await advancePolling(0);
    expect(request).toHaveBeenCalledTimes(2);
    expect(input.value).toBe("Reviewed the alternate runner");
    expect(screen.getByRole("form", { name: "Verification exception" }).textContent).toContain("permission");
    expect(screen.queryByTestId("orchestration-verification-exception")).toBeNull();
  });

  it.each(["operator", "viewer", "other-repo", "followup", "closed", "cancelling", "disconnected", "legacy"] as const)(
    "does not offer an exception for %s", async (scenario) => {
      const run = blockedRun();
      if (scenario === "closed") run.status = "failed";
      if (scenario === "cancelling") run.cancelRequestedAt = run.updatedAt;
      if (scenario === "disconnected") run.runnerConnected = false;
      if (scenario === "followup") run.orchestration!.supervisionPolicy = "factory_pr_followup_v1";
      if (scenario === "legacy") run.orchestration!.supervisionPolicy = "legacy";
      readySnapshot(run);
      mocks.getRun.mockResolvedValue(run);
      render(<RunDetail runId={run.id} onBack={vi.fn()} onUnauthorized={vi.fn()}
        session={{ authenticated: true, canDispatch: true, repositories: [{ owner: "acme",
          name: scenario === "other-repo" ? "other" : "target",
          role: scenario === "operator" || scenario === "viewer" ? scenario : "admin" }] }} />);
      await advancePolling(0);
      expect(screen.getByTestId("orchestration-card")).toBeTruthy();
      expect(screen.queryByRole("button", { name: "Verification exception" })).toBeNull();
      if (["closed", "cancelling", "disconnected"].includes(scenario)) expect(screen.queryByRole("timer")).toBeNull();
    },
  );

  it("refreshes only visible terminal PR metadata, including active or paused work, without reopening history", async () => {
    const child = "33333333-3333-4333-8333-333333333333";
    const prFeedback = {
      receiptId: "22222222-2222-4222-8222-222222222222", revision: 1, headSha: "a".repeat(40),
      prNumber: 42, prUrl: "https://github.com/acme/target/pull/42", isCurrentRevision: true,
      ciStatus: "unknown", checkedAt: null, ciRepairEnabled: false, ciRepairRounds: 0,
      canIterate: true, parentRunId: null, trigger: null, activeChild: null,
    } as const;
    const run = makeRunDetail({ status: "completed", endedAt: finalEvent.timestamp, prFeedback });
    mocks.getRun.mockResolvedValueOnce(run).mockResolvedValue({ ...run, prFeedback: {
      ...prFeedback, ciStatus: "passing", checkedAt: finalEvent.timestamp, activeChild: { runId: child, trigger: "ci" },
    } });
    render(<RunDetail runId={run.id} onBack={vi.fn()} onOpenRun={vi.fn()} onUnauthorized={vi.fn()}
      session={{ authenticated: true, repositories: [{ owner: "acme", name: "target", role: "approver" }] }} />);
    await advancePolling(0);
    expect(screen.getByText("CI unknown")).toBeTruthy();
    expect(screen.getByText("Iterate on PR")).toBeTruthy();
    visibility = "hidden";
    document.dispatchEvent(new Event("visibilitychange"));
    await advancePolling(60_000);
    expect(mocks.getRun).toHaveBeenCalledTimes(1);
    visibility = "visible";
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
    expect(screen.getByText("CI passing")).toBeTruthy();
    expect(screen.getByRole("link", { name: /active or paused/i }).getAttribute("href")).toBe(`/runs/${child}`);
    expect(screen.queryByText("Iterate on PR")).toBeNull();
    mocks.getRun.mockResolvedValue({ ...run, prFeedback: { ...prFeedback, isCurrentRevision: false } });
    await advancePolling(30_000);
    expect(screen.queryByText("Iterate on PR")).toBeNull();
    expect(mocks.getRun.mock.calls.map(([url]) => url)).toEqual([
      `/api/runs/${run.id}/snapshot`, `/api/runs/${run.id}`, `/api/runs/${run.id}`,
    ]);
    expect(mocks.socketConnect).toHaveBeenCalledTimes(1);
  });

  it("resumes a factory checkpoint with its policy and no browser-specified branch or objective", async () => {
    const detail = terminalFactoryDetail("completed");
    const result = { ...finalEvent.payload, status: "checkpointed" as const, reason: "checkpoint_requested" };
    const store = new RunStore();
    store.applyEvent({ ...finalEvent, payload: result });
    initialState = store.getSnapshot();
    const run = makeRunDetail({
      ...detail, result, status: "checkpointed", checkpointStatus: "available",
      orchestration: { ...detail.orchestration!, factoryState: "checkpointed" },
      checkpoint: {
        checkpointId: "22222222-2222-4222-8222-222222222222", sourceRunId: detail.id, repository: detail.repository,
        baseSha: detail.sha, headSha: "b".repeat(40), branch: "feature/review", sessionId: "sess-1",
        sessionLeafId: null, sessionFileName: "session.jsonl", model: detail.model, executionMode: "inline",
        protocolVersion: 1, versions: { bridge: "0.1.0", pi: null, superpowers: null, companion: null },
        artifacts: [], lineage: [], committedChanges: true, trackedChanges: false, untrackedFiles: 0,
        messageCount: 4, pendingQuestion: null, reason: result.reason, createdAt: finalEvent.timestamp,
      },
    });
    const request = vi.fn(async (url: string, _init?: RequestInit) => url === "/api/runs"
      ? Response.json({ run: { id: "resumed" } })
      : Response.json({ run, state: initialState, atSequence: 1 }));
    vi.stubGlobal("fetch", request);
    const onOpenRun = vi.fn();
    render(<RunDetail runId={run.id} onBack={vi.fn()} onUnauthorized={vi.fn()} onOpenRun={onOpenRun}
      session={{ authenticated: true, canDispatch: true }} />);
    await advancePolling(0);
    expect(screen.getByTestId("checkpoint-card").textContent).toContain("fresh approvals");
    fireEvent.change(screen.getByTestId("checkpoint-answer"), { target: { value: "Rerun the checks" } });
    fireEvent.click(screen.getByTestId("checkpoint-resume-button"));
    await advancePolling(0);
    const post = request.mock.calls.find(([url]) => url === "/api/runs");
    expect(JSON.parse(String(post?.[1]?.body))).toEqual({
      repository: "acme/target", resumeFromRunId: run.id, supervisionPolicy: "factory_v1", pendingAnswer: "Rerun the checks",
    });
    expect(onOpenRun).toHaveBeenCalledExactlyOnceWith("resumed");
  });

  it("hydrates a terminal run once, without a detail refresh, and resumes at its exact cursor", async () => {
    const store = new RunStore();
    store.applyEvent(finalEvent);
    initialState = store.getSnapshot();
    const run = makeRunDetail({
      status: "completed", endedAt: finalEvent.timestamp, result: finalEvent.payload, latestSequence: 1,
    });
    mocks.getRun.mockResolvedValue(run);
    render(<StrictMode><RunDetail runId={run.id} onBack={vi.fn()} onUnauthorized={vi.fn()} /></StrictMode>);
    await advancePolling(2_000);
    expect(screen.getByTestId("result-status").textContent).toBe("completed");
    expect(mocks.getRun).toHaveBeenCalledExactlyOnceWith(`/api/runs/${run.id}/snapshot`);
    expect(mocks.socketOptions.mock.calls[0]?.[0].initialCursor).toBe(1);
    expect(mocks.socketConnect).toHaveBeenCalledTimes(1);
  });

  it.each(["malformed source", "populated zero cursor"])("falls back before rendering a snapshot with %s", async (problem) => {
    const run = makeRunDetail();
    const base = `/api/runs/${run.id}`;
    const invalid = problem === "malformed source"
      ? { run: { ...run, source: {} }, state: initialState }
      : { run, state: { ...initialState, extensionTitle: "unexpected stale title" } };
    mocks.getRun
      .mockResolvedValueOnce(Response.json({ ...invalid, atSequence: 0 }))
      .mockResolvedValueOnce(run)
      .mockResolvedValueOnce(Response.json({
        runId: run.id, after: 0, events: [], hasMore: false, latestSequence: 0, nextAfter: 0,
      }));
    render(<RunDetail runId={run.id} onBack={vi.fn()} onUnauthorized={vi.fn()} />);
    await advancePolling(0);
    expect(mocks.getRun.mock.calls).toEqual([[`${base}/snapshot`], [base], [`${base}/events?after=0&limit=200`]]);
    expect(screen.getByTestId("run-detail-repo").textContent).toBe("acme/target");
    expect(mocks.socketConnect).toHaveBeenCalledTimes(1);
  });

  it("refreshes detail when a finalization arrives after hydration", async () => {
    const run = makeRunDetail();
    mocks.getRun.mockResolvedValueOnce(run).mockResolvedValueOnce({
      ...run, latestSequence: 1, result: finalEvent.payload, status: "completed", endedAt: finalEvent.timestamp,
    });
    render(<RunDetail runId={run.id} onBack={vi.fn()} onUnauthorized={vi.fn()} />);
    await advancePolling(0);
    act(() => mocks.socketOptions.mock.calls[0]?.[0].onEvent(finalEvent));
    await advancePolling(2_000);
    expect(mocks.getRun.mock.calls).toEqual([[`/api/runs/${run.id}/snapshot`], [`/api/runs/${run.id}`]]);
    expect(screen.getByTestId("result-status").textContent).toBe("completed");
  });

  it("refreshes on the final WS event even if polling saw its sequence before reconciliation", async () => {
    const pending = terminalFactoryDetail("active");
    mocks.getRun.mockResolvedValueOnce(makeRunDetail())
      .mockResolvedValueOnce(pending)
      .mockResolvedValueOnce(terminalFactoryDetail("completed"));
    render(<RunDetail runId={pending.id} onBack={vi.fn()} onUnauthorized={vi.fn()} />);
    await advancePolling(0);
    await advancePolling(1_000);
    expect(screen.getByTestId("orchestration-factory-state").textContent).toBe("active");
    act(() => mocks.socketOptions.mock.calls[0]?.[0].onEvent(finalEvent));
    await advancePolling(3_000);
    expect(screen.getByTestId("orchestration-factory-state").textContent).toBe("completed");
    expect(mocks.getRun).toHaveBeenCalledTimes(3);
  });

  it("stops refreshing a terminal snapshot as soon as its delayed factory metadata reconciles", async () => {
    const store = new RunStore();
    store.applyEvent(finalEvent);
    initialState = store.getSnapshot();
    const pending = terminalFactoryDetail("active");
    mocks.getRun.mockResolvedValueOnce(pending).mockResolvedValueOnce(pending)
      .mockResolvedValueOnce(terminalFactoryDetail("completed"));
    render(<RunDetail runId={pending.id} onBack={vi.fn()} onUnauthorized={vi.fn()} />);
    await advancePolling(0);
    await advancePolling(5_000);
    expect(screen.getByTestId("orchestration-factory-state").textContent).toBe("completed");
    expect(mocks.getRun).toHaveBeenCalledTimes(3);
  });

  it("does not poll during a slow initial request or connect after unmount", async () => {
    const run = makeRunDetail();
    let resolve!: (value: RunDetailRecord) => void;
    mocks.getRun.mockReturnValue(new Promise<RunDetailRecord>((done) => { resolve = done; }));
    const view = render(<RunDetail runId={run.id} onBack={vi.fn()} onUnauthorized={vi.fn()} />);
    await advancePolling(3_000);
    expect(mocks.getRun).toHaveBeenCalledTimes(1);
    view.unmount();
    resolve(run);
    await advancePolling(0);
    expect(mocks.socketConnect).not.toHaveBeenCalled();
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
      .mockResolvedValueOnce(Response.json({ error: "FORBIDDEN" }, { status: 403 }));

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
      .mockResolvedValueOnce(Response.json({ error: "SESSION_EXPIRED" }, { status: 401 }));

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
