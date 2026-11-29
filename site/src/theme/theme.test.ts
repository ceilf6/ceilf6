import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_THEME,
  PUBLISHED_THEMES,
  THEME_COOKIE_NAME,
  THEME_META_COLOR,
  THEME_OPTIONS,
  THEME_STORAGE_KEY,
  THEME_SWITCHING_CLASS,
  THEME_SWITCHING_MS,
  getTheme,
  initTheme,
  normalizeTheme,
  readThemeCookie,
  resetThemeStateForTests,
  setTheme,
  subscribeTheme,
} from "./theme";

const INDEX_HTML_PATH = resolve(process.cwd(), "index.html");
const indexHtml = readFileSync(INDEX_HTML_PATH, "utf8");

function ensureThemeMeta(): HTMLMetaElement {
  let meta = document.querySelector('meta[name="theme-color"]') as HTMLMetaElement | null;
  if (!meta) {
    meta = document.createElement("meta");
    meta.setAttribute("name", "theme-color");
    meta.setAttribute("content", "#0b1226");
    document.head.appendChild(meta);
  }
  return meta;
}

function extractHeadInlineScript(html: string): string {
  const headMatch = /<head>([\s\S]*?)<\/head>/i.exec(html);
  expect(headMatch).not.toBeNull();
  const scripts = [...headMatch![1].matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)];
  expect(scripts).toHaveLength(1);
  expect(scripts[0][1].trim()).toBe("");
  return scripts[0][2];
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  resetThemeStateForTests();
  document.querySelector('meta[name="theme-color"]')?.remove();
});

describe("theme 基础设施与首屏防闪契约（Step 05）", () => {
  it("本步仅发布 midnight 与 forest 两套主题，尚未发布的 shore 与异常输入全部回落 midnight", () => {
    expect(PUBLISHED_THEMES).toEqual(["midnight", "forest"]);
    expect(THEME_OPTIONS.map((o) => o.id)).toEqual(["midnight", "forest"]);
    expect(DEFAULT_THEME).toBe("midnight");

    const dirtyInputs: unknown[] = [
      "shore",
      "../../evil",
      "<script>alert(1)</script>",
      "%ZZ",
      "",
      "   ",
      "MIDNIGHT",
      "__proto__",
      "constructor",
      "a".repeat(256),
      null,
      undefined,
      123,
    ];

    for (const bad of dirtyInputs) {
      expect(normalizeTheme(bad), `input=${String(bad)}`).toBe("midnight");
    }
  });

  it("index.html <head> 含 theme-color、按 data-theme 选择的 <style> 及同步防闪内联脚本，且绝不写行内 backgroundColor", () => {
    const headMatch = /<head>([\s\S]*?)<\/head>/i.exec(indexHtml);
    expect(headMatch).not.toBeNull();
    const headHtml = headMatch![1];

    expect(headHtml).toMatch(/<meta\s+name="theme-color"\s+content="#0b1226"\s*\/?>/);

    const styleMatch = /<style>([\s\S]*?)<\/style>/i.exec(headHtml);
    expect(styleMatch).not.toBeNull();
    const headCss = styleMatch![1];
    expect(headCss).toMatch(/html\s*\{\s*background-color:\s*#0b1226\s*\}/);
    expect(headCss).toMatch(/html\[data-theme="forest"\]\s*\{\s*background-color:\s*#07120c\s*\}/);
    expect(headCss).not.toContain("shore");

    const inlineScript = extractHeadInlineScript(indexHtml);
    expect(inlineScript).not.toMatch(/\bimport\b/);
    expect(inlineScript).not.toContain("backgroundColor");
    expect(inlineScript).not.toContain("style.");
  });

  it("首屏内联脚本与 initTheme() 在非法编码/脏 Cookie/空存储下均显式写入 data-theme=midnight，且 Cookie 缺失但 localStorage=forest 时自动回写 Cookie", () => {
    const inlineScript = extractHeadInlineScript(indexHtml);
    const runHeadScript = () => {
      new Function(inlineScript)();
    };

    // 1) 首次访问（无 Cookie、无 localStorage）：显式写 midnight 并回写 Cookie
    const meta = ensureThemeMeta();
    runHeadScript();
    expect(document.documentElement.dataset.theme).toBe("midnight");
    expect(readThemeCookie()).toBe("midnight");
    expect(meta.getAttribute("content")).toBe("#0b1226");
    expect(document.documentElement.style.backgroundColor).toBe("");

    // 2) Cookie 含非法百分号编码 %ZZ、shore（未发布）、路径穿越或脚本注入：均不抛错且显式回落 midnight
    for (const badCookie of ["%ZZ", "shore", "../../evil", "<script>", "x".repeat(300)]) {
      delete document.documentElement.dataset.theme;
      localStorage.removeItem(THEME_STORAGE_KEY);
      document.cookie = `${THEME_COOKIE_NAME}=${badCookie};path=/`;
      runHeadScript();
      expect(document.documentElement.dataset.theme, `cookie=${badCookie}`).toBe("midnight");
      expect(readThemeCookie()).toBe("midnight");
    }

    // 3) Cookie 被清掉但 localStorage 仍是 forest：首屏脚本必须把 Cookie 补写回 forest 并同步 meta
    document.cookie = `${THEME_COOKIE_NAME}=;path=/;max-age=0`;
    delete document.documentElement.dataset.theme;
    localStorage.setItem(THEME_STORAGE_KEY, "forest");
    runHeadScript();
    expect(document.documentElement.dataset.theme).toBe("forest");
    expect(readThemeCookie()).toBe("forest");
    expect(meta.getAttribute("content")).toBe("#07120c");

    // 4) initTheme() 对同一「Cookie 缺失 + localStorage=forest」场景同样补写 Cookie
    document.cookie = `${THEME_COOKIE_NAME}=;path=/;max-age=0`;
    delete document.documentElement.dataset.theme;
    localStorage.setItem(THEME_STORAGE_KEY, "forest");
    expect(initTheme()).toBe("forest");
    expect(document.documentElement.dataset.theme).toBe("forest");
    expect(readThemeCookie()).toBe("forest");
  });

  it("setTheme 同步更新 dataset.theme、localStorage、Cookie、meta[name=theme-color] 并通知订阅者；开启 200ms .theme-switching 且尊重 prefers-reduced-motion", () => {
    vi.useFakeTimers();
    const meta = ensureThemeMeta();
    window.matchMedia = vi.fn().mockImplementation((query: string) => ({
      matches: false,
      media: query,
      addEventListener() {},
      removeEventListener() {},
      addListener() {},
      removeListener() {},
      onchange: null,
      dispatchEvent: () => false,
    }));

    expect(getTheme()).toBe("midnight");
    const observed: string[] = [];
    const unsubscribe = subscribeTheme((next) => observed.push(next));

    setTheme("forest");
    expect(getTheme()).toBe("forest");
    expect(document.documentElement.dataset.theme).toBe("forest");
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe("forest");
    expect(readThemeCookie()).toBe("forest");
    expect(meta.getAttribute("content")).toBe(THEME_META_COLOR.forest);
    expect(observed).toEqual(["forest"]);
    expect(document.documentElement.classList.contains(THEME_SWITCHING_CLASS)).toBe(true);

    vi.advanceTimersByTime(THEME_SWITCHING_MS);
    expect(document.documentElement.classList.contains(THEME_SWITCHING_CLASS)).toBe(false);

    // prefers-reduced-motion: reduce 下切回 midnight 不挂载 .theme-switching
    window.matchMedia = vi.fn().mockImplementation((query: string) => ({
      matches: query === "(prefers-reduced-motion: reduce)",
      media: query,
      addEventListener() {},
      removeEventListener() {},
      addListener() {},
      removeListener() {},
      onchange: null,
      dispatchEvent: () => false,
    }));

    setTheme("midnight");
    expect(document.documentElement.dataset.theme).toBe("midnight");
    expect(meta.getAttribute("content")).toBe(THEME_META_COLOR.midnight);
    expect(document.documentElement.classList.contains(THEME_SWITCHING_CLASS)).toBe(false);
    expect(observed).toEqual(["forest", "midnight"]);

    unsubscribe();
  });
});
