import { useMemo, useRef } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router";
import { mdToHtml } from "../../scripts/markdown.mjs";
import { createHeadingSlugger as createBuildSlugger } from "../../scripts/heading-slug.mjs";
import {
  createHeadingSlugger,
  decodeHashTarget,
  extractNoteTocItems,
  findNoteHeadingById,
  pickActiveHeadingId,
} from "../data/noteToc";
import { NoteTocMobile, NoteTocRail, useNoteTocController } from "./NoteToc";

function mockMatchMedia(matchesQueries: ReadonlySet<string>) {
  const listeners = new Map<string, Set<(e: MediaQueryListEvent) => void>>();
  window.matchMedia = vi.fn((query: string) => {
    const mql: MediaQueryList = {
      matches: matchesQueries.has(query),
      media: query,
      onchange: null,
      addEventListener: (_type: string, cb: EventListenerOrEventListenerObject) => {
        if (typeof cb === "function") {
          if (!listeners.has(query)) listeners.set(query, new Set());
          listeners.get(query)!.add(cb as (e: MediaQueryListEvent) => void);
        }
      },
      removeEventListener: (_type: string, cb: EventListenerOrEventListenerObject) => {
        if (typeof cb === "function") {
          listeners.get(query)?.delete(cb as (e: MediaQueryListEvent) => void);
        }
      },
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    };
    return mql;
  });
}

function LocationProbe() {
  const loc = useLocation();
  return (
    <output data-testid="loc-probe">
      {JSON.stringify({ pathname: loc.pathname, hash: loc.hash, state: loc.state })}
    </output>
  );
}

function TocHarness({
  html,
  lightboxOpen = false,
}: {
  html: string;
  lightboxOpen?: boolean;
}) {
  const bodyRef = useRef<HTMLDivElement>(null);
  return (
    <TocInnerHarness html={html} bodyRef={bodyRef} lightboxOpen={lightboxOpen} />
  );
}

function TocInnerHarness({
  html,
  bodyRef,
  lightboxOpen,
}: {
  html: string;
  bodyRef: React.RefObject<HTMLDivElement | null>;
  lightboxOpen: boolean;
}) {
  const toc = useNoteTocController({
    bodyRef,
    readyKey: html,
    lightboxOpen,
  });
  const bodyInner = useMemo(() => ({ __html: html }), [html]);
  return (
    <div className={toc.items.length > 0 ? "note-layout note-layout--with-toc" : "note-layout"}>
      <article className="note">
        {toc.items.length > 0 && toc.isCompactViewport && <NoteTocMobile controller={toc} />}
        <div
          ref={bodyRef}
          className="note-body"
          dangerouslySetInnerHTML={bodyInner}
        />
      </article>
      {toc.items.length > 0 && !toc.isCompactViewport && <NoteTocRail controller={toc} />}
      <LocationProbe />
    </div>
  );
}

describe("noteToc 构建期与运行时数据层契约", () => {
  it("真实 mdToHtml 编译产物跨端对账：含数字开头、行内图片、HTML 实体、纯图片标题后接 # section 与二次碰撞均逐项完全一致", () => {
    const sampleMd = [
      "# 二、第一步：是否附带 Cookie — ShouldAddCookieHeader",
      "### 1. 运行外壳、获取输入",
      "# **粗体** `code_1` 与 [链接](https://a.b) & ![图示](x.png)",
      "# a &lt;b&gt; c",
      "# A & B",
      "# ![纯图](only.png)",
      "# section",
      "# 概览",
      "# 概览",
      "# 概览-2",
    ].join("\n\n");

    const compiledHtml = mdToHtml(sampleMd);
    const domFromBuild = document.createElement("div");
    domFromBuild.innerHTML = compiledHtml;
    const buildIds = [...domFromBuild.querySelectorAll("h2, h3, h4")].map((el) => el.id);

    expect(buildIds).toEqual([
      "二-第一步-是否附带-cookie-shouldaddcookieheader",
      "1-运行外壳-获取输入",
      "粗体-code-1-与-链接",
      "a-lt-b-gt-c",
      "a-b",
      "section",
      "section-2",
      "概览",
      "概览-2",
      "概览-2-2",
    ]);

    // 剥除所有构建期 id，验证运行时 extractNoteTocItems 重建的 DOM heading.id 与构建期 100% 一致，
    // 且无可见文本的纯图片标题先消费 "section" 再从可视目录项中排除
    const strippedDom = document.createElement("div");
    strippedDom.innerHTML = compiledHtml;
    strippedDom.querySelectorAll("h2, h3, h4").forEach((el) => el.removeAttribute("id"));

    const items = extractNoteTocItems(strippedDom);
    const rebuiltIds = [...strippedDom.querySelectorAll("h2, h3, h4")].map((el) => el.id);
    expect(rebuiltIds).toEqual(buildIds);
    expect(items.map((it) => it.id)).toEqual([
      "二-第一步-是否附带-cookie-shouldaddcookieheader",
      "1-运行外壳-获取输入",
      "粗体-code-1-与-链接",
      "a-lt-b-gt-c",
      "a-b",
      "section-2",
      "概览",
      "概览-2",
      "概览-2-2",
    ]);

    // 同构 slugger 函数级对账
    const sBuild = createBuildSlugger();
    const sRuntime = createHeadingSlugger();
    for (const raw of ["概览", "概览", "概览-2", "---", "", "1. 运行外壳", "A & B"]) {
      expect(sRuntime(raw)).toBe(sBuild(raw));
    }
  });

  it("findNoteHeadingById 兼容数字开头 id 且严格限定于正文容器内部", () => {
    const outer = document.createElement("div");
    outer.innerHTML = '<h2 id="1-运行外壳-获取输入">外部同名节点</h2>';
    document.body.appendChild(outer);

    const body = document.createElement("div");
    body.innerHTML = '<h4 id="1-运行外壳-获取输入">内部目标章节</h4>';
    document.body.appendChild(body);

    try {
      const hit = findNoteHeadingById(body, "1-运行外壳-获取输入");
      expect(hit).not.toBeNull();
      expect(hit?.textContent).toBe("内部目标章节");
      expect(findNoteHeadingById(body, "不存在")).toBeNull();
    } finally {
      outer.remove();
      body.remove();
    }
  });

  it("extractNoteTocItems 对 h2/h3/h4 与 h3/h4 两类文章均从 depth 0 归一化缩进", () => {
    const h2Root = document.createElement("div");
    h2Root.innerHTML = "<h2>章</h2><h3>节</h3><h4>小节</h4>";
    expect(extractNoteTocItems(h2Root).map((i) => i.depth)).toEqual([0, 1, 2]);

    const h3Root = document.createElement("div");
    h3Root.innerHTML = "<h3>一、背景</h3><h4>1.1 细节</h4><h3>二、总结</h3>";
    expect(extractNoteTocItems(h3Root)).toEqual([
      { id: "一-背景", text: "一、背景", depth: 0 },
      { id: "1-1-细节", text: "1.1 细节", depth: 1 },
      { id: "二-总结", text: "二、总结", depth: 0 },
    ]);
  });

  it("decodeHashTarget 安全处理中文百分号编码、数字开头与畸形 % 编码（不抛错返回 null）", () => {
    expect(decodeHashTarget("")).toBeNull();
    expect(decodeHashTarget("#")).toBeNull();
    expect(decodeHashTarget("#1-%E8%BF%90%E8%A1%8C")).toBe("1-运行");
    expect(decodeHashTarget("%E7%AC%AC%E4%BA%8C%E8%8A%82")).toBe("第二节");
    expect(() => decodeHashTarget("#%E0%A4%A")).not.toThrow();
    expect(decodeHashTarget("#%E0%A4%A")).toBeNull();
  });

  it("pickActiveHeadingId 支持激活线推进与滚至文末兜底（且未滚动短页保持首节）", () => {
    const headings = [
      { id: "s1", top: -120 },
      { id: "s2", top: 40 },
      { id: "s3", top: 310 },
    ];
    expect(
      pickActiveHeadingId(headings, { activationOffsetPx: 88, isAtPageBottom: false }),
    ).toBe("s2");
    // 滚至页面最底部但最后一节仍停留在 310px > 88px：文末兜底直接激活 s3
    expect(
      pickActiveHeadingId(headings, { activationOffsetPx: 88, isAtPageBottom: true }),
    ).toBe("s3");
    // 首屏所有标题均在激活线下方且未滚到底：默认激活首节
    expect(
      pickActiveHeadingId(
        [
          { id: "s1", top: 200 },
          { id: "s2", top: 520 },
        ],
        { activationOffsetPx: 88, isAtPageBottom: false },
      ),
    ).toBe("s1");
  });
});

describe("NoteToc 桌面侧栏与紧凑视口交互", () => {
  beforeEach(() => {
    mockMatchMedia(new Set());
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("桌面视口仅渲染唯一侧栏目录地标且顶栏不放置任何抢焦点的回顶按钮，点击章节调用 scrollIntoView、保留 location.state 并聚焦标题；修饰键点击放行", () => {
    const scrollIntoViewSpy = vi.spyOn(HTMLElement.prototype, "scrollIntoView");

    render(
      <MemoryRouter initialEntries={[{ pathname: "/blog/a", state: { from: "/blog" } }]}>
        <TocHarness
          html={
            '<h2 id="导言">导言</h2><h3 id="1-运行外壳-获取输入">1. 运行外壳、获取输入</h3>'
          }
        />
      </MemoryRouter>,
    );

    const navs = screen.getAllByRole("navigation", { name: "文章目录" });
    expect(navs).toHaveLength(1);
    expect(document.querySelector(".note-toc-rail")).not.toBeNull();
    expect(document.querySelector(".note-toc-mobile")).toBeNull();
    // 桌面侧栏不渲染「顶部 ↑」胶囊按钮，避免与下方金色激活章节抢夺视觉重心
    expect(within(navs[0]).queryAllByRole("button")).toHaveLength(0);

    const firstLink = within(navs[0]).getByRole("link", { name: "导言" });
    const secondLink = within(navs[0]).getByRole("link", { name: "1. 运行外壳、获取输入" });
    expect(firstLink).toHaveAttribute("aria-current", "location");

    // 修饰键点击不拦截默认行为、不触发编程滚动
    const ctrlAllowed = fireEvent.click(secondLink, { ctrlKey: true });
    expect(ctrlAllowed).toBe(true);
    expect(scrollIntoViewSpy).not.toHaveBeenCalled();

    // 常规点击平滑滚动并保留路由 state
    fireEvent.click(secondLink);
    expect(scrollIntoViewSpy).toHaveBeenCalledWith({
      behavior: "smooth",
      block: "start",
    });
    expect(secondLink).toHaveAttribute("aria-current", "location");
    const targetHeading = document.getElementById("1-运行外壳-获取输入")!;
    expect(targetHeading).toHaveAttribute("tabindex", "-1");
    expect(targetHeading).toHaveFocus();

    const loc = JSON.parse(screen.getByTestId("loc-probe").textContent!);
    expect(loc.state).toEqual({ from: "/blog" });
    expect(decodeURIComponent(loc.hash)).toBe("#1-运行外壳-获取输入");
  });

  it("prefers-reduced-motion: reduce 下桌面章节跳转与紧凑视口回到顶部均降级为 behavior: auto（常规紧凑视口回到顶部为 smooth）", () => {
    mockMatchMedia(new Set(["(prefers-reduced-motion: reduce)"]));
    const scrollIntoViewSpy = vi.spyOn(HTMLElement.prototype, "scrollIntoView");
    const scrollToSpy = vi.spyOn(window, "scrollTo");

    const { unmount } = render(
      <MemoryRouter initialEntries={["/blog/a"]}>
        <TocHarness html='<h2 id="一">一</h2><h2 id="二">二</h2>' />
      </MemoryRouter>,
    );

    fireEvent.click(screen.getByRole("link", { name: "二" }));
    expect(scrollIntoViewSpy).toHaveBeenCalledWith({
      behavior: "auto",
      block: "start",
    });
    unmount();

    // 紧凑视口 + reduced-motion：点击回到顶部降级为 auto
    mockMatchMedia(new Set(["(max-width: 1199px)", "(prefers-reduced-motion: reduce)"]));
    const { unmount: unmountCompactReduced } = render(
      <MemoryRouter initialEntries={["/blog/a"]}>
        <TocHarness html='<h2 id="一">一</h2><h2 id="二">二</h2>' />
      </MemoryRouter>,
    );
    fireEvent.click(screen.getByRole("button", { name: "回到顶部" }));
    expect(scrollToSpy).toHaveBeenCalledWith({ top: 0, behavior: "auto" });
    unmountCompactReduced();

    // 紧凑视口常规动画：点击回到顶部为 smooth
    scrollToSpy.mockClear();
    mockMatchMedia(new Set(["(max-width: 1199px)"]));
    render(
      <MemoryRouter initialEntries={["/blog/a"]}>
        <TocHarness html='<h2 id="一">一</h2><h2 id="二">二</h2>' />
      </MemoryRouter>,
    );
    fireEvent.click(screen.getByRole("button", { name: "回到顶部" }));
    expect(scrollToSpy).toHaveBeenCalledWith({ top: 0, behavior: "smooth" });
  });

  it("跨屏长距平滑滚动 (> 800ms) 全程 33 帧锁定目标末节零闪跳，支持飞行途中原生滚动条中断纠偏、连点迟到 scrollend/旧定时器隔离与停稳后原生滚动条解锁", () => {
    vi.useFakeTimers();
    const sixSectionsHtml = [
      '<h3 id="s1">一、走出课堂</h3>',
      '<h3 id="s2">二、纯粹的快乐</h3>',
      '<h3 id="s3">三、双城奔波</h3>',
      '<h3 id="s4">四、宇宙厂的五个月</h3>',
      '<h3 id="s5">五、终场哨前的突围</h3>',
      '<h3 id="s6">六、尾声</h3>',
    ].join("");
    const docOffsets: Record<string, number> = {
      s1: 200,
      s2: 1800,
      s3: 3600,
      s4: 6000,
      s5: 8600,
      s6: 9500,
    };

    let currentScrollY = 0;
    Object.defineProperty(window, "innerHeight", { value: 900, configurable: true });
    Object.defineProperty(document.documentElement, "scrollHeight", {
      value: 10000, // maxScrollY = 9100；滚到底时 s6 top = 9500 - 9100 = 400 > 80px（典型文末短章节）
      configurable: true,
    });
    Object.defineProperty(window, "scrollY", {
      get: () => currentScrollY,
      configurable: true,
    });

    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
      this: HTMLElement,
    ) {
      if (this.id in docOffsets) {
        const top = docOffsets[this.id] - currentScrollY;
        return {
          top,
          bottom: top + 32,
          left: 0,
          right: 600,
          width: 600,
          height: 32,
          x: 0,
          y: top,
          toJSON: () => ({}),
        } as DOMRect;
      }
      return {
        top: 0,
        bottom: 0,
        left: 0,
        right: 0,
        width: 0,
        height: 0,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      } as DOMRect;
    });
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb: FrameRequestCallback) => {
      cb(16);
      return 1;
    });

    try {
      render(
        <MemoryRouter initialEntries={["/blog/student"]}>
          <TocHarness html={sixSectionsHtml} />
        </MemoryRouter>,
      );

      const link6 = screen.getByRole("link", { name: "六、尾声" });
      const link5 = screen.getByRole("link", { name: "五、终场哨前的突围" });
      const link3 = screen.getByRole("link", { name: "三、双城奔波" });
      const link4 = screen.getByRole("link", { name: "四、宇宙厂的五个月" });

      // 1) 点击「六、尾声」，模拟耗时 1320ms 的跨屏平滑滚动（每 40ms 一帧，穿越 s1..s5 减速段）：
      // 在 840ms、960ms、1120ms、1280ms 等超过原 800ms 之处，绝不能闪亮「五、终场哨前的突围」！
      fireEvent.click(link6);
      expect(link6).toHaveAttribute("aria-current", "location");

      const totalSteps = 33; // 33 * 40ms = 1320ms
      for (let step = 1; step <= totalSteps; step += 1) {
        // easeOutCubic 曲线：末尾 800ms~1320ms 正好慢速滑过 s5 (scrollY 8520..9095)
        const progress = 1 - Math.pow(1 - step / totalSteps, 3);
        currentScrollY = Math.round(9100 * progress);
        act(() => {
          vi.advanceTimersByTime(40);
          window.dispatchEvent(new Event("scroll"));
        });
        expect(link6).toHaveAttribute("aria-current", "location");
        expect(link5).not.toHaveAttribute("aria-current");
      }

      // 静置 200ms (> 180ms) 收束进入 pinned 态，且即使不改 scrollY 触发 resize 仍稳定锚定在 s6
      act(() => {
        vi.advanceTimersByTime(200);
        window.dispatchEvent(new Event("resize"));
      });
      expect(link6).toHaveAttribute("aria-current", "location");

      // 2) 停稳后用户拖拽浏览器原生滚动条（无 wheel 事件，仅 scrollY 变化 + scroll）至第 3 节，立即解锁并激活第 3 节
      currentScrollY = 3540; // s3 top = 60 <= 88
      act(() => {
        window.dispatchEvent(new Event("scroll"));
      });
      expect(link3).toHaveAttribute("aria-current", "location");

      // 3) 飞行途中用户抓住原生滚动条停在中间章节（点击 s6 后滚到 s4 就停手，未抵达 s6）：
      // 静置 200ms 后到位校验不通过，拒绝错误锚定 s6，当场纠正为 s4
      fireEvent.click(link6);
      expect(link6).toHaveAttribute("aria-current", "location");
      currentScrollY = 5940; // s4 top = 60 <= 88，远未到底
      act(() => {
        vi.advanceTimersByTime(40);
        window.dispatchEvent(new Event("scroll"));
      });
      act(() => {
        vi.advanceTimersByTime(200);
      });
      expect(link4).toHaveAttribute("aria-current", "location");

      // 4) 点击倒数第二节 s5（本来在 scrollY=8520 即可对齐 80px），飞行途中用户把滚动条直接拖到底 (scrollY=9100，s5 top = -500 早已越过 80px)：
      // 触底兜底不得误放行已越过目标线的 s5，停稳核验应清锁并按触底规则高亮末节 s6
      fireEvent.click(link5);
      expect(link5).toHaveAttribute("aria-current", "location");
      currentScrollY = 9100;
      act(() => {
        vi.advanceTimersByTime(40);
        window.dispatchEvent(new Event("scroll"));
      });
      act(() => {
        vi.advanceTimersByTime(200);
      });
      expect(link6).toHaveAttribute("aria-current", "location");

      // 5) 连点 A(s3) -> 3.5s 后改点 B(s6)，且紧接着收到上一轮迟到的 scrollend：
      // B 尚未到位时迟到 scrollend 不得清锁，且到 4.05s（旧锁 4s 上限）时 B 持续滚动仍保持锁定不闪跳
      currentScrollY = 0;
      fireEvent.click(link3);
      for (let i = 0; i < 35; i += 1) {
        currentScrollY += 40;
        act(() => {
          vi.advanceTimersByTime(100);
          window.dispatchEvent(new Event("scroll"));
        });
      }
      // t = 3500ms 改点 s6，随即收到前一次滚动迟到的 scrollend
      fireEvent.click(link6);
      act(() => {
        window.dispatchEvent(new Event("scrollend"));
      });
      // 继续向 s6 滚动跨过 4000ms 至 4300ms（途经 s5: scrollY = 8700）
      for (let i = 0; i < 20; i += 1) {
        currentScrollY = 8550 + i * 10; // 全程位于 s5 区间且未触底
        act(() => {
          vi.advanceTimersByTime(40);
          window.dispatchEvent(new Event("scroll"));
        });
        expect(link6).toHaveAttribute("aria-current", "location");
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("Scroll-Spy 随滚动更新激活项、支持文末兜底，且 70 节长目录仅调整列表容器 scrollTop 而不触发链接 scrollIntoView", () => {
    const headingsHtml = Array.from(
      { length: 70 },
      (_, idx) => `<h2 id="sec-${idx + 1}">第 ${idx + 1} 节</h2>`,
    ).join("");

    let currentActiveIdx = 0;
    const headingRectSpy = vi
      .spyOn(HTMLElement.prototype, "getBoundingClientRect")
      .mockImplementation(function (this: HTMLElement) {
        if (/^H[234]$/.test(this.tagName)) {
          const idx = Number(this.id.replace("sec-", "")) - 1;
          const top = (idx - currentActiveIdx) * 180 + 40;
          return {
            top,
            bottom: top + 32,
            left: 0,
            right: 600,
            width: 600,
            height: 32,
            x: 0,
            y: top,
            toJSON: () => ({}),
          } as DOMRect;
        }
        return {
          top: 0,
          bottom: 0,
          left: 0,
          right: 0,
          width: 0,
          height: 0,
          x: 0,
          y: 0,
          toJSON: () => ({}),
        } as DOMRect;
      });

    const scrollIntoViewSpy = vi.spyOn(HTMLElement.prototype, "scrollIntoView");
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb: FrameRequestCallback) => {
      cb(16);
      return 1;
    });

    render(
      <MemoryRouter initialEntries={["/blog/long"]}>
        <TocHarness html={headingsHtml} />
      </MemoryRouter>,
    );

    const listEl = document.querySelector(".note-toc-list") as HTMLDivElement;
    expect(listEl).not.toBeNull();
    Object.defineProperty(listEl, "clientHeight", { value: 240, configurable: true });
    Object.defineProperty(listEl, "scrollHeight", { value: 2100, configurable: true });
    listEl.scrollTop = 0;

    const item60 = screen.getByRole("link", { name: "第 60 节" });
    Object.defineProperty(item60, "offsetTop", { value: 1680, configurable: true });
    Object.defineProperty(item60, "offsetHeight", { value: 28, configurable: true });

    scrollIntoViewSpy.mockClear();
    currentActiveIdx = 59; // sec-60 top = 40 <= 88
    act(() => {
      window.dispatchEvent(new Event("scroll"));
    });

    expect(item60).toHaveAttribute("aria-current", "location");
    expect(listEl.scrollTop).toBeGreaterThan(0);
    expect(scrollIntoViewSpy).not.toHaveBeenCalled();

    // 模拟滚到页面最底端（末节 sec-70 top 仍 > 88px）：文末兜底激活第 70 节
    Object.defineProperty(window, "innerHeight", { value: 900, configurable: true });
    Object.defineProperty(window, "scrollY", { value: 5100, configurable: true });
    Object.defineProperty(document.documentElement, "scrollHeight", {
      value: 6000,
      configurable: true,
    });
    currentActiveIdx = 67; // sec-70 top = 2 * 180 + 40 = 400 > 88
    act(() => {
      window.dispatchEvent(new Event("scroll"));
    });
    expect(screen.getByRole("link", { name: "第 70 节" })).toHaveAttribute(
      "aria-current",
      "location",
    );

    headingRectSpy.mockRestore();
  });

  it("紧凑视口 (< 1200px) 渲染单行折叠胶囊，支持展开 70 节列表、Escape/外部点击/选条目/灯箱打开自动收起", () => {
    mockMatchMedia(new Set(["(max-width: 1199px)"]));
    const headingsHtml = Array.from(
      { length: 70 },
      (_, idx) =>
        `<h3 id="m-${idx + 1}">${idx === 0 ? "四、宇宙厂的五个月：301 亿 Token 与缩圈的寒意" : `章节 ${idx + 1}`}</h3>`,
    ).join("");

    const { rerender } = render(
      <MemoryRouter initialEntries={["/blog/mobile"]}>
        <TocHarness html={headingsHtml} lightboxOpen={false} />
      </MemoryRouter>,
    );

    expect(document.querySelector(".note-toc-rail")).toBeNull();
    const mobileRoot = document.querySelector(".note-toc-mobile") as HTMLElement;
    expect(mobileRoot).not.toBeNull();

    const toggleBtn = within(mobileRoot).getByRole("button", { name: /目录/ });
    expect(toggleBtn).toHaveAttribute("aria-expanded", "false");
    expect(mobileRoot.querySelector(".note-toc-mobile-current")).toHaveTextContent(
      "四、宇宙厂的五个月：301 亿 Token 与缩圈的寒意",
    );

    // 点击展开：70 个章节首尾均在下拉列表中可达，且 DOM 中仅存在唯一文章目录地标
    fireEvent.click(toggleBtn);
    expect(toggleBtn).toHaveAttribute("aria-expanded", "true");
    const navs = screen.getAllByRole("navigation", { name: "文章目录" });
    expect(navs).toHaveLength(1);
    expect(within(navs[0]).getByRole("link", { name: /四、宇宙厂/ })).toBeInTheDocument();
    expect(within(navs[0]).getByRole("link", { name: "章节 70" })).toBeInTheDocument();

    // Escape 收起并将焦点归还给折叠按钮
    fireEvent.keyDown(document, { key: "Escape" });
    expect(toggleBtn).toHaveAttribute("aria-expanded", "false");
    expect(toggleBtn).toHaveFocus();

    // 再次展开 -> 外部 pointerdown 收起
    fireEvent.click(toggleBtn);
    expect(toggleBtn).toHaveAttribute("aria-expanded", "true");
    fireEvent.pointerDown(document.body);
    expect(toggleBtn).toHaveAttribute("aria-expanded", "false");

    // 再次展开 -> 点击目录项自动收起
    fireEvent.click(toggleBtn);
    fireEvent.click(screen.getByRole("link", { name: "章节 70" }));
    expect(toggleBtn).toHaveAttribute("aria-expanded", "false");

    // 再次展开 -> 灯箱打开时自动收起
    fireEvent.click(toggleBtn);
    expect(toggleBtn).toHaveAttribute("aria-expanded", "true");
    rerender(
      <MemoryRouter initialEntries={["/blog/mobile"]}>
        <TocHarness html={headingsHtml} lightboxOpen={true} />
      </MemoryRouter>,
    );
    expect(toggleBtn).toHaveAttribute("aria-expanded", "false");
  });
});
