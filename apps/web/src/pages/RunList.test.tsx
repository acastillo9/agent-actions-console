// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type * as RunsModule from "../api/runs";
import { ApiError, type OperatorSessionInfo, type RunSummary } from "../api/runs";
import { RunList } from "./RunList";

const mocks = vi.hoisted(() => ({
  listRuns: vi.fn(),
  dispatchRun: vi.fn(),
}));

vi.mock("../api/runs", async (importOriginal) => {
  const actual = await importOriginal<typeof RunsModule>();
  return {
    ...actual,
    listRuns: mocks.listRuns,
    dispatchRun: mocks.dispatchRun,
  };
});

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

function makeRun(overrides: Partial<RunSummary> = {}): RunSummary {
  return {
    id: "11111111-1111-4111-8111-111111111111",
    runId: "11111111-1111-4111-8111-111111111111",
    repository: { owner: "acme", name: "target", id: 42 },
    githubRunId: 5001,
    githubRunAttempt: 1,
    ref: "main",
    sha: "abcdef1234567890abcdef1234567890abcdef12",
    status: "ready",
    model: "kimi-k3.1-pro",
    thinkingLevel: "high",
    executionMode: "inline",
    runnerConnected: true,
    createdAt: "2026-12-29T10:00:00.000Z",
    updatedAt: "2026-12-29T10:15:00.000Z",
    startedAt: "2026-12-29T10:01:00.000Z",
    endedAt: null,
    piSessionId: "sess-1",
    branch: null,
    pullRequest: null,
    dispatchState: "dispatched",
    dispatchError: null,
    startMode: "manual",
    supervisionPolicy: "legacy",
    bootstrapState: "not_required",
    bootstrapError: null,
    ...overrides,
  };
}

const ADMIN_SESSION: OperatorSessionInfo = {
  authenticated: true,
  authMode: "github",
  user: { id: "u-admin", login: "admin" },
  repositories: [{ owner: "acme", name: "target", role: "admin" }],
  canDispatch: true,
  allowedModels: ["kimi-k3.1-pro", "github-copilot/gemini-4-neon"],
  rollout: {
    jiraEnabled: true,
    jiraDryRun: false,
    jiraSyncMode: "enabled",
    publishingEnabled: true,
  },
};

const VIEWER_SESSION: OperatorSessionInfo = {
  authenticated: true,
  authMode: "github",
  user: { id: "u-viewer", login: "viewer" },
  repositories: [{ owner: "acme", name: "target", role: "viewer" }],
  canDispatch: false,
  rollout: {
    jiraEnabled: true,
    jiraDryRun: false,
    jiraSyncMode: "enabled",
    publishingEnabled: false,
  },
};

describe("RunList", () => {
  const originalMatchMedia = window.matchMedia;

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
    vi.unstubAllGlobals();
    mocks.listRuns.mockReset();
    mocks.dispatchRun.mockReset();
    window.localStorage.clear();
    delete document.documentElement.dataset.theme;
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      writable: true,
      value: originalMatchMedia,
    });
  });

  const feedback = {
    receiptId: "22222222-2222-4222-8222-222222222222", revision: 1, headSha: "a".repeat(40),
    prNumber: 42, prUrl: "https://github.com/acme/target/pull/42", isCurrentRevision: true,
    ciStatus: "failing", checkedAt: "2026-12-29T10:15:00.000Z", ciRepairEnabled: true,
    ciRepairRounds: 1, canIterate: true, parentRunId: null, trigger: null, activeChild: null,
  } as const;
  const published = makeRun({ status: "completed", endedAt: feedback.checkedAt, prFeedback: feedback });

  it("keeps iteration outside links and sends only a keyed POST as a repository operator", async () => {
    const child = "33333333-3333-4333-8333-333333333333";
    const post = vi.fn().mockResolvedValue(Response.json({ runId: child }, { status: 202 }));
    vi.stubGlobal("fetch", post);
    mocks.listRuns.mockResolvedValue([published]);
    const onOpen = vi.fn();
    render(<RunList onOpen={onOpen} onLogout={vi.fn()} session={{ authenticated: true,
      repositories: [{ owner: "acme", name: "target", role: "operator" }] }} />);
    const action = await screen.findByRole("button", { name: "Iterate on PR" });
    expect(action.closest("a")).toBeNull();
    expect(screen.getByText("CI failing")).toBeTruthy();
    expect(screen.getByText("1/2 auto repairs")).toBeTruthy();
    expect(screen.getByRole("link", { name: "PR #42" }).getAttribute("href")).toBe(feedback.prUrl);
    fireEvent.click(action);
    fireEvent.click(action);
    await waitFor(() => expect(onOpen).toHaveBeenCalledExactlyOnceWith(child));
    expect(post).toHaveBeenCalledExactlyOnceWith(`/api/runs/${published.id}/iterate`, expect.objectContaining({
      method: "POST", headers: expect.objectContaining({ "Idempotency-Key": expect.any(String) }),
    }));
    expect(post.mock.calls[0]?.[1].body).toBeUndefined();
  });

  it("hides iteration from viewers even when admin elsewhere", async () => {
    mocks.listRuns.mockResolvedValue([published]);
    render(<RunList onOpen={vi.fn()} onLogout={vi.fn()} session={{ ...VIEWER_SESSION, canDispatch: true,
      repositories: [{ owner: "acme", name: "target", role: "viewer" }, { owner: "acme", name: "other", role: "admin" }] }} />);
    await screen.findByText("CI failing");
    expect(screen.queryByText("Iterate on PR")).toBeNull();
  });

  it("labels historical evidence separately from current checks and suppresses stale actions", async () => {
    mocks.listRuns.mockResolvedValue([{ ...published, prFeedback: { ...feedback,
      isCurrentRevision: false, ciRepairEnabled: false } }]);
    render(<RunList onOpen={vi.fn()} onLogout={vi.fn()} session={ADMIN_SESSION} />);
    await screen.findByText(/revision 1 · historical/i);
    expect(screen.getByText(/Current head/)).toBeTruthy();
    expect(screen.getByText(/auto repairs off/i)).toBeTruthy();
    expect(screen.queryByText("Iterate on PR")).toBeNull();
  });

  it("renders no unsafe PR link or action, even with a current revision", async () => {
    mocks.listRuns.mockResolvedValue([{ ...published, prFeedback: { ...feedback, prUrl: "javascript:alert(1)" } }]);
    render(<RunList onOpen={vi.fn()} onLogout={vi.fn()} session={ADMIN_SESSION} />);
    await screen.findByText("CI failing");
    expect(screen.queryByRole("link", { name: "PR #42" })).toBeNull();
    expect(screen.queryByText("Iterate on PR")).toBeNull();
  });

  it("does not offer another submission after losing the response", async () => {
    const post = vi.fn().mockRejectedValue(new Error("secret"));
    vi.stubGlobal("fetch", post);
    mocks.listRuns.mockResolvedValue([published]);
    render(<RunList onOpen={vi.fn()} onLogout={vi.fn()} session={ADMIN_SESSION} />);
    fireEvent.click(await screen.findByText("Iterate on PR"));
    expect((await screen.findByRole("alert")).textContent).toMatch(/check.*runs/i);
    expect(screen.queryByText("secret")).toBeNull();
    expect(screen.queryByText("Iterate on PR")).toBeNull();
    expect(post).toHaveBeenCalledTimes(1);
  });

  it("adopts AppHeader preserving signed-in-user, rollout-mode, logout-button, ThemeToggle, and safety invariants", async () => {
    mocks.listRuns.mockResolvedValue([makeRun()]);
    const onLogout = vi.fn();
    const { container } = render(
      <RunList onOpen={vi.fn()} onLogout={onLogout} session={ADMIN_SESSION} />,
    );

    await waitFor(() => expect(screen.getAllByTestId("run-item")).toHaveLength(1));
    expect(screen.getByTestId("app-header")).toBeTruthy();
    expect(screen.getByTestId("signed-in-user").textContent).toBe("admin");
    expect(screen.getByTestId("rollout-mode").textContent).toContain("sync: enabled");
    expect(screen.getByTestId("theme-toggle")).toBeTruthy();
    expect(container.querySelector("img")).toBeNull();
    expect(container.textContent?.toLowerCase()).not.toContain("payload");

    fireEvent.click(screen.getByTestId("logout-button"));
    expect(onLogout).toHaveBeenCalledTimes(1);
  });

  it("renders no nested <a> tags, keeps single link when no Jira/PR exists, and enforces https:// guard", async () => {
    const plainRun = makeRun({
      id: "11111111-1111-4111-8111-111111111111",
      status: "ready",
    });
    const linkedRun = makeRun({
      id: "22222222-2222-4222-8222-222222222222",
      status: "completed",
      endedAt: "2026-12-29T11:00:00.000Z",
      factoryState: "completed",
      source: {
        type: "jira",
        workItemId: "wi-1",
        state: "completed",
        siteKey: "primary",
        siteUrl: "https://jira.example.com",
        issueId: "10001",
        issueKey: "PROJ-1003",
        projectKey: "PROJ",
        issueUrl: "https://jira.example.com/browse/PROJ-1003",
      },
      jiraSync: {
        workItemId: "wi-1",
        siteKey: "primary",
        siteUrl: "https://jira.example.com",
        issueId: "10001",
        issueKey: "PROJ-1003",
        projectKey: "PROJ",
        issueUrl: "https://jira.example.com/browse/PROJ-1003",
        workItemState: "completed",
        issueRevision: "1",
        desiredState: "in_review",
        desiredVersion: 2,
        appliedState: "in_review",
        appliedVersion: 2,
        operation: {
          id: "op-1",
          kind: "state_sync",
          state: "completed",
          attempts: 1,
          nextAttemptAt: "2026-12-29T11:00:00.000Z",
          lastErrorCategory: null,
          lastErrorCode: null,
        },
        deadLetterCount: 0,
        lastTransition: null,
        lastComment: null,
        lastErrorCategory: null,
        lastErrorCode: null,
        verifiedPublication: {
          receiptId: "rcpt-1",
          prNumber: 77,
          prUrl: "https://github.com/acme/target/pull/77",
          branch: "feature/demo",
          headSha: "1".repeat(40),
          candidateHash: "2".repeat(64),
          verifiedAt: "2026-12-29T11:00:00.000Z",
        },
      },
      bootstrapError: "Bootstrap warning detail",
      dispatchError: "Dispatch error detail",
    });
    const unsafeRun = makeRun({
      id: "33333333-3333-4333-8333-333333333333",
      status: "completed",
      source: {
        type: "jira",
        workItemId: "wi-2",
        state: "completed",
        siteKey: "primary",
        siteUrl: "https://jira.example.com",
        issueId: "10002",
        issueKey: "PROJ-9999",
        projectKey: "PROJ",
        issueUrl: "javascript:alert(1)",
      },
      jiraSync: {
        workItemId: "wi-2",
        siteKey: "primary",
        siteUrl: "https://jira.example.com",
        issueId: "10002",
        issueKey: "PROJ-9999",
        projectKey: "PROJ",
        issueUrl: "javascript:alert(1)",
        workItemState: "completed",
        issueRevision: "1",
        desiredState: "in_review",
        desiredVersion: 2,
        appliedState: "in_review",
        appliedVersion: 2,
        operation: null,
        deadLetterCount: 0,
        lastTransition: null,
        lastComment: null,
        lastErrorCategory: null,
        lastErrorCode: null,
        verifiedPublication: {
          receiptId: "rcpt-2",
          prNumber: 88,
          prUrl: "http://insecure.example/pull/88",
          branch: "feature/unsafe",
          headSha: "3".repeat(40),
          candidateHash: "4".repeat(64),
          verifiedAt: "2026-12-29T11:00:00.000Z",
        },
      },
    });

    mocks.listRuns.mockResolvedValue([plainRun, linkedRun, unsafeRun]);
    const onOpen = vi.fn();
    const { container } = render(
      <RunList onOpen={onOpen} onLogout={vi.fn()} session={ADMIN_SESSION} />,
    );

    await waitFor(() => expect(screen.getAllByTestId("run-item")).toHaveLength(3));

    // Zero nested anchors anywhere in the document.
    expect(container.querySelectorAll("a a")).toHaveLength(0);

    const items = screen.getAllByTestId("run-item");
    const plainItem = items[0]!;
    const linkedItem = items[1]!;
    const unsafeItem = items[2]!;

    // Plain run has strictly one <a> pointing to /runs/:id and exact status text.
    const plainAnchors = plainItem.querySelectorAll("a");
    expect(plainAnchors).toHaveLength(1);
    expect(plainAnchors[0]?.getAttribute("href")).toBe(`/runs/${plainRun.id}`);
    expect(plainItem.querySelector('[data-testid="run-item-status"]')?.textContent).toBe("ready");
    fireEvent.click(plainAnchors[0]!);
    expect(onOpen).toHaveBeenCalledWith(plainRun.id);

    // Linked run keeps primary link separate from sibling Jira and Verified PR links.
    const linkedMain = linkedItem.querySelector(`a[href="/runs/${linkedRun.id}"]`);
    expect(linkedMain).not.toBeNull();
    const sourceLink = linkedItem.querySelector('[data-testid="run-item-source-link"]');
    expect(sourceLink?.getAttribute("href")).toBe("https://jira.example.com/browse/PROJ-1003");
    expect(sourceLink?.getAttribute("rel")).toContain("noopener");
    expect(linkedMain?.contains(sourceLink)).toBe(false);

    const prBox = linkedItem.querySelector('[data-testid="run-item-verified-pr"]');
    const prLink = prBox?.querySelector("a");
    expect(prLink?.getAttribute("href")).toBe("https://github.com/acme/target/pull/77");
    expect(prLink?.getAttribute("rel")).toContain("noopener");
    expect(linkedMain?.contains(prBox)).toBe(false);

    // Inline error callouts render outside primary <a> without live-region spam.
    const bootErr = linkedItem.querySelector('[data-testid="run-bootstrap-error"]');
    const dispErr = linkedItem.querySelector('[data-testid="run-dispatch-error"]');
    expect(bootErr?.textContent).toContain("Bootstrap warning detail");
    expect(dispErr?.textContent).toContain("Dispatch error detail");
    expect(bootErr?.getAttribute("role")).toBeNull();
    expect(dispErr?.getAttribute("role")).toBeNull();
    expect(linkedMain?.contains(bootErr)).toBe(false);
    expect(linkedMain?.contains(dispErr)).toBe(false);

    // Formatted timestamp preserves full ISO in title.
    const timeEl = linkedItem.querySelector("time");
    expect(timeEl?.getAttribute("dateTime")).toBe("2026-12-29T11:00:00.000Z");
    expect(timeEl?.getAttribute("title")).toContain("2026-12-29T11:00:00.000Z");

    // Non-HTTPS external URLs never render as <a> tags.
    expect(unsafeItem.querySelector('[data-testid="run-item-source-link"]')).toBeNull();
    expect(unsafeItem.querySelector('[data-testid="run-item-source"]')?.textContent).toContain(
      "PROJ-9999",
    );
    expect(unsafeItem.querySelector('[data-testid="run-item-verified-pr"] a')).toBeNull();
    expect(unsafeItem.querySelector('[data-testid="run-item-verified-pr"]')?.textContent).toContain(
      "http://insecure.example/pull/88",
    );
    expect(unsafeItem.querySelectorAll("a")).toHaveLength(1);
  });

  it("distinguishes failed checks from pending approvals and dialogs in Needs attention", async () => {
    mocks.listRuns.mockResolvedValue([
      makeRun({ supervisionPolicy: "factory_v1", factoryState: "waiting_for_human_input",
        factoryStateReason: "workflow_incomplete: verification, finish", verificationState: "failed" }),
      makeRun({ id: "approval", supervisionPolicy: "factory_v1", factoryState: "waiting_for_approval",
        factoryStateReason: "approval_pending", verificationState: "failed" }),
      makeRun({ id: "dialog", supervisionPolicy: "factory_v1", factoryState: "waiting_for_human_input",
        factoryStateReason: "dialog_pending", verificationState: "failed" }),
      makeRun({ id: "missing", supervisionPolicy: "factory_v1", factoryState: "waiting_for_human_input",
        factoryStateReason: "workflow_incomplete: verification, finish", verificationState: "none" }),
    ]);
    render(<RunList onOpen={vi.fn()} onLogout={vi.fn()} session={ADMIN_SESSION} />);
    await waitFor(() => expect(screen.getAllByTestId("run-item")).toHaveLength(4));
    fireEvent.click(screen.getByTestId("status-filter-needs-attention"));
    const labels = screen.getAllByTestId("run-item-factory").map((el) => el.textContent);
    expect(labels).toEqual([
      "factory: Blocked — verification failed", "factory: Waiting for approval",
      "factory: Waiting for input", "factory: Blocked — workflow incomplete",
    ]);
  });

  it("computes 4 KPI cards with amber/danger alerts and toggles status filters when clicked", async () => {
    const activeRun = makeRun({
      id: "11111111-1111-4111-8111-111111111111",
      status: "running",
      factoryState: "active",
    });
    const waitingRun = makeRun({
      id: "22222222-2222-4222-8222-222222222222",
      status: "waiting_for_input",
      factoryState: "waiting_for_approval",
    });
    const completedRun = makeRun({
      id: "33333333-3333-4333-8333-333333333333",
      status: "completed",
      endedAt: "2026-12-29T12:00:00.000Z",
      jiraSync: {
        workItemId: "wi-c",
        siteKey: "primary",
        siteUrl: "https://jira.example.com",
        issueId: "10010",
        issueKey: "PROJ-10",
        projectKey: "PROJ",
        issueUrl: "https://jira.example.com/browse/PROJ-10",
        workItemState: "completed",
        issueRevision: "1",
        desiredState: "in_review",
        desiredVersion: 2,
        appliedState: "in_review",
        appliedVersion: 2,
        operation: null,
        deadLetterCount: 0,
        lastTransition: null,
        lastComment: null,
        lastErrorCategory: null,
        lastErrorCode: null,
        verifiedPublication: {
          receiptId: "rcpt-c",
          prNumber: 12,
          prUrl: "https://github.com/acme/target/pull/12",
          branch: "feature/done",
          headSha: "a".repeat(40),
          candidateHash: "b".repeat(64),
          verifiedAt: "2026-12-29T12:00:00.000Z",
        },
      },
    });
    const deadLetterQueuedRun = makeRun({
      id: "44444444-4444-4444-8444-444444444444",
      status: "queued",
      githubRunId: null,
      runnerConnected: false,
      jiraSync: {
        workItemId: "wi-d",
        siteKey: "primary",
        siteUrl: "https://jira.example.com",
        issueId: "10011",
        issueKey: "PROJ-11",
        projectKey: "PROJ",
        issueUrl: "https://jira.example.com/browse/PROJ-11",
        workItemState: "dispatched",
        issueRevision: "1",
        desiredState: "in_progress",
        desiredVersion: 2,
        appliedState: "queued",
        appliedVersion: 1,
        operation: {
          id: "op-dead",
          kind: "state_sync",
          state: "dead_letter",
          attempts: 3,
          nextAttemptAt: "2026-12-29T12:00:00.000Z",
          lastErrorCategory: "validation",
          lastErrorCode: "http_422",
        },
        deadLetterCount: 1,
        lastTransition: null,
        lastComment: null,
        lastErrorCategory: "validation",
        lastErrorCode: "http_422",
        verifiedPublication: null,
      },
    });
    const failedRun = makeRun({
      id: "55555555-5555-4555-8555-555555555555",
      status: "failed",
      endedAt: "2026-12-29T12:05:00.000Z",
      jiraSync: {
        ...completedRun.jiraSync!, workItemState: "failed", desiredState: "failed", appliedState: "failed",
        verifiedPublication: {
          ...completedRun.jiraSync!.verifiedPublication!, prNumber: 13, prUrl: "https://github.com/acme/target/pull/13",
        },
      },
    });
    const pausedRun = makeRun({
      id: "66666666-6666-4666-8666-666666666666",
      status: "checkpointed",
      factoryState: "checkpointed",
      endedAt: "2026-12-29T12:10:00.000Z",
    });

    mocks.listRuns.mockResolvedValue([
      activeRun,
      waitingRun,
      completedRun,
      deadLetterQueuedRun,
      failedRun,
      pausedRun,
    ]);

    render(<RunList onOpen={vi.fn()} onLogout={vi.fn()} session={ADMIN_SESSION} />);
    await waitFor(() => expect(screen.getAllByTestId("run-item")).toHaveLength(6));

    // KPI counts & semantic alert highlights.
    const kpiActive = screen.getByTestId("kpi-active");
    const kpiAttention = screen.getByTestId("kpi-needs-attention");
    const kpiCompleted = screen.getByTestId("kpi-completed");
    const kpiFailed = screen.getByTestId("kpi-failed");

    expect(kpiActive.textContent).toContain("2"); // running + queued
    expect(kpiAttention.textContent).toContain("1");
    expect(kpiAttention.getAttribute("data-alert")).toBe("true");
    expect(kpiCompleted.querySelector(".kpi-value")?.textContent).toBe("1");
    expect(kpiCompleted.textContent).toContain("2 verified PRs across Jira runs");
    expect(kpiFailed.textContent).toContain("2"); // failed + dead-letter sync alert
    expect(kpiFailed.getAttribute("data-alert")).toBe("true");

    // Dead-letter sync badge receives danger class.
    const deadBadge = screen
      .getAllByTestId("run-item-jira-sync")
      .find((el) => el.getAttribute("data-dead-letter") === "true");
    expect(deadBadge?.classList.contains("badge-danger")).toBe(true);

    // Click Needs Attention KPI -> filters to waiting run.
    fireEvent.click(kpiAttention);
    expect(kpiAttention.getAttribute("aria-pressed")).toBe("true");
    expect(screen.getAllByTestId("run-item")).toHaveLength(1);
    expect(screen.getByTestId("run-item").getAttribute("data-run-id")).toBe(waitingRun.id);

    // Click Needs Attention KPI again -> toggles back to All.
    fireEvent.click(kpiAttention);
    expect(kpiAttention.getAttribute("aria-pressed")).toBe("false");
    expect(screen.getAllByTestId("run-item")).toHaveLength(6);

    fireEvent.click(kpiCompleted);
    expect(screen.getByTestId("run-item").getAttribute("data-run-id")).toBe(completedRun.id);

    // The verified receipt is still visible on the failed run.
    fireEvent.click(kpiFailed);
    expect(screen.getAllByTestId("run-item")).toHaveLength(2);
    expect(screen.getByTestId("run-item-verified-pr").textContent).toContain("Verified PR #13");

    // Click Paused status pill -> shows checkpointed run.
    fireEvent.click(screen.getByTestId("status-filter-paused"));
    expect(screen.getAllByTestId("run-item")).toHaveLength(1);
    expect(screen.getByTestId("run-item").getAttribute("data-run-id")).toBe(pausedRun.id);
  });

  it("supports optional repository dropdown (>1 repo only), instant local search, filtered-empty reset, and server-side Jira lookup", async () => {
    const repoARun = makeRun({
      id: "11111111-1111-4111-8111-111111111111",
      repository: { owner: "acme", name: "alpha", id: 1 },
      ref: "feature/search-me",
      sha: "deadbeef1234567890",
      model: "deepseek-v4.1-flash",
    });
    const repoBRun = makeRun({
      id: "22222222-2222-4222-8222-222222222222",
      repository: { owner: "acme", name: "beta", id: 2 },
      ref: "main",
      sha: "11112222333344445555",
      model: "kimi-k3.1-pro",
    });

    // First render with single repo: repo dropdown is hidden.
    mocks.listRuns.mockResolvedValueOnce([repoARun]);
    const { unmount } = render(
      <RunList onOpen={vi.fn()} onLogout={vi.fn()} session={VIEWER_SESSION} />,
    );
    await waitFor(() => expect(screen.getAllByTestId("run-item")).toHaveLength(1));
    expect(screen.queryByTestId("repo-filter-select")).toBeNull();
    unmount();

    // Render with two repos: repo dropdown appears and filters.
    mocks.listRuns.mockResolvedValue([repoARun, repoBRun]);
    render(<RunList onOpen={vi.fn()} onLogout={vi.fn()} session={VIEWER_SESSION} />);
    await waitFor(() => expect(screen.getAllByTestId("run-item")).toHaveLength(2));

    const repoSelect = screen.getByTestId("repo-filter-select") as HTMLSelectElement;
    fireEvent.change(repoSelect, { target: { value: "acme/beta" } });
    expect(screen.getAllByTestId("run-item")).toHaveLength(1);
    expect(screen.getByTestId("run-item-repo").textContent).toBe("acme/beta");

    // Reset repo filter and test quick local text search (ref / SHA / model).
    fireEvent.change(repoSelect, { target: { value: "all" } });
    const quickSearch = screen.getByTestId("quick-search-input");
    fireEvent.change(quickSearch, { target: { value: "deadbeef" } });
    expect(screen.getAllByTestId("run-item")).toHaveLength(1);
    expect(screen.getByTestId("run-item").getAttribute("data-run-id")).toBe(repoARun.id);

    // Non-matching local filter shows filtered-empty state with reset button.
    fireEvent.change(quickSearch, { target: { value: "no-match-xyz" } });
    expect(screen.queryAllByTestId("run-item")).toHaveLength(0);
    expect(screen.getByTestId("run-list-filtered-empty")).toBeTruthy();
    fireEvent.click(screen.getByTestId("reset-filters-button"));
    expect(screen.getAllByTestId("run-item")).toHaveLength(2);

    // Server-side Jira filter by key, then by numeric immutable id, then clear.
    mocks.listRuns.mockClear();
    mocks.listRuns.mockResolvedValue([repoARun]);
    fireEvent.change(screen.getByTestId("jira-filter-input"), { target: { value: "PROJ-1002" } });
    fireEvent.click(screen.getByTestId("jira-filter-submit"));
    await waitFor(() =>
      expect(mocks.listRuns).toHaveBeenCalledWith(100, { jiraIssueKey: "PROJ-1002" }),
    );

    fireEvent.change(screen.getByTestId("jira-filter-input"), { target: { value: "10101" } });
    fireEvent.click(screen.getByTestId("jira-filter-submit"));
    await waitFor(() =>
      expect(mocks.listRuns).toHaveBeenCalledWith(100, { jiraIssueId: "10101" }),
    );

    mocks.listRuns.mockResolvedValue([repoARun, repoBRun]);
    fireEvent.click(screen.getByTestId("jira-filter-clear"));
    await waitFor(() => expect(mocks.listRuns).toHaveBeenCalledWith(100, {}));
    expect((screen.getByTestId("jira-filter-input") as HTMLInputElement).value).toBe("");

    // Stale repo filter reset: select beta, narrow to alpha only, then clear -> both repos return.
    fireEvent.change(screen.getByTestId("repo-filter-select"), { target: { value: "acme/beta" } });
    expect(screen.getAllByTestId("run-item")).toHaveLength(1);
    mocks.listRuns.mockResolvedValue([repoARun]);
    fireEvent.change(screen.getByTestId("jira-filter-input"), { target: { value: "ALPHA-1" } });
    fireEvent.click(screen.getByTestId("jira-filter-submit"));
    await waitFor(() => expect(screen.getByTestId("run-item-repo").textContent).toBe("acme/alpha"));
    expect(screen.queryByTestId("repo-filter-select")).toBeNull();

    mocks.listRuns.mockResolvedValue([repoARun, repoBRun]);
    fireEvent.click(screen.getByTestId("jira-filter-clear"));
    await waitFor(() => expect(screen.getAllByTestId("run-item")).toHaveLength(2));
    expect((screen.getByTestId("repo-filter-select") as HTMLSelectElement).value).toBe("all");

    // Narrowing to only the selected repo clears hidden repo filter so count does not stay filtered.
    fireEvent.change(screen.getByTestId("repo-filter-select"), { target: { value: "acme/beta" } });
    mocks.listRuns.mockResolvedValue([repoBRun]);
    fireEvent.change(screen.getByTestId("jira-filter-input"), { target: { value: "BETA-1" } });
    fireEvent.click(screen.getByTestId("jira-filter-submit"));
    await waitFor(() => expect(screen.queryByTestId("repo-filter-select")).toBeNull());
    expect(screen.getByTestId("runs-count-meta").textContent).toBe("1 run");
  });

  it("handles collapsible Dispatch panel toggle for admins, auto-expands on empty runs, and hides for viewers", async () => {
    // Viewer sees no dispatch toggle and no NewRun panel even when empty.
    mocks.listRuns.mockResolvedValue([]);
    const { unmount } = render(
      <RunList onOpen={vi.fn()} onLogout={vi.fn()} session={VIEWER_SESSION} />,
    );
    await waitFor(() => expect(screen.getByTestId("run-list-empty")).toBeTruthy());
    expect(screen.queryByTestId("dispatch-toggle-button")).toBeNull();
    expect(screen.queryByTestId("new-run-panel")).toBeNull();
    unmount();

    // Admin with existing runs: collapsed by default, toggles open and closed.
    mocks.listRuns.mockResolvedValue([makeRun()]);
    const { unmount: unmountAdmin } = render(
      <RunList onOpen={vi.fn()} onLogout={vi.fn()} session={ADMIN_SESSION} />,
    );
    await waitFor(() => expect(screen.getAllByTestId("run-item")).toHaveLength(1));
    const toggle = screen.getByTestId("dispatch-toggle-button");
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(toggle.getAttribute("aria-controls")).toBeNull();
    expect(toggle.getAttribute("aria-label")).toBe("Open Dispatch run panel");
    expect(screen.queryByTestId("new-run-panel")).toBeNull();

    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(toggle.getAttribute("aria-controls")).toBe("dispatch-drawer");
    expect(toggle.getAttribute("aria-label")).toBe("Close Dispatch run panel");
    expect(screen.getByTestId("new-run-panel")).toBeTruthy();
    // Submit button has unique accessible name "Dispatch run" even while drawer is open.
    expect(screen.getByRole("button", { name: "Dispatch run" })).toBe(
      screen.getByTestId("new-run-submit"),
    );

    fireEvent.click(screen.getByTestId("new-run-close"));
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(toggle.getAttribute("aria-controls")).toBeNull();
    expect(screen.queryByTestId("new-run-panel")).toBeNull();

    // Jira filter returning 0 runs must NOT auto-open dispatch drawer.
    mocks.listRuns.mockResolvedValue([]);
    fireEvent.change(screen.getByTestId("jira-filter-input"), { target: { value: "PROJ-404" } });
    fireEvent.click(screen.getByTestId("jira-filter-submit"));
    await waitFor(() => expect(screen.getByTestId("run-list-empty")).toBeTruthy());
    expect(screen.queryByTestId("new-run-panel")).toBeNull();
    unmountAdmin();

    // Admin with empty initial runs (no Jira filter): auto-expanded once, stays open across 0 -> >0 poll, and collapsible manually.
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      mocks.listRuns.mockResolvedValueOnce([]);
      render(<RunList onOpen={vi.fn()} onLogout={vi.fn()} session={ADMIN_SESSION} />);
      await waitFor(() => expect(screen.getByTestId("new-run-panel")).toBeTruthy());
      expect(screen.getByTestId("dispatch-toggle-button").getAttribute("aria-expanded")).toBe(
        "true",
      );

      // Type an objective draft, then let a 1.5s poll return a new run -> drawer stays mounted with draft intact.
      fireEvent.change(screen.getByTestId("new-run-objective"), {
        target: { value: "Draft objective in progress" },
      });
      mocks.listRuns.mockResolvedValue([makeRun()]);
      await vi.advanceTimersByTimeAsync(1_600);
      await waitFor(() => expect(screen.getAllByTestId("run-item")).toHaveLength(1));
      expect(screen.getByTestId("new-run-panel")).toBeTruthy();
      expect((screen.getByTestId("new-run-objective") as HTMLTextAreaElement).value).toBe(
        "Draft objective in progress",
      );

      fireEvent.click(screen.getByTestId("dispatch-toggle-button"));
      expect(screen.queryByTestId("new-run-panel")).toBeNull();
      expect(screen.getByTestId("dispatch-toggle-button").getAttribute("aria-expanded")).toBe(
        "false",
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("renders error banner on load failure and invokes onUnauthorized on HTTP 401", async () => {
    mocks.listRuns.mockRejectedValueOnce(new Error("Control plane unavailable"));
    const onUnauthorized = vi.fn();
    const { unmount } = render(
      <RunList
        onOpen={vi.fn()}
        onLogout={vi.fn()}
        onUnauthorized={onUnauthorized}
        session={ADMIN_SESSION}
      />,
    );
    await waitFor(() =>
      expect(screen.getByTestId("run-list-error").textContent).toContain(
        "Control plane unavailable",
      ),
    );
    expect(onUnauthorized).not.toHaveBeenCalled();
    unmount();

    mocks.listRuns.mockRejectedValueOnce(new ApiError(401, "Unauthorized"));
    render(
      <RunList
        onOpen={vi.fn()}
        onLogout={vi.fn()}
        onUnauthorized={onUnauthorized}
        session={ADMIN_SESSION}
      />,
    );
    await waitFor(() => expect(onUnauthorized).toHaveBeenCalledTimes(1));
  });

  it("pauses 1.5s polling when document is hidden and refreshes immediately on focus", async () => {
    vi.useFakeTimers();
    const originalVisibility = Object.getOwnPropertyDescriptor(document, "visibilityState");
    let visibility: DocumentVisibilityState = "visible";
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => visibility,
    });
    try {
      mocks.listRuns.mockResolvedValue([makeRun()]);
      render(
        <RunList
          onOpen={vi.fn()}
          onLogout={vi.fn()}
          onUnauthorized={vi.fn()}
          session={ADMIN_SESSION}
        />,
      );
      await Promise.resolve();
      expect(mocks.listRuns).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(1_500);
      expect(mocks.listRuns).toHaveBeenCalledTimes(2);

      // Hide tab -> polling pauses
      visibility = "hidden";
      document.dispatchEvent(new Event("visibilitychange"));
      await vi.advanceTimersByTimeAsync(6_000);
      expect(mocks.listRuns).toHaveBeenCalledTimes(2);

      // Focus tab -> refreshes immediately and resumes 1.5s polling
      visibility = "visible";
      document.dispatchEvent(new Event("visibilitychange"));
      await Promise.resolve();
      expect(mocks.listRuns).toHaveBeenCalledTimes(3);

      await vi.advanceTimersByTimeAsync(1_500);
      expect(mocks.listRuns).toHaveBeenCalledTimes(4);
    } finally {
      if (originalVisibility) {
        Object.defineProperty(document, "visibilityState", originalVisibility);
      } else {
        delete (document as unknown as Record<string, unknown>).visibilityState;
      }
      vi.useRealTimers();
    }
  });
});
