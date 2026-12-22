// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { RunFinalizedPayload } from "@agent-actions-console/protocol";
import { RunResult } from "./RunResult";

afterEach(() => cleanup());

function result(overrides: Partial<RunFinalizedPayload> = {}): RunFinalizedPayload {
  return {
    status: "completed",
    reason: "normal_completion",
    summary: "Implemented the safe edit.",
    branch: null,
    pullRequest: null,
    artifacts: [],
    error: null,
    messageCount: 3,
    sessionId: "s1",
    ...overrides,
  };
}

describe("RunResult", () => {
  it("renders branch, PR link, artifacts, and error as text-safe content", () => {
    render(
      <RunResult
        status="completed"
        errorSummary={null}
        result={result({
          branch: "agent/safe-edit",
          pullRequest: { url: "https://github.com/acme/target/pull/12", number: 12 },
          artifacts: [
            {
              name: "run-summary.json",
              path: "run-summary.json",
              bytes: 2048,
              sha256: "a".repeat(64),
            },
          ],
          error: null,
        })}
      />,
    );
    expect(screen.getByTestId("result-status").textContent).toBe("completed");
    expect(screen.getByTestId("result-summary").textContent).toContain("Implemented");
    expect(screen.getByTestId("result-branch").textContent).toContain("agent/safe-edit");
    const link = screen.getByTestId("result-pr-url") as HTMLAnchorElement;
    expect(link.getAttribute("href")).toBe("https://github.com/acme/target/pull/12");
    expect(link.getAttribute("rel")).toContain("noopener");
    expect(screen.getByTestId("result-artifact").textContent).toContain("run-summary.json");
    expect(screen.getByTestId("result-pr")).toBeTruthy();
  });

  it("does not create links for non-https PR URLs and shows errors", () => {
    render(
      <RunResult
        status="failed"
        errorSummary="fallback error"
        result={result({
          status: "failed",
          reason: "provider_error",
          summary: null,
          pullRequest: { url: "javascript:alert(1)" },
          error: "Provider exploded",
        })}
      />,
    );
    expect(screen.queryByRole("link")).toBeNull();
    expect(screen.getByTestId("result-pr-url").textContent).toBe("javascript:alert(1)");
    expect(screen.getByTestId("result-error").textContent).toBe("Provider exploded");
    expect(screen.getByTestId("result-branch-none")).toBeTruthy();
  });

  it("renders nothing when neither result nor error is present", () => {
    const { container } = render(
      <RunResult status="running" errorSummary={null} result={null} />,
    );
    expect(container.textContent).toBe("");
  });
  it("distinguishes host/GitHub-verified publication receipts from agent-reported PR links", () => {
    const receipt = {
      receiptId: "00000000-0000-4000-8000-000000000020",
      requestId: "00000000-0000-4000-8000-000000000010",
      runId: "00000000-0000-4000-8000-000000000001",
      repository: { owner: "acme", name: "target", id: 42 },
      baseRef: "refs/heads/main",
      baseSha: "a".repeat(40),
      branch: "feature/demo",
      headSha: "b".repeat(40),
      candidateHash: "d".repeat(64),
      idempotencyKey: "e".repeat(64),
      prNumber: 12,
      prUrl: "https://github.com/acme/target/pull/12",
      prState: "open" as const,
      verificationSource: "github_api" as const,
      verifiedAt: "2026-12-21T00:00:00.000Z",
    };
    const { rerender } = render(
      <RunResult
        status="completed"
        errorSummary={null}
        result={result({
          finishOption: "push_pr",
          branch: "feature/demo",
          pullRequest: { url: receipt.prUrl, number: 12, verified: true, source: "verified", receiptId: receipt.receiptId },
          publicationReceipt: receipt,
        })}
        publication={{
          requestId: receipt.requestId,
          runId: receipt.runId,
          repository: receipt.repository,
          state: "verified",
          publishable: true,
          issues: [],
          candidate: null,
          candidateHash: receipt.candidateHash,
          idempotencyKey: receipt.idempotencyKey,
          approval: null,
          artifact: null,
          receipt,
          failure: null,
          externalRef: null,
          createdAt: "2026-12-21T00:00:00.000Z",
          updatedAt: "2026-12-21T00:00:00.000Z",
        }}
      />,
    );
    expect(screen.getByTestId("result-pr").getAttribute("data-pr-source")).toBe("verified");
    expect(screen.getByTestId("result-pr-verified").textContent).toContain("verified");
    expect(screen.getByTestId("verified-publication-receipt").textContent).toContain(
      receipt.receiptId,
    );
    expect((screen.getByTestId("verified-publication-pr") as HTMLAnchorElement).href).toBe(
      receipt.prUrl,
    );

    rerender(
      <RunResult
        status="completed"
        errorSummary={null}
        result={result({
          finishOption: "push_pr",
          pullRequest: { url: "https://github.com/acme/target/pull/99" },
        })}
      />,
    );
    expect(screen.getByTestId("result-pr").getAttribute("data-pr-source")).toBe("reported");
    expect(screen.getByTestId("result-pr-verified").textContent).toContain("reported");
    expect(screen.queryByTestId("verified-publication-receipt")).toBeNull();
  });

});
