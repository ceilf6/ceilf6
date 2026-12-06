import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { NoteComments } from "./NoteComments";
import * as commentWriteStore from "./commentWriteStore";
import { resetCommentWriteStore, settleCommentWrite, startCommentWrite } from "./commentWriteStore";
import { MEMBER_SESSION, applyServerDelete, applyServerReply, closeThread, deferred, findCard, installApi, jsonResponse, mainCommentList, openThreadViaReply, publishReply, replyItem, replyRange, rootItem, snapshotReplies, withoutReply } from "./noteCommentsWriteTestKit";
import { CommentApiError } from "../data/comments";
import type { Deferred } from "./noteCommentsWriteTestKit";
import type { CommentItem } from "../data/comments";

describe("札记评论楼中楼写入侧（S5）· 容器摘要仲裁", () => {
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

it("面板关闭后写入失败：仍有效的在途刷新不被中止，摘要由原 GET 更新", async () => {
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

    // 发表失败：失败写入不改变成功写入序号，第一次刷新仍然有效
    await act(async () => {
      postDeferred.resolve(
        jsonResponse({ code: "server_error", message: "服务异常。" }, 500),
      );
      await Promise.resolve();
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    // 不得补发第二次 GET：中止仍有效的在途读取再发一次，
    // 第二次若失败，主卡片就停在删除前的计数与预览，而且没有任何错误提示
    expect(refreshQueue.length).toBe(1);

    // 原来那次 GET 继续读并成功应用权威摘要
    await act(async () => {
      refreshQueue[0].resolve({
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

it("容器 GET 挂起时卸载并重挂载：旧 GET 不得清除新实例接手的登记", async () => {
    const api = installApi();
    const calls: Array<Deferred<unknown>> = [];
    api.state.replies = () => {
      const pending = deferred<unknown>();
      calls.push(pending);
      return pending.promise;
    };

    const first = render(<NoteComments slug="cc-source-analysis" />);
    await findCard(() => mainCommentList(), "根评论正文");

    // 写入结算触发容器发起权威刷新（挂起）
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
          comment: replyItem(500) as unknown as CommentItem,
        },
      );
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(calls.length).toBe(1);
    });

    // 卸载并重新挂载：新实例接手，补一次权威刷新
    first.unmount();
    render(<NoteComments slug="cc-source-analysis" />);
    await waitFor(() => {
      expect(calls.length).toBe(2);
    });

    // 旧实例的 GET 此时返回：不得清除新实例接手的登记
    await act(async () => {
      calls[0].resolve({
        root: rootItem({ replyCount: 9 }),
        items: [],
        nextAfter: null,
      });
      await Promise.resolve();
    });

    // 一次失败写入：新实例接手的 GET 仍在途且有效 → 不得补发第三次 GET
    await act(async () => {
      startCommentWrite("cc-source-analysis", {
        parentId: 401,
        kind: "create",
      });
      settleCommentWrite(
        "cc-source-analysis",
        { parentId: 401, kind: "create" },
        {
          status: "error",
          kind: "create",
          parentId: 401,
          error: new CommentApiError("服务异常。", 500, "server_error"),
        },
      );
      await Promise.resolve();
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(calls.length).toBe(2);
  });

it("原 GET 在另一个写入在途时被丢弃：最后一次写入失败时必须补发权威刷新", async () => {
  const api = installApi();
  const calls: Array<Deferred<unknown>> = [];
  api.state.replies = () => {
    const pending = deferred<unknown>();
    calls.push(pending);
    return pending.promise;
  };

  render(<NoteComments slug="cc-source-analysis" />);
  await findCard(() => mainCommentList(), "根评论正文");

  // 写入结算触发容器发起权威刷新（挂起）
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
        comment: replyItem(500) as unknown as CommentItem,
      },
    );
    await Promise.resolve();
  });
  await waitFor(() => {
    expect(calls.length).toBe(1);
  });

  // 另一次写入在途：这次 GET 的响应被丢弃（读到的摘要可能已经过期）
  await act(async () => {
    startCommentWrite("cc-source-analysis", {
      parentId: 401,
      kind: "create",
    });
    await Promise.resolve();
  });
  await act(async () => {
    calls[0].resolve({
      root: rootItem({ replyCount: 9 }),
      items: [],
      nextAfter: null,
    });
    await Promise.resolve();
  });
  // 这次 GET 没有生效：权威摘要未写回主卡片
  const card = await findCard(() => mainCommentList(), "根评论正文");
  expect(
    within(card).queryByRole("button", { name: "查看全部 9 条回复" }),
  ).toBeNull();

  // 在途的写入最后失败：仍欠的权威刷新必须补发
  await act(async () => {
    settleCommentWrite(
      "cc-source-analysis",
      { parentId: 401, kind: "create" },
      {
        status: "error",
        kind: "create",
        parentId: 401,
        error: new CommentApiError("服务异常。", 500, "server_error"),
      },
    );
    await Promise.resolve();
  });
  await waitFor(() => {
    expect(calls.length).toBe(2);
  });
});

it("普通 500 失败先于仍有效的容器 GET 返回：不补发第二次 GET，原 GET 成功应用摘要且没有错误提示", async () => {
  const api = installApi();
  const calls: Array<Deferred<unknown>> = [];
  api.state.replies = () => {
    const pending = deferred<unknown>();
    calls.push(pending);
    return pending.promise;
  };

  render(<NoteComments slug="cc-source-analysis" />);
  await findCard(() => mainCommentList(), "根评论正文");

  // 写入结算触发容器发起权威刷新（挂起）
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
        comment: replyItem(500) as unknown as CommentItem,
      },
    );
    await Promise.resolve();
  });
  await waitFor(() => {
    expect(calls.length).toBe(1);
  });

  // 写入失败（普通 500）：失败不改变成功写入序号，也不提供「有回复被删除」的证据，
  // 上一次成功写入发起的 GET 仍有资格写摘要
  await act(async () => {
    startCommentWrite("cc-source-analysis", {
      parentId: 401,
      kind: "create",
    });
    settleCommentWrite(
      "cc-source-analysis",
      { parentId: 401, kind: "create" },
      {
        status: "error",
        kind: "create",
        parentId: 401,
        error: new CommentApiError("服务异常。", 500, "server_error"),
      },
    );
    await Promise.resolve();
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 50));
  });
  // 不得补发第二次 GET
  expect(calls.length).toBe(1);

  // 原 GET 成功返回：权威摘要写回主卡片
  await act(async () => {
    calls[0].resolve({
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
  // 没有任何错误提示：失败写入不该把用户引向一条已经发不出的请求
  expect(document.querySelectorAll('[role="alert"]').length).toBe(0);
});

it("切换札记后旧 slug 的容器刷新迟到 200：不得写回新 slug 的同 ID 根评论摘要", async () => {
    const api = installApi();
    const postDeferred = deferred<Response>();
    api.state.post = () => postDeferred.promise;
    // A、B 两篇札记都有 id=401 的根评论，摘要不同
    api.state.list = () => {
      const url = api.listCalls.at(-1) ?? "";
      if (url.includes("/notes/student/")) {
        return {
          items: [
            rootItem({ body: "B 札记的根评论", replyCount: 0, latestReply: null }),
          ],
          nextBefore: null,
          repliesEnabled: true,
        };
      }
      return { items: [rootItem()], nextBefore: null, repliesEnabled: true };
    };
    let repliesCount = 0;
    const containerRefresh = deferred<Response>();
    api.state.replies = () => {
      repliesCount += 1;
      // 面板首屏读取立即返回；面板关闭后的容器权威刷新挂起
      if (repliesCount === 1) {
        return { root: rootItem(), items: [], nextAfter: null };
      }
      return containerRefresh.promise;
    };

    const { rerender } = render(<NoteComments slug="cc-source-analysis" />);
    const dialog = await openThreadViaReply();
    await publishReply(dialog, "A 札记的回复");
    await waitFor(() => {
      expect(api.postBodies).toHaveLength(1);
    });

    // 关闭面板后交付 201：容器接手一次权威刷新并挂起
    await closeThread();
    await act(async () => {
      const reply = replyItem(500, { body: "A 札记的回复" });
      applyServerReply(api, reply);
      postDeferred.resolve(jsonResponse(reply, 201));
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(repliesCount).toBe(2);
    });

    // 切换到 B 札记：旧作用域的刷新全部过期
    rerender(<NoteComments slug="student" />);
    const cardB = await findCard(() => mainCommentList(), "B 札记的根评论");
    expect(within(cardB).queryByRole("button", { name: /查看全部/ })).toBeNull();

    // 交付 A 札记的迟到 200：不得把 A 的计数与预览写进 B 的同 ID 根评论
    await act(async () => {
      containerRefresh.resolve(
        jsonResponse({
          root: rootItem({ replyCount: 1, latestReply: replyItem(500) }),
          items: [replyItem(500)],
          nextAfter: null,
        }),
      );
      await Promise.resolve();
    });

    const cardB2 = await findCard(() => mainCommentList(), "B 札记的根评论");
    expect(
      within(cardB2).queryByRole("button", { name: /查看全部/ }),
    ).toBeNull();
  });

it("切换札记后旧 slug 的容器刷新迟到 404：不得删除新 slug 的同 ID 根评论", async () => {
    const api = installApi();
    const postDeferred = deferred<Response>();
    api.state.post = () => postDeferred.promise;
    api.state.list = () => {
      const url = api.listCalls.at(-1) ?? "";
      if (url.includes("/notes/student/")) {
        return {
          items: [
            rootItem({ body: "B 札记的根评论", replyCount: 0, latestReply: null }),
          ],
          nextBefore: null,
          repliesEnabled: true,
        };
      }
      return { items: [rootItem()], nextBefore: null, repliesEnabled: true };
    };
    let repliesCount = 0;
    const containerRefresh = deferred<Response>();
    api.state.replies = () => {
      repliesCount += 1;
      if (repliesCount === 1) {
        return { root: rootItem(), items: [], nextAfter: null };
      }
      return containerRefresh.promise;
    };

    const { rerender } = render(<NoteComments slug="cc-source-analysis" />);
    const dialog = await openThreadViaReply();
    await publishReply(dialog, "A 札记的回复");
    await waitFor(() => {
      expect(api.postBodies).toHaveLength(1);
    });

    await closeThread();
    await act(async () => {
      const reply = replyItem(500, { body: "A 札记的回复" });
      applyServerReply(api, reply);
      postDeferred.resolve(jsonResponse(reply, 201));
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(repliesCount).toBe(2);
    });

    rerender(<NoteComments slug="student" />);
    await findCard(() => mainCommentList(), "B 札记的根评论");

    // 交付 A 札记的迟到 404：不得移除 B 札记里相同 ID 的根评论
    await act(async () => {
      containerRefresh.resolve(
        jsonResponse(
          { code: "comment_not_found", message: "未找到对应的评论。" },
          404,
        ),
      );
      await Promise.resolve();
    });

    const cardB = await findCard(() => mainCommentList(), "B 札记的根评论");
    expect(cardB).toBeInTheDocument();
  });

it("目标 404 先交付、旧容器 GET 后交付：旧 GET 的响应仍含已删目标，主卡不得保留旧计数或预览", async () => {
  const api = installApi();
  // 服务端快照：402–404 共 3 条；404 是稍后会被他人删掉的目标
  let serverReplies = replyRange(402, 404);
  const { calls, replies } = snapshotReplies(() => serverReplies);
  api.state.replies = replies;

  render(<NoteComments slug="cc-source-analysis" />);
  await findCard(() => mainCommentList(), "根评论正文");

  // 写入结算触发容器发起权威刷新（挂起）：
  // 这份请求在发出时捕获的快照仍含后来被删掉的目标 404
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
        comment: replyItem(500) as unknown as CommentItem,
      },
    );
    await Promise.resolve();
  });
  await waitFor(() => {
    expect(calls.length).toBe(1);
  });

  // 他人删掉了目标 404：写入因此得到 404 reply_target_not_found
  serverReplies = withoutReply(serverReplies, 404);
  await act(async () => {
    startCommentWrite("cc-source-analysis", {
      parentId: 401,
      kind: "create",
    });
    settleCommentWrite(
      "cc-source-analysis",
      { parentId: 401, kind: "create" },
      {
        status: "error",
        kind: "create",
        parentId: 401,
        error: new CommentApiError(
          "未找到被回复的评论。",
          404,
          "reply_target_not_found",
        ),
      },
    );
    await Promise.resolve();
  });

  // 目标 404 必须中止旧 GET 并补发一次权威读
  await waitFor(() => {
    expect(calls.length).toBe(2);
  });
  // 旧 GET 在发出时捕获的快照仍含已删目标；补发的读已经看不到它
  expect(calls[0].snapshot.map((item) => Number(item.id))).toContain(404);
  expect(calls[1].snapshot.map((item) => Number(item.id))).not.toContain(404);

  // 旧 GET 后交付：它的响应仍带着已删目标的旧计数与预览，不得写回主卡片
  await act(async () => {
    calls[0].resolve();
    await Promise.resolve();
  });
  const card = await findCard(() => mainCommentList(), "根评论正文");
  expect(
    within(card).queryByRole("button", { name: "查看全部 3 条回复" }),
  ).toBeNull();
  expect(within(card).queryByText("访客丙：回复正文-404")).toBeNull();

  // 补发的权威读交付：主卡片拿到删除之后的计数与预览
  await act(async () => {
    calls[1].resolve();
    await Promise.resolve();
  });
  await waitFor(() => {
    expect(
      within(card).getByRole("button", { name: "查看全部 2 条回复" }),
    ).toBeInTheDocument();
  });
  expect(within(card).queryByText("访客丙：回复正文-404")).toBeNull();
  expect(within(card).getByText("访客丙：回复正文-403")).toBeInTheDocument();
});

it("GET 响应已丢弃、认领尚未释放时最后一笔写入失败：容器必须补发权威刷新", async () => {
  const api = installApi();
  const calls: Array<Deferred<unknown>> = [];
  api.state.replies = () => {
    const pending = deferred<unknown>();
    calls.push(pending);
    return pending.promise;
  };

  render(<NoteComments slug="cc-source-analysis" />);
  await findCard(() => mainCommentList(), "根评论正文");

  // 写入结算触发容器发起权威刷新（挂起）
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
        comment: replyItem(500) as unknown as CommentItem,
      },
    );
    await Promise.resolve();
  });
  await waitFor(() => {
    expect(calls.length).toBe(1);
  });

  // 另一次写入在途：这次 GET 的响应会被整包丢弃（读到的摘要可能已经过期）
  await act(async () => {
    startCommentWrite("cc-source-analysis", {
      parentId: 401,
      kind: "create",
    });
    await Promise.resolve();
  });

  // 守卫校验是容器处理响应时「结果不可应用」的第一个分支。
  // 在它之后排队让这次写入失败落定，正好落在
  // 「响应已丢弃、但请求的 finally 尚未执行」的窗口里：
  // 此时这次刷新已不再有效，容器必须补发权威刷新。
  const originalGuardCheck = commentWriteStore.isCommentSummaryGuardValid;
  let armed = false;
  vi.spyOn(commentWriteStore, "isCommentSummaryGuardValid").mockImplementation(
    (guard) => {
      const valid = originalGuardCheck(guard);
      if (armed) {
        armed = false;
        queueMicrotask(() => {
          settleCommentWrite(
            "cc-source-analysis",
            { parentId: 401, kind: "create" },
            {
              status: "error",
              kind: "create",
              parentId: 401,
              error: new CommentApiError("服务异常。", 500, "server_error"),
            },
          );
        });
      }
      return valid;
    },
  );

  // 交付旧 GET 的响应：在途写入还在 → 整包丢弃
  await act(async () => {
    armed = true;
    calls[0].resolve({
      root: rootItem({ replyCount: 9 }),
      items: [],
      nextAfter: null,
    });
    // 让微任务队列排空：响应已处理完，但请求的 finally 尚未执行
    await new Promise((resolve) => setTimeout(resolve, 0));
  });

  // 这次 GET 没有生效：权威摘要未写回主卡片
  const card = await findCard(() => mainCommentList(), "根评论正文");
  expect(
    within(card).queryByRole("button", { name: "查看全部 9 条回复" }),
  ).toBeNull();

  // 在途的写入最后失败：仍欠的权威刷新必须补发
  await waitFor(() => {
    expect(calls.length).toBe(2);
  });
});
});
