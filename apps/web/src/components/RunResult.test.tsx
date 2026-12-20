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
});
