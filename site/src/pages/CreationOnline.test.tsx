import { afterEach, describe, expect, it, vi } from "vitest";
import { act, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { ToastProvider } from "../components/ToastProvider";
import { SessionProvider } from "../session/SessionProvider";
import CreationOnline from "./CreationOnline";

function renderCreationOnline() {
  return render(
    <MemoryRouter initialEntries={["/creation/online"]}>
      <SessionProvider>
        <ToastProvider>
          <CreationOnline />
        </ToastProvider>
      </SessionProvider>
    </MemoryRouter>,
  );
}

describe("CreationOnline 实时同步会话列表页", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("渲染多状态会话卡片（含已归档/离线永久留存会话与站主可见性标记）", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation((input) => {
      const url = String(input);
      if (url === "/api/me/") {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              user: { id: 1, displayName: "王景宏", isCommentAdmin: true },
              csrfToken: "csrf-owner",
              guestCommentsAllowed: true,
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          ),
        );
      }
      if (url === "/api/creation/sessions/") {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              sessions: [
                {
                  slug: "harness-study",
                  title: "Agent harness 研究",
                  subtitle: "多卡并行评测实时进展",
                  sourceTool: "agy",
                  workspaceLabel: "~/Desktop/workspace/demo-project",
                  effectiveStatus: "running",
                  stepCount: 412,
                  lastHeartbeatAt: "2026-12-11T08:30:00Z",
                  lastActivityAt: "2026-12-11T08:29:50Z",
                  requiresPasscode: true,
                  unlocked: false,
                  unlockMethod: null,
                  isPublished: true,
                  isListed: true,
                },
                {
                  slug: "archived-pilot",
                  title: "阶段一预实验记录",
                  subtitle: "已完成会话永久归档保留",
                  sourceTool: "claude",
                  workspaceLabel: "~/Desktop/workspace/pilot",
                  effectiveStatus: "archived",
                  stepCount: 96,
                  lastHeartbeatAt: "2026-12-01T10:00:00Z",
                  lastActivityAt: "2026-12-01T10:00:00Z",
                  requiresPasscode: false,
                  unlocked: true,
                  unlockMethod: "public",
                  isPublished: true,
                  isListed: false,
                },
              ],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          ),
        );
      }
      return Promise.reject(new Error(`Unexpected fetch: ${url}`));
    });

    renderCreationOnline();

    const activeCard = await screen.findByTestId("creation-session-card-harness-study");
    expect(activeCard).toHaveAttribute("href", "/creation/online/harness-study");
    expect(activeCard).not.toHaveTextContent("实时运行中");
    expect(activeCard).not.toHaveTextContent("在线待命");
    expect(activeCard).toHaveClass("is-locked");
    expect(activeCard).toHaveTextContent("需授权码或授权账号");
    expect(activeCard.querySelector(".creation-access-chip")).toHaveClass("is-locked");
    expect(activeCard.querySelector(".creation-session-enter")).toHaveClass("is-locked");
    expect(activeCard).toHaveTextContent("已发布 · 列表可见");

    const archivedCard = screen.getByTestId("creation-session-card-archived-pilot");
    expect(archivedCard).not.toHaveClass("is-locked");
    expect(archivedCard).not.toHaveTextContent("已归档留存");
    expect(archivedCard).toHaveTextContent("公开会话");
    expect(archivedCard.querySelector(".creation-access-chip")).not.toHaveClass("is-locked");
    expect(archivedCard.querySelector(".creation-session-enter")).not.toHaveClass("is-locked");
    expect(archivedCard).toHaveTextContent("已发布 · 未列出");
  });

  it("收到 Nginx HTML 503 时展示持久内联维护横幅且零 Toast，退避恢复 200 后自动收起横幅", async () => {
    vi.useFakeTimers();
    let sessionsCalls = 0;

    vi.spyOn(globalThis, "fetch").mockImplementation((input) => {
      const url = String(input);
      if (url === "/api/me/") {
        return Promise.resolve(
          new Response(
            JSON.stringify({ user: null, csrfToken: "csrf-1", guestCommentsAllowed: true }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          ),
        );
      }
      if (url === "/api/creation/sessions/") {
        sessionsCalls += 1;
        if (sessionsCalls === 1) {
          return Promise.resolve(
            new Response("<html><body>503 Maintenance</body></html>", {
              status: 503,
              headers: { "Content-Type": "text/html" },
            }),
          );
        }
        if (sessionsCalls === 2) {
          return Promise.resolve(
            new Response("<html><body>502 Bad Gateway</body></html>", {
              status: 502,
              headers: { "Content-Type": "text/html" },
            }),
          );
        }
        return Promise.resolve(
          new Response(
            JSON.stringify({
              sessions: [
                {
                  slug: "harness-study",
                  title: "恢复后的毕设会话",
                  subtitle: "",
                  sourceTool: "agy",
                  workspaceLabel: "~/Desktop/workspace/demo-project",
                  effectiveStatus: "idle",
                  stepCount: 18,
                  lastHeartbeatAt: "2026-12-11T08:30:00Z",
                  lastActivityAt: "2026-12-11T08:30:00Z",
                  requiresPasscode: false,
                  unlocked: true,
                  unlockMethod: "public",
                },
              ],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          ),
        );
      }
      return Promise.reject(new Error(`Unexpected fetch: ${url}`));
    });

    renderCreationOnline();

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(screen.getByTestId("creation-maintenance-banner")).toBeInTheDocument();
    expect(screen.queryAllByTestId("site-toast")).toHaveLength(0);

    // 第 1 次 15s 探测遇到重启窗口 502：仍保持维护横幅并排入第 2 次 30s 退避探测
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_100);
    });
    expect(screen.getByTestId("creation-maintenance-banner")).toBeInTheDocument();

    // 第 2 次 30s 退避探测返回 200 自动恢复
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_100);
    });

    expect(screen.queryByTestId("creation-maintenance-banner")).toBeNull();
    expect(screen.getByTestId("creation-session-card-harness-study")).toHaveTextContent(
      "恢复后的毕设会话",
    );
    expect(screen.queryAllByTestId("site-toast")).toHaveLength(0);
  });
});
