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

  it("keeps manual/legacy defaults and lets admins dispatch an automatic factory run with Astra", async () => {
    mocks.dispatchRun.mockResolvedValue({
      run: { id: "22222222-2222-4222-8222-222222222222" },
      dispatch: { id: "d2", state: "dispatched", idempotentReplay: false },
    });
    render(
      <NewRun
        repositories={[{ owner: "acastillo9", name: "demo", role: "admin" }]}
        allowedModels={["opencode-go/kimi-k3.1-pro", "github-copilot/gpt-6.3-astra"]}
      />,
    );
    expect((screen.getByTestId("new-run-start-mode") as HTMLSelectElement).value).toBe("manual");
    expect((screen.getByTestId("new-run-policy") as HTMLSelectElement).value).toBe("legacy");
    const model = screen.getByTestId("new-run-model") as HTMLSelectElement;
    expect(model.value).toBe("opencode-go/kimi-k3.1-pro");
    fireEvent.change(model, { target: { value: "github-copilot/gpt-6.3-astra" } });
    const effort = screen.getByTestId("new-run-effort") as HTMLSelectElement;
    expect([...effort.options].map((option) => option.value)).toEqual([
      "",
      "low",
      "medium",
      "high",
      "xhigh",
      "max",
    ]);
    fireEvent.change(effort, { target: { value: "max" } });
    fireEvent.change(screen.getByTestId("new-run-objective"), {
      target: { value: "Automatic factory objective" },
    });
    fireEvent.change(screen.getByTestId("new-run-start-mode"), {
      target: { value: "automatic" },
    });
    fireEvent.change(screen.getByTestId("new-run-policy"), {
      target: { value: "factory_v1" },
    });
    fireEvent.click(screen.getByTestId("new-run-submit"));
    await waitFor(() => expect(mocks.dispatchRun).toHaveBeenCalledTimes(1));
    expect(mocks.dispatchRun).toHaveBeenCalledWith(
      {
        repository: "acastillo9/demo",
        targetRef: "main",
        objective: "Automatic factory objective",
        model: "github-copilot/gpt-6.3-astra",
        thinkingLevel: "max",
        executionMode: "inline",
        startMode: "automatic",
        supervisionPolicy: "factory_v1",
      },
      expect.stringMatching(/^ui-/),
    );
  });

  it("uses server-provided allowlisted models for new dispatches", async () => {
    mocks.dispatchRun.mockResolvedValue({
      run: { id: "33333333-3333-4333-8333-333333333333" },
      dispatch: { id: "d3", state: "dispatched", idempotentReplay: false },
    });
    render(
      <NewRun
        repositories={[{ owner: "acastillo9", name: "lora-marketplace", role: "admin" }]}
        allowedModels={["kimi-k3.1-pro", "deepseek-v4.1-flash"]}
      />,
    );
    const model = screen.getByTestId("new-run-model") as HTMLSelectElement;
    expect([...model.options].map((option) => option.value)).toEqual([
      "kimi-k3.1-pro",
      "deepseek-v4.1-flash",
    ]);
    fireEvent.change(model, { target: { value: "deepseek-v4.1-flash" } });
    fireEvent.change(screen.getByTestId("new-run-objective"), {
      target: { value: "Use the centrally configured model" },
    });
    fireEvent.click(screen.getByTestId("new-run-submit"));
    await waitFor(() => expect(mocks.dispatchRun).toHaveBeenCalledTimes(1));
    expect(mocks.dispatchRun).toHaveBeenCalledWith(
      {
        repository: "acastillo9/lora-marketplace",
        targetRef: "main",
        objective: "Use the centrally configured model",
        model: "deepseek-v4.1-flash",
        executionMode: "inline",
      },
      expect.stringMatching(/^ui-/),
    );
  });

  it("lets admins select per-model effort levels and resets unsupported effort on model switch", async () => {
    mocks.dispatchRun.mockResolvedValue({
      run: { id: "run-effort" },
      dispatch: { id: "d4", state: "dispatched", idempotentReplay: false },
    });
    render(
      <NewRun
        repositories={[{ owner: "acastillo9", name: "lora-marketplace", role: "admin" }]}
        allowedModels={["opencode-go/kimi-k3.1-pro", "github-copilot/gemini-4-neon"]}
      />,
    );
    const model = screen.getByTestId("new-run-model") as HTMLSelectElement;
    const effort = screen.getByTestId("new-run-effort") as HTMLSelectElement;
    expect([...effort.options].map((option) => option.value)).toEqual(["", "low", "high", "max"]);

    fireEvent.change(model, { target: { value: "github-copilot/gemini-4-neon" } });
    expect([...effort.options].map((option) => option.value)).toEqual([
      "",
      "low",
      "medium",
      "high",
      "xhigh",
    ]);
    fireEvent.change(effort, { target: { value: "xhigh" } });
    fireEvent.change(screen.getByTestId("new-run-objective"), {
      target: { value: "Run Gemini 4 Neon at xhigh effort" },
    });
    fireEvent.click(screen.getByTestId("new-run-submit"));
    await waitFor(() => expect(mocks.dispatchRun).toHaveBeenCalledTimes(1));
    expect(mocks.dispatchRun).toHaveBeenCalledWith(
      {
        repository: "acastillo9/lora-marketplace",
        targetRef: "main",
        objective: "Run Gemini 4 Neon at xhigh effort",
        model: "github-copilot/gemini-4-neon",
        thinkingLevel: "xhigh",
        executionMode: "inline",
      },
      expect.stringMatching(/^ui-/),
    );

    fireEvent.change(model, { target: { value: "opencode-go/kimi-k3.1-pro" } });
    await waitFor(() => expect(effort.value).toBe(""));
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

  it("submits via Cmd+Enter and Ctrl+Enter from the objective textarea while ignoring plain Enter or blank input", async () => {
    mocks.dispatchRun.mockResolvedValue({
      run: { id: "run-kbd-1" },
      dispatch: { id: "d-kbd-1", state: "dispatched", idempotentReplay: false },
    });
    render(
      <NewRun repositories={[{ owner: "acastillo9", name: "demo", role: "admin" }]} />,
    );
    const objective = screen.getByTestId("new-run-objective");

    // Blank/whitespace objective must not dispatch on Cmd+Enter or Ctrl+Enter.
    fireEvent.change(objective, { target: { value: "   " } });
    fireEvent.keyDown(objective, { key: "Enter", metaKey: true });
    fireEvent.keyDown(objective, { key: "Enter", ctrlKey: true });
    expect(mocks.dispatchRun).not.toHaveBeenCalled();

    // Plain Enter inserts a newline rather than dispatching.
    fireEvent.change(objective, { target: { value: "Keyboard dispatch via Cmd" } });
    fireEvent.keyDown(objective, { key: "Enter" });
    expect(mocks.dispatchRun).not.toHaveBeenCalled();

    // Key repeat and IME composition must not trigger unintended dispatch.
    fireEvent.keyDown(objective, { key: "Enter", metaKey: true, repeat: true });
    fireEvent.keyDown(objective, { key: "Enter", ctrlKey: true, isComposing: true });
    expect(mocks.dispatchRun).not.toHaveBeenCalled();

    // Cmd+Enter submits.
    fireEvent.keyDown(objective, { key: "Enter", metaKey: true });
    await waitFor(() => expect(mocks.dispatchRun).toHaveBeenCalledTimes(1));
    expect(mocks.dispatchRun).toHaveBeenLastCalledWith(
      {
        repository: "acastillo9/demo",
        targetRef: "main",
        objective: "Keyboard dispatch via Cmd",
        model: "kimi-k3.1-pro",
        executionMode: "inline",
      },
      expect.stringMatching(/^ui-/),
    );

    // Ctrl+Enter submits too.
    mocks.dispatchRun.mockResolvedValueOnce({
      run: { id: "run-kbd-2" },
      dispatch: { id: "d-kbd-2", state: "dispatched", idempotentReplay: false },
    });
    fireEvent.change(objective, { target: { value: "Keyboard dispatch via Ctrl" } });
    fireEvent.keyDown(objective, { key: "Enter", ctrlKey: true });
    await waitFor(() => expect(mocks.dispatchRun).toHaveBeenCalledTimes(2));
    expect(mocks.dispatchRun).toHaveBeenLastCalledWith(
      {
        repository: "acastillo9/demo",
        targetRef: "main",
        objective: "Keyboard dispatch via Ctrl",
        model: "kimi-k3.1-pro",
        executionMode: "inline",
      },
      expect.stringMatching(/^ui-/),
    );
  });

  it("ignores repeated Cmd/Ctrl+Enter while dispatch is already in flight", async () => {
    let resolveDispatch: ((value: unknown) => void) | undefined;
    mocks.dispatchRun.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveDispatch = resolve;
        }),
    );
    render(
      <NewRun repositories={[{ owner: "acastillo9", name: "demo", role: "admin" }]} />,
    );
    const objective = screen.getByTestId("new-run-objective");
    fireEvent.change(objective, { target: { value: "Single flight objective" } });
    fireEvent.keyDown(objective, { key: "Enter", metaKey: true });
    fireEvent.keyDown(objective, { key: "Enter", ctrlKey: true });
    expect(mocks.dispatchRun).toHaveBeenCalledTimes(1);

    resolveDispatch?.({
      run: { id: "run-inflight" },
      dispatch: { id: "d-inflight", state: "dispatched", idempotentReplay: false },
    });
    await waitFor(() => expect(screen.getByTestId("new-run-status")).toBeTruthy());
  });

  it("renders a compact 2-column form grid open by default and supports an optional onClose action", () => {
    const onClose = vi.fn();
    const { container, rerender } = render(
      <NewRun repositories={[{ owner: "acastillo9", name: "demo", role: "admin" }]} />,
    );
    expect(container.querySelector(".new-run-grid")).not.toBeNull();
    expect(container.querySelector("img")).toBeNull();
    expect(screen.queryByTestId("new-run-close")).toBeNull();

    rerender(
      <NewRun
        repositories={[{ owner: "acastillo9", name: "demo", role: "admin" }]}
        onClose={onClose}
      />,
    );
    fireEvent.click(screen.getByTestId("new-run-close"));
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
