import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { NoteComments } from "./NoteComments";
import { resetCommentWriteStore, settleCommentWrite, startCommentWrite } from "./commentWriteStore";
import { SessionProvider, useSession } from "../session/SessionProvider";
import { MEMBER_SESSION, applyServerReply, closeThread, deferred, deferredReplies, findCard, installApi, jsonResponse, mainCommentList, openThreadViaReply, publishReply, replyItem, rootItem } from "./noteCommentsWriteTestKit";
import type { Deferred } from "./noteCommentsWriteTestKit";
import type { CommentItem, ViewerSession } from "../data/comments";

/** 共享会话的可见快照：用于断言旧流程不得回退新页面已应用的会话。 */
function SessionProbe() {
  const { session } = useSession();
  return <span>共享会话：{session?.csrfToken ?? "无"}</span>;
}

describe("札记评论楼中楼写入侧（S5）· 409 与 404", () => {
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

it("409 补拉挂起期间面板接管：补拉失败后旧计数不得进入确认文案与删除请求体", async () => {
    const api = installApi();
    api.state.session = MEMBER_SESSION;
    const author = { kind: "member" as const, id: 7, displayName: "成员甲" };
    api.state.listItems = [rootItem({ canDelete: true, author, replyCount: 3 })];
    api.state.remove = () =>
      jsonResponse(
        {
          code: "reply_count_changed",
          message: "该评论下已有 5 条回复，请刷新后重新确认删除。",
          replyCount: 5,
        },
        409,
      );
    const { queue, replies } = deferredReplies();
    api.state.replies = replies;

    render(<NoteComments slug="cc-source-analysis" />);
    const card = (await screen.findByText("根评论正文")).closest("li")!;

    // 删除请求返回 409：卡片的补拉挂起
    fireEvent.click(within(card).getByRole("button", { name: "删除" }));
    fireEvent.click(within(card).getByRole("button", { name: "确认删除" }));
    await waitFor(() => {
      expect(queue.length).toBe(1);
    });

    // 补拉挂起期间面板接管该楼，并应用更新的权威摘要（6 条回复）
    fireEvent.click(within(card).getByRole("button", { name: "回复 成员甲" }));
    const dialog = await screen.findByRole("dialog");
    await waitFor(() => {
      expect(queue.length).toBe(2);
    });
    await act(async () => {
      queue[1].resolve({
        root: rootItem({ canDelete: true, author, replyCount: 6 }),
        items: Array.from({ length: 6 }, (_, index) => replyItem(600 + index)),
        nextAfter: null,
      });
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(within(card).getByText("共 6 条回复 ›")).toBeInTheDocument();
    });
    fireEvent.click(
      within(dialog).getByRole("button", { name: "关闭评论详情" }),
    );
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });

    // 补拉返回 500：确认资格已失效，旧计数不得进入确认文案与请求体
    await act(async () => {
      queue[0].resolve(
        jsonResponse({ code: "server_error", message: "服务异常。" }, 500),
      );
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(
        within(card).getByText("该评论下的回复数已变化，请再次确认删除。"),
      ).toBeInTheDocument();
    });
    // 确认按钮与下一次删除请求都按当前计数（主卡片现值 6）
    expect(within(card).getByText("确认删除？（含 6 条回复）")).toBeInTheDocument();
    expect(within(card).queryByText(/5 条回复/)).toBeNull();

    fireEvent.click(within(card).getByRole("button", { name: "确认删除" }));
    await waitFor(() => {
      expect(api.deleteBodies).toHaveLength(2);
    });
    expect(api.deleteBodies[1]).toBe(JSON.stringify({ expectedReplyCount: 6 }));
  });

it("面板接管后交付的 409 补拉：关闭面板后旧补拉不得回退主卡计数与预览", async () => {
    const api = installApi();
    api.state.session = MEMBER_SESSION;
    const author = { kind: "member" as const, id: 7, displayName: "成员甲" };
    api.state.listItems = [rootItem({ canDelete: true, author, replyCount: 3 })];
    const deleteDeferred = deferred<Response>();
    api.state.remove = () => deleteDeferred.promise;
    const { queue, replies } = deferredReplies();
    api.state.replies = replies;

    render(<NoteComments slug="cc-source-analysis" />);
    const card = (await screen.findByText("根评论正文")).closest("li")!;

    // 根卡删除在途
    fireEvent.click(within(card).getByRole("button", { name: "删除" }));
    fireEvent.click(within(card).getByRole("button", { name: "确认删除" }));
    await waitFor(() => {
      expect(api.deleteIds).toHaveLength(1);
    });

    // 打开面板：面板应用更新的权威摘要（6 条回复）
    fireEvent.click(within(card).getByRole("button", { name: "回复 成员甲" }));
    const dialog = await screen.findByRole("dialog");
    await waitFor(() => {
      expect(queue.length).toBe(1);
    });
    await act(async () => {
      queue[0].resolve({
        root: rootItem({
          canDelete: true,
          author,
          replyCount: 6,
          latestReply: replyItem(605, { body: "更新的回复" }),
        }),
        // 条数与权威回复数一致：不触发末页重建
        items: Array.from({ length: 6 }, (_, index) => replyItem(600 + index)),
        nextAfter: null,
      });
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(within(card).getByText("共 6 条回复 ›")).toBeInTheDocument();
    });

    // 交付 409：卡片的补拉挂起（补拉发起时面板已接管该楼摘要）
    await act(async () => {
      deleteDeferred.resolve(
        jsonResponse(
          {
            code: "reply_count_changed",
            message: "该评论下已有 5 条回复，请刷新后重新确认删除。",
            replyCount: 5,
          },
          409,
        ),
      );
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(queue.length).toBe(2);
    });

    // 关闭面板：容器重新接管该楼摘要
    fireEvent.click(
      within(dialog).getByRole("button", { name: "关闭评论详情" }),
    );
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });

    // 交付旧的补拉结果：主卡片计数与预览都不得回退
    await act(async () => {
      queue[1].resolve({
        root: rootItem({
          canDelete: true,
          author,
          replyCount: 5,
          latestReply: replyItem(599, { body: "旧摘要的回复" }),
        }),
        items: [],
        nextAfter: null,
      });
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(
        within(card).getByText("该评论下的回复数已变化，请再次确认删除。"),
      ).toBeInTheDocument();
    });
    expect(within(card).getByText("共 6 条回复 ›")).toBeInTheDocument();
    expect(within(card).queryByText(/旧摘要的回复/)).toBeNull();
  });

it("容器刷新遇到 404 comment_not_found：根评论卡片被移除", async () => {
    const api = installApi();
    const postDeferred = deferred<Response>();
    api.state.post = () => postDeferred.promise;
    let phase: "open" | "closed" = "open";
    api.state.replies = () => {
      if (phase === "open") {
        return Promise.resolve(
          jsonResponse({ root: rootItem(), items: [], nextAfter: null }),
        );
      }
      return Promise.resolve(
        jsonResponse(
          { code: "comment_not_found", message: "未找到对应的评论。" },
          404,
        ),
      );
    };

    render(<NoteComments slug="cc-source-analysis" />);
    const dialog = await openThreadViaReply();
    await publishReply(dialog, "会被 404 的回复");
    await waitFor(() => {
      expect(api.postBodies).toHaveLength(1);
    });

    phase = "closed";
    fireEvent.click(
      within(dialog).getByRole("button", { name: "关闭评论详情" }),
    );
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });

    await act(async () => {
      const reply = replyItem(500, { body: "会被 404 的回复" });
      applyServerReply(api, reply);
      postDeferred.resolve(jsonResponse(reply, 201));
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(screen.queryByText("根评论正文")).toBeNull();
    });
  });

it("根评论被服务端确认删除后，晚到的列表响应不再把它加回来", async () => {
    const api = installApi();
    api.state.session = {
      user: { id: 7, displayName: "成员甲", isCommentAdmin: true },
      csrfToken: "csrf-member",
      guestCommentsAllowed: true,
    };
    api.state.listItems = [rootItem()];
    const listDeferred = deferred<unknown>();
    let listCalls = 0;
    api.state.list = () => {
      listCalls += 1;
      if (listCalls === 1) {
        return Promise.resolve({
          items: api.state.listItems,
          nextBefore: 500,
          repliesEnabled: true,
        });
      }
      return listDeferred.promise;
    };
    api.state.remove = () =>
      jsonResponse({ code: "comment_not_found", message: "评论不存在。" }, 404);

    render(<NoteComments slug="cc-source-analysis" />);
    const card = await findCard(() => mainCommentList(), "根评论正文");

    // 「读取更多评论」在途
    fireEvent.click(screen.getByRole("button", { name: "读取更多评论" }));
    await waitFor(() => {
      expect(listCalls).toBe(2);
    });

    // 删除：服务端返回 404，根评论被移除
    fireEvent.click(within(card).getByRole("button", { name: "删除" }));
    fireEvent.click(within(card).getByRole("button", { name: "确认删除" }));
    await waitFor(() => {
      expect(screen.queryByText("根评论正文")).toBeNull();
    });

    // 晚到的列表响应：不得把已删除的根评论加回来
    await act(async () => {
      listDeferred.resolve({
        items: [rootItem()],
        nextBefore: null,
        repliesEnabled: true,
      });
      await Promise.resolve();
    });

    expect(screen.queryByText("根评论正文")).toBeNull();
  });

it("根卡删除 409 的补拉挂起时打开面板并发表：晚到的补拉不回退主卡片摘要", async () => {
    const api = installApi();
    api.state.session = {
      user: { id: 7, displayName: "成员甲", isCommentAdmin: true },
      csrfToken: "csrf-member",
      guestCommentsAllowed: true,
    };
    api.state.root = rootItem({ replyCount: 2 });
    api.state.listItems = [rootItem({ replyCount: 2 })];
    const refetchDeferred = deferred<unknown>();
    let repliesCalls = 0;
    api.state.replies = () => {
      repliesCalls += 1;
      if (repliesCalls === 1) return refetchDeferred.promise;
      return Promise.resolve({
        root: api.state.root,
        items: [],
        nextAfter: null,
      });
    };
    api.state.remove = () =>
      jsonResponse(
        { code: "reply_count_changed", message: "回复数已变化。", replyCount: 3 },
        409,
      );

    render(<NoteComments slug="cc-source-analysis" />);
    const card = await findCard(() => mainCommentList(), "根评论正文");

    // 删除根评论：服务端 409，卡片补拉权威摘要（挂起）
    fireEvent.click(within(card).getByRole("button", { name: "删除" }));
    fireEvent.click(within(card).getByRole("button", { name: "确认删除" }));
    await waitFor(() => {
      expect(api.deleteIds).toEqual([401]);
    });

    // 打开面板并发表回复：面板接管该楼摘要
    const dialog = await openThreadViaReply();
    await publishReply(dialog, "面板里的回复");
    await waitFor(() => {
      expect(within(dialog).getByText("相关回复共 3 条")).toBeInTheDocument();
    });
    const card2 = await findCard(() => mainCommentList(), "根评论正文");
    await waitFor(() => {
      expect(
        within(card2).getByRole("button", { name: "查看全部 3 条回复" }),
      ).toBeInTheDocument();
    });

    // 晚到的 409 补拉：不得回退主卡片摘要
    await act(async () => {
      refetchDeferred.resolve({
        root: rootItem({ replyCount: 2 }),
        items: [],
        nextAfter: null,
      });
      await Promise.resolve();
    });
    expect(
      within(card2).getByRole("button", { name: "查看全部 3 条回复" }),
    ).toBeInTheDocument();
  });

it("409 完成后发表并关闭面板：容器 GET 仍更新主卡片的计数与预览", async () => {
    const api = installApi();
    api.state.session = {
      user: { id: 7, displayName: "成员甲", isCommentAdmin: true },
      csrfToken: "csrf-member",
      guestCommentsAllowed: true,
    };
    const preview = replyItem(402);
    api.state.root = rootItem({ replyCount: 2, latestReply: preview });
    api.state.listItems = [
      rootItem({ replyCount: 2, latestReply: preview }),
    ];
    const refetchDeferred = deferred<unknown>();
    let repliesCalls = 0;
    api.state.replies = () => {
      repliesCalls += 1;
      if (repliesCalls === 1) return refetchDeferred.promise;
      return Promise.resolve({
        root: api.state.root,
        items: [],
        nextAfter: null,
      });
    };
    api.state.remove = () =>
      jsonResponse(
        { code: "reply_count_changed", message: "回复数已变化。", replyCount: 3 },
        409,
      );
    const postDeferred = deferred<Response>();
    api.state.post = () => postDeferred.promise;

    render(<NoteComments slug="cc-source-analysis" />);
    const card = await findCard(() => mainCommentList(), "根评论正文");

    // 删除根评论：服务端 409，卡片补拉（挂起）
    fireEvent.click(within(card).getByRole("button", { name: "删除" }));
    fireEvent.click(within(card).getByRole("button", { name: "确认删除" }));
    await waitFor(() => {
      expect(api.deleteIds).toEqual([401]);
    });

    // 打开面板并发表
    const dialog = await openThreadViaReply();
    await publishReply(dialog, "409 之后的回复");
    await waitFor(() => {
      expect(api.postBodies).toHaveLength(1);
    });

    // 关闭面板
    await closeThread();

    // 409 的补拉此时才返回：面板已接管过，不再覆盖主卡片
    await act(async () => {
      refetchDeferred.resolve({
        root: rootItem({ replyCount: 2, latestReply: preview }),
        items: [],
        nextAfter: null,
      });
      await Promise.resolve();
    });

    // 201 交付：容器 GET 拿到权威摘要
    await act(async () => {
      const reply = replyItem(500, { body: "409 之后的回复" });
      applyServerReply(api, reply);
      postDeferred.resolve(jsonResponse(reply, 201));
      await Promise.resolve();
    });

    const card2 = await findCard(() => mainCommentList(), "根评论正文");
    await waitFor(() => {
      expect(
        within(card2).getByRole("button", { name: "查看全部 3 条回复" }),
      ).toBeInTheDocument();
    });
    // 预览也同步为最新回复
    await waitFor(() => {
      expect(within(card2).getByText(/访客丙：409 之后的回复/)).toBeInTheDocument();
    });
  });

it("关闭面板后交付发表 404：根评论被移除，晚到列表不再复活该楼", async () => {
    const api = installApi();
    api.state.session = MEMBER_SESSION;
    api.state.nextBefore = 500;
    const listDeferred = deferred<unknown>();
    let listCalls = 0;
    api.state.list = () => {
      listCalls += 1;
      if (listCalls === 1) {
        return Promise.resolve({
          items: api.state.listItems,
          nextBefore: 500,
          repliesEnabled: true,
        });
      }
      return listDeferred.promise;
    };
    const postDeferred = deferred<Response>();
    api.state.post = () => postDeferred.promise;

    render(<NoteComments slug="cc-source-analysis" />);
    await findCard(() => mainCommentList(), "根评论正文");

    // 「读取更多评论」在途
    fireEvent.click(screen.getByRole("button", { name: "读取更多评论" }));
    await waitFor(() => {
      expect(listCalls).toBe(2);
    });

    // 打开面板发表后关闭面板
    const dialog = await openThreadViaReply();
    await publishReply(dialog, "根评论已消失");
    await waitFor(() => {
      expect(api.postBodies).toHaveLength(1);
    });
    await closeThread();

    // 404 到达：根评论被移除
    await act(async () => {
      postDeferred.resolve(
        jsonResponse(
          { code: "comment_not_found", message: "未找到该评论。" },
          404,
        ),
      );
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(screen.queryByText("根评论正文")).toBeNull();
    });

    // 晚到的列表响应：不得把已删除的楼加回来
    await act(async () => {
      listDeferred.resolve({
        items: [rootItem()],
        nextBefore: null,
        repliesEnabled: true,
      });
      await Promise.resolve();
    });
    expect(screen.queryByText("根评论正文")).toBeNull();
  });

it("409 补拉挂起期间开关过面板：旧响应不得回退主卡片的计数与预览", async () => {
    const api = installApi();
    api.state.session = {
      user: { id: 7, displayName: "成员甲", isCommentAdmin: true },
      csrfToken: "csrf-member",
      guestCommentsAllowed: true,
    };
    const preview = replyItem(402);
    api.state.root = rootItem({ replyCount: 2, latestReply: preview });
    api.state.listItems = [rootItem({ replyCount: 2, latestReply: preview })];
    const refetchDeferred = deferred<unknown>();
    let repliesCalls = 0;
    api.state.replies = () => {
      repliesCalls += 1;
      if (repliesCalls === 1) return refetchDeferred.promise;
      return Promise.resolve({
        root: api.state.root,
        items: [],
        nextAfter: null,
      });
    };
    api.state.remove = () =>
      jsonResponse(
        { code: "reply_count_changed", message: "回复数已变化。", replyCount: 9 },
        409,
      );

    render(<NoteComments slug="cc-source-analysis" />);
    const card = await findCard(() => mainCommentList(), "根评论正文");
    fireEvent.click(within(card).getByRole("button", { name: "删除" }));
    fireEvent.click(within(card).getByRole("button", { name: "确认删除" }));
    await waitFor(() => {
      expect(repliesCalls).toBe(1);
    });

    // 补拉挂起期间打开面板：面板接管该楼摘要，随后关闭
    await openThreadViaReply();
    await closeThread();

    // 面板关闭后才交付旧的补拉响应
    await act(async () => {
      refetchDeferred.resolve({
        root: rootItem({ replyCount: 9, latestReply: replyItem(999) }),
        items: [],
        nextAfter: null,
      });
      await Promise.resolve();
    });

    // 计数与预览都不回退
    const card2 = await findCard(() => mainCommentList(), "根评论正文");
    expect(
      within(card2).getByRole("button", { name: "查看全部 2 条回复" }),
    ).toBeInTheDocument();
    expect(within(card2).getByText(/访客丙：回复正文-402/)).toBeInTheDocument();
    expect(within(card2).queryByText(/回复正文-999/)).toBeNull();
  });

it("面板的权威 GET 返回根评论 404 后关闭：不再对该楼发 GET", async () => {
    const api = installApi();
    const calls: Array<Deferred<unknown>> = [];
    api.state.replies = () => {
      const pending = deferred<unknown>();
      calls.push(pending);
      return pending.promise;
    };
    api.state.post = () =>
      jsonResponse(replyItem(500, { body: "会落定的回复" }), 201);

    render(<NoteComments slug="cc-source-analysis" />);
    const dialog = await openThreadViaReply();
    await waitFor(() => {
      expect(calls.length).toBe(1);
    });
    await act(async () => {
      calls[0].resolve({
        root: rootItem({ replyCount: 0 }),
        items: [],
        nextAfter: null,
      });
      await Promise.resolve();
    });

    await publishReply(dialog, "会落定的回复");
    await waitFor(() => {
      expect(calls.length).toBe(2);
    });

    // 权威 GET 返回根评论 404：面板进入已删除态
    await act(async () => {
      calls[1].resolve(
        jsonResponse(
          { code: "comment_not_found", message: "评论不存在。" },
          404,
        ),
      );
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(within(dialog).getByText("该评论已被删除")).toBeInTheDocument();
    });

    // 关闭面板：刷新责任已结束，不得再为该楼发 GET
    await closeThread();

    // 关闭后交付仍在途的写入：已确认删除的根评论不得再被安排刷新
    await act(async () => {
      startCommentWrite("cc-source-analysis", {
        parentId: 401,
        kind: "create",
      });
      settleCommentWrite(
        "cc-source-analysis",
        { parentId: 401, kind: "create" },
        {
          status: "created",
          kind: "create",
          parentId: 401,
          comment: replyItem(600) as unknown as CommentItem,
        },
      );
      await Promise.resolve();
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(calls.length).toBe(2);
  });

it("根卡删除落定前打开的面板：删除落定后面板进入已删除态", async () => {
    const api = installApi();
    api.state.session = {
      user: { id: 7, displayName: "成员甲", isCommentAdmin: true },
      csrfToken: "csrf-member",
      guestCommentsAllowed: true,
    };
    const deleteDeferred = deferred<Response>();
    api.state.remove = () => deleteDeferred.promise;
    const calls: Array<Deferred<unknown>> = [];
    api.state.replies = () => {
      const pending = deferred<unknown>();
      calls.push(pending);
      return pending.promise;
    };

    render(<NoteComments slug="cc-source-analysis" />);
    const card = await findCard(() => mainCommentList(), "根评论正文");
    fireEvent.click(within(card).getByRole("button", { name: "删除" }));
    fireEvent.click(within(card).getByRole("button", { name: "确认删除" }));
    await waitFor(() => {
      expect(api.deleteIds).toEqual([401]);
    });

    // 删除尚未落定：面板仍可打开
    const dialog = await openThreadViaReply();
    await waitFor(() => {
      expect(calls.length).toBe(1);
    });
    await act(async () => {
      calls[0].resolve({
        root: rootItem({ replyCount: 0 }),
        items: [],
        nextAfter: null,
      });
      await Promise.resolve();
    });

    // 删除落定：已打开的面板进入已删除态，主卡片被移除
    await act(async () => {
      deleteDeferred.resolve(new Response(null, { status: 204 }));
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(within(dialog).getByText("该评论已被删除")).toBeInTheDocument();
    });
    await waitFor(() => {
      expect(screen.queryByText("根评论正文")).toBeNull();
    });
  });

it("409 补拉失败：本地二次确认仍可用，主卡片不被兜底覆盖，权威计数最终应用", async () => {
    const api = installApi();
    api.state.session = {
      user: { id: 7, displayName: "成员甲", isCommentAdmin: true },
      csrfToken: "csrf-member",
      guestCommentsAllowed: true,
    };
    const preview = replyItem(402);
    api.state.root = rootItem({ replyCount: 2, latestReply: preview });
    api.state.listItems = [rootItem({ replyCount: 2, latestReply: preview })];
    const calls: Array<Deferred<unknown>> = [];
    let repliesCalls = 0;
    api.state.replies = () => {
      repliesCalls += 1;
      // 第四次是 409 补拉：服务端失败
      if (repliesCalls === 4) {
        return Promise.resolve(
          jsonResponse({ code: "server_error", message: "服务异常。" }, 500),
        );
      }
      const pending = deferred<unknown>();
      calls.push(pending);
      return pending.promise;
    };
    api.state.post = () =>
      jsonResponse(replyItem(500, { body: "先发表的回复" }), 201);
    api.state.remove = () =>
      jsonResponse(
        { code: "reply_count_changed", message: "回复数已变化。", replyCount: 4 },
        409,
      );

    render(<NoteComments slug="cc-source-analysis" />);
    const dialog = await openThreadViaReply();
    await waitFor(() => {
      expect(repliesCalls).toBe(1);
    });
    await act(async () => {
      calls[0].resolve({
        root: rootItem({ replyCount: 2, latestReply: preview }),
        items: [replyItem(402), replyItem(403)],
        nextAfter: null,
      });
      await Promise.resolve();
    });

    // 发表回复：面板发起权威刷新（挂起）
    await publishReply(dialog, "先发表的回复");
    await waitFor(() => {
      expect(repliesCalls).toBe(2);
    });

    // 关闭面板：未完成的刷新移交给容器接手（挂起）
    await closeThread();
    await waitFor(() => {
      expect(repliesCalls).toBe(3);
    });

    // 删除根评论遇到 409：补拉失败
    const card = await findCard(() => mainCommentList(), "根评论正文");
    fireEvent.click(within(card).getByRole("button", { name: "删除" }));
    fireEvent.click(within(card).getByRole("button", { name: "确认删除" }));
    await waitFor(() => {
      expect(repliesCalls).toBe(4);
    });

    // 本地二次确认仍可用
    await waitFor(() => {
      expect(
        within(card).getByText("该评论下已有 4 条回复，请再次确认删除。"),
      ).toBeInTheDocument();
    });
    expect(
      within(card).getByText("确认删除？（含 4 条回复）"),
    ).toBeInTheDocument();

    // 兜底只供本地使用：主卡片摘要不被改写，也没有被误记为已完成
    expect(
      within(card).getByRole("button", { name: "查看全部 3 条回复" }),
    ).toBeInTheDocument();

    // 容器接手的权威 GET 返回权威值：计数与预览照常应用
    // （失败的 409 补拉不得作废这次读取）
    await act(async () => {
      calls[2].resolve({
        root: rootItem({ replyCount: 5, latestReply: replyItem(600) }),
        items: [],
        nextAfter: null,
      });
      await Promise.resolve();
    });
    const card2 = await findCard(() => mainCommentList(), "根评论正文");
    await waitFor(() => {
      expect(
        within(card2).getByRole("button", { name: "查看全部 5 条回复" }),
      ).toBeInTheDocument();
    });
    expect(within(card2).getByText(/访客丙：回复正文-600/)).toBeInTheDocument();
  });

  it("409 提示后取消确认：旧通知结束，不再留下「请再次确认删除」", async () => {
    const api = installApi();
    api.state.session = MEMBER_SESSION;
    const author = { kind: "member" as const, id: 7, displayName: "成员甲" };
    api.state.listItems = [rootItem({ canDelete: true, author, replyCount: 3 })];
    api.state.root = rootItem({ canDelete: true, author, replyCount: 5 });
    api.state.remove = () =>
      jsonResponse(
        {
          code: "reply_count_changed",
          message: "该评论下已有 5 条回复，请刷新后重新确认删除。",
          replyCount: 5,
        },
        409,
      );

    render(<NoteComments slug="cc-source-analysis" />);
    const card = (await screen.findByText("根评论正文")).closest("li")!;

    fireEvent.click(within(card).getByRole("button", { name: "删除" }));
    fireEvent.click(within(card).getByRole("button", { name: "确认删除" }));

    // 409：要求重新确认，计数按权威值
    await waitFor(() => {
      expect(
        within(card).getByText("该评论下已有 5 条回复，请再次确认删除。"),
      ).toBeInTheDocument();
    });
    expect(within(card).getByText("确认删除？（含 5 条回复）")).toBeInTheDocument();

    // 取消确认：上一轮的 409 通知必须结束
    fireEvent.click(within(card).getByRole("button", { name: "取消" }));
    await waitFor(() => {
      expect(
        within(card).queryByText("该评论下已有 5 条回复，请再次确认删除。"),
      ).toBeNull();
    });
    expect(within(card).queryByText(/请再次确认删除/)).toBeNull();
  });

  it("409 提示后再遇 403：权限错误可见，不被旧的 409 通知遮住", async () => {
    const api = installApi();
    api.state.session = MEMBER_SESSION;
    const author = { kind: "member" as const, id: 7, displayName: "成员甲" };
    api.state.listItems = [rootItem({ canDelete: true, author, replyCount: 3 })];
    api.state.root = rootItem({ canDelete: true, author, replyCount: 5 });
    let removeCalls = 0;
    api.state.remove = () => {
      removeCalls += 1;
      if (removeCalls === 1) {
        return jsonResponse(
          {
            code: "reply_count_changed",
            message: "该评论下已有 5 条回复，请刷新后重新确认删除。",
            replyCount: 5,
          },
          409,
        );
      }
      return jsonResponse(
        { code: "forbidden", message: "没有权限删除该评论。" },
        403,
      );
    };

    render(<NoteComments slug="cc-source-analysis" />);
    const card = (await screen.findByText("根评论正文")).closest("li")!;

    fireEvent.click(within(card).getByRole("button", { name: "删除" }));
    fireEvent.click(within(card).getByRole("button", { name: "确认删除" }));
    await waitFor(() => {
      expect(
        within(card).getByText("该评论下已有 5 条回复，请再次确认删除。"),
      ).toBeInTheDocument();
    });

    // 再次确认删除：这次服务端回 403
    fireEvent.click(within(card).getByRole("button", { name: "确认删除" }));
    await waitFor(() => {
      expect(
        within(card).getByText("没有权限删除该评论。"),
      ).toBeInTheDocument();
    });
    // 旧的 409 通知不得遮住这次的真实错误
    expect(within(card).queryByText(/请再次确认删除/)).toBeNull();
  });

  it("根评论确认删除后重挂载：交付此前发出的回复 DELETE 不再为该楼发 GET", async () => {
    const api = installApi();
    // 管理员视角：根评论与楼中楼回复都可删除
    api.state.session = {
      user: { id: 7, displayName: "成员甲", isCommentAdmin: true },
      csrfToken: "csrf-member",
      guestCommentsAllowed: true,
    };
    api.state.listItems = [rootItem({ replyCount: 1 })];
    const deleteDeferred = deferred<Response>();
    api.state.remove = () => deleteDeferred.promise;
    const { queue, replies } = deferredReplies();
    api.state.replies = replies;

    const first = render(<NoteComments slug="cc-source-analysis" />);
    const dialog = await openThreadViaReply();

    // 首屏：一条回复
    await act(async () => {
      queue[0].resolve({
        root: rootItem({ replyCount: 1 }),
        items: [replyItem(402)],
        nextAfter: null,
      });
      await Promise.resolve();
    });
    await within(dialog).findByText("回复正文-402");

    // 发表一条回复：本轮权威读取在途
    await publishReply(dialog, "删除在途时发表的回复");
    await waitFor(() => {
      expect(queue.length).toBe(2);
    });

    // 删除该回复：DELETE 在途（不中止）
    const replyCard = (await within(dialog).findByText("回复正文-402")).closest(
      "li",
    )!;
    fireEvent.click(within(replyCard).getByRole("button", { name: "删除" }));
    fireEvent.click(
      within(replyCard).getByRole("button", { name: "确认删除" }),
    );
    await waitFor(() => {
      expect(api.deleteIds).toEqual([402]);
    });

    // 面板的权威读取确认根评论已被删除（404）
    await act(async () => {
      queue[1].resolve(
        jsonResponse(
          { code: "comment_not_found", message: "未找到对应的评论。" },
          404,
        ),
      );
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(screen.queryByText("根评论正文")).toBeNull();
    });

    // 离开札记页再回来：终止状态必须跨挂载保留
    first.unmount();
    api.state.listItems = [];
    render(<NoteComments slug="cc-source-analysis" />);
    const callsBefore = api.repliesCalls.length;

    // 此前发出的回复 DELETE 此刻才交付 204
    await act(async () => {
      deleteDeferred.resolve(new Response(null, { status: 204 }));
      await Promise.resolve();
    });

    // 已终止的楼不得再被发起 GET
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(api.repliesCalls.length).toBe(callsBefore);
  });

  it("409 兜底被更晚的权威摘要撤销：确认文案与删除请求体都用权威计数", async () => {
    const api = installApi();
    api.state.session = MEMBER_SESSION;
    const author = { kind: "member" as const, id: 7, displayName: "成员甲" };
    // 主卡片旧值 5 条回复；409 给出的服务端计数是 7
    api.state.listItems = [rootItem({ canDelete: true, author, replyCount: 5 })];
    api.state.remove = () =>
      jsonResponse(
        {
          code: "reply_count_changed",
          message: "该评论下已有 7 条回复，请刷新后重新确认删除。",
          replyCount: 7,
        },
        409,
      );
    let repliesCalls = 0;
    api.state.replies = () => {
      repliesCalls += 1;
      if (repliesCalls === 1) {
        // 409 的补拉：服务端失败，卡片只剩兜底计数
        return Promise.resolve(
          jsonResponse({ code: "server_error", message: "服务异常。" }, 500),
        );
      }
      // 面板的权威读取：计数与主卡片旧值相同（5 条）
      return Promise.resolve({
        root: rootItem({ canDelete: true, author, replyCount: 5 }),
        items: [
          replyItem(402),
          replyItem(403),
          replyItem(404),
          replyItem(405),
          replyItem(406),
        ],
        nextAfter: null,
      });
    };

    render(<NoteComments slug="cc-source-analysis" />);
    const card = (await screen.findByText("根评论正文")).closest("li")!;

    // 删除根评论：服务端 409，补拉失败 → 只剩兜底计数 7
    fireEvent.click(within(card).getByRole("button", { name: "删除" }));
    fireEvent.click(within(card).getByRole("button", { name: "确认删除" }));
    await waitFor(() => {
      expect(
        within(card).getByText("该评论下已有 7 条回复，请再次确认删除。"),
      ).toBeInTheDocument();
    });
    expect(within(card).getByText("确认删除？（含 7 条回复）")).toBeInTheDocument();

    // 面板应用一份与主卡片旧值相同的权威计数：更晚的权威摘要让旧兜底失效
    fireEvent.click(within(card).getByRole("button", { name: "回复 成员甲" }));
    const dialog = await screen.findByRole("dialog");
    await waitFor(() => {
      expect(within(dialog).getByText("相关回复共 5 条")).toBeInTheDocument();
    });
    await waitFor(() => {
      expect(
        within(card).queryByText("该评论下已有 7 条回复，请再次确认删除。"),
      ).toBeNull();
    });
    expect(within(card).getByText("确认删除？（含 5 条回复）")).toBeInTheDocument();
    expect(within(card).queryByText(/7 条回复/)).toBeNull();

    // 关闭面板后确认删除：请求体按权威计数
    fireEvent.click(
      within(dialog).getByRole("button", { name: "关闭评论详情" }),
    );
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });
    fireEvent.click(within(card).getByRole("button", { name: "确认删除" }));
    await waitFor(() => {
      expect(api.deleteBodies).toHaveLength(2);
    });
    expect(api.deleteBodies[1]).toBe(JSON.stringify({ expectedReplyCount: 5 }));
  });


  it("旧 409 晚于面板权威读取送达且补拉失败：确认文案与下一次删除都用权威计数", async () => {
    const api = installApi();
    api.state.session = MEMBER_SESSION;
    const author = { kind: "member" as const, id: 7, displayName: "成员甲" };
    api.state.listItems = [rootItem({ canDelete: true, author, replyCount: 3 })];
    // 根评论删除在途：服务端稍后才会用 409 拒绝
    const deleteDeferred = deferred<Response>();
    api.state.remove = () => deleteDeferred.promise;
    const { queue, replies } = deferredReplies();
    api.state.replies = replies;

    render(<NoteComments slug="cc-source-analysis" />);
    const card = (await screen.findByText("根评论正文")).closest("li")!;

    // 发出 DELETE：这一刻的权威摘要版本被记下
    fireEvent.click(within(card).getByRole("button", { name: "删除" }));
    fireEvent.click(within(card).getByRole("button", { name: "确认删除" }));
    await waitFor(() => {
      expect(api.deleteIds).toEqual([401]);
    });

    // 删除在途期间面板读到了更新的权威计数（6）：主卡片随之更新
    fireEvent.click(within(card).getByRole("button", { name: "回复 成员甲" }));
    await screen.findByRole("dialog");
    await waitFor(() => {
      expect(queue.length).toBe(1);
    });
    await act(async () => {
      queue[0].resolve({
        root: rootItem({ canDelete: true, author, replyCount: 6 }),
        items: Array.from({ length: 6 }, (_, index) => replyItem(600 + index)),
        nextAfter: null,
      });
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(within(card).getByText("共 6 条回复 ›")).toBeInTheDocument();
    });

    // 关闭面板：409 到达时面板已不在，这次 409 的补拉仍要按权威值判断
    await closeThread();

    // DELETE 此刻才返回 409：它携带的计数（7）已经过期
    await act(async () => {
      deleteDeferred.resolve(
        jsonResponse(
          {
            code: "reply_count_changed",
            message: "该评论下已有 7 条回复，请刷新后重新确认删除。",
            replyCount: 7,
          },
          409,
        ),
      );
      await Promise.resolve();
    });

    // 409 的补拉失败
    await waitFor(() => {
      expect(queue.length).toBe(2);
    });
    await act(async () => {
      queue[1].resolve(
        jsonResponse({ code: "server_error", message: "服务异常。" }, 500),
      );
      await Promise.resolve();
    });

    // 确认资格按权威值重算：文案与下一次删除都用权威计数 6
    await waitFor(() => {
      expect(
        within(card).getByText("该评论下的回复数已变化，请再次确认删除。"),
      ).toBeInTheDocument();
    });
    expect(within(card).getByText("确认删除？（含 6 条回复）")).toBeInTheDocument();
    expect(within(card).queryByText(/7 条回复/)).toBeNull();

    fireEvent.click(within(card).getByRole("button", { name: "确认删除" }));
    await waitFor(() => {
      expect(api.deleteBodies).toHaveLength(2);
    });
    expect(api.deleteBodies[1]).toBe(JSON.stringify({ expectedReplyCount: 6 }));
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
});
