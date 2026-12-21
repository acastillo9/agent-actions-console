// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { RunHeader } from "./RunHeader";
import { makeProjection } from "./workflowTestFixtures";

afterEach(() => cleanup());

describe("RunHeader", () => {
  it("shows repository, run, ref, phase/evidence, runner, model/mode, elapsed, and cost", () => {
    const projection = makeProjection({
      currentPhase: "design_review",
      currentPhaseSource: "reported",
    });
    projection.execution.selectedMode = "inline";
    render(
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
  });
});
