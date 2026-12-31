// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PublicationSnapshot, RunFinalizedPayload } from "@agent-actions-console/protocol";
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
    const verified: PublicationSnapshot = {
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
      createdAt: receipt.verifiedAt,
      updatedAt: receipt.verifiedAt,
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
        publication={verified}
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

    // The failure payload deliberately omits Git fields. The separate publication
    // receipt still describes what the host actually published.
    const failed = result({
      status: "failed", reason: "workflow_incomplete", finishOption: "push_pr",
      error: "Factory policy v1 incomplete: missing execution", publicationReceipt: null,
    });
    rerender(<RunResult status="failed" result={failed} errorSummary={null} publication={verified} />);
    expect(screen.getByTestId("result-status").textContent).toBe("failed");
    expect(screen.getByTestId("result-error").textContent).toContain("missing execution");
    expect(screen.queryByTestId("result-branch-none")).toBeNull();
    expect(screen.queryByTestId("result-pr-none")).toBeNull();
    expect(screen.getByTestId("result-pr").getAttribute("data-pr-source")).toBe("verified");
    expect(screen.getByTestId("result-pr-url").getAttribute("href")).toBe(receipt.prUrl);
    expect(screen.getByTestId("result-branch").textContent).toContain(receipt.branch);
    expect(screen.getByTestId("result-commit").textContent).toContain(receipt.headSha);

    const reported = { url: "https://github.com/acme/target/pull/99", verified: true };
    rerender(
      <RunResult
        status="failed"
        result={{ ...failed, pullRequest: reported, branch: "other" }}
        errorSummary={null}
        publication={verified}
      />,
    );
    expect(screen.getByTestId("result-pr-url").getAttribute("href")).toBe(receipt.prUrl);
    expect(screen.getByTestId("result-branch").textContent).toContain(receipt.branch);

    rerender(
      <RunResult
        status="completed"
        errorSummary={null}
        result={result({
          finishOption: "push_pr",
          pullRequest: reported,
        })}
      />,
    );
    expect(screen.getByTestId("result-pr").getAttribute("data-pr-source")).toBe("reported");
    expect(screen.getByTestId("result-pr-verified").textContent).toContain("reported");
    expect(screen.queryByTestId("verified-publication-receipt")).toBeNull();
  });

  it("renders semantic outcome banners for completed, failed, checkpointed, and cancelled runs and supports copyable branch/commit chips", async () => {
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });

    const fullSha = "a1b2c3d4".repeat(5);
    const { rerender } = render(
      <RunResult
        status="completed"
        errorSummary={null}
        result={result({
          status: "completed",
          branch: "feature/aac-ui",
          commit: fullSha,
          artifacts: [
            { name: "small.txt", path: "small.txt", bytes: 512, sha256: "1".repeat(64) },
            { name: "med.json", path: "med.json", bytes: 4096, sha256: "2".repeat(64) },
            { name: "big.log", path: "big.log", bytes: 2 * 1024 * 1024, sha256: "3".repeat(64) },
          ],
        })}
      />,
    );

    expect(screen.getByTestId("result-outcome-banner").getAttribute("data-outcome")).toBe(
      "completed",
    );
    expect(screen.getByTestId("result-status").textContent).toBe("completed");
    expect(screen.getByTestId("result-commit").textContent).toContain(fullSha);

    fireEvent.click(screen.getByTestId("copy-result-branch"));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith("feature/aac-ui"));
    fireEvent.click(screen.getByTestId("copy-result-commit"));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(fullSha));

    const artifactRows = screen.getAllByTestId("result-artifact");
    expect(artifactRows[0]?.textContent).toContain("512 B");
    expect(artifactRows[1]?.textContent).toContain("4.0 KiB");
    expect(artifactRows[2]?.textContent).toContain("2.0 MiB");

    rerender(
      <RunResult
        status="checkpointed"
        errorSummary={null}
        result={result({ status: "checkpointed", reason: "checkpoint_deadline" })}
      />,
    );
    expect(screen.getByTestId("result-outcome-banner").getAttribute("data-outcome")).toBe(
      "checkpointed",
    );
    expect(screen.getByTestId("result-status").textContent).toBe("checkpointed");

    rerender(
      <RunResult
        status="cancelled"
        errorSummary={null}
        result={result({ status: "cancelled", reason: "operator_cancelled" })}
      />,
    );
    expect(screen.getByTestId("result-outcome-banner").getAttribute("data-outcome")).toBe(
      "cancelled",
    );

    rerender(
      <RunResult
        status="failed"
        errorSummary="workflow failed"
        result={null}
      />,
    );
    expect(screen.getByTestId("result-outcome-banner").getAttribute("data-outcome")).toBe(
      "failed",
    );
    expect(screen.getByTestId("result-status").textContent).toBe("failed");
    expect(screen.getByTestId("result-error").textContent).toBe("workflow failed");
  });

  it("blocks non-https and control-char URLs in verified publication receipts and renders hostile content as text", () => {
    const unsafeReceipt = {
      receiptId: "00000000-0000-4000-8000-000000000030",
      requestId: "00000000-0000-4000-8000-000000000011",
      runId: "00000000-0000-4000-8000-000000000002",
      repository: { owner: "acme", name: "target", id: 42 },
      baseRef: "refs/heads/main",
      baseSha: "a".repeat(40),
      branch: "feature/demo",
      headSha: "b".repeat(40),
      candidateHash: "d".repeat(64),
      idempotencyKey: "e".repeat(64),
      prNumber: 99,
      prUrl: "javascript:alert(1)",
      prState: "open" as const,
      verificationSource: "github_api" as const,
      verifiedAt: "2026-12-21T00:00:00.000Z",
    };

    const pub: PublicationSnapshot = {
      requestId: unsafeReceipt.requestId,
      runId: unsafeReceipt.runId,
      repository: unsafeReceipt.repository,
      state: "failed",
      publishable: false,
      issues: [],
      candidate: {
        schemaVersion: 1,
        runId: unsafeReceipt.runId,
        repository: unsafeReceipt.repository,
        baseRef: "refs/heads/main",
        baseSha: "a".repeat(40),
        branch: "feature/demo",
        headSha: "b".repeat(40),
        cleanTree: true,
        protectedPaths: [],
        diff: {
          files: [],
          fileCount: 0,
          additions: 0,
          deletions: 0,
          preview: "",
          previewTruncated: false,
        },
        capturedAt: "2026-12-21T00:00:00.000Z",
      },
      candidateHash: unsafeReceipt.candidateHash,
      idempotencyKey: unsafeReceipt.idempotencyKey,
      approval: null,
      artifact: null,
      receipt: unsafeReceipt,
      failure: {
        code: "pr_verification_failed",
        message: "Verification failed <script>alert(1)</script>",
        retryable: false,
      },
      externalRef: null,
      createdAt: "2026-12-21T00:00:00.000Z",
      updatedAt: "2026-12-21T00:00:00.000Z",
    };

    const { container } = render(
      <RunResult
        status="failed"
        errorSummary={null}
        result={result({
          status: "failed",
          summary: "<img src=x onerror=alert(1)> summary text",
          pullRequest: { url: "https://github.com/acme/target/pull/1\nline2" },
        })}
        publication={pub}
      />,
    );

    expect(screen.queryByRole("link")).toBeNull();
    expect(screen.getByTestId("result-pr-url").tagName).toBe("SPAN");
    expect(screen.getByTestId("verified-publication-pr").tagName).toBe("SPAN");
    expect(screen.getByTestId("verified-publication-pr").textContent).toBe("javascript:alert(1)");
    expect(screen.getByTestId("publication-candidate-summary").textContent).toContain("feature/demo");
    expect(screen.getByTestId("publication-failure").textContent).toContain(
      "pr_verification_failed",
    );
    expect(container.querySelector("script")).toBeNull();
    expect(container.querySelector("img")).toBeNull();
  });
});
