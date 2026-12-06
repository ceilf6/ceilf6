import { describe, expect, it } from "vitest";
import {
  act,
  fireEvent,
  render,
  waitFor,
  within,
} from "@testing-library/react";
import { NoteComments } from "./NoteComments";
import { deliverReplyPage, expandMoreReplies, setupWritePaginationTestHooks } from "./noteCommentsWritePaginationSetup";
import {
  commentRootKey,
  getCommentEventBufferStart,
  getCommentEventEvictedThrough,
  getCommentRootSnapshot,
  settleCommentWrite,
} from "./commentWriteStore";
import {
  deferred,
  findCard,
  installApi,
  jsonResponse,
  mainCommentList,
  openThreadViaReply,
  publishReply,
  replyItem,
  replyRange,
  snapshotReplies,
  threadReplyList,
  withReply,
  withoutReply,
} from "./noteCommentsWriteTestKit";
import type { CommentItem } from "../data/comments";

describe("楼中楼分页与写入交错", () => {
  setupWritePaginationTestHooks();

  it("重建被写入打断后重发仍是替换语义：多出的旧条目被移除", async () => {
    const api = installApi();
    // 服务端快照：402–442 共 41 条
    let serverReplies = replyRange(402, 442);
    const { calls, replies } = snapshotReplies(() => serverReplies);
    api.state.replies = replies;
    api.state.post = () => {
      const created = replyItem(500 + api.postBodies.length, {
        body: "重建期间的回复",
      });
      serverReplies = withReply(serverReplies, created);
      return jsonResponse(created, 201);
    };

    render(<NoteComments slug="cc-source-analysis" />);
    const dialog = await openThreadViaReply();

    // 首屏：402–421（游标 421）
    await deliverReplyPage(calls[0]);
    // 展开到第 3 页：本地 41 条
    fireEvent.click(
      within(dialog).getByRole("button", { name: "展开更多回复" }),
    );
    await waitFor(() => {
      expect(calls.length).toBe(2);
    });
    await deliverReplyPage(calls[1]);
    await waitFor(() => {
      expect(threadReplyList(dialog).querySelectorAll("li").length).toBe(40);
    });

    // 他人删除 441：他落在结算刷新（游标 421）的覆盖区间内
    serverReplies = withoutReply(serverReplies, 441);

    // 发表一条：结算刷新只覆盖前一页，条目身份变了就必须重建
    await publishReply(dialog, "重建期间的回复");
    await waitFor(() => {
      expect(calls.length).toBe(3);
    });
    expect(calls[2].after).toBe(421);
    await deliverReplyPage(calls[2]);

    // 重建在途
    await waitFor(() => {
      expect(calls.length).toBe(4);
    });
    expect(calls[3].after).toBeNull();

    // 重建在途时再写入一次：重建响应被丢弃，重发必须保持替换语义
    await publishReply(dialog, "第二条回复");
    await waitFor(() => {
      expect(calls.length).toBe(5);
    });
    expect(calls[4].after).toBeNull();
    await deliverReplyPage(calls[3]);
    await deliverReplyPage(calls[4]);

    await waitFor(() => {
      expect(threadReplyList(dialog).querySelectorAll("li").length).toBe(20);
    });
    // 已被他人删除的 441 不得残留
    expect(
      threadReplyList(dialog).querySelector('li[data-comment-id="441"]'),
    ).toBeNull();
  });

  it("旧读取失败晚于较新的读取成功：迟到的失败不得改写已修复的面板", async () => {
    const api = installApi();
    // 服务端快照：402–446 共 45 条（3 页）
    let serverReplies = replyRange(402, 446);
    const { calls, replies } = snapshotReplies(() => serverReplies);
    api.state.replies = replies;
    api.state.post = () => {
      const created = replyItem(448, { body: "本地发表的回复" });
      serverReplies = withReply(serverReplies, created);
      return jsonResponse(created, 201);
    };

    render(<NoteComments slug="cc-source-analysis" />);
    const dialog = await openThreadViaReply();

    // 首屏：402–421（游标 421）
    await deliverReplyPage(calls[0]);
    // 第 2 页：422–441（游标 441）：本地还有下一页，翻页入口可见
    const page1 = await expandMoreReplies(dialog, calls, 421);
    await deliverReplyPage(page1);
    await waitFor(() => {
      expect(threadReplyList(dialog).querySelectorAll("li").length).toBe(40);
    });

    // 他人删除首屏的 402、另发表 447；本地再发表 448。
    // 权威计数（46）与本地条数（41）对不上，必须重建。
    serverReplies = withoutReply(serverReplies, 402);
    serverReplies = withReply(
      serverReplies,
      replyItem(447, { body: "他人发表的回复" }),
    );
    await publishReply(dialog, "本地发表的回复");

    // 结算摘要刷新在途（游标 421）：这是一条较早发起的读取
    await waitFor(() => {
      expect(calls.length).toBe(3);
    });
    expect(calls[2].after).toBe(421);

    // 用户展开下一页：另一游标的分页在途（游标 441）
    const page2 = await expandMoreReplies(dialog, calls, 441);
    expect(page2.after).toBe(441);

    // 较新的分页先到：合并后本地 47 条，与权威 46 条不符 → 重建
    await deliverReplyPage(page2);
    await waitFor(() => {
      expect(calls.length).toBe(5);
    });
    expect(calls[4].after).toBeNull();
    await deliverReplyPage(calls[4]);

    // 重建成功：列表换成权威首屏 403–422，被删的 402 不在列
    await waitFor(() => {
      expect(threadReplyList(dialog).querySelectorAll("li").length).toBe(20);
    });
    expect(
      threadReplyList(dialog).querySelector('li[data-comment-id="402"]'),
    ).toBeNull();
    expect(
      threadReplyList(dialog).querySelector('li[data-comment-id="403"]'),
    ).not.toBeNull();

    // 较早发起的摘要刷新这时才失败（晚于两次较新的读取成功）：
    // 更新的摘要令牌已经生效，这条失败不得再提示错误、也不得改写面板
    await act(async () => {
      calls[2].fail();
      await Promise.resolve();
    });
    expect(
      within(dialog).queryByText("回复摘要暂时无法读取，请重试。"),
    ).toBeNull();
    expect(
      within(dialog).queryByRole("button", { name: "重试读取摘要" }),
    ).toBeNull();
    expect(
      within(dialog).queryByText("回复暂时无法读取，请稍后重试。"),
    ).toBeNull();
    expect(threadReplyList(dialog).querySelectorAll("li").length).toBe(20);
    expect(within(dialog).getByText("相关回复共 46 条")).toBeInTheDocument();
    // 不得因为这条迟到的失败再多发一次 GET
    expect(calls.length).toBe(5);
  });

  it("写入期间到达的旧摘要不挤掉失败重建", async () => {
    const api = installApi();
    let server = replyRange(1, 45);
    const { calls, replies } = snapshotReplies(() => server);
    api.state.replies = replies;
    const pendingPost = deferred<Response>();
    api.state.post = () => {
      const first = replyItem(46);
      server = withReply(server, first);
      return jsonResponse(first, 201);
    };
    render(<NoteComments slug="cc-source-analysis" />);
    const dialog = await openThreadViaReply();
    await deliverReplyPage(calls[0]);
    await deliverReplyPage(await expandMoreReplies(dialog, calls, 20));
    server = withoutReply(server, 1);
    await publishReply(dialog, "第一次发表");
    await waitFor(() => expect(calls).toHaveLength(3));
    expect(calls[2].after).toBe(20);
    await deliverReplyPage(await expandMoreReplies(dialog, calls, 40));
    await waitFor(() => expect(calls).toHaveLength(5));
    expect(calls[4].after).toBeNull();
    await act(async () => calls[4].fail());
    await within(dialog).findByText("回复暂时无法读取，请稍后重试。");

    api.state.post = () => pendingPost.promise;
    await publishReply(dialog, "再次发表");
    await waitFor(() => expect(api.postBodies).toHaveLength(2));
    await deliverReplyPage(calls[2]);
    expect(calls).toHaveLength(5);
    const created = replyItem(47);
    server = withReply(server, created);
    await act(async () => pendingPost.resolve(jsonResponse(created, 201)));
    await waitFor(() => expect(calls).toHaveLength(6));
    expect(calls[5].after).toBeNull();
    await deliverReplyPage(calls[5]);
    expect(within(dialog).queryByText("回复暂时无法读取，请稍后重试。")).toBeNull();
    expect(within(threadReplyList(dialog)).getByText("回复正文-2")).toBeInTheDocument();
    expect(calls).toHaveLength(6);
  });

  it("重建在途时不发普通翻页：重建不被吞掉，展开意图按新游标补发", async () => {
    const api = installApi();
    // 服务端快照：402–462 共 61 条
    let serverReplies = replyRange(402, 462);
    const { calls, replies } = snapshotReplies(() => serverReplies);
    api.state.replies = replies;
    api.state.post = () => {
      const created = replyItem(470, { body: "本地发表的回复" });
      serverReplies = withReply(serverReplies, created);
      return jsonResponse(created, 201);
    };

    render(<NoteComments slug="cc-source-analysis" />);
    const dialog = await openThreadViaReply();

    // 首屏：402–421（游标 421）
    await deliverReplyPage(calls[0]);
    await waitFor(() => {
      expect(threadReplyList(dialog).querySelectorAll("li").length).toBe(20);
    });

    // 第 2 页：422–441（游标 441）
    const page1 = await expandMoreReplies(dialog, calls, 421);
    await deliverReplyPage(page1);
    await waitFor(() => {
      expect(threadReplyList(dialog).querySelectorAll("li").length).toBe(40);
    });

    // 他人删除 430：它落在结算刷新（游标 421）的覆盖区间内
    serverReplies = withoutReply(serverReplies, 430);

    // 发表一条：结算刷新带回不含 430 的那一页
    await publishReply(dialog, "本地发表的回复");
    await waitFor(() => {
      expect(calls.length).toBe(3);
    });
    expect(calls[2].after).toBe(421);
    await deliverReplyPage(calls[2]);

    // 覆盖区间身份不一致 → 从第 1 页重建（重建在途）
    await waitFor(() => {
      expect(calls.length).toBe(4);
    });
    expect(calls[3].after).toBeNull();

    // 重建在途时点「展开更多回复」：不得按旧游标 441 发起普通翻页
    fireEvent.click(
      within(dialog).getByRole("button", { name: "展开更多回复" }),
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(api.repliesCalls.some((url) => url.includes("after=441"))).toBe(
      false,
    );
    expect(calls.length).toBe(4);

    // 交付重建：整份列表被替换，游标换成新列表的游标
    await deliverReplyPage(calls[3]);
    await waitFor(() => {
      expect(threadReplyList(dialog).querySelectorAll("li").length).toBe(20);
    });
    // 已被他人删除的 430 不得残留
    expect(
      threadReplyList(dialog).querySelector('li[data-comment-id="430"]'),
    ).toBeNull();

    // 展开意图按新列表的游标补发（旧游标 441 不得再用）
    await waitFor(() => {
      expect(calls.length).toBe(5);
    });
    expect(calls[4].after).toBe(421);
    await deliverReplyPage(calls[4]);
    await waitFor(() => {
      expect(threadReplyList(dialog).querySelectorAll("li").length).toBe(40);
    });
    // 该页仍有后续游标：可以继续展开
    expect(
      within(dialog).getByRole("button", { name: "展开更多回复" }),
    ).toBeInTheDocument();
  });

  it("旧分页先于本轮重建返回：重建完成前没有额外 GET，完成后只用新游标补发一次", async () => {
    const api = installApi();
    // 服务端快照：402–442 共 41 条
    let serverReplies = replyRange(402, 442);
    const { calls, replies } = snapshotReplies(() => serverReplies);
    api.state.replies = replies;
    const postDeferred = deferred<Response>();
    api.state.post = () => {
      if (api.postBodies.length === 1) {
        const created = replyItem(500, { body: "第一次回复" });
        serverReplies = withReply(serverReplies, created);
        return jsonResponse(created, 201);
      }
      return postDeferred.promise;
    };

    render(<NoteComments slug="cc-source-analysis" />);
    const dialog = await openThreadViaReply();

    // 首屏：402–421（游标 421）
    await deliverReplyPage(calls[0]);
    // 第 2 页：422–441（游标 441），本地 40 条
    fireEvent.click(
      within(dialog).getByRole("button", { name: "展开更多回复" }),
    );
    await waitFor(() => {
      expect(calls.length).toBe(2);
    });
    await deliverReplyPage(calls[1]);
    await waitFor(() => {
      expect(threadReplyList(dialog).querySelectorAll("li").length).toBe(40);
    });

    // 他人删除 430：它落在结算刷新（游标 421）的覆盖区间内
    serverReplies = withoutReply(serverReplies, 430);

    // 第一次发表：结算刷新在途（游标 421）
    await publishReply(dialog, "第一次回复");
    await waitFor(() => {
      expect(calls.length).toBe(3);
    });
    expect(calls[2].after).toBe(421);

    // 展开更多回复：旧分页（游标 441）在途
    const page1 = await expandMoreReplies(dialog, calls, 441);

    // 交付刷新：覆盖区间少了已被删除的 430 → 从第 1 页重建
    await deliverReplyPage(calls[2]);
    await waitFor(() => {
      expect(calls.length).toBe(5);
    });
    expect(calls[4].after).toBeNull();

    // 第二次发表：重建的响应在写入落定前返回 → 重建被丢弃
    await publishReply(dialog, "第二次回复");
    await waitFor(() => {
      expect(api.postBodies).toHaveLength(2);
    });
    await deliverReplyPage(calls[4]);

    // 写入落定：本轮选中重建（旧的翻页一律作废）
    await act(async () => {
      const created = replyItem(501, { body: "第二次回复" });
      serverReplies = withReply(serverReplies, created);
      postDeferred.resolve(jsonResponse(created, 201));
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(calls.length).toBe(6);
    });
    expect(calls[5].after).toBeNull();

    // 旧分页先于本轮重建返回：不得用旧游标再发一次 GET，也不得落地
    await deliverReplyPage(page1);
    expect(calls.length).toBe(6);
    expect(
      api.repliesCalls.filter((url) => url.includes("after=441")).length,
    ).toBe(1);
    // 旧分页没有落地：列表仍是已装载的 40 条 + 两次乐观插入
    expect(threadReplyList(dialog).querySelectorAll("li").length).toBe(42);

    // 交付重建：列表被整份替换，游标换成新列表的游标 421
    await deliverReplyPage(calls[5]);
    await waitFor(() => {
      expect(calls.length).toBe(7);
    });
    // 只用新游标补发一次
    expect(calls[6].after).toBe(421);
    expect(
      api.repliesCalls.filter((url) => url.includes("after=441")).length,
    ).toBe(1);
  });

  it("同一面板从 20 条连续发表到 41 条，保留已读页与新回复", async () => {
    const api = installApi();
    let server = replyRange(1, 20);
    const { calls, replies } = snapshotReplies(() => server);
    api.state.replies = replies;
    api.state.post = (body) => {
      const created = replyItem(server.length + 1, { body: String(body.body) });
      server = withReply(server, created);
      return jsonResponse(created, 201);
    };
    render(<NoteComments slug="cc-source-analysis" />);
    const dialog = await openThreadViaReply();
    await deliverReplyPage(calls[0]);
    for (let id = 21; id <= 41; id += 1) {
      const before = calls.length;
      await publishReply(dialog, "本机回复-" + id);
      await waitFor(() => expect(calls).toHaveLength(before + 1));
      expect(calls[before].after).toBeNull();
      await deliverReplyPage(calls[before]);
      if (id > 21) {
        expect(calls[before + 1].after).toBe(20);
        await deliverReplyPage(calls[before + 1]);
      }
      if (id === 41) {
        expect(calls[before + 2].after).toBe(40);
        await deliverReplyPage(calls[before + 2]);
      }
      expect(calls).toHaveLength(before + (id === 21 ? 1 : id === 41 ? 3 : 2));
      expect(within(threadReplyList(dialog)).getByText("本机回复-" + id)).toBeInTheDocument();
    }
    expect(threadReplyList(dialog).querySelectorAll("li")).toHaveLength(41);
  });

  it("正常连续发表两条：只读一次权威尾页对账，不得重建、刚发表的两条都留在面板里", async () => {
    const api = installApi();
    // 服务端快照：1–20 共 20 条（正好填满一页，首屏没有后续页）
    let serverReplies = replyRange(1, 20);
    const { calls, replies } = snapshotReplies(() => serverReplies);
    api.state.replies = replies;
    // 本机连续发表两条：第 21 条与第 22 条
    const localReplyIds = [21, 22];
    let localPublishCount = 0;
    api.state.post = (body) => {
      const created = replyItem(localReplyIds[localPublishCount], {
        body: String(body.body ?? ""),
      });
      localPublishCount += 1;
      serverReplies = withReply(serverReplies, created);
      return jsonResponse(created, 201);
    };

    render(<NoteComments slug="cc-source-analysis" />);
    const dialog = await openThreadViaReply();

    // 首屏：1–20 正好一页，服务端没有后续页
    await deliverReplyPage(calls[0]);
    await waitFor(() => {
      expect(threadReplyList(dialog).querySelectorAll("li").length).toBe(20);
    });

    // 第一条：区间外唯一一条即权威最新回复 → 快路径，不多发 GET
    await publishReply(dialog, "本机发表的第一条");
    await waitFor(() => {
      expect(calls.length).toBe(2);
    });
    expect(calls[1].after).toBeNull();
    await deliverReplyPage(calls[1]);
    await waitFor(() => {
      expect(threadReplyList(dialog).querySelectorAll("li").length).toBe(21);
    });
    expect(calls.length).toBe(2);

    // 第二条：区间外变成两条，但这是正常发表，不是等量替换。
    // 不得直接重建（重建会把刚发表的两条连同已加载的页一起抹掉），
    // 只按权威区间上界读一次尾页对账。
    await publishReply(dialog, "本机发表的第二条");
    await waitFor(() => {
      expect(calls.length).toBe(3);
    });
    expect(calls[2].after).toBeNull();
    await deliverReplyPage(calls[2]);

    await waitFor(() => {
      expect(calls.length).toBe(4);
    });
    // 尾页对账读的是带游标的请求，不是无游标的重建
    expect(calls[3].after).toBe(20);
    await deliverReplyPage(calls[3]);

    // 权威尾页与本地尾部一致：两条都在，没有重建
    await waitFor(() => {
      expect(threadReplyList(dialog).querySelectorAll("li").length).toBe(22);
    });
    expect(calls.length).toBe(4);
    const ids = Array.from(
      threadReplyList(dialog).querySelectorAll("li[data-comment-id]"),
    ).map((el) => Number(el.getAttribute("data-comment-id")));
    expect(ids).toEqual(Array.from({ length: 22 }, (_, index) => 1 + index));
    expect(
      threadReplyList(dialog).querySelector('li[data-comment-id="21"]'),
    ).not.toBeNull();
    expect(
      threadReplyList(dialog).querySelector('li[data-comment-id="22"]'),
    ).not.toBeNull();
    expect(
      within(dialog).queryByRole("button", { name: "展开更多回复" }),
    ).toBeNull();
    expect(within(dialog).getByText("相关回复共 22 条")).toBeInTheDocument();
  });

  it("其他楼的结算事件不得让正常首屏误走替换重建：刚乐观插入的回复不被首屏抹掉", async () => {
    const api = installApi();
    // 服务端快照：402–421 共 20 条（正好填满一页）
    let serverReplies = replyRange(402, 421);
    const { calls, replies } = snapshotReplies(() => serverReplies);
    api.state.replies = replies;
    api.state.post = () => {
      const created = replyItem(422, { body: "本地发表的回复" });
      serverReplies = withReply(serverReplies, created);
      return jsonResponse(created, 201);
    };

    // 另一栋楼先结算一次：全局事件缓冲里有它的事件，但一条都没被淘汰。
    // 本楼从未结算过（快照序号 0），不能因此被当成「补发不完整」。
    settleCommentWrite(
      "cc-source-analysis",
      { parentId: 999, kind: "create" },
      {
        status: "created",
        kind: "create",
        parentId: 999,
        comment: replyItem(900) as unknown as CommentItem,
        submitted: { parentId: 999, replyToId: null, body: "另一栋楼的结算" },
      },
    );
    expect(getCommentEventBufferStart()).toBeGreaterThan(0);
    expect(getCommentEventEvictedThrough()).toBe(0);
    expect(
      getCommentRootSnapshot(commentRootKey("cc-source-analysis", 401)).seq,
    ).toBe(0);

    render(<NoteComments slug="cc-source-analysis" />);
    const dialog = await openThreadViaReply();

    // 首屏读取在途（挂起）
    await waitFor(() => {
      expect(calls.length).toBe(1);
    });
    expect(calls[0].after).toBeNull();

    // 首屏挂起期间发表一条：乐观插入后本地就有这条回复
    await publishReply(dialog, "本地发表的回复");
    await waitFor(() => {
      expect(calls.length).toBe(2);
    });
    // 结算按同一游标重发首屏读取
    expect(calls[1].after).toBeNull();
    await deliverReplyPage(calls[1]);

    // 正常首屏按合并语义落地：刚乐观插入的回复仍在列表里
    await waitFor(() => {
      expect(
        threadReplyList(dialog).querySelector('li[data-comment-id="422"]'),
      ).not.toBeNull();
    });
    expect(threadReplyList(dialog).querySelectorAll("li").length).toBe(21);
    // 它在下一页之外：分页入口指向下一页，而不是把它从列表里抹掉
    expect(
      within(dialog).getByRole("button", { name: "展开更多回复" }),
    ).toBeInTheDocument();
  });

  it("全局缓冲已淘汰事件但本楼挂载时没有丢失事件：首屏不走向替换重建，刚发表的回复不被抹掉", async () => {
    const api = installApi();
    // 服务端快照：402–421 共 20 条（正好填满一页）
    let serverReplies = replyRange(402, 421);
    const { calls, replies } = snapshotReplies(() => serverReplies);
    api.state.replies = replies;
    api.state.post = () => {
      const created = replyItem(422, { body: "本地发表的回复" });
      serverReplies = withReply(serverReplies, created);
      return jsonResponse(created, 201);
    };

    // 本楼先结算一次：它有自己的结算历史（逐楼序号 > 0）
    settleCommentWrite(
      "cc-source-analysis",
      { parentId: 401, kind: "create" },
      {
        status: "created",
        kind: "create",
        parentId: 401,
        comment: replyItem(900) as unknown as CommentItem,
        submitted: { parentId: 401, replyToId: null, body: "本楼的一次结算" },
      },
    );

    // 其他楼持续结算：把全局事件缓冲挤过上限，淘汰水位被推高
    for (let index = 0; index < 210; index += 1) {
      const parentId = 900 + (index % 5);
      settleCommentWrite(
        "cc-source-analysis",
        { parentId, kind: "create" },
        {
          status: "created",
          kind: "create",
          parentId,
          comment: replyItem(1000 + index) as unknown as CommentItem,
          submitted: { parentId, replyToId: null, body: "其他楼的结算" },
        },
      );
    }
    // 淘汰水位已经推高，但本楼挂载空窗内没有丢过任何事件：
    // 补发起点是全局事件序号，它在淘汰水位之后 → 补发完整
    expect(getCommentEventEvictedThrough()).toBeGreaterThan(1);
    expect(
      getCommentRootSnapshot(commentRootKey("cc-source-analysis", 401)).seq,
    ).toBeGreaterThan(0);

    render(<NoteComments slug="cc-source-analysis" />);
    const dialog = await openThreadViaReply();

    // 首屏读取在途（挂起）
    await waitFor(() => {
      expect(calls.length).toBe(1);
    });
    expect(calls[0].after).toBeNull();

    // 首屏挂起期间发表一条：乐观插入后本地就有这条回复
    await publishReply(dialog, "本地发表的回复");
    await waitFor(() => {
      expect(calls.length).toBe(2);
    });
    // 结算按同一游标重发首屏读取
    expect(calls[1].after).toBeNull();
    await deliverReplyPage(calls[1]);

    // 补发完整 → 首屏按合并语义落地：刚乐观插入的回复仍在列表里
    await waitFor(() => {
      expect(
        threadReplyList(dialog).querySelector('li[data-comment-id="422"]'),
      ).not.toBeNull();
    });
    expect(threadReplyList(dialog).querySelectorAll("li").length).toBe(21);
    // 它在下一页之外：分页入口指向下一页，而不是把它从列表里抹掉
    expect(
      within(dialog).getByRole("button", { name: "展开更多回复" }),
    ).toBeInTheDocument();
  });

  it("重建后的自动翻页挂起时重复点击：不得重复发出同游标的 GET", async () => {
    const api = installApi();
    // 服务端快照：402–461 共 60 条（三页）
    let serverReplies = replyRange(402, 461);
    const { calls, replies } = snapshotReplies(() => serverReplies);
    api.state.replies = replies;
    api.state.post = () => {
      const created = replyItem(500, { body: "本地发表的回复" });
      serverReplies = withReply(serverReplies, created);
      return jsonResponse(created, 201);
    };

    render(<NoteComments slug="cc-source-analysis" />);
    const dialog = await openThreadViaReply();

    // 首屏：402–421（游标 421）
    await deliverReplyPage(calls[0]);
    // 第 2 页：422–441（游标 441），本地 40 条，还有下一页
    const page1 = await expandMoreReplies(dialog, calls, 421);
    await deliverReplyPage(page1);
    await waitFor(() => {
      expect(threadReplyList(dialog).querySelectorAll("li").length).toBe(40);
    });

    // 他人删除 430：它落在结算刷新（游标 421）的覆盖区间内
    serverReplies = withoutReply(serverReplies, 430);

    // 发表一条：结算刷新（游标 421）在途
    await publishReply(dialog, "本地发表的回复");
    await waitFor(() => {
      expect(calls.length).toBe(3);
    });
    expect(calls[2].after).toBe(421);

    // 用户展开下一页（游标 441）：另一游标的分页在途
    await expandMoreReplies(dialog, calls, 441);

    // 交付刷新：覆盖区间少了 430 → 从第 1 页重建
    await deliverReplyPage(calls[2]);
    await waitFor(() => {
      expect(calls.length).toBe(5);
    });
    expect(calls[4].after).toBeNull();

    // 交付重建：整份列表被替换，旧游标 441 作废；
    // 展开意图按新游标 421 自动补发一次（这一次保持挂起）
    await deliverReplyPage(calls[4]);
    await waitFor(() => {
      expect(calls.length).toBe(6);
    });
    expect(calls[5].after).toBe(421);

    // 自动补发的翻页挂起时：按钮必须进入加载态并被禁用
    const button = within(dialog).getByRole("button", {
      name: /展开更多回复|正在读取更多回复…/,
    });
    expect(button).toHaveTextContent("正在读取更多回复…");
    expect(button).toBeDisabled();

    // 重复点击不得再发一次同游标的 GET
    const before = api.repliesCalls.length;
    fireEvent.click(button);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(api.repliesCalls.length).toBe(before);
    expect(calls.length).toBe(6);
  });

  it("核对读之前游标前的回复被删除：核对读按权威总数触发首屏重建，被删回复消失且计数收敛", async () => {
    const api = installApi();
    // 服务端快照：1–40 共 40 条（正好两页）
    let serverReplies = replyRange(1, 40);
    const { calls, replies } = snapshotReplies(() => serverReplies);
    api.state.replies = replies;
    api.state.post = () => {
      const created = replyItem(41, { body: "本地发表的回复" });
      serverReplies = withReply(serverReplies, created);
      return jsonResponse(created, 201);
    };

    render(<NoteComments slug="cc-source-analysis" />);
    const dialog = await openThreadViaReply();

    // 首屏：1–20（游标 20）
    await deliverReplyPage(calls[0]);
    // 第 2 页：21–40，本地 40 条，已到末页
    const page1 = await expandMoreReplies(dialog, calls, 20);
    await deliverReplyPage(page1);
    await waitFor(() => {
      expect(threadReplyList(dialog).querySelectorAll("li").length).toBe(40);
    });

    // 发表第 41 条：结算刷新按已装载的位置发一次摘要刷新（游标沿用第 2 页的 20）
    await publishReply(dialog, "本地发表的回复");
    await waitFor(() => {
      expect(calls.length).toBe(3);
    });
    expect(calls[2].after).toBe(20);

    // 两次读取之间：他人在服务端删掉第 1 条（游标之前，本地尾部看不见）
    serverReplies = withoutReply(serverReplies, 1);

    // 结算刷新（游标 20）用的是请求发出时捕获的快照：仍是 41 条、尾部 21–40
    await deliverReplyPage(calls[2]);
    // 尾页刷新返回后续游标（40）→ 多发一次 after=40 的核对读
    await waitFor(() => {
      expect(calls.length).toBe(4);
    });
    expect(calls[3].after).toBe(40);

    // 核对读捕获的是删除之后的快照：尾部仍是 [41]，但权威总数已是 40
    await deliverReplyPage(calls[3]);

    // 尾部相同排除不了「游标之前被删」：权威总数与本地条数不符 → 触发首屏替换重建
    await waitFor(() => {
      expect(calls.length).toBe(5);
    });
    expect(calls[4].after).toBeNull();
    await deliverReplyPage(calls[4]);

    // 重建后列表是权威的首屏（2–21）：被删的第 1 条不再出现
    await waitFor(() => {
      expect(threadReplyList(dialog).querySelectorAll("li").length).toBe(20);
    });
    expect(
      threadReplyList(dialog).querySelector('li[data-comment-id="1"]'),
    ).toBeNull();
    const ids = Array.from(
      threadReplyList(dialog).querySelectorAll("li[data-comment-id]"),
    ).map((el) => Number(el.getAttribute("data-comment-id")));
    expect(ids).toEqual(Array.from({ length: 20 }, (_, index) => 2 + index));
    // 权威首屏还有后续页：尾部（第 41 条）仍然可达
    expect(
      within(dialog).getByRole("button", { name: "展开更多回复" }),
    ).toBeInTheDocument();

    // 主卡片计数收敛到权威值 40（重建响应写回摘要）
    const card = await findCard(() => mainCommentList(), "根评论正文");
    await waitFor(() => {
      expect(
        within(card).getByRole("button", { name: "查看全部 40 条回复" }),
      ).toBeInTheDocument();
    });
    expect(within(card).queryByText(/查看全部 41 条回复/)).toBeNull();
  });
});
