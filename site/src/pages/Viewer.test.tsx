import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { BrowserRouter, MemoryRouter, Route, Routes, useLocation } from "react-router";
import { albums } from "../data/albums";
import { awards } from "../data/awards";
import { WaterfallGallery } from "../components/WaterfallGallery";
import Viewer from "./Viewer";
import { __resetFxQuality, getFxQuality, startFxProbe } from "../fx/quality";

const at = (search: string, state?: unknown) =>
  render(
    <MemoryRouter initialEntries={[{ pathname: "/awards/viewer", search, state }]}>
      <Routes>
        <Route path="/awards/viewer" element={<Viewer />} />
        <Route path="/awards" element={<div data-testid="awards-probe" />} />
        <Route path="/" element={<div data-testid="home-probe" />} />
      </Routes>
    </MemoryRouter>,
  );

afterEach(() => {
  window.history.replaceState(null, "", "/");
});

describe("Viewer", () => {
  it("加载完成后提供指向原件的直达链接", () => {
    at("?img=1");
    fireEvent.load(screen.getByAltText(awards[1].alt));
    const link = screen.getByText("查看原件").closest("a");
    expect(link).toHaveAttribute("href", awards[1].src);
    expect(link).toHaveAttribute("target", "_blank");
  });

  it("按 img 参数显示对应大图", () => {
    at("?img=1");
    expect(screen.getByAltText(awards[1].alt)).toHaveAttribute(
      "src",
      awards[1].display,
    );
  });

  it("img 越界或非法显示错误态", () => {
    at("?img=99");
    expect(screen.getByText("图片未找到")).toBeInTheDocument();
    at("?img=abc");
    expect(screen.getAllByText("图片未找到").length).toBeGreaterThan(0);
  });

  it("prev 从 0 环绕到末张，next 从末张环绕到 0", () => {
    at("?img=0");
    fireEvent.click(screen.getByTitle("上一张 (←)"));
    expect(screen.getByAltText(awards[awards.length - 1].alt)).toBeInTheDocument();
    fireEvent.click(screen.getByTitle("下一张 (→)"));
    expect(screen.getByAltText(awards[0].alt)).toBeInTheDocument();
  });

  it("方向键切换、Escape 回主页", () => {
    at("?img=2");
    fireEvent.keyDown(document, { key: "ArrowRight" });
    expect(screen.getByAltText(awards[3].alt)).toBeInTheDocument();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.getByTestId("home-probe")).toBeInTheDocument();
  });

  it("触摸左滑超阈值切下一张，小位移不动", () => {
    at("?img=0");
    // dx = -120（|dx|>50 且水平主导）→ 下一张
    fireEvent.touchStart(document, { touches: [{ clientX: 300, clientY: 100 }] });
    fireEvent.touchEnd(document, { changedTouches: [{ clientX: 180, clientY: 110 }] });
    expect(screen.getByAltText(awards[1].alt)).toBeInTheDocument();
    // dx = -30（|dx|<50）→ 不动
    fireEvent.touchStart(document, { touches: [{ clientX: 300, clientY: 100 }] });
    fireEvent.touchEnd(document, { changedTouches: [{ clientX: 270, clientY: 100 }] });
    expect(screen.getByAltText(awards[1].alt)).toBeInTheDocument();
  });

  it("点击大图回主页", () => {
    at("?img=4");
    fireEvent.click(screen.getByAltText(awards[4].alt));
    expect(screen.getByTestId("home-probe")).toBeInTheDocument();
  });

  it("浏览器标题统一为 王景宏 · 证书画廊 · <证书名>，无效序号回退为 王景宏 · 证书画廊", () => {
    document.title = "王景宏 · 个人主页";
    const { unmount } = at("?img=1");
    expect(document.title).toBe(`王景宏 · 证书画廊 · ${awards[1].alt}`);
    unmount();

    document.title = "王景宏 · 个人主页";
    at("?img=99");
    expect(document.title).toBe("王景宏 · 证书画廊");
  });

  it("证书查看页全站图标统一防回归：进入、翻页与退出均不篡改或替换 #favicon 节点", () => {
    document.getElementById("favicon")?.remove();
    const fav = document.createElement("link");
    fav.rel = "icon";
    fav.id = "favicon";
    fav.type = "image/svg+xml";
    fav.setAttribute("sizes", "any");
    fav.setAttribute("href", "/favicon-shore.svg");
    document.head.appendChild(fav);

    try {
      const { unmount } = at("?img=1");
      expect(document.getElementById("favicon")).toBe(fav);
      expect(fav.getAttribute("href")).toBe("/favicon-shore.svg");

      fireEvent.click(screen.getByTitle("下一张 (→)"));
      expect(document.getElementById("favicon")).toBe(fav);
      expect(fav.getAttribute("href")).toBe("/favicon-shore.svg");

      unmount();
      expect(document.getElementById("favicon")).toBe(fav);
      expect(fav.getAttribute("href")).toBe("/favicon-shore.svg");
    } finally {
      fav.remove();
    }
  });

  it("从 /awards 点击卡片进入后，翻页再关闭回到 /awards，且 history.state 保留 from", () => {
    function StateProbe() {
      const location = useLocation();
      const from =
        typeof location.state === "object" && location.state !== null && "from" in location.state
          ? String((location.state as { from?: unknown }).from)
          : "";
      return <output data-testid="loc-from">{from}</output>;
    }

    window.history.replaceState(null, "", "/awards");
    render(
      <BrowserRouter>
        <StateProbe />
        <Routes>
          <Route path="/awards" element={<WaterfallGallery />} />
          <Route path="/awards/viewer" element={<Viewer />} />
          <Route path="/" element={<div data-testid="home-probe" />} />
        </Routes>
      </BrowserRouter>,
    );

    fireEvent.click(screen.getByAltText(awards[0].alt));
    expect(screen.getByTestId("page-viewer")).toBeInTheDocument();
    expect(screen.getByTestId("loc-from")).toHaveTextContent("/awards");

    // 先点下一张，再按 ArrowLeft，验证 replace 翻页不丢失 location.state 与 window.history.state.usr
    fireEvent.click(screen.getByTitle("下一张 (→)"));
    expect(screen.getByAltText(awards[1].alt)).toBeInTheDocument();
    expect(screen.getByTestId("loc-from")).toHaveTextContent("/awards");
    expect(window.history.state?.usr).toEqual({ from: "/awards" });

    fireEvent.keyDown(document, { key: "ArrowLeft" });
    expect(screen.getByAltText(awards[0].alt)).toBeInTheDocument();
    expect(screen.getByTestId("loc-from")).toHaveTextContent("/awards");
    expect(window.history.state?.usr).toEqual({ from: "/awards" });

    // 触屏左滑翻页同样保留 history.state.usr
    fireEvent.touchStart(document, { touches: [{ clientX: 300, clientY: 100 }] });
    fireEvent.touchEnd(document, { changedTouches: [{ clientX: 180, clientY: 105 }] });
    expect(screen.getByAltText(awards[1].alt)).toBeInTheDocument();
    expect(window.history.state?.usr).toEqual({ from: "/awards" });

    // Escape 关闭回到 /awards，再次点击卡片进入并点击大图关闭同样回到 /awards
    fireEvent.keyDown(document, { key: "Escape" });
    expect(window.location.pathname).toBe("/awards");

    fireEvent.click(screen.getByAltText(awards[2].alt));
    expect(screen.getByTestId("page-viewer")).toBeInTheDocument();
    fireEvent.click(screen.getByAltText(awards[2].alt));
    expect(window.location.pathname).toBe("/awards");
  });

  it.each([
    [{ from: "https://evil.example" }],
    [{ from: "//evil.example" }],
    [{ from: "/unknown" }],
    [undefined],
  ])("非白名单或缺失来源 %o 一律关闭回 /", (badState) => {
    const { unmount } = at("?img=0", badState);
    fireEvent.click(screen.getByAltText(awards[0].alt));
    expect(screen.getByTestId("home-probe")).toBeInTheDocument();
    unmount();
  });

  it("collection='albums' 查看光影图册：标题、原件链接、单图隐藏翻页且关闭回到 /albums", () => {
    render(
      <MemoryRouter initialEntries={[{ pathname: "/albums/viewer", search: "?img=0", state: { from: "/albums" } }]}>
        <Routes>
          <Route path="/albums/viewer" element={<Viewer collection="albums" />} />
          <Route path="/albums" element={<div data-testid="albums-probe" />} />
        </Routes>
      </MemoryRouter>,
    );

    expect(document.title).toBe(`王景宏 · 光影图册 · ${albums[0].alt}`);
    const img = screen.getByAltText(albums[0].alt);
    expect(img).toHaveAttribute("src", albums[0].display);
    if (albums.length === 1) {
      expect(screen.queryByTitle("上一张 (←)")).toBeNull();
      expect(screen.queryByTitle("下一张 (→)")).toBeNull();
    }

    fireEvent.load(img);
    const link = screen.getByText("查看原件").closest("a");
    expect(link).toHaveAttribute("href", albums[0].src);

    // 带日期的光影图册照片在看图器左下角展示格式化日期，且点击日期不误关看图器
    const dateEl = screen.getByText("2026.12.31");
    expect(dateEl.tagName).toBe("TIME");
    expect(dateEl).toHaveAttribute("datetime", albums[0].date);
    fireEvent.click(dateEl);
    expect(screen.getByTestId("page-viewer")).toBeInTheDocument();

    // 单图下按左右键不应重进 loading 态
    fireEvent.keyDown(document, { key: "ArrowRight" });
    expect(screen.getByText("查看原件")).toBeInTheDocument();

    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.getByTestId("albums-probe")).toBeInTheDocument();
  });

  it("证书画廊不带 date 字段时看图器不渲染左下角日期标签", () => {
    const { container } = at("?img=0");
    fireEvent.load(screen.getByAltText(awards[0].alt));
    expect(screen.getByText("查看原件")).toBeInTheDocument();
    expect(container.querySelector(".viewer-date")).toBeNull();
  });
});

describe("Viewer 与帧率探针", () => {
  let queue: FrameRequestCallback[] = [];
  let now = 0;
  const pump = (frameMs: number, n: number) => {
    for (let i = 0; i < n; i++) {
      now += frameMs;
      const batch = queue;
      queue = [];
      batch.forEach((cb) => cb(now));
    }
  };

  beforeEach(() => {
    __resetFxQuality();
    queue = [];
    now = 0;
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      queue.push(cb);
      return queue.length;
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    __resetFxQuality();
  });

  it("停留查看器期间的慢帧不计入采样，离开后重新完整采样", () => {
    startFxProbe(1000, 40);
    pump(16.7, 20); // 采样进行中
    const view = at("?img=1");
    pump(100, 40); // 查看器解码大图的慢帧：旧窗口已丢弃，不会降档
    expect(getFxQuality()).toBe("full");
    expect(queue).toHaveLength(0);
    view.unmount();
    expect(queue).toHaveLength(1); // 离开后重新排队采样
    pump(16.7, 80);
    expect(getFxQuality()).toBe("full");
  });
});
