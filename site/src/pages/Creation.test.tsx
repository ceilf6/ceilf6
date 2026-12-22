import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router";
import { ToastProvider } from "../components/ToastProvider";
import { resetExclusiveAudioForTests } from "../components/creation/exclusiveAudio";
import Creation from "./Creation";

const creationCss = readFileSync(
  resolve(process.cwd(), "src/pages/Creation.css"),
  "utf8",
);

describe("Creation 研究创作总览页", () => {
  afterEach(() => {
    resetExclusiveAudioForTests();
    vi.restoreAllMocks();
  });

  it("渲染标题、设置 document.title，同时展示实时同步卡片与 Up to the Moon 音乐作品卡片（无 <a> 嵌套 <button>、首屏零音频 src）", () => {
    const { container } = render(
      <MemoryRouter initialEntries={["/creation"]}>
        <Creation />
      </MemoryRouter>,
    );

    expect(document.title).toBe("王景宏 · 研究创作");
    expect(screen.getByRole("heading", { level: 1, name: "研究创作" })).toBeInTheDocument();

    const onlineCard = screen.getByTestId("creation-card-online");
    expect(onlineCard).toHaveAttribute("href", "/creation/online");
    expect(onlineCard).toHaveTextContent("实时同步");

    const reportCard = screen.getByTestId("creation-card-harness-study");
    expect(reportCard).toHaveAttribute("href", "/creation/harness-study");
    expect(reportCard).toHaveTextContent("实验可视化看板");

    const randomCard = screen.getByTestId("creation-card-random");
    expect(randomCard).toHaveAttribute("href", "/creation/random");
    expect(randomCard).toHaveTextContent("随机灵感");
    expect(randomCard).not.toHaveTextContent("音乐盲盒");

    // 置顶顺序契约：实时同步 -> 阶段数据 -> 随机灵感 -> 音乐单曲列表
    const grid = screen.getByLabelText("研究创作入口列表");
    const cardIds = Array.from(grid.children).map((el) =>
      el.getAttribute("data-testid"),
    );
    expect(cardIds.slice(0, 3)).toEqual([
      "creation-card-online",
      "creation-card-harness-study",
      "creation-card-random",
    ]);
    expect(cardIds.length).toBeGreaterThan(3);
    expect(grid.children[3].tagName).toBe("ARTICLE");

    const musicCard = screen.getByTestId("creation-card-up-to-the-moon");
    expect(musicCard.tagName).toBe("ARTICLE");
    expect(musicCard).toHaveTextContent("2026-12-11");
    expect(musicCard).toHaveTextContent("Up to the Moon");

    const mainLink = screen.getByRole("link", { name: "Up to the Moon" });
    expect(mainLink).toHaveAttribute("href", "/creation/up-to-the-moon");

    const playBtn = screen.getByTestId("creation-play-up-to-the-moon");
    expect(playBtn.tagName).toBe("BUTTON");
    expect(playBtn.closest("a")).toBeNull();

    const audioEl = container.querySelector("audio");
    expect(audioEl).not.toBeNull();
    expect(audioEl).toHaveAttribute("preload", "none");
    expect(audioEl?.getAttribute("src")).toBeNull();
  });

  it("在卡片原地点击播放/暂停按钮按需赋 src 且不触发路由跳转，播放失败触发全局错误 Toast", async () => {
    function LocationProbe() {
      const loc = useLocation();
      return <output data-testid="loc-probe">{loc.pathname}</output>;
    }

    const playSpy = vi
      .spyOn(HTMLMediaElement.prototype, "play")
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error("decode error"));
    const pauseSpy = vi
      .spyOn(HTMLMediaElement.prototype, "pause")
      .mockImplementation(() => {});

    const { container } = render(
      <MemoryRouter initialEntries={["/creation"]}>
        <ToastProvider>
          <LocationProbe />
          <Creation />
        </ToastProvider>
      </MemoryRouter>,
    );

    const audioEl = container.querySelector("audio")!;
    const playBtn = screen.getByTestId("creation-play-up-to-the-moon");

    // 首次点击播放：按需写入定稿 .v1.m4a 路径并留在 /creation
    fireEvent.click(playBtn);
    expect(audioEl.getAttribute("src")).toBe(
      "/creation-media/up-to-the-moon/stage-04-up-to-the-moon.v1.m4a",
    );
    expect(playSpy).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("loc-probe")).toHaveTextContent("/creation");

    // 模拟浏览器触发 play 事件进入播放态，再点击暂停
    fireEvent(audioEl, new Event("play"));
    expect(playBtn).toHaveAttribute("aria-pressed", "true");

    fireEvent.click(playBtn);
    expect(pauseSpy).toHaveBeenCalledTimes(1);
    fireEvent(audioEl, new Event("pause"));
    expect(playBtn).toHaveAttribute("aria-pressed", "false");

    // 再次点击模拟播放异常 -> 弹出全局错误 Toast
    fireEvent.click(playBtn);
    const toast = await screen.findByTestId("site-toast");
    expect(toast).toHaveAttribute("data-toast-tone", "error");
    expect(toast).toHaveTextContent("音频加载失败，请稍后重试");
  });

  it("Creation.css 100% 复用 tokens.css 变量、具备键盘 focus-visible 焦点环且保持二级页标准顶部留白", () => {
    expect(creationCss).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
    expect(creationCss).not.toMatch(/\brgba?\(\s*\d+/i);
    expect(creationCss).not.toMatch(/\bhsla?\(\s*\d+/i);
    expect(creationCss).toContain("calc(var(--site-header-h) + 32px)");
    expect(creationCss).toContain(".creation-card-main-link:focus-visible::after");
    expect(creationCss).toContain(".creation-card-play-btn:focus-visible");
  });
});
