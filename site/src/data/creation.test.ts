import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CreationApiError,
  fetchCreationSessionDetail,
  fetchCreationSessions,
  isCreationServiceUnavailable,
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
    await expect(fetchCreationSessionDetail("paper-thesis")).rejects.toSatisfy((err: unknown) => {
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
      if (url === "/api/creation/sessions/paper-thesis/unlock/") {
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
                slug: "paper-thesis",
                title: "本科毕设实验",
                subtitle: "",
                sourceTool: "agy",
                workspaceLabel: "~/Desktop/workspace/paper",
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

    const result = await unlockCreationSession("paper-thesis", "ABCD2345EFGH", {
      csrfToken: "stale-csrf-token",
    });

    expect(unlockCalls).toBe(2);
    expect(seenHeaders).toEqual(["stale-csrf-token", "fresh-csrf-token"]);
    expect(result.session.unlocked).toBe(true);
    expect(result.session.unlockMethod).toBe("cookie_passcode");
  });
});
