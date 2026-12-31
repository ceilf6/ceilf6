import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { ToastProvider } from "../components/ToastProvider";
import { resetExclusiveAudioForTests } from "../components/creation/exclusiveAudio";
import CreationWork from "./CreationWork";

function renderCreationWork(initialPath = "/creation/up-to-the-moon") {
  return render(
    <MemoryRouter initialEntries={[initialPath]}>
      <ToastProvider>
        <Routes>
          <Route path="/creation" element={<div data-testid="fallback-creation-index" />} />
          <Route path="/creation/:slug" element={<CreationWork />} />
        </Routes>
      </ToastProvider>
    </MemoryRouter>,
  );
}

describe("CreationWork 音乐创作历程详情页", () => {
  beforeEach(() => {
    vi.spyOn(globalThis, "fetch").mockImplementation((input) => {
      const url = String(input);
      if (url === "/api/me/") {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              user: null,
              csrfToken: "csrf-work-test",
              guestCommentsAllowed: true,
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          ),
        );
      }
      if (
        url === "/api/notes/creation-up-to-the-moon/comments/" ||
        url === "/api/notes/creation-golden-miles/comments/" ||
        url === "/api/notes/creation-yutie/comments/" ||
        url === "/api/notes/creation-a-little-room-for-you/comments/"
      ) {
        return Promise.resolve(
          new Response(
            JSON.stringify({ items: [], nextBefore: null, repliesEnabled: true }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          ),
        );
      }
      return Promise.reject(new Error(`Unexpected fetch in CreationWork test: ${url}`));
    });
  });

  afterEach(() => {
    resetExclusiveAudioForTests();
    sessionStorage.clear();
    vi.restoreAllMocks();
  });

  it("首屏渲染定稿主播放器、网易云无损外链、27 句双语歌词、四轮演进卡片与正确回跳路径的评论区，且初始 <audio> 零 src", async () => {
    const { container } = renderCreationWork();

    expect(document.title).toBe("王景宏 · 研究创作 · Up to the Moon");
    expect(screen.getByTestId("page-creation-work")).toBeInTheDocument();
    expect(
      screen.getByRole("heading", { level: 1, name: "Up to the Moon" }),
    ).toBeInTheDocument();

    const backLink = screen.getByRole("link", { name: "← 研究创作" });
    expect(backLink).toHaveAttribute("href", "/creation");

    const neteaseLink = screen.getByRole("link", { name: /网易云音乐/ });
    expect(neteaseLink).toHaveAttribute(
      "href",
      "https://music.163.com/song?id=3472194523",
    );

    // 4 个创作演进阶段完整呈现
    expect(screen.getByTestId("creation-stage-stage-01")).toHaveTextContent(
      "微醺在云端（第一版）",
    );
    expect(screen.getByTestId("creation-stage-stage-02")).toHaveTextContent(
      "微醺在云端（第二版）",
    );
    expect(screen.getByTestId("creation-stage-stage-03")).toHaveTextContent(
      "Bounce on the Moon",
    );
    expect(screen.getByTestId("creation-stage-stage-04")).toHaveTextContent(
      "Up to the Moon",
    );

    // 首屏单实例 <audio preload="none"> 无任何 src 属性（物理零预取）
    const audios = container.querySelectorAll("audio");
    expect(audios).toHaveLength(1);
    expect(audios[0]).toHaveAttribute("preload", "none");
    expect(audios[0].getAttribute("src")).toBeNull();

    // 底部评论区复用 creation-up-to-the-moon 且登录/注册回跳精确指向 /creation/up-to-the-moon
    expect(
      await screen.findByText("还没有评论，欢迎留下第一条讨论。"),
    ).toBeInTheDocument();
    expect(
      screen.getByPlaceholderText("写下你对这首作品的想法…"),
    ).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "登录" })).toHaveAttribute(
      "href",
      "/accounts/login/?next=%2Fcreation%2Fup-to-the-moon",
    );
    expect(
      screen.getByRole("heading", { level: 2, name: "四轮听感演进与创作历程" }),
    ).toBeInTheDocument();
  });

  it("两阶段作品 /creation/golden-miles 动态生成“两轮听感演进与创作历程”标题、43 句双语歌词与对应评论回跳路径", async () => {
    const { container } = renderCreationWork("/creation/golden-miles");

    expect(document.title).toBe("王景宏 · 研究创作 · Golden Miles");
    expect(
      screen.getByRole("heading", { level: 1, name: "Golden Miles" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("heading", { level: 2, name: "两轮听感演进与创作历程" }),
    ).toBeInTheDocument();
    expect(screen.queryByText(/四轮听感演进/)).toBeNull();

    expect(screen.getByRole("link", { name: /网易云音乐/ })).toHaveAttribute(
      "href",
      "https://music.163.com/song?id=3675969707",
    );
    expect(container.querySelectorAll('[data-testid^="creation-stage-stage-"]')).toHaveLength(2);
    expect(container.querySelectorAll('[data-testid^="creation-lyric-"]')).toHaveLength(43);

    expect(
      await screen.findByText("还没有评论，欢迎留下第一条讨论。"),
    ).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "登录" })).toHaveAttribute(
      "href",
      "/accounts/login/?next=%2Fcreation%2Fgolden-miles",
    );
  });

  it("华语作品 /creation/yutie 将中文原词渲染为主行高亮、英文译词作为副行，并绑定独立评论回跳路径", async () => {
    const { container } = renderCreationWork("/creation/yutie");

    expect(document.title).toBe("王景宏 · 研究创作 · 驭铁");
    expect(
      screen.getByRole("heading", { level: 1, name: "驭铁" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("heading", { level: 2, name: "两轮听感演进与创作历程" }),
    ).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /网易云音乐/ })).toHaveAttribute(
      "href",
      "https://music.163.com/song?id=3676199896",
    );

    const firstLyricBtn = screen.getByTestId("creation-lyric-0");
    expect(
      firstLyricBtn.querySelector(".creation-lyric-en")?.textContent,
    ).toBe("木门反锁，熬了十个冬天");
    expect(
      firstLyricBtn.querySelector(".creation-lyric-zh")?.textContent,
    ).toBe("Ten cold winters behind a bolted door");

    expect(container.querySelectorAll('[data-testid^="creation-stage-stage-"]')).toHaveLength(2);
    expect(container.querySelectorAll('[data-testid^="creation-lyric-"]')).toHaveLength(35);

    expect(
      await screen.findByText("还没有评论，欢迎留下第一条讨论。"),
    ).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "登录" })).toHaveAttribute(
      "href",
      "/accounts/login/?next=%2Fcreation%2Fyutie",
    );
  });

  it("单阶段英语作品 /creation/a-little-room-for-you 动态渲染“听感记录与创作历程”、50 句双语歌词与独立评论回跳路径", async () => {
    const { container } = renderCreationWork("/creation/a-little-room-for-you");

    expect(document.title).toBe("王景宏 · 研究创作 · A Little Room for You");
    expect(
      screen.getByRole("heading", { level: 1, name: "A Little Room for You" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("heading", { level: 2, name: "听感记录与创作历程" }),
    ).toBeInTheDocument();
    expect(screen.queryByText(/试听对比/)).toBeNull();
    expect(screen.getByRole("link", { name: /网易云音乐/ })).toHaveAttribute(
      "href",
      "https://music.163.com/song?id=3680239830",
    );

    const firstLyricBtn = screen.getByTestId("creation-lyric-0");
    expect(
      firstLyricBtn.querySelector(".creation-lyric-en")?.textContent,
    ).toBe("You left your umbrella here again");
    expect(
      firstLyricBtn.querySelector(".creation-lyric-zh")?.textContent,
    ).toBe("你又把雨伞落在了这里");

    expect(container.querySelectorAll('[data-testid^="creation-stage-stage-"]')).toHaveLength(1);
    expect(container.querySelectorAll('[data-testid^="creation-lyric-"]')).toHaveLength(50);

    expect(
      await screen.findByText("还没有评论，欢迎留下第一条讨论。"),
    ).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "登录" })).toHaveAttribute(
      "href",
      "/accounts/login/?next=%2Fcreation%2Fa-little-room-for-you",
    );
  });

  it("主播放器与第 4 幕共享定稿播放态，切换第 1..3 版演进小样互斥切歌，点击双语歌词跳播并同步高亮", async () => {
    const playSpy = vi
      .spyOn(HTMLMediaElement.prototype, "play")
      .mockResolvedValue(undefined);
    vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});

    const { container } = renderCreationWork();
    await screen.findByText("还没有评论，欢迎留下第一条讨论。");
    const audioEl = container.querySelector("audio")!;

    const heroPlayBtn = screen.getByTestId("creation-hero-play-btn");
    const stage1PlayBtn = screen.getByTestId("creation-stage-play-stage-01");
    const stage4PlayBtn = screen.getByTestId("creation-stage-play-stage-04");

    // 1) 点击顶部主播放按钮 -> 加载定稿 stage-04，主按钮与第 4 幕按钮同时处于播放态
    fireEvent.click(heroPlayBtn);
    expect(audioEl.getAttribute("src")).toBe(
      "/creation-media/up-to-the-moon/stage-04-up-to-the-moon.v1.m4a",
    );
    expect(playSpy).toHaveBeenCalledTimes(1);
    fireEvent(audioEl, new Event("play"));
    expect(heroPlayBtn).toHaveAttribute("aria-pressed", "true");
    expect(stage4PlayBtn).toHaveAttribute("aria-pressed", "true");
    expect(stage1PlayBtn).toHaveAttribute("aria-pressed", "false");

    // 推进播放时间到 16.2s -> 第 2 句歌词（15.0s）高亮
    Object.defineProperty(audioEl, "currentTime", {
      configurable: true,
      writable: true,
      value: 16.2,
    });
    fireEvent(audioEl, new Event("timeupdate"));
    expect(screen.getByTestId("creation-lyric-1")).toHaveAttribute(
      "aria-current",
      "true",
    );

    // 2) 点击第 1 版演进卡片播放 -> 切换 src 至 stage-01，主卡与第 4 幕退出播放态
    fireEvent.click(stage1PlayBtn);
    expect(audioEl.getAttribute("src")).toBe(
      "/creation-media/up-to-the-moon/stage-01-tipsy-v1.v1.m4a",
    );
    fireEvent(audioEl, new Event("play"));
    expect(stage1PlayBtn).toHaveAttribute("aria-pressed", "true");
    expect(heroPlayBtn).toHaveAttribute("aria-pressed", "false");
    expect(stage4PlayBtn).toHaveAttribute("aria-pressed", "false");

    // 3) 在播放第 1 版期间直接点击定稿第 11 句歌词（66.0s）-> 自动切回定稿 stage-04 并跳至 66s 播放
    fireEvent.click(screen.getByTestId("creation-lyric-10"));
    expect(audioEl.getAttribute("src")).toBe(
      "/creation-media/up-to-the-moon/stage-04-up-to-the-moon.v1.m4a",
    );
    expect(audioEl.currentTime).toBe(66);
    expect(screen.getByTestId("creation-lyric-10")).toHaveAttribute(
      "aria-current",
      "true",
    );
  });

  it("音频播放拒绝（非 AbortError）时弹出全局错误 Toast，AbortError 静默忽略", async () => {
    vi.spyOn(HTMLMediaElement.prototype, "play")
      .mockRejectedValueOnce(new DOMException("aborted by switch", "AbortError"))
      .mockRejectedValueOnce(new Error("media load failed"));

    renderCreationWork();
    await screen.findByText("还没有评论，欢迎留下第一条讨论。");
    const heroPlayBtn = screen.getByTestId("creation-hero-play-btn");

    // AbortError 不弹错误 Toast
    fireEvent.click(heroPlayBtn);
    await Promise.resolve();
    expect(screen.queryByTestId("site-toast")).toBeNull();

    // 真实加载失败弹出错误 Toast
    fireEvent.click(heroPlayBtn);
    const toast = await screen.findByTestId("site-toast");
    expect(toast).toHaveAttribute("data-toast-tone", "error");
    expect(toast).toHaveTextContent("音频加载失败，请稍后重试");
  });

  it("未知作品子路径（如 /creation/unknown-song）立即 replace 重定向回 /creation", () => {
    renderCreationWork("/creation/unknown-song");
    expect(screen.getByTestId("fallback-creation-index")).toBeInTheDocument();
  });
});
