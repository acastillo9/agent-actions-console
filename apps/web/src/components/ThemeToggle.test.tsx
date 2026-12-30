// @vitest-environment jsdom
import { cleanup, createEvent, fireEvent, render, screen } from "@testing-library/react";
import type { ComponentType } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { THEME_COLORS, THEME_STORAGE_KEY, initTheme } from "../state/theme";
import {
  AlertTriangle,
  ArrowLeft,
  BrandMark,
  Check,
  CheckCircle,
  ChevronDown,
  ChevronRight,
  Clock,
  Copy,
  Cpu,
  ExternalLink,
  Eye,
  EyeOff,
  GitBranch,
  GitCommit,
  GitPullRequest,
  Github,
  Lock,
  Monitor,
  Moon,
  Pause,
  Play,
  Plus,
  RefreshCw,
  Search,
  ShieldCheck,
  Square,
  Sun,
  Terminal,
  Ticket,
  XCircle,
  type IconProps,
} from "./Icons";
import { ThemeToggle } from "./ThemeToggle";

const ALL_ICONS: ReadonlyArray<readonly [string, ComponentType<IconProps>]> = [
  ["GitBranch", GitBranch],
  ["GitCommit", GitCommit],
  ["GitPullRequest", GitPullRequest],
  ["Terminal", Terminal],
  ["Play", Play],
  ["Square", Square],
  ["Pause", Pause],
  ["ShieldCheck", ShieldCheck],
  ["CheckCircle", CheckCircle],
  ["AlertTriangle", AlertTriangle],
  ["XCircle", XCircle],
  ["Clock", Clock],
  ["Copy", Copy],
  ["Check", Check],
  ["Sun", Sun],
  ["Moon", Moon],
  ["Monitor", Monitor],
  ["ChevronDown", ChevronDown],
  ["ChevronRight", ChevronRight],
  ["Search", Search],
  ["ExternalLink", ExternalLink],
  ["RefreshCw", RefreshCw],
  ["Plus", Plus],
  ["ArrowLeft", ArrowLeft],
  ["Cpu", Cpu],
  ["Ticket", Ticket],
  ["Lock", Lock],
  ["Eye", Eye],
  ["EyeOff", EyeOff],
  ["Github", Github],
];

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

function installThemeColorMeta(initialContent = THEME_COLORS.light): HTMLMetaElement {
  document.head.replaceChildren();
  const meta = document.createElement("meta");
  meta.setAttribute("name", "theme-color");
  meta.setAttribute("content", initialContent);
  document.head.appendChild(meta);
  return meta;
}

describe("ThemeToggle", () => {
  const originalMatchMedia = window.matchMedia;
  const originalLocalStorageDescriptor = Object.getOwnPropertyDescriptor(window, "localStorage");
  let cleanupTheme: (() => void) | null = null;

  beforeEach(() => {
    if (originalLocalStorageDescriptor) {
      Object.defineProperty(window, "localStorage", originalLocalStorageDescriptor);
    }
    window.localStorage.clear();
    delete document.documentElement.dataset.theme;
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      writable: true,
      value: vi.fn(() => createMockMatchMedia(false)),
    });
    installThemeColorMeta();
  });

  afterEach(() => {
    cleanup();
    if (cleanupTheme) {
      cleanupTheme();
      cleanupTheme = null;
    }
    if (originalLocalStorageDescriptor) {
      Object.defineProperty(window, "localStorage", originalLocalStorageDescriptor);
    }
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      writable: true,
      value: originalMatchMedia,
    });
    vi.restoreAllMocks();
  });

  it("renders defaulting to system with accessible labels and aria-pressed states", () => {
    cleanupTheme = initTheme();
    render(<ThemeToggle className="custom-toggle" />);

    const group = screen.getByTestId("theme-toggle");
    expect(group.getAttribute("role")).toBe("group");
    expect(group.getAttribute("aria-label")).toBe("Theme preference");
    expect(group.classList.contains("theme-toggle")).toBe(true);
    expect(group.classList.contains("custom-toggle")).toBe(true);

    const systemButton = screen.getByTestId("theme-option-system");
    const lightButton = screen.getByTestId("theme-option-light");
    const darkButton = screen.getByTestId("theme-option-dark");

    expect(systemButton.getAttribute("aria-label")).toBe("System theme");
    expect(lightButton.getAttribute("aria-label")).toBe("Light theme");
    expect(darkButton.getAttribute("aria-label")).toBe("Dark theme");

    expect(systemButton.getAttribute("aria-pressed")).toBe("true");
    expect(lightButton.getAttribute("aria-pressed")).toBe("false");
    expect(darkButton.getAttribute("aria-pressed")).toBe("false");

    expect(systemButton.classList.contains("theme-toggle-button-active")).toBe(true);
    expect(lightButton.classList.contains("theme-toggle-button-active")).toBe(false);
    expect(darkButton.classList.contains("theme-toggle-button-active")).toBe(false);
  });

  it("clicking Light, Dark, and System updates aria-pressed, dataset.theme, localStorage, and theme-color", () => {
    const meta = installThemeColorMeta();
    cleanupTheme = initTheme();
    render(<ThemeToggle />);

    const systemButton = screen.getByTestId("theme-option-system");
    const lightButton = screen.getByTestId("theme-option-light");
    const darkButton = screen.getByTestId("theme-option-dark");

    fireEvent.click(lightButton);
    expect(lightButton.getAttribute("aria-pressed")).toBe("true");
    expect(systemButton.getAttribute("aria-pressed")).toBe("false");
    expect(darkButton.getAttribute("aria-pressed")).toBe("false");
    expect(lightButton.classList.contains("theme-toggle-button-active")).toBe(true);
    expect(document.documentElement.dataset.theme).toBe("light");
    expect(window.localStorage.getItem(THEME_STORAGE_KEY)).toBe("light");
    expect(meta.getAttribute("content")).toBe(THEME_COLORS.light);

    fireEvent.click(darkButton);
    expect(darkButton.getAttribute("aria-pressed")).toBe("true");
    expect(lightButton.getAttribute("aria-pressed")).toBe("false");
    expect(systemButton.getAttribute("aria-pressed")).toBe("false");
    expect(darkButton.classList.contains("theme-toggle-button-active")).toBe(true);
    expect(document.documentElement.dataset.theme).toBe("dark");
    expect(window.localStorage.getItem(THEME_STORAGE_KEY)).toBe("dark");
    expect(meta.getAttribute("content")).toBe(THEME_COLORS.dark);

    fireEvent.click(systemButton);
    expect(systemButton.getAttribute("aria-pressed")).toBe("true");
    expect(lightButton.getAttribute("aria-pressed")).toBe("false");
    expect(darkButton.getAttribute("aria-pressed")).toBe("false");
    expect(systemButton.classList.contains("theme-toggle-button-active")).toBe(true);
    expect(document.documentElement.dataset.theme).toBe("system");
    expect(window.localStorage.getItem(THEME_STORAGE_KEY)).toBe("system");
    expect(meta.getAttribute("content")).toBe(THEME_COLORS.light);
  });

  it("reflects persisted preference from localStorage on mount after initTheme()", () => {
    const meta = installThemeColorMeta();
    window.localStorage.setItem(THEME_STORAGE_KEY, "dark");
    cleanupTheme = initTheme();

    render(<ThemeToggle />);

    expect(screen.getByTestId("theme-option-dark").getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByTestId("theme-option-system").getAttribute("aria-pressed")).toBe("false");
    expect(screen.getByTestId("theme-option-light").getAttribute("aria-pressed")).toBe("false");
    expect(document.documentElement.dataset.theme).toBe("dark");
    expect(meta.getAttribute("content")).toBe(THEME_COLORS.dark);
  });

  it("supports keyboard navigation with ArrowRight, ArrowLeft, Home, and End", () => {
    cleanupTheme = initTheme();
    render(<ThemeToggle />);

    const systemButton = screen.getByTestId("theme-option-system");
    const lightButton = screen.getByTestId("theme-option-light");
    const darkButton = screen.getByTestId("theme-option-dark");

    systemButton.focus();
    expect(document.activeElement).toBe(systemButton);

    // ArrowRight: System -> Light
    fireEvent.keyDown(systemButton, { key: "ArrowRight" });
    expect(document.activeElement).toBe(lightButton);
    expect(lightButton.getAttribute("aria-pressed")).toBe("true");
    expect(document.documentElement.dataset.theme).toBe("light");

    // ArrowRight: Light -> Dark
    fireEvent.keyDown(lightButton, { key: "ArrowRight" });
    expect(document.activeElement).toBe(darkButton);
    expect(darkButton.getAttribute("aria-pressed")).toBe("true");
    expect(document.documentElement.dataset.theme).toBe("dark");

    // ArrowRight wraps: Dark -> System
    fireEvent.keyDown(darkButton, { key: "ArrowRight" });
    expect(document.activeElement).toBe(systemButton);
    expect(systemButton.getAttribute("aria-pressed")).toBe("true");
    expect(document.documentElement.dataset.theme).toBe("system");

    // ArrowLeft wraps: System -> Dark
    fireEvent.keyDown(systemButton, { key: "ArrowLeft" });
    expect(document.activeElement).toBe(darkButton);
    expect(darkButton.getAttribute("aria-pressed")).toBe("true");
    expect(document.documentElement.dataset.theme).toBe("dark");

    // Home selects System
    fireEvent.keyDown(darkButton, { key: "Home" });
    expect(document.activeElement).toBe(systemButton);
    expect(systemButton.getAttribute("aria-pressed")).toBe("true");
    expect(document.documentElement.dataset.theme).toBe("system");

    // End selects Dark
    fireEvent.keyDown(systemButton, { key: "End" });
    expect(document.activeElement).toBe(darkButton);
    expect(darkButton.getAttribute("aria-pressed")).toBe("true");
    expect(document.documentElement.dataset.theme).toBe("dark");
  });

  it("ignores modified ArrowRight, ArrowLeft, Home, and End shortcuts", () => {
    cleanupTheme = initTheme();
    render(<ThemeToggle />);

    const lightButton = screen.getByTestId("theme-option-light");
    fireEvent.click(lightButton);
    lightButton.focus();

    expect(document.activeElement).toBe(lightButton);
    expect(lightButton.getAttribute("aria-pressed")).toBe("true");
    expect(document.documentElement.dataset.theme).toBe("light");

    const keys = ["ArrowRight", "ArrowLeft", "Home", "End"] as const;
    const modifiers = [
      { altKey: true },
      { metaKey: true },
      { ctrlKey: true },
    ] as const;

    for (const key of keys) {
      for (const modifier of modifiers) {
        const event = createEvent.keyDown(lightButton, { key, ...modifier });
        const preventDefaultSpy = vi.spyOn(event, "preventDefault");
        fireEvent(lightButton, event);

        expect(preventDefaultSpy).not.toHaveBeenCalled();
        expect(event.defaultPrevented).toBe(false);
        expect(document.activeElement).toBe(lightButton);
        expect(lightButton.getAttribute("aria-pressed")).toBe("true");
        expect(document.documentElement.dataset.theme).toBe("light");
        expect(window.localStorage.getItem(THEME_STORAGE_KEY)).toBe("light");
      }
    }
  });

  it("handles unavailable/throwing localStorage cleanly without throwing", () => {
    const meta = installThemeColorMeta();
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new DOMException("Storage disabled", "SecurityError");
    });
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("Storage disabled", "QuotaExceededError");
    });

    expect(() => {
      cleanupTheme = initTheme();
      render(<ThemeToggle />);
    }).not.toThrow();

    const systemButton = screen.getByTestId("theme-option-system");
    const lightButton = screen.getByTestId("theme-option-light");
    const darkButton = screen.getByTestId("theme-option-dark");

    expect(systemButton.getAttribute("aria-pressed")).toBe("true");
    expect(document.documentElement.dataset.theme).toBe("system");

    expect(() => fireEvent.click(darkButton)).not.toThrow();
    expect(darkButton.getAttribute("aria-pressed")).toBe("true");
    expect(document.documentElement.dataset.theme).toBe("dark");
    expect(meta.getAttribute("content")).toBe(THEME_COLORS.dark);

    expect(() => fireEvent.click(lightButton)).not.toThrow();
    expect(lightButton.getAttribute("aria-pressed")).toBe("true");
    expect(document.documentElement.dataset.theme).toBe("light");
    expect(meta.getAttribute("content")).toBe(THEME_COLORS.light);
  });

  it("renders inline SVG BrandMark (with unique gradient IDs) and all 30 icons with zero <img> or external URLs", () => {
    expect(ALL_ICONS).toHaveLength(30);

    const { container } = render(
      <div>
        <div data-testid="brand-first">
          <BrandMark size={32} title="Agent Actions Console" />
        </div>
        <div data-testid="brand-second">
          <BrandMark size={24} />
        </div>
        <div data-testid="icon-gallery">
          {ALL_ICONS.map(([name, Icon]) => (
            <span key={name} data-testid={`icon-${name}`}>
              <Icon />
            </span>
          ))}
        </div>
      </div>,
    );

    // Zero <img> elements anywhere
    expect(container.querySelectorAll("img")).toHaveLength(0);

    // Zero http:// or https:// external URLs anywhere in rendered DOM attributes, HTML, or text
    expect(container.outerHTML).not.toMatch(/https?:\/\//i);
    for (const element of container.querySelectorAll("*")) {
      for (const attr of Array.from(element.attributes)) {
        expect(attr.value).not.toMatch(/https?:\/\//i);
      }
    }

    // Verify all 30 icons have expected inline SVG defaults
    for (const [name] of ALL_ICONS) {
      const wrapper = screen.getByTestId(`icon-${name}`);
      const svg = wrapper.querySelector("svg");
      expect(svg, `Icon ${name} should render an <svg>`).not.toBeNull();
      expect(svg?.getAttribute("aria-hidden")).toBe("true");
      expect(svg?.getAttribute("width")).toBe("16");
      expect(svg?.getAttribute("height")).toBe("16");
      expect(svg?.getAttribute("stroke-width")).toBe("1.75");
      expect(svg?.getAttribute("fill")).toBe("none");
      expect(svg?.getAttribute("stroke")).toBe("currentColor");
      expect(svg?.getAttribute("stroke-linecap")).toBe("round");
      expect(svg?.getAttribute("stroke-linejoin")).toBe("round");
      expect(svg?.getAttribute("viewBox")).toBe("0 0 24 24");
      expect(svg?.getAttribute("focusable")).toBe("false");
    }

    // Verify two BrandMark instances use distinct linearGradient IDs
    const firstSvg = screen.getByTestId("brand-first").querySelector("svg");
    const secondSvg = screen.getByTestId("brand-second").querySelector("svg");
    expect(firstSvg).not.toBeNull();
    expect(secondSvg).not.toBeNull();
    expect(firstSvg?.getAttribute("viewBox")).toBe("0 0 96 96");
    expect(secondSvg?.getAttribute("viewBox")).toBe("0 0 96 96");
    expect(firstSvg?.getAttribute("role")).toBe("img");
    expect(secondSvg?.getAttribute("aria-hidden")).toBe("true");

    const firstGradients = Array.from(firstSvg?.querySelectorAll("linearGradient") ?? []).map(
      (node) => node.getAttribute("id"),
    );
    const secondGradients = Array.from(secondSvg?.querySelectorAll("linearGradient") ?? []).map(
      (node) => node.getAttribute("id"),
    );

    expect(firstGradients).toHaveLength(2);
    expect(secondGradients).toHaveLength(2);
    expect(firstGradients.every((id) => typeof id === "string" && id.length > 0)).toBe(true);
    expect(secondGradients.every((id) => typeof id === "string" && id.length > 0)).toBe(true);

    const uniqueGradientIds = new Set([...firstGradients, ...secondGradients]);
    expect(uniqueGradientIds.size).toBe(4);

    // Ensure each BrandMark references its own scoped gradient IDs
    const [firstBg, firstAccent] = firstGradients;
    const [secondBg, secondAccent] = secondGradients;
    expect(firstSvg?.outerHTML).toContain(`url(#${firstBg})`);
    expect(firstSvg?.outerHTML).toContain(`url(#${firstAccent})`);
    expect(secondSvg?.outerHTML).toContain(`url(#${secondBg})`);
    expect(secondSvg?.outerHTML).toContain(`url(#${secondAccent})`);
  });
});
