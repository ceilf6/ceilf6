import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes, useLocation } from "react-router";
import { GITHUB_URL, readmeCards } from "../data/site";
import { SessionProvider } from "../session/SessionProvider";
import {
  THEME_STORAGE_KEY,
  readThemeCookie,
  resetThemeStateForTests,
} from "../theme/theme";
import { SiteHeader } from "./SiteHeader";
import rawHeaderCss from "./SiteHeader.css?raw";
import rawGlobalCss from "../styles/global.css?raw";

const headerCss =
  rawHeaderCss ||
  readFileSync(resolve(process.cwd(), "src/components/SiteHeader.css"), "utf8");
const globalCss =
  rawGlobalCss ||
  readFileSync(resolve(process.cwd(), "src/styles/global.css"), "utf8");
const stageCss = readFileSync(
  resolve(process.cwd(), "src/components/PlatformStage.css"),
  "utf8",
);
const noteCss = readFileSync(
  resolve(process.cwd(), "src/pages/Note.css"),
  "utf8",
);
const awardsCss = readFileSync(
  resolve(process.cwd(), "src/pages/Awards.css"),
  "utf8",
);

function findClosingBrace(css: string, openBraceIdx: number): number {
  let depth = 1;
  let j = openBraceIdx + 1;
  while (j < css.length && depth > 0) {
    if (css[j] === "{") depth += 1;
    else if (css[j] === "}") depth -= 1;
    j += 1;
  }
  return depth === 0 ? j - 1 : -1;
}

function stripMediaBlocks(css: string): string {
  let out = "";
  let i = 0;
  while (i < css.length) {
    const mediaIdx = css.indexOf("@media", i);
    if (mediaIdx === -1) {
      out += css.slice(i);
      break;
    }
    out += css.slice(i, mediaIdx);
    const openBrace = css.indexOf("{", mediaIdx);
    if (openBrace === -1) break;
    const closeBrace = findClosingBrace(css, openBrace);
    if (closeBrace === -1) break;
    i = closeBrace + 1;
  }
  return out;
}

function extractMediaBlock(css: string, headerRegex: RegExp): string | null {
  const match = headerRegex.exec(css);
  if (!match) return null;
  const openBrace = css.indexOf("{", match.index);
  if (openBrace === -1) return null;
  const closeBrace = findClosingBrace(css, openBrace);
  return closeBrace === -1 ? null : css.slice(openBrace + 1, closeBrace);
}

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("SiteHeader 全站单行顶栏", () => {
  afterEach(() => {
    Object.defineProperty(window, "scrollY", {
      configurable: true,
      writable: true,
      value: 0,
    });
    resetThemeStateForTests();
    vi.restoreAllMocks();
  });

  it("主导航按顺序渲染「首页 · 研究创作 · 博客论坛 · 项目视频 · 证书画廊 · 光影图册 · 数字工坊」七项链接且保留 GitHub 外链", () => {
    expect(GITHUB_URL).toBe("https://github.com/ceilf6");
    expect(readmeCards[0].href).toBe(GITHUB_URL);

    const { container } = render(
      <MemoryRouter initialEntries={["/"]}>
        <SiteHeader />
      </MemoryRouter>,
    );

    expect(container.querySelector(".site-header-brand")).toBeNull();
    expect(screen.queryByText("王景宏")).toBeNull();

    const nav = screen.getByRole("navigation", { name: "主导航" });
    const navLinks = within(nav).getAllByRole("link");
    expect(navLinks.map((el) => el.textContent)).toEqual([
      "首页",
      "研究创作",
      "博客论坛",
      "项目视频",
      "证书画廊",
      "光影图册",
      "数字工坊",
    ]);
    expect(navLinks.map((el) => el.getAttribute("data-short-label"))).toEqual([
      "首页",
      "创作",
      "博客",
      "视频",
      "证书",
      "图册",
      "工坊",
    ]);
    expect(navLinks.map((el) => el.getAttribute("href"))).toEqual([
      "/",
      "/creation",
      "/blog",
      "/vlog",
      "/awards",
      "/albums",
      "/workshop",
    ]);
    for (const link of navLinks) {
      expect(link).toHaveClass("site-header-nav-link");
    }

    const ghLink = screen.getByRole("link", {
      name: "GitHub 主页（新窗口打开）",
    });
    expect(ghLink).toHaveAttribute("href", "https://github.com/ceilf6");
    expect(ghLink).toHaveAttribute("target", "_blank");
    expect(ghLink).toHaveAttribute("rel", "noopener noreferrer");
    expect(ghLink.querySelector("svg")).not.toBeNull();
  });

  it("会话加载中渲染骨架占位；未登录或 /api/me/ 500/网络异常时渲染带编码 next 的原生登录链接", async () => {
    let resolveMe: ((res: Response) => void) | undefined;
    vi.spyOn(globalThis, "fetch").mockImplementation(
      () =>
        new Promise<Response>((resolve) => {
          resolveMe = resolve;
        }),
    );

    const { container, unmount } = render(
      <MemoryRouter initialEntries={["/blog?tab=notes&q=1"]}>
        <SessionProvider>
          <SiteHeader />
        </SessionProvider>
      </MemoryRouter>,
    );

    const skeleton = container.querySelector(".site-header-account-skeleton");
    expect(skeleton).not.toBeNull();
    expect(skeleton).toHaveAttribute("aria-hidden", "true");
    expect(screen.queryByRole("link", { name: "登录" })).toBeNull();
    expect(screen.queryByRole("button", { name: /账号/ })).toBeNull();

    resolveMe?.(
      jsonResponse({
        user: null,
        csrfToken: "csrf-guest",
        guestCommentsAllowed: true,
      }),
    );

    const loginLink = await screen.findByRole("link", { name: "登录" });
    expect(loginLink.tagName).toBe("A");
    expect(loginLink).toHaveAttribute(
      "href",
      `/accounts/login/?next=${encodeURIComponent("/blog?tab=notes&q=1")}`,
    );

    unmount();

    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      jsonResponse({ code: "error" }, 500),
    );
    const view500 = render(
      <MemoryRouter initialEntries={["/awards"]}>
        <SessionProvider>
          <SiteHeader />
        </SessionProvider>
      </MemoryRouter>,
    );

    const fallbackLogin = await screen.findByRole("link", { name: "登录" });
    expect(fallbackLogin).toHaveAttribute(
      "href",
      `/accounts/login/?next=${encodeURIComponent("/awards")}`,
    );
    view500.unmount();

    vi.spyOn(globalThis, "fetch").mockRejectedValueOnce(
      new TypeError("Failed to fetch"),
    );
    render(
      <MemoryRouter initialEntries={["/vlog"]}>
        <SessionProvider>
          <SiteHeader />
        </SessionProvider>
      </MemoryRouter>,
    );
    const netFallbackLogin = await screen.findByRole("link", { name: "登录" });
    expect(netFallbackLogin).toHaveAttribute(
      "href",
      `/accounts/login/?next=${encodeURIComponent("/vlog")}`,
    );
  });

  it("各路径下主导航仅对应的一项带 aria-current=page", () => {
    const cases: Array<{ path: string; activeName: string }> = [
      { path: "/", activeName: "首页" },
      { path: "/creation", activeName: "研究创作" },
      { path: "/creation/online", activeName: "研究创作" },
      { path: "/creation/online/harness-study", activeName: "研究创作" },
      { path: "/blog", activeName: "博客论坛" },
      { path: "/blog/harness-cold-start", activeName: "博客论坛" },
      { path: "/vlog", activeName: "项目视频" },
      { path: "/awards", activeName: "证书画廊" },
      { path: "/awards/viewer", activeName: "证书画廊" },
      { path: "/albums", activeName: "光影图册" },
      { path: "/albums/viewer", activeName: "光影图册" },
      { path: "/workshop", activeName: "数字工坊" },
      { path: "/workshop/tokensig", activeName: "数字工坊" },
      { path: "/workshop/git-wrapped", activeName: "数字工坊" },
      { path: "/tokensig", activeName: "数字工坊" },
    ];

    for (const { path, activeName } of cases) {
      const { unmount } = render(
        <MemoryRouter initialEntries={[path]}>
          <SiteHeader />
        </MemoryRouter>,
      );

      const nav = screen.getByRole("navigation", { name: "主导航" });
      for (const label of ["首页", "研究创作", "博客论坛", "项目视频", "证书画廊", "光影图册", "数字工坊"]) {
        const link = within(nav).getByRole("link", { name: label });
        if (label === activeName) {
          expect(link).toHaveAttribute("aria-current", "page");
          expect(link).toHaveClass("is-active");
        } else {
          expect(link).not.toHaveAttribute("aria-current");
          expect(link).not.toHaveClass("is-active");
        }
      }
      unmount();
    }
  });

  it("在 / 点击「首页」平滑滚回页顶且不触发路由跳转（含 prefers-reduced-motion 与修饰键放行），在 /blog 点击跳回 /", () => {
    const scrollSpy = vi.spyOn(window, "scrollTo");

    function LocationKeyProbe() {
      const loc = useLocation();
      return <span data-testid="loc-key">{loc.key}</span>;
    }

    // 1) 默认动画开启：smooth 滚回顶部，且路由 key 不变（未触发跳转）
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

    const { unmount } = render(
      <MemoryRouter initialEntries={["/"]}>
        <SiteHeader />
        <LocationKeyProbe />
      </MemoryRouter>,
    );

    const initialKey = screen.getByTestId("loc-key").textContent;
    const homeOnHome = screen.getByRole("link", { name: "首页" });
    fireEvent.click(homeOnHome);
    expect(scrollSpy).toHaveBeenCalledWith({ top: 0, behavior: "smooth" });
    expect(screen.getByTestId("loc-key").textContent).toBe(initialKey);

    // 修饰键（metaKey / ctrlKey / shiftKey / altKey）或中键点击放行，不拦截
    scrollSpy.mockClear();
    fireEvent.click(homeOnHome, { metaKey: true });
    fireEvent.click(homeOnHome, { ctrlKey: true });
    fireEvent.click(homeOnHome, { shiftKey: true });
    fireEvent.click(homeOnHome, { altKey: true });
    fireEvent.click(homeOnHome, { button: 1 });
    expect(scrollSpy).not.toHaveBeenCalled();
    unmount();

    // 2) prefers-reduced-motion: reduce 下 behavior 为 auto
    scrollSpy.mockClear();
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

    const view2 = render(
      <MemoryRouter initialEntries={["/"]}>
        <SiteHeader />
      </MemoryRouter>,
    );
    fireEvent.click(screen.getByRole("link", { name: "首页" }));
    expect(scrollSpy).toHaveBeenCalledWith({ top: 0, behavior: "auto" });
    view2.unmount();

    // 3) 在 /blog 点击「首页」：SPA 路由跳到 /
    render(
      <MemoryRouter initialEntries={["/blog"]}>
        <SiteHeader />
        <Routes>
          <Route path="/" element={<div data-testid="at-home" />} />
          <Route path="/blog" element={<div data-testid="at-blog" />} />
        </Routes>
      </MemoryRouter>,
    );
    expect(screen.getByTestId("at-blog")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("link", { name: "首页" }));
    expect(screen.getByTestId("at-home")).toBeInTheDocument();
  });

  it("主页 scrollY===0 时顶栏为透明态而面板仍具独立深色磨砂类名，scrollY>8 或非主页切换为磨砂态", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      jsonResponse({
        user: { id: 1, displayName: "王景宏", isCommentAdmin: true },
        csrfToken: "csrf-home",
        guestCommentsAllowed: true,
      }),
    );

    Object.defineProperty(window, "scrollY", {
      configurable: true,
      writable: true,
      value: 0,
    });

    const { container, unmount } = render(
      <MemoryRouter initialEntries={["/"]}>
        <SessionProvider>
          <SiteHeader />
        </SessionProvider>
      </MemoryRouter>,
    );

    await waitFor(() => {
      expect(screen.getByRole("button", { name: /账号/ })).toBeInTheDocument();
    });

    const header = container.querySelector("header.site-header")!;
    const panel = container.querySelector("#account-panel")!;
    expect(header).toHaveClass("is-transparent");
    expect(header).not.toHaveClass("is-frosted");
    expect(panel).toHaveClass("account-panel", "account-panel-frosted");

    window.scrollY = 24;
    fireEvent.scroll(window);
    expect(header).toHaveClass("is-frosted");
    expect(header).not.toHaveClass("is-transparent");

    window.scrollY = 0;
    fireEvent.scroll(window);
    expect(header).toHaveClass("is-transparent");
    expect(header).not.toHaveClass("is-frosted");

    unmount();

    window.scrollY = 0;
    const blogView = render(
      <MemoryRouter initialEntries={["/blog"]}>
        <SiteHeader />
      </MemoryRouter>,
    );
    expect(blogView.container.querySelector("header.site-header")).toHaveClass(
      "is-frosted",
    );
  });

  it("样式护栏：单行 56px、左对齐导航与 margin-left:auto、基础规则 min-height:32px、400px 隐藏 GitHub 与窄屏 4px 间距、html text-size-adjust", () => {
    expect(headerCss).toMatch(/z-index:\s*100\b/);

    // 1) SiteHeader.css 与 global.css 均不再含 88px、grid-template-rows、.site-header-brand
    for (const css of [headerCss, globalCss]) {
      expect(css).not.toContain("88px");
      expect(css).not.toContain("grid-template-rows");
      expect(css).not.toContain(".site-header-brand");
    }

    // 2) --site-header-h 仅有一个定义且值为 56px
    const headerVarDefs = [...globalCss.matchAll(/--site-header-h\s*:\s*([^;]+);/g)];
    expect(headerVarDefs).toHaveLength(1);
    expect(headerVarDefs[0][1].trim()).toBe("56px");

    // 3) 基础规则检查（剥离所有 @media 块之后）
    const baseHeaderCss = stripMediaBlocks(headerCss);
    expect(baseHeaderCss).toMatch(
      /\.site-header-actions\s*\{[^}]*margin-left:\s*auto\b/s,
    );
    expect(baseHeaderCss).not.toMatch(
      /\.site-header-inner\s*\{[^}]*justify-content:\s*space-between/s,
    );
    expect(baseHeaderCss).toMatch(
      /\.site-header-nav-link\s*\{[^}]*min-height:\s*32px\b/s,
    );
    expect(baseHeaderCss).toMatch(
      /\.site-header-nav-link\s*\{[^}]*display:\s*inline-flex\b/s,
    );
    expect(baseHeaderCss).toMatch(
      /\.site-header-theme-trigger\s*\{[^}]*min-height:\s*32px\b/s,
    );
    expect(baseHeaderCss).toMatch(
      /#site-theme-panel\[hidden\]\s*\{[^}]*display:\s*none\s*!important/s,
    );
    expect(baseHeaderCss).toMatch(
      /\.site-theme-panel\s*\{[^}]*text-shadow:\s*none\b/s,
    );

    // 4) <= 560px 压缩规则（含右侧操作区 gap: 4px 与 28×32 图标按钮）与 <= 400px 隐藏 GitHub 规则
    const media560 = extractMediaBlock(headerCss, /@media\s*\(\s*max-width:\s*560px\s*\)/);
    expect(media560).not.toBeNull();
    expect(media560!).toMatch(/\.site-header-actions\s*\{[^}]*gap:\s*4px\b/s);
    expect(media560!).toMatch(/\.site-header-theme-trigger\s*\{[^}]*width:\s*28px/s);
    expect(media560!).toMatch(/\.site-header-theme-trigger\s*\{[^}]*height:\s*32px/s);
    expect(media560!).toMatch(/\.site-header-github\s*\{[^}]*width:\s*28px/s);
    expect(media560!).toMatch(/\.site-header-github\s*\{[^}]*height:\s*32px/s);

    const media400 = extractMediaBlock(headerCss, /@media\s*\(\s*max-width:\s*400px\s*\)/);
    expect(media400).not.toBeNull();
    expect(media400!).toMatch(/\.site-header-github\s*\{[^}]*display:\s*none\b/s);

    const media359 = extractMediaBlock(headerCss, /@media\s*\(\s*max-width:\s*359px\s*\)/);
    expect(media359).not.toBeNull();

    // 5) global.css html 带 text-size-adjust: 100%
    expect(globalCss).toMatch(
      /(?:^|\n)html\s*\{[^}]*-webkit-text-size-adjust:\s*100%/s,
    );
    expect(globalCss).toMatch(
      /(?:^|\n)html\s*\{[^}]*(?<![-\w])text-size-adjust:\s*100%/s,
    );

    // 6) 顶部留白仍归属各页面 CSS，global.css 不对根容器设全局 padding-top
    expect(globalCss).not.toMatch(
      /(?:^|\n)\s*(?:body|#root|\.route-shell|\.page-shell)\s*\{[^}]*padding-top:/,
    );
    expect(globalCss).not.toContain(".stage-viewport");
    expect(globalCss).not.toContain(".note");
    expect(stageCss).toContain("calc(var(--site-header-h) + 32px)");
    expect(noteCss).toContain("calc(var(--site-header-h) + 32px)");
    expect(awardsCss).toContain("calc(var(--site-header-h) + 32px)");
  });

  it("顶栏主题切换器：位于 GitHub 左侧、展示全部三套主题（星夜/森林/海滩）、键盘可达同步存储/Cookie，并与 AccountPanel 浮层严格互斥", async () => {
    window.matchMedia = vi.fn().mockImplementation((query: string) => ({
      matches: query === "(hover: hover) and (pointer: fine)",
      media: query,
      addEventListener() {},
      removeEventListener() {},
      addListener() {},
      removeListener() {},
      onchange: null,
      dispatchEvent: () => false,
    }));

    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      jsonResponse({
        user: { id: 1, displayName: "王景宏", isCommentAdmin: true },
        csrfToken: "csrf-theme",
        guestCommentsAllowed: true,
      }),
    );

    const user = userEvent.setup();
    const { container } = render(
      <MemoryRouter initialEntries={["/"]}>
        <SessionProvider>
          <SiteHeader />
        </SessionProvider>
      </MemoryRouter>,
    );

    const accountTrigger = await screen.findByRole("button", { name: /账号/ });
    const themeTrigger = screen.getByRole("button", { name: "切换主题" });
    const ghLink = screen.getByRole("link", { name: "GitHub 主页（新窗口打开）" });

    // 顺序：切换主题 在 GitHub 图标左侧
    expect(
      themeTrigger.compareDocumentPosition(ghLink) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();

    const themePanel = container.querySelector("#site-theme-panel") as HTMLElement;
    const accountPanel = container.querySelector("#account-panel") as HTMLElement;
    expect(themePanel.hidden).toBe(true);
    expect(accountPanel.hidden).toBe(true);

    // 展开主题浮层：包含 radiogroup 与三项 radio（星夜 / 森林 / 海滩）
    await user.click(themeTrigger);
    expect(themeTrigger).toHaveAttribute("aria-expanded", "true");
    expect(themePanel.hidden).toBe(false);

    const group = within(themePanel).getByRole("radiogroup", { name: "站点主题" });
    const radios = within(group).getAllByRole("radio");
    expect(radios.map((r) => r.getAttribute("aria-label"))).toEqual([
      "海滩",
      "森林",
      "星夜",
    ]);
    expect(radios.map((r) => r.getAttribute("data-theme-id"))).toEqual([
      "shore",
      "forest",
      "midnight",
    ]);
    // 每项都有 aria-hidden 的主题图标；旧圆点已移除
    radios.forEach((r, i) => {
      const icon = r.querySelector(".site-theme-option-icon svg");
      expect(icon).not.toBeNull();
      expect(icon).toHaveAttribute("aria-hidden", "true");
      expect(icon).toHaveAttribute("data-icon", ["shore", "forest", "midnight"][i]);
    });
    expect(themePanel.querySelector(".site-theme-radio-dot")).toBeNull();
    expect(radios[0]).toHaveAttribute("aria-checked", "true");
    expect(radios[1]).toHaveAttribute("aria-checked", "false");
    expect(radios[2]).toHaveAttribute("aria-checked", "false");
    // 选中不只靠颜色：只有 aria-checked="true" 的一项带勾号；触发按钮图标跟随当前主题（新访客默认「海滩」）
    const checkedIds = () =>
      radios.filter((r) => r.querySelector("[data-check]")).map((r) => r.dataset.themeId);
    expect(checkedIds()).toEqual(["shore"]);
    const triggerIcon = () => themeTrigger.querySelector("svg")?.getAttribute("data-icon");
    expect(triggerIcon()).toBe("shore");

    // Tab 进入当前选中的「海滩」，方向键依次切换到「森林」再到「星夜」，localStorage 与 Cookie 同步写入
    await user.tab();
    expect(document.activeElement).toBe(radios[0]);
    await user.keyboard("{ArrowDown}");
    expect(document.activeElement).toBe(radios[1]);
    expect(radios[1]).toHaveAttribute("aria-checked", "true");
    expect(document.documentElement.dataset.theme).toBe("forest");
    expect(window.localStorage.getItem(THEME_STORAGE_KEY)).toBe("forest");
    expect(readThemeCookie()).toBe("forest");
    expect(checkedIds()).toEqual(["forest"]);
    expect(triggerIcon()).toBe("forest");

    await user.keyboard("{ArrowDown}");
    expect(document.activeElement).toBe(radios[2]);
    expect(radios[2]).toHaveAttribute("aria-checked", "true");
    expect(document.documentElement.dataset.theme).toBe("midnight");
    expect(window.localStorage.getItem(THEME_STORAGE_KEY)).toBe("midnight");
    expect(readThemeCookie()).toBe("midnight");
    expect(checkedIds()).toEqual(["midnight"]);
    expect(triggerIcon()).toBe("midnight");

    // 末项再按一次 ArrowDown 循环回首项「海滩」
    await user.keyboard("{ArrowDown}");
    expect(document.activeElement).toBe(radios[0]);
    expect(radios[0]).toHaveAttribute("aria-checked", "true");
    expect(document.documentElement.dataset.theme).toBe("shore");
    expect(window.localStorage.getItem(THEME_STORAGE_KEY)).toBe("shore");
    expect(readThemeCookie()).toBe("shore");
    expect(checkedIds()).toEqual(["shore"]);
    expect(triggerIcon()).toBe("shore");

    // Esc 关闭主题浮层并归还焦点给切换主题按钮
    await user.keyboard("{Escape}");
    expect(themePanel.hidden).toBe(true);
    expect(document.activeElement).toBe(themeTrigger);

    // 浮层互斥 1：先开主题浮层，再悬停打开 AccountPanel，主题浮层自动收起
    await user.click(themeTrigger);
    expect(themePanel.hidden).toBe(false);
    fireEvent.pointerOver(accountTrigger.parentElement!, { pointerType: "mouse" });
    await waitFor(() => {
      expect(accountPanel.hidden).toBe(false);
      expect(themePanel.hidden).toBe(true);
    });

    // 浮层互斥 2a：AccountPanel 固定展开时通过真实指针点击打开主题浮层，AccountPanel 收起
    fireEvent.click(accountTrigger);
    expect(accountPanel.hidden).toBe(false);
    await user.click(themeTrigger);
    expect(themePanel.hidden).toBe(false);
    await waitFor(() => {
      expect(accountPanel.hidden).toBe(true);
    });
    await user.keyboard("{Escape}");
    expect(themePanel.hidden).toBe(true);

    // 浮层互斥 2b：无外部 pointerdown 的键盘/合成 click 打开主题浮层，直接验证 forceClosed 关闭 AccountPanel
    fireEvent.click(accountTrigger);
    expect(accountPanel.hidden).toBe(false);
    fireEvent.click(themeTrigger);
    expect(themePanel.hidden).toBe(false);
    await waitFor(() => {
      expect(accountPanel.hidden).toBe(true);
    });
  });

  it("SessionProvider /api/me/ 联调：普通已登录用户也接收 adminUrl 并在「设置」与「退出登录」之间渲染「后台管理入口」", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          user: {
            id: 12,
            displayName: "测试账号2",
            isCommentAdmin: false,
            avatarColor: "#BE123C",
            adminUrl: "/ops-console/",
          },
          csrfToken: "csrf-member-session",
          guestCommentsAllowed: true,
        }),
        {
          status: 200,
          headers: { "Content-Type": "application/json" },
        },
      ),
    );

    const { container } = render(
      <MemoryRouter initialEntries={["/creation/online/harness-study"]}>
        <SessionProvider>
          <SiteHeader />
        </SessionProvider>
      </MemoryRouter>,
    );

    const trigger = await screen.findByRole("button", {
      name: "账号：测试账号2",
    });
    fireEvent.click(trigger);

    const panel = container.querySelector("#account-panel") as HTMLElement;
    expect(panel.hidden).toBe(false);

    const settingsLink = within(panel).getByRole("link", { name: "设置" });
    const adminLink = within(panel).getByRole("link", { name: "后台管理入口" });
    const logoutBtn = within(panel).getByRole("button", { name: "退出登录" });

    expect(adminLink.tagName).toBe("A");
    expect(adminLink).toHaveClass("account-panel-item");
    expect(adminLink).toHaveAttribute("href", "/ops-console/");
    expect(adminLink).not.toHaveAttribute("target");
    expect(
      settingsLink.compareDocumentPosition(adminLink) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(
      adminLink.compareDocumentPosition(logoutBtn) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });
});
