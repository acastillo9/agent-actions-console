// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RunWorkspace } from "./RunWorkspace";
import { RunStore } from "../state/run";
import { makeDialog, makeProjection } from "./workflowTestFixtures";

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
});
