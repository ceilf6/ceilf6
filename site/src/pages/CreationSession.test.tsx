import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { ToastProvider } from "../components/ToastProvider";
import { SessionProvider } from "../session/SessionProvider";
import type { SyncedStep } from "../data/creation";
import { notifyCreationSessionUnlocked } from "../data/creationUnlockSync";
import CreationSession, {
  extractPeerDisplayModel,
  extractResearcherDisplayModel,
  extractResearcherSummary,
  isReaderStep,
  isResearcherStep,
  resolveCollapsiblePeerRole,
} from "./CreationSession";

function makeStep(
  stepIndex: number,
  revision: number,
  contentMd: string,
  extra: Partial<SyncedStep> = {},
): SyncedStep {
  return {
    stepIndex,
    revision,
    kind: "assistant",
    status: "done",
    createdAtSource: "2026-12-11T08:00:00Z",
    modelName: "gemini-4-carbon-high",
    thinkingText: "",
    toolCalls: [],
    contentMd,
    inputTokens: 100,
    outputTokens: 50,
    cacheReadTokens: 20,
    updatedAt: "2026-12-11T08:00:00Z",
    ...extra,
  };
}

function makeUnlockedSessionJson(overrides: Record<string, unknown> = {}) {
  return {
    slug: "harness-study",
    title: "Agent harness 研究",
    subtitle: "",
    sourceTool: "agy",
    workspaceLabel: "~/Desktop/workspace/demo-project",
    effectiveStatus: "running",
    stepCount: 200,
    lastHeartbeatAt: "2026-12-11T08:30:00Z",
    lastActivityAt: "2026-12-11T08:30:00Z",
    requiresPasscode: true,
    unlocked: true,
    unlockMethod: "cookie_passcode",
    generation: "0123456789abcdef",
    currentRevision: 200,
    reportedState: "running",
    gitBranch: "main",
    activeModel: "Gemini 4 Carbon (High)",
    agentCount: 4,
    runningTasks: [
      {
        id: "t1",
        title: "python3 run_benchmark_suite.py --workers 4",
        startedAt: "06:36:35",
        status: "running",
      },
    ],
    omittedTaskCount: 3,
    ...overrides,
  };
}

function renderSessionRoute(initialEntry = "/creation/online/harness-study") {
  return render(
    <MemoryRouter initialEntries={[initialEntry]}>
      <SessionProvider>
        <ToastProvider>
          <Routes>
            <Route path="/creation/online/:slug" element={<CreationSession />} />
          </Routes>
        </ToastProvider>
      </SessionProvider>
    </MemoryRouter>,
  );
}

describe("CreationSession 实时研究会话终端页", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("解锁表单：空口令触发内联字段校验且零 Toast；403 invalid_passcode、429 Retry-After 弹错误 Toast；403 csrf_failed 静默刷新 /api/me/ 重试解锁成功", async () => {
    let unlockAttempt = 0;
    let meCalls = 0;

    vi.spyOn(globalThis, "fetch").mockImplementation((input) => {
      const url = String(input);
      if (url === "/api/me/") {
        meCalls += 1;
        return Promise.resolve(
          new Response(
            JSON.stringify({
              user: null,
              csrfToken: meCalls === 1 ? "stale-csrf" : "refreshed-csrf",
              guestCommentsAllowed: true,
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          ),
        );
      }
      if (url.startsWith("/api/creation/sessions/harness-study/?mode=full")) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              session: makeUnlockedSessionJson({ stepCount: 1, dialogueCount: 1, currentRevision: 1 }),
              steps: [
                makeStep(0, 1, "实验初始化完成。", {
                  thinkingText: "先检查无判分泄漏边界 ADR-0013",
                  toolCalls: [{ name: "read_file", status: "done", summary: "docs/adr/0013.md" }],
                }),
              ],
              pagination: {
                generation: "0123456789abcdef",
                currentRevision: 1,
                hasMoreHistory: false,
                nextBeforeStepIndex: null,
                newestStepIndex: 0,
              },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          ),
        );
      }
      if (url.startsWith("/api/creation/sessions/harness-study/?") || url === "/api/creation/sessions/harness-study/") {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              session: {
                slug: "harness-study",
                title: "Agent harness 研究",
                subtitle: "受保护会话",
                sourceTool: "agy",
                workspaceLabel: "~/Desktop/workspace/demo-project",
                effectiveStatus: "running",
                stepCount: 12,
                lastHeartbeatAt: "2026-12-11T08:30:00Z",
                lastActivityAt: "2026-12-11T08:30:00Z",
                requiresPasscode: true,
                unlocked: false,
                unlockMethod: null,
              },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          ),
        );
      }
      if (url.startsWith("/api/creation/sessions/harness-study/unlock/")) {
        unlockAttempt += 1;
        if (unlockAttempt === 1) {
          return Promise.resolve(
            new Response(
              JSON.stringify({ error: "invalid_passcode", message: "授权码无效或已过期。" }),
              { status: 403, headers: { "Content-Type": "application/json" } },
            ),
          );
        }
        if (unlockAttempt === 2) {
          return Promise.resolve(
            new Response(
              JSON.stringify({ error: "rate_limited", message: "请求过于频繁" }),
              {
                status: 429,
                headers: {
                  "Content-Type": "application/json",
                  "Retry-After": "45",
                },
              },
            ),
          );
        }
        if (unlockAttempt === 3) {
          return Promise.resolve(
            new Response(
              JSON.stringify({ code: "csrf_failed", message: "CSRF 已过期" }),
              { status: 403, headers: { "Content-Type": "application/json" } },
            ),
          );
        }
        return Promise.resolve(
          new Response(
            JSON.stringify({
              session: makeUnlockedSessionJson({ stepCount: 1, currentRevision: 1 }),
              steps: [
                makeStep(0, 1, "实验初始化完成。", {
                  thinkingText: "先检查无判分泄漏边界 ADR-0013",
                  toolCalls: [{ name: "read_file", status: "done", summary: "docs/adr/0013.md" }],
                }),
              ],
              pagination: {
                generation: "0123456789abcdef",
                currentRevision: 1,
                hasMoreHistory: false,
                nextBeforeStepIndex: null,
                newestStepIndex: 0,
              },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          ),
        );
      }
      return Promise.reject(new Error(`Unexpected fetch: ${url}`));
    });

    renderSessionRoute();

    expect(await screen.findByTestId("creation-session-locked")).toBeInTheDocument();

    // 1) 空/空白授权码：内联报错，0 次解锁请求，0 个 Toast
    const submitBtn = screen.getByRole("button", { name: "解锁会话" });
    fireEvent.click(submitBtn);
    expect(screen.getByTestId("creation-passcode-field-error")).toHaveTextContent(
      "请输入访问授权码。",
    );
    expect(unlockAttempt).toBe(0);
    expect(screen.queryAllByTestId("site-toast")).toHaveLength(0);

    // 2) 错误授权码：弹 error Toast
    const input = screen.getByLabelText("访问授权码");
    fireEvent.change(input, { target: { value: "WRONGPASS123" } });
    fireEvent.click(submitBtn);
    await waitFor(() => {
      const toasts = screen.getAllByTestId("site-toast");
      expect(toasts.some((t) => t.textContent?.includes("授权码无效或已过期"))).toBe(true);
    });

    // 3) 429 Retry-After：错误 Toast 包含 45 秒提示
    fireEvent.change(input, { target: { value: "RETRY429PASS" } });
    fireEvent.click(submitBtn);
    await waitFor(() => {
      const toasts = screen.getAllByTestId("site-toast");
      expect(toasts.some((t) => t.textContent?.includes("45"))).toBe(true);
    });

    // 4) 第 3 次返回 403 csrf_failed -> 自动刷新 /api/me/ 并重试第 4 次成功进入终端
    fireEvent.change(input, { target: { value: "VALIDPASS789" } });
    fireEvent.click(submitBtn);

    expect(await screen.findByTestId("creation-session-terminal")).toBeInTheDocument();
    expect(unlockAttempt).toBe(4);
    expect(meCalls).toBe(2);

    // 校验后台任务抽屉、omittedTaskCount 提示与 Thought 折叠展开
    expect(screen.getByTestId("creation-running-tasks-drawer")).toHaveTextContent(
      "run_benchmark_suite.py",
    );
    expect(screen.getByTestId("creation-omitted-tasks-notice")).toHaveTextContent(
      "另有 3 项后台任务已省略",
    );

    // 默认进入纯对话视图：正文可见，但中间 Thought 与 toolCalls 自动隐藏不干扰阅读
    expect(screen.getByText("实验初始化完成。")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Thought/ })).toBeNull();
    expect(screen.queryByText(/read_file/)).toBeNull();

    // 点击右上角「查看完整轨迹」切换至 full 视图后可展开查看 Thought 与工具调用
    fireEvent.click(screen.getByTestId("creation-view-mode-toggle"));
    const thoughtBtn = await screen.findByRole("button", { name: /Thought/ });
    expect(screen.getByText(/read_file/)).toBeInTheDocument();
    expect(screen.queryByTestId("step-thought-0")).toBeNull();
    fireEvent.click(thoughtBtn);
    expect(screen.getByTestId("step-thought-0")).toHaveTextContent("ADR-0013");
  });

  it("窗口前修订暂存与无断层翻页 + resyncRequired 代次切换彻底清场（旧代次暂存绝不回流）", async () => {
    let activeGen = "aaaa1111bbbb2222";
    let pollRound = 0;

    const rangeSteps = (start: number, endInclusive: number, revOffset: number, tag: string) => {
      const list: SyncedStep[] = [];
      for (let i = start; i <= endInclusive; i += 1) {
        list.push(makeStep(i, revOffset + i, `${tag}-step-${i}`));
      }
      return list;
    };

    vi.spyOn(globalThis, "fetch").mockImplementation((input) => {
      const url = String(input);
      if (url === "/api/me/") {
        return Promise.resolve(
          new Response(
            JSON.stringify({ user: null, csrfToken: "csrf-ok", guestCommentsAllowed: true }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          ),
        );
      }
      if (url.startsWith("/api/creation/sessions/harness-study/?") || url === "/api/creation/sessions/harness-study/") {
        const isGenA = activeGen === "aaaa1111bbbb2222";
        return Promise.resolve(
          new Response(
            JSON.stringify({
              session: makeUnlockedSessionJson({
                generation: activeGen,
                currentRevision: 200,
              }),
              steps: rangeSteps(120, 199, 1, isGenA ? "genA" : "genB"),
              pagination: {
                generation: activeGen,
                currentRevision: 200,
                hasMoreHistory: true,
                nextBeforeStepIndex: 120,
                newestStepIndex: 199,
              },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          ),
        );
      }
      if (url.includes("/steps/?") && url.includes("since_revision=")) {
        pollRound += 1;
        if (pollRound === 1) {
          // 第 1 轮增量轮询（genA）：返回窗口前的第 10 步修订（rev 999）与窗口内新增的第 200 步（rev 201）
          return Promise.resolve(
            new Response(
              JSON.stringify({
                resyncRequired: false,
                session: makeUnlockedSessionJson({
                  generation: "aaaa1111bbbb2222",
                  currentRevision: 202,
                }),
                steps: [
                  makeStep(10, 999, "genA-STALE-STASHED-STEP-10"),
                  makeStep(200, 201, "genA-live-step-200"),
                ],
                pagination: {
                  generation: "aaaa1111bbbb2222",
                  currentRevision: 202,
                  nextRevision: 202,
                  hasMoreRevisions: false,
                },
              }),
              { status: 200, headers: { "Content-Type": "application/json" } },
            ),
          );
        }
        if (pollRound === 2) {
          // 第 2 轮触发代次切换 resyncRequired -> 切到 genB
          activeGen = "cccc3333dddd4444";
          return Promise.resolve(
            new Response(
              JSON.stringify({
                resyncRequired: true,
                session: makeUnlockedSessionJson({
                  generation: activeGen,
                  currentRevision: 200,
                }),
                steps: [],
                pagination: {
                  generation: activeGen,
                  currentRevision: 200,
                  nextRevision: 200,
                  hasMoreRevisions: false,
                  hasMoreHistory: false,
                  nextBeforeStepIndex: null,
                },
              }),
              { status: 200, headers: { "Content-Type": "application/json" } },
            ),
          );
        }
        // 第 3 轮在 genB 下暂存 genB 的第 10 步最新修订（rev 350）
        return Promise.resolve(
          new Response(
            JSON.stringify({
              resyncRequired: false,
              session: makeUnlockedSessionJson({
                generation: activeGen,
                currentRevision: 350,
              }),
              steps: [makeStep(10, 350, "genB-FRESH-PROMOTED-STEP-10")],
              pagination: {
                generation: activeGen,
                currentRevision: 350,
                nextRevision: 350,
                hasMoreRevisions: false,
              },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          ),
        );
      }
      if (url.includes("/steps/?") && url.includes("before=120")) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              resyncRequired: false,
              steps: rangeSteps(40, 119, 1, "genB"),
              pagination: {
                generation: activeGen,
                currentRevision: 200,
                hasMoreHistory: true,
                nextBeforeStepIndex: 40,
              },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          ),
        );
      }
      if (url.includes("/steps/?") && url.includes("before=40")) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              resyncRequired: false,
              steps: rangeSteps(0, 39, 1, "genB"),
              pagination: {
                generation: activeGen,
                currentRevision: 200,
                hasMoreHistory: false,
                nextBeforeStepIndex: null,
              },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          ),
        );
      }
      return Promise.reject(new Error(`Unexpected fetch: ${url}`));
    });

    renderSessionRoute();

    // 首屏展示 genA 120..199
    expect(await screen.findByTestId("creation-step-120")).toHaveTextContent("genA-step-120");
    expect(screen.queryByTestId("creation-step-10")).toBeNull();

    // 第 1 次点击「立即拉取更新」：第 200 步立刻出现，但窗口前的第 10 步仅暂存不产生孤立断层
    fireEvent.click(screen.getByRole("button", { name: /立即拉取更新/ }));
    expect(await screen.findByTestId("creation-step-200")).toHaveTextContent(
      "genA-live-step-200",
    );
    expect(screen.queryByTestId("creation-step-10")).toBeNull();

    // 第 2 次拉取收到 resyncRequired -> 清空 genA 暂存并重拉 genB 首屏（120..199）
    fireEvent.click(screen.getByRole("button", { name: /立即拉取更新/ }));
    await waitFor(() => {
      expect(screen.getByTestId("creation-step-120")).toHaveTextContent("genB-step-120");
    });
    expect(screen.queryByTestId("creation-step-200")).toBeNull();

    // 第 3 次拉取在 genB 下暂存第 10 步最新修订（rev 350），仍不提前渲染断层
    fireEvent.click(screen.getByRole("button", { name: /立即拉取更新/ }));
    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.queryByTestId("creation-step-10")).toBeNull();

    // 点击「⇈ 连续加载至会话开篇」翻完 40..119 与 0..39：无断层展示 0..199，且第 10 步精确展示 genB 最新暂存而非旧 genA 暂存
    fireEvent.click(screen.getByRole("button", { name: /连续加载至会话开篇/ }));
    expect(await screen.findByTestId("creation-step-0")).toHaveTextContent("genB-step-0");
    expect(screen.getByTestId("creation-step-10")).toHaveTextContent(
      "genB-FRESH-PROMOTED-STEP-10",
    );
    expect(screen.getByTestId("creation-step-10")).not.toHaveTextContent("genA-STALE");
    expect(screen.queryByTestId("creation-history-pagination")).toBeNull();
  });

  it("终端运行期间收到 HTML 503 时立即清空已加载正文并渲染内联维护横幅且零 Toast", async () => {
    let pollFailed503 = false;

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
      if (url.startsWith("/api/creation/sessions/harness-study/?") || url === "/api/creation/sessions/harness-study/") {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              session: makeUnlockedSessionJson({ stepCount: 1, currentRevision: 1 }),
              steps: [makeStep(0, 1, "敏感课题实验正文内容")],
              pagination: {
                generation: "0123456789abcdef",
                currentRevision: 1,
                hasMoreHistory: false,
                nextBeforeStepIndex: null,
                newestStepIndex: 0,
              },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          ),
        );
      }
      if (url.includes("/steps/?")) {
        pollFailed503 = true;
        return Promise.resolve(
          new Response("<html><body>503 Service Unavailable</body></html>", {
            status: 503,
            headers: { "Content-Type": "text/html" },
          }),
        );
      }
      return Promise.reject(new Error(`Unexpected fetch: ${url}`));
    });

    renderSessionRoute();
    expect(await screen.findByText("敏感课题实验正文内容")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /立即拉取更新/ }));
    expect(
      await screen.findByTestId("creation-session-maintenance-banner"),
    ).toBeInTheDocument();
    expect(pollFailed503).toBe(true);
    expect(screen.queryByText("敏感课题实验正文内容")).toBeNull();
    expect(screen.queryAllByTestId("site-toast")).toHaveLength(0);
  });

  it("进页自动拉到底部与双向自动跟随状态机：上滑暂停、滑回底部恢复、手动开启「自动跟随最新输出」立即归底持续跟随，且隐藏 CLI 标签", async () => {
    vi.useFakeTimers();
    let stepsPollCount = 0;
    const scrollSpy = vi.fn();
    Element.prototype.scrollIntoView = scrollSpy;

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
      if (url.startsWith("/api/creation/sessions/harness-study/?") || url === "/api/creation/sessions/harness-study/") {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              session: makeUnlockedSessionJson({ stepCount: 1, currentRevision: 1 }),
              steps: [makeStep(0, 1, "初始步骤 0")],
              pagination: {
                generation: "0123456789abcdef",
                currentRevision: 1,
                hasMoreHistory: false,
                nextBeforeStepIndex: null,
                newestStepIndex: 0,
              },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          ),
        );
      }
      if (url.includes("/steps/?") && url.includes("since_revision=")) {
        stepsPollCount += 1;
        return Promise.resolve(
          new Response(
            JSON.stringify({
              resyncRequired: false,
              session: makeUnlockedSessionJson({
                stepCount: 1 + stepsPollCount,
                currentRevision: 1 + stepsPollCount,
              }),
              steps: [makeStep(stepsPollCount, 1 + stepsPollCount, `增量步骤-${stepsPollCount}`)],
              pagination: {
                generation: "0123456789abcdef",
                currentRevision: 1 + stepsPollCount,
                nextRevision: 1 + stepsPollCount,
                hasMoreRevisions: false,
              },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          ),
        );
      }
      return Promise.reject(new Error(`Unexpected fetch: ${url}`));
    });

    // 模拟真实长页面几何高度（总高 4000px，视口高 800px）
    let mockScrollY = 3200;
    Object.defineProperty(window, "innerHeight", { value: 800, configurable: true, writable: true });
    Object.defineProperty(window, "scrollY", {
      get: () => mockScrollY,
      configurable: true,
    });
    Object.defineProperty(document.documentElement, "scrollHeight", {
      value: 4000,
      configurable: true,
    });
    vi.spyOn(window, "scrollTo").mockImplementation((arg1?: ScrollToOptions | number, arg2?: number) => {
      const targetTop = typeof arg1 === "object" && arg1 !== null ? (arg1.top ?? 0) : (arg2 ?? 0);
      mockScrollY = Math.min(3200, Math.max(0, targetTop));
    });

    renderSessionRoute();
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.getByText("初始步骤 0")).toBeInTheDocument();
    expect(screen.queryByText(/Antigravity CLI/)).toBeNull();

    // 1) 进页首屏默认开启「● 自动跟随最新输出」并立即拉到底部最新处
    const followBtn = screen.getByTestId("creation-auto-follow-toggle");
    expect(followBtn).toHaveAttribute("aria-pressed", "true");
    const sideDock = screen.getByTestId("creation-side-dock");
    expect(sideDock.parentElement).toBe(document.body);
    expect(followBtn).toHaveTextContent("自动跟随最新输出");
    expect(scrollSpy).toHaveBeenCalledTimes(1);

    // 2) 停留在底部时：连续点击 3 次「立即拉取更新」（单飞合并为 1 次请求）并自动跟随滚动
    const manualBtn = screen.getByRole("button", { name: /立即拉取更新/ });
    await act(async () => {
      fireEvent.click(manualBtn);
      fireEvent.click(manualBtn);
      fireEvent.click(manualBtn);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(stepsPollCount).toBe(1);
    expect(screen.getByText("增量步骤-1")).toBeInTheDocument();
    expect(scrollSpy).toHaveBeenCalledTimes(2);

    // 3) 用户往上滑动离开底部 -> 自动关闭跟随（○ 自动跟随最新输出），新消息到来不再强行拉回底部
    await act(async () => {
      mockScrollY = 1200;
      window.dispatchEvent(new Event("scroll"));
    });
    expect(followBtn).toHaveAttribute("aria-pressed", "false");
    expect(followBtn).toHaveTextContent("自动跟随最新输出");

    await act(async () => {
      fireEvent.click(manualBtn);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(stepsPollCount).toBe(2);
    expect(screen.getByText("增量步骤-2")).toBeInTheDocument();
    expect(scrollSpy).toHaveBeenCalledTimes(2);

    // 4) 用户重新向下滑回底部 -> 自动恢复跟随（● 自动跟随最新输出），后续更新继续自动跟随
    await act(async () => {
      mockScrollY = 3190;
      window.dispatchEvent(new Event("scroll"));
    });
    expect(followBtn).toHaveAttribute("aria-pressed", "true");

    await act(async () => {
      fireEvent.click(manualBtn);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(stepsPollCount).toBe(3);
    expect(scrollSpy).toHaveBeenCalledTimes(3);

    // 5) 再次往上滑离底部后，手动点击「○ 自动跟随最新输出」按钮开启 -> 立即滚回底部并在 15s 轮询时持续跟随
    await act(async () => {
      mockScrollY = 900;
      window.dispatchEvent(new Event("scroll"));
    });
    expect(followBtn).toHaveAttribute("aria-pressed", "false");
    await act(async () => {
      fireEvent.click(followBtn);
    });
    expect(followBtn).toHaveAttribute("aria-pressed", "true");
    expect(scrollSpy).toHaveBeenCalledTimes(4);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_100);
    });
    expect(stepsPollCount).toBe(4);
    expect(scrollSpy).toHaveBeenCalledTimes(5);

    Object.defineProperty(document.documentElement, "scrollHeight", {
      value: 0,
      configurable: true,
    });
    mockScrollY = 0;
  });

  it("维护态连续退避恢复：503 -> 502（重启窗口）-> 200 自动恢复且不卡死在维护横幅", async () => {
    vi.useFakeTimers();
    let detailCalls = 0;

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
      if (url.startsWith("/api/creation/sessions/harness-study/?") || url === "/api/creation/sessions/harness-study/") {
        detailCalls += 1;
        if (detailCalls === 1) {
          return Promise.resolve(
            new Response("<html><body>503 Maintenance</body></html>", {
              status: 503,
              headers: { "Content-Type": "text/html" },
            }),
          );
        }
        if (detailCalls === 2) {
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
              session: makeUnlockedSessionJson({ stepCount: 1, currentRevision: 1 }),
              steps: [makeStep(0, 1, "重启恢复后的会话正文")],
              pagination: {
                generation: "0123456789abcdef",
                currentRevision: 1,
                hasMoreHistory: false,
                nextBeforeStepIndex: null,
                newestStepIndex: 0,
              },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          ),
        );
      }
      return Promise.reject(new Error(`Unexpected fetch: ${url}`));
    });

    renderSessionRoute();
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.getByTestId("creation-session-maintenance-banner")).toBeInTheDocument();

    // 15s 后第 2 次请求遇到 502：不卡死，继续排 30s 退避探测
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_100);
    });
    expect(detailCalls).toBe(2);
    expect(screen.getByTestId("creation-session-maintenance-banner")).toBeInTheDocument();

    // 30s 后第 3 次请求返回 200：自动退出维护态并渲染会话正文
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_100);
    });
    expect(detailCalls).toBe(3);
    expect(screen.queryByTestId("creation-session-maintenance-banner")).toBeNull();
    expect(screen.getByText("重启恢复后的会话正文")).toBeInTheDocument();
  });


  it("默认纯对话视图与完整执行轨迹双向切换（含 ?view=full 直链初始化与纯对话分页文案）", async () => {
    const requestedUrls: string[] = [];

    vi.spyOn(globalThis, "fetch").mockImplementation((input) => {
      const url = String(input);
      requestedUrls.push(url);
      if (url === "/api/me/") {
        return Promise.resolve(
          new Response(
            JSON.stringify({ user: null, csrfToken: "csrf-1", guestCommentsAllowed: true }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          ),
        );
      }
      if (url.includes("mode=dialogue") && !url.includes("/steps/")) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              session: makeUnlockedSessionJson({
                stepCount: 3922,
                dialogueCount: 295,
                currentRevision: 3922,
              }),
              steps: [
                makeStep(10, 11, "老师说的 Master-Slave 是什么意思？", { kind: "user" }),
                makeStep(15, 16, "Master-Slave 是主从分工架构。", {
                  thinkingText: "内部思考不应在纯对话显示",
                  toolCalls: [{ name: "run_command", status: "done", summary: "ls" }],
                }),
              ],
              pagination: {
                generation: "0123456789abcdef",
                currentRevision: 3922,
                hasMoreHistory: true,
                nextBeforeStepIndex: 10,
                newestStepIndex: 15,
              },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          ),
        );
      }
      if (url.includes("mode=full") && !url.includes("/steps/")) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              session: makeUnlockedSessionJson({
                stepCount: 3922,
                dialogueCount: 295,
                currentRevision: 3922,
              }),
              steps: [
                makeStep(10, 11, "老师说的 Master-Slave 是什么意思？", { kind: "user" }),
                makeStep(11, 12, "工具回执输出", { kind: "tool" }),
                makeStep(15, 16, "Master-Slave 是主从分工架构。", {
                  thinkingText: "完整轨迹可见内部思考",
                  toolCalls: [{ name: "run_command", status: "done", summary: "ls" }],
                }),
              ],
              pagination: {
                generation: "0123456789abcdef",
                currentRevision: 3922,
                hasMoreHistory: false,
                nextBeforeStepIndex: null,
                newestStepIndex: 15,
              },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          ),
        );
      }
      return Promise.reject(new Error(`Unexpected URL: ${url}`));
    });

    const view = renderSessionRoute("/creation/online/harness-study");

    // 1) 默认加载 mode=dialogue：只展示输入与正式回复，隐藏 #stepIndex / in-out tokens / Thought / toolCalls
    expect(await screen.findByText("Master-Slave 是主从分工架构。")).toBeInTheDocument();
    expect(screen.getByText("核心对话：295")).toBeInTheDocument();
    expect(screen.getByText("总步数：3922")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "↑ 加载更早对话（80 条）" })).toBeInTheDocument();
    expect(screen.queryByText(/工具执行回执/)).toBeNull();
    expect(screen.queryByText(/#15/)).toBeNull();
    expect(screen.queryByText(/in 100 \/ out 50/)).toBeNull();

    // 2) 点击「查看完整轨迹」切换至 mode=full：显示工具执行回执、#15 编号、token 统计与 Thought 折叠
    fireEvent.click(screen.getByTestId("creation-view-mode-toggle"));
    expect(await screen.findByText(/工具执行回执/)).toBeInTheDocument();
    expect(screen.getByText(/#15/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Thought/ })).toBeInTheDocument();

    // 3) 再次点击切回纯对话
    fireEvent.click(screen.getByTestId("creation-view-mode-toggle"));
    await waitFor(() => {
      expect(screen.queryByText(/工具执行回执/)).toBeNull();
    });
    view.unmount();

    // 4) 直接访问 ?view=full 直链时首屏即请求 mode=full
    requestedUrls.length = 0;
    renderSessionRoute("/creation/online/harness-study?view=full");
    expect(await screen.findByText(/工具执行回执/)).toBeInTheDocument();
    expect(
      requestedUrls.some((u) => u.includes("/api/creation/sessions/harness-study/?mode=full")),
    ).toBe(true);
  });

  it("跨页面同步解锁：锁定态下焦点慢重验与看板页解锁广播交错时不会吞掉通知，自动重验切换为已解锁内容", async () => {
    let remoteUnlocked = false;
    let slowFocusProbePending = false;
    let resolveSlowFocusProbe!: (res: Response) => void;
    vi.spyOn(globalThis, "fetch").mockImplementation((input) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url === "/api/me/") {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              user: null,
              csrfToken: "csrf-sync",
              guestCommentsAllowed: true,
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          ),
        );
      }
      if (url.startsWith("/api/creation/sessions/harness-study/?")) {
        if (slowFocusProbePending) {
          slowFocusProbePending = false;
          return new Promise<Response>((res) => {
            resolveSlowFocusProbe = res;
          });
        }
        if (!remoteUnlocked) {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                session: {
                  slug: "harness-study",
                  title: "Agent harness 研究",
                  subtitle: "",
                  sourceTool: "agy",
                  workspaceLabel: "",
                  effectiveStatus: "idle",
                  stepCount: 10,
                  lastHeartbeatAt: "2026-12-11T08:30:00Z",
                  lastActivityAt: "2026-12-11T08:30:00Z",
                  requiresPasscode: true,
                  unlocked: false,
                  unlockMethod: null,
                },
              }),
              { status: 200, headers: { "Content-Type": "application/json" } },
            ),
          );
        }
        return Promise.resolve(
          new Response(
            JSON.stringify({
              session: makeUnlockedSessionJson(),
              steps: [makeStep(1, 1, "跨标签页同步解锁成功展示正文")],
              pagination: {
                generation: "0123456789abcdef",
                currentRevision: 1,
                hasMoreHistory: false,
                nextBeforeStepIndex: null,
                newestStepIndex: 1,
              },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          ),
        );
      }
      return Promise.reject(new Error(`Unexpected URL: ${url}`));
    });

    renderSessionRoute("/creation/online/harness-study");
    expect(await screen.findByLabelText("访问授权码")).toBeInTheDocument();

    // Start slow focus probe while still locked, then broadcast unlock before slow probe resolves
    slowFocusProbePending = true;
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    remoteUnlocked = true;
    act(() => {
      notifyCreationSessionUnlocked("harness-study");
    });
    await act(async () => {
      resolveSlowFocusProbe(
        new Response(
          JSON.stringify({
            session: {
              slug: "harness-study",
              title: "Agent harness 研究",
              subtitle: "",
              sourceTool: "agy",
              workspaceLabel: "",
              effectiveStatus: "idle",
              stepCount: 10,
              lastHeartbeatAt: "2026-12-11T08:30:00Z",
              lastActivityAt: "2026-12-11T08:30:00Z",
              requiresPasscode: true,
              unlocked: false,
              unlockMethod: null,
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      );
    });

    expect(
      await screen.findByText("跨标签页同步解锁成功展示正文"),
    ).toBeInTheDocument();
  });

  it("三角色主题区分与专职研究员默认单行折叠、独立展开/收起、批量切换及存量历史兜底识别", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation((input) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url === "/api/me/") {
        return Promise.resolve(
          new Response(
            JSON.stringify({ user: null, csrfToken: "csrf-roles", guestCommentsAllowed: true }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          ),
        );
      }
      if (url.startsWith("/api/creation/sessions/harness-study/?mode=dialogue")) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              session: makeUnlockedSessionJson({
                stepCount: 5,
                dialogueCount: 5,
                currentRevision: 5,
              }),
              steps: [
                makeStep(1, 1, "请启动新一轮多角色协同方案讨论。", {
                  kind: "user",
                  modelName: "",
                }),
                makeStep(2, 2, "已汇总需求并向各专职研究员派发只读快照。", {
                  kind: "assistant",
                  modelName: "gemini-4-carbon-high",
                }),
                makeStep(
                  3,
                  3,
                  "# Review Board 评审请求 — demo-r01 (Round 01)\n\n## 元数据\n- board_id: abcd1234\n详细派单正文仅在展开后可见。",
                  {
                    kind: "user",
                    modelName: "研究员 · Codex",
                  },
                ),
                makeStep(
                  4,
                  4,
                  "## 结论: 请求修改\n## 快照: commits-r01-deadbeef\n\n### [R1] 边界条件缺失导致回退异常\n- 严重度: major\n完整评审细节正文仅在展开后可见。",
                  {
                    kind: "assistant",
                    modelName: "研究员 · Codex · gpt-6.3-astra",
                  },
                ),
                makeStep(
                  5,
                  5,
                  "## 结论: 通过\n## 快照: commits-r01-deadbeef\n历史存量日志已清理但仍保留旧前缀，展开后可看全文。",
                  {
                    kind: "assistant",
                    modelName: "Claude · claude-opus-5-6",
                  },
                ),
              ],
              pagination: {
                generation: "0123456789abcdef",
                currentRevision: 5,
                hasMoreHistory: false,
                nextBeforeStepIndex: null,
                newestStepIndex: 5,
              },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          ),
        );
      }
      if (url.startsWith("/api/creation/sessions/harness-study/?mode=full")) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              session: makeUnlockedSessionJson({
                stepCount: 5,
                dialogueCount: 5,
                currentRevision: 5,
              }),
              steps: [
                makeStep(4, 4, "## 结论: 通过\n## 快照: commits-r01-deadbeef\n完整轨迹正文", {
                  kind: "assistant",
                  modelName: "研究员 · agy · gemini-4-neon-xhigh",
                  thinkingText: "研究员内部推理思考过程内容",
                  toolCalls: [{ name: "read_file", status: "done", summary: "src/app.ts" }],
                }),
              ],
              pagination: {
                generation: "0123456789abcdef",
                currentRevision: 5,
                hasMoreHistory: false,
                nextBeforeStepIndex: null,
                newestStepIndex: 4,
              },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          ),
        );
      }
      return Promise.reject(new Error(`Unexpected URL: ${url}`));
    });

    renderSessionRoute("/creation/online/harness-study");

    // 1) 真实用户输入与顶层中枢默认展开，角色属性与标题清晰区分
    expect(await screen.findByText("请启动新一轮多角色协同方案讨论。")).toBeInTheDocument();
    expect(screen.getByTestId("creation-step-1")).toHaveAttribute("data-step-role", "user");
    expect(screen.getByTestId("creation-step-1")).toHaveClass("creation-step--user");

    const hubCard = screen.getByTestId("creation-step-2");
    expect(hubCard).toHaveAttribute("data-step-role", "hub");
    expect(hubCard).toHaveClass("creation-step--hub");
    expect(hubCard).toHaveTextContent("◆ 顶层中枢 (gemini-4-carbon-high)");
    expect(hubCard).toHaveTextContent("已汇总需求并向各专职研究员派发只读快照。");

    // 2) 研究员派单输入（step 3）、新前缀输出（step 4）与旧前缀存量输出（step 5）均归入研究员主题并默认单行折叠
    for (const idx of [3, 4, 5]) {
      const card = screen.getByTestId(`creation-step-${idx}`);
      expect(card).toHaveAttribute("data-step-role", "researcher");
      expect(card).toHaveClass("creation-step--researcher", "is-collapsed");
      expect(screen.queryByTestId(`creation-researcher-body-${idx}`)).toBeNull();
    }
    expect(screen.getByTestId("creation-step-3")).toHaveClass("creation-step--researcher-input");
    expect(screen.getByTestId("creation-step-3")).not.toHaveClass("creation-step--user");
    // 遵循 ADR-0002 去工具品牌化：展示层剥离 Codex / Claude / mcode / agy 工具名，保留角色与模型名
    expect(screen.getByTestId("creation-researcher-toggle-3")).toHaveTextContent("◇ 研究员派单");
    expect(screen.getByTestId("creation-researcher-toggle-3")).not.toHaveTextContent("Codex");
    expect(screen.getByTestId("creation-researcher-toggle-3")).toHaveTextContent(
      "Review Board 评审请求 — demo-r01 (Round 01)",
    );
    expect(screen.getByTestId("creation-researcher-toggle-4")).toHaveTextContent(
      "◈ 专职研究员 (gpt-6.3-astra)",
    );
    expect(screen.getByTestId("creation-researcher-toggle-4")).not.toHaveTextContent("Codex");
    expect(screen.getByTestId("creation-researcher-toggle-4")).toHaveTextContent(
      "结论：请求修改 · [R1] 边界条件缺失导致回退异常",
    );
    expect(screen.getByTestId("creation-researcher-toggle-5")).toHaveTextContent(
      "◈ 专职研究员 (claude-opus-5-6)",
    );
    expect(screen.getByTestId("creation-researcher-toggle-5")).not.toHaveTextContent("Claude ·");
    expect(screen.getByTestId("creation-researcher-toggle-5")).toHaveTextContent(
      "结论：通过 · commits-r01-deadbeef",
    );
    expect(screen.queryByText("详细派单正文仅在展开后可见。")).toBeNull();
    expect(screen.queryByText("完整评审细节正文仅在展开后可见。")).toBeNull();

    // 3) 单条独立点击展开与收起
    fireEvent.click(screen.getByTestId("creation-researcher-toggle-4"));
    expect(screen.getByTestId("creation-researcher-body-4")).toHaveTextContent(
      "完整评审细节正文仅在展开后可见。",
    );
    expect(screen.queryByTestId("creation-researcher-body-3")).toBeNull();
    expect(screen.queryByTestId("creation-researcher-body-5")).toBeNull();

    // 4) 头部角色工具栏批量展开全部 / 收起全部研究员记录
    const bulkBtn = screen.getByTestId("creation-researcher-bulk-toggle");
    expect(bulkBtn).toHaveAttribute("aria-pressed", "false");
    expect(bulkBtn).toHaveTextContent("展开全部研究员记录（3）");

    fireEvent.click(bulkBtn);
    expect(bulkBtn).toHaveAttribute("aria-pressed", "true");
    expect(bulkBtn).toHaveTextContent("收起全部研究员记录（3）");
    expect(screen.getByTestId("creation-researcher-body-3")).toHaveTextContent(
      "详细派单正文仅在展开后可见。",
    );
    expect(screen.getByTestId("creation-researcher-body-5")).toHaveTextContent(
      "历史存量日志已清理但仍保留旧前缀",
    );

    fireEvent.click(bulkBtn);
    expect(bulkBtn).toHaveAttribute("aria-pressed", "false");
    expect(screen.queryByTestId("creation-researcher-body-3")).toBeNull();
    expect(screen.queryByTestId("creation-researcher-body-4")).toBeNull();
    expect(screen.queryByTestId("creation-researcher-body-5")).toBeNull();

    // 5) 切换至 ?view=full 完整轨迹后，研究员步骤依然默认折叠并带 full 布局类，展开后完整保留 Thought 与 toolCalls
    fireEvent.click(screen.getByTestId("creation-view-mode-toggle"));
    const fullToggle = await screen.findByTestId("creation-researcher-toggle-4");
    expect(screen.getByTestId("creation-step-4")).toHaveClass("creation-step--full");
    expect(fullToggle).toHaveTextContent("◈ 专职研究员 (gemini-4-neon-xhigh)");
    expect(fullToggle).not.toHaveTextContent("agy");
    expect(screen.queryByTestId("creation-researcher-body-4")).toBeNull();
    fireEvent.click(fullToggle);
    expect(screen.getByTestId("creation-researcher-body-4")).toHaveTextContent("read_file");
    const thoughtBtn = screen.getByRole("button", { name: /Thought/ });
    fireEvent.click(thoughtBtn);
    expect(screen.getByTestId("step-thought-4")).toHaveTextContent("研究员内部推理思考过程内容");
  });

  it("双模式摘要安全边界（dialogue 绝不泄漏思考/工具）、派单模板与 JSON 评审回复提取、已清理日志历史派单兜底及长标签布局约束", () => {
    // 1) dialogue 模式遇到仅分隔线/空代码围栏时绝不回退读取 thinkingText 或 toolCalls；仅 full 模式允许
    const dividerStep = makeStep(1, 1, "---", {
      modelName: "研究员 · agy · gemini-4-neon-xhigh",
      thinkingText: "绝不应在纯对话模式露出的内部思考",
      toolCalls: [{ name: "run_command", status: "done", summary: "ls" }],
    });
    expect(extractResearcherSummary(dividerStep, "dialogue")).toBe("（无摘要预览）");
    expect(extractResearcherSummary(dividerStep, "dialogue")).not.toContain("内部思考");
    expect(extractResearcherSummary(dividerStep, "dialogue")).not.toContain("run_command");
    expect(extractResearcherSummary(dividerStep, "full")).toBe("工具调用：run_command");

    const emptyFenceStep = makeStep(2, 2, "```\n```", {
      modelName: "研究员 · agy · gemini-4-neon-xhigh",
      thinkingText: "仅在完整轨迹模式可见的思考首句",
      toolCalls: [],
    });
    expect(extractResearcherSummary(emptyFenceStep, "dialogue")).toBe("（无摘要预览）");
    expect(extractResearcherSummary(emptyFenceStep, "full")).toBe(
      "思考：仅在完整轨迹模式可见的思考首句",
    );

    // 2) 带输出契约模板的派单输入不会被误判为结论输出
    const dispatchWithTemplate = makeStep(
      3,
      3,
      "# Review Board 评审请求 — pr-222 (Round 01)\n\n## 输出契约\n## 结论: 通过 | 请求修改 | 需人工判断\n## 快照: <snapshot_id>",
      {
        kind: "user",
        modelName: "研究员 · Codex",
      },
    );
    expect(extractResearcherSummary(dispatchWithTemplate, "dialogue")).toBe(
      "Review Board 评审请求 — pr-222 (Round 01)",
    );

    // 3) 结构化 JSON 评审回复自动提炼 verdict 与首条 finding
    const jsonReviewStep = makeStep(
      4,
      4,
      JSON.stringify({
        verdict: "请求修改",
        snapshot_id: "commits-r01-abc",
        findings: [{ id: "R1", title: "长标签挤压右侧展开提示" }],
      }),
      {
        kind: "assistant",
        modelName: "研究员 · mcode · MiniMax-M4",
      },
    );
    expect(extractResearcherSummary(jsonReviewStep, "dialogue")).toBe(
      "结论：请求修改 · [R1] 长标签挤压右侧展开提示",
    );

    // 4) 日志已被清理、modelName 为空的历史 Review Board 派单仍能可靠识别为研究员派单，而普通真实用户输入不受影响
    expect(
      isResearcherStep(
        makeStep(
          5,
          5,
          "# Review Board 评审请求 — old-pr (Round 01)\n\n## 元数据\n- board_id: 12345678",
          { kind: "user", modelName: "" },
        ),
        "agy",
      ),
    ).toBe(true);
    expect(
      isResearcherStep(
        makeStep(
          6,
          6,
          "<USER_REQUEST>\n你是本课题的专职平等研究员。\n当前进入讨论区 `8ffcee57` 第 `1` 轮全量快照会审（只读快照目录：`[本地路径]`）\n</USER_REQUEST>",
          { kind: "user", modelName: "" },
        ),
        "agy",
      ),
    ).toBe(true);
    expect(
      isResearcherStep(
        makeStep(7, 7, "帮我看看今天实验结果怎么样", { kind: "user", modelName: "" }),
        "agy",
      ),
    ).toBe(false);
    expect(
      isResearcherStep(
        makeStep(8, 8, "历史附加 agy 回复", { kind: "assistant", modelName: "agy · gemini-4" }),
        "claude",
      ),
    ).toBe(true);
    expect(
      isResearcherStep(
        makeStep(9, 9, "主会话旧 agy 合并行", { kind: "assistant", modelName: "agy · gemini-4" }),
        "agy",
      ),
    ).toBe(false);

    // 5) 展示模型名剥离 CLI 工具前缀
    expect(
      extractResearcherDisplayModel(makeStep(10, 10, "", { modelName: "研究员 · Codex · gpt-6.3-astra" })),
    ).toBe("gpt-6.3-astra");
    expect(
      extractResearcherDisplayModel(makeStep(11, 11, "", { modelName: "研究员 · mcode" })),
    ).toBe("");
    expect(
      extractResearcherDisplayModel(makeStep(12, 12, "", { modelName: "Claude · claude-opus-5-6" })),
    ).toBe("claude-opus-5-6");

    // 6) 校验长模型名折叠头布局守卫：角色区允许收缩并限宽，平板/完整轨迹切换换行避免挤掉摘要与展开提示
    const css = readFileSync(resolve(__dirname, "CreationSession.css"), "utf8");
    expect(css).toMatch(/\.creation-step-toggle-lead\s*\{[^}]*flex:\s*0\s+1\s+auto;[^}]*max-width:\s*38%;/);
    expect(css).toMatch(/\.creation-step--researcher\.creation-step--full\s+\.creation-step-toggle-btn\s*\{[^}]*flex-wrap:\s*wrap;/);
    expect(css).toMatch(/@media\s*\(max-width:\s*900px\)\s*\{[\s\S]*?\.creation-step-toggle-btn\s*\{[^}]*flex-wrap:\s*wrap;/);
  });

  it("纯单会话页面不展示研究员工具栏，主会话助手保持普通 Agent 标签；历史未加载完时清晰标注已加载条数", async () => {
    expect(
      isResearcherStep(makeStep(1, 1, "hello", { modelName: "Claude · claude-opus-5-6" }), "claude"),
    ).toBe(false);
    expect(
      isResearcherStep(makeStep(1, 1, "hello", { modelName: "Claude · claude-opus-5-6" }), "agy"),
    ).toBe(true);
    expect(
      isResearcherStep(makeStep(1, 1, "hello", { kind: "user", modelName: "研究员 · agy" }), "agy"),
    ).toBe(true);
    expect(
      extractResearcherSummary(
        makeStep(1, 1, "<USER_REQUEST>\n协同研究员。\n当前进入讨论区 `8ffcee57` 第 `1` 轮全量快照会审\n</USER_REQUEST>", {
          kind: "user",
          modelName: "研究员 · agy",
        }),
        "dialogue",
      ),
    ).toBe("当前进入讨论区 8ffcee57 第 1 轮全量快照会审");

    vi.spyOn(globalThis, "fetch").mockImplementation((input) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url === "/api/me/") {
        return Promise.resolve(
          new Response(
            JSON.stringify({ user: null, csrfToken: "csrf-single", guestCommentsAllowed: true }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          ),
        );
      }
      if (url.startsWith("/api/creation/sessions/ai-music/?")) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              session: makeUnlockedSessionJson({
                slug: "ai-music",
                title: "AI 音乐创作",
                stepCount: 2,
                dialogueCount: 2,
                currentRevision: 2,
              }),
              steps: [
                makeStep(1, 1, "写一段副歌旋律想法", { kind: "user", modelName: "" }),
                makeStep(2, 2, "可以从降 A 大调切入。", {
                  kind: "assistant",
                  modelName: "gemini-4-carbon-high",
                }),
              ],
              pagination: {
                generation: "0123456789abcdef",
                currentRevision: 2,
                hasMoreHistory: false,
                nextBeforeStepIndex: null,
                newestStepIndex: 2,
              },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          ),
        );
      }
      return Promise.reject(new Error(`Unexpected URL: ${url}`));
    });

    renderSessionRoute("/creation/online/ai-music");
    expect(await screen.findByText("可以从降 A 大调切入。")).toBeInTheDocument();
    expect(screen.queryByTestId("creation-role-toolbar")).toBeNull();
    expect(screen.getByTestId("creation-step-2")).toHaveTextContent(
      "◆ Agent (gemini-4-carbon-high)",
    );
    expect(screen.getByTestId("creation-step-2")).not.toHaveTextContent("顶层中枢");
  });

  it("第 4 角色「空白阅读员」（reader）主题区分、可折叠卡片复用、阅读结论摘要提炼与研究员/阅读员独立批量展开收起", async () => {
    // 1) 单测函数识别与模型名剥离（遵循 ADR-0002 去工具品牌化）
    const readerPrompt = makeStep(10, 10, "请站在零代码背景外部读者视角审读本轮阶段汇报与图 1", {
      kind: "user",
      modelName: "阅读员 · agy",
    });
    const readerVerdict = makeStep(
      11,
      11,
      "## 阅读结论: 打回重写\n\n### [R1] 第二段出现未解释的生造复合名词\n详细审读正文仅在展开后可见。",
      {
        kind: "assistant",
        modelName: "阅读员 · agy · gemini-4-carbon-high",
      },
    );
    expect(isReaderStep(readerPrompt)).toBe(true);
    expect(isResearcherStep(readerPrompt, "agy")).toBe(false);
    expect(resolveCollapsiblePeerRole(readerPrompt, "agy")).toBe("reader");
    expect(extractPeerDisplayModel(readerPrompt)).toBe("");
    expect(extractPeerDisplayModel(readerVerdict)).toBe("gemini-4-carbon-high");
    expect(extractResearcherSummary(readerVerdict, "dialogue")).toBe(
      "阅读结论：打回重写 · [R1] 第二段出现未解释的生造复合名词",
    );

    vi.spyOn(globalThis, "fetch").mockImplementation((input) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url === "/api/me/") {
        return Promise.resolve(
          new Response(
            JSON.stringify({ user: null, csrfToken: "csrf-reader", guestCommentsAllowed: true }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          ),
        );
      }
      if (url.startsWith("/api/creation/sessions/harness-study/?")) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              session: makeUnlockedSessionJson({
                stepCount: 6,
                dialogueCount: 6,
                currentRevision: 6,
              }),
              steps: [
                makeStep(1, 1, "把本轮阶段对比发给阅读员把关可读性。", {
                  kind: "user",
                  modelName: "",
                }),
                makeStep(2, 2, "已同步拉起研究员复核数据与空白阅读员冷读图文。", {
                  kind: "assistant",
                  modelName: "gemini-4-carbon-high",
                }),
                makeStep(3, 3, "## 结论: 通过\n研究员复核细节正文。", {
                  kind: "assistant",
                  modelName: "研究员 · Codex · gpt-6.3-astra",
                }),
                makeStep(
                  4,
                  4,
                  "请以零仓库背景的外部读者视角审读以下汇报正文：\n\n## 输出格式\n## 阅读结论: 通过 | 打回重写\n派单全文仅在展开后可见。",
                  {
                    kind: "user",
                    modelName: "阅读员 · agy",
                  },
                ),
                makeStep(
                  5,
                  5,
                  "## 阅读结论: 打回重写\n\n### [R1] 图 1 百分比未标明分子分母\n阅读员第一席位审读详情。",
                  {
                    kind: "assistant",
                    modelName: "阅读员 · agy · gemini-4-carbon-high",
                  },
                ),
                makeStep(
                  6,
                  6,
                  "## 阅读结论: 通过\n阅读员第二席位复审通过详情。",
                  {
                    kind: "assistant",
                    modelName: "阅读员 · agy · gemini-4-neon-xhigh",
                  },
                ),
              ],
              pagination: {
                generation: "0123456789abcdef",
                currentRevision: 6,
                hasMoreHistory: false,
                nextBeforeStepIndex: null,
                newestStepIndex: 6,
              },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          ),
        );
      }
      return Promise.reject(new Error(`Unexpected URL: ${url}`));
    });

    renderSessionRoute("/creation/online/harness-study");

    expect(await screen.findByText("把本轮阶段对比发给阅读员把关可读性。")).toBeInTheDocument();
    expect(screen.getByTestId("creation-step-2")).toHaveTextContent(
      "◆ 顶层中枢 (gemini-4-carbon-high)",
    );

    // 2) 顶部四角色图例同时展示专职研究员（1 条）与空白阅读员（3 条）
    const toolbar = screen.getByTestId("creation-role-toolbar");
    expect(toolbar).toHaveTextContent("专职研究员（1 条，默认折叠）");
    expect(toolbar).toHaveTextContent("空白阅读员（3 条，默认折叠）");

    // 3) 阅读员派单与输出均带 data-step-role="reader" 与 creation-step--reader，默认单行折叠且去工具品牌化
    for (const idx of [4, 5, 6]) {
      const card = screen.getByTestId(`creation-step-${idx}`);
      expect(card).toHaveAttribute("data-step-role", "reader");
      expect(card).toHaveClass("creation-step--reader", "is-collapsed");
      expect(screen.queryByTestId(`creation-reader-body-${idx}`)).toBeNull();
    }
    expect(screen.getByTestId("creation-step-4")).toHaveClass("creation-step--reader-input");
    expect(screen.getByTestId("creation-reader-toggle-4")).toHaveTextContent("◇ 阅读员派单");
    expect(screen.getByTestId("creation-reader-toggle-4")).not.toHaveTextContent("agy");
    // 派单内嵌的输出模板不会被误判为结论
    expect(screen.getByTestId("creation-reader-toggle-4")).toHaveTextContent(
      "请以零仓库背景的外部读者视角审读以下汇报正文：",
    );
    expect(screen.getByTestId("creation-reader-toggle-5")).toHaveTextContent(
      "◎ 空白阅读员 (gemini-4-carbon-high)",
    );
    expect(screen.getByTestId("creation-reader-toggle-5")).not.toHaveTextContent("agy");
    expect(screen.getByTestId("creation-reader-toggle-5")).toHaveTextContent(
      "阅读结论：打回重写 · [R1] 图 1 百分比未标明分子分母",
    );
    expect(screen.getByTestId("creation-reader-toggle-6")).toHaveTextContent(
      "◎ 空白阅读员 (gemini-4-neon-xhigh)",
    );
    expect(screen.getByTestId("creation-reader-toggle-6")).toHaveTextContent("阅读结论：通过");

    // 4) 单条展开阅读员记录，不影响其他阅读员或研究员卡片
    fireEvent.click(screen.getByTestId("creation-reader-toggle-5"));
    expect(screen.getByTestId("creation-reader-body-5")).toHaveTextContent(
      "阅读员第一席位审读详情。",
    );
    expect(screen.queryByTestId("creation-reader-body-4")).toBeNull();
    expect(screen.queryByTestId("creation-researcher-body-3")).toBeNull();

    // 5) 批量展开全部阅读员记录时，专职研究员记录保持折叠互不干扰
    const readerBulkBtn = screen.getByTestId("creation-reader-bulk-toggle");
    const researcherBulkBtn = screen.getByTestId("creation-researcher-bulk-toggle");
    expect(readerBulkBtn).toHaveTextContent("展开全部阅读员记录（3）");
    fireEvent.click(readerBulkBtn);
    expect(readerBulkBtn).toHaveAttribute("aria-pressed", "true");
    expect(readerBulkBtn).toHaveTextContent("收起全部阅读员记录（3）");
    expect(screen.getByTestId("creation-reader-body-4")).toHaveTextContent(
      "派单全文仅在展开后可见。",
    );
    expect(screen.getByTestId("creation-reader-body-6")).toHaveTextContent(
      "阅读员第二席位复审通过详情。",
    );
    expect(researcherBulkBtn).toHaveAttribute("aria-pressed", "false");
    expect(screen.queryByTestId("creation-researcher-body-3")).toBeNull();

    // 再次点击收起全部阅读员记录
    fireEvent.click(readerBulkBtn);
    expect(readerBulkBtn).toHaveAttribute("aria-pressed", "false");
    expect(screen.queryByTestId("creation-reader-body-4")).toBeNull();
    expect(screen.queryByTestId("creation-reader-body-5")).toBeNull();
    expect(screen.queryByTestId("creation-reader-body-6")).toBeNull();
  });
});
