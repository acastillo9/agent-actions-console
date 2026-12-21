// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { VerificationPanel } from "./VerificationPanel";
import { makeProjection } from "./workflowTestFixtures";

afterEach(() => cleanup());

describe("VerificationPanel", () => {
  it("shows empty state without evidence", () => {
    render(<VerificationPanel projection={null} />);
    expect(screen.getByTestId("verification-empty")).toBeTruthy();
  });

  it("separates agent-reported summaries from observed results and keeps failures failed", () => {
    const projection = makeProjection({
      verifications: [
        {
          id: "v1",
          command: "node --test greeting.test.mjs",
          suite: "unit",
          outcome: "passed",
          evidence: "agent says all good",
          source: "reported",
          independentlyVerified: false,
          timestamp: "2026-12-20T00:01:00.000Z",
        },
        {
          id: "v2",
          command: "pnpm test",
          suite: null,
          outcome: "failed",
          evidence: "Pi bash tool isError=true",
          source: "observed",
          independentlyVerified: true,
          artifactPath: ".superpowers/sdd/demo/progress.md",
          timestamp: "2026-12-20T00:02:00.000Z",
        },
        {
          id: "v3",
          command: "git status",
          suite: null,
          outcome: "passed",
          evidence: "unrelated success",
          source: "observed",
          independentlyVerified: true,
          timestamp: "2026-12-20T00:03:00.000Z",
        },
        {
          id: "v4",
          command: "node --test",
          suite: null,
          outcome: "failed",
          evidence: "ledger recorded exit 1",
          source: "inferred",
          independentlyVerified: false,
          timestamp: "2026-12-20T00:04:00.000Z",
        },
      ],
    });
    render(<VerificationPanel projection={projection} />);
    const items = screen.getAllByTestId("verification-item");
    expect(items).toHaveLength(4);
    expect(items[0]?.getAttribute("data-source")).toBe("reported");
    expect(items[0]?.getAttribute("data-outcome")).toBe("passed");
    expect(items[0]?.textContent).toContain("agent-reported");
    expect(items[0]?.textContent).toContain("Not independently verified");
    expect(items[1]?.getAttribute("data-source")).toBe("observed");
    expect(items[1]?.getAttribute("data-outcome")).toBe("failed");
    expect(items[1]?.textContent).toContain("Observed directly by the host");
    expect(items[1]?.textContent).toContain("failed");
    // Unrelated successful command remains separate and does not flip the failed record.
    expect(items[2]?.textContent).toContain("unrelated success");
    expect(items[1]?.getAttribute("data-outcome")).toBe("failed");
    expect(items[3]?.textContent).toContain("inferred (agent summary)");
    expect(items[3]?.getAttribute("data-outcome")).toBe("failed");
  });
});
