// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RunStatePayload } from "@agent-actions-console/protocol";
import { emptyRunState } from "../state/run";
import { RunControls } from "./RunControls";

afterEach(() => cleanup());

function makeRun(overrides: Partial<RunStatePayload> = {}): RunStatePayload {
  return {
    ...emptyRunState("/tmp/target"),
    ...overrides,
  };
}

describe("RunControls", () => {
  it("renders compact frameless controls with live connection badge, agent status pill, and button actions", () => {
    const onStart = vi.fn();
    const onAbort = vi.fn();
    const onShutdown = vi.fn();

    const { container } = render(
      <RunControls
        connectionStatus="connected"
        clients={2}
        run={makeRun({ status: "not_started", model: "claude-sonnet", sessionId: "sess-1" })}
        lastSettled={null}
        connectionLabel="Control plane"
        shutdownLabel="Finish run"
        onStart={onStart}
        onAbort={onAbort}
        onShutdown={onShutdown}
      />,
    );

    const root = screen.getByTestId("run-controls");
    expect(root.className).not.toContain("panel");
    expect(container.querySelector("img")).toBeNull();
    // Redundant metadata block (Session/cwd/Model) is omitted in compact command bar
    expect(root.textContent).not.toContain("Session: sess-1");
    expect(root.textContent).not.toContain("cwd: /tmp/target");

    const conn = screen.getByTestId("connection-status");
    expect(conn.textContent).toContain("Control plane: Connected (2 clients)");
    expect(conn.getAttribute("data-connection")).toBe("connected");

    const agent = screen.getByTestId("agent-status");
    expect(agent.textContent).toContain("Not started");
    expect(agent.getAttribute("data-streaming")).toBe("false");

    const startBtn = screen.getByTestId("start-button") as HTMLButtonElement;
    const stopBtn = screen.getByTestId("stop-button") as HTMLButtonElement;
    const clearCheckbox = screen.getByTestId("clear-queue-checkbox") as HTMLInputElement;
    const shutdownBtn = screen.getByTestId("shutdown-button") as HTMLButtonElement;

    expect(startBtn.disabled).toBe(false);
    expect(startBtn.className).toContain("btn-primary");
    expect(stopBtn.disabled).toBe(true);
    expect(stopBtn.className).toContain("btn-danger-outline");
    expect(clearCheckbox.disabled).toBe(true);
    expect(shutdownBtn.disabled).toBe(false);
    expect(shutdownBtn.textContent).toContain("Finish run");

    fireEvent.click(startBtn);
    expect(onStart).toHaveBeenCalledTimes(1);

    fireEvent.click(shutdownBtn);
    expect(onShutdown).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId("queue-status")).toBeNull();
    expect(screen.queryByTestId("clear-queue-count")).toBeNull();
    expect(screen.queryByTestId("run-error")).toBeNull();
  });

  it("enables Stop agent and Clear queue pill while streaming, displays pulsing indicator and inline queue counts", () => {
    const onAbort = vi.fn();
    render(
      <RunControls
        connectionStatus="connected"
        clients={1}
        run={makeRun({
          status: "streaming",
          agentActive: true,
          queue: {
            steering: ["steer 1"],
            followUp: ["follow 1", "follow 2"],
          },
        })}
        lastSettled={null}
        connectionLabel="Bridge"
        shutdownLabel="Shutdown bridge"
        onStart={vi.fn()}
        onAbort={onAbort}
        onShutdown={vi.fn()}
      />,
    );

    expect(screen.getByTestId("connection-status").textContent).toContain(
      "Bridge: Connected (1 client)",
    );
    const agent = screen.getByTestId("agent-status");
    expect(agent.textContent).toContain("Agent streaming");
    expect(agent.getAttribute("data-streaming")).toBe("true");

    expect((screen.getByTestId("start-button") as HTMLButtonElement).disabled).toBe(true);
    const stopBtn = screen.getByTestId("stop-button") as HTMLButtonElement;
    const clearCheckbox = screen.getByTestId("clear-queue-checkbox") as HTMLInputElement;
    expect(stopBtn.disabled).toBe(false);
    expect(clearCheckbox.disabled).toBe(false);

    expect(screen.getByTestId("clear-queue-count").textContent).toBe("3");
    const queueStatus = screen.getByTestId("queue-status");
    expect(queueStatus.textContent).toContain("Queued steer: 1");
    expect(queueStatus.textContent).toContain("Queued follow-ups: 2");

    fireEvent.click(stopBtn);
    expect(onAbort).toHaveBeenCalledWith(false);

    fireEvent.click(clearCheckbox);
    fireEvent.click(stopBtn);
    expect(onAbort).toHaveBeenCalledWith(true);
  });

  it("shows aborted status, run error alert, and disables controls when disconnected or stopped", () => {
    const { rerender } = render(
      <RunControls
        connectionStatus="connected"
        clients={null}
        run={makeRun({ status: "ready", lastError: "RPC timeout occurred" })}
        lastSettled={{ aborted: true, timestamp: "2026-12-20T00:00:00.000Z" }}
        onStart={vi.fn()}
        onAbort={vi.fn()}
        onShutdown={vi.fn()}
      />,
    );

    expect(screen.getByTestId("agent-status").textContent).toContain("Agent stopped");
    const err = screen.getByTestId("run-error");
    expect(err.textContent).toBe("RPC timeout occurred");
    expect(err.getAttribute("role")).toBe("alert");

    rerender(
      <RunControls
        connectionStatus="disconnected"
        clients={null}
        run={makeRun({ status: "stopped" })}
        lastSettled={null}
        onStart={vi.fn()}
        onAbort={vi.fn()}
        onShutdown={vi.fn()}
      />,
    );

    expect(screen.getByTestId("connection-status").textContent).toContain("Disconnected");
    expect(screen.getByTestId("connection-status").getAttribute("data-connection")).toBe(
      "disconnected",
    );
    expect((screen.getByTestId("start-button") as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByTestId("stop-button") as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByTestId("shutdown-button") as HTMLButtonElement).disabled).toBe(true);
  });
});
