// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CopyButton } from "./CopyButton";

describe("CopyButton", () => {
  const originalClipboard = navigator.clipboard;
  const originalExecCommand = document.execCommand;

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      writable: true,
      value: originalClipboard,
    });
    Object.defineProperty(document, "execCommand", {
      configurable: true,
      writable: true,
      value: originalExecCommand,
    });
    vi.restoreAllMocks();
  });

  it("copies value via navigator.clipboard.writeText, shows copied state for 1.5s, then resets", async () => {
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      writable: true,
      value: { writeText },
    });

    const { container } = render(
      <CopyButton value="run-123" label="Copy run ID" testId="copy-run-id" />,
    );

    const button = screen.getByTestId("copy-run-id");
    expect(button.getAttribute("type")).toBe("button");
    expect(button.getAttribute("aria-label")).toBe("Copy run ID");
    expect(button.getAttribute("title")).toBe("Copy run ID");
    expect(button.getAttribute("data-copied")).toBe("false");
    expect(container.querySelector("img")).toBeNull();
    expect(button.querySelector("svg")).not.toBeNull();
    expect(button.querySelector("svg rect")).not.toBeNull();

    await act(async () => {
      fireEvent.click(button);
      await Promise.resolve();
    });

    expect(writeText).toHaveBeenCalledTimes(1);
    expect(writeText).toHaveBeenCalledWith("run-123");
    expect(button.getAttribute("data-copied")).toBe("true");
    expect(button.getAttribute("aria-label")).toBe("Copied");
    expect(button.getAttribute("title")).toBe("Copied");
    expect(button.querySelector("svg rect")).toBeNull();
    expect(button.querySelector("svg path")).not.toBeNull();

    act(() => {
      vi.advanceTimersByTime(1499);
    });
    expect(button.getAttribute("data-copied")).toBe("true");

    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(button.getAttribute("data-copied")).toBe("false");
    expect(button.getAttribute("aria-label")).toBe("Copy run ID");
    expect(button.getAttribute("title")).toBe("Copy run ID");
  });

  it("resets the 1.5s timer on repeat click and cleans up cleanly on unmount", async () => {
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      writable: true,
      value: { writeText },
    });

    const { unmount } = render(
      <CopyButton value="sha-abc" label="Copy commit SHA" copiedLabel="SHA copied" testId="copy-sha" />,
    );
    const button = screen.getByTestId("copy-sha");

    await act(async () => {
      fireEvent.click(button);
      await Promise.resolve();
    });
    expect(button.getAttribute("data-copied")).toBe("true");
    expect(button.getAttribute("aria-label")).toBe("SHA copied");

    act(() => {
      vi.advanceTimersByTime(1000);
    });
    await act(async () => {
      fireEvent.click(button);
      await Promise.resolve();
    });
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(button.getAttribute("data-copied")).toBe("true");

    unmount();
    expect(() => {
      act(() => {
        vi.advanceTimersByTime(2000);
      });
    }).not.toThrow();
  });

  it("falls back to document.execCommand when navigator.clipboard is unavailable", async () => {
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      writable: true,
      value: undefined,
    });
    const execCommand = vi.fn(() => true);
    Object.defineProperty(document, "execCommand", {
      configurable: true,
      writable: true,
      value: execCommand,
    });

    render(<CopyButton value="fallback-val" label="Copy fallback" testId="copy-fallback" />);
    const button = screen.getByTestId("copy-fallback");

    await act(async () => {
      fireEvent.click(button);
      await Promise.resolve();
    });

    expect(execCommand).toHaveBeenCalledWith("copy");
    expect(button.getAttribute("data-copied")).toBe("true");
    expect(document.querySelector("textarea")).toBeNull();
  });

  it("falls back to document.execCommand when navigator.clipboard.writeText rejects and restores focus", async () => {
    const writeText = vi.fn(async () => {
      throw new Error("clipboard permission denied");
    });
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      writable: true,
      value: { writeText },
    });
    const execCommand = vi.fn(() => true);
    Object.defineProperty(document, "execCommand", {
      configurable: true,
      writable: true,
      value: execCommand,
    });

    render(<CopyButton value="recovered-id" label="Copy ID" testId="copy-recover" />);
    const button = screen.getByTestId("copy-recover");
    button.focus();
    expect(document.activeElement).toBe(button);

    await act(async () => {
      fireEvent.click(button);
      await Promise.resolve();
    });

    expect(writeText).toHaveBeenCalledWith("recovered-id");
    expect(execCommand).toHaveBeenCalledWith("copy");
    expect(button.getAttribute("data-copied")).toBe("true");
    expect(document.activeElement).toBe(button);
    expect(document.querySelector("textarea")).toBeNull();
  });

  it("handles rejected clipboard write and failed fallback gracefully without entering copied state", async () => {
    const writeText = vi.fn(async () => {
      throw new Error("clipboard permission denied");
    });
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      writable: true,
      value: { writeText },
    });
    Object.defineProperty(document, "execCommand", {
      configurable: true,
      writable: true,
      value: vi.fn(() => false),
    });

    const { rerender } = render(
      <CopyButton value="secret-free-id" label="Copy ID" testId="copy-fail" />,
    );
    const button = screen.getByTestId("copy-fail");

    await act(async () => {
      fireEvent.click(button);
      await Promise.resolve();
    });

    expect(writeText).toHaveBeenCalledWith("secret-free-id");
    expect(button.getAttribute("data-copied")).toBe("false");
    expect(button.getAttribute("aria-label")).toBe("Copy ID");

    // Also test unavailable clipboard + unavailable execCommand
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      writable: true,
      value: undefined,
    });
    Object.defineProperty(document, "execCommand", {
      configurable: true,
      writable: true,
      value: undefined,
    });
    rerender(<CopyButton value="other-id" label="Copy ID" testId="copy-fail" />);

    await act(async () => {
      fireEvent.click(button);
      await Promise.resolve();
    });
    expect(button.getAttribute("data-copied")).toBe("false");
  });
});
