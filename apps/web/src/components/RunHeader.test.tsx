// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RunHeader } from "./RunHeader";
import { makeProjection } from "./workflowTestFixtures";

const originalClipboard = navigator.clipboard;

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    writable: true,
    value: originalClipboard,
  });
  vi.restoreAllMocks();
});

describe("RunHeader", () => {
  it("shows repository, run, ref, phase/evidence, runner, model/mode, elapsed, and cost", () => {
    const projection = makeProjection({
      currentPhase: "design_review",
      currentPhaseSource: "reported",
    });
    projection.execution.selectedMode = "inline";
    const { container } = render(
      <RunHeader
        runId="run-123"
        repository={{ owner: "acme", name: "target" }}
        refName="main"
        sha={"abcdef1234567890"}
        createdAt="2026-12-20T00:00:00.000Z"
        startedAt="2026-12-20T00:00:10.000Z"
        endedAt="2026-12-20T00:01:15.000Z"
        status="running"
        model="fake-model"
        executionMode="inline"
        costUsd={0.0123}
        connectionStatus="connected"
        connectionLabel="Control plane"
        runnerConnected={true}
        projection={projection}
      />,
    );
    expect(container.querySelector("img")).toBeNull();
    expect(screen.getByTestId("run-header-repo").textContent).toBe("acme/target");
    expect(screen.getByTestId("run-header-run-id").textContent).toBe("run-123");
    expect(screen.getByTestId("run-header-status").textContent).toBe("running");
    expect(screen.getByTestId("run-header-ref").textContent).toContain("main");
    expect(screen.getByTestId("run-header-ref").textContent).toContain("abcdef123456");
    expect(screen.getByTestId("run-header-phase").textContent).toBe("design_review");
    expect(screen.getByTestId("run-header-evidence").textContent).toBe("reported");
    expect(screen.getByTestId("run-header-runner").textContent).toContain("Control plane");
    expect(screen.getByTestId("run-header-runner").textContent).toContain("connected");
    expect(screen.getByTestId("run-header-model").textContent).toBe("fake-model");
    expect(screen.getByTestId("run-header-mode").textContent).toBe("inline");
    expect(screen.getByTestId("run-header-elapsed").textContent).toBe("1m 5s");
    expect(screen.getByTestId("run-header-cost").textContent).toBe("$0.0123");
    expect(screen.getByTestId("run-header-elapsed").className).toContain("tabular-nums");
    expect(screen.getByTestId("run-header-cost").className).toContain("tabular-nums");
  });

  it("reports missing cost/phase/model honestly and handles local bridge without repository metadata", () => {
    render(
      <RunHeader
        runId={null}
        connectionStatus="connecting"
        connectionLabel="Bridge"
        projection={null}
        nowMs={Date.parse("2026-12-20T00:00:30.000Z")}
        createdAt="2026-12-20T00:00:00.000Z"
      />,
    );
    expect(screen.getByTestId("run-header-repo").textContent).toBe("Local bridge");
    expect(screen.getByTestId("run-header-run-id").textContent).toBe("not assigned");
    expect(screen.getByTestId("run-header-phase").textContent).toBe("unknown");
    expect(screen.getByTestId("run-header-evidence").textContent).toBe("unknown");
    expect(screen.getByTestId("run-header-model").textContent).toBe("not reported");
    expect(screen.getByTestId("run-header-cost").textContent).toBe("not reported");
    expect(screen.getByTestId("run-header-elapsed").textContent).toBe("30s");
    expect(screen.queryByTestId("copy-run-id")).toBeNull();
    expect(screen.queryByTestId("copy-commit-sha")).toBeNull();
  });

  it("renders sibling CopyButtons outside run-header-run-id and run-header-ref and copies full values", async () => {
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      writable: true,
      value: { writeText },
    });
    const fullSha = "abcdef1234567890abcdef1234567890abcdef12";

    render(
      <RunHeader
        runId="run-full-uuid-9876"
        repository={{ owner: "acme", name: "target" }}
        refName="feature/ui"
        sha={fullSha}
        createdAt="2026-12-20T00:00:00.000Z"
        endedAt="2026-12-20T00:00:45.000Z"
        connectionStatus="connected"
        projection={null}
      />,
    );

    const runIdEl = screen.getByTestId("run-header-run-id");
    const refEl = screen.getByTestId("run-header-ref");
    const copyRunId = screen.getByTestId("copy-run-id");
    const copySha = screen.getByTestId("copy-commit-sha");

    expect(runIdEl.contains(copyRunId)).toBe(false);
    expect(refEl.contains(copySha)).toBe(false);
    expect(runIdEl.textContent).toBe("run-full-uuid-9876");
    expect(refEl.textContent).toBe("feature/ui @ abcdef123456");

    await act(async () => {
      fireEvent.click(copyRunId);
      await Promise.resolve();
    });
    expect(writeText).toHaveBeenCalledWith("run-full-uuid-9876");

    await act(async () => {
      fireEvent.click(copySha);
      await Promise.resolve();
    });
    expect(writeText).toHaveBeenCalledWith(fullSha);
  });

  it("ticks elapsed time every second when endedAt is null and nowMs is omitted, then stops when endedAt arrives", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-20T00:00:10.000Z"));

    const { rerender, unmount } = render(
      <RunHeader
        runId="run-live"
        startedAt="2026-12-20T00:00:00.000Z"
        endedAt={null}
        connectionStatus="connected"
        projection={null}
      />,
    );

    expect(screen.getByTestId("run-header-elapsed").textContent).toBe("10s");

    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(screen.getByTestId("run-header-elapsed").textContent).toBe("11s");

    act(() => {
      vi.advanceTimersByTime(54_000);
    });
    expect(screen.getByTestId("run-header-elapsed").textContent).toBe("1m 5s");

    // Once endedAt is provided, the timer stops ticking and reflects endedAt.
    rerender(
      <RunHeader
        runId="run-live"
        startedAt="2026-12-20T00:00:00.000Z"
        endedAt="2026-12-20T00:01:05.000Z"
        connectionStatus="connected"
        projection={null}
      />,
    );
    act(() => {
      vi.advanceTimersByTime(10_000);
    });
    expect(screen.getByTestId("run-header-elapsed").textContent).toBe("1m 5s");

    unmount();
  });

  it("keeps elapsed time static when nowMs is explicitly provided and handles missing/invalid dates", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-20T00:05:00.000Z"));

    const { rerender } = render(
      <RunHeader
        runId="run-static"
        startedAt="2026-12-20T00:00:00.000Z"
        endedAt={null}
        nowMs={Date.parse("2026-12-20T00:00:42.000Z")}
        connectionStatus="connected"
        projection={null}
      />,
    );

    expect(screen.getByTestId("run-header-elapsed").textContent).toBe("42s");
    act(() => {
      vi.advanceTimersByTime(10_000);
    });
    expect(screen.getByTestId("run-header-elapsed").textContent).toBe("42s");

    rerender(
      <RunHeader
        runId="run-unstarted"
        startedAt={null}
        createdAt={null}
        endedAt={null}
        connectionStatus="connected"
        projection={null}
      />,
    );
    expect(screen.getByTestId("run-header-elapsed").textContent).toBe("Not started");

    rerender(
      <RunHeader
        runId="run-bad-date"
        startedAt="not-a-timestamp"
        endedAt={null}
        connectionStatus="connected"
        projection={null}
      />,
    );
    expect(screen.getByTestId("run-header-elapsed").textContent).toBe("Unknown");
  });
});
