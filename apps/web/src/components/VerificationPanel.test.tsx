// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { VerificationPanel } from "./VerificationPanel";
import { makeProjection } from "./workflowTestFixtures";

afterEach(() => cleanup());

describe("VerificationPanel", () => {
  it("shows empty state without evidence", () => {
    render(<VerificationPanel projection={null} />);
    expect(screen.getByTestId("verification-empty")).toBeTruthy();
    expect(screen.queryByTestId("verification-summary")).toBeNull();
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

    // Summary strip separates Observed vs Reported (and Inferred) and Passed vs Failed counts
    expect(screen.getByTestId("verification-summary")).toBeTruthy();
    expect(screen.getByTestId("verification-count-observed").textContent).toContain("2");
    expect(screen.getByTestId("verification-count-reported").textContent).toContain("1");
    expect(screen.getByTestId("verification-count-inferred").textContent).toContain("1");
    expect(screen.getByTestId("verification-count-passed").textContent).toContain("2");
    expect(screen.getByTestId("verification-count-failed").textContent).toContain("2");

    // Visual distinction classes for host-observed vs unverified agent-reported summaries
    expect(items[0]?.classList.contains("verification-unverified")).toBe(true);
    expect(items[1]?.classList.contains("verification-verified")).toBe(true);
    expect(items[2]?.classList.contains("verification-verified")).toBe(true);
    expect(items[3]?.classList.contains("verification-unverified")).toBe(true);

    // Emerald passed / crimson failed outcome badge classes
    const outcomeBadges = screen.getAllByTestId("verification-outcome");
    expect(outcomeBadges[0]?.classList.contains("badge-success")).toBe(true);
    expect(outcomeBadges[1]?.classList.contains("badge-danger")).toBe(true);
  });

  it("renders sibling command CopyButtons and keeps malicious command/evidence text-only", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });

    const projection = makeProjection({
      verifications: [
        {
          id: "v-copy",
          command: 'pnpm test -- -t "<img src=x onerror=alert(1)>"',
          suite: null,
          outcome: "passed",
          evidence: "<script>window.__xss=1</script> 10 passed",
          source: "observed",
          independentlyVerified: true,
          timestamp: "2026-12-20T00:05:00.000Z",
        },
      ],
    });

    const { container } = render(<VerificationPanel projection={projection} />);
    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelector("script")).toBeNull();

    const cmdEl = screen.getByTestId("verification-command");
    const copyBtn = screen.getByTestId("verification-command-copy");
    expect(cmdEl.textContent).toBe('pnpm test -- -t "<img src=x onerror=alert(1)>"');
    expect(cmdEl.contains(copyBtn)).toBe(false);

    fireEvent.click(copyBtn);
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith('pnpm test -- -t "<img src=x onerror=alert(1)>"');
    });
  });

  it("keeps zero-count summary pills neutral instead of styling zero observed/passed counts as green", () => {
    const projection = makeProjection({
      verifications: [
        {
          id: "v-fail-only",
          command: "pnpm test",
          suite: null,
          outcome: "failed",
          evidence: "2 failures",
          source: "reported",
          independentlyVerified: false,
          timestamp: "2026-12-20T00:06:00.000Z",
        },
      ],
    });
    render(<VerificationPanel projection={projection} />);

    expect(screen.getByTestId("verification-count-observed").textContent).toBe("Observed: 0");
    expect(
      screen.getByTestId("verification-count-observed").classList.contains("evidence-observed"),
    ).toBe(false);
    expect(screen.getByTestId("verification-count-passed").textContent).toBe("Passed: 0");
    expect(
      screen.getByTestId("verification-count-passed").classList.contains("badge-success"),
    ).toBe(false);
    expect(
      screen.getByTestId("verification-count-reported").classList.contains("evidence-reported"),
    ).toBe(true);
    expect(
      screen.getByTestId("verification-count-failed").classList.contains("badge-danger"),
    ).toBe(true);
  });
});
