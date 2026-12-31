import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { ToastProvider } from "../components/ToastProvider";
import * as postersMod from "../components/workshop/gitWrappedPosters";
import type { GitWrappedSummary } from "../data/gitWrapped";
import GitWrapped from "./GitWrapped";

const gitWrappedCss = readFileSync(
  resolve(process.cwd(), "src/pages/GitWrapped.css"),
  "utf8",
);
const workshopShellCss = readFileSync(
  resolve(process.cwd(), "src/components/workshop/WorkshopPageShell.css"),
  "utf8",
);

const MOCK_SUMMARY: GitWrappedSummary = {
  user: {
    login: "ceilf6",
    name: "王景宏",
    avatarDataUrl: null,
    followers: 251,
  },
  year: 2026,
  contributions: {
    total: 18955,
    commits: 13226,
    privateContributions: 3473,
    prs: 1320,
    issues: 738,
    reviews: 71,
    newRepos: 74,
    prevYearTotal: 1336,
    yoyRatio: 14.2,
  },
  calendar: {
    weeks: [[{ date: "2026-06-11", count: 1306, weekday: 4 }]],
    calendarTotal: 18955,
    totalDays: 365,
    activeDays: 365,
    longestStreak: 365,
    continuousStreak: 418,
    peakDay: { date: "2026-06-11", count: 1306 },
    bestMonth: 6,
    bestMonthCount: 7330,
  },
  achievements: {
    totalStars: 1832,
    totalForks: 151,
    topRepoStars: 1081,
    rankGrade: "S",
    topPercent: "Top 0.5%",
    badges: [{ name: "Pull Shark", tier: "×4" }],
  },
  source: "graphql",
};

function renderPage() {
  return render(
    <MemoryRouter initialEntries={["/workshop/git-wrapped"]}>
      <ToastProvider>
        <Routes>
          <Route path="/workshop/git-wrapped" element={<GitWrapped />} />
          <Route path="/workshop" element={<div data-testid="workshop-home" />} />
        </Routes>
      </ToastProvider>
    </MemoryRouter>,
  );
}

describe("GitWrapped 页面", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("复用共享工坊壳层、渲染简洁标题且不出现朋友圈等限定用语，并校验空值与非法 GitHub ID", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    renderPage();

    expect(document.title).toBe("王景宏 · GitHub 年度总结");
    expect(
      screen.getByRole("heading", { level: 1, name: "GitHub 年度总结" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("link", { name: "← 返回数字工坊" }),
    ).toHaveClass("workshop-subpage-back-link");
    expect(document.body.textContent).not.toContain("朋友圈");

    fireEvent.click(screen.getByRole("button", { name: "生成 4 张图片" }));
    expect(screen.getByText("请输入 GitHub ID。")).toBeInTheDocument();
    expect(fetchSpy).not.toHaveBeenCalled();

    fireEvent.change(screen.getByLabelText("GitHub ID"), {
      target: { value: "bad--id" },
    });
    fireEvent.click(screen.getByRole("button", { name: "生成 4 张图片" }));
    expect(screen.getByText(/仅支持 1-39 位/)).toBeInTheDocument();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("输入合法 GitHub ID 后请求后端并展示 4 张图片，支持灯箱查看与 PNG 下载", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(JSON.stringify(MOCK_SUMMARY), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );
    const rasterSpy = vi
      .spyOn(postersMod, "rasterizeSvgToPngBlob")
      .mockResolvedValueOnce(new Blob(["png"], { type: "image/png" }));
    const createUrlSpy = vi
      .spyOn(URL, "createObjectURL")
      .mockReturnValue("blob:mock-poster");
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    const clickSpy = vi
      .spyOn(HTMLAnchorElement.prototype, "click")
      .mockImplementation(() => {});

    renderPage();
    fireEvent.change(screen.getByLabelText("GitHub ID"), {
      target: { value: "@ceilf6" },
    });
    fireEvent.click(screen.getByRole("button", { name: "生成 4 张图片" }));

    await waitFor(() => {
      expect(screen.getByTestId("gitwrapped-results")).toBeInTheDocument();
    });

    expect(fetchSpy).toHaveBeenCalledWith(
      expect.stringMatching(/^\/api\/workshop\/git-wrapped\/\?username=ceilf6&year=\d{4}$/),
      expect.objectContaining({ method: "GET" }),
    );

    expect(screen.getByTestId("gitwrapped-poster-shore")).toBeInTheDocument();
    expect(screen.getByTestId("gitwrapped-poster-midnight")).toBeInTheDocument();
    expect(screen.getByTestId("gitwrapped-poster-swiss")).toBeInTheDocument();
    expect(screen.getByTestId("gitwrapped-poster-forest3d")).toBeInTheDocument();

    // 点击查看大图弹出公共 ImageLightbox
    fireEvent.click(screen.getByRole("button", { name: "查看大图：瑞士极简" }));
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "关闭" }));
    expect(screen.queryByRole("dialog")).toBeNull();

    // 点击下载 PNG 导出
    const downloadBtns = screen.getAllByRole("button", { name: "下载 PNG" });
    expect(downloadBtns).toHaveLength(4);
    fireEvent.click(downloadBtns[2]);

    await waitFor(() => {
      expect(rasterSpy).toHaveBeenCalledTimes(1);
    });
    expect(createUrlSpy).toHaveBeenCalledTimes(1);
    expect(clickSpy).toHaveBeenCalledTimes(1);
    expect(await screen.findByTestId("site-toast")).toHaveTextContent("已下载 瑞士极简 PNG");
  });

  it("上游返回 404 时仅展示内联错误横幅且不重复弹出错误 Toast，且新查询失败会清理旧用户结果", async () => {
    vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        new Response(JSON.stringify(MOCK_SUMMARY), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ code: "user_not_found", message: "未找到 GitHub 用户 @ghostx。" }),
          { status: 404, headers: { "Content-Type": "application/json" } },
        ),
      );

    renderPage();
    fireEvent.change(screen.getByLabelText("GitHub ID"), {
      target: { value: "ceilf6" },
    });
    fireEvent.click(screen.getByRole("button", { name: "生成 4 张图片" }));
    expect(await screen.findByTestId("gitwrapped-results")).toBeInTheDocument();

    // 再查一个不存在的用户 B：应立刻清理旧海报并仅展示内联错误横幅（无 Toast 重复播报）
    fireEvent.change(screen.getByLabelText("GitHub ID"), {
      target: { value: "ghostx" },
    });
    fireEvent.click(screen.getByRole("button", { name: "生成 4 张图片" }));

    const errBanner = await screen.findByTestId("gitwrapped-error-banner");
    expect(errBanner).toHaveAttribute("role", "alert");
    expect(errBanner).toHaveTextContent("未找到 GitHub 用户 @ghostx。");
    expect(screen.queryByTestId("gitwrapped-results")).toBeNull();
    expect(screen.queryByTestId("site-toast")).toBeNull();
  });

  it("后端 503 service_unavailable 渲染内联语义黄维护横幅（role=status），不弹自动消失的错误 Toast", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          code: "service_unavailable",
          message: "GitHub 年度总结服务维护中，请稍后再试。",
        }),
        { status: 503, headers: { "Content-Type": "application/json" } },
      ),
    );

    renderPage();
    fireEvent.change(screen.getByLabelText("GitHub ID"), {
      target: { value: "ceilf6" },
    });
    fireEvent.click(screen.getByRole("button", { name: "生成 4 张图片" }));

    const warnBanner = await screen.findByTestId("gitwrapped-maintenance-banner");
    expect(warnBanner).toHaveAttribute("role", "status");
    expect(warnBanner).toHaveTextContent("GitHub 年度总结服务维护中，请稍后再试。");
    expect(screen.queryByTestId("gitwrapped-error-banner")).toBeNull();
    expect(screen.queryByTestId("site-toast")).toBeNull();
  });

  it("GitWrapped.css 与 WorkshopPageShell.css 全部颜色复用 tokens.css 令牌，不含裸色字面量", () => {
    for (const css of [gitWrappedCss, workshopShellCss]) {
      expect(css).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
      expect(css).not.toMatch(/\brgba?\(\s*\d+/i);
      expect(css).not.toMatch(/\bhsla?\(\s*\d+/i);
    }
    expect(gitWrappedCss).toContain("var(--status-warn-bg)");
    expect(gitWrappedCss).toContain("var(--status-warn-border)");
  });
});
