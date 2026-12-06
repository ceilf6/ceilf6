import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { NoteComments } from "./NoteComments";
import { resetCommentWriteStore } from "./commentWriteStore";
import { SessionProvider, useSession } from "../session/SessionProvider";
import { deferred, installApi, jsonResponse, openThreadViaReply, panelComposer, publishReply } from "./noteCommentsWriteTestKit";
import type { Deferred } from "./noteCommentsWriteTestKit";
import type { ViewerSession } from "../data/comments";

/** 共享会话的可见快照：用于断言旧流程不得回退新页面已应用的会话。 */
function SessionProbe() {
  const { session } = useSession();
  return <span>共享会话：{session?.csrfToken ?? "无"}</span>;
}

describe("札记评论楼中楼写入侧（S5）· 跨页会话", () => {
  beforeEach(() => {
    resetCommentWriteStore();
    globalThis.sessionStorage.clear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    globalThis.sessionStorage.clear();
    resetCommentWriteStore();
  });

it("旧札记卸载后交付写入冲突：旧容器不再新发会话 GET，也不得回退新页面已应用的会话", async () => {
  const api = installApi();
  const OLD_SESSION: ViewerSession = {
    user: null,
    csrfToken: "csrf-old",
    guestCommentsAllowed: true,
  };
  const NEW_SESSION: ViewerSession = {
    user: { id: 9, displayName: "新成员", isCommentAdmin: false },
    csrfToken: "csrf-new",
    guestCommentsAllowed: true,
  };
  // 服务端会话：旧札记期间是旧会话，新页面挂载后换成新会话
  let serverSession: ViewerSession = OLD_SESSION;
  // 挂起下一次会话读取：用来验证「补拉在卸载后才返回」这条路径
  let holdNextSession = false;
  const heldSessions: Array<Deferred<unknown>> = [];
  api.state.sessionRequest = () => {
    if (holdNextSession) {
      holdNextSession = false;
      const pending = deferred<unknown>();
      heldSessions.push(pending);
      return pending.promise;
    }
    return serverSession;
  };
  // 两次发表：根评论（整页卸载前落定）与楼中楼回复（整页卸载后落定）
  const rootPost = deferred<Response>();
  const replyPost = deferred<Response>();
  api.state.post = (body) =>
    body.parentId === undefined ? rootPost.promise : replyPost.promise;

  const { rerender } = render(
    <SessionProvider>
      <SessionProbe />
      <NoteComments key="old" slug="cc-source-analysis" />
    </SessionProvider>,
  );
  await waitFor(() => {
    expect(screen.getByText("共享会话：csrf-old")).toBeInTheDocument();
  });

  // 根评论发表在途（评论区发表框）
  const rootComposer = within(
    document.querySelector("section.note-comments") as HTMLElement,
  ).getByLabelText("评论内容") as HTMLTextAreaElement;
  fireEvent.change(rootComposer, { target: { value: "旧札记的根评论" } });
  fireEvent.click(screen.getByRole("button", { name: "发表评论" }));
  await waitFor(() => {
    expect(api.postBodies).toHaveLength(1);
  });

  // 楼中楼回复在途（面板发表框）：它跨整页卸载继续结算
  const dialog = await openThreadViaReply();
  await publishReply(dialog, "旧札记的回复");
  await waitFor(() => {
    expect(api.postBodies).toHaveLength(2);
  });

  // 根评论发表落定为身份冲突：旧容器这时还挂载着，它会补拉一次会话
  holdNextSession = true;
  const sessionCallsBefore = api.sessionCalls.length;
  await act(async () => {
    rootPost.resolve(
      jsonResponse(
        { code: "csrf_failed", message: "安全令牌已失效。" },
        403,
      ),
    );
    await Promise.resolve();
  });
  await waitFor(() => {
    expect(api.sessionCalls.length).toBe(sessionCallsBefore + 1);
  });
  expect(heldSessions).toHaveLength(1);

  // 整页卸载旧札记并挂载新页面：新页面拿到更新的会话并应用到共享会话
  serverSession = NEW_SESSION;
  rerender(
    <SessionProvider>
      <SessionProbe />
      <NoteComments key="new" slug="cc-other-note" />
    </SessionProvider>,
  );
  await waitFor(() => {
    expect(screen.getByText("共享会话：csrf-new")).toBeInTheDocument();
  });

  // 旧容器的补拉这时才返回：它已卸载，不得把共享会话回退成旧会话
  await act(async () => {
    heldSessions[0].resolve(OLD_SESSION);
    await Promise.resolve();
  });
  expect(screen.getByText("共享会话：csrf-new")).toBeInTheDocument();

  // 楼中楼回复在整页卸载后落定为身份冲突：旧容器不得再发会话 GET
  serverSession = OLD_SESSION;
  const sessionCallsAfterRemount = api.sessionCalls.length;
  await act(async () => {
    replyPost.resolve(
      jsonResponse(
        { code: "author_state_changed", message: "发言身份已变化。" },
        403,
      ),
    );
    await Promise.resolve();
  });
  expect(api.sessionCalls.length).toBe(sessionCallsAfterRemount);
  expect(screen.getByText("共享会话：csrf-new")).toBeInTheDocument();
});

it("真实卸载并返回同一楼后交付旧 csrf_failed：当前容器刷新会话、草稿保留且不自动重发 POST", async () => {
  const api = installApi();
  const OLD_SESSION: ViewerSession = {
    user: null,
    csrfToken: "csrf-v1",
    guestCommentsAllowed: true,
  };
  const FRESH_SESSION: ViewerSession = {
    user: null,
    csrfToken: "csrf-v2",
    guestCommentsAllowed: true,
  };
  let serverSession: ViewerSession = OLD_SESSION;
  api.state.sessionRequest = () => serverSession;
  const replyPost = deferred<Response>();
  api.state.post = () => replyPost.promise;

  const first = render(
    <SessionProvider>
      <SessionProbe />
      <NoteComments slug="cc-source-analysis" />
    </SessionProvider>,
  );
  const dialog = await openThreadViaReply();
  await publishReply(dialog, "跨页冲突的草稿");
  await waitFor(() => expect(api.postBodies).toHaveLength(1));

  // 真实卸载并重新挂载同一札记（模拟生产路由切换后返回）
  first.unmount();
  render(
    <SessionProvider>
      <SessionProbe />
      <NoteComments slug="cc-source-analysis" />
    </SessionProvider>,
  );
  const dialog2 = await openThreadViaReply();
  await waitFor(() => {
    expect(screen.getByText("共享会话：csrf-v1")).toBeInTheDocument();
  });

  // 服务端令牌已轮换，旧 POST 返回 csrf_failed
  serverSession = FRESH_SESSION;
  const sessionCallsBefore = api.sessionCalls.length;
  await act(async () => {
    replyPost.resolve(
      jsonResponse({ code: "csrf_failed", message: "安全令牌已失效。" }, 403),
    );
    await Promise.resolve();
  });

  // 当前容器接手刷新会话、更新共享令牌、展示提示、保留草稿且不自动重发 POST
  await waitFor(() => {
    expect(api.sessionCalls.length).toBe(sessionCallsBefore + 1);
    expect(screen.getByText("共享会话：csrf-v2")).toBeInTheDocument();
  });
  await waitFor(() => {
    expect(
      within(dialog2).getByText("安全令牌已更新，草稿已保留，请再次点击发表。"),
    ).toBeInTheDocument();
  });
  expect(panelComposer(dialog2)).toHaveValue("跨页冲突的草稿");
  expect(api.postBodies).toHaveLength(1);
});

it("真实卸载并返回同一楼后交付旧 csrf_failed 且当前容器刷新失败：重试连接按钮可见且可用", async () => {
  const api = installApi();
  const INITIAL_SESSION: ViewerSession = {
    user: null,
    csrfToken: "csrf-v1",
    guestCommentsAllowed: true,
  };
  const RECOVERED_SESSION: ViewerSession = {
    user: null,
    csrfToken: "csrf-v3",
    guestCommentsAllowed: true,
  };
  let failNextSession = false;
  let serverSession: ViewerSession = INITIAL_SESSION;
  api.state.sessionRequest = () => {
    if (failNextSession) {
      failNextSession = false;
      return jsonResponse({ code: "server_error", message: "服务异常。" }, 500);
    }
    return serverSession;
  };
  const replyPost = deferred<Response>();
  api.state.post = () => replyPost.promise;

  const first = render(
    <SessionProvider>
      <SessionProbe />
      <NoteComments slug="cc-source-analysis" />
    </SessionProvider>,
  );
  const dialog = await openThreadViaReply();
  await publishReply(dialog, "刷新失败时保留的草稿");
  await waitFor(() => expect(api.postBodies).toHaveLength(1));

  // 真实卸载并重新挂载同一札记并重开面板
  first.unmount();
  render(
    <SessionProvider>
      <SessionProbe />
      <NoteComments slug="cc-source-analysis" />
    </SessionProvider>,
  );
  const dialog2 = await openThreadViaReply();
  await waitFor(() => {
    expect(screen.getByText("共享会话：csrf-v1")).toBeInTheDocument();
  });

  // 当前容器的冲突刷新失败：重试连接按钮可见且草稿保留
  failNextSession = true;
  await act(async () => {
    replyPost.resolve(
      jsonResponse({ code: "csrf_failed", message: "安全令牌已失效。" }, 403),
    );
    await Promise.resolve();
  });

  const retryBtn = await within(dialog2).findByRole("button", { name: "重试连接" });
  expect(retryBtn).toBeEnabled();
  expect(panelComposer(dialog2)).toHaveValue("刷新失败时保留的草稿");
  expect(api.postBodies).toHaveLength(1);

  // 点击「重试连接」恢复会话
  serverSession = RECOVERED_SESSION;
  fireEvent.click(retryBtn);
  await waitFor(() => {
    expect(screen.getByText("共享会话：csrf-v3")).toBeInTheDocument();
  });
  expect(panelComposer(dialog2)).toHaveValue("刷新失败时保留的草稿");
  expect(api.postBodies).toHaveLength(1);
});

it("真实卸载重挂载后挂起首屏会话 GET，旧 POST 冲突恢复先成功再交付旧会话：面板、共享会话与下次手动 POST 均使用新令牌且无自动重发", async () => {
  const api = installApi();
  const OLD_SESSION: ViewerSession = {
    user: null,
    csrfToken: "csrf-stale",
    guestCommentsAllowed: true,
  };
  const FRESH_SESSION: ViewerSession = {
    user: null,
    csrfToken: "csrf-fresh",
    guestCommentsAllowed: true,
  };
  // 重挂载后挂起首屏会话 GET（不响应 abort），随后冲突恢复直接返回 FRESH_SESSION
  let holdInitialRemountSession = false;
  const heldInitialSessions: Array<Deferred<unknown>> = [];
  let serverSession: ViewerSession = OLD_SESSION;
  api.state.sessionRequest = () => {
    if (holdInitialRemountSession) {
      const pending = deferred<unknown>();
      heldInitialSessions.push(pending);
      return pending.promise;
    }
    return serverSession;
  };
  const firstPost = deferred<Response>();
  let postIndex = 0;
  api.state.post = () => {
    postIndex += 1;
    if (postIndex === 1) return firstPost.promise;
    return Promise.resolve(
      jsonResponse(
        {
          id: 502,
          body: "跨页冲突后手动重发",
          createdAt: "2026-12-04T09:00:00Z",
          canDelete: false,
          author: { kind: "guest", id: null, displayName: "访客丙" },
          parentId: 401,
          replyTo: null,
          replyCount: 0,
          latestReply: null,
        },
        201,
      ),
    );
  };

  const first = render(
    <SessionProvider>
      <SessionProbe />
      <NoteComments slug="cc-source-analysis" />
    </SessionProvider>,
  );
  const dialog = await openThreadViaReply();
  await publishReply(dialog, "跨页冲突后手动重发");
  await waitFor(() => expect(api.postBodies).toHaveLength(1));
  expect(api.postCsrfTokens[0]).toBe("csrf-stale");

  // 真实卸载并重新挂载：挂起新挂载的首屏 /api/me/（含 SessionProvider 与 NoteComments 的首屏读取）
  first.unmount();
  holdInitialRemountSession = true;
  render(
    <SessionProvider>
      <SessionProbe />
      <NoteComments slug="cc-source-analysis" />
    </SessionProvider>,
  );
  const dialog2 = await openThreadViaReply();
  await waitFor(() => {
    expect(heldInitialSessions.length).toBeGreaterThanOrEqual(1);
  });

  // 放行冲突恢复读取直接拿到新令牌，先交付旧 POST 的 csrf_failed
  holdInitialRemountSession = false;
  serverSession = FRESH_SESSION;
  await act(async () => {
    firstPost.resolve(
      jsonResponse({ code: "csrf_failed", message: "安全令牌已失效。" }, 403),
    );
    await Promise.resolve();
  });

  await waitFor(() => {
    expect(screen.getByText("共享会话：csrf-fresh")).toBeInTheDocument();
  });
  await waitFor(() => {
    expect(
      within(dialog2).getByText("安全令牌已更新，草稿已保留，请再次点击发表。"),
    ).toBeInTheDocument();
  });
  // 无自动重发
  expect(api.postBodies).toHaveLength(1);

  // 现在才交付挂起的旧首屏会话响应（csrf-stale）：不得覆盖新令牌
  await act(async () => {
    heldInitialSessions.forEach((pending) => pending.resolve(OLD_SESSION));
    await Promise.resolve();
  });
  expect(screen.getByText("共享会话：csrf-fresh")).toBeInTheDocument();

  // 下一次手动 POST 必须携带新令牌 csrf-fresh
  fireEvent.click(within(dialog2).getByRole("button", { name: "发表回复" }));
  await waitFor(() => expect(api.postBodies).toHaveLength(2));
  expect(api.postCsrfTokens[1]).toBe("csrf-fresh");
});
});
