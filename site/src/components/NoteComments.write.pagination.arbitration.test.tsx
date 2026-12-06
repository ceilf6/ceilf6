/**
 * 札记评论楼中楼写入侧（S5）· 响应仲裁。
 *
 * 本文件只覆盖「哪一份响应有权写面板状态」这一条行为边界：
 * 迟到的旧响应、被取代的响应、跨游标的旧刷新都不得回退
 * 列表、根摘要、游标与发表目标。
 *
 * 服务端模型只有一套：每个用例用 `snapshotReplies` 提供「请求发出时捕获的服务端快照」，
 * 响应一律由该快照按后端分页契约派生（每页最多 20 条、只返回 pk > after、
 * 游标 = 本页最后一条 id、replyCount 与 latestReply 与条目同源）。
 */
import { describe, expect, it } from "vitest";
import { act, fireEvent, render, waitFor, within } from "@testing-library/react";
import { NoteComments } from "./NoteComments";
import {
  deliverReplyPage,
  expandMoreReplies,
  setupWritePaginationTestHooks,
} from "./noteCommentsWritePaginationSetup";
import {
  MEMBER_SESSION,
  deferred,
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

describe("札记评论楼中楼写入侧（S5）· 响应仲裁", () => {
  setupWritePaginationTestHooks();

  it("陈旧分页响应整包丢弃：引用已删除回复的条目不复活「回复 XXX：」前缀，游标以重发响应为准", async () => {
    const api = installApi();
    api.state.session = MEMBER_SESSION;
    const author = { kind: "member", id: 7, displayName: "成员甲" };
    // 服务端快照：402–423 共 22 条；423 引用首屏的 402（前缀「回复 成员甲：」）
    let serverReplies = replyRange(402, 423).map((item) =>
      item.id === 423
        ? { ...item, author, replyTo: { id: 402, author } }
        : item.id === 402
          ? { ...item, author }
          : item,
    );
    const { calls, replies } = snapshotReplies(() => serverReplies);
    api.state.replies = replies;
    // 本地删除 402：服务端同步删除，并把指向它的引用前缀一并清空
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
    await within(dialog).findByText("回复正文-402");

    // 展开更多回复：第 2 页请求在途（游标 421 = 首屏最后一条 id）
    fireEvent.click(within(dialog).getByRole("button", { name: "展开更多回复" }));
    await waitFor(() => {
      expect(calls.filter((call) => call.after === 421).length).toBe(1);
    });

    // 删除被回复的那条：写入结算使在途分页失效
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

    // 结算后只发出一次重发 GET（重发同一游标）
    await waitFor(() => {
      expect(calls.filter((call) => call.after === 421).length).toBe(2);
    });

    // 重发的分页先成功：423 在列，指向已删除回复的前缀已被服务端清空
    await act(async () => {
      calls[2].resolve();
      await Promise.resolve();
    });

    // 陈旧响应此刻到达：整包丢弃，不得让「回复 XXX：」前缀复活
    await act(async () => {
      calls[1].resolve();
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(within(dialog).getByText("回复正文-423")).toBeInTheDocument();
    });
    expect(within(dialog).queryByText("回复 成员甲：")).toBeNull();
    // 陈旧响应不得触发额外重发
    expect(calls.filter((call) => call.after === 421).length).toBe(2);
  });

  it("写入与分页交叉：POST 在途时先交付已含新回复的 GET，最终回复数恰为 N+1", async () => {
    const api = installApi();
    // 服务端已经记着这条回复（本次 POST 是重试）：GET 的响应里已有它
    let serverReplies = [replyItem(500, { body: "交叉回复" })];
    const { calls, replies } = snapshotReplies(() => serverReplies);
    api.state.replies = replies;
    const postDeferred = deferred<Response>();
    api.state.post = () => postDeferred.promise;

    render(<NoteComments slug="cc-source-analysis" />);
    const dialog = await openThreadViaReply();

    fireEvent.change(panelComposer(dialog), { target: { value: "交叉回复" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "发表回复" }));
    await waitFor(() => {
      expect(api.postBodies).toHaveLength(1);
    });

    // GET 在 POST 落定前到达：响应已含新回复（服务端已计数）
    await act(async () => {
      calls[0].resolve();
      await Promise.resolve();
    });

    // POST 落定
    await act(async () => {
      const reply = replyItem(500, { body: "交叉回复" });
      postDeferred.resolve(jsonResponse(reply, 201));
      await Promise.resolve();
    });

    // 结算重发的首屏（同一游标）成功：列表与摘要恢复
    await waitFor(() => {
      expect(calls.length).toBe(2);
    });
    await act(async () => {
      calls[1].resolve();
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(within(dialog).getByText("相关回复共 1 条")).toBeInTheDocument();
    });
    expect(within(dialog).getAllByText("交叉回复").length).toBe(1);
  });

  it("权威摘要刷新只覆盖 root、不写 nextAfter：游标不被重发响应改写", async () => {
    const api = installApi();
    // 服务端快照：402–461 共 60 条（3 页 × 20 条）
    let serverReplies = replyRange(402, 461);
    const { calls, replies } = snapshotReplies(() => serverReplies);
    api.state.replies = replies;
    api.state.post = () => {
      const created = replyItem(500, { body: "触发权威刷新" });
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

    // 展开一次：422–441（游标 441）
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

    // 本地已装载 40 条，游标停在 441（还没有到末页）

    await publishReply(dialog, "触发权威刷新");
    await waitFor(() => {
      expect(calls.length).toBe(3);
    });
    // 结算刷新沿用已装载的游标 421
    expect(calls[2].after).toBe(421);
    await act(async () => {
      calls[2].resolve();
      await Promise.resolve();
    });

    // 只覆盖 root：权威计数生效
    await waitFor(() => {
      expect(within(dialog).getByText("相关回复共 61 条")).toBeInTheDocument();
    });
    // 列表不被刷新改写：仍是 40 + 1 条，下一页的条目没有被并进来
    expect(threadReplyList(dialog).querySelectorAll("li").length).toBe(41);
    expect(
      threadReplyList(dialog).querySelector('li[data-comment-id="442"]'),
    ).toBeNull();

    // 游标不被重发响应改写：展开仍然按已装载的游标 441 请求
    fireEvent.click(
      within(dialog).getByRole("button", { name: "展开更多回复" }),
    );
    await waitFor(() => {
      expect(calls.length).toBe(4);
    });
    expect(calls[3].after).toBe(441);
  });

  it("同一轮里的旧刷新后到时不得覆盖较新的分页摘要", async () => {
    const api = installApi();
    // 服务端快照：402–422 共 21 条
    let serverReplies = replyRange(402, 422);
    const { calls, replies } = snapshotReplies(() => serverReplies);
    api.state.replies = replies;
    api.state.post = () => {
      const created = replyItem(500, { body: "同轮回复" });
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
      expect(within(dialog).getByText("相关回复共 21 条")).toBeInTheDocument();
    });

    // 发表 → 结算刷新（挂起）；这一份的快照此刻是 22 条
    await publishReply(dialog, "同轮回复");
    await waitFor(() => {
      expect(calls.length).toBe(2);
    });
    expect(calls[1].after).toBeNull();

    // 他人发表一条：服务端此时比挂起的刷新多一条
    serverReplies = withReply(
      serverReplies,
      replyItem(501, { body: "他人发表的回复" }),
    );

    // 展开更多回复：分页请求在途（同一写入序号）
    fireEvent.click(
      within(dialog).getByRole("button", { name: "展开更多回复" }),
    );
    await waitFor(() => {
      expect(calls.length).toBe(3);
    });
    expect(calls[2].after).toBe(421);

    // 分页响应先到：权威摘要 23 条
    await act(async () => {
      calls[2].resolve();
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(within(dialog).getByText("相关回复共 23 条")).toBeInTheDocument();
    });

    // 同一轮里更早发起的刷新后到：它冻结的是 22 条的快照，
    // 不得把摘要改回 22 条，也不得把较新的分页换回旧快照
    await act(async () => {
      calls[1].resolve();
      await Promise.resolve();
    });
    expect(within(dialog).getByText("相关回复共 23 条")).toBeInTheDocument();
    expect(
      within(threadReplyList(dialog)).getByText("他人发表的回复"),
    ).toBeInTheDocument();
  });

  it("跨游标晚到的旧刷新不得多发一次 GET，也不得把较新的分页整楼换回旧快照", async () => {
    const api = installApi();
    // 服务端快照：402–422 共 21 条
    let serverReplies = replyRange(402, 422);
    const { calls, replies } = snapshotReplies(() => serverReplies);
    api.state.replies = replies;
    api.state.post = () => {
      const created = replyItem(500 + api.postBodies.length, { body: "回复" });
      serverReplies = withReply(serverReplies, created);
      return jsonResponse(created, 201);
    };

    render(<NoteComments slug="cc-source-analysis" />);
    const dialog = await openThreadViaReply();

    // 首屏：402–421，游标 421（本页最后一条 id），服务端还有 422
    await act(async () => {
      calls[0].resolve();
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(within(dialog).getByText("相关回复共 21 条")).toBeInTheDocument();
    });

    // 第一次发表：结算在首屏游标上发起权威刷新（挂起）
    await publishReply(dialog, "第一次回复");
    await waitFor(() => {
      expect(calls.length).toBe(2);
    });
    expect(calls[1].after).toBeNull();

    // 他人发表一条：服务端此时比挂起的刷新多一条
    serverReplies = withReply(
      serverReplies,
      replyItem(600, { body: "他人发表的回复" }),
    );

    // 翻页成功：游标推进到 421，第 2 页含 422、已发表的 501 与他人的 600
    fireEvent.click(
      within(dialog).getByRole("button", { name: "展开更多回复" }),
    );
    await waitFor(() => {
      expect(calls.length).toBe(3);
    });
    expect(calls[2].after).toBe(421);
    await act(async () => {
      calls[2].resolve();
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(within(dialog).getByText("相关回复共 23 条")).toBeInTheDocument();
    });

    // 旧刷新晚到：它冻结的是 22 条的快照（请求发出时的服务端状态）。
    // 不得把较新的分页换回旧快照，也不得多发一次 GET。
    await act(async () => {
      calls[1].resolve();
      await Promise.resolve();
    });

    // 界面没有回退：计数仍是较新的 23 条，新回复仍在列
    expect(within(dialog).getByText("相关回复共 23 条")).toBeInTheDocument();
    expect(
      within(threadReplyList(dialog)).getByText("他人发表的回复"),
    ).toBeInTheDocument();
    expect(calls.length).toBe(3);

    // 第二次发表：结算在新游标上发起权威刷新
    await publishReply(dialog, "第二次回复");
    await waitFor(() => {
      expect(calls.length).toBe(4);
    });
    expect(calls[3].after).toBe(421);
    await act(async () => {
      calls[3].resolve();
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(within(dialog).getByText("相关回复共 24 条")).toBeInTheDocument();
    });

    expect(calls.length).toBe(4);
    expect(within(dialog).getByText("相关回复共 24 条")).toBeInTheDocument();
    // 回复 ID 不回退：较新的分页与三次回复都还在
    const ids = Array.from(
      threadReplyList(dialog).querySelectorAll("li[data-comment-id]"),
    ).map((el) => Number(el.getAttribute("data-comment-id")));
    expect(ids).toEqual([
      ...Array.from({ length: 21 }, (_, index) => 402 + index),
      501,
      502,
      600,
    ]);
    // 游标不回退：末页仍然没有「展开更多回复」
    expect(
      within(dialog).queryByRole("button", { name: "展开更多回复" }),
    ).toBeNull();
  });

  it("旧首屏请求晚到的 500 不把面板切回错误态", async () => {
    const api = installApi();
    let serverReplies: Record<string, unknown>[] = [];
    const { calls, replies } = snapshotReplies(() => serverReplies);
    api.state.replies = replies;
    api.state.post = () => {
      const created = replyItem(500, { body: "先发表" });
      serverReplies = withReply(serverReplies, created);
      return jsonResponse(created, 201);
    };

    render(<NoteComments slug="cc-source-analysis" />);
    const dialog = await openThreadViaReply();

    // 首屏在途时发表回复：结算重发的首屏先成功
    await publishReply(dialog, "先发表");
    await waitFor(() => {
      expect(calls.length).toBe(2);
    });
    await act(async () => {
      calls[1].resolve();
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(within(dialog).getByText("相关回复共 1 条")).toBeInTheDocument();
    });

    // 旧首屏随后返回 500：不得把面板切回错误态，也不得回退列表
    await act(async () => {
      calls[0].fail();
      await Promise.resolve();
    });
    expect(within(dialog).getByText("相关回复共 1 条")).toBeInTheDocument();
    expect(
      within(dialog).queryByText("回复暂时无法读取，请稍后重试。"),
    ).toBeNull();
    expect(threadReplyList(dialog).querySelectorAll("li").length).toBe(1);
  });

  it("旧分页请求晚到的 500 不提前解锁分页，也不写错误提示", async () => {
    const api = installApi();
    // 服务端快照：402–422 共 21 条
    let serverReplies = replyRange(402, 422);
    const { calls, replies } = snapshotReplies(() => serverReplies);
    api.state.replies = replies;
    api.state.post = () => {
      const created = replyItem(500, { body: "先发表" });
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
      expect(
        within(dialog).getByRole("button", { name: "展开更多回复" }),
      ).toBeInTheDocument();
    });

    // 展开更多回复：请求在途
    fireEvent.click(
      within(dialog).getByRole("button", { name: "展开更多回复" }),
    );
    await waitFor(() => {
      expect(calls.length).toBe(2);
    });
    expect(calls[1].after).toBe(421);

    // 发表回复：结算重发同一游标
    await publishReply(dialog, "先发表");
    await waitFor(() => {
      expect(calls.length).toBe(3);
    });
    expect(calls[2].after).toBe(421);

    // 旧分页请求返回 500：不得解锁分页、不得写错误提示
    await act(async () => {
      calls[1].fail();
      await Promise.resolve();
    });
    expect(
      within(dialog).getByRole("button", { name: "正在读取更多回复…" }),
    ).toBeInTheDocument();
    expect(
      within(dialog).queryByText("更多回复暂时无法读取，请重试。"),
    ).toBeNull();

    // 重发的分页成功：分页正常解锁
    await act(async () => {
      calls[2].resolve();
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(within(dialog).getByText("相关回复共 22 条")).toBeInTheDocument();
    });
  });

  it("旧首屏尚未返回时被替代：再次结算不得重发首屏，末页游标不回退", async () => {
    const api = installApi();
    // 服务端快照：402–422 共 21 条；每次发表加入一条
    let serverReplies = replyRange(402, 422);
    const { calls, replies } = snapshotReplies(() => serverReplies);
    api.state.replies = replies;
    api.state.post = () => {
      const created = replyItem(500 + api.postBodies.length, {
        body: "第 " + api.postBodies.length + " 次回复",
      });
      serverReplies = withReply(serverReplies, created);
      return jsonResponse(created, 201);
    };

    render(<NoteComments slug="cc-source-analysis" />);
    const dialog = await openThreadViaReply();

    // 第一次发表：结算重发的首屏（替代仍挂起的旧首屏）先成功
    await publishReply(dialog, "第一次回复");
    await waitFor(() => {
      expect(calls.length).toBe(2);
    });
    expect(calls[1].after).toBeNull();
    await act(async () => {
      calls[1].resolve();
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(
        within(dialog).getByRole("button", { name: "展开更多回复" }),
      ).toBeInTheDocument();
    });

    // 展开至末页：第 2 页含 422 与已发表的 501
    fireEvent.click(
      within(dialog).getByRole("button", { name: "展开更多回复" }),
    );
    await waitFor(() => {
      expect(calls.length).toBe(3);
    });
    expect(calls[2].after).toBe(421);
    await act(async () => {
      calls[2].resolve();
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(
        within(dialog).queryByRole("button", { name: "展开更多回复" }),
      ).toBeNull();
    });

    const firstPageCallsBefore = api.repliesCalls.filter(
      (url) => !url.includes("after="),
    ).length;

    // 第二次发表落定：旧首屏仍挂起，但不得被重发
    await publishReply(dialog, "第二次回复");
    await waitFor(() => {
      expect(api.postBodies).toHaveLength(2);
    });
    await waitFor(() => {
      expect(calls.length).toBe(4);
    });
    expect(calls[3].after).toBe(421);
    await act(async () => {
      calls[3].resolve();
      await Promise.resolve();
    });

    // 末页游标不回退：既不重发首屏分页，也不重新出现「展开更多回复」
    expect(
      api.repliesCalls.filter((url) => !url.includes("after=")).length,
    ).toBe(firstPageCallsBefore);
    expect(
      within(dialog).queryByRole("button", { name: "展开更多回复" }),
    ).toBeNull();
  });

  it("不同游标的旧 refresh 晚到不再追加一次 GET：本轮只由重发的 advance 写入摘要与游标", async () => {
    const api = installApi();
    // 服务端快照：402–422 共 21 条
    let serverReplies = replyRange(402, 422);
    const { calls, replies } = snapshotReplies(() => serverReplies);
    api.state.replies = replies;
    api.state.post = () => {
      const created = replyItem(500 + api.postBodies.length, {
        body: "第 " + api.postBodies.length + " 次发表",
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
    await waitFor(() => {
      expect(
        within(dialog).getByRole("button", { name: "展开更多回复" }),
      ).toBeInTheDocument();
    });

    // 第一次发表：结算刷新（首屏游标）在途
    await publishReply(dialog, "第一次发表");
    await waitFor(() => {
      expect(calls.length).toBe(2);
    });
    expect(calls[1].after).toBeNull();

    // 用户展开下一页：分页请求在途
    fireEvent.click(
      within(dialog).getByRole("button", { name: "展开更多回复" }),
    );
    await waitFor(() => {
      expect(calls.length).toBe(3);
    });
    expect(calls[2].after).toBe(421);

    // 第二次发表落定：本轮摘要刷新由分页 advance 接管
    await publishReply(dialog, "第二次发表");
    await waitFor(() => {
      expect(api.postBodies).toHaveLength(2);
    });
    await waitFor(() => {
      expect(calls.length).toBe(4);
    });
    expect(calls[3].after).toBe(421);

    // 旧的刷新响应晚到：已被接管作废，不得再追加一次 GET
    await act(async () => {
      calls[1].resolve();
      await Promise.resolve();
    });
    expect(calls.length).toBe(4);

    // 重发的 advance 写入摘要与游标
    await act(async () => {
      calls[3].resolve();
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(within(dialog).getByText("相关回复共 23 条")).toBeInTheDocument();
    });
    expect(
      within(dialog).queryByRole("button", { name: "展开更多回复" }),
    ).toBeNull();
  });

  it("跨游标的旧刷新返回 500：较新的分页成功后不出现错误提示", async () => {
    const api = installApi();
    // 服务端快照：402–422 共 21 条
    let serverReplies = replyRange(402, 422);
    const { calls, replies } = snapshotReplies(() => serverReplies);
    api.state.replies = replies;
    api.state.post = () => {
      const created = replyItem(500, { body: "同轮回复" });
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
      expect(within(dialog).getByText("相关回复共 21 条")).toBeInTheDocument();
    });

    // 发表 → 结算刷新（挂起）；随后展开更多回复（分页请求，另一游标）
    await publishReply(dialog, "同轮回复");
    await waitFor(() => {
      expect(calls.length).toBe(2);
    });
    fireEvent.click(
      within(dialog).getByRole("button", { name: "展开更多回复" }),
    );
    await waitFor(() => {
      expect(calls.length).toBe(3);
    });
    expect(calls[2].after).toBe(421);

    // 较新的分页先到：已到末页
    await act(async () => {
      calls[2].resolve();
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(within(dialog).getByText("相关回复共 22 条")).toBeInTheDocument();
    });

    // 同一轮里更早发起的刷新返回 500：不得再显示无法读取的提示。
    // refresh 失败走的是摘要错误分支（摘要提示 + 「重试读取摘要」），
    // 因此摘要提示与重试入口都必须不出现。
    await act(async () => {
      calls[1].fail();
      await Promise.resolve();
    });
    expect(
      within(dialog).queryByText("回复摘要暂时无法读取，请重试。"),
    ).toBeNull();
    expect(
      within(dialog).queryByRole("button", { name: "重试读取摘要" }),
    ).toBeNull();
    expect(
      within(dialog).queryByText("更多回复暂时无法读取，请重试。"),
    ).toBeNull();
    expect(within(dialog).getByText("相关回复共 22 条")).toBeInTheDocument();
  });

  it("跨游标的旧刷新在第二次写入期间返回并入队：权威分页成功后仍无额外 GET", async () => {
    const api = installApi();
    // 服务端快照：402–422 共 21 条
    let serverReplies = replyRange(402, 422);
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

    // 首屏：402–421（游标 421），服务端还有 422
    await act(async () => {
      calls[0].resolve();
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(within(dialog).getByText("相关回复共 21 条")).toBeInTheDocument();
    });

    // 第一次发表：结算刷新（挂起）
    await publishReply(dialog, "第一次回复");
    await waitFor(() => {
      expect(calls.length).toBe(2);
    });
    expect(calls[1].after).toBeNull();

    // 翻页在途（另一游标）
    fireEvent.click(
      within(dialog).getByRole("button", { name: "展开更多回复" }),
    );
    await waitFor(() => {
      expect(calls.length).toBe(3);
    });
    expect(calls[2].after).toBe(421);

    // 第二次发表：写入在途
    await publishReply(dialog, "第二次回复");
    await waitFor(() => {
      expect(api.postBodies).toHaveLength(2);
    });

    // 旧的刷新在第二次写入期间返回：进入待重发队列
    await act(async () => {
      calls[1].resolve();
      await Promise.resolve();
    });
    expect(calls.length).toBe(3);

    // 第二次写入落定：结算选中另一游标的 advance
    await act(async () => {
      const created = replyItem(501, { body: "第二次回复" });
      serverReplies = withReply(serverReplies, created);
      postDeferred.resolve(jsonResponse(created, 201));
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(calls.length).toBe(4);
    });
    expect(calls[3].after).toBe(421);

    // advance 成功后不得再多发一次 GET
    await act(async () => {
      calls[3].resolve();
      await Promise.resolve();
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(calls.length).toBe(4);
    // 旧刷新不得写入摘要，也不得显示任何读取错误
    expect(within(dialog).getByText("相关回复共 23 条")).toBeInTheDocument();
    expect(
      within(dialog).queryByText("回复摘要暂时无法读取，请重试。"),
    ).toBeNull();
    expect(
      within(dialog).queryByRole("button", { name: "重试读取摘要" }),
    ).toBeNull();
    expect(
      within(dialog).queryByText("更多回复暂时无法读取，请重试。"),
    ).toBeNull();
  });

  it("迟到的整楼刷新不得回退较新的分页：回复 ID、发表目标与游标都不回退", async () => {
    const api = installApi();
    // 服务端快照：402–422 共 21 条
    let serverReplies = replyRange(402, 422);
    const { calls, replies } = snapshotReplies(() => serverReplies);
    api.state.replies = replies;
    api.state.post = () => {
      const created = replyItem(500, { body: "新回复" });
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

    // 发表一条回复：结算在首屏游标上发起权威刷新（挂起）
    await publishReply(dialog, "新回复");
    await waitFor(() => {
      expect(calls.length).toBe(2);
    });
    expect(calls[1].after).toBeNull();

    // 他人发表一条：服务端此时比挂起的刷新多一条
    serverReplies = withReply(
      serverReplies,
      replyItem(600, { body: "他人发表的回复" }),
    );

    // 展开到末页：422 与已发表的 500
    fireEvent.click(
      within(dialog).getByRole("button", { name: "展开更多回复" }),
    );
    await waitFor(() => {
      expect(calls.length).toBe(3);
    });
    expect(calls[2].after).toBe(421);
    await act(async () => {
      calls[2].resolve();
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(threadReplyList(dialog).querySelectorAll("li").length).toBe(23);
    });

    // 选中新页里的回复作为发表目标
    const targetCard = await waitFor(() => {
      const card = threadReplyList(dialog).querySelector(
        'li[data-comment-id="500"]',
      );
      if (!card) throw new Error("未找到新页里的回复 500");
      return card as HTMLElement;
    });
    fireEvent.click(
      within(targetCard).getByRole("button", { name: "回复 访客丙" }),
    );
    expect(within(dialog).getByText("回复 访客丙")).toBeInTheDocument();

    // 迟到的整楼刷新到达：它冻结的是发表前的快照（22 条）
    await act(async () => {
      calls[1].resolve();
      await Promise.resolve();
    });

    // 回复 ID 不回退：较新的分页与已发表的回复都还在
    const ids = Array.from(
      threadReplyList(dialog).querySelectorAll("li[data-comment-id]"),
    ).map((el) => Number(el.getAttribute("data-comment-id")));
    expect(ids).toEqual([
      ...Array.from({ length: 21 }, (_, index) => 402 + index),
      500,
      600,
    ]);
    // 游标不回退：仍然停在末页
    expect(
      within(dialog).queryByRole("button", { name: "展开更多回复" }),
    ).toBeNull();
    // 发表目标不被复位，也不误报「已被删除」
    expect(within(dialog).getByText("回复 访客丙")).toBeInTheDocument();
    expect(
      within(dialog).queryByText(
        "被回复的评论已被删除，已改为回复主评论，请再次确认发表。",
      ),
    ).toBeNull();
    // 不得追加重建 GET
    expect(calls.length).toBe(3);
  });

  it("旧末页整包丢弃：更新的首屏摘要先生效后，迟到的尾页不并入条目也不关掉分页入口", async () => {
    const api = installApi();
    const author = { kind: "member" as const, id: 7, displayName: "成员甲" };
    // 服务端快照：402–441 共 40 条；441 引用 440（尾页里的「回复 成员甲：」前缀）
    let serverReplies = replyRange(402, 441).map((item) =>
      item.id === 441 ? { ...item, replyTo: { id: 440, author } } : item,
    );
    const { calls, replies } = snapshotReplies(() => serverReplies);
    api.state.replies = replies;
    // 本机这次发表失败：服务端没有新回复，结算照常发生（权威刷新照发）
    api.state.post = () =>
      jsonResponse({ code: "server_error", message: "服务异常。" }, 500);

    render(<NoteComments slug="cc-source-analysis" />);
    const dialog = await openThreadViaReply();

    // 首屏：402–421（游标 421）
    await act(async () => {
      calls[0].resolve();
      await Promise.resolve();
    });
    await within(dialog).findByText("回复正文-402");

    // 写入落定：结算刷新（首屏游标）也失败，面板给出「重试读取摘要」入口
    await publishReply(dialog, "本地发表的回复");
    await waitFor(() => {
      expect(calls.length).toBe(2);
    });
    expect(calls[1].after).toBeNull();
    await act(async () => {
      calls[1].fail();
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(
        within(dialog).getByRole("button", { name: "重试读取摘要" }),
      ).toBeInTheDocument();
    });

    // 展开更多回复：尾页请求在途（游标 421），它冻结的是删除发生前的快照
    const tailPage = await expandMoreReplies(dialog, calls, 421);

    // 期间他人删除只在尾页出现的 440，并补发一条新回复 600
    serverReplies = withoutReply(serverReplies, 440);
    serverReplies = withReply(
      serverReplies,
      replyItem(600, { body: "他人发表的回复" }),
    );

    // 「重试读取摘要」是更晚发起的读取：它先返回并应用
    fireEvent.click(
      within(dialog).getByRole("button", { name: "重试读取摘要" }),
    );
    await waitFor(() => {
      expect(calls.length).toBe(4);
    });
    expect(calls[3].after).toBeNull();
    await deliverReplyPage(calls[3]);

    // 旧尾页此刻才到：已被更新的读取取代，整包丢弃
    await deliverReplyPage(tailPage);

    // 按原游标重读一次：由新的读取决定末页
    await waitFor(() => {
      expect(calls.length).toBe(5);
    });
    expect(calls[4].after).toBe(421);
    await deliverReplyPage(calls[4]);

    await waitFor(() => {
      expect(threadReplyList(dialog).querySelectorAll("li").length).toBe(40);
    });
    // 最终回复 ID：已被删除的 440 不得残留（旧尾页整包丢弃，而不是合并进来），
    // 漏掉的他人新回复 600 靠重读落地
    const ids = Array.from(
      threadReplyList(dialog).querySelectorAll("li[data-comment-id]"),
    ).map((el) => Number(el.getAttribute("data-comment-id")));
    expect(ids).toEqual([
      ...Array.from({ length: 38 }, (_, index) => 402 + index),
      441,
      600,
    ]);
    // 指向 440 的「回复 XXX：」前缀不得复活
    expect(
      within(threadReplyList(dialog)).queryByText("回复 成员甲："),
    ).toBeNull();
    // 末页判定由重读决定：列表完整，分页入口关闭
    expect(
      within(dialog).queryByRole("button", { name: "展开更多回复" }),
    ).toBeNull();
    expect(within(dialog).getByText("相关回复共 40 条")).toBeInTheDocument();
  });

  it("旧中间页同样整包丢弃：更新摘要先生效后，含后续游标的旧页不写入已删回复、引用前缀与旧游标", async () => {
    const api = installApi();
    const author = { kind: "member" as const, id: 7, displayName: "成员甲" };
    // 服务端快照：402–450 共 49 条（3 页）；第 2 页里的 423 引用同页 422
    let serverReplies = replyRange(402, 450).map((item) =>
      item.id === 423 ? { ...item, replyTo: { id: 422, author } } : item,
    );
    const { calls, replies } = snapshotReplies(() => serverReplies);
    api.state.replies = replies;
    api.state.post = () =>
      jsonResponse({ code: "server_error", message: "服务异常。" }, 500);

    render(<NoteComments slug="cc-source-analysis" />);
    const dialog = await openThreadViaReply();
    await deliverReplyPage(calls[0]);
    await within(dialog).findByText("回复正文-402");

    // 发表失败 → 结算刷新失败 → 出现「重试读取摘要」
    await publishReply(dialog, "触发摘要失败");
    await waitFor(() => expect(calls).toHaveLength(2));
    await act(async () => {
      calls[1].fail();
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(
        within(dialog).getByRole("button", { name: "重试读取摘要" }),
      ).toBeInTheDocument();
    });

    // 展开第 2 页（中间页，游标 421，返回 422–441 且仍有 nextAfter=441）
    const middlePage = await expandMoreReplies(dialog, calls, 421);

    // 他人删除第 2 页首条 422（总回复数变为 48，且 423 的引用前缀清空）
    serverReplies = withoutReply(serverReplies, 422);

    // 更晚发起的摘要重试（calls[3], after=null）先落地：总数更新为 48
    fireEvent.click(within(dialog).getByRole("button", { name: "重试读取摘要" }));
    await waitFor(() => expect(calls).toHaveLength(4));
    await deliverReplyPage(calls[3]);
    await waitFor(() => {
      expect(within(dialog).getByText("相关回复共 48 条")).toBeInTheDocument();
    });

    // 交付被取代的旧中间页（calls[2], 含 422、指向 422 的前缀与 nextAfter=441）：
    // 必须整包丢弃，不得写入 422、旧前缀或推进游标，并按原游标 421 去重补读一次
    await deliverReplyPage(middlePage);
    expect(
      threadReplyList(dialog).querySelector('li[data-comment-id="422"]'),
    ).toBeNull();
    expect(within(threadReplyList(dialog)).queryByText("回复 成员甲：")).toBeNull();
    expect(threadReplyList(dialog).querySelectorAll("li").length).toBe(20);

    await waitFor(() => expect(calls).toHaveLength(5));
    expect(calls[4].after).toBe(421);
    await deliverReplyPage(calls[4]);

    // 补读落地：第 2 页（423–442）合并成功，已删的 422 与旧前缀从未出现
    await waitFor(() => {
      expect(threadReplyList(dialog).querySelectorAll("li").length).toBe(40);
    });
    expect(
      threadReplyList(dialog).querySelector('li[data-comment-id="422"]'),
    ).toBeNull();
    expect(within(threadReplyList(dialog)).queryByText("回复 成员甲：")).toBeNull();
    expect(
      threadReplyList(dialog).querySelector('li[data-comment-id="442"]'),
    ).not.toBeNull();
  });
});
