// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RunWorkspace } from "./RunWorkspace";
import { RunStore } from "../state/run";
import { makeDialog, makeProjection } from "./workflowTestFixtures";

afterEach(() => cleanup());

describe("RunWorkspace dashboard layout", () => {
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
    render(
      <RunWorkspace
        store={store}
        state={state}
        sendCommand={sendCommand}
        socketReady
        connectionLabel="Control plane"
        shutdownLabel="Finish run"
      />,
    );
    const approval = screen.getByTestId("approval-card");
    const conversation = screen.getByTestId("conversation");
    expect(approval.compareDocumentPosition(conversation) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.getByTestId("composer")).toBeTruthy();
    expect(screen.getByTestId("phase-stepper")).toBeTruthy();
    expect(screen.getByTestId("execution-mode-card")).toBeTruthy();
    expect(screen.getByTestId("run-header")).toBeTruthy();
    expect(screen.getByTestId("dialog-host")).toBeTruthy();
    expect(screen.getByTestId("workflow-panel-artifacts")).toBeTruthy();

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
});
