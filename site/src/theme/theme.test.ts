import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CSS_BASE_THEME,
  DEFAULT_THEME,
  PUBLISHED_THEMES,
  THEME_COOKIE_NAME,
  THEME_FAVICON_HREF,
  THEME_META_COLOR,
  THEME_OPTIONS,
  THEME_STORAGE_KEY,
  THEME_SWITCHING_CLASS,
  THEME_SWITCHING_MS,
  getTheme,
  getThemeFaviconHref,
  initTheme,
  normalizeTheme,
  readThemeCookie,
  resetThemeStateForTests,
  setTheme,
  subscribeTheme,
} from "./theme";

const SITE_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const INDEX_HTML_PATH = resolve(SITE_DIR, "index.html");
const indexHtml = readFileSync(INDEX_HTML_PATH, "utf8");

function ensureThemeMeta(): HTMLMetaElement {
  let meta = document.querySelector('meta[name="theme-color"]') as HTMLMetaElement | null;
  if (!meta) {
    meta = document.createElement("meta");
    meta.setAttribute("name", "theme-color");
    meta.setAttribute("content", "#ffffff");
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

function ensureFaviconLink(initialHref = "/favicon-shore.svg"): HTMLLinkElement {
  let link = document.getElementById("favicon") as HTMLLinkElement | null;
  if (!link) {
    link = document.createElement("link");
    link.rel = "icon";
    link.id = "favicon";
    link.type = "image/svg+xml";
    link.setAttribute("sizes", "any");
    link.setAttribute("href", initialHref);
    document.head.appendChild(link);
  }
  return link;
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  resetThemeStateForTests();
  document.querySelector('meta[name="theme-color"]')?.remove();
  document.getElementById("favicon")?.remove();
});

describe("theme 基础设施与首屏防闪契约（三套主题完整版）", () => {
  it("完整发布 midnight、forest、shore 三套主题，未知主题与原型链/脏输入全部回落默认 shore，CSS 基线保持 midnight", () => {
    expect(PUBLISHED_THEMES).toEqual(["midnight", "forest", "shore"]);
    expect(THEME_OPTIONS.map((o) => o.id)).toEqual(["shore", "forest", "midnight"]);
    expect(THEME_OPTIONS.map((o) => o.label)).toEqual(["海滩", "森林", "星夜"]);
    expect(DEFAULT_THEME).toBe("shore");
    expect(CSS_BASE_THEME).toBe("midnight");

    const dirtyInputs: unknown[] = [
      "solarized",
      "../../evil",
      "<script>alert(1)</script>",
      "%ZZ",
      "",
      "   ",
      "MIDNIGHT",
      "SHORE",
      "__proto__",
      "constructor",
      "a".repeat(256),
      null,
      undefined,
      123,
    ];

    for (const bad of dirtyInputs) {
      expect(normalizeTheme(bad), `input=${String(bad)}`).toBe("shore");
    }
  });

  it("index.html 含静态 data-theme=shore、<head> 含默认 theme-color、按 data-theme 选择的 <style>（含 midnight 与 forest）及同步防闪内联脚本，且绝不写行内 backgroundColor", () => {
    expect(indexHtml).toMatch(/<html\s+lang="zh-CN"\s+data-theme="shore"\s*>/);
    const headMatch = /<head>([\s\S]*?)<\/head>/i.exec(indexHtml);
    expect(headMatch).not.toBeNull();
    const headHtml = headMatch![1];

    expect(headHtml).toMatch(/<link\s+rel="icon"\s+href="\/favicon\.ico"\s+sizes="32x32"\s*\/?>/);
    expect(headHtml).toMatch(
      /<link\s+rel="icon"\s+id="favicon"\s+type="image\/svg\+xml"\s+sizes="any"\s+href="\/favicon-shore\.svg"\s*\/?>/,
    );
    expect(headHtml).toMatch(/<meta\s+name="theme-color"\s+content="#f7f0e1"\s*\/?>/);

    const styleMatch = /<style>([\s\S]*?)<\/style>/i.exec(headHtml);
    expect(styleMatch).not.toBeNull();
    const headCss = styleMatch![1];
    expect(headCss).toMatch(/html\s*\{\s*background-color:\s*#f7f0e1\s*\}/);
    expect(headCss).toMatch(/html\[data-theme="midnight"\]\s*\{\s*background-color:\s*#0b1226\s*\}/);
    expect(headCss).toMatch(/html\[data-theme="forest"\]\s*\{\s*background-color:\s*#07120c\s*\}/);

    const inlineScript = extractHeadInlineScript(indexHtml);
    expect(inlineScript).not.toMatch(/\bimport\b/);
    expect(inlineScript).not.toContain("backgroundColor");
    expect(inlineScript).not.toContain("style.");
  });

  it("首屏内联脚本与 initTheme() 在非法编码/脏 Cookie/空存储下均显式写入 data-theme=shore，遵循合法 Cookie 优先于 localStorage 的优先级并自动补写缺失 Cookie", () => {
    const inlineScript = extractHeadInlineScript(indexHtml);
    const runHeadScript = () => {
      new Function(inlineScript)();
    };

    // 1) 首次访问（无 Cookie、无 localStorage）：显式写 shore 并回写 Cookie，主动改写哨兵 meta
    const meta = ensureThemeMeta();
    expect(meta.getAttribute("content")).toBe("#ffffff");
    runHeadScript();
    expect(document.documentElement.dataset.theme).toBe("shore");
    expect(readThemeCookie()).toBe("shore");
    expect(meta.getAttribute("content")).toBe("#f7f0e1");
    expect(document.documentElement.style.backgroundColor).toBe("");

    // 2) Cookie 含原型链属性名（__proto__/constructor/toString）、非法百分号编码 %ZZ、未知主题、路径穿越或脚本注入：均不抛错且显式回落 shore 与默认 theme-color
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
      expect(document.documentElement.dataset.theme, `cookie=${badCookie}`).toBe("shore");
      expect(readThemeCookie(), `cookie=${badCookie}`).toBe("shore");
      expect(meta.getAttribute("content"), `cookie=${badCookie}`).toBe("#f7f0e1");
    }

    // 2b) localStorage 含原型链属性名或未知主题：同样回落 shore 与默认 theme-color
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
      expect(document.documentElement.dataset.theme, `storage=${badStorage}`).toBe("shore");
      expect(readThemeCookie(), `storage=${badStorage}`).toBe("shore");
      expect(meta.getAttribute("content"), `storage=${badStorage}`).toBe("#f7f0e1");
    }

    // 2c) Cookie 为 __proto__ 但 localStorage 为合法非默认 midnight：必须拒绝原型属性名并回退到 localStorage=midnight、补写 Cookie
    document.cookie = `${THEME_COOKIE_NAME}=__proto__;path=/`;
    delete document.documentElement.dataset.theme;
    window.localStorage.setItem(THEME_STORAGE_KEY, "midnight");
    runHeadScript();
    expect(document.documentElement.dataset.theme).toBe("midnight");
    expect(readThemeCookie()).toBe("midnight");
    expect(meta.getAttribute("content")).toBe("#0b1226");

    // 2d) 双向合法冲突时始终以 Cookie 为准（兼容 %66orest 百分号编码）
    document.cookie = `${THEME_COOKIE_NAME}=%66orest;path=/`;
    window.localStorage.setItem(THEME_STORAGE_KEY, "midnight");
    runHeadScript();
    expect(document.documentElement.dataset.theme).toBe("forest");
    expect(meta.getAttribute("content")).toBe("#07120c");

    document.cookie = `${THEME_COOKIE_NAME}=midnight;path=/`;
    window.localStorage.setItem(THEME_STORAGE_KEY, "forest");
    expect(initTheme()).toBe("midnight");
    expect(meta.getAttribute("content")).toBe("#0b1226");

    // 3) Cookie 被清掉但 localStorage 仍是非默认 midnight：首屏脚本必须把 Cookie 补写回 midnight 并同步 meta
    document.cookie = `${THEME_COOKIE_NAME}=;path=/;max-age=0`;
    delete document.documentElement.dataset.theme;
    window.localStorage.setItem(THEME_STORAGE_KEY, "midnight");
    runHeadScript();
    expect(document.documentElement.dataset.theme).toBe("midnight");
    expect(readThemeCookie()).toBe("midnight");
    expect(meta.getAttribute("content")).toBe("#0b1226");

    // 4) initTheme() 对同一「Cookie 缺失 + localStorage=forest」场景同样补写 Cookie
    document.cookie = `${THEME_COOKIE_NAME}=;path=/;max-age=0`;
    delete document.documentElement.dataset.theme;
    window.localStorage.setItem(THEME_STORAGE_KEY, "forest");
    expect(initTheme()).toBe("forest");
    expect(document.documentElement.dataset.theme).toBe("forest");
    expect(readThemeCookie()).toBe("forest");
  });

  it("跨源一致性守卫：theme.ts、index.html、Django context_processors.py + settings.py、tokens.css 与 account/base.html 全部同步", () => {
    const contextPy = readFileSync(
      resolve(SITE_DIR, "server/accounts/context_processors.py"),
      "utf8",
    );
    const settingsPy = readFileSync(
      resolve(SITE_DIR, "server/config/settings.py"),
      "utf8",
    );
    expect(settingsPy).toContain('"accounts.context_processors.site_theme"');
    const tokensCss = readFileSync(
      resolve(SITE_DIR, "src/styles/tokens.css"),
      "utf8",
    );
    const accountBaseHtml = readFileSync(
      resolve(SITE_DIR, "server/templates/account/base.html"),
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

    // 3) tokens.css 的 :root（CSS_BASE_THEME=midnight）与 :root[data-theme="<id>"] 中 --bg-void-rgb 转 #rrggbb 必须精确等于 THEME_META_COLOR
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

    const nonCssBaseThemes = PUBLISHED_THEMES.filter((t) => t !== CSS_BASE_THEME);
    const rootBlock = /:root\s*\{([^}]+)\}/.exec(tokensCss);
    expect(rootBlock).not.toBeNull();
    const rootVoid = /--bg-void-rgb\s*:\s*([^;]+);/.exec(rootBlock![1]);
    expect(rootVoid).not.toBeNull();
    expect(rgbTripletToHex(rootVoid![1])).toBe(THEME_META_COLOR[CSS_BASE_THEME]);

    const tokenThemeBlocks = [
      ...tokensCss.matchAll(/:root\[data-theme="([a-z0-9-]+)"\]\s*\{([^}]+)\}/g),
    ];
    expect(tokenThemeBlocks.map((m) => m[1]).sort()).toEqual([...nonCssBaseThemes].sort());
    for (const [, id, body] of tokenThemeBlocks) {
      const voidMatch = /--bg-void-rgb\s*:\s*([^;]+);/.exec(body);
      expect(voidMatch, `tokens.css ${id} --bg-void-rgb`).not.toBeNull();
      expect(rgbTripletToHex(voidMatch![1]), `tokens.css ${id} hex`).toBe(
        THEME_META_COLOR[id as keyof typeof THEME_META_COLOR],
      );
    }

    // 4) account/base.html 的 :root[data-theme="<id>"] 块（对齐 CSS_BASE_THEME）与模板默认回退值（对齐 DEFAULT_THEME）比对
    const baseThemeIds = [
      ...accountBaseHtml.matchAll(/:root\[data-theme="([a-z0-9-]+)"\]\s*\{/g),
    ]
      .map((m) => m[1])
      .sort();
    expect(baseThemeIds).toEqual([...nonCssBaseThemes].sort());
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

    expect(getTheme()).toBe("shore");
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

  it("三主题图标联动契约：唯一首屏脚本与 setTheme 同步 #favicon（保留 sizes=any），且 initTheme 在 href 已匹配时不重复替换节点避免二次请求", () => {
    expect(THEME_FAVICON_HREF).toEqual({
      shore: "/favicon-shore.svg",
      forest: "/favicon-forest.svg",
      midnight: "/favicon-midnight.svg",
    });
    expect(getThemeFaviconHref("shore")).toBe("/favicon-shore.svg");
    expect(getThemeFaviconHref("forest")).toBe("/favicon-forest.svg");
    expect(getThemeFaviconHref("midnight")).toBe("/favicon-midnight.svg");

    const inlineScript = extractHeadInlineScript(indexHtml);
    const runHeadScript = () => {
      new Function(inlineScript)();
    };

    // 1) 非默认主题 Cookie (forest)：首屏唯一内联脚本直接将 #favicon 设为 /favicon-forest.svg，随后 initTheme() 保持同一 DOM 节点引用（零二次替换）
    ensureThemeMeta();
    const initialFav = ensureFaviconLink("/favicon-shore.svg");
    document.cookie = `${THEME_COOKIE_NAME}=forest;path=/`;
    runHeadScript();
    expect(initialFav.getAttribute("href")).toBe("/favicon-forest.svg");
    expect(initialFav.getAttribute("sizes")).toBe("any");

    expect(initTheme()).toBe("forest");
    const afterInitFav = document.getElementById("favicon") as HTMLLinkElement;
    expect(afterInitFav).toBe(initialFav);
    expect(afterInitFav.getAttribute("href")).toBe("/favicon-forest.svg");
    expect(afterInitFav.getAttribute("sizes")).toBe("any");

    // 2) 页内 setTheme 切换：替换 <link id="favicon"> 节点以强制浏览器刷新标签图标，且保留 type="image/svg+xml" 与 sizes="any"
    setTheme("midnight");
    const midnightFav = document.getElementById("favicon") as HTMLLinkElement;
    expect(midnightFav).not.toBe(initialFav);
    expect(midnightFav.getAttribute("rel")).toBe("icon");
    expect(midnightFav.getAttribute("type")).toBe("image/svg+xml");
    expect(midnightFav.getAttribute("sizes")).toBe("any");
    expect(midnightFav.getAttribute("href")).toBe("/favicon-midnight.svg");

    setTheme("shore");
    const shoreFav = document.getElementById("favicon") as HTMLLinkElement;
    expect(shoreFav).not.toBe(midnightFav);
    expect(shoreFav.getAttribute("sizes")).toBe("any");
    expect(shoreFav.getAttribute("href")).toBe("/favicon-shore.svg");

    // 3) 脏 Cookie 下首屏脚本回退默认 /favicon-shore.svg
    document.cookie = `${THEME_COOKIE_NAME}=__proto__;path=/`;
    window.localStorage.removeItem(THEME_STORAGE_KEY);
    shoreFav.setAttribute("href", "/favicon-midnight.svg");
    runHeadScript();
    expect((document.getElementById("favicon") as HTMLLinkElement).getAttribute("href")).toBe(
      "/favicon-shore.svg",
    );
  });
});
