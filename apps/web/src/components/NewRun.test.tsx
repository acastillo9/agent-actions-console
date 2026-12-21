// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type * as RunsModule from "../api/runs";
import { NewRun } from "./NewRun";

const mocks = vi.hoisted(() => ({
  dispatchRun: vi.fn(),
}));

vi.mock("../api/runs", async (importOriginal) => {
  const actual = await importOriginal<typeof RunsModule>();
  return {
    ...actual,
    dispatchRun: mocks.dispatchRun,
  };
});

afterEach(() => {
  cleanup();
  mocks.dispatchRun.mockReset();
});

describe("NewRun", () => {
  it("renders only for admin repositories and dispatches fixed validated input once", async () => {
    mocks.dispatchRun.mockResolvedValue({
      run: { id: "11111111-1111-4111-8111-111111111111" },
      dispatch: { id: "d1", state: "dispatched", idempotentReplay: false },
    });
    const onCreated = vi.fn();
    render(
      <NewRun
        repositories={[
          { owner: "acastillo9", name: "viewer-only", role: "viewer" },
          { owner: "acastillo9", name: "demo", role: "admin" },
        ]}
        onCreated={onCreated}
      />,
    );
    expect(screen.getByTestId("new-run-panel")).toBeTruthy();
    expect(screen.getByTestId("new-run-repository").textContent).toContain("acastillo9/demo");
    expect(screen.getByTestId("new-run-repository").textContent).not.toContain("viewer-only");
    fireEvent.change(screen.getByTestId("new-run-objective"), {
      target: { value: "Add a greeting flag" },
    });
    fireEvent.click(screen.getByTestId("new-run-submit"));
    await waitFor(() => expect(mocks.dispatchRun).toHaveBeenCalledTimes(1));
    expect(mocks.dispatchRun).toHaveBeenCalledWith(
      {
        repository: "acastillo9/demo",
        targetRef: "main",
        objective: "Add a greeting flag",
        model: "kimi-k3.1-pro",
        executionMode: "inline",
      },
      expect.stringMatching(/^ui-/),
    );
    await waitFor(() => expect(screen.getByTestId("new-run-status").textContent).toContain("queued"));
    expect(onCreated).toHaveBeenCalledWith("11111111-1111-4111-8111-111111111111");
  });

  it("renders nothing without admin repository access and shows dispatch errors", async () => {
    const { container, rerender } = render(
      <NewRun repositories={[{ owner: "acastillo9", name: "demo", role: "operator" }]} />,
    );
    expect(container.textContent).toBe("");
    mocks.dispatchRun.mockRejectedValue(new Error("DISPATCH_FAILED: GitHub workflow dispatch failed"));
    rerender(
      <NewRun repositories={[{ owner: "acastillo9", name: "demo", role: "admin" }]} />,
    );
    fireEvent.change(screen.getByTestId("new-run-objective"), {
      target: { value: "Fail dispatch" },
    });
    fireEvent.click(screen.getByTestId("new-run-submit"));
    await waitFor(() =>
      expect(screen.getByTestId("new-run-error").textContent).toContain("DISPATCH_FAILED"),
    );
  });
});
