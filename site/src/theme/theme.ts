import { useSyncExternalStore } from "react";

export const PUBLISHED_THEMES = ["midnight", "forest", "shore"] as const;
export type ThemeId = (typeof PUBLISHED_THEMES)[number];

export const CSS_BASE_THEME: ThemeId = "midnight";
export const DEFAULT_THEME: ThemeId = "shore";
export const THEME_STORAGE_KEY = "wjh-theme";
export const THEME_COOKIE_NAME = "wjh_theme";
export const THEME_SWITCHING_CLASS = "theme-switching";
export const THEME_SWITCHING_MS = 200;

export interface ThemeOption {
  readonly id: ThemeId;
  readonly label: string;
  readonly metaColor: string;
}

export const THEME_META_COLOR: Readonly<Record<ThemeId, string>> = {
  midnight: "#0b1226",
  forest: "#07120c",
  shore: "#f7f0e1",
};

export const THEME_FAVICON_HREF: Readonly<Record<ThemeId, string>> = {
  shore: "/favicon-shore.svg",
  forest: "/favicon-forest.svg",
  midnight: "/favicon-midnight.svg",
};

export const THEME_OPTIONS: readonly ThemeOption[] = [
  { id: "shore", label: "海滩", metaColor: THEME_META_COLOR.shore },
  { id: "forest", label: "森林", metaColor: THEME_META_COLOR.forest },
  { id: "midnight", label: "星夜", metaColor: THEME_META_COLOR.midnight },
];

const PUBLISHED_THEME_SET: ReadonlySet<string> = new Set(PUBLISHED_THEMES);
const THEME_COOKIE_RE = new RegExp(`(?:^|;\\s*)${THEME_COOKIE_NAME}=([^;]*)`);

export function isPublishedTheme(value: unknown): value is ThemeId {
  return typeof value === "string" && PUBLISHED_THEME_SET.has(value);
}

export function normalizeTheme(value: unknown): ThemeId {
  return isPublishedTheme(value) ? value : DEFAULT_THEME;
}

export function readThemeCookie(cookieSource?: string): string {
  const raw =
    cookieSource ?? (typeof document !== "undefined" ? document.cookie : "");
  if (!raw) return "";
  const match = raw.match(THEME_COOKIE_RE);
  if (!match) return "";
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return match[1];
  }
}

export function writeThemeCookie(theme: ThemeId): void {
  if (typeof document === "undefined") return;
  try {
    document.cookie = `${THEME_COOKIE_NAME}=${theme};path=/;max-age=31536000;samesite=lax`;
  } catch {
    // 隐私沙箱或禁用 Cookie 时静默降级
  }
}

export function syncMetaThemeColor(theme: ThemeId): void {
  if (typeof document === "undefined") return;
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) {
    meta.setAttribute("content", THEME_META_COLOR[theme]);
  }
}

export function getThemeFaviconHref(theme: ThemeId): string {
  return THEME_FAVICON_HREF[theme];
}

export function syncFavicon(theme: ThemeId): void {
  if (typeof document === "undefined") return;
  const nextHref = getThemeFaviconHref(theme);
  const existing = document.getElementById("favicon");
  if (
    existing &&
    existing.tagName.toLowerCase() === "link" &&
    existing.getAttribute("href") === nextHref &&
    existing.getAttribute("sizes") === "any" &&
    existing.getAttribute("type") === "image/svg+xml"
  ) {
    return;
  }
  const replacement = document.createElement("link");
  replacement.rel = "icon";
  replacement.id = "favicon";
  replacement.type = "image/svg+xml";
  replacement.setAttribute("sizes", "any");
  replacement.setAttribute("href", nextHref);
  if (existing) {
    existing.replaceWith(replacement);
  } else if (document.head) {
    document.head.appendChild(replacement);
  }
}

function prefersReducedMotion(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

type ThemeListener = (theme: ThemeId) => void;

const listeners = new Set<ThemeListener>();
let currentTheme: ThemeId = DEFAULT_THEME;
let switchingTimer: ReturnType<typeof setTimeout> | null = null;

function clearSwitchingTimer(): void {
  if (switchingTimer !== null) {
    clearTimeout(switchingTimer);
    switchingTimer = null;
  }
}

/**
 * 同步解析并回写首屏/环境主题状态（与 index.html <head> 内联脚本遵循同一套优先级与回写契约）：
 * 1) Cookie `wjh_theme` 命中已发布白名单时直接采用；
 * 2) 否则读取 `localStorage` `wjh-theme`（再回退已有合法 `data-theme` 或默认 `shore`），并把合法值补写回 Cookie；
 * 3) 始终显式写入 `document.documentElement.dataset.theme` 并同步 `<meta name="theme-color">`。
 */
export function initTheme(): ThemeId {
  if (typeof document === "undefined") {
    currentTheme = DEFAULT_THEME;
    return currentTheme;
  }

  let candidate = "";
  try {
    candidate = readThemeCookie();
  } catch {
    candidate = "";
  }

  let resolved: ThemeId;
  if (isPublishedTheme(candidate)) {
    resolved = candidate;
  } else {
    let fromStorage = "";
    try {
      fromStorage =
        typeof window !== "undefined" && window.localStorage
          ? window.localStorage.getItem(THEME_STORAGE_KEY) || ""
          : "";
    } catch {
      fromStorage = "";
    }
    if (isPublishedTheme(fromStorage)) {
      resolved = fromStorage;
    } else if (isPublishedTheme(document.documentElement.dataset.theme)) {
      resolved = document.documentElement.dataset.theme;
    } else {
      resolved = DEFAULT_THEME;
    }
    writeThemeCookie(resolved);
  }

  document.documentElement.dataset.theme = resolved;
  syncMetaThemeColor(resolved);
  syncFavicon(resolved);
  currentTheme = resolved;
  return resolved;
}

export function getTheme(): ThemeId {
  if (typeof document === "undefined") return currentTheme;
  const domTheme = document.documentElement.dataset.theme;
  if (isPublishedTheme(domTheme)) {
    currentTheme = domTheme;
    return domTheme;
  }
  return initTheme();
}

export function setTheme(next: unknown): ThemeId {
  const resolved = normalizeTheme(next);
  const prev = getTheme();

  if (typeof document !== "undefined") {
    const root = document.documentElement;
    if (resolved !== prev) {
      clearSwitchingTimer();
      if (!prefersReducedMotion()) {
        root.classList.add(THEME_SWITCHING_CLASS);
        switchingTimer = setTimeout(() => {
          switchingTimer = null;
          root.classList.remove(THEME_SWITCHING_CLASS);
        }, THEME_SWITCHING_MS);
      } else {
        root.classList.remove(THEME_SWITCHING_CLASS);
      }
    }
    root.dataset.theme = resolved;
    syncMetaThemeColor(resolved);
    syncFavicon(resolved);
  }

  try {
    if (typeof window !== "undefined" && window.localStorage) {
      window.localStorage.setItem(THEME_STORAGE_KEY, resolved);
    }
  } catch {
    // 忽略存储配额或隐私模式异常
  }
  writeThemeCookie(resolved);

  currentTheme = resolved;
  if (resolved !== prev) {
    for (const listener of listeners) {
      listener(resolved);
    }
  }
  return resolved;
}

export function subscribeTheme(listener: ThemeListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function subscribeForReact(onStoreChange: () => void): () => void {
  return subscribeTheme(() => {
    onStoreChange();
  });
}

// 生产环境为纯客户端 createRoot()；在 jsdom 单测调用 renderToStaticMarkup() 时有意回读已设的 dataset.theme，无 DOM 时回落 DEFAULT_THEME。
function getServerSnapshot(): ThemeId {
  if (
    typeof document !== "undefined" &&
    isPublishedTheme(document.documentElement.dataset.theme)
  ) {
    return document.documentElement.dataset.theme;
  }
  return DEFAULT_THEME;
}

export function useTheme(): {
  theme: ThemeId;
  setTheme: (next: ThemeId) => ThemeId;
} {
  const theme = useSyncExternalStore(subscribeForReact, getTheme, getServerSnapshot);
  return { theme, setTheme };
}

export function resetThemeStateForTests(): void {
  clearSwitchingTimer();
  currentTheme = DEFAULT_THEME;
  if (typeof document !== "undefined") {
    document.documentElement.classList.remove(THEME_SWITCHING_CLASS);
    delete document.documentElement.dataset.theme;
    document.cookie = `${THEME_COOKIE_NAME}=;path=/;max-age=0;samesite=lax`;
  }
  try {
    if (typeof window !== "undefined" && window.localStorage) {
      window.localStorage.removeItem(THEME_STORAGE_KEY);
    }
  } catch {
    // ignore
  }
}
