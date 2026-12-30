// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { RolloutBadge } from "./RolloutBadge";

afterEach(() => cleanup());

describe("RolloutBadge semantic chips", () => {
  it("renders nothing when rollout is undefined", () => {
    const { container } = render(<RolloutBadge rollout={undefined} />);
    expect(container.firstChild).toBeNull();
  });

  it("renders a warning chip with dry-run semantics when jiraDryRun is true", () => {
    render(
      <RolloutBadge
        rollout={{
          jiraEnabled: true,
          jiraDryRun: true,
          jiraSyncMode: "dry_run",
          publishingEnabled: false,
        }}
      />,
    );
    const root = screen.getByTestId("rollout-mode");
    expect(root.classList.contains("rollout-chips")).toBe(true);
    expect(root.getAttribute("data-jira-enabled")).toBe("true");
    expect(root.getAttribute("data-jira-dry-run")).toBe("true");
    expect(root.getAttribute("data-jira-sync-mode")).toBe("dry_run");
    expect(root.getAttribute("data-publishing-enabled")).toBe("false");
    expect(root.textContent).toContain("dry-run");
    const warningChip = root.querySelector(".rollout-chip.rollout-chip-warning");
    expect(warningChip).not.toBeNull();
  });

  it("treats jiraSyncMode dry_run as dry-run even when jiraDryRun is false", () => {
    render(
      <RolloutBadge
        rollout={{
          jiraEnabled: true,
          jiraDryRun: false,
          jiraSyncMode: "dry_run",
          publishingEnabled: true,
        }}
      />,
    );
    const root = screen.getByTestId("rollout-mode");
    expect(root.getAttribute("data-jira-dry-run")).toBe("false");
    expect(root.getAttribute("data-jira-sync-mode")).toBe("dry_run");
    expect(root.textContent).toContain("dry-run");
    expect(root.querySelector(".rollout-chip-warning")).not.toBeNull();
  });

  it("renders compact semantic chips for live rollout states preserving sync: enabled", () => {
    render(
      <RolloutBadge
        rollout={{
          jiraEnabled: true,
          jiraDryRun: false,
          jiraSyncMode: "enabled",
          publishingEnabled: true,
        }}
      />,
    );
    const root = screen.getByTestId("rollout-mode");
    expect(root.classList.contains("rollout-chips")).toBe(true);
    expect(root.getAttribute("data-jira-enabled")).toBe("true");
    expect(root.getAttribute("data-jira-dry-run")).toBe("false");
    expect(root.getAttribute("data-jira-sync-mode")).toBe("enabled");
    expect(root.getAttribute("data-publishing-enabled")).toBe("true");
    const chips = Array.from(root.querySelectorAll(".rollout-chip"));
    expect(chips).toHaveLength(3);
    expect(chips[0]?.classList.contains("rollout-chip-info")).toBe(true);
    expect(chips[0]?.textContent).toContain("Jira: enabled");
    expect(chips[1]?.classList.contains("rollout-chip-success")).toBe(true);
    expect(chips[1]?.textContent).toContain("sync: enabled");
    expect(chips[2]?.classList.contains("rollout-chip-success")).toBe(true);
    expect(chips[2]?.textContent).toContain("publish: enabled");
    expect(root.textContent).toContain("sync: enabled");
  });

  it("renders neutral chips when all live rollout flags are disabled", () => {
    render(
      <RolloutBadge
        rollout={{
          jiraEnabled: false,
          jiraDryRun: false,
          jiraSyncMode: "disabled",
          publishingEnabled: false,
        }}
      />,
    );
    const root = screen.getByTestId("rollout-mode");
    const chips = Array.from(root.querySelectorAll(".rollout-chip.rollout-chip-neutral"));
    expect(chips).toHaveLength(3);
    expect(root.textContent).toContain("Jira: disabled");
    expect(root.textContent).toContain("sync: disabled");
    expect(root.textContent).toContain("publish: disabled");
  });
});
