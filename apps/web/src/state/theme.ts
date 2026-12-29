export type ThemePreference = "system" | "light" | "dark";
export type ResolvedTheme = "light" | "dark";

export const THEME_STORAGE_KEY = "aac.theme";

export const THEME_COLORS: Record<ResolvedTheme, string> = {
  light: "#0b6b63",
  dark: "#0c171b",
};

const DARK_MEDIA_QUERY = "(prefers-color-scheme: dark)";

let currentPreference: ThemePreference = "system";
const listeners = new Set<() => void>();
let activeCleanup: (() => void) | null = null;

function getStorage(): Storage | null {
  if (typeof window === "undefined") {
    return null;
  }
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

function getDarkMediaQuery(): MediaQueryList | null {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return null;
  }
  try {
    return window.matchMedia(DARK_MEDIA_QUERY) ?? null;
  } catch {
    return null;
  }
}

function notifyListeners(): void {
  for (const listener of listeners) {
    listener();
  }
}

export function isThemePreference(value: unknown): value is ThemePreference {
  return value === "system" || value === "light" || value === "dark";
}

export function readThemePreference(): ThemePreference {
  const storage = getStorage();
  if (!storage) {
    return "system";
  }
  try {
    const raw = storage.getItem(THEME_STORAGE_KEY);
    return isThemePreference(raw) ? raw : "system";
  } catch {
    return "system";
  }
}

export function writeThemePreference(preference: ThemePreference): boolean {
  if (!isThemePreference(preference)) {
    return false;
  }
  const storage = getStorage();
  if (!storage) {
    return false;
  }
  try {
    storage.setItem(THEME_STORAGE_KEY, preference);
    return true;
  } catch {
    return false;
  }
}

export function resolveTheme(preference: ThemePreference): ResolvedTheme {
  if (preference === "light" || preference === "dark") {
    return preference;
  }
  const mediaQuery = getDarkMediaQuery();
  return mediaQuery?.matches ? "dark" : "light";
}

export function applyTheme(preference: ThemePreference): ResolvedTheme {
  const normalized: ThemePreference = isThemePreference(preference) ? preference : "system";
  const resolved = resolveTheme(normalized);

  if (typeof document !== "undefined") {
    if (document.documentElement) {
      document.documentElement.dataset.theme = normalized;
    }
    const themeColorMeta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
    if (themeColorMeta) {
      themeColorMeta.setAttribute("content", THEME_COLORS[resolved]);
    }
  }

  return resolved;
}

export function getThemePreference(): ThemePreference {
  return currentPreference;
}

export function setThemePreference(preference: ThemePreference): ResolvedTheme {
  const normalized: ThemePreference = isThemePreference(preference) ? preference : "system";
  currentPreference = normalized;
  writeThemePreference(normalized);
  const resolved = applyTheme(normalized);
  notifyListeners();
  return resolved;
}

export function subscribeTheme(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function initTheme(): () => void {
  if (activeCleanup) {
    activeCleanup();
    activeCleanup = null;
  }

  const preference = readThemePreference();
  const changed = preference !== currentPreference;
  currentPreference = preference;
  applyTheme(preference);
  if (changed) {
    notifyListeners();
  }

  const mediaQuery = getDarkMediaQuery();
  let removeMediaListener: () => void = () => {};

  if (mediaQuery) {
    const handleChange = (): void => {
      if (currentPreference !== "system") {
        return;
      }
      applyTheme("system");
      notifyListeners();
    };

    if (typeof mediaQuery.addEventListener === "function") {
      mediaQuery.addEventListener("change", handleChange);
      removeMediaListener = () => {
        mediaQuery.removeEventListener("change", handleChange);
      };
    } else if (typeof mediaQuery.addListener === "function") {
      mediaQuery.addListener(handleChange);
      removeMediaListener = () => {
        mediaQuery.removeListener(handleChange);
      };
    }
  }

  let disposed = false;
  const teardown = (): void => {
    if (disposed) {
      return;
    }
    disposed = true;
    removeMediaListener();
    if (activeCleanup === teardown) {
      activeCleanup = null;
    }
  };

  activeCleanup = teardown;
  return teardown;
}
