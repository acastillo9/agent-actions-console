// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Login } from "./Login";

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

describe("Login", () => {
  const originalMatchMedia = window.matchMedia;
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    window.localStorage.clear();
    delete document.documentElement.dataset.theme;
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      writable: true,
      value: vi.fn(() => createMockMatchMedia(false)),
    });
  });

  afterEach(() => {
    cleanup();
    window.localStorage.clear();
    delete document.documentElement.dataset.theme;
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      writable: true,
      value: originalMatchMedia,
    });
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it("renders branded GitHub OAuth mode with inline SVG icon, exact href, 3-bullet summary, and ThemeToggle", () => {
    const { container, rerender } = render(
      <Login authMode="github" onAuthenticated={() => undefined} />,
    );
    expect(screen.getByTestId("login-page")).toBeTruthy();
    expect(screen.getByTestId("theme-toggle")).toBeTruthy();
    expect(container.querySelector("img")).toBeNull();

    const link = screen.getByTestId("github-login");
    expect(link.tagName).toBe("A");
    expect(link.getAttribute("href")).toBe("/api/auth/github/start");
    expect(link.querySelector("svg")).not.toBeNull();
    expect(screen.queryByTestId("login-token")).toBeNull();

    const securityItems = container.querySelectorAll(".login-security-list li");
    expect(securityItems).toHaveLength(3);
    const summaryText = Array.from(securityItems)
      .map((item) => item.textContent ?? "")
      .join(" ");
    expect(summaryText).toMatch(/repository allowlist/i);
    expect(summaryText).toMatch(/role/i);
    expect(summaryText).toMatch(/HttpOnly/i);

    rerender(
      <Login
        authMode="github"
        loginUrl="/api/auth/github/start?next=%2F"
        onAuthenticated={() => undefined}
      />,
    );
    expect(screen.getByTestId("github-login").getAttribute("href")).toBe(
      "/api/auth/github/start?next=%2F",
    );
  });

  it("renders development token mode with notice badge, accessible Show/Hide toggle, and disabled empty submit", () => {
    const fetchMock = vi.fn();
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const { container } = render(<Login authMode="token" onAuthenticated={() => undefined} />);
    expect(screen.getByTestId("login-page")).toBeTruthy();
    expect(screen.getByTestId("theme-toggle")).toBeTruthy();
    expect(container.querySelector("img")).toBeNull();
    expect(screen.getByText(/Development mode only/i)).toBeTruthy();

    const input = screen.getByTestId("login-token") as HTMLInputElement;
    const submit = screen.getByTestId("login-submit") as HTMLButtonElement;
    const toggle = screen.getByTestId("login-token-toggle") as HTMLButtonElement;

    expect(input.type).toBe("password");
    expect(input.getAttribute("autocomplete")).toBe("off");
    expect(submit.disabled).toBe(true);
    expect(toggle.type).toBe("button");
    expect(toggle.getAttribute("aria-pressed")).toBe("false");
    expect(toggle.getAttribute("aria-label")).toBe("Show operator token");

    fireEvent.change(input, { target: { value: "dev-secret-token" } });
    expect(submit.disabled).toBe(false);

    // Clicking Show/Hide reveals token without submitting and keeps stable toggle aria-label.
    fireEvent.click(toggle);
    expect(input.type).toBe("text");
    expect(toggle.getAttribute("aria-pressed")).toBe("true");
    expect(toggle.getAttribute("aria-label")).toBe("Show operator token");
    expect(fetchMock).not.toHaveBeenCalled();

    fireEvent.click(toggle);
    expect(input.type).toBe("password");
    expect(toggle.getAttribute("aria-pressed")).toBe("false");
    expect(toggle.getAttribute("aria-label")).toBe("Show operator token");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("displays Invalid operator token on HTTP 401 and Unable to sign in on non-401 failures", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error: "unauthorized" }), {
          status: 401,
          headers: { "Content-Type": "application/json" },
        }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error: "internal" }), {
          status: 500,
          headers: { "Content-Type": "application/json" },
        }),
      );
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const onAuthenticated = vi.fn();
    render(<Login authMode="token" onAuthenticated={onAuthenticated} />);
    const input = screen.getByTestId("login-token");
    const submit = screen.getByTestId("login-submit");

    fireEvent.change(input, { target: { value: "wrong-token" } });
    fireEvent.click(submit);

    await waitFor(() => {
      const error = screen.getByTestId("login-error");
      expect(error.getAttribute("role")).toBe("alert");
      expect(error.textContent).toContain("Invalid operator token.");
    });
    expect(onAuthenticated).not.toHaveBeenCalled();

    fireEvent.click(submit);
    await waitFor(() => {
      expect(screen.getByTestId("login-error").textContent).toContain("Unable to sign in.");
    });
    expect(onAuthenticated).not.toHaveBeenCalled();
  });

  it("disables controls while submitting, clears token/visibility, and invokes onAuthenticated on success", async () => {
    let resolveFetch: ((response: Response) => void) | undefined;
    const fetchMock = vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          resolveFetch = resolve;
        }),
    );
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    const onAuthenticated = vi.fn();
    render(<Login authMode="token" onAuthenticated={onAuthenticated} />);
    const input = screen.getByTestId("login-token") as HTMLInputElement;
    const toggle = screen.getByTestId("login-token-toggle") as HTMLButtonElement;
    const submit = screen.getByTestId("login-submit") as HTMLButtonElement;

    fireEvent.change(input, { target: { value: "valid-token" } });
    fireEvent.click(toggle);
    expect(input.type).toBe("text");

    fireEvent.click(submit);
    expect(submit.disabled).toBe(true);
    expect(submit.textContent).toContain("Signing in");
    expect(input.disabled).toBe(true);
    expect(toggle.disabled).toBe(true);

    resolveFetch?.(
      new Response(JSON.stringify({ authenticated: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );

    await waitFor(() => {
      expect(onAuthenticated).toHaveBeenCalledTimes(1);
    });
    expect(input.value).toBe("");
    expect(input.type).toBe("password");
    expect(screen.queryByTestId("login-error")).toBeNull();
  });
});
