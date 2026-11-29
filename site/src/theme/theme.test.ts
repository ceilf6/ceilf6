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

describe("theme 基础设施与首屏防闪契约（三套主题完整版）", () => {
  it("完整发布 midnight、forest、shore 三套主题，未知主题与原型链/脏输入全部回落 midnight", () => {
    expect(PUBLISHED_THEMES).toEqual(["midnight", "forest", "shore"]);
    expect(THEME_OPTIONS.map((o) => o.id)).toEqual(["midnight", "forest", "shore"]);
    expect(THEME_OPTIONS.map((o) => o.label)).toEqual(["午夜蓝", "森林", "沙滩海洋"]);
    expect(DEFAULT_THEME).toBe("midnight");

    const dirtyInputs: unknown[] = [
      "solarized",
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

  it("index.html <head> 含 theme-color、按 data-theme 选择的 <style>（含 forest 与 shore）及同步防闪内联脚本，且绝不写行内 backgroundColor", () => {
    const headMatch = /<head>([\s\S]*?)<\/head>/i.exec(indexHtml);
    expect(headMatch).not.toBeNull();
    const headHtml = headMatch![1];

    expect(headHtml).toMatch(/<meta\s+name="theme-color"\s+content="#0b1226"\s*\/?>/);

    const styleMatch = /<style>([\s\S]*?)<\/style>/i.exec(headHtml);
    expect(styleMatch).not.toBeNull();
    const headCss = styleMatch![1];
    expect(headCss).toMatch(/html\s*\{\s*background-color:\s*#0b1226\s*\}/);
    expect(headCss).toMatch(/html\[data-theme="forest"\]\s*\{\s*background-color:\s*#07120c\s*\}/);
    expect(headCss).toMatch(/html\[data-theme="shore"\]\s*\{\s*background-color:\s*#f7f0e1\s*\}/);

    const inlineScript = extractHeadInlineScript(indexHtml);
    expect(inlineScript).not.toMatch(/\bimport\b/);
    expect(inlineScript).not.toContain("backgroundColor");
    expect(inlineScript).not.toContain("style.");
  });

  it("首屏内联脚本与 initTheme() 在非法编码/脏 Cookie/空存储下均显式写入 data-theme=midnight，遵循合法 Cookie 优先于 localStorage 的优先级并自动补写缺失 Cookie", () => {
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

    // 2) Cookie 含原型链属性名（__proto__/constructor/toString）、非法百分号编码 %ZZ、未知主题、路径穿越或脚本注入：均不抛错且显式回落 midnight 与默认 theme-color
    for (const badCookie of [
      "__proto__",
      "constructor",
      "toString",
      "valueOf",
      "hasOwnProperty",
      "%ZZ",
      "solarized",
      "../../evil",
      "<script>",
      "x".repeat(300),
    ]) {
      delete document.documentElement.dataset.theme;
      window.localStorage.removeItem(THEME_STORAGE_KEY);
      meta.setAttribute("content", "#ffffff");
      document.cookie = `${THEME_COOKIE_NAME}=${badCookie};path=/`;
      runHeadScript();
      expect(document.documentElement.dataset.theme, `cookie=${badCookie}`).toBe("midnight");
      expect(readThemeCookie(), `cookie=${badCookie}`).toBe("midnight");
      expect(meta.getAttribute("content"), `cookie=${badCookie}`).toBe("#0b1226");
    }

    // 2b) localStorage 含原型链属性名或未知主题：同样回落 midnight 与默认 theme-color
    for (const badStorage of [
      "__proto__",
      "constructor",
      "toString",
      "solarized",
      "<script>",
    ]) {
      document.cookie = `${THEME_COOKIE_NAME}=;path=/;max-age=0`;
      delete document.documentElement.dataset.theme;
      meta.setAttribute("content", "#ffffff");
      window.localStorage.setItem(THEME_STORAGE_KEY, badStorage);
      runHeadScript();
      expect(document.documentElement.dataset.theme, `storage=${badStorage}`).toBe("midnight");
      expect(readThemeCookie(), `storage=${badStorage}`).toBe("midnight");
      expect(meta.getAttribute("content"), `storage=${badStorage}`).toBe("#0b1226");
    }

    // 2c) Cookie 为 __proto__ 但 localStorage 为合法 shore：必须拒绝原型属性名并回退到 localStorage=shore、补写 Cookie
    document.cookie = `${THEME_COOKIE_NAME}=__proto__;path=/`;
    delete document.documentElement.dataset.theme;
    window.localStorage.setItem(THEME_STORAGE_KEY, "shore");
    runHeadScript();
    expect(document.documentElement.dataset.theme).toBe("shore");
    expect(readThemeCookie()).toBe("shore");
    expect(meta.getAttribute("content")).toBe("#f7f0e1");

    // 2d) 双向合法冲突时始终以 Cookie 为准（兼容 %66orest 百分号编码）
    document.cookie = `${THEME_COOKIE_NAME}=%66orest;path=/`;
    window.localStorage.setItem(THEME_STORAGE_KEY, "shore");
    runHeadScript();
    expect(document.documentElement.dataset.theme).toBe("forest");
    expect(meta.getAttribute("content")).toBe("#07120c");

    document.cookie = `${THEME_COOKIE_NAME}=shore;path=/`;
    window.localStorage.setItem(THEME_STORAGE_KEY, "forest");
    expect(initTheme()).toBe("shore");
    expect(meta.getAttribute("content")).toBe("#f7f0e1");

    // 3) Cookie 被清掉但 localStorage 仍是 shore：首屏脚本必须把 Cookie 补写回 shore 并同步 meta
    document.cookie = `${THEME_COOKIE_NAME}=;path=/;max-age=0`;
    delete document.documentElement.dataset.theme;
    window.localStorage.setItem(THEME_STORAGE_KEY, "shore");
    runHeadScript();
    expect(document.documentElement.dataset.theme).toBe("shore");
    expect(readThemeCookie()).toBe("shore");
    expect(meta.getAttribute("content")).toBe("#f7f0e1");

    // 4) initTheme() 对同一「Cookie 缺失 + localStorage=forest」场景同样补写 Cookie；getTheme() 纯读取上一次 currentTheme 而不提前读存储或写 Cookie
    document.cookie = `${THEME_COOKIE_NAME}=;path=/;max-age=0`;
    delete document.documentElement.dataset.theme;
    window.localStorage.setItem(THEME_STORAGE_KEY, "forest");
    expect(getTheme()).toBe("shore");
    expect(readThemeCookie()).toBe("");
    expect(initTheme()).toBe("forest");
    expect(document.documentElement.dataset.theme).toBe("forest");
    expect(readThemeCookie()).toBe("forest");
  });

  it("跨源一致性守卫：theme.ts、index.html、Django context_processors.py + settings.py、tokens.css 与 account/base.html 全部同步", () => {
    const contextPy = readFileSync(
      resolve(process.cwd(), "server/accounts/context_processors.py"),
      "utf8",
    );
    const settingsPy = readFileSync(
      resolve(process.cwd(), "server/config/settings.py"),
      "utf8",
    );
    expect(settingsPy).toContain('"accounts.context_processors.site_theme"');
    const tokensCss = readFileSync(
      resolve(process.cwd(), "src/styles/tokens.css"),
      "utf8",
    );
    const accountBaseHtml = readFileSync(
      resolve(process.cwd(), "server/templates/account/base.html"),
      "utf8",
    );

    // 1) Python context_processors.py 常量比对
    const pyCookie = /THEME_COOKIE_NAME\s*=\s*"([^"]+)"/.exec(contextPy);
    const pyDefault = /DEFAULT_SITE_THEME\s*=\s*"([^"]+)"/.exec(contextPy);
    const pyPublishedMatch = /PUBLISHED_SITE_THEMES[^=]*=\s*frozenset\(\{([^}]+)\}\)/.exec(
      contextPy,
    );
    expect(pyCookie?.[1]).toBe(THEME_COOKIE_NAME);
    expect(pyDefault?.[1]).toBe(DEFAULT_THEME);
    expect(pyPublishedMatch).not.toBeNull();
    const pyThemes = [...pyPublishedMatch![1].matchAll(/"([a-z0-9-]+)"/g)]
      .map((m) => m[1])
      .sort();
    expect(pyThemes).toEqual([...PUBLISHED_THEMES].sort());

    // 2) index.html <script> ok 白名单、mmeta 颜色表与 <style> 底色规则比对
    const inlineScript = extractHeadInlineScript(indexHtml);
    const okMatch = /var\s+ok\s*=\s*\{([^}]+)\}/.exec(inlineScript);
    const mmetaMatch = /var\s+mmeta\s*=\s*\{([^}]+)\}/.exec(inlineScript);
    expect(okMatch).not.toBeNull();
    expect(mmetaMatch).not.toBeNull();

    const htmlOkThemes = [...okMatch![1].matchAll(/([a-z0-9-]+)\s*:\s*1\b/g)]
      .map((m) => m[1])
      .sort();
    expect(htmlOkThemes).toEqual([...PUBLISHED_THEMES].sort());

    const htmlMmeta = Object.fromEntries(
      [...mmetaMatch![1].matchAll(/([a-z0-9-]+)\s*:\s*"(#[0-9a-fA-F]{6})"/g)].map((m) => [
        m[1],
        m[2].toLowerCase(),
      ]),
    );
    expect(htmlMmeta).toEqual(THEME_META_COLOR);
    expect(inlineScript).toContain(`${THEME_COOKIE_NAME}=`);
    expect(inlineScript).toContain(`"${THEME_STORAGE_KEY}"`);

    const headStyle = /<style>([\s\S]*?)<\/style>/i.exec(indexHtml)?.[1] ?? "";
    const defaultHtmlBg = /html\s*\{\s*background-color:\s*(#[0-9a-fA-F]{6})\s*\}/
      .exec(headStyle)?.[1]
      ?.toLowerCase();
    expect(defaultHtmlBg).toBe(THEME_META_COLOR[DEFAULT_THEME]);

    const htmlStyleThemeColors = Object.fromEntries(
      [
        ...headStyle.matchAll(
          /html\[data-theme="([a-z0-9-]+)"\]\s*\{\s*background-color:\s*(#[0-9a-fA-F]{6})\s*\}/g,
        ),
      ].map((m) => [m[1], m[2].toLowerCase()]),
    );
    const nonDefaultThemes = PUBLISHED_THEMES.filter((t) => t !== DEFAULT_THEME);
    expect(Object.keys(htmlStyleThemeColors).sort()).toEqual([...nonDefaultThemes].sort());
    for (const id of nonDefaultThemes) {
      expect(htmlStyleThemeColors[id]).toBe(THEME_META_COLOR[id]);
    }

    // 3) tokens.css 的 :root 与 :root[data-theme="<id>"] 中 --bg-void-rgb 转 #rrggbb 必须精确等于 THEME_META_COLOR
    const rgbTripletToHex = (triplet: string): string => {
      const nums = triplet.split(",").map((s) => Number(s.trim()));
      return (
        "#" +
        nums
          .map((n) => n.toString(16).padStart(2, "0"))
          .join("")
          .toLowerCase()
      );
    };

    const rootBlock = /:root\s*\{([^}]+)\}/.exec(tokensCss);
    expect(rootBlock).not.toBeNull();
    const rootVoid = /--bg-void-rgb\s*:\s*([^;]+);/.exec(rootBlock![1]);
    expect(rootVoid).not.toBeNull();
    expect(rgbTripletToHex(rootVoid![1])).toBe(THEME_META_COLOR[DEFAULT_THEME]);

    const tokenThemeBlocks = [
      ...tokensCss.matchAll(/:root\[data-theme="([a-z0-9-]+)"\]\s*\{([^}]+)\}/g),
    ];
    expect(tokenThemeBlocks.map((m) => m[1]).sort()).toEqual([...nonDefaultThemes].sort());
    for (const [, id, body] of tokenThemeBlocks) {
      const voidMatch = /--bg-void-rgb\s*:\s*([^;]+);/.exec(body);
      expect(voidMatch, `tokens.css ${id} --bg-void-rgb`).not.toBeNull();
      expect(rgbTripletToHex(voidMatch![1]), `tokens.css ${id} hex`).toBe(
        THEME_META_COLOR[id as keyof typeof THEME_META_COLOR],
      );
    }

    // 4) account/base.html 的 :root[data-theme="<id>"] 块与模板默认回退值比对
    const baseThemeIds = [
      ...accountBaseHtml.matchAll(/:root\[data-theme="([a-z0-9-]+)"\]\s*\{/g),
    ]
      .map((m) => m[1])
      .sort();
    expect(baseThemeIds).toEqual([...nonDefaultThemes].sort());
    expect(accountBaseHtml).toContain(`data-theme="{{ site_theme|default:'${DEFAULT_THEME}' }}"`);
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
