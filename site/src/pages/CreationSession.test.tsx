import { afterEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { ToastProvider } from "../components/ToastProvider";
import { SessionProvider } from "../session/SessionProvider";
import type { SyncedStep } from "../data/creation";
import CreationSession from "./CreationSession";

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
    slug: "paper-thesis",
    title: "本科毕设 · Web Agent Harness 实验",
    subtitle: "陈伦德老师指导",
    sourceTool: "agy",
    workspaceLabel: "~/Desktop/workspace/paper",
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
        title: "python3 orchestrate_no_oracle_colab.py --gpu-tier 80gb",
        startedAt: "06:36:35",
        status: "running",
      },
    ],
    omittedTaskCount: 3,
    ...overrides,
  };
}

function renderSessionRoute(initialEntry = "/creation/online/paper-thesis") {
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
      if (url === "/api/creation/sessions/paper-thesis/") {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              session: {
                slug: "paper-thesis",
                title: "本科毕设 · Web Agent Harness 实验",
                subtitle: "受保护会话",
                sourceTool: "agy",
                workspaceLabel: "~/Desktop/workspace/paper",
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
      if (url === "/api/creation/sessions/paper-thesis/unlock/") {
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
      "orchestrate_no_oracle_colab.py",
    );
    expect(screen.getByTestId("creation-omitted-tasks-notice")).toHaveTextContent(
      "另有 3 项后台任务已省略",
    );

    const thoughtBtn = screen.getByRole("button", { name: /Thought/ });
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
      if (url === "/api/creation/sessions/paper-thesis/") {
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
      if (url === "/api/creation/sessions/paper-thesis/") {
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
});
