import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from "react-router";
import Note from "./Note";

/** 每次 loadNoteHtml 调用都暴露 resolve/reject 句柄,由测试手控返回时序
    (模拟原子部署后 chunk 404、慢网下新旧请求乱序返回)。 */
const { inflight } = vi.hoisted(() => ({
  inflight: new Map<string, { resolve: (html: string) => void; reject: (e: unknown) => void }>(),
}));

vi.mock("../data/notes", () => {
  const meta = (slug: string) => ({
    slug,
    title: `标题${slug}`,
    date: "2026-07-01",
    summary: "摘要",
    source: slug === "a" ? "稀土掘金" : "站内",
    sourceUrl: slug === "a" ? "https://juejin.cn/post/1" : "",
  });
  return {
    notes: [meta("a"), meta("b")],
    loadNoteHtml: (slug: string) =>
      new Promise<string>((resolve, reject) => {
        inflight.set(slug, { resolve, reject });
      }),
  };
});

function defaultApiResponse(url: string): Response {
  if (url === "/api/me/") {
    return new Response(
      JSON.stringify({
        user: null,
        csrfToken: "test-csrf",
        guestCommentsAllowed: true,
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  }
  return new Response(JSON.stringify({ items: [], nextBefore: null }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

function Nav({ to }: { to: string }) {
  const navigate = useNavigate();
  return <button onClick={() => navigate(to)}>nav:{to}</button>;
}

const at = (path: string) =>
  render(
    <MemoryRouter initialEntries={[path]}>
      <Nav to="/blog/a" />
      <Nav to="/blog/b" />
      <Routes>
        <Route path="/blog/:slug" element={<Note />} />
      </Routes>
    </MemoryRouter>,
  );

/** 手控句柄触发 → 微任务排空 → React 提交,全程包在 act 内 */
const settle = (fn: () => void) =>
  act(async () => {
    fn();
    await Promise.resolve();
  });

beforeEach(() => {
  vi.spyOn(globalThis, "fetch").mockImplementation((input) =>
    Promise.resolve(defaultApiResponse(String(input))),
  );
});

afterEach(() => {
  inflight.clear();
  vi.restoreAllMocks();
});

describe("Note 正文加载与评论区挂载边界", () => {
  it("chunk 加载失败渲染错误态,不永久停留「加载中」,且不挂载评论区", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    at("/blog/a");
    expect(screen.getByRole("link", { name: "← 博客论坛" })).toHaveAttribute("href", "/blog");
    expect(document.title).toBe("王景宏 · 博客论坛 · 标题a");
    expect(screen.queryByRole("heading", { name: "评论" })).toBeNull();

    await settle(() => inflight.get("a")!.reject(new Error("x")));
    expect(screen.getByText(/加载失败/)).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "评论" })).toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("slug 切换后乱序返回:旧文迟到的正文不得覆盖新文,切换首帧不提前拉取新文评论", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    at("/blog/a");
    expect(screen.getByText(/加载中/)).toBeInTheDocument();
    const lateA = inflight.get("a")!;

    fireEvent.click(screen.getByText("nav:/blog/b"));
    expect(screen.getByText(/加载中/)).toBeInTheDocument();

    await settle(() => inflight.get("b")!.resolve("<p>正文B</p>"));
    expect(screen.getByText("正文B")).toBeInTheDocument();
    expect(await screen.findByRole("heading", { name: "评论" })).toBeInTheDocument();
    expect(
      await screen.findByText("还没有评论，欢迎留下第一条讨论。"),
    ).toBeInTheDocument();
    expect(
      await screen.findByText("当前未登录，将以「未登录用户」身份直接发表"),
    ).toBeInTheDocument();
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(fetchSpy).toHaveBeenCalledWith(
      "/api/notes/b/comments/",
      expect.objectContaining({ method: "GET" }),
    );

    // a 的旧请求此刻才回来:alive 守卫必须吞掉它
    await settle(() => lateA.resolve("<p>正文A</p>"));
    expect(screen.getByText("正文B")).toBeInTheDocument();
    expect(screen.queryByText("正文A")).toBeNull();

    // 切回 a 开新一轮加载:首帧同步回到 loading,正文 a 尚未完成前不拉取 /api/notes/a/comments/
    fireEvent.click(screen.getByText("nav:/blog/a"));
    expect(screen.getByText(/加载中/)).toBeInTheDocument();
    expect(screen.queryByText("正文B")).toBeNull();
    expect(screen.queryByRole("heading", { name: "评论" })).toBeNull();
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it("评论接口失败时仅评论区降级提示,札记正文仍正常阅读", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation((input) => {
      const url = String(input);
      if (url === "/api/me/") {
        return Promise.resolve(defaultApiResponse(url));
      }
      return Promise.reject(new Error("api 502"));
    });
    at("/blog/a");

    await settle(() => inflight.get("a")!.resolve("<p>独立可读的正文A</p>"));
    expect(screen.getByText("独立可读的正文A")).toBeInTheDocument();
    expect(
      await screen.findByText("评论暂时无法读取，请稍后重试。"),
    ).toBeInTheDocument();
    expect(screen.getByText("独立可读的正文A")).toBeInTheDocument();
  });
});

describe("Note 配图点击放大", () => {
  const ready = async () => {
    at("/blog/a");
    await settle(() =>
      inflight.get("a")!.resolve(
        '<figure class="note-gallery"><img alt="甲" src="/a.webp"><img alt="乙" src="/b.webp"></figure>'
          + '<p>正文 <a href="https://x.y"><img alt="链图" src="/l.webp"></a></p>',
      ),
    );
  };

  it("点击正文配图打开全屏查看,Esc 关闭", async () => {
    await ready();
    expect(screen.queryByRole("dialog")).toBeNull();
    fireEvent.click(screen.getByAltText("乙"));
    const dialog = screen.getByRole("dialog", { name: "乙" });
    expect(dialog.querySelector("img")).toHaveAttribute("src", "/b.webp");
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("灯箱打开期间 <html> 带 is-lightbox-open,Esc 或点击关闭后移除", async () => {
    const root = document.documentElement;
    await ready();
    expect(root).not.toHaveClass("is-lightbox-open");
    fireEvent.click(screen.getByAltText("乙"));
    expect(root).toHaveClass("is-lightbox-open");
    fireEvent.keyDown(document, { key: "Escape" });
    expect(root).not.toHaveClass("is-lightbox-open");
    fireEvent.click(screen.getByAltText("甲"));
    expect(root).toHaveClass("is-lightbox-open");
    fireEvent.click(screen.getByRole("button", { name: "关闭" }));
    expect(root).not.toHaveClass("is-lightbox-open");
  });

  it("灯箱打开时路由卸载也移除 is-lightbox-open", async () => {
    const root = document.documentElement;
    await ready();
    fireEvent.click(screen.getByAltText("乙"));
    expect(root).toHaveClass("is-lightbox-open");
    cleanup();
    expect(root).not.toHaveClass("is-lightbox-open");
  });

  it("点击遮罩任意处关闭;点击正文文字或链接内的图片不打开", async () => {
    await ready();
    fireEvent.click(screen.getByText(/正文/));
    fireEvent.click(screen.getByAltText("链图"));
    expect(screen.queryByRole("dialog")).toBeNull();
    fireEvent.click(screen.getByAltText("甲"));
    fireEvent.click(screen.getByRole("dialog"));
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("键盘可达:配图可聚焦,Enter 打开后焦点进关闭按钮、背景 inert,关闭后焦点回到原图", async () => {
    await ready();
    const img = screen.getByAltText("甲");
    expect(img).toHaveAttribute("tabindex", "0");
    // 辅助技术可识别的放大入口:按钮角色 + 描述操作的名称;链接图片保持原样
    expect(screen.getByRole("button", { name: "查看大图：甲" })).toBe(img);
    expect(screen.getByAltText("链图")).not.toHaveAttribute("tabindex");
    expect(screen.getByAltText("链图")).not.toHaveAttribute("role");
    img.focus();
    fireEvent.keyDown(img, { key: "Enter" });
    const close = screen.getByRole("button", { name: "关闭" });
    expect(close).toHaveFocus();
    // 背景整体 inert:焦点无论如何(含点击图片后落到 body)都无法 Tab 回遮罩后方
    const dialog = screen.getByRole("dialog");
    const background = [...document.body.children].filter((el) => !el.contains(dialog));
    expect(background.length).toBeGreaterThan(0);
    background.forEach((el) => expect(el).toHaveAttribute("inert"));
    fireEvent.click(close);
    expect(screen.queryByRole("dialog")).toBeNull();
    background.forEach((el) => expect(el).not.toHaveAttribute("inert"));
    expect(img).toHaveFocus();
  });

  it("原尺寸切换是可聚焦按钮(鼠标点击与键盘均可),不关闭弹层", async () => {
    await ready();
    fireEvent.click(screen.getByAltText("甲"));
    const dialog = screen.getByRole("dialog", { name: "甲" });
    const toggle = screen.getByRole("button", { name: "原尺寸" });
    expect(toggle).toHaveAttribute("aria-pressed", "false");
    expect(toggle.querySelector("img")).toHaveAttribute("src", "/a.webp");
    fireEvent.click(toggle);
    expect(dialog).toHaveClass("is-full");
    expect(screen.getByRole("button", { name: "原尺寸" })).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(toggle);
    expect(screen.getByRole("dialog")).not.toHaveClass("is-full");
  });

  it("空 alt 的配图:放大入口与弹层都有兜底的可访问名称", async () => {
    at("/blog/a");
    await settle(() =>
      inflight.get("a")!.resolve('<figure class="note-figure"><img alt="" src="/e.webp"></figure>'),
    );
    fireEvent.click(screen.getByRole("button", { name: "查看大图" }));
    expect(screen.getByRole("dialog", { name: "查看配图" })).toBeInTheDocument();
  });
});

function NoteLocationProbe() {
  const loc = useLocation();
  return (
    <output data-testid="note-loc-probe">
      {JSON.stringify({ pathname: loc.pathname, hash: loc.hash, state: loc.state })}
    </output>
  );
}

const atEntry = (entry: string | { pathname: string; hash?: string; state?: unknown }) =>
  render(
    <MemoryRouter initialEntries={[entry]}>
      <Nav to="/blog/a" />
      <Nav to="/blog/b" />
      <Routes>
        <Route
          path="/blog/:slug"
          element={
            <>
              <Note />
              <NoteLocationProbe />
            </>
          }
        />
      </Routes>
    </MemoryRouter>,
  );

describe("Note 文章侧边目录（TOC）与锚点深链集成", () => {
  it("含小标题札记渲染唯一目录地标、保持 .note-foot 与评论区在 .note 主列内，点击目录跳转并保留路由 state", async () => {
    const scrollIntoViewSpy = vi.spyOn(HTMLElement.prototype, "scrollIntoView");
    atEntry({ pathname: "/blog/a", state: { from: "/blog" } });

    await settle(() =>
      inflight.get("a")!.resolve(
        '<h2 id="一-引言">一、引言</h2><p>段落1</p><h3 id="1-运行外壳-获取输入">1. 运行外壳、获取输入</h3><p>段落2</p>',
      ),
    );

    const layout = document.querySelector(".note-layout");
    expect(layout).toHaveClass("note-layout--with-toc");
    const navs = screen.getAllByRole("navigation", { name: "文章目录" });
    expect(navs).toHaveLength(1);

    const articleEl = document.querySelector("article.note")!;
    expect(articleEl.querySelector(".note-foot")).not.toBeNull();
    expect(await screen.findByRole("heading", { name: "评论" })).toBeInTheDocument();
    expect(articleEl.querySelector(".note-comments")).not.toBeNull();

    fireEvent.click(screen.getByRole("link", { name: "1. 运行外壳、获取输入" }));
    expect(scrollIntoViewSpy).toHaveBeenCalledWith({
      behavior: "smooth",
      block: "start",
    });

    const loc = JSON.parse(screen.getByTestId("note-loc-probe").textContent!);
    expect(loc.state).toEqual({ from: "/blog" });
    expect(decodeURIComponent(loc.hash)).toBe("#1-运行外壳-获取输入");
  });

  it("无小标题短文不挂载任何目录节点且不加 note-layout--with-toc", async () => {
    atEntry("/blog/a");
    await settle(() => inflight.get("a")!.resolve("<p>纯短文无小标题</p>"));

    expect(screen.getByText("纯短文无小标题")).toBeInTheDocument();
    expect(screen.queryByRole("navigation", { name: "文章目录" })).toBeNull();
    expect(document.querySelector(".note-toc-rail")).toBeNull();
    expect(document.querySelector(".note-toc-mobile")).toBeNull();
    expect(document.querySelector(".note-layout")).not.toHaveClass("note-layout--with-toc");
  });

  it("从含目录札记切往另一篇时 loading 帧立即清空旧目录，新文就绪后更新为新目录", async () => {
    atEntry("/blog/a");
    await settle(() => inflight.get("a")!.resolve('<h2 id="甲章">甲章</h2>'));
    expect(screen.getByRole("link", { name: "甲章" })).toBeInTheDocument();

    fireEvent.click(screen.getByText("nav:/blog/b"));
    expect(screen.getByText(/加载中/)).toBeInTheDocument();
    expect(screen.queryByRole("navigation", { name: "文章目录" })).toBeNull();

    await settle(() => inflight.get("b")!.resolve('<h3 id="乙节">乙节</h3>'));
    expect(screen.queryByRole("link", { name: "甲章" })).toBeNull();
    expect(screen.getByRole("link", { name: "乙节" })).toBeInTheDocument();
  });

  it("携带初始 #hash（含数字开头与中文编码）进入时异步正文就绪后自动定位，畸形 % 编码安全容错不抛错", async () => {
    const scrollIntoViewSpy = vi.spyOn(HTMLElement.prototype, "scrollIntoView");
    atEntry("/blog/a#1-%E8%BF%90%E8%A1%8C%E5%A4%96%E5%A3%B3-%E8%8E%B7%E5%8F%96%E8%BE%93%E5%85%A5");

    await settle(() =>
      inflight.get("a")!.resolve(
        '<h2 id="导读">导读</h2><h4 id="1-运行外壳-获取输入">1. 运行外壳、获取输入</h4>',
      ),
    );

    expect(scrollIntoViewSpy).toHaveBeenCalledWith({
      behavior: "auto",
      block: "start",
    });
    expect(screen.getByRole("link", { name: "1. 运行外壳、获取输入" })).toHaveAttribute(
      "aria-current",
      "location",
    );

    cleanup();
    scrollIntoViewSpy.mockClear();

    // 畸形百分号编码不抛错、不触发无效滚动、正文正常展示
    atEntry("/blog/b#%E0%A4%A");
    await settle(() => inflight.get("b")!.resolve('<h2 id="正常章节">正常章节</h2>'));
    expect(screen.getByRole("heading", { name: "正常章节" })).toBeInTheDocument();
    expect(scrollIntoViewSpy).not.toHaveBeenCalled();
  });

  it("紧凑视口下展开目录后点开正文配图灯箱，窄屏目录弹层自动收起", async () => {
    const prevMatchMedia = window.matchMedia;
    window.matchMedia = vi.fn((query: string) => ({
      matches: query === "(max-width: 1199px)",
      media: query,
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    })) as unknown as typeof window.matchMedia;

    try {
      atEntry("/blog/a");
      await settle(() =>
        inflight.get("a")!.resolve(
          '<h2 id="图解章节">图解章节</h2><figure class="note-figure"><img alt="架构图" src="/arch.webp"></figure>',
        ),
      );

      const toggleBtn = screen.getByRole("button", { name: /目录/ });
      fireEvent.click(toggleBtn);
      expect(toggleBtn).toHaveAttribute("aria-expanded", "true");

      fireEvent.click(screen.getByAltText("架构图"));
      expect(screen.getByRole("dialog", { name: "架构图" })).toBeInTheDocument();
      expect(toggleBtn).toHaveAttribute("aria-expanded", "false");
    } finally {
      window.matchMedia = prevMatchMedia;
    }
  });

  it("Note.css 定义高于 global.css h2[id] 权重的响应式 scroll-margin-top 与 >=1200px 主列防溢出规则", () => {
    const css = readFileSync(resolve(__dirname, "./Note.css"), "utf8");
    expect(css).toMatch(
      /\.note-layout\s+\.note-body\s+h2[\s\S]*?scroll-margin-top:\s*calc\(var\(--site-header-h\)\s*\+\s*24px\)/,
    );
    expect(css).toMatch(
      /@media\s*\(max-width:\s*1199px\)[\s\S]*?\.note-layout--with-toc\s+\.note-body\s+h2[\s\S]*?scroll-margin-top:\s*calc\(var\(--site-header-h\)\s*\+\s*var\(--note-toc-mobile-h\)\s*\+\s*24px\)/,
    );
    expect(css).toMatch(
      /@media\s*\(min-width:\s*1200px\)[\s\S]*?\.note-layout--with-toc\s*>\s*\.note\s*\{[\s\S]*?width:\s*100%[\s\S]*?max-width:\s*720px/,
    );
  });
});
