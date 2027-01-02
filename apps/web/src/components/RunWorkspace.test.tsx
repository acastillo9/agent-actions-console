// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RunOrchestrationSnapshot } from "@agent-actions-console/protocol";
import { RunWorkspace } from "./RunWorkspace";
import { RunStore } from "../state/run";
import { makeArtifact, makeDialog, makeProjection } from "./workflowTestFixtures";

function createMockMatchMedia(matches: boolean): MediaQueryList {
  return {
    media: "(prefers-color-scheme: dark)",
    matches,
    onchange: null,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    addListener: vi.fn(),
    removeListener: vi.fn(),
    dispatchEvent: vi.fn(() => true),
  } as unknown as MediaQueryList;
}

describe("RunWorkspace dashboard layout", () => {
  const originalMatchMedia = window.matchMedia;

  beforeEach(() => {
    document.title = "Run · Agent Actions Console";
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      writable: true,
      value: vi.fn(() => createMockMatchMedia(false)),
    });
  });

  afterEach(() => {
    cleanup();
    document.title = "Agent Actions Console";
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      writable: true,
      value: originalMatchMedia,
    });
    vi.restoreAllMocks();
  });

  it("warns before incomplete factory shutdown, allows cancellation and requires an explicit override", () => {
    const store = new RunStore();
    const state = {
      ...store.getSnapshot(), runId: "run-1", connection: { status: "connected" as const, clients: 1 },
      run: { ...store.getSnapshot().run, status: "ready" as const },
      lastSettled: { aborted: false, timestamp: "2026-12-31T16:53:35Z" },
    };
    const orchestration: RunOrchestrationSnapshot = {
      schemaVersion: 1, startMode: "automatic", supervisionPolicy: "factory_v1", policyVersion: 1,
      bootstrapState: "prompt_accepted", bootstrapStartCommandId: null, bootstrapPromptCommandId: null,
      objectiveHash: null, bootstrapError: null, factoryState: "waiting_for_human_input", factoryStateReason: null,
      gates: {
        bootstrap: "satisfied", designApproval: "approved", planApproval: "approved", execution: "pending",
        review: "completed", verification: "passed", finish: "approved", finishOption: "push_pr", publication: "verified",
      },
      verificationFailures: [], approvals: [], verificationException: null,
      createdAt: state.lastSettled.timestamp, updatedAt: state.lastSettled.timestamp,
    };
    const sendCommand = vi.fn(() => true);
    const props = { store, state, sendCommand, socketReady: true, shutdownLabel: "Finish run" };
    const { rerender } = render(<RunWorkspace {...props} orchestration={orchestration} />);
    expect(screen.getByTestId("shutdown-warning").textContent).toContain("execution completion report");
    fireEvent.click(screen.getByTestId("shutdown-button"));
    expect(screen.getByTestId("shutdown-warning").textContent).toContain("failed");
    fireEvent.click(screen.getByRole("button", { name: "Keep working" }));
    expect(sendCommand).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId("shutdown-button"));
    fireEvent.click(screen.getByRole("button", { name: "Finish anyway" }));
    expect(sendCommand).toHaveBeenCalledExactlyOnceWith({ type: "shutdown" });

    const finishDialog = makeDialog({
      requestId: "finish", method: "select", options: ["Push branch and create pull request", "Keep branch (no push)"],
    });
    const pending = makeProjection({
      currentPhase: "finishing",
      approvals: [{
        id: "approval:finish", kind: "finish", status: "pending", summary: "Publish branch?", source: "reported",
        dialogRequestId: finishDialog.requestId, selectedChoice: null, approved: null,
        choices: [{ label: "Push branch and create pull request", approved: true }],
        createdAt: state.lastSettled.timestamp, updatedAt: state.lastSettled.timestamp,
      }],
    });
    const pendingState = { ...state, workflowProjection: pending, dialogs: [finishDialog] };
    rerender(<RunWorkspace {...props} state={pendingState} orchestration={orchestration} />);
    expect(screen.queryByTestId("approval-choice-0")).toBeNull();
    expect(screen.queryByTestId("dialog-option-0")).toBeNull();
    expect((screen.getByTestId("finish-choice-0") as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByTestId("finish-cancel"));
    expect(sendCommand).toHaveBeenLastCalledWith({ type: "dialog_response", requestId: "finish", response: { cancelled: true } });

    const gates = { ...orchestration.gates, execution: "completed", verification: "exception" } as const;
    sendCommand.mockClear();
    rerender(<RunWorkspace {...props} orchestration={{ ...orchestration, gates: { ...gates, publication: "pending" } }} />);
    fireEvent.click(screen.getByTestId("shutdown-button"));
    expect(screen.getByTestId("shutdown-warning").textContent).toContain("verified PR receipt");
    expect(sendCommand).not.toHaveBeenCalled();
    rerender(<RunWorkspace {...props} orchestration={{ ...orchestration, gates }} />);
    expect(screen.queryByTestId("shutdown-warning")).toBeNull();
    fireEvent.click(screen.getByTestId("shutdown-button"));
    expect(sendCommand).toHaveBeenCalledExactlyOnceWith({ type: "shutdown" });

    const followup = { ...orchestration, supervisionPolicy: "factory_pr_followup_v1" as const,
      gates: { ...gates, designApproval: "pending" as const, planApproval: "pending" as const } };
    rerender(<RunWorkspace {...props} state={pendingState} orchestration={followup} />);
    expect(screen.queryByTestId("dialog-option-0")).toBeNull();
    expect(screen.getByTestId("orchestration-gate-designApproval").textContent).toContain("skipped");
    expect(screen.getByTestId("orchestration-gate-planApproval").textContent).toContain("skipped");
    expect(screen.getByTestId("finish-blocked").textContent).toContain("verification");
    expect(screen.getByTestId("shutdown-warning").textContent).not.toContain("design approval");
    rerender(<RunWorkspace {...props} orchestration={{ ...followup, gates: { ...followup.gates, verification: "passed" } }} />);
    expect(screen.queryByTestId("shutdown-warning")).toBeNull();

    rerender(<RunWorkspace {...props} orchestration={{ ...orchestration, supervisionPolicy: "legacy" }} />);
    expect(screen.queryByTestId("shutdown-warning")).toBeNull();
    rerender(<RunWorkspace {...props} orchestration={{ ...orchestration, factoryState: "failed" }} />);
    expect(screen.queryByTestId("shutdown-warning")).toBeNull();
    expect((screen.getByTestId("shutdown-button") as HTMLButtonElement).disabled).toBe(true);
  });

  it("explains a blocked finish without offering PR approval and links to the failed checks", () => {
    const store = new RunStore();
    const timestamp = "2027-01-01T21:39:19Z";
    const state = {
      ...store.getSnapshot(), runId: "run-1", connection: { status: "connected" as const, clients: 1 },
      run: { ...store.getSnapshot().run, status: "ready" as const },
      lastSettled: { aborted: false, timestamp },
      workflowProjection: makeProjection({ currentPhase: "blocked" }),
    };
    const orchestration: RunOrchestrationSnapshot = {
      schemaVersion: 1, startMode: "automatic", supervisionPolicy: "factory_v1", policyVersion: 1,
      bootstrapState: "prompt_accepted", bootstrapStartCommandId: null, bootstrapPromptCommandId: null,
      objectiveHash: null, bootstrapError: null, factoryState: "waiting_for_human_input",
      factoryStateReason: "workflow_incomplete: verification, finish",
      gates: {
        bootstrap: "satisfied", designApproval: "approved", planApproval: "approved", execution: "completed",
        review: "completed", verification: "failed", finish: "none", finishOption: null, publication: "not_required",
      },
      verificationFailures: ["pnpm test"], approvals: [], verificationException: null, createdAt: timestamp, updatedAt: timestamp,
    };
    const props = { state, store, orchestration, sendCommand: vi.fn(() => true), socketReady: true };
    const { rerender } = render(<RunWorkspace {...props} />);
    expect(screen.getByTestId("orchestration-factory-state").textContent).toBe("Blocked — verification failed");
    expect(screen.getByTestId("shutdown-warning").textContent).toContain("No PR approval is pending");
    expect(screen.queryByTestId("finish-card")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "View verification" }));
    expect(screen.getByTestId("workflow-tab-verification").getAttribute("aria-selected")).toBe("true");
    expect(props.sendCommand).not.toHaveBeenCalled();
    rerender(<RunWorkspace {...props} state={{ ...state, dialogs: [makeDialog({ requestId: "input", status: "pending" })] }} />);
    expect(screen.queryByText(/No PR approval is pending/)).toBeNull();
    rerender(<RunWorkspace {...props} orchestration={{ ...orchestration, factoryState: "checkpointed" }} />);
    expect(screen.queryByTestId("shutdown-warning")).toBeNull();
  });

  it("makes pending approvals dominant, preserves conversation/dialog/composer, and exposes accessible workflow tabs", () => {
    const store = new RunStore();
    const projection = makeProjection({
      currentPhase: "design_review",
      currentPhaseSource: "reported",
      approvals: [
        {
          id: "approval:1",
          kind: "design",
          status: "pending",
          summary: "Approve design",
          source: "reported",
          choices: [{ label: "Approve design", approved: true }],
          selectedChoice: null,
          approved: null,
          toolCallId: "tool-1",
          dialogRequestId: "d-1",
          createdAt: "2026-12-20T00:00:00.000Z",
          updatedAt: "2026-12-20T00:00:00.000Z",
        },
      ],
      verifications: [
        {
          id: "v1",
          command: "node --test",
          suite: null,
          outcome: "failed",
          evidence: "1 failure",
          source: "reported",
          independentlyVerified: false,
          timestamp: "2026-12-20T00:00:00.000Z",
        },
      ],
    });
    const state = {
      ...store.getSnapshot(),
      runId: "run-1",
      connection: { status: "connected" as const, clients: 1 },
      workflowProjection: projection,
      workflowArtifacts: {},
      dialogs: [makeDialog({ requestId: "d-1", method: "confirm", title: "Proceed?" })],
    };
    const sendCommand = vi.fn(() => true);
    const { container } = render(
      <RunWorkspace
        store={store}
        state={state}
        sendCommand={sendCommand}
        socketReady
        connectionLabel="Control plane"
        shutdownLabel="Finish run"
      />,
    );
    expect(container.querySelector("img")).toBeNull();
    const approval = screen.getByTestId("approval-card");
    const conversation = screen.getByTestId("conversation");
    expect(approval.compareDocumentPosition(conversation) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.getByTestId("composer")).toBeTruthy();
    expect(screen.getByTestId("phase-stepper")).toBeTruthy();
    expect(screen.getByTestId("execution-mode-card")).toBeTruthy();
    expect(screen.getByTestId("run-header")).toBeTruthy();
    expect(screen.getByTestId("dialog-host")).toBeTruthy();
    expect(screen.getByTestId("workflow-panel-artifacts")).toBeTruthy();
    expect(screen.getByTestId("theme-toggle")).toBeTruthy();
    expect(document.title).toBe("Action needed · Run · Agent Actions Console");

    const tabs = screen.getAllByRole("tab");
    expect(tabs.map((tab) => tab.getAttribute("aria-selected"))).toEqual([
      "true",
      "false",
      "false",
      "false",
      "false",
    ]);
    const verificationTab = screen.getByTestId("workflow-tab-verification");
    expect(verificationTab.tagName).toBe("BUTTON");
    fireEvent.click(verificationTab);
    expect(verificationTab.getAttribute("aria-selected")).toBe("true");
    expect(screen.getByTestId("workflow-panel-verification")).toBeTruthy();
    expect(screen.getByTestId("verification-item").getAttribute("data-outcome")).toBe("failed");

    fireEvent.click(screen.getByTestId("approval-approve"));
    expect(sendCommand).toHaveBeenCalledTimes(1);
    expect(sendCommand).toHaveBeenCalledWith({
      type: "dialog_response",
      requestId: "d-1",
      response: { confirmed: true },
    });
  });

  it("prefixes document.title with Action needed for pending dialogs or approvals, never double-prefixes, and restores cleanly", () => {
    const store = new RunStore();
    const baseState = {
      ...store.getSnapshot(),
      runId: "run-2",
      connection: { status: "connected" as const, clients: 1 },
    };

    const { rerender, unmount } = render(
      <RunWorkspace
        store={store}
        state={baseState}
        sendCommand={vi.fn(() => true)}
        socketReady
      />,
    );
    expect(document.title).toBe("Run · Agent Actions Console");

    // Pending dialog triggers prefix
    rerender(
      <RunWorkspace
        store={store}
        state={{
          ...baseState,
          dialogs: [makeDialog({ requestId: "dlg-1", status: "pending" })],
        }}
        sendCommand={vi.fn(() => true)}
        socketReady
      />,
    );
    expect(document.title).toBe("Action needed · Run · Agent Actions Console");

    // Adding a pending approval on top never double-prefixes
    const approvalProjection = makeProjection({
      approvals: [
        {
          id: "approval:2",
          kind: "plan",
          status: "pending",
          summary: "Approve plan",
          source: "reported",
          choices: [{ label: "Approve", approved: true }],
          selectedChoice: null,
          approved: null,
          toolCallId: "t-2",
          createdAt: "2026-12-20T00:00:00.000Z",
          updatedAt: "2026-12-20T00:00:00.000Z",
        },
      ],
    });
    rerender(
      <RunWorkspace
        store={store}
        state={{
          ...baseState,
          dialogs: [makeDialog({ requestId: "dlg-1", status: "pending" })],
          workflowProjection: approvalProjection,
        }}
        sendCommand={vi.fn(() => true)}
        socketReady
      />,
    );
    expect(document.title).toBe("Action needed · Run · Agent Actions Console");

    // Clearing dialog while approval remains pending keeps prefix
    rerender(
      <RunWorkspace
        store={store}
        state={{
          ...baseState,
          dialogs: [makeDialog({ requestId: "dlg-1", status: "answered" })],
          workflowProjection: approvalProjection,
        }}
        sendCommand={vi.fn(() => true)}
        socketReady
      />,
    );
    expect(document.title).toBe("Action needed · Run · Agent Actions Console");

    // Clearing both restores base title
    rerender(
      <RunWorkspace
        store={store}
        state={{
          ...baseState,
          dialogs: [makeDialog({ requestId: "dlg-1", status: "answered" })],
          workflowProjection: makeProjection({ approvals: [] }),
        }}
        sendCommand={vi.fn(() => true)}
        socketReady
      />,
    );
    expect(document.title).toBe("Run · Agent Actions Console");

    // Unmounting while action-needed is active strips the prefix
    rerender(
      <RunWorkspace
        store={store}
        state={{
          ...baseState,
          dialogs: [makeDialog({ requestId: "dlg-2", status: "pending" })],
        }}
        sendCommand={vi.fn(() => true)}
        socketReady
      />,
    );
    expect(document.title).toBe("Action needed · Run · Agent Actions Console");
    unmount();
    expect(document.title).toBe("Run · Agent Actions Console");
  });

  it("renders unified sticky command bar slots with admin divider and inline alert", () => {
    const store = new RunStore();
    const state = {
      ...store.getSnapshot(),
      runId: "run-3",
      connection: { status: "connected" as const, clients: 1 },
    };

    const { container } = render(
      <RunWorkspace
        store={store}
        state={state}
        sendCommand={vi.fn(() => true)}
        socketReady
        commandBarLeft={<div data-testid="custom-left">acme/target</div>}
        commandBarAdminActions={
          <button type="button" data-testid="custom-admin">
            Checkpoint run
          </button>
        }
        commandBarAlert={
          <span role="alert" data-testid="custom-alert">
            Action failed
          </span>
        }
      />,
    );

    expect(container.querySelector("header.workspace-command-bar")).not.toBeNull();
    expect(screen.getByTestId("custom-left")).toBeTruthy();
    expect(screen.getByTestId("custom-admin")).toBeTruthy();
    expect(screen.getByTestId("custom-alert")).toBeTruthy();
    expect(screen.getByTestId("theme-toggle")).toBeTruthy();
    expect(container.querySelector(".workspace-bar-divider")).not.toBeNull();
  });

  it("syncs --workspace-bar-height from the sticky command bar height via ResizeObserver", () => {
    const originalResizeObserver = globalThis.ResizeObserver;
    let observedCallback: ResizeObserverCallback | null = null;
    const disconnect = vi.fn();
    class FakeResizeObserver {
      constructor(cb: ResizeObserverCallback) {
        observedCallback = cb;
      }
      observe(): void {
        // Triggered below by test
      }
      unobserve(): void {
        // No-op
      }
      disconnect(): void {
        disconnect();
      }
    }
    globalThis.ResizeObserver = FakeResizeObserver as unknown as typeof ResizeObserver;

    try {
      const store = new RunStore();
      const state = {
        ...store.getSnapshot(),
        runId: "run-4",
        connection: { status: "connected" as const, clients: 1 },
      };

      const { container, unmount } = render(
        <RunWorkspace
          store={store}
          state={state}
          sendCommand={vi.fn(() => true)}
          socketReady
        />,
      );

      const appEl = screen.getByTestId("app");
      const headerEl = container.querySelector("header.workspace-command-bar") as HTMLElement;
      expect(headerEl).not.toBeNull();
      vi.spyOn(headerEl, "getBoundingClientRect").mockReturnValue({
        width: 1200,
        height: 104.2,
        top: 0,
        left: 0,
        right: 1200,
        bottom: 104.2,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      });

      const setPropertySpy = vi.spyOn(appEl.style, "setProperty");

      act(() => {
        observedCallback?.([], {} as ResizeObserver);
      });

      expect(appEl.style.getPropertyValue("--workspace-bar-height")).toBe("105px");
      expect(setPropertySpy).toHaveBeenCalledTimes(1);

      act(() => {
        observedCallback?.([], {} as ResizeObserver);
      });
      expect(setPropertySpy).toHaveBeenCalledTimes(1);

      unmount();
      expect(disconnect).toHaveBeenCalledTimes(1);
    } finally {
      globalThis.ResizeObserver = originalResizeObserver;
    }
  });

  it("renders live count pills, verification failure dot, and diff indicator across workflow tabs", () => {
    const store = new RunStore();
    const spec = makeArtifact({
      path: "docs/superpowers/specs/design.md",
      kind: "spec",
      content: "# Design\n",
    });
    const reviewArtifact = makeArtifact({
      path: ".superpowers/sdd/demo/review.diff",
      kind: "review",
      content: "review notes",
    });
    const testArtifact = makeArtifact({
      path: ".superpowers/sdd/demo/tests.log",
      kind: "test",
      content: "all passed",
    });
    const diffArtifact = makeArtifact({
      path: ".agent-actions-console/git-diff.patch",
      kind: "diff",
      synthetic: true,
      content: "diff --git a/a.ts b/a.ts\n+const x = 1;\n",
    });

    const projection = makeProjection({
      artifacts: [
        {
          // Overlaps with workflowArtifacts[spec.path] and must be deduplicated
          path: spec.path,
          kind: "spec",
          revision: spec.revision,
          sha256: spec.sha256,
          bytes: spec.bytes,
          truncated: false,
          binary: false,
        },
        {
          path: "docs/superpowers/plans/plan.md",
          kind: "plan",
          revision: "b".repeat(64),
          sha256: "b".repeat(64),
          bytes: 42,
          truncated: false,
          binary: false,
        },
      ],
      tasks: [
        { id: "t1", title: "Step 1", status: "completed", source: "inferred" },
        { id: "t2", title: "Step 2", status: "completed", source: "reported" },
        { id: "t3", title: "Step 3", status: "in_progress", source: "reported" },
      ],
      findings: [
        { id: "f1", summary: "API ruled", status: "ruled", source: "inferred" },
        { id: "f2", summary: "Minor nit", status: "parked", source: "inferred" },
      ],
      verifications: [
        {
          id: "v1",
          command: "pnpm lint",
          suite: null,
          outcome: "passed",
          evidence: "ok",
          source: "observed",
          independentlyVerified: true,
          timestamp: "2026-12-20T00:00:00.000Z",
        },
        {
          id: "v2",
          command: "pnpm test",
          suite: null,
          outcome: "failed",
          evidence: "1 failure",
          source: "observed",
          independentlyVerified: true,
          timestamp: "2026-12-20T00:01:00.000Z",
        },
      ],
    });

    const state = {
      ...store.getSnapshot(),
      runId: "run-tabs-1",
      connection: { status: "connected" as const, clients: 1 },
      workflowProjection: projection,
      workflowArtifacts: {
        [spec.path]: spec,
        [reviewArtifact.path]: reviewArtifact,
        [testArtifact.path]: testArtifact,
        [diffArtifact.path]: diffArtifact,
      },
    };

    const { rerender } = render(
      <RunWorkspace
        store={store}
        state={state}
        sendCommand={vi.fn(() => true)}
        socketReady
      />,
    );

    // 5 unique artifacts: spec (deduped), plan, review, test, diff
    expect(screen.getByTestId("workflow-tab-count-artifacts").textContent).toBe("5");
    expect(screen.getByTestId("workflow-tab-artifacts").textContent).toBe("Artifacts 5");
    expect(screen.getByTestId("workflow-tab-count-tasks").textContent).toBe("2/3");
    expect(screen.getByTestId("workflow-tab-tasks").textContent).toBe("Tasks 2/3");
    // 2 findings + 2 review/test artifacts
    expect(screen.getByTestId("workflow-tab-count-reviews").textContent).toBe("4");
    expect(screen.getByTestId("workflow-tab-count-verification").textContent).toBe("2");
    expect(screen.getByTestId("workflow-tab-verification-failed-dot")).toBeTruthy();
    expect(screen.getByTestId("workflow-tab-diff-indicator")).toBeTruthy();

    // All 5 role="tab" buttons preserve aria-selected and aria-controls
    const tabs = screen.getAllByRole("tab");
    expect(tabs).toHaveLength(5);
    expect(tabs[0]?.getAttribute("aria-controls")).toBe("workflow-panel-artifacts");
    expect(tabs[3]?.getAttribute("aria-controls")).toBe("workflow-panel-verification");

    // Passing-only verifications hide the failure dot, and an empty diff hides the diff dot
    const emptyDiff = makeArtifact({
      path: ".agent-actions-console/git-diff.patch",
      kind: "diff",
      synthetic: true,
      content: "",
    });
    rerender(
      <RunWorkspace
        store={store}
        state={{
          ...state,
          workflowProjection: makeProjection({
            verifications: [
              {
                id: "v1",
                command: "pnpm lint",
                suite: null,
                outcome: "passed",
                evidence: "ok",
                source: "observed",
                independentlyVerified: true,
                timestamp: "2026-12-20T00:00:00.000Z",
              },
            ],
          }),
          workflowArtifacts: { [emptyDiff.path]: emptyDiff },
        }}
        sendCommand={vi.fn(() => true)}
        socketReady
      />,
    );

    expect(screen.getByTestId("workflow-tab-count-artifacts").textContent).toBe("1");
    expect(screen.getByTestId("workflow-tab-count-tasks").textContent).toBe("0/0");
    expect(screen.getByTestId("workflow-tab-count-reviews").textContent).toBe("0");
    expect(screen.getByTestId("workflow-tab-count-verification").textContent).toBe("1");
    expect(screen.queryByTestId("workflow-tab-verification-failed-dot")).toBeNull();
    expect(screen.queryByTestId("workflow-tab-diff-indicator")).toBeNull();
  });

  it("renders polished Notifications, Extension state, Lifecycle, and collapsible Diagnostics panels as text-safe content", () => {
    const store = new RunStore();
    const state = {
      ...store.getSnapshot(),
      runId: "run-secondary-1",
      connection: { status: "connected" as const, clients: 1 },
      notifications: [
        {
          id: "n1",
          level: "info" as const,
          message: "Connected cleanly",
          timestamp: "2026-12-20T00:00:00.000Z",
        },
        {
          id: "n2",
          level: "warning" as const,
          message: "Rate limit nearing <img src=x onerror=alert(1)>",
          timestamp: "2026-12-20T00:00:01.000Z",
        },
        {
          id: "n3",
          level: "error" as const,
          message: "Tool failed <script>alert(1)</script>",
          timestamp: "2026-12-20T00:00:02.000Z",
        },
      ],
      extensionTitle: "Superpowers Companion",
      extensionStatus: { phase: "execution", mode: "inline" },
      extensionWidgets: { summary: ["line 1", "<b>line 2</b>"] },
      extensionEditorText: "Suggested reply text",
      retry: {
        phase: "start" as const,
        attempt: 2,
        maxAttempts: 5,
        errorMessage: "temporary 503",
      },
      compaction: {
        phase: "end" as const,
        reason: "context threshold",
      },
      processExit: {
        code: 1,
        signal: "SIGTERM",
        expected: false,
        error: "unexpected exit",
        timestamp: "2026-12-20T00:00:05.000Z",
      },
      diagnostics: Array.from({ length: 25 }, (_, i) => ({
        level: (i % 4 === 0 ? "error" : i % 4 === 1 ? "warn" : i % 4 === 2 ? "info" : "debug") as
          | "error"
          | "warn"
          | "info"
          | "debug",
        source: "stderr" as const,
        message: `diag-${i + 1}`,
        timestamp: `2026-12-20T00:00:${String(i).padStart(2, "0")}.000Z`,
      })),
    };

    const { container } = render(
      <RunWorkspace
        store={store}
        state={state}
        sendCommand={vi.fn(() => true)}
        socketReady
      />,
    );

    const notifications = screen.getByTestId("notifications");
    expect(notifications.classList.contains("notifications-panel")).toBe(true);
    expect(notifications.querySelectorAll("li")).toHaveLength(3);
    expect(notifications.textContent).toContain("<img src=x onerror=alert(1)>");
    expect(notifications.textContent).toContain("<script>alert(1)</script>");

    const ext = screen.getByTestId("extension-state");
    expect(ext.classList.contains("extension-state-panel")).toBe(true);
    expect(ext.textContent).toContain("Superpowers Companion");
    expect(ext.textContent).toContain("execution");
    expect(screen.getByTestId("extension-widget-summary").textContent).toContain("<b>line 2</b>");
    expect(ext.textContent).toContain("Suggested reply text");

    const lifecycle = screen.getByTestId("lifecycle-state");
    expect(lifecycle.classList.contains("lifecycle-panel")).toBe(true);
    expect(lifecycle.textContent).toContain("2/5");
    expect(lifecycle.textContent).toContain("context threshold");
    const processExit = screen.getByTestId("process-exit");
    expect(processExit.textContent).toContain("unexpected");
    expect(processExit.textContent).toContain("SIGTERM");

    const diagnostics = screen.getByTestId("diagnostics");
    expect(diagnostics.classList.contains("diagnostics-panel")).toBe(true);
    expect(diagnostics.querySelector("summary")?.textContent).toContain("25");
    const diagRows = diagnostics.querySelectorAll("li");
    expect(diagRows).toHaveLength(20);
    expect(diagRows[0]?.textContent).toContain("diag-6");
    expect(diagRows[19]?.textContent).toContain("diag-25");

    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelector("script")).toBeNull();
    expect(container.querySelector("b")).toBeNull();
  });
});
