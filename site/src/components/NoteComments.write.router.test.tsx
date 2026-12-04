import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { NoteComments } from "./NoteComments";
import { resetCommentWriteStore, subscribeCommentSlugEvents } from "./commentWriteStore";
import type { CommentWriteEvent } from "./commentWriteStore";
import { applyServerDelete, applyServerReply, deferred, findCard, installApi, jsonResponse, mainCommentList, MEMBER_SESSION, openThreadViaReply, panelComposer, publishReply, replyItem, rootItem, threadReplyList } from "./noteCommentsWriteTestKit";
import type { Deferred } from "./noteCommentsWriteTestKit";

describe("札记评论楼中楼写入侧（S5）· 容器路由与写入时序", () => {
  beforeEach(() => {
    resetCommentWriteStore();
    globalThis.sessionStorage.clear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    globalThis.sessionStorage.clear();
    resetCommentWriteStore();
  });

  it("服务端不支持楼中楼时不渲染「回复」入口", async () => {
    const api = installApi();
    api.state.repliesEnabled = false;
    render(<NoteComments slug="cc-source-analysis" />);

    const card = (await screen.findByText("根评论正文")).closest("li")!;
    expect(
      within(card).queryByRole("button", { name: "回复 成员乙" }),
    ).toBeNull();
  });

  it("面板关闭时的在途发表：请求不中止，落定后重开面板只见一条回复、草稿已清空、主列表摘要已更新", async () => {
    const api = installApi();
    const postDeferred = deferred<Response>();
    api.state.post = () => postDeferred.promise;

    render(<NoteComments slug="cc-source-analysis" />);
    const dialog = await openThreadViaReply();
    await publishReply(dialog, "关闭面板前发出的回复");
    await waitFor(() => {
      expect(api.postBodies).toHaveLength(1);
    });

    // 关闭面板：在途请求不中止
    fireEvent.click(
      within(dialog).getByRole("button", { name: "关闭评论详情" }),
    );
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });

    // 服务端此时才返回 201
    await act(async () => {
      const reply = replyItem(500, { body: "关闭面板前发出的回复" });
      applyServerReply(api, reply);
      postDeferred.resolve(jsonResponse(reply, 201));
      await Promise.resolve();
    });

    // 主列表摘要被容器刷新更新
    await waitFor(async () => {
      const card = await findCard(() => mainCommentList(), "根评论正文");
      expect(
        within(card).getByRole("button", { name: "查看全部 1 条回复" }),
      ).toBeInTheDocument();
    });

    // 重开面板：只见一条回复，已发表的草稿已清空
    const dialog2 = await openThreadViaReply();
    await waitFor(() => {
      expect(threadReplyList(dialog2).querySelectorAll("li").length).toBe(1);
    });
    expect(panelComposer(dialog2)).toHaveValue("");
  });

  it("重开前 201 未送达：草稿未改写时只产生一次 POST，落定后正文框为空且按钮恢复可用", async () => {
    const api = installApi();
    const postDeferred = deferred<Response>();
    api.state.post = () => postDeferred.promise;

    render(<NoteComments slug="cc-source-analysis" />);
    const dialog = await openThreadViaReply();
    await publishReply(dialog, "草稿 A");
    await waitFor(() => {
      expect(api.postBodies).toHaveLength(1);
    });

    // 关闭后立即重开：提交按钮仍被在途写入禁用
    fireEvent.click(
      within(dialog).getByRole("button", { name: "关闭评论详情" }),
    );
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });
    const dialog2 = await openThreadViaReply();
    await waitFor(() => {
      expect(
        within(dialog2).getByRole("button", { name: "发表回复" }),
      ).toBeDisabled();
    });

    // 旧请求落定
    await act(async () => {
      const reply = replyItem(500, { body: "草稿 A" });
      applyServerReply(api, reply);
      postDeferred.resolve(jsonResponse(reply, 201));
      await Promise.resolve();
    });

    // 落定后正文框为空、提交按钮恢复可用
    await waitFor(() => {
      expect(panelComposer(dialog2)).toHaveValue("");
    });
    fireEvent.change(panelComposer(dialog2), { target: { value: "第二条" } });
    await waitFor(() => {
      expect(
        within(dialog2).getByRole("button", { name: "发表回复" }),
      ).not.toBeDisabled();
    });
    // 再次点击不会产生第二个 POST（草稿为空时按钮禁用）
    expect(api.postBodies).toHaveLength(1);
  });

  it("重开前 201 未送达且草稿被改写为 B：正文框仍显示 B，sessionStorage 中该 scope 仍是 B", async () => {
    const api = installApi();
    const postDeferred = deferred<Response>();
    api.state.post = () => postDeferred.promise;

    render(<NoteComments slug="cc-source-analysis" />);
    const dialog = await openThreadViaReply();
    await publishReply(dialog, "草稿 A");
    await waitFor(() => {
      expect(api.postBodies).toHaveLength(1);
    });

    // 等待期间把草稿改写成 B
    fireEvent.change(panelComposer(dialog), { target: { value: "草稿 B" } });

    fireEvent.click(
      within(dialog).getByRole("button", { name: "关闭评论详情" }),
    );
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });

    await act(async () => {
      const reply = replyItem(500, { body: "草稿 A" });
      applyServerReply(api, reply);
      postDeferred.resolve(jsonResponse(reply, 201));
      await Promise.resolve();
    });

    const dialog2 = await openThreadViaReply();
    await waitFor(() => {
      expect(panelComposer(dialog2)).toHaveValue("草稿 B");
    });
    expect(
      globalThis.sessionStorage.getItem(
        "wangjinghong:note-comment-draft:cc-source-analysis:reply:401",
      ),
    ).toBe("草稿 B");
  });

  it("离开札记页后在途发表落定：重新挂载并打开同一楼，计数归零、正文框不再显示草稿 A、不产生第二个 POST", async () => {
    const api = installApi();
    const postDeferred = deferred<Response>();
    api.state.post = () => postDeferred.promise;

    const { rerender } = render(<NoteComments slug="cc-source-analysis" />);
    const dialog = await openThreadViaReply();
    await publishReply(dialog, "离开前发出的回复");
    await waitFor(() => {
      expect(api.postBodies).toHaveLength(1);
    });

    // 离开札记页
    rerender(<NoteComments slug="cc-other" />);
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });

    // 在途发表落定（清草稿由 store 内部执行，与组件是否挂载无关）
    await act(async () => {
      const reply = replyItem(500, { body: "离开前发出的回复" });
      applyServerReply(api, reply);
      postDeferred.resolve(jsonResponse(reply, 201));
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(
        globalThis.sessionStorage.getItem(
          "wangjinghong:note-comment-draft:cc-source-analysis:reply:401",
        ),
      ).toBeNull();
    });

    // 回到同一篇札记并打开同一楼
    api.state.listItems = [rootItem({ replyCount: 1 })];
    rerender(<NoteComments slug="cc-source-analysis" />);
    const dialog2 = await openThreadViaReply();
    await waitFor(() => {
      expect(threadReplyList(dialog2).querySelectorAll("li").length).toBe(1);
    });
    expect(panelComposer(dialog2)).toHaveValue("");
    fireEvent.change(panelComposer(dialog2), { target: { value: "再来一条" } });
    await waitFor(() => {
      expect(
        within(dialog2).getByRole("button", { name: "发表回复" }),
      ).not.toBeDisabled();
    });
    // 不产生第二个 POST
    expect(api.postBodies).toHaveLength(1);
    // 主列表摘要已更新
    const card = await findCard(() => mainCommentList(), "根评论正文");
    expect(
      within(card).getByRole("button", { name: "查看全部 1 条回复" }),
    ).toBeInTheDocument();
  });

  it("离开札记页后在途写入落定且不打开面板（列表响应先到）：主卡片摘要不停在写入前的值", async () => {
    const api = installApi();
    const postDeferred = deferred<Response>();
    api.state.post = () => postDeferred.promise;
    const listDeferred = deferred<unknown>();
    const refreshDeferred = deferred<unknown>();
    let phase: "panel" | "after" = "panel";
    api.state.list = () => {
      if (phase === "panel") {
        return Promise.resolve(
          jsonResponse({
            items: [rootItem()],
            nextBefore: null,
            repliesEnabled: true,
          }),
        );
      }
      return listDeferred.promise;
    };
    api.state.replies = () => {
      if (phase === "panel") {
        return Promise.resolve(
          jsonResponse({ root: rootItem(), items: [], nextAfter: null }),
        );
      }
      return refreshDeferred.promise;
    };

    const { rerender } = render(<NoteComments slug="cc-source-analysis" />);
    const dialog = await openThreadViaReply();
    await publishReply(dialog, "离开后落定的回复");
    await waitFor(() => {
      expect(api.postBodies).toHaveLength(1);
    });

    phase = "after";
    rerender(<NoteComments slug="cc-other" />);
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });
    rerender(<NoteComments slug="cc-source-analysis" />);

    await act(async () => {
      const reply = replyItem(500, { body: "离开后落定的回复" });
      applyServerReply(api, reply);
      postDeferred.resolve(jsonResponse(reply, 201));
      await Promise.resolve();
    });

    await act(async () => {
      listDeferred.resolve({
        items: [rootItem({ replyCount: 0 })],
        nextBefore: null,
        repliesEnabled: true,
      });
      await Promise.resolve();
      refreshDeferred.resolve({
        root: rootItem({ replyCount: 1 }),
        items: [],
        nextAfter: null,
      });
      await Promise.resolve();
    });

    console.log("[dbg] listCalls", api.listCalls.length, "repliesCalls", api.repliesCalls.length);
    const card = await findCard(() => mainCommentList(), "根评论正文");
    await waitFor(() => {
      expect(
        within(card).getByRole("button", { name: "查看全部 1 条回复" }),
      ).toBeInTheDocument();
    });
  });

  it("离开札记页后在途写入落定且不打开面板（容器刷新先到）：主卡片摘要不停在写入前的值", async () => {
    const api = installApi();
    const postDeferred = deferred<Response>();
    api.state.post = () => postDeferred.promise;
    const listDeferred = deferred<unknown>();
    const refreshDeferred = deferred<unknown>();
    let phase: "panel" | "after" = "panel";
    api.state.list = () => {
      if (phase === "panel") {
        return Promise.resolve(
          jsonResponse({
            items: [rootItem()],
            nextBefore: null,
            repliesEnabled: true,
          }),
        );
      }
      return listDeferred.promise;
    };
    api.state.replies = () => {
      if (phase === "panel") {
        return Promise.resolve(
          jsonResponse({ root: rootItem(), items: [], nextAfter: null }),
        );
      }
      return refreshDeferred.promise;
    };

    const { rerender } = render(<NoteComments slug="cc-source-analysis" />);
    const dialog = await openThreadViaReply();
    await publishReply(dialog, "离开后落定的回复");
    await waitFor(() => {
      expect(api.postBodies).toHaveLength(1);
    });

    phase = "after";
    rerender(<NoteComments slug="cc-other" />);
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });
    rerender(<NoteComments slug="cc-source-analysis" />);

    await act(async () => {
      const reply = replyItem(500, { body: "离开后落定的回复" });
      applyServerReply(api, reply);
      postDeferred.resolve(jsonResponse(reply, 201));
      await Promise.resolve();
    });

    await act(async () => {
      refreshDeferred.resolve({
        root: rootItem({ replyCount: 1 }),
        items: [],
        nextAfter: null,
      });
      await Promise.resolve();
      listDeferred.resolve({
        items: [rootItem({ replyCount: 0 })],
        nextBefore: null,
        repliesEnabled: true,
      });
      await Promise.resolve();
    });

    const card = await findCard(() => mainCommentList(), "根评论正文");
    await waitFor(() => {
      expect(
        within(card).getByRole("button", { name: "查看全部 1 条回复" }),
      ).toBeInTheDocument();
    });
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

  it("两次写入先后落定且第一次刷新最后返回：主卡片摘要以最新发起的那次刷新为准", async () => {
    const api = installApi();
    api.state.session = MEMBER_SESSION;
    const author = { kind: "member", id: 7, displayName: "成员甲" };
    api.state.root = rootItem({ replyCount: 1 });
    api.state.replyPages = {
      first: { items: [replyItem(402, { author })], nextAfter: null },
    };
    const deleteDeferred = deferred<Response>();
    const postDeferred = deferred<Response>();
    api.state.remove = () => deleteDeferred.promise;
    api.state.post = () => postDeferred.promise;
    const refreshQueue: Array<Deferred<unknown>> = [];
    let panelOpen = true;
    api.state.replies = () => {
      if (panelOpen) {
        return Promise.resolve({
          root: api.state.root,
          items: api.state.replyPages.first.items,
          nextAfter: null,
        });
      }
      const pending = deferred<unknown>();
      refreshQueue.push(pending);
      return pending.promise;
    };

    render(<NoteComments slug="cc-source-analysis" />);
    const dialog = await openThreadViaReply();
    const replyCard = (await within(dialog).findByText("回复正文-402")).closest(
      "li",
    )!;

    // 删除在途（写一）
    fireEvent.click(within(replyCard).getByRole("button", { name: "删除" }));
    fireEvent.click(
      within(replyCard).getByRole("button", { name: "确认删除" }),
    );
    await waitFor(() => {
      expect(api.deleteIds).toEqual([402]);
    });

    // 发表在途（写二）：删除在途时提交按钮仍可用
    await publishReply(dialog, "第二次写入");
    await waitFor(() => {
      expect(api.postBodies).toHaveLength(1);
    });

    // 关闭面板：容器独占刷新
    panelOpen = false;
    fireEvent.click(
      within(dialog).getByRole("button", { name: "关闭评论详情" }),
    );
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });

    // 写二先落定 → 容器发起第一次刷新
    await act(async () => {
      const reply = replyItem(500, { body: "第二次写入" });
      applyServerReply(api, reply);
      postDeferred.resolve(jsonResponse(reply, 201));
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(refreshQueue.length).toBe(1);
    });

    // 写一后落定 → 容器发起第二次刷新
    await act(async () => {
      applyServerDelete(api, 402);
      deleteDeferred.resolve(new Response(null, { status: 204 }));
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(refreshQueue.length).toBe(2);
    });

    // 第二次刷新的响应先到
    await act(async () => {
      refreshQueue[1].resolve({
        root: rootItem({ replyCount: 2 }),
        items: [],
        nextAfter: null,
      });
      await Promise.resolve();
    });
    const card = await findCard(() => mainCommentList(), "根评论正文");
    await waitFor(() => {
      expect(
        within(card).getByRole("button", { name: "查看全部 2 条回复" }),
      ).toBeInTheDocument();
    });

    // 第一次刷新的响应最后到：不得把摘要改回旧值
    await act(async () => {
      refreshQueue[0].resolve({
        root: rootItem({ replyCount: 1 }),
        items: [],
        nextAfter: null,
      });
      await Promise.resolve();
    });
    expect(
      within(card).getByRole("button", { name: "查看全部 2 条回复" }),
    ).toBeInTheDocument();
  });

  it("面板关闭时未完成的权威刷新移交给容器：乐观值与权威值不同，容器确实发出刷新", async () => {
    const api = installApi();
    api.state.session = MEMBER_SESSION;
    api.state.root = rootItem({ replyCount: 1 });
    api.state.listItems = [rootItem({ replyCount: 1 })];
    api.state.replyPages = {
      first: { items: [replyItem(402)], nextAfter: null },
    };
    const postDeferred = deferred<Response>();
    api.state.post = () => postDeferred.promise;
    let panelOpen = true;
    let repliesCalls = 0;
    api.state.replies = () => {
      repliesCalls += 1;
      if (repliesCalls === 1) {
        // 面板首屏
        return Promise.resolve({
          root: api.state.root,
          items: api.state.replyPages.first.items,
          nextAfter: null,
        });
      }
      if (panelOpen) {
        // 面板的权威刷新：挂起，等面板关闭后由容器接手
        return new Promise(() => {});
      }
      // 容器接手后的刷新：权威值与乐观值不同
      return Promise.resolve({
        root: rootItem({ replyCount: 3 }),
        items: [],
        nextAfter: null,
      });
    };

    render(<NoteComments slug="cc-source-analysis" />);
    const dialog = await openThreadViaReply();
    await within(dialog).findByText("回复正文-402");

    await publishReply(dialog, "移交回复");
    await waitFor(() => {
      expect(api.postBodies).toHaveLength(1);
    });

    // POST 落定：面板应用乐观摘要（2 条）并发起权威刷新（挂起）
    await act(async () => {
      const reply = replyItem(500, { body: "移交回复" });
      applyServerReply(api, reply);
      postDeferred.resolve(jsonResponse(reply, 201));
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(within(dialog).getByText("相关回复共 2 条")).toBeInTheDocument();
    });
    const card = await findCard(() => mainCommentList(), "根评论正文");
    await waitFor(() => {
      expect(
        within(card).getByRole("button", { name: "查看全部 2 条回复" }),
      ).toBeInTheDocument();
    });

    // 关闭面板：面板中止自己的刷新，未完成的刷新移交给容器
    panelOpen = false;
    fireEvent.click(
      within(dialog).getByRole("button", { name: "关闭评论详情" }),
    );
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });

    // 容器确实发出刷新，主卡片最终停在权威值
    await waitFor(() => {
      expect(
        within(card).getByRole("button", { name: "查看全部 3 条回复" }),
      ).toBeInTheDocument();
    });
    expect(repliesCalls).toBeGreaterThanOrEqual(3);
  });

  it("面板关闭时的在途删除：主列表预览与「共 N 条回复」同步消失", async () => {
    const api = installApi();
    api.state.session = MEMBER_SESSION;
    const author = { kind: "member", id: 7, displayName: "成员甲" };
    api.state.root = rootItem({ replyCount: 1 });
    api.state.listItems = [rootItem({ replyCount: 1 })];
    api.state.replyPages = {
      first: { items: [replyItem(402, { author })], nextAfter: null },
    };
    const deleteDeferred = deferred<Response>();
    api.state.remove = () => deleteDeferred.promise;

    render(<NoteComments slug="cc-source-analysis" />);
    const dialog = await openThreadViaReply();
    const replyCard = (await within(dialog).findByText("回复正文-402")).closest(
      "li",
    )!;
    fireEvent.click(within(replyCard).getByRole("button", { name: "删除" }));
    fireEvent.click(
      within(replyCard).getByRole("button", { name: "确认删除" }),
    );

    fireEvent.click(
      within(dialog).getByRole("button", { name: "关闭评论详情" }),
    );
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });

    const card = await findCard(() => mainCommentList(), "根评论正文");
    await waitFor(() => {
      expect(
        within(card).getByRole("button", { name: "查看全部 1 条回复" }),
      ).toBeInTheDocument();
    });

    await act(async () => {
      applyServerDelete(api, 402);
      deleteDeferred.resolve(new Response(null, { status: 204 }));
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(
        within(card).queryByRole("button", { name: /查看全部/ }),
      ).toBeNull();
    });
  });

  it("列表在写入落定前到达：不发补刷新、主卡片保持现值，写入落定后由结算刷新更新", async () => {
    const api = installApi();
    api.state.nextBefore = 500;
    const postDeferred = deferred<Response>();
    api.state.post = () => postDeferred.promise;
    const listDeferred = deferred<unknown>();
    let listCalls = 0;
    api.state.list = () => {
      listCalls += 1;
      if (listCalls === 1) {
        return Promise.resolve(
          jsonResponse({
            items: [rootItem({ replyCount: 0 })],
            nextBefore: 500,
            repliesEnabled: true,
          }),
        );
      }
      return listDeferred.promise;
    };

    render(<NoteComments slug="cc-source-analysis" />);
    const dialog = await openThreadViaReply();
    await publishReply(dialog, "在途的回复");
    await waitFor(() => {
      expect(api.postBodies).toHaveLength(1);
    });

    // 关闭面板（写入继续在途），触发一次列表读取
    fireEvent.click(
      within(dialog).getByRole("button", { name: "关闭评论详情" }),
    );
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });
    fireEvent.click(screen.getByRole("button", { name: "读取更多评论" }));
    await waitFor(() => {
      expect(listCalls).toBeGreaterThan(1);
    });

    // 列表响应在写入落定前到达：保持现值，不发补刷新
    const refreshCallsBefore = api.repliesCalls.length;
    await act(async () => {
      listDeferred.resolve({
        items: [rootItem({ replyCount: 0 })],
        nextBefore: null,
        repliesEnabled: true,
      });
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(api.listCalls.length).toBeGreaterThan(1);
    });
    expect(api.repliesCalls.length).toBe(refreshCallsBefore);

    // 写入落定后由结算刷新更新主卡片
    await act(async () => {
      const reply = replyItem(500, { body: "在途的回复" });
      applyServerReply(api, reply);
      postDeferred.resolve(jsonResponse(reply, 201));
      await Promise.resolve();
    });
    const card = await findCard(() => mainCommentList(), "根评论正文");
    await waitFor(() => {
      expect(
        within(card).getByRole("button", { name: "查看全部 1 条回复" }),
      ).toBeInTheDocument();
    });
  });

  it("发表请求被中止时恰好结算一次（真实表单提交后卸载）", async () => {
    const api = installApi();
    api.state.post = (_body, signal) =>
      new Promise((_resolve, reject) => {
        signal?.addEventListener("abort", () => {
          reject(new DOMException("请求已中止", "AbortError"));
        });
      });

    const events: CommentWriteEvent[] = [];
    const unsubscribe = subscribeCommentSlugEvents(
      "cc-source-analysis",
      (event) => events.push(event),
    );

    const { unmount } = render(<NoteComments slug="cc-source-analysis" />);
    const composer = await screen.findByLabelText("评论内容");
    fireEvent.change(composer, { target: { value: "将被中止的发表" } });
    fireEvent.click(screen.getByRole("button", { name: "发表评论" }));
    await waitFor(() => {
      expect(api.postBodies).toHaveLength(1);
    });

    unmount();

    await waitFor(() => {
      expect(events.filter((event) => event.type === "aborted")).toHaveLength(1);
    });
    expect(
      events.filter(
        (event) =>
          event.type === "created" ||
          event.type === "deleted" ||
          event.type === "error",
      ),
    ).toHaveLength(0);
    unsubscribe();
  });

  it("删除请求被中止时恰好结算一次（真实删除按钮后卸载）", async () => {
    const api = installApi();
    api.state.session = {
      user: { id: 7, displayName: "成员甲", isCommentAdmin: true },
      csrfToken: "csrf-member",
      guestCommentsAllowed: true,
    };
    api.state.remove = (_id, signal) =>
      new Promise((_resolve, reject) => {
        signal?.addEventListener("abort", () => {
          reject(new DOMException("请求已中止", "AbortError"));
        });
      });

    const events: CommentWriteEvent[] = [];
    const unsubscribe = subscribeCommentSlugEvents(
      "cc-source-analysis",
      (event) => events.push(event),
    );

    const { unmount } = render(<NoteComments slug="cc-source-analysis" />);
    const card = await findCard(() => mainCommentList(), "根评论正文");
    fireEvent.click(within(card).getByRole("button", { name: "删除" }));
    fireEvent.click(within(card).getByRole("button", { name: "确认删除" }));
    await waitFor(() => {
      expect(api.deleteIds).toEqual([401]);
    });

    unmount();

    await waitFor(() => {
      expect(events.filter((event) => event.type === "aborted")).toHaveLength(1);
    });
    expect(
      events.filter(
        (event) =>
          event.type === "created" ||
          event.type === "deleted" ||
          event.type === "error",
      ),
    ).toHaveLength(0);
    unsubscribe();
  });

  it("安全令牌失效时刷新会话后恰好结算一次（真实表单提交）", async () => {
    const api = installApi();
    let postCalls = 0;
    api.state.post = () => {
      postCalls += 1;
      return jsonResponse(
        { code: "csrf_failed", message: "安全令牌已失效。" },
        403,
      );
    };

    const events: CommentWriteEvent[] = [];
    const unsubscribe = subscribeCommentSlugEvents(
      "cc-source-analysis",
      (event) => events.push(event),
    );

    render(<NoteComments slug="cc-source-analysis" />);
    const composer = await screen.findByLabelText("评论内容");
    fireEvent.change(composer, { target: { value: "令牌失效的发表" } });
    fireEvent.click(screen.getByRole("button", { name: "发表评论" }));

    await waitFor(() => {
      expect(screen.getByText(/安全令牌已更新/)).toBeInTheDocument();
    });
    const settled = events.filter(
      (event) =>
        event.type === "created" ||
        event.type === "deleted" ||
        event.type === "error" ||
        event.type === "aborted",
    );
    expect(settled).toHaveLength(1);
    expect(settled[0].type).toBe("error");
    expect(postCalls).toBe(1);
    unsubscribe();
  });

  it("删除时安全令牌失效：刷新会话后恰好结算一次（真实删除按钮）", async () => {
    const api = installApi();
    api.state.session = {
      user: { id: 7, displayName: "成员甲", isCommentAdmin: true },
      csrfToken: "csrf-member",
      guestCommentsAllowed: true,
    };
    api.state.remove = () =>
      jsonResponse({ code: "csrf_failed", message: "安全令牌已失效。" }, 403);

    const events: CommentWriteEvent[] = [];
    const unsubscribe = subscribeCommentSlugEvents(
      "cc-source-analysis",
      (event) => events.push(event),
    );

    render(<NoteComments slug="cc-source-analysis" />);
    const card = await findCard(() => mainCommentList(), "根评论正文");
    fireEvent.click(within(card).getByRole("button", { name: "删除" }));
    fireEvent.click(within(card).getByRole("button", { name: "确认删除" }));

    await waitFor(() => {
      expect(screen.getByText(/安全令牌已更新，请再次点击/)).toBeInTheDocument();
    });
    const settled = events.filter(
      (event) =>
        event.type === "created" ||
        event.type === "deleted" ||
        event.type === "error" ||
        event.type === "aborted",
    );
    expect(settled).toHaveLength(1);
    expect(settled[0].type).toBe("error");
    unsubscribe();
  });

  it("面板关闭后写入失败：仍欠的权威刷新被补做，摘要不停在旧值", async () => {
    const api = installApi();
    api.state.session = MEMBER_SESSION;
    const author = { kind: "member", id: 7, displayName: "成员甲" };
    api.state.root = rootItem({ replyCount: 1 });
    api.state.listItems = [rootItem({ replyCount: 3 })];
    api.state.replyPages = {
      first: { items: [replyItem(402, { author })], nextAfter: null },
    };
    const deleteDeferred = deferred<Response>();
    api.state.remove = () => deleteDeferred.promise;
    const postDeferred = deferred<Response>();
    api.state.post = () => postDeferred.promise;
    let panelOpen = true;
    const refreshQueue: Array<Deferred<unknown>> = [];
    api.state.replies = () => {
      if (panelOpen) {
        return Promise.resolve({
          root: api.state.root,
          items: api.state.replyPages.first.items,
          nextAfter: null,
        });
      }
      const pending = deferred<unknown>();
      refreshQueue.push(pending);
      return pending.promise;
    };

    render(<NoteComments slug="cc-source-analysis" />);
    const dialog = await openThreadViaReply();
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
    await publishReply(dialog, "面板关闭后失败的回复");
    await waitFor(() => {
      expect(api.postBodies).toHaveLength(1);
    });

    panelOpen = false;
    fireEvent.click(
      within(dialog).getByRole("button", { name: "关闭评论详情" }),
    );
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });

    // 删除落定：容器发起权威刷新（挂起）
    await act(async () => {
      applyServerDelete(api, 402);
      deleteDeferred.resolve(new Response(null, { status: 204 }));
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(refreshQueue.length).toBe(1);
    });

    // 发表失败：写入序号变化，第一次刷新被丢弃；失败结算必须补做仍欠的刷新
    await act(async () => {
      postDeferred.resolve(
        jsonResponse({ code: "server_error", message: "服务异常。" }, 500),
      );
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(refreshQueue.length).toBe(2);
    });

    // 第一次刷新的响应即便送达也不得改写摘要
    await act(async () => {
      refreshQueue[0].resolve({
        root: rootItem({ replyCount: 1 }),
        items: [],
        nextAfter: null,
      });
      await Promise.resolve();
    });

    // 补做的刷新返回权威值
    await act(async () => {
      refreshQueue[1].resolve({
        root: rootItem({ replyCount: 2 }),
        items: [],
        nextAfter: null,
      });
      await Promise.resolve();
    });

    const card = await findCard(() => mainCommentList(), "根评论正文");
    await waitFor(() => {
      expect(
        within(card).getByRole("button", { name: "查看全部 2 条回复" }),
      ).toBeInTheDocument();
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
  });  it("面板重开后容器仍在途的旧刷新不得覆盖主卡片摘要", async () => {
    const api = installApi();
    api.state.session = MEMBER_SESSION;
    api.state.root = rootItem({ replyCount: 1 });
    api.state.listItems = [rootItem({ replyCount: 1 })];
    api.state.replyPages = {
      first: { items: [replyItem(402)], nextAfter: null },
    };
    const postDeferred = deferred<Response>();
    api.state.post = () => postDeferred.promise;
    let panelOpen = true;
    const refreshQueue: Array<Deferred<unknown>> = [];
    api.state.replies = () => {
      if (panelOpen) {
        return Promise.resolve({
          root: api.state.root,
          items: api.state.replyPages.first.items,
          nextAfter: null,
        });
      }
      const pending = deferred<unknown>();
      refreshQueue.push(pending);
      return pending.promise;
    };

    render(<NoteComments slug="cc-source-analysis" />);
    const dialog = await openThreadViaReply();
    await publishReply(dialog, "关闭后落定的回复");
    await waitFor(() => {
      expect(api.postBodies).toHaveLength(1);
    });

    // 关闭面板：写入落定后由容器发起刷新（挂起）
    panelOpen = false;
    fireEvent.click(
      within(dialog).getByRole("button", { name: "关闭评论详情" }),
    );
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });
    await act(async () => {
      const reply = replyItem(500, { body: "关闭后落定的回复" });
      applyServerReply(api, reply);
      postDeferred.resolve(jsonResponse(reply, 201));
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(refreshQueue.length).toBe(1);
    });

    // 重开面板：面板首屏返回更新的权威摘要（3 条）
    panelOpen = true;
    api.state.root = rootItem({ replyCount: 3 });
    const dialog2 = await openThreadViaReply();
    await waitFor(() => {
      expect(within(dialog2).getByText("相关回复共 3 条")).toBeInTheDocument();
    });
    const card = await findCard(() => mainCommentList(), "根评论正文");
    await waitFor(() => {
      expect(
        within(card).getByRole("button", { name: "查看全部 3 条回复" }),
      ).toBeInTheDocument();
    });

    // 旧容器刷新随后返回：不得把主卡片摘要改回旧值
    await act(async () => {
      refreshQueue[0].resolve({
        root: rootItem({ replyCount: 2 }),
        items: [],
        nextAfter: null,
      });
      await Promise.resolve();
    });
    expect(
      within(card).getByRole("button", { name: "查看全部 3 条回复" }),
    ).toBeInTheDocument();
    expect(within(dialog2).getByText("相关回复共 3 条")).toBeInTheDocument();
  });

});
