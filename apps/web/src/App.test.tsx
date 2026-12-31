// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RunStore } from "@agent-actions-console/protocol";
import { App } from "./App";

const SAMPLE_RUN_ID = "11111111-2222-4333-8444-555555555555";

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

class NoopWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  readonly readyState = NoopWebSocket.CONNECTING;
  onopen: (() => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  send(): void {
    // No-op in unit tests.
  }
  close(): void {
    // No-op in unit tests.
  }
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("App loading state and dynamic document.title", () => {
  const originalMatchMedia = window.matchMedia;
  const originalFetch = globalThis.fetch;
  const originalWebSocket = globalThis.WebSocket;

  beforeEach(() => {
    window.localStorage.clear();
    delete document.documentElement.dataset.theme;
    document.title = "Agent Actions Console";
    window.history.replaceState({}, "", "/");
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      writable: true,
      value: vi.fn(() => createMockMatchMedia(false)),
    });
    globalThis.WebSocket = NoopWebSocket as unknown as typeof WebSocket;
  });

  afterEach(() => {
    cleanup();
    window.localStorage.clear();
    delete document.documentElement.dataset.theme;
    window.history.replaceState({}, "", "/");
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      writable: true,
      value: originalMatchMedia,
    });
    globalThis.fetch = originalFetch;
    globalThis.WebSocket = originalWebSocket;
    vi.restoreAllMocks();
  });

  it("renders a centered branded loading card with BrandMark, progress bar, and Loading console…", () => {
    globalThis.fetch = vi.fn(() => new Promise<Response>(() => undefined)) as unknown as typeof fetch;

    const { container } = render(<App />);
    const loading = screen.getByTestId("console-loading");
    expect(loading.textContent).toContain("Loading console…");
    expect(loading.querySelector(".loading-card")).not.toBeNull();
    expect(loading.querySelector("svg")).not.toBeNull();
    expect(loading.querySelector(".loading-progress-bar")).not.toBeNull();
    expect(container.querySelector("img")).toBeNull();
    expect(document.title).toBe("Agent Actions Console");
  });

  it("sets Sign in title in auth mode", async () => {
    globalThis.fetch = vi.fn(async () =>
      jsonResponse({ authenticated: false, authMode: "github" }),
    ) as unknown as typeof fetch;

    render(<App />);
    await waitFor(() => {
      expect(screen.getByTestId("login-page")).toBeTruthy();
      expect(document.title).toBe("Sign in · Agent Actions Console");
    });
  });

  it("sets Local Bridge title in local mode", async () => {
    globalThis.fetch = vi.fn(async () => new Response("not found", { status: 404 })) as unknown as typeof fetch;

    render(<App />);
    await waitFor(() => {
      expect(screen.getByTestId("app")).toBeTruthy();
      expect(document.title).toBe("Local Bridge · Agent Actions Console");
    });
  });

  it("hydrates a direct run link only once when token login session metadata arrives later", async () => {
    window.history.replaceState({}, "", `/runs/${SAMPLE_RUN_ID}`);
    let sessionLoaded!: (response: Response) => void;
    const refreshedSession = new Promise<Response>((resolve) => { sessionLoaded = resolve; });
    let requests = 0;
    let authenticated = false;
    globalThis.fetch = vi.fn(async (input, init) => {
      if (input === "/api/session") {
        if (init?.method === "POST") {
          authenticated = true;
          return jsonResponse({ authenticated: true });
        }
        return authenticated ? refreshedSession : jsonResponse({ authenticated: false, authMode: "token" });
      }
      if (input === `/api/runs/${SAMPLE_RUN_ID}/snapshot`) {
        requests++;
        return jsonResponse({
          run: {
            id: SAMPLE_RUN_ID, runId: SAMPLE_RUN_ID, repository: { owner: "acme", name: "target", id: 1 },
            ref: "main", sha: "a".repeat(40), status: "ready", model: null, executionMode: null,
            runnerConnected: true, createdAt: "2026-12-30T00:00:00Z", startedAt: null, endedAt: null,
            result: null, errorSummary: null, latestSequence: 0,
          },
          state: new RunStore().getSnapshot(), atSequence: 0,
        });
      }
      return jsonResponse({}, 404);
    });
    render(<App />);
    fireEvent.change(await screen.findByTestId("login-token"), { target: { value: "fixture-only" } });
    fireEvent.click(screen.getByTestId("login-submit"));
    await screen.findByTestId("run-detail-repo");
    await act(async () => { sessionLoaded(jsonResponse({ authenticated: true, canDispatch: true })); });
    await screen.findByTestId("checkpoint-run-button");
    expect(requests).toBe(1);
  });

  it("updates document.title dynamically across run list, run detail, popstate, non-UUID fallback, and logout", async () => {
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.pathname : input.url;
      if (url === "/api/session" && init?.method === "DELETE") {
        return new Response(null, { status: 204 });
      }
      if (url === "/api/session") {
        return jsonResponse({
          authenticated: true,
          authMode: "github",
          user: { id: "u1", login: "admin" },
        });
      }
      if (url.startsWith("/api/runs?")) {
        return jsonResponse({ runs: [] });
      }
      if (url === `/api/runs/${SAMPLE_RUN_ID}`) {
        return jsonResponse({
          run: {
            id: SAMPLE_RUN_ID,
            runId: SAMPLE_RUN_ID,
            repository: { owner: "acme", name: "target", id: 1 },
            githubRunId: 101,
            githubRunAttempt: 1,
            ref: "main",
            sha: "a".repeat(40),
            status: "ready",
            model: "fake-model",
            executionMode: "inline",
            runnerConnected: true,
            createdAt: "2026-12-30T00:00:00.000Z",
            updatedAt: "2026-12-30T00:00:00.000Z",
            startedAt: null,
            endedAt: null,
            piSessionId: null,
            branch: null,
            pullRequest: null,
            target: null,
            objective: null,
            piSessionFile: null,
            errorSummary: null,
            result: null,
            latestSequence: 0,
          },
        });
      }
      if (url.startsWith(`/api/runs/${SAMPLE_RUN_ID}/events`)) {
        return jsonResponse({
          runId: SAMPLE_RUN_ID,
          events: [],
          after: 0,
          limit: 200,
          nextAfter: 0,
          hasMore: false,
          latestSequence: 0,
          oldestSequence: null,
        });
      }
      return jsonResponse({ error: "not_found" }, 404);
    }) as unknown as typeof fetch;

    // Non-UUID path under /runs/* falls back to Runs view.
    window.history.replaceState({}, "", "/runs/not-a-uuid");
    render(<App />);
    await waitFor(() => {
      expect(screen.getByTestId("run-list-page")).toBeTruthy();
      expect(document.title).toBe("Runs · Agent Actions Console");
    });

    // Browser navigation to a valid run UUID updates title to Run view.
    act(() => {
      window.history.pushState({}, "", `/runs/${SAMPLE_RUN_ID}`);
      window.dispatchEvent(new PopStateEvent("popstate"));
    });
    await waitFor(() => {
      expect(screen.getByTestId("run-detail-header")).toBeTruthy();
      expect(document.title).toBe("Run · Agent Actions Console");
    });

    // Returning to Runs updates title back to Runs view.
    fireEvent.click(screen.getByTestId("back-to-runs"));
    await waitFor(() => {
      expect(screen.getByTestId("run-list-page")).toBeTruthy();
      expect(document.title).toBe("Runs · Agent Actions Console");
    });

    // Logging out transitions to Sign in view and title.
    fireEvent.click(screen.getByTestId("logout-button"));
    await waitFor(() => {
      expect(screen.getByTestId("login-page")).toBeTruthy();
      expect(document.title).toBe("Sign in · Agent Actions Console");
    });
  });
});
