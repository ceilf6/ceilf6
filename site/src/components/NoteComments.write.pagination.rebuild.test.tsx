/**
 * 札记评论楼中楼写入侧（S5）· 重建恢复。
 *
 * 本文件只覆盖「列表与权威摘要对不上时怎么恢复」这一条行为边界：
 * 触发重建的判据、替换语义、发表目标复位、失败后的恢复入口。
 *
 * 服务端模型只有一套：每个用例用 `snapshotReplies` 提供「请求发出时捕获的服务端快照」，
 * 响应一律由该快照按后端分页契约派生（每页最多 20 条、只返回 pk > after、
 * 游标 = 本页最后一条 id、replyCount 与 latestReply 与条目同源）。
 */
import { describe, expect, it } from "vitest";
import { act, fireEvent, render, waitFor, within } from "@testing-library/react";
import { NoteComments } from "./NoteComments";
import { setupWritePaginationTestHooks } from "./noteCommentsWritePaginationSetup";
import {
  MEMBER_SESSION,
  deferred,
  findCard,
  installApi,
  jsonResponse,
  openThreadViaReply,
  panelComposer,
  publishReply,
  replyItem,
  replyRange,
  snapshotReplies,
  threadReplyList,
  withReply,
  withoutReply,
} from "./noteCommentsWriteTestKit";
import type { Deferred } from "./noteCommentsWriteTestKit";

describe("札记评论楼中楼写入侧（S5）· 重建恢复", () => {
  setupWritePaginationTestHooks();

  it("末页他人删除：本地条数与服务端不符时从第 1 页重建，发表目标复位且线程草稿保留", async () => {
    const api = installApi();
    // 服务端快照：1–21 共 21 条
    let serverReplies = replyRange(1, 21);
    const { calls, replies } = snapshotReplies(() => serverReplies);
    api.state.replies = replies;

    render(<NoteComments slug="cc-source-analysis" />);
    const dialog = await openThreadViaReply();

    // 首屏：1–20（游标 20）
    await act(async () => {
      calls[0].resolve();
      await Promise.resolve();
    });
    const firstReply = (await within(dialog).findByText("回复正文-1")).closest(
      "li",
    )!;

    // 先把第 1 页的 1 号选为发表目标，并写下线程草稿
    fireEvent.click(
      within(firstReply).getByRole("button", { name: "回复 访客丙" }),
    );
    fireEvent.change(panelComposer(dialog), { target: { value: "线程草稿" } });

    // 他人删除 1 号：服务端剩 20 条
    serverReplies = withoutReply(serverReplies, 1);

    // 展开末页：服务端说 20 条，本地合并后 21 条
    fireEvent.click(
      within(dialog).getByRole("button", { name: "展开更多回复" }),
    );
    await waitFor(() => {
      expect(calls.length).toBe(2);
    });
    expect(calls[1].after).toBe(20);
    await act(async () => {
      calls[1].resolve();
      await Promise.resolve();
    });

    // 本地条数与服务端不符：从第 1 页重建
    await waitFor(() => {
      expect(calls.length).toBe(3);
    });
    expect(calls[2].after).toBeNull();
    await act(async () => {
      calls[2].resolve();
      await Promise.resolve();
    });

    // 重建后条目数与服务端一致
    expect(threadReplyList(dialog).querySelectorAll("li").length).toBe(20);
    expect(within(dialog).queryByText("回复正文-1")).toBeNull();
    // 发表目标复位到根评论并提示
    await waitFor(() => {
      expect(
        within(dialog).getByText(
          "被回复的评论已被删除，已改为回复主评论，请再次确认发表。",
        ),
      ).toBeInTheDocument();
    });
    expect(within(dialog).queryByText("回复 访客丙")).toBeNull();
    // 线程草稿保留
    expect(panelComposer(dialog)).toHaveValue("线程草稿");
  });

  it("回复删除：跨分页的 A/B 前缀清空、发表目标复位、摘要刷新", async () => {
    const api = installApi();
    api.state.session = MEMBER_SESSION;
    const author = { kind: "member", id: 7, displayName: "成员甲" };
    // 服务端快照：402–422 共 21 条；
    // 422 在第 2 页，它引用第 1 页的 402（前缀「回复 成员甲：」）
    let serverReplies = replyRange(402, 422).map((item) =>
      item.id === 422
        ? { ...item, author, replyTo: { id: 402, author } }
        : item.id === 402
          ? { ...item, author }
          : item,
    );
    const { calls, replies } = snapshotReplies(() => serverReplies);
    api.state.replies = replies;
    // 本地删除 402：服务端同步删除并清空指向它的前缀
    api.state.remove = () => {
      serverReplies = withoutReply(serverReplies, 402);
      return new Response(null, { status: 204 });
    };

    render(<NoteComments slug="cc-source-analysis" />);
    const dialog = await openThreadViaReply();

    // 首屏：402–421（游标 421）
    await act(async () => {
      calls[0].resolve();
      await Promise.resolve();
    });
    const targetCard = (await within(dialog).findByText("回复正文-402")).closest(
      "li",
    )!;

    // 展开到第 2 页：B 引用 A
    fireEvent.click(
      within(dialog).getByRole("button", { name: "展开更多回复" }),
    );
    await waitFor(() => {
      expect(calls.length).toBe(2);
    });
    expect(calls[1].after).toBe(421);
    await act(async () => {
      calls[1].resolve();
      await Promise.resolve();
    });
    await within(dialog).findByText("回复正文-422");
    expect(within(dialog).getByText("回复 成员甲：")).toBeInTheDocument();

    // 把 A 选为发表目标
    fireEvent.click(
      within(targetCard).getByRole("button", { name: "回复 成员甲" }),
    );
    expect(within(dialog).getByText("回复 成员甲")).toBeInTheDocument();

    // 删除 A
    fireEvent.click(
      within(targetCard).getByRole("button", { name: "删除" }),
    );
    fireEvent.click(
      within(targetCard).getByRole("button", { name: "确认删除" }),
    );

    // 权威 GET 已发出但尚未返回：跨页条目的前缀必须由本地自己清理
    await waitFor(() => {
      expect(calls.length).toBe(3);
    });
    expect(calls[2].after).toBe(421);
    // 422 只是被清掉引用前缀，它本身仍在列表里（第 2 页）
    expect(
      within(threadReplyList(dialog)).getByText("回复正文-422"),
    ).toBeInTheDocument();
    expect(
      within(threadReplyList(dialog)).queryByText("回复 成员甲："),
    ).toBeNull();
    // 被引用的 402 已删除、发表目标复位
    expect(within(dialog).queryByText("回复正文-402")).toBeNull();
    expect(within(dialog).queryByText("回复 成员甲")).toBeNull();

    // 交付权威 GET：结论与本地清理一致
    await act(async () => {
      calls[2].resolve();
      await Promise.resolve();
    });
    expect(
      within(threadReplyList(dialog)).getByText("回复正文-422"),
    ).toBeInTheDocument();
    expect(
      within(threadReplyList(dialog)).queryByText("回复 成员甲："),
    ).toBeNull();
    // 最终回复 ID：422 仍在（第 2 页），被删的 402 已消失
    expect(
      threadReplyList(dialog).querySelector('li[data-comment-id="422"]'),
    ).not.toBeNull();
    expect(
      threadReplyList(dialog).querySelector('li[data-comment-id="402"]'),
    ).toBeNull();
    // 摘要刷新
    await waitFor(() => {
      expect(within(dialog).getByText("相关回复共 20 条")).toBeInTheDocument();
    });
    // 权威 GET 与本地状态一致：不得再触发重建
    expect(calls.length).toBe(3);
  });

  it("末页本地条数少于权威回复数时从第 1 页重建，缺失回复可被取回", async () => {
    const api = installApi();
    // 服务端快照：402–441 共 40 条
    let serverReplies = replyRange(402, 441);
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
    await act(async () => {
      calls[0].resolve();
      await Promise.resolve();
    });
    // 展开到末页：422–441，本地 40 条
    fireEvent.click(
      within(dialog).getByRole("button", { name: "展开更多回复" }),
    );
    await waitFor(() => {
      expect(calls.length).toBe(2);
    });
    expect(calls[1].after).toBe(421);
    await act(async () => {
      calls[1].resolve();
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(threadReplyList(dialog).querySelectorAll("li").length).toBe(40);
    });
    expect(
      within(dialog).queryByRole("button", { name: "展开更多回复" }),
    ).toBeNull();

    // 他人发表一条（本地未知），本地再发表一条：服务端 42 条，本地只有 41 条
    serverReplies = withReply(
      serverReplies,
      replyItem(442, { body: "他人发表的回复" }),
    );
    await publishReply(dialog, "本地发表的回复");
    await waitFor(() => {
      expect(calls.length).toBe(3);
    });
    expect(calls[2].after).toBe(421);
    await act(async () => {
      calls[2].resolve();
      await Promise.resolve();
    });

    // 本地条数少于权威回复数：从第 1 页重建
    await waitFor(() => {
      expect(calls.length).toBe(4);
    });
    expect(calls[3].after).toBeNull();
    await act(async () => {
      calls[3].resolve();
      await Promise.resolve();
    });

    // 重建后只剩首屏 20 条，游标换成新列表的游标 421
    await waitFor(() => {
      expect(threadReplyList(dialog).querySelectorAll("li").length).toBe(20);
    });
    expect(within(dialog).getByText("回复正文-403")).toBeInTheDocument();
    expect(
      threadReplyList(dialog).querySelector('li[data-comment-id="442"]'),
    ).toBeNull();

    // 缺失的回复可以逐页取回：422–441，然后是 442 与本地发表的 500
    fireEvent.click(
      within(dialog).getByRole("button", { name: "展开更多回复" }),
    );
    await waitFor(() => {
      expect(calls.length).toBe(5);
    });
    expect(calls[4].after).toBe(421);
    await act(async () => {
      calls[4].resolve();
      await Promise.resolve();
    });
    fireEvent.click(
      within(dialog).getByRole("button", { name: "展开更多回复" }),
    );
    await waitFor(() => {
      expect(calls.length).toBe(6);
    });
    expect(calls[5].after).toBe(441);
    await act(async () => {
      calls[5].resolve();
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(threadReplyList(dialog).querySelectorAll("li").length).toBe(42);
    });
    expect(
      threadReplyList(dialog).querySelector('li[data-comment-id="442"]'),
    ).not.toBeNull();
    expect(
      threadReplyList(dialog).querySelector('li[data-comment-id="500"]'),
    ).not.toBeNull();
    expect(within(dialog).getByText("相关回复共 42 条")).toBeInTheDocument();
  });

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
    await act(async () => {
      calls[0].resolve();
      await Promise.resolve();
    });
    // 展开到第 3 页：本地 41 条
    fireEvent.click(
      within(dialog).getByRole("button", { name: "展开更多回复" }),
    );
    await waitFor(() => {
      expect(calls.length).toBe(2);
    });
    await act(async () => {
      calls[1].resolve();
      await Promise.resolve();
    });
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
    await act(async () => {
      calls[2].resolve();
      await Promise.resolve();
    });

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
    await act(async () => {
      calls[3].resolve();
      await Promise.resolve();
    });
    await act(async () => {
      calls[4].resolve();
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(threadReplyList(dialog).querySelectorAll("li").length).toBe(20);
    });
    // 已被他人删除的 441 不得残留
    expect(
      threadReplyList(dialog).querySelector('li[data-comment-id="441"]'),
    ).toBeNull();
  });

  it("权威整楼响应与本地后续页冲突：直接对账并收回游标，不残留已删除回复", async () => {
    const api = installApi();
    // 服务端快照：402–441 共 40 条
    let serverReplies = replyRange(402, 441);
    const { calls, replies } = snapshotReplies(() => serverReplies);
    api.state.replies = replies;
    const postDeferred = deferred<Response>();
    api.state.post = () => postDeferred.promise;

    render(<NoteComments slug="cc-source-analysis" />);
    const dialog = await openThreadViaReply();

    // 首屏：402–421（游标 421），服务端还有 422–441
    await act(async () => {
      calls[0].resolve();
      await Promise.resolve();
    });
    await within(dialog).findByText("回复正文-402");
    expect(
      within(dialog).getByRole("button", { name: "展开更多回复" }),
    ).toBeInTheDocument();

    // 他人删掉了后半段：服务端只剩 402–420 与本地新发表的 501
    serverReplies = replyRange(402, 420);
    await publishReply(dialog, "新回复");
    await waitFor(() => {
      expect(api.postBodies).toHaveLength(1);
    });

    // 发表落定：结算刷新（游标沿用已装载的位置：首屏 = 无游标）
    await act(async () => {
      const created = replyItem(501, { body: "新回复" });
      serverReplies = withReply(serverReplies, created);
      postDeferred.resolve(jsonResponse(created, 201));
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(calls.length).toBe(2);
    });
    expect(calls[1].after).toBeNull();

    // 权威响应已覆盖整楼：本地必须直接对账，多出的后续页游标一并收回
    await act(async () => {
      calls[1].resolve();
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(threadReplyList(dialog).querySelectorAll("li").length).toBe(20);
    });
    expect(
      threadReplyList(dialog).querySelector('li[data-comment-id="421"]'),
    ).toBeNull();
    expect(
      within(dialog).queryByRole("button", { name: "展开更多回复" }),
    ).toBeNull();
    // 整楼响应已经足够：不得再多发一次重建 GET
    expect(calls.length).toBe(2);
    expect(within(dialog).getByText("相关回复共 20 条")).toBeInTheDocument();
  });

  it("权威读取等量替换：他人删除的回复消失、新回复出现、失效的回复目标复位", async () => {
    const api = installApi();
    // 服务端快照：只有 402
    let serverReplies = [replyItem(402)];
    const { calls, replies } = snapshotReplies(() => serverReplies);
    api.state.replies = replies;
    const postDeferred = deferred<Response>();
    api.state.post = () => postDeferred.promise;

    render(<NoteComments slug="cc-source-analysis" />);
    const dialog = await openThreadViaReply();

    // 首屏：单页一条回复
    await act(async () => {
      calls[0].resolve();
      await Promise.resolve();
    });
    const cardA = await findCard(() => threadReplyList(dialog), "回复正文-402");

    // 把 402 选为回复目标
    fireEvent.click(
      within(cardA).getByRole("button", { name: "回复 访客丙" }),
    );
    expect(within(dialog).getByText("回复 访客丙")).toBeInTheDocument();

    // 本地发表一条：权威读取时他人已删除 402、另发表 404，总数不变（等量替换）
    serverReplies = [
      replyItem(403, { body: "本地发表的回复" }),
      replyItem(404, { body: "他人发表的回复" }),
    ];
    await publishReply(dialog, "本地发表的回复");
    await act(async () => {
      const created = replyItem(403, { body: "本地发表的回复" });
      postDeferred.resolve(jsonResponse(created, 201));
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(calls.length).toBe(2);
    });
    await act(async () => {
      calls[1].resolve();
      await Promise.resolve();
    });

    // 等量替换：计数不变，已删除的 402 必须消失，新回复 404 必须出现
    await waitFor(() => {
      expect(
        within(threadReplyList(dialog)).queryByText("回复正文-402"),
      ).toBeNull();
    });
    expect(
      within(threadReplyList(dialog)).getByText("他人发表的回复"),
    ).toBeInTheDocument();

    // 失效的回复目标复位
    await waitFor(() => {
      expect(
        within(dialog).getByText(
          "被回复的评论已被删除，已改为回复主评论，请再次确认发表。",
        ),
      ).toBeInTheDocument();
    });
    expect(within(dialog).queryByText("回复 访客丙")).toBeNull();
  });

  it("较新的权威读取成功后旧重建失败仍显示「重新读取」，重试不带 after 且替换列表", async () => {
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
    await act(async () => {
      calls[0].resolve();
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(threadReplyList(dialog).querySelectorAll("li").length).toBe(20);
    });

    // 真实翻页建立额外本地条目：第 2 页 422–441（游标 441）
    fireEvent.click(
      within(dialog).getByRole("button", { name: "展开更多回复" }),
    );
    await waitFor(() => {
      expect(calls.length).toBe(2);
    });
    expect(calls[1].after).toBe(421);
    await act(async () => {
      calls[1].resolve();
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(threadReplyList(dialog).querySelectorAll("li").length).toBe(40);
    });

    // 真实翻页到末页：第 3 页 442–446，本地到此已到末页
    fireEvent.click(
      within(dialog).getByRole("button", { name: "展开更多回复" }),
    );
    await waitFor(() => {
      expect(calls.length).toBe(3);
    });
    expect(calls[2].after).toBe(441);
    await act(async () => {
      calls[2].resolve();
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(threadReplyList(dialog).querySelectorAll("li").length).toBe(45);
    });
    expect(
      within(dialog).queryByRole("button", { name: "展开更多回复" }),
    ).toBeNull();

    // 他人删除首屏的 402、另发表 447；本地再发表 448。
    // 本地 46 条 = 服务端 46 条：总数相同，只有身份变了。
    serverReplies = withoutReply(serverReplies, 402);
    serverReplies = withReply(
      serverReplies,
      replyItem(447, { body: "他人发表的回复" }),
    );
    await publishReply(dialog, "本地发表的回复");
    await waitFor(() => {
      expect(calls.length).toBe(4);
    });
    expect(calls[3].after).toBe(441);

    // 末页摘要刷新带回 447、448 与第 3 页
    await act(async () => {
      calls[3].resolve();
      await Promise.resolve();
    });

    // 末页摘要刷新比出了本地未知的 447：覆盖区间身份不一致 → 从第 1 页重建
    await waitFor(() => {
      expect(calls.length).toBe(5);
    });
    expect(calls[4].after).toBeNull();

    // 旧重建随后失败：摘要已更新不代表列表已修复，必须给出「重新读取」
    await act(async () => {
      calls[4].fail();
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(
        within(dialog).getByText("回复暂时无法读取，请稍后重试。"),
      ).toBeInTheDocument();
    });
    expect(
      within(dialog).getByRole("button", { name: "重新读取" }),
    ).toBeInTheDocument();

    // 重试：必须是重建（不带 after），且按替换语义整体替换列表
    fireEvent.click(within(dialog).getByRole("button", { name: "重新读取" }));
    await waitFor(() => {
      expect(calls.length).toBe(6);
    });
    expect(calls[5].after).toBeNull();
    await act(async () => {
      calls[5].resolve();
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(threadReplyList(dialog).querySelectorAll("li").length).toBe(20);
    });
    // 已被他人删除的 402 不得残留
    expect(
      threadReplyList(dialog).querySelector('li[data-comment-id="402"]'),
    ).toBeNull();
  });

  it("部分页的条目身份不一致时触发重建：只比总数会漏掉「等量替换」", async () => {
    const api = installApi();
    // 服务端快照：402–441 共 40 条（首屏 402–421，游标 421）
    let serverReplies = replyRange(402, 441);
    const { calls, replies } = snapshotReplies(() => serverReplies);
    api.state.replies = replies;
    api.state.post = () => {
      const created = replyItem(501, { body: "本地发表的回复" });
      serverReplies = withReply(serverReplies, created);
      return jsonResponse(created, 201);
    };

    render(<NoteComments slug="cc-source-analysis" />);
    const dialog = await openThreadViaReply();

    // 首屏：每页最多 20 条，402–421（游标 421）
    await act(async () => {
      calls[0].resolve();
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(threadReplyList(dialog).querySelectorAll("li").length).toBe(20);
    });
    expect(within(dialog).getByText("相关回复共 40 条")).toBeInTheDocument();

    // 展开第 2 页：422–441（末页），本地 40 条
    fireEvent.click(
      within(dialog).getByRole("button", { name: "展开更多回复" }),
    );
    await waitFor(() => {
      expect(calls.length).toBe(2);
    });
    expect(calls[1].after).toBe(421);
    await act(async () => {
      calls[1].resolve();
      await Promise.resolve();
    });
    expect(threadReplyList(dialog).querySelectorAll("li").length).toBe(40);

    // 服务端已删除 424 并发表了 442：总数不变，身份变了
    serverReplies = withoutReply(serverReplies, 424);
    serverReplies = withReply(serverReplies, replyItem(442));

    // 发表一条：结算刷新带回的覆盖区间少了已被删除的 424
    await publishReply(dialog, "本地发表的回复");
    await waitFor(() => {
      expect(calls.length).toBe(3);
    });
    expect(calls[2].after).toBe(421);
    await act(async () => {
      calls[2].resolve();
      await Promise.resolve();
    });
    // 只比总数看不出差异：本地 41 条 = 服务端 41 条
    await waitFor(() => {
      expect(within(dialog).getByText("相关回复共 41 条")).toBeInTheDocument();
    });
    expect(threadReplyList(dialog).querySelectorAll("li").length).toBe(41);

    // 身份不一致 → 从第 1 页重建（替换语义），总数相同也不放过
    await waitFor(() => {
      expect(calls.length).toBe(4);
    });
    expect(calls[3].after).toBeNull();
    await act(async () => {
      calls[3].resolve();
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(threadReplyList(dialog).querySelectorAll("li").length).toBe(20);
    });
    expect(within(threadReplyList(dialog)).queryByText("回复正文-424")).toBeNull();
    expect(within(threadReplyList(dialog)).getByText("回复正文-421")).toBeInTheDocument();
  });

  it("删除其他回复触发重建后：仍在后续页的发表目标不被复位", async () => {
    const api = installApi();
    api.state.session = MEMBER_SESSION;
    const author = { kind: "member", id: 7, displayName: "成员甲" };
    // 服务端快照：402–442 共 41 条
    let serverReplies = replyRange(402, 442).map((item) =>
      item.id === 441 ? { ...item, author } : item,
    );
    const { calls, replies } = snapshotReplies(() => serverReplies);
    api.state.replies = replies;
    api.state.post = () => {
      const created = replyItem(501, { body: "重建期间的回复" });
      serverReplies = withReply(serverReplies, created);
      return jsonResponse(created, 201);
    };

    render(<NoteComments slug="cc-source-analysis" />);
    const dialog = await openThreadViaReply();

    // 首屏：402–421（游标 421）
    await act(async () => {
      calls[0].resolve();
      await Promise.resolve();
    });
    // 展开到第 2 页：422–441（游标 441）
    fireEvent.click(
      within(dialog).getByRole("button", { name: "展开更多回复" }),
    );
    await waitFor(() => {
      expect(calls.length).toBe(2);
    });
    await act(async () => {
      calls[1].resolve();
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(threadReplyList(dialog).querySelectorAll("li").length).toBe(40);
    });

    // 选中第 2 页的 441 作为回复目标
    const targetCard = (await within(dialog).findByText("回复正文-441")).closest(
      "li",
    )!;
    fireEvent.click(
      within(targetCard).getByRole("button", { name: "回复 成员甲" }),
    );
    await waitFor(() => {
      expect(within(dialog).getByText("回复 成员甲")).toBeInTheDocument();
    });

    // 他人只删除 440：441 没有被删，它仍是第 2 页上一条合法的发表目标。
    // 结算刷新带回的覆盖区间少了 440 → 身份不一致 → 触发从第 1 页重建
    serverReplies = withoutReply(serverReplies, 440);
    await publishReply(dialog, "重建期间的回复");
    await waitFor(() => {
      expect(calls.length).toBe(3);
    });
    expect(calls[2].after).toBe(421);
    await act(async () => {
      calls[2].resolve();
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(calls.length).toBe(4);
    });
    expect(calls[3].after).toBeNull();
    await act(async () => {
      calls[3].resolve();
      await Promise.resolve();
    });

    // 重建首屏仍不含 441（它在后续页）：不得据此判定删除并复位目标
    await waitFor(() => {
      expect(threadReplyList(dialog).querySelectorAll("li").length).toBe(20);
    });
    expect(within(dialog).queryByText("回复正文-441")).toBeNull();
    expect(within(dialog).getByText("回复 成员甲")).toBeInTheDocument();
    expect(
      within(dialog).queryByText(
        "被回复的评论已被删除，已改为回复主评论，请再次确认发表。",
      ),
    ).toBeNull();

    // 继续展开到第 2 页：441 仍在服务端（它没被删），已被删除的 440 不得出现
    fireEvent.click(
      within(dialog).getByRole("button", { name: "展开更多回复" }),
    );
    await waitFor(() => {
      expect(calls.length).toBe(5);
    });
    expect(calls[4].after).toBe(421);
    await act(async () => {
      calls[4].resolve();
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(threadReplyList(dialog).querySelectorAll("li").length).toBe(40);
    });
    expect(
      threadReplyList(dialog).querySelector('li[data-comment-id="441"]'),
    ).not.toBeNull();
    expect(
      threadReplyList(dialog).querySelector('li[data-comment-id="440"]'),
    ).toBeNull();
    // 发表目标仍是 441：没有被复位
    expect(within(dialog).getByText("回复 成员甲")).toBeInTheDocument();
    // 权威状态已经一致：不得再重建
    expect(calls.length).toBe(5);
  });

  it("多页重建后加载到末页：已删除的目标被复位，下一次提交省略 replyToId", async () => {
    const api = installApi();
    api.state.session = MEMBER_SESSION;
    const author = { kind: "member", id: 7, displayName: "成员甲" };
    // 服务端快照：402–423 共 22 条（423 属于本人）
    let serverReplies = replyRange(402, 423).map((item) =>
      item.id === 423 ? { ...item, author } : item,
    );
    const { calls, replies } = snapshotReplies(() => serverReplies);
    api.state.replies = replies;
    // 写入的响应延迟交付：删除与写入的先后顺序必须可控
    const posts: Array<{
      created: Record<string, unknown>;
      pending: Deferred<Response>;
    }> = [];
    api.state.post = (body) => {
      const created = replyItem(500 + api.postBodies.length, {
        body: String(body.body ?? ""),
        ...(typeof body.replyToId === "number"
          ? { replyTo: { id: Number(body.replyToId), author } }
          : {}),
      });
      serverReplies = withReply(serverReplies, created);
      const pending = deferred<Response>();
      posts.push({ created, pending });
      return pending.promise;
    };

    render(<NoteComments slug="cc-source-analysis" />);
    const dialog = await openThreadViaReply();

    // 首屏：402–421（游标 421）
    await act(async () => {
      calls[0].resolve();
      await Promise.resolve();
    });
    // 展开到末页：422–423，本地 22 条
    fireEvent.click(
      within(dialog).getByRole("button", { name: "展开更多回复" }),
    );
    await waitFor(() => {
      expect(calls.length).toBe(2);
    });
    await act(async () => {
      calls[1].resolve();
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(threadReplyList(dialog).querySelectorAll("li").length).toBe(22);
    });

    // 选中末页的 423 作为回复目标
    const targetCard = (await within(dialog).findByText("回复正文-423")).closest(
      "li",
    )!;
    fireEvent.click(
      within(targetCard).getByRole("button", { name: "回复 成员甲" }),
    );
    await waitFor(() => {
      expect(within(dialog).getByText("回复 成员甲")).toBeInTheDocument();
    });

    // 先合法写入：423 此刻还在，向它发表不会得到 404 reply_target_not_found。
    // 写入在服务端落地后，他人并发删除 423：
    // 本地条数与权威数不符 → 触发从第 1 页重建
    await publishReply(dialog, "重建期间的回复");
    await waitFor(() => {
      expect(posts).toHaveLength(1);
    });
    expect(posts[0].created.replyTo).toEqual({ id: 423, author });
    serverReplies = withoutReply(serverReplies, 423);
    await act(async () => {
      posts[0].pending.resolve(jsonResponse(posts[0].created, 201));
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(calls.length).toBe(3);
    });
    expect(calls[2].after).toBe(421);
    await act(async () => {
      calls[2].resolve();
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(calls.length).toBe(4);
    });
    expect(calls[3].after).toBeNull();
    await act(async () => {
      calls[3].resolve();
      await Promise.resolve();
    });

    // 重建首屏不含 423（仍在后续页）：目标先保留
    await waitFor(() => {
      expect(threadReplyList(dialog).querySelectorAll("li").length).toBe(20);
    });
    expect(within(dialog).getByText("回复 成员甲")).toBeInTheDocument();
    // 重建用的是权威列表：指向已删除 423 的引用前缀不得复活
    expect(
      within(threadReplyList(dialog)).queryByText("回复 成员甲："),
    ).toBeNull();

    // 继续展开到末页：列表已完整且确实没有 423 → 复位目标并提示
    fireEvent.click(
      within(dialog).getByRole("button", { name: "展开更多回复" }),
    );
    await waitFor(() => {
      expect(calls.length).toBe(5);
    });
    expect(calls[4].after).toBe(421);
    await act(async () => {
      calls[4].resolve();
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(
        within(dialog).getByText(
          "被回复的评论已被删除，已改为回复主评论，请再次确认发表。",
        ),
      ).toBeInTheDocument();
    });
    expect(within(dialog).queryByText("回复 成员甲")).toBeNull();

    // 最终回复 ID：422 与本地发表的 501 在列，被他人删除的 423 已消失
    expect(
      threadReplyList(dialog).querySelector('li[data-comment-id="422"]'),
    ).not.toBeNull();
    expect(
      threadReplyList(dialog).querySelector('li[data-comment-id="501"]'),
    ).not.toBeNull();
    expect(
      threadReplyList(dialog).querySelector('li[data-comment-id="423"]'),
    ).toBeNull();
    // 权威列表已完整：不再重建
    expect(calls.length).toBe(5);

    // 下一次提交省略 replyToId
    await publishReply(dialog, "末页之后的回复");
    await waitFor(() => {
      expect(api.postBodies).toHaveLength(2);
    });
    expect(api.postBodies[1].replyToId).toBeUndefined();
    expect(api.postBodies[1].parentId).toBe(401);
  });

  it("末页重建失败后发表：结算只发一次不带 after 的恢复 GET 并退出错误态", async () => {
    const api = installApi();
    // 服务端快照：400–420 共 21 条
    let serverReplies = replyRange(400, 420);
    const { calls, replies } = snapshotReplies(() => serverReplies);
    api.state.replies = replies;
    api.state.post = () => {
      const created = replyItem(500, { body: "重建失败后发表的回复" });
      serverReplies = withReply(serverReplies, created);
      return jsonResponse(created, 201);
    };

    render(<NoteComments slug="cc-source-analysis" />);
    const dialog = await openThreadViaReply();

    // 首屏：400–419（游标 419）
    await act(async () => {
      calls[0].resolve();
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(threadReplyList(dialog).querySelectorAll("li").length).toBe(20);
    });

    // 他人删除 419：展开到末页时服务端只剩 20 条
    serverReplies = withoutReply(serverReplies, 419);
    fireEvent.click(
      within(dialog).getByRole("button", { name: "展开更多回复" }),
    );
    await waitFor(() => {
      expect(calls.length).toBe(2);
    });
    expect(calls[1].after).toBe(419);
    await act(async () => {
      calls[1].resolve();
      await Promise.resolve();
    });

    // 末页条数与权威回复数不符：触发从第 1 页替换重建
    await waitFor(() => {
      expect(calls.length).toBe(3);
    });
    expect(calls[2].after).toBeNull();

    // 重建 500：面板进入错误态
    await act(async () => {
      calls[2].fail();
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(
        within(dialog).getByText("回复暂时无法读取，请稍后重试。"),
      ).toBeInTheDocument();
    });

    // 错误态下仍可发表
    await publishReply(dialog, "重建失败后发表的回复");
    await waitFor(() => {
      expect(api.postBodies).toHaveLength(1);
    });

    // 结算只发一次恢复 GET：重建必须从首屏发起，不能带上次成功的尾页游标
    await waitFor(() => {
      expect(calls.length).toBe(4);
    });
    expect(calls[3].after).toBeNull();

    // 恢复请求返回：错误态退出，列表按重建语义整体替换
    await act(async () => {
      calls[3].resolve();
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(within(dialog).getByText("相关回复共 21 条")).toBeInTheDocument();
    });
    expect(
      within(dialog).queryByText("回复暂时无法读取，请稍后重试。"),
    ).toBeNull();
    expect(threadReplyList(dialog).querySelectorAll("li").length).toBe(20);
    expect(within(dialog).getByText("回复正文-420")).toBeInTheDocument();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(calls.length).toBe(4);
  });

  it("重建失败后手动重试仍按重建替换列表", async () => {
    const api = installApi();
    // 服务端快照：402–442 共 41 条
    let serverReplies = replyRange(402, 442);
    const { calls, replies } = snapshotReplies(() => serverReplies);
    api.state.replies = replies;
    api.state.post = () => {
      const created = replyItem(501, { body: "本地发表的回复" });
      serverReplies = withReply(serverReplies, created);
      return jsonResponse(created, 201);
    };

    render(<NoteComments slug="cc-source-analysis" />);
    const dialog = await openThreadViaReply();

    // 首屏：402–421（游标 421）
    await act(async () => {
      calls[0].resolve();
      await Promise.resolve();
    });
    // 展开到末页：422–441，本地 40 条
    fireEvent.click(
      within(dialog).getByRole("button", { name: "展开更多回复" }),
    );
    await waitFor(() => {
      expect(calls.length).toBe(2);
    });
    await act(async () => {
      calls[1].resolve();
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(threadReplyList(dialog).querySelectorAll("li").length).toBe(40);
    });

    // 他人删除 441：它落在结算刷新（游标 421）的覆盖区间内
    serverReplies = withoutReply(serverReplies, 441);
    await publishReply(dialog, "触发重建");
    await waitFor(() => {
      expect(calls.length).toBe(3);
    });
    expect(calls[2].after).toBe(421);
    await act(async () => {
      calls[2].resolve();
      await Promise.resolve();
    });

    // 重建失败：错误态给出「重新读取」
    await waitFor(() => {
      expect(calls.length).toBe(4);
    });
    expect(calls[3].after).toBeNull();
    await act(async () => {
      calls[3].fail();
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(
        within(dialog).getByText("回复暂时无法读取，请稍后重试。"),
      ).toBeInTheDocument();
    });

    // 手动重试：仍按重建替换列表，已删除的回复不会复活
    fireEvent.click(within(dialog).getByRole("button", { name: "重新读取" }));
    await waitFor(() => {
      expect(calls.length).toBe(5);
    });
    expect(calls[4].after).toBeNull();
    await act(async () => {
      calls[4].resolve();
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(within(dialog).queryByText("回复正文-441")).toBeNull();
    });
    expect(within(dialog).getByText("回复正文-402")).toBeInTheDocument();
    expect(threadReplyList(dialog).querySelectorAll("li").length).toBe(20);
  });

  it("首屏首条被他人删除、刷新仍有后续页：被删条目与指向它的引用前缀一并清理", async () => {
    const api = installApi();
    const author = { kind: "member" as const, id: 7, displayName: "成员甲" };
    // 服务端快照：402–423 共 22 条；403 引用 402
    let serverReplies = replyRange(402, 423).map((item) =>
      item.id === 403
        ? { ...item, author, replyTo: { id: 402, author } }
        : item,
    );
    const { calls, replies } = snapshotReplies(() => serverReplies);
    api.state.replies = replies;
    api.state.post = () => {
      const created = replyItem(501, { body: "触发刷新" });
      serverReplies = withReply(serverReplies, created);
      return jsonResponse(created, 201);
    };

    render(<NoteComments slug="cc-source-analysis" />);
    const dialog = await openThreadViaReply();

    // 首屏：402–421（游标 421）
    await act(async () => {
      calls[0].resolve();
      await Promise.resolve();
    });
    await within(dialog).findByText("回复正文-402");
    // 403 引用 402：前缀先在列
    expect(within(dialog).getByText("回复 成员甲：")).toBeInTheDocument();

    // 他人删除 402：服务端首屏变为 403–422（游标 422，仍有后续页）
    serverReplies = withoutReply(serverReplies, 402);

    // 发表一条回复：结算刷新拿到删除后的首屏（首条已被他人删除）
    await publishReply(dialog, "触发刷新");
    await waitFor(() => {
      expect(calls.length).toBe(2);
    });

    // 交付刷新响应：覆盖区间按服务端契约判定，
    // 首条落在区间内却不在权威响应里 → 必须重建
    await act(async () => {
      calls[1].resolve();
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(calls.length).toBe(3);
    });
    expect(calls[2].after).toBeNull();
    await act(async () => {
      calls[2].resolve();
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(
        within(threadReplyList(dialog)).queryByText("回复正文-402"),
      ).toBeNull();
    });
    // 指向已删除条目的引用前缀一并清理
    expect(within(dialog).queryByText("回复 成员甲：")).toBeNull();
    expect(
      within(threadReplyList(dialog)).getByText("回复正文-403"),
    ).toBeInTheDocument();
  });

  it("重建成功后的下一次 GET 不复用旧游标：中间页不跳过，最终回复 ID 连续且无缺失", async () => {
    const api = installApi();
    // 服务端快照：402–466 共 65 条（4 页）
    let serverReplies = replyRange(402, 466);
    const { calls, replies } = snapshotReplies(() => serverReplies);
    api.state.replies = replies;
    api.state.post = () => {
      const created = replyItem(467, { body: "本地发表的回复" });
      serverReplies = withReply(serverReplies, created);
      return jsonResponse(created, 201);
    };

    render(<NoteComments slug="cc-source-analysis" />);
    const dialog = await openThreadViaReply();

    // 首屏：402–421（游标 421）
    await act(async () => {
      calls[0].resolve();
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(threadReplyList(dialog).querySelectorAll("li").length).toBe(20);
    });

    // 真实翻页：第 2 页 422–441（游标 441）
    fireEvent.click(
      within(dialog).getByRole("button", { name: "展开更多回复" }),
    );
    await waitFor(() => {
      expect(calls.length).toBe(2);
    });
    expect(calls[1].after).toBe(421);
    await act(async () => {
      calls[1].resolve();
      await Promise.resolve();
    });

    // 真实翻页：第 3 页 442–461（游标 461），本地已装载 60 条
    fireEvent.click(
      within(dialog).getByRole("button", { name: "展开更多回复" }),
    );
    await waitFor(() => {
      expect(calls.length).toBe(3);
    });
    expect(calls[2].after).toBe(441);
    await act(async () => {
      calls[2].resolve();
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(threadReplyList(dialog).querySelectorAll("li").length).toBe(60);
    });

    // 他人删除第 3 页里的 445；本地发表一条 → 结算刷新（游标 441）在途
    serverReplies = withoutReply(serverReplies, 445);
    await publishReply(dialog, "本地发表的回复");
    await waitFor(() => {
      expect(calls.length).toBe(4);
    });
    expect(calls[3].after).toBe(441);

    // 展开第 4 页（游标 461）：请求在途，与刷新是不同游标
    fireEvent.click(
      within(dialog).getByRole("button", { name: "展开更多回复" }),
    );
    await waitFor(() => {
      expect(calls.length).toBe(5);
    });
    expect(calls[4].after).toBe(461);

    // 交付刷新：第 3 页少了已被删除的 445 → 覆盖区间身份不一致 → 从第 1 页重建
    await act(async () => {
      calls[3].resolve();
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(calls.length).toBe(6);
    });
    expect(calls[5].after).toBeNull();

    // 交付重建：服务端首屏 402–421（游标 421），列表被整份替换
    await act(async () => {
      calls[5].resolve();
      await Promise.resolve();
    });

    // 旧游标 461 属于旧列表：必须作废，并按新游标 421 重发（中间页不跳过）
    await waitFor(() => {
      expect(calls.length).toBe(7);
    });
    expect(calls[6].after).toBe(421);
    await act(async () => {
      calls[6].resolve();
      await Promise.resolve();
    });

    // 旧列表版本的迟到响应（第 4 页，游标 461）不得落地
    await act(async () => {
      calls[4].resolve();
      await Promise.resolve();
    });

    // 最终回复 ID 连续且无缺失：中间页 422–441 完整取回，旧页不得混入
    await waitFor(() => {
      expect(threadReplyList(dialog).querySelectorAll("li").length).toBe(40);
    });
    const ids = Array.from(
      threadReplyList(dialog).querySelectorAll("li[data-comment-id]"),
    ).map((el) => Number(el.getAttribute("data-comment-id")));
    expect(ids).toEqual(
      Array.from({ length: 40 }, (_, index) => 402 + index),
    );
    expect(
      threadReplyList(dialog).querySelector('li[data-comment-id="462"]'),
    ).toBeNull();
  });

  it("尾页刷新遇到跨页等量替换（未知新回复落在刷新页之外）：旧回复与引用前缀消失，新回复可见", async () => {
    const api = installApi();
    const author = { kind: "member" as const, id: 7, displayName: "成员甲" };
    // 服务端快照：402–441 共 40 条；425 引用首屏的 402。
    let serverReplies = replyRange(402, 441).map((item) =>
      item.id === 425 ? { ...item, author, replyTo: { id: 402, author } } : item,
    );
    const { calls, replies } = snapshotReplies(() => serverReplies);
    api.state.replies = replies;
    api.state.post = () => {
      const created = replyItem(442, { body: "本地发表的回复" });
      serverReplies = withReply(serverReplies, created);
      return jsonResponse(created, 201);
    };

    render(<NoteComments slug="cc-source-analysis" />);
    const dialog = await openThreadViaReply();

    // 首屏：402–421（游标 421）
    await act(async () => {
      calls[0].resolve();
      await Promise.resolve();
    });
    // 真实翻页：第 2 页（末页），425 引用首屏的 402
    fireEvent.click(
      within(dialog).getByRole("button", { name: "展开更多回复" }),
    );
    await waitFor(() => {
      expect(calls.length).toBe(2);
    });
    expect(calls[1].after).toBe(421);
    await act(async () => {
      calls[1].resolve();
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(threadReplyList(dialog).querySelectorAll("li").length).toBe(40);
    });
    expect(
      within(threadReplyList(dialog)).getByText("回复 成员甲："),
    ).toBeInTheDocument();

    // 他人删除首屏的 402（跨页等量替换），并发表本地未知的 443；
    // 本地再发表 442：本地 41 条 = 服务端 41 条。
    serverReplies = withoutReply(serverReplies, 402);
    serverReplies = withReply(
      serverReplies,
      replyItem(443, { body: "他人发表的回复" }),
    );
    await publishReply(dialog, "本地发表的回复");
    await waitFor(() => {
      expect(calls.length).toBe(3);
    });
    expect(calls[2].after).toBe(421);
    await act(async () => {
      calls[2].resolve();
      await Promise.resolve();
    });

    // 刷新页的条目与总数都没暴露差异（422–441 逐条一致、41 = 41），
    // 只有尾页刷新仍返回后续游标才暴露差异 → 必须重建（替换语义）
    await waitFor(() => {
      expect(calls.length).toBe(4);
    });
    expect(calls[3].after).toBeNull();
    await act(async () => {
      calls[3].resolve();
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(threadReplyList(dialog).querySelectorAll("li").length).toBe(20);
    });
    // 旧回复 402 消失
    expect(
      threadReplyList(dialog).querySelector('li[data-comment-id="402"]'),
    ).toBeNull();

    // 继续展开：第 2 页带回 442（本地发表）与 425（replyTo 已清空）
    fireEvent.click(
      within(dialog).getByRole("button", { name: "展开更多回复" }),
    );
    await waitFor(() => {
      expect(calls.length).toBe(5);
    });
    expect(calls[4].after).toBe(422);
    await act(async () => {
      calls[4].resolve();
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(threadReplyList(dialog).querySelectorAll("li").length).toBe(40);
    });
    // 本地发表的 442 可见；指向已删除 402 的引用前缀消失，425 仍在列
    expect(
      threadReplyList(dialog).querySelector('li[data-comment-id="442"]'),
    ).not.toBeNull();
    expect(
      within(threadReplyList(dialog)).queryByText("回复 成员甲："),
    ).toBeNull();
    expect(
      threadReplyList(dialog).querySelector('li[data-comment-id="425"]'),
    ).not.toBeNull();

    // 再展开一次：他人发表的新回复 443（此前落在刷新页之外）此时可达
    fireEvent.click(
      within(dialog).getByRole("button", { name: "展开更多回复" }),
    );
    await waitFor(() => {
      expect(calls.length).toBe(6);
    });
    expect(calls[5].after).toBe(442);
    await act(async () => {
      calls[5].resolve();
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(threadReplyList(dialog).querySelectorAll("li").length).toBe(41);
    });
    expect(
      threadReplyList(dialog).querySelector('li[data-comment-id="443"]'),
    ).not.toBeNull();
    expect(
      within(dialog).queryByRole("button", { name: "展开更多回复" }),
    ).toBeNull();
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
    await act(async () => {
      calls[0].resolve();
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(threadReplyList(dialog).querySelectorAll("li").length).toBe(20);
    });

    // 第 2 页：422–441（游标 441）
    fireEvent.click(
      within(dialog).getByRole("button", { name: "展开更多回复" }),
    );
    await waitFor(() => {
      expect(calls.length).toBe(2);
    });
    expect(calls[1].after).toBe(421);
    await act(async () => {
      calls[1].resolve();
      await Promise.resolve();
    });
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
    await act(async () => {
      calls[2].resolve();
      await Promise.resolve();
    });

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
    await act(async () => {
      calls[3].resolve();
      await Promise.resolve();
    });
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
    await act(async () => {
      calls[4].resolve();
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(threadReplyList(dialog).querySelectorAll("li").length).toBe(40);
    });
    // 该页仍有后续游标：可以继续展开
    expect(
      within(dialog).getByRole("button", { name: "展开更多回复" }),
    ).toBeInTheDocument();
  });

  it("三页楼中楼遇到跨页等量替换（未知新回复落在摘要刷新页之外）：重建后中间页不跳过，新回复可达", async () => {
    const api = installApi();
    // 服务端快照：402–461 共 60 条（3 页 × 20 条）
    let serverReplies = replyRange(402, 461);
    const { calls, replies } = snapshotReplies(() => serverReplies);
    api.state.replies = replies;
    api.state.post = () => {
      const created = replyItem(462, { body: "本地发表的回复" });
      serverReplies = withReply(serverReplies, created);
      return jsonResponse(created, 201);
    };

    render(<NoteComments slug="cc-source-analysis" />);
    const dialog = await openThreadViaReply();

    // 三页全部装载：本地已到末页（60 条，游标停在第 3 页）
    await act(async () => {
      calls[0].resolve();
      await Promise.resolve();
    });
    fireEvent.click(
      within(dialog).getByRole("button", { name: "展开更多回复" }),
    );
    await waitFor(() => {
      expect(calls.length).toBe(2);
    });
    await act(async () => {
      calls[1].resolve();
      await Promise.resolve();
    });
    fireEvent.click(
      within(dialog).getByRole("button", { name: "展开更多回复" }),
    );
    await waitFor(() => {
      expect(calls.length).toBe(3);
    });
    expect(calls[2].after).toBe(441);
    await act(async () => {
      calls[2].resolve();
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(threadReplyList(dialog).querySelectorAll("li").length).toBe(60);
    });
    expect(
      within(dialog).queryByRole("button", { name: "展开更多回复" }),
    ).toBeNull();

    // 他人删除首屏的 402、另发表 463（本地未知）；本地再发表 462。
    // 本地 61 条 = 服务端 61 条：跨页等量替换。
    serverReplies = withoutReply(serverReplies, 402);
    serverReplies = withReply(
      serverReplies,
      replyItem(463, { body: "他人发表的回复" }),
    );
    await publishReply(dialog, "本地发表的回复");
    await waitFor(() => {
      expect(calls.length).toBe(4);
    });
    expect(calls[3].after).toBe(441);
    await act(async () => {
      calls[3].resolve();
      await Promise.resolve();
    });

    // 刷新页的条目与总数都没暴露差异（442–461 逐条一致、61 = 61），
    // 只有尾页刷新仍返回后续游标才暴露差异 → 必须重建
    await waitFor(() => {
      expect(calls.length).toBe(5);
    });
    expect(calls[4].after).toBeNull();
    await act(async () => {
      calls[4].resolve();
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(threadReplyList(dialog).querySelectorAll("li").length).toBe(20);
    });
    // 旧回复 402 消失
    expect(
      threadReplyList(dialog).querySelector('li[data-comment-id="402"]'),
    ).toBeNull();

    // 逐页展开：中间页不得跳过（422 → 442 → 462）
    fireEvent.click(
      within(dialog).getByRole("button", { name: "展开更多回复" }),
    );
    await waitFor(() => {
      expect(calls.length).toBe(6);
    });
    expect(calls[5].after).toBe(422);
    await act(async () => {
      calls[5].resolve();
      await Promise.resolve();
    });

    fireEvent.click(
      within(dialog).getByRole("button", { name: "展开更多回复" }),
    );
    await waitFor(() => {
      expect(calls.length).toBe(7);
    });
    expect(calls[6].after).toBe(442);
    await act(async () => {
      calls[6].resolve();
      await Promise.resolve();
    });

    fireEvent.click(
      within(dialog).getByRole("button", { name: "展开更多回复" }),
    );
    await waitFor(() => {
      expect(calls.length).toBe(8);
    });
    expect(calls[7].after).toBe(462);
    await act(async () => {
      calls[7].resolve();
      await Promise.resolve();
    });

    // 本地发表的 462 与他人发表的 463 都可达，末页不再有「展开更多回复」
    // （服务端共 61 条：403–461 与 462、463）
    await waitFor(() => {
      expect(threadReplyList(dialog).querySelectorAll("li").length).toBe(61);
    });
    expect(
      threadReplyList(dialog).querySelector('li[data-comment-id="462"]'),
    ).not.toBeNull();
    expect(
      threadReplyList(dialog).querySelector('li[data-comment-id="463"]'),
    ).not.toBeNull();
    expect(
      within(dialog).queryByRole("button", { name: "展开更多回复" }),
    ).toBeNull();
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
    await act(async () => {
      calls[0].resolve();
      await Promise.resolve();
    });
    // 第 2 页：422–441（游标 441），本地 40 条
    fireEvent.click(
      within(dialog).getByRole("button", { name: "展开更多回复" }),
    );
    await waitFor(() => {
      expect(calls.length).toBe(2);
    });
    await act(async () => {
      calls[1].resolve();
      await Promise.resolve();
    });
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
    fireEvent.click(
      within(dialog).getByRole("button", { name: "展开更多回复" }),
    );
    await waitFor(() => {
      expect(calls.length).toBe(4);
    });
    expect(calls[3].after).toBe(441);

    // 交付刷新：覆盖区间少了已被删除的 430 → 从第 1 页重建
    await act(async () => {
      calls[2].resolve();
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(calls.length).toBe(5);
    });
    expect(calls[4].after).toBeNull();

    // 第二次发表：重建的响应在写入落定前返回 → 重建被丢弃
    await publishReply(dialog, "第二次回复");
    await waitFor(() => {
      expect(api.postBodies).toHaveLength(2);
    });
    await act(async () => {
      calls[4].resolve();
      await Promise.resolve();
    });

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
    await act(async () => {
      calls[3].resolve();
      await Promise.resolve();
    });
    expect(calls.length).toBe(6);
    expect(
      api.repliesCalls.filter((url) => url.includes("after=441")).length,
    ).toBe(1);
    // 旧分页没有落地：列表仍是已装载的 40 条 + 两次乐观插入
    expect(threadReplyList(dialog).querySelectorAll("li").length).toBe(42);

    // 交付重建：列表被整份替换，游标换成新列表的游标 421
    await act(async () => {
      calls[5].resolve();
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(calls.length).toBe(7);
    });
    // 只用新游标补发一次
    expect(calls[6].after).toBe(421);
    expect(
      api.repliesCalls.filter((url) => url.includes("after=441")).length,
    ).toBe(1);
  });

  it("他人的新回复先于本地发表：跨页等量替换下旧条目与引用前缀消失，缺失的新回复可达", async () => {
    const api = installApi();
    const author = { kind: "member" as const, id: 7, displayName: "成员甲" };
    // 服务端快照：402–441 共 40 条；425 引用首屏的 402。
    let serverReplies = replyRange(402, 441).map((item) =>
      item.id === 425 ? { ...item, author, replyTo: { id: 402, author } } : item,
    );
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
    await act(async () => {
      calls[0].resolve();
      await Promise.resolve();
    });
    // 第 2 页（末页）：422–441，本地 40 条
    fireEvent.click(
      within(dialog).getByRole("button", { name: "展开更多回复" }),
    );
    await waitFor(() => {
      expect(calls.length).toBe(2);
    });
    expect(calls[1].after).toBe(421);
    await act(async () => {
      calls[1].resolve();
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(threadReplyList(dialog).querySelectorAll("li").length).toBe(40);
    });
    expect(
      within(threadReplyList(dialog)).getByText("回复 成员甲："),
    ).toBeInTheDocument();

    // 他人先删除 402、再发表 442：本地随后发表 500。
    // 此时计数（41 = 41）与最新回复（500）都与本地一致，
    // 只有末页刷新仍返回后续游标才暴露差异。
    serverReplies = withoutReply(serverReplies, 402);
    serverReplies = withReply(
      serverReplies,
      replyItem(442, { body: "他人发表的回复" }),
    );
    await publishReply(dialog, "本地发表的回复");
    await waitFor(() => {
      expect(calls.length).toBe(3);
    });
    expect(calls[2].after).toBe(421);

    // 末页刷新仍返回后续游标（441）：必须重建
    await act(async () => {
      calls[2].resolve();
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(calls.length).toBe(4);
    });
    expect(calls[3].after).toBeNull();
    await act(async () => {
      calls[3].resolve();
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(threadReplyList(dialog).querySelectorAll("li").length).toBe(20);
    });
    // 旧条目 402 消失，指向它的引用前缀一并清理
    expect(
      threadReplyList(dialog).querySelector('li[data-comment-id="402"]'),
    ).toBeNull();
    expect(
      within(threadReplyList(dialog)).queryByText("回复 成员甲："),
    ).toBeNull();

    // 逐页展开：缺失的新回复 442 可达
    fireEvent.click(
      within(dialog).getByRole("button", { name: "展开更多回复" }),
    );
    await waitFor(() => {
      expect(calls.length).toBe(5);
    });
    expect(calls[4].after).toBe(422);
    await act(async () => {
      calls[4].resolve();
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(threadReplyList(dialog).querySelectorAll("li").length).toBe(40);
    });
    expect(
      threadReplyList(dialog).querySelector('li[data-comment-id="442"]'),
    ).not.toBeNull();

    fireEvent.click(
      within(dialog).getByRole("button", { name: "展开更多回复" }),
    );
    await waitFor(() => {
      expect(calls.length).toBe(6);
    });
    expect(calls[5].after).toBe(442);
    await act(async () => {
      calls[5].resolve();
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(threadReplyList(dialog).querySelectorAll("li").length).toBe(41);
    });
    expect(
      threadReplyList(dialog).querySelector('li[data-comment-id="500"]'),
    ).not.toBeNull();
    expect(
      within(dialog).queryByRole("button", { name: "展开更多回复" }),
    ).toBeNull();
  });

  it("同一面板连续两次等量替换：第一次重建成功后权威证据再次确认不一致时仍会重建", async () => {
    const api = installApi();
    // 服务端快照：402–441 共 40 条
    let serverReplies = replyRange(402, 441);
    const { calls, replies } = snapshotReplies(() => serverReplies);
    api.state.replies = replies;
    let postCount = 0;
    api.state.post = (body) => {
      postCount += 1;
      if (postCount === 2) {
        // 第二次写入失败：失败后同样要用权威读取对账
        return jsonResponse({ code: "server_error", message: "服务异常。" }, 500);
      }
      const created = replyItem(500, { body: String(body.body ?? "") });
      serverReplies = withReply(serverReplies, created);
      return jsonResponse(created, 201);
    };

    render(<NoteComments slug="cc-source-analysis" />);
    const dialog = await openThreadViaReply();

    // 首屏：402–421（游标 421）
    await act(async () => {
      calls[0].resolve();
      await Promise.resolve();
    });
    // 第 2 页：422–441（游标 441），本地 40 条（已到末页）
    fireEvent.click(
      within(dialog).getByRole("button", { name: "展开更多回复" }),
    );
    await waitFor(() => {
      expect(calls.length).toBe(2);
    });
    expect(calls[1].after).toBe(421);
    await act(async () => {
      calls[1].resolve();
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(threadReplyList(dialog).querySelectorAll("li").length).toBe(40);
    });

    // 第一次等量替换：他人删除 440、另发表 442（总数不变，身份变了）
    serverReplies = withoutReply(serverReplies, 440);
    serverReplies = withReply(
      serverReplies,
      replyItem(442, { body: "他人发表的回复" }),
    );

    // 本地发表一条：结算刷新带回的覆盖区间少了 440 → 身份不一致 → 重建
    await publishReply(dialog, "本地发表的回复");
    await waitFor(() => {
      expect(calls.length).toBe(3);
    });
    expect(calls[2].after).toBe(421);
    await act(async () => {
      calls[2].resolve();
      await Promise.resolve();
    });

    // 第一次重建（不带 after）
    await waitFor(() => {
      expect(calls.length).toBe(4);
    });
    expect(calls[3].after).toBeNull();
    await act(async () => {
      calls[3].resolve();
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(threadReplyList(dialog).querySelectorAll("li").length).toBe(20);
    });
    // 重建用的是权威首屏：已被删除的 440 不得残留
    expect(
      threadReplyList(dialog).querySelector('li[data-comment-id="440"]'),
    ).toBeNull();

    // 第二次等量替换：他人删除首屏里的 415、另发表 443（总数仍不变）
    serverReplies = withoutReply(serverReplies, 415);
    serverReplies = withReply(
      serverReplies,
      replyItem(443, { body: "他人发表的回复" }),
    );

    // 第二次权威证据：一次失败写入后的权威读取（重建之后游标为空 → 不带 after）
    await publishReply(dialog, "失败的那次写入");
    await waitFor(() => {
      expect(api.postBodies).toHaveLength(2);
    });
    await waitFor(() => {
      expect(calls.length).toBe(5);
    });
    expect(calls[4].after).toBeNull();
    await act(async () => {
      calls[4].resolve();
      await Promise.resolve();
    });

    // 权威证据再次确认不一致：不得被「上次重建后的本地状态」否决
    await waitFor(() => {
      expect(calls.length).toBe(6);
    });
    expect(calls[5].after).toBeNull();
    await act(async () => {
      calls[5].resolve();
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(threadReplyList(dialog).querySelectorAll("li").length).toBe(20);
    });
    // 被第二次等量替换掉的 415 必须消失
    expect(
      threadReplyList(dialog).querySelector('li[data-comment-id="415"]'),
    ).toBeNull();
    expect(
      threadReplyList(dialog).querySelector('li[data-comment-id="402"]'),
    ).not.toBeNull();
    // 重建之后不再自我循环
    expect(calls.length).toBe(6);
  });

  it("恰好 20 条时发表第 21 条：刚发表的回复不会从面板消失", async () => {
    const api = installApi();
    // 服务端快照：402–421 共 20 条（正好填满一页）
    let serverReplies = replyRange(402, 421);
    const { calls, replies } = snapshotReplies(() => serverReplies);
    api.state.replies = replies;
    api.state.post = (body) => {
      const created = replyItem(500, { body: String(body.body ?? "") });
      serverReplies = withReply(serverReplies, created);
      return jsonResponse(created, 201);
    };

    render(<NoteComments slug="cc-source-analysis" />);
    const dialog = await openThreadViaReply();

    // 首屏：402–421 正好 20 条，服务端没有后续页（游标为空）
    await act(async () => {
      calls[0].resolve();
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(threadReplyList(dialog).querySelectorAll("li").length).toBe(20);
    });
    expect(within(dialog).getByText("相关回复共 20 条")).toBeInTheDocument();
    expect(
      within(dialog).queryByRole("button", { name: "展开更多回复" }),
    ).toBeNull();

    // 发表一条：服务端变成 21 条（刚发表的这条在下一页之外）
    await publishReply(dialog, "本地发表的回复");
    await waitFor(() => {
      expect(calls.length).toBe(2);
    });
    expect(calls[1].after).toBeNull();
    await act(async () => {
      calls[1].resolve();
      await Promise.resolve();
    });

    // 首屏刷新（不带游标）不得触发重建：权威总数与最新回复都已确认这条回复
    await waitFor(() => {
      expect(threadReplyList(dialog).querySelectorAll("li").length).toBe(21);
    });
    expect(
      threadReplyList(dialog).querySelector('li[data-comment-id="500"]'),
    ).not.toBeNull();
    expect(within(dialog).getByText("相关回复共 21 条")).toBeInTheDocument();
    // 不得多发一次重建 GET
    expect(calls.length).toBe(2);
  });

  it("本地删除已成功但服务端读模型仍返回该回复：替换列表后不得自我循环重建", async () => {
    const api = installApi();
    api.state.session = MEMBER_SESSION;
    const author = { kind: "member" as const, id: 7, displayName: "成员甲" };
    // 服务端快照：402–421 共 20 条（410 属于本人，可删）
    let serverReplies = replyRange(402, 421).map((item) =>
      item.id === 410 ? { ...item, author } : item,
    );
    const { calls, replies } = snapshotReplies(() => serverReplies);
    api.state.replies = replies;
    // 服务端读模型滞后：删除已被接受（204），读路径仍返回这条回复。
    // 这类不一致的夹具正是「刚替换过列表的响应不得再触发重建」要防住的场景。
    api.state.remove = () => new Response(null, { status: 204 });

    render(<NoteComments slug="cc-source-analysis" />);
    const dialog = await openThreadViaReply();

    // 首屏：402–421 正好 20 条（游标为空）
    await act(async () => {
      calls[0].resolve();
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(threadReplyList(dialog).querySelectorAll("li").length).toBe(20);
    });

    // 本地删除 410：条目与指向它的前缀立即清理
    const targetCard = (await within(dialog).findByText("回复正文-410")).closest(
      "li",
    )!;
    fireEvent.click(
      within(targetCard).getByRole("button", { name: "删除" }),
    );
    fireEvent.click(
      within(targetCard).getByRole("button", { name: "确认删除" }),
    );

    // 结算刷新（不带 after）返回的仍是含 410 的整楼响应：
    // 本地已删掉它，权威计数与本地条数因此对不上——但这份响应刚替换过列表，
    // 不得因此再发一次重建（否则会自我循环）。
    await waitFor(() => {
      expect(calls.length).toBe(2);
    });
    expect(calls[1].after).toBeNull();
    await act(async () => {
      calls[1].resolve();
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(threadReplyList(dialog).querySelectorAll("li").length).toBe(19);
    });
    expect(
      threadReplyList(dialog).querySelector('li[data-comment-id="410"]'),
    ).toBeNull();
    // 权威计数照旧生效
    expect(within(dialog).getByText("相关回复共 20 条")).toBeInTheDocument();
    // 不得触发重建
    expect(calls.length).toBe(2);
  });
});
