// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { JiraSyncRunSnapshot } from "@agent-actions-console/protocol";
import { JiraSyncCard } from "./JiraSyncCard";
import { RolloutBadge } from "./RolloutBadge";

afterEach(() => cleanup());

function makeSync(overrides: Partial<JiraSyncRunSnapshot> = {}): JiraSyncRunSnapshot {
  return {
    workItemId: "11111111-2222-3333-4444-555555555555",
    siteKey: "primary",
    siteUrl: "https://jira.example.com",
    issueId: "10001",
    issueKey: "PROJ-1",
    projectKey: "PROJ",
    issueUrl: "https://jira.example.com/browse/PROJ-1",
    workItemState: "dispatched",
    issueRevision: "2026-01-01T00:00:00.000Z",
    desiredState: "in_review",
    desiredVersion: 4,
    appliedState: "in_review",
    appliedVersion: 4,
    operation: {
      id: "99999999-2222-3333-4444-555555555555",
      kind: "state_sync",
      state: "completed",
      attempts: 1,
      nextAttemptAt: "2026-01-01T00:00:01.000Z",
      lastErrorCategory: null,
      lastErrorCode: null,
    },
    deadLetterCount: 0,
    lastTransition: {
      id: "28",
      statusName: "In Review",
      at: "2026-01-01T00:00:02.000Z",
    },
    lastComment: { id: "comment-1", at: "2026-01-01T00:00:02.000Z" },
    lastErrorCategory: null,
    lastErrorCode: null,
    verifiedPublication: {
      receiptId: "aaaaaaaa-2222-3333-4444-555555555555",
      prNumber: 7,
      prUrl: "https://github.com/acme/target/pull/7",
      branch: "feature/demo",
      headSha: "a".repeat(40),
      candidateHash: "b".repeat(64),
      verifiedAt: "2026-01-01T00:00:02.000Z",
    },
    mode: "enabled",
    ...overrides,
  };
}

describe("JiraSyncCard", () => {
  it("renders Jira linkage, sync progress, transition, verified PR evidence, and safe links", () => {
    render(<JiraSyncCard sync={makeSync()} canAdmin />);
    const card = screen.getByTestId("jira-sync-card");
    expect(card.getAttribute("data-desired-state")).toBe("in_review");
    expect(card.getAttribute("data-applied-state")).toBe("in_review");
    expect(card.getAttribute("data-mode")).toBe("enabled");
    expect(screen.getByTestId("jira-issue-link").getAttribute("href")).toBe(
      "https://jira.example.com/browse/PROJ-1",
    );
    expect(screen.getByTestId("jira-sync-desired").textContent).toContain("in_review");
    expect(screen.getByTestId("jira-sync-desired").textContent).toContain("v4");
    expect(screen.getByTestId("jira-sync-last-transition").textContent).toContain("In Review");
    expect(screen.getByTestId("jira-verified-pr").textContent).toContain("Verified GitHub PR evidence");
    const prLink = screen.getByTestId("jira-verified-pr-link") as HTMLAnchorElement;
    expect(prLink.getAttribute("href")).toBe("https://github.com/acme/target/pull/7");
    expect(prLink.getAttribute("rel")).toContain("noopener");
    expect(screen.queryByTestId("jira-sync-retry")).toBeNull();
  });

  it("renders dead-letter errors and exposes retry only to admins", () => {
    const onRetry = vi.fn();
    const dead = makeSync({
      desiredState: "in_progress",
      appliedState: "queued",
      appliedVersion: 2,
      desiredVersion: 3,
      operation: {
        id: "99999999-2222-3333-4444-555555555555",
        kind: "state_sync",
        state: "dead_letter",
        attempts: 3,
        nextAttemptAt: "2026-01-01T00:00:01.000Z",
        lastErrorCategory: "validation",
        lastErrorCode: "http_422",
      },
      deadLetterCount: 1,
      lastErrorCategory: "validation",
      lastErrorCode: "http_422",
      verifiedPublication: null,
    });
    const { rerender } = render(
      <JiraSyncCard sync={dead} canAdmin={false} onRetry={onRetry} />,
    );
    expect(screen.getByTestId("jira-sync-error").textContent).toContain("validation");
    expect(screen.getByTestId("jira-sync-error").textContent).toContain("1 dead-letter");
    expect(screen.queryByTestId("jira-sync-retry")).toBeNull();
    rerender(<JiraSyncCard sync={dead} canAdmin onRetry={onRetry} />);
    const retry = screen.getByTestId("jira-sync-retry");
    fireEvent.click(retry);
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it("does not create links for non-https issue or PR URLs and shows dry-run mode", () => {
    render(
      <JiraSyncCard
        sync={makeSync({
          issueUrl: "http://insecure.example/browse/PROJ-1",
          mode: "dry_run",
          operation: {
            id: "99999999-2222-3333-4444-555555555555",
            kind: "state_sync",
            state: "simulated",
            attempts: 1,
            nextAttemptAt: "2026-01-01T00:00:01.000Z",
            lastErrorCategory: null,
            lastErrorCode: null,
          },
          verifiedPublication: {
            receiptId: "aaaaaaaa-2222-3333-4444-555555555555",
            prNumber: 7,
            prUrl: "javascript:alert(1)",
            branch: "feature/demo",
            headSha: "a".repeat(40),
            candidateHash: "b".repeat(64),
            verifiedAt: "2026-01-01T00:00:02.000Z",
          },
        })}
        canAdmin
      />,
    );
    expect(screen.queryByRole("link")).toBeNull();
    expect(screen.getByTestId("jira-sync-dry-run-badge").textContent).toContain("dry-run");
    expect(screen.getByTestId("jira-verified-pr-link").textContent).toBe("javascript:alert(1)");
    expect(screen.getByTestId("jira-sync-compare").getAttribute("data-sync-status")).toBe("dry_run");
  });

  it("distinguishes synced, pending, and dead-letter comparison states and rejects control-char URLs", () => {
    const { rerender } = render(<JiraSyncCard sync={makeSync()} canAdmin />);
    expect(screen.getByTestId("jira-sync-compare").getAttribute("data-sync-status")).toBe("synced");

    // Same desired & applied state while a newer outbox operation is still pending must NOT show synced
    rerender(
      <JiraSyncCard
        sync={makeSync({
          desiredState: "in_progress",
          appliedState: "in_progress",
          desiredVersion: 3,
          appliedVersion: 2,
          operation: {
            id: "99999999-2222-3333-4444-555555555555",
            kind: "state_sync",
            state: "pending",
            attempts: 1,
            nextAttemptAt: "2026-01-01T00:01:00.000Z",
            lastErrorCategory: "rate_limit",
            lastErrorCode: "http_429",
          },
          lastErrorCategory: "rate_limit",
          lastErrorCode: "http_429",
          lastTransition: null,
          lastComment: null,
          verifiedPublication: null,
        })}
        canAdmin
      />,
    );
    expect(screen.getByTestId("jira-sync-compare").getAttribute("data-sync-status")).toBe("pending");
    expect(screen.getByTestId("jira-sync-error").getAttribute("data-retryable")).toBe("true");
    expect(screen.getByTestId("jira-sync-error").textContent).toContain("Retryable sync error");
    expect(screen.getByTestId("jira-sync-last-transition-none")).toBeTruthy();
    expect(screen.getByTestId("jira-sync-operation").textContent).toContain("next retry");

    // Same desired & applied category with an older appliedVersion must NOT report synced even if operation is null
    rerender(
      <JiraSyncCard
        sync={makeSync({
          desiredState: "in_progress",
          appliedState: "in_progress",
          desiredVersion: 5,
          appliedVersion: 4,
          operation: null,
          deadLetterCount: 0,
        })}
        canAdmin
      />,
    );
    expect(screen.getByTestId("jira-sync-compare").getAttribute("data-sync-status")).toBe("pending");

    // Dead-letter busy state, action error, control-char URL guard, and hostile HTML text safety
    rerender(
      <JiraSyncCard
        sync={makeSync({
          issueUrl: "https://jira.example.com/browse/PROJ-1\njavascript:alert(1)",
          issueKey: "PROJ-1 <script>alert(1)</script>",
          desiredState: "failed",
          appliedState: null,
          appliedVersion: null,
          deadLetterCount: 2,
          operation: {
            id: "99999999-2222-3333-4444-555555555555",
            kind: "state_sync",
            state: "dead_letter",
            attempts: 5,
            nextAttemptAt: "2026-01-01T00:02:00.000Z",
            lastErrorCategory: "auth",
            lastErrorCode: "http_403",
          },
          lastErrorCategory: "auth",
          lastErrorCode: "http_403",
          verifiedPublication: {
            receiptId: "aaaaaaaa-2222-3333-4444-555555555555",
            prNumber: 7,
            prUrl: "https://github.com/acme/target/pull/7 with spaces",
            branch: "feature/<img src=x onerror=alert(1)>",
            headSha: "a".repeat(40),
            candidateHash: "b".repeat(64),
            verifiedAt: "2026-01-01T00:00:02.000Z",
          },
        })}
        canAdmin
        busy
        error="Retry failed: 503"
      />,
    );

    const card = screen.getByTestId("jira-sync-card");
    expect(screen.getByTestId("jira-sync-compare").getAttribute("data-sync-status")).toBe(
      "dead_letter",
    );
    expect(screen.getByTestId("jira-sync-error").getAttribute("data-retryable")).toBe("false");
    expect(screen.getByTestId("jira-sync-applied").textContent).toContain("not applied");
    const retryBtn = screen.getByTestId("jira-sync-retry") as HTMLButtonElement;
    expect(retryBtn.disabled).toBe(true);
    expect(retryBtn.textContent).toContain("Retrying");
    expect(screen.getByTestId("jira-sync-action-error").getAttribute("role")).toBe("alert");
    expect(screen.getByTestId("jira-sync-action-error").textContent).toBe("Retry failed: 503");
    expect(screen.queryByRole("link")).toBeNull();
    expect(card.querySelector("script")).toBeNull();
    expect(card.querySelector("img")).toBeNull();
  });

  it("renders nothing when sync snapshot is absent", () => {
    const { container } = render(<JiraSyncCard sync={null} canAdmin />);
    expect(container.textContent).toBe("");
  });
});

describe("RolloutBadge", () => {
  it("visibly distinguishes dry-run from production rollout mode", () => {
    const { rerender } = render(
      <RolloutBadge
        rollout={{
          jiraEnabled: true,
          jiraDryRun: true,
          jiraSyncMode: "dry_run",
          publishingEnabled: false,
        }}
      />,
    );
    const dry = screen.getByTestId("rollout-mode");
    expect(dry.getAttribute("data-jira-dry-run")).toBe("true");
    expect(dry.textContent).toContain("dry-run");
    rerender(
      <RolloutBadge
        rollout={{
          jiraEnabled: true,
          jiraDryRun: false,
          jiraSyncMode: "enabled",
          publishingEnabled: true,
        }}
      />,
    );
    const live = screen.getByTestId("rollout-mode");
    expect(live.getAttribute("data-jira-dry-run")).toBe("false");
    expect(live.textContent).toContain("sync: enabled");
  });
});
