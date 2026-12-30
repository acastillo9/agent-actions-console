// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AppHeader, getUserInitials } from "./AppHeader";
import { RolloutBadge } from "./RolloutBadge";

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

describe("RolloutBadge semantic chips", () => {
  afterEach(() => cleanup());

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
    expect(root.textContent).toContain("publish: disabled");
    const warningChips = root.querySelectorAll(".rollout-chip.rollout-chip-warning");
    expect(warningChips.length).toBeGreaterThanOrEqual(1);
    expect(root.getAttribute("title")).toContain("Jira intake: dry-run");
    expect(root.getAttribute("title")).toContain("sync: dry-run");
    expect(root.getAttribute("title")).toContain("publishing: disabled");
  });

  it("preserves live intake and publishing flags alongside warning sync chip during staged dry-run", () => {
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
    expect(root.getAttribute("data-publishing-enabled")).toBe("true");
    expect(root.textContent).toBe("Jira: enabled sync: dry-run publish: enabled");
    expect(root.querySelector(".rollout-chip-info")?.textContent).toContain("Jira: enabled");
    expect(root.querySelector(".rollout-chip-warning")?.textContent).toContain("sync: dry-run");
    expect(root.querySelector(".rollout-chip-success")?.textContent).toContain("publish: enabled");
    expect(root.getAttribute("title")).toBe(
      "Jira intake: enabled · sync: dry-run · publishing: enabled",
    );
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

describe("getUserInitials", () => {
  it("computes deterministic 1-2 character uppercase initials with safe fallback", () => {
    expect(getUserInitials("admin")).toBe("AD");
    expect(getUserInitials("jane-doe")).toBe("JD");
    expect(getUserInitials("octo_cat")).toBe("OC");
    expect(getUserInitials("alice.smith")).toBe("AS");
    expect(getUserInitials("a")).toBe("A");
    expect(getUserInitials("  single  ")).toBe("SI");
    expect(getUserInitials("")).toBe("?");
    expect(getUserInitials("   ")).toBe("?");
    expect(getUserInitials("---")).toBe("?");
  });
});

describe("AppHeader", () => {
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
    window.localStorage.clear();
    delete document.documentElement.dataset.theme;
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      writable: true,
      value: originalMatchMedia,
    });
  });

  it("renders inline SVG BrandMark, title, ThemeToggle, and zero img tags by default", () => {
    const { container } = render(<AppHeader />);
    const header = screen.getByTestId("app-header");
    expect(header.tagName).toBe("HEADER");
    expect(header.classList.contains("app-header")).toBe(true);
    expect(container.querySelector("img")).toBeNull();
    const heading = screen.getByRole("heading", { level: 1 });
    expect(heading.textContent).toContain("Agent Actions Console");
    expect(heading.querySelector("svg")).not.toBeNull();
    expect(heading.querySelector("button")).toBeNull();
    expect(screen.getByTestId("theme-toggle")).toBeTruthy();
    expect(screen.queryByTestId("signed-in-user")).toBeNull();
    expect(screen.queryByTestId("logout-button")).toBeNull();
    expect(screen.queryByTestId("rollout-mode")).toBeNull();
  });

  it("makes the brand clickable when onBrandClick is passed", () => {
    const onBrandClick = vi.fn();
    render(<AppHeader onBrandClick={onBrandClick} />);
    const brandButton = screen.getByTestId("app-header-brand");
    expect(brandButton.tagName).toBe("BUTTON");
    expect(brandButton.getAttribute("type")).toBe("button");
    fireEvent.click(brandButton);
    expect(onBrandClick).toHaveBeenCalledTimes(1);
  });

  it("renders optional breadcrumb, subtitle, rollout badge, and custom actions", () => {
    render(
      <AppHeader
        breadcrumb={<span data-testid="header-crumb">acme/target</span>}
        subtitle="Control plane"
        actions={<span data-testid="header-extra-action">Action</span>}
        rollout={{
          jiraEnabled: true,
          jiraDryRun: false,
          jiraSyncMode: "enabled",
          publishingEnabled: true,
        }}
      />,
    );
    expect(screen.getByTestId("header-crumb").textContent).toBe("acme/target");
    expect(screen.getByText("Control plane")).toBeTruthy();
    expect(screen.getByTestId("header-extra-action")).toBeTruthy();
    expect(screen.getByTestId("rollout-mode").textContent).toContain("sync: enabled");
  });

  it("renders user pill with CSS initials badge and exact login text in signed-in-user", () => {
    const { container } = render(<AppHeader user={{ id: "u1", login: "admin" }} />);
    expect(container.querySelector("img")).toBeNull();
    const login = screen.getByTestId("signed-in-user");
    expect(login.textContent).toBe("admin");
    const initials = screen.getByTestId("user-initials");
    expect(initials.textContent).toBe("AD");
    expect(initials.getAttribute("aria-hidden")).toBe("true");
  });

  it("omits the user pill when user login is blank", () => {
    render(<AppHeader user={{ login: "   " }} />);
    expect(screen.queryByTestId("signed-in-user")).toBeNull();
    expect(screen.queryByTestId("user-initials")).toBeNull();
  });

  it("renders Sign out button when onLogout is provided and invokes it on click", () => {
    const onLogout = vi.fn();
    render(<AppHeader user={{ login: "jane-doe" }} onLogout={onLogout} />);
    expect(screen.getByTestId("user-initials").textContent).toBe("JD");
    expect(screen.getByTestId("signed-in-user").textContent).toBe("jane-doe");
    const logoutButton = screen.getByTestId("logout-button");
    expect(logoutButton.getAttribute("type")).toBe("button");
    expect(logoutButton.textContent).toBe("Sign out");
    fireEvent.click(logoutButton);
    expect(onLogout).toHaveBeenCalledTimes(1);
  });

  it("wires ThemeToggle controls inside the header", () => {
    render(<AppHeader />);
    const darkOption = screen.getByTestId("theme-option-dark");
    fireEvent.click(darkOption);
    expect(darkOption.getAttribute("aria-pressed")).toBe("true");
    expect(document.documentElement.dataset.theme).toBe("dark");
  });
});
