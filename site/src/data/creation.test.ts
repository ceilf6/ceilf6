import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CreationApiError,
  fetchCreationSessionDetail,
  fetchCreationSessions,
  fetchCreationStepsBefore,
  fetchCreationStepsSince,
  isCreationServiceUnavailable,
  isDialogueStep,
  unlockCreationSession,
} from "./creation";

describe("creation API client", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("纯凭 HTTP 503 状态码判定服务维护态（同时兼容 Django JSON 503 与 Nginx HTML 503）", async () => {
    vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        new Response("<html><body>503 Service Temporarily Unavailable</body></html>", {
          status: 503,
          headers: { "Content-Type": "text/html; charset=utf-8" },
        }),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            error: "service_unavailable",
            message: "研究创作实时同步服务维护中，请稍后再试。",
          }),
          {
            status: 503,
            headers: { "Content-Type": "application/json" },
          },
        ),
      );

    await expect(fetchCreationSessions()).rejects.toSatisfy((err: unknown) => {
      return isCreationServiceUnavailable(err) && err instanceof CreationApiError && err.status === 503;
    });
    await expect(fetchCreationSessionDetail("harness-study")).rejects.toSatisfy((err: unknown) => {
      return isCreationServiceUnavailable(err);
    });
  });

  it("POST /unlock/ 遇到 403 csrf_failed 时静默重取 /api/me/ 最新 CSRF 并自动重试一次成功", async () => {
    const seenHeaders: Array<string | null> = [];
    let unlockCalls = 0;

    vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
      const url = String(input);
      if (url === "/api/me/") {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              user: null,
              csrfToken: "fresh-csrf-token",
              guestCommentsAllowed: true,
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          ),
        );
      }
      if (url === "/api/creation/sessions/harness-study/unlock/") {
        unlockCalls += 1;
        const headers = new Headers(init?.headers);
        seenHeaders.push(headers.get("X-CSRFToken"));
        if (unlockCalls === 1) {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                code: "csrf_failed",
                message: "CSRF 校验未通过。",
              }),
              { status: 403, headers: { "Content-Type": "application/json" } },
            ),
          );
        }
        return Promise.resolve(
          new Response(
            JSON.stringify({
              session: {
                slug: "harness-study",
                title: "Agent harness 研究",
                subtitle: "",
                sourceTool: "agy",
                workspaceLabel: "~/Desktop/workspace/demo-project",
                effectiveStatus: "running",
                stepCount: 1,
                lastHeartbeatAt: "2026-12-11T08:00:00Z",
                lastActivityAt: "2026-12-11T08:00:00Z",
                requiresPasscode: true,
                unlocked: true,
                unlockMethod: "cookie_passcode",
                generation: "0123456789abcdef",
                currentRevision: 1,
                reportedState: "running",
                gitBranch: "main",
                activeModel: "gemini-4-carbon-high",
                agentCount: 4,
                runningTasks: [],
                omittedTaskCount: 0,
              },
              steps: [],
              pagination: {
                generation: "0123456789abcdef",
                currentRevision: 1,
                hasMoreHistory: false,
                nextBeforeStepIndex: null,
                newestStepIndex: null,
              },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          ),
        );
      }
      return Promise.reject(new Error(`Unexpected URL: ${url}`));
    });

    const result = await unlockCreationSession("harness-study", "ABCD2345EFGH", {
      csrfToken: "stale-csrf-token",
    });

    expect(unlockCalls).toBe(2);
    expect(seenHeaders).toEqual(["stale-csrf-token", "fresh-csrf-token"]);
    expect(result.session.unlocked).toBe(true);
    expect(result.session.unlockMethod).toBe("cookie_passcode");
  });


  it("支持 dialogue / full 双视图参数透传与 isDialogueStep 空白过滤判定", async () => {
    const seenUrls: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation((input) => {
      seenUrls.push(String(input));
      return Promise.resolve(
        new Response(
          JSON.stringify({
            resyncRequired: false,
            session: {
              slug: "harness-study",
              title: "毕设",
              subtitle: "",
              sourceTool: "agy",
              workspaceLabel: "~/paper",
              effectiveStatus: "running",
              stepCount: 100,
              dialogueCount: 12,
              lastHeartbeatAt: null,
              lastActivityAt: null,
              requiresPasscode: false,
              unlocked: true,
              unlockMethod: "public",
              generation: "0123456789abcdef",
              currentRevision: 10,
              reportedState: "running",
              gitBranch: "main",
              activeModel: "gemini-4-carbon-high",
              agentCount: 1,
              runningTasks: [],
              omittedTaskCount: 0,
            },
            steps: [],
            pagination: {
              generation: "0123456789abcdef",
              currentRevision: 10,
              nextRevision: 10,
              hasMoreRevisions: false,
              hasMoreHistory: false,
              nextBeforeStepIndex: null,
              newestStepIndex: null,
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      );
    });

    const det = await fetchCreationSessionDetail("harness-study", { mode: "dialogue" });
    expect(det.unlocked && det.session.dialogueCount).toBe(12);
    await fetchCreationStepsSince("harness-study", {
      generation: "0123456789abcdef",
      sinceRevision: 5,
      mode: "dialogue",
    });
    await fetchCreationStepsBefore("harness-study", {
      generation: "0123456789abcdef",
      beforeStepIndex: 80,
      mode: "full",
    });
    expect(seenUrls).toEqual([
      "/api/creation/sessions/harness-study/?mode=dialogue",
      "/api/creation/sessions/harness-study/steps/?generation=0123456789abcdef&since_revision=5&mode=dialogue",
      "/api/creation/sessions/harness-study/steps/?generation=0123456789abcdef&before=80&mode=full",
    ]);

    expect(
      isDialogueStep({
        stepIndex: 0,
        revision: 1,
        kind: "user",
        status: "done",
        createdAtSource: "",
        modelName: "",
        thinkingText: "",
        toolCalls: [],
        contentMd: "老师说的 Master-Slave 是什么意思？",
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        updatedAt: null,
      }),
    ).toBe(true);
    expect(
      isDialogueStep({
        stepIndex: 1,
        revision: 2,
        kind: "assistant",
        status: "done",
        createdAtSource: "",
        modelName: "",
        thinkingText: "thought",
        toolCalls: [{ name: "read_file", status: "done", summary: "a.md" }],
        contentMd: "   \n\t  ",
        inputTokens: 10,
        outputTokens: 5,
        cacheReadTokens: 0,
        updatedAt: null,
      }),
    ).toBe(false);
    expect(
      isDialogueStep({
        stepIndex: 2,
        revision: 3,
        kind: "tool",
        status: "done",
        createdAtSource: "",
        modelName: "",
        thinkingText: "",
        toolCalls: [],
        contentMd: "command output",
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        updatedAt: null,
      }),
    ).toBe(false);
  });
});
