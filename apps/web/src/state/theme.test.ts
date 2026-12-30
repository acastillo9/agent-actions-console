// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  THEME_COLORS,
  THEME_STORAGE_KEY,
  applyTheme,
  getThemePreference,
  initTheme,
  isThemePreference,
  readThemePreference,
  resolveTheme,
  setThemePreference,
  subscribeTheme,
  writeThemePreference,
} from "./theme";

interface MockMediaQueryController {
  mediaQuery: MediaQueryList;
  setMatches: (matches: boolean) => void;
  listenerCount: () => number;
  addEventListenerSpy: ReturnType<typeof vi.fn>;
  removeEventListenerSpy: ReturnType<typeof vi.fn>;
}

function createMockMatchMedia(initialMatches: boolean): MockMediaQueryController {
  let matches = initialMatches;
  const listeners = new Set<(event: MediaQueryListEvent) => void>();

  const addEventListenerSpy = vi.fn(
    (type: string, listener: EventListenerOrEventListenerObject | null) => {
      if (type === "change" && typeof listener === "function") {
        listeners.add(listener as (event: MediaQueryListEvent) => void);
      }
    },
  );

  const removeEventListenerSpy = vi.fn(
    (type: string, listener: EventListenerOrEventListenerObject | null) => {
      if (type === "change" && typeof listener === "function") {
        listeners.delete(listener as (event: MediaQueryListEvent) => void);
      }
    },
  );

  const mediaQuery = {
    media: "(prefers-color-scheme: dark)",
    get matches() {
      return matches;
    },
    onchange: null,
    addEventListener: addEventListenerSpy,
    removeEventListener: removeEventListenerSpy,
    addListener: vi.fn(),
    removeListener: vi.fn(),
    dispatchEvent: vi.fn(() => true),
  } as unknown as MediaQueryList;

  const setMatches = (nextMatches: boolean): void => {
    matches = nextMatches;
    const event = {
      matches: nextMatches,
      media: "(prefers-color-scheme: dark)",
    } as MediaQueryListEvent;
    for (const listener of [...listeners]) {
      listener(event);
    }
  };

  return {
    mediaQuery,
    setMatches,
    listenerCount: () => listeners.size,
    addEventListenerSpy,
    removeEventListenerSpy,
  };
}

function installThemeColorMeta(initialContent = THEME_COLORS.light): HTMLMetaElement {
  document.head.replaceChildren();
  const meta = document.createElement("meta");
  meta.setAttribute("name", "theme-color");
  meta.setAttribute("content", initialContent);
  document.head.appendChild(meta);
  return meta;
}

describe("theme state store", () => {
  const originalMatchMedia = window.matchMedia;
  const originalLocalStorageDescriptor = Object.getOwnPropertyDescriptor(window, "localStorage");
  let cleanupTheme: (() => void) | null = null;

  beforeEach(() => {
    if (originalLocalStorageDescriptor) {
      Object.defineProperty(window, "localStorage", originalLocalStorageDescriptor);
    }
    window.localStorage.clear();
    delete document.documentElement.dataset.theme;
    installThemeColorMeta();
  });

  afterEach(() => {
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

  it("validates ThemePreference values with isThemePreference", () => {
    expect(isThemePreference("system")).toBe(true);
    expect(isThemePreference("light")).toBe(true);
    expect(isThemePreference("dark")).toBe(true);
    expect(isThemePreference("")).toBe(false);
    expect(isThemePreference("solarized")).toBe(false);
    expect(isThemePreference("DARK")).toBe(false);
    expect(isThemePreference(null)).toBe(false);
    expect(isThemePreference(undefined)).toBe(false);
    expect(isThemePreference(42)).toBe(false);
  });

  it("defaults to system with light OS theme-color when storage is empty", () => {
    const mock = createMockMatchMedia(false);
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      writable: true,
      value: vi.fn(() => mock.mediaQuery),
    });

    const meta = installThemeColorMeta("#000000");
    cleanupTheme = initTheme();

    expect(getThemePreference()).toBe("system");
    expect(document.documentElement.dataset.theme).toBe("system");
    expect(meta.getAttribute("content")).toBe("#0b6b63");
  });

  it("defaults to system with dark OS theme-color when storage is empty and OS prefers dark", () => {
    const mock = createMockMatchMedia(true);
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      writable: true,
      value: vi.fn(() => mock.mediaQuery),
    });

    const meta = installThemeColorMeta("#0b6b63");
    cleanupTheme = initTheme();

    expect(getThemePreference()).toBe("system");
    expect(document.documentElement.dataset.theme).toBe("system");
    expect(meta.getAttribute("content")).toBe("#0c171b");
  });

  it("toggles light, dark, and system via setThemePreference, persists, updates DOM, and notifies listeners", () => {
    const mock = createMockMatchMedia(true);
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      writable: true,
      value: vi.fn(() => mock.mediaQuery),
    });

    const meta = installThemeColorMeta();
    cleanupTheme = initTheme();

    const listener = vi.fn();
    const unsubscribe = subscribeTheme(listener);

    expect(setThemePreference("light")).toBe("light");
    expect(getThemePreference()).toBe("light");
    expect(window.localStorage.getItem(THEME_STORAGE_KEY)).toBe("light");
    expect(document.documentElement.dataset.theme).toBe("light");
    expect(meta.getAttribute("content")).toBe(THEME_COLORS.light);
    expect(listener).toHaveBeenCalledTimes(1);

    expect(setThemePreference("dark")).toBe("dark");
    expect(getThemePreference()).toBe("dark");
    expect(window.localStorage.getItem(THEME_STORAGE_KEY)).toBe("dark");
    expect(document.documentElement.dataset.theme).toBe("dark");
    expect(meta.getAttribute("content")).toBe(THEME_COLORS.dark);
    expect(listener).toHaveBeenCalledTimes(2);

    expect(setThemePreference("system")).toBe("dark");
    expect(getThemePreference()).toBe("system");
    expect(window.localStorage.getItem(THEME_STORAGE_KEY)).toBe("system");
    expect(document.documentElement.dataset.theme).toBe("system");
    expect(meta.getAttribute("content")).toBe(THEME_COLORS.dark);
    expect(listener).toHaveBeenCalledTimes(3);

    unsubscribe();
    setThemePreference("light");
    expect(listener).toHaveBeenCalledTimes(3);
  });

  it("restores persisted dark and light preferences in initTheme", () => {
    const mock = createMockMatchMedia(false);
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      writable: true,
      value: vi.fn(() => mock.mediaQuery),
    });

    const meta = installThemeColorMeta();
    window.localStorage.setItem(THEME_STORAGE_KEY, "dark");
    cleanupTheme = initTheme();

    expect(getThemePreference()).toBe("dark");
    expect(document.documentElement.dataset.theme).toBe("dark");
    expect(meta.getAttribute("content")).toBe("#0c171b");

    cleanupTheme();
    window.localStorage.setItem(THEME_STORAGE_KEY, "light");
    cleanupTheme = initTheme();

    expect(getThemePreference()).toBe("light");
    expect(document.documentElement.dataset.theme).toBe("light");
    expect(meta.getAttribute("content")).toBe("#0b6b63");
  });

  it("normalizes corrupted or empty localStorage values to system and never writes them to dataset.theme", () => {
    const mock = createMockMatchMedia(false);
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      writable: true,
      value: vi.fn(() => mock.mediaQuery),
    });

    for (const invalidValue of ["solarized", "", "auto", "DARK"]) {
      window.localStorage.setItem(THEME_STORAGE_KEY, invalidValue);
      expect(readThemePreference()).toBe("system");

      cleanupTheme = initTheme();
      expect(getThemePreference()).toBe("system");
      expect(document.documentElement.dataset.theme).toBe("system");
      expect(document.documentElement.dataset.theme).not.toBe(invalidValue);
      cleanupTheme();
      cleanupTheme = null;
    }

    expect(applyTheme("solarized" as unknown as "system")).toBe("light");
    expect(document.documentElement.dataset.theme).toBe("system");
  });

  it("handles throwing localStorage.getItem and setItem without throwing and still updates memory and DOM", () => {
    const mock = createMockMatchMedia(false);
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      writable: true,
      value: vi.fn(() => mock.mediaQuery),
    });

    const meta = installThemeColorMeta();
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new DOMException("Storage disabled", "SecurityError");
    });
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("Quota exceeded", "QuotaExceededError");
    });

    expect(readThemePreference()).toBe("system");
    expect(writeThemePreference("dark")).toBe(false);

    expect(() => {
      cleanupTheme = initTheme();
    }).not.toThrow();
    expect(getThemePreference()).toBe("system");
    expect(document.documentElement.dataset.theme).toBe("system");
    expect(meta.getAttribute("content")).toBe("#0b6b63");

    const listener = vi.fn();
    const unsubscribe = subscribeTheme(listener);
    expect(setThemePreference("dark")).toBe("dark");
    expect(getThemePreference()).toBe("dark");
    expect(document.documentElement.dataset.theme).toBe("dark");
    expect(meta.getAttribute("content")).toBe("#0c171b");
    expect(listener).toHaveBeenCalledTimes(1);
    unsubscribe();
  });

  it("handles inaccessible window.localStorage getter without throwing", () => {
    const mock = createMockMatchMedia(false);
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      writable: true,
      value: vi.fn(() => mock.mediaQuery),
    });

    Object.defineProperty(window, "localStorage", {
      configurable: true,
      get() {
        throw new DOMException("Access denied", "SecurityError");
      },
    });

    const meta = installThemeColorMeta();
    expect(readThemePreference()).toBe("system");
    expect(writeThemePreference("light")).toBe(false);
    cleanupTheme = initTheme();
    expect(setThemePreference("dark")).toBe("dark");
    expect(getThemePreference()).toBe("dark");
    expect(document.documentElement.dataset.theme).toBe("dark");
    expect(meta.getAttribute("content")).toBe("#0c171b");
  });

  it("defaults resolveTheme('system') to light when window.matchMedia is absent", () => {
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      writable: true,
      value: undefined,
    });

    const meta = installThemeColorMeta("#0c171b");
    expect(resolveTheme("system")).toBe("light");
    expect(resolveTheme("dark")).toBe("dark");
    expect(resolveTheme("light")).toBe("light");

    cleanupTheme = initTheme();
    expect(getThemePreference()).toBe("system");
    expect(document.documentElement.dataset.theme).toBe("system");
    expect(meta.getAttribute("content")).toBe("#0b6b63");
  });

  it("updates theme-color and notifies subscribers on OS change only in system mode, and removes listener on cleanup", () => {
    const mock = createMockMatchMedia(false);
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      writable: true,
      value: vi.fn(() => mock.mediaQuery),
    });

    const meta = installThemeColorMeta();
    cleanupTheme = initTheme();
    expect(mock.listenerCount()).toBe(1);

    const listener = vi.fn();
    const unsubscribe = subscribeTheme(listener);

    mock.setMatches(true);
    expect(meta.getAttribute("content")).toBe("#0c171b");
    expect(listener).toHaveBeenCalledTimes(1);

    mock.setMatches(false);
    expect(meta.getAttribute("content")).toBe("#0b6b63");
    expect(listener).toHaveBeenCalledTimes(2);

    // Explicit light ignores OS dark transitions
    setThemePreference("light");
    listener.mockClear();
    mock.setMatches(true);
    expect(meta.getAttribute("content")).toBe("#0b6b63");
    expect(listener).not.toHaveBeenCalled();

    // Explicit dark ignores OS light transitions
    setThemePreference("dark");
    listener.mockClear();
    mock.setMatches(false);
    expect(meta.getAttribute("content")).toBe("#0c171b");
    expect(listener).not.toHaveBeenCalled();

    // Switching back to system resumes listening
    setThemePreference("system");
    listener.mockClear();
    mock.setMatches(true);
    expect(meta.getAttribute("content")).toBe("#0c171b");
    expect(listener).toHaveBeenCalledTimes(1);

    // Cleanup removes matchMedia listener
    cleanupTheme();
    cleanupTheme = null;
    expect(mock.listenerCount()).toBe(0);

    listener.mockClear();
    mock.setMatches(false);
    expect(meta.getAttribute("content")).toBe("#0c171b");
    expect(listener).not.toHaveBeenCalled();

    unsubscribe();
  });

  it("tears down any prior matchMedia listener on repeated initTheme calls to avoid leaking listeners", () => {
    const mock = createMockMatchMedia(false);
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      writable: true,
      value: vi.fn(() => mock.mediaQuery),
    });

    const firstCleanup = initTheme();
    expect(mock.listenerCount()).toBe(1);

    const secondCleanup = initTheme();
    expect(mock.listenerCount()).toBe(1);
    expect(mock.removeEventListenerSpy).toHaveBeenCalledTimes(1);

    const listener = vi.fn();
    const unsubscribe = subscribeTheme(listener);
    mock.setMatches(true);
    expect(listener).toHaveBeenCalledTimes(1);

    // Calling stale firstCleanup must not remove the second listener
    firstCleanup();
    expect(mock.listenerCount()).toBe(1);

    secondCleanup();
    expect(mock.listenerCount()).toBe(0);
    unsubscribe();
  });
});
