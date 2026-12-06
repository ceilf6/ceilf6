/**
 * 札记评论楼中楼写入侧（S5）· 写入重发。
 *
 * 本文件只覆盖「写入落定后这一轮权威读取怎么发」这一条行为边界：
 * 结算刷新、待重发队列、失败重试、手动重试入口。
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
  findCard,
  installApi,
  jsonResponse,
  openThreadViaReply,
  publishReply,
  replyItem,
  replyPageView,
  replyRange,
  snapshotReplies,
  threadReplyList,
  withReply,
  withoutReply,
} from "./noteCommentsWriteTestKit";

describe("札记评论楼中楼写入侧（S5）· 写入重发", () => {
  setupWritePaginationTestHooks();

  it("刷新被第二次写入打断后再重发：被丢弃的刷新重新发出并只覆盖 root", async () => {
    const api = installApi();
    api.state.session = MEMBER_SESSION;
    const author = { kind: "member", id: 7, displayName: "成员甲" };
    // 服务端快照：402–422 共 21 条（402 属于本人，可删除）
    let serverReplies = replyRange(402, 422).map((item) =>
      item.id === 402 ? { ...item, author } : item,
    );
    const { calls, replies } = snapshotReplies(() => serverReplies);
    api.state.replies = replies;
    const deleteDeferred = deferred<Response>();
    const postDeferred = deferred<Response>();
    api.state.remove = () => deleteDeferred.promise;
    api.state.post = () => postDeferred.promise;

    render(<NoteComments slug="cc-source-analysis" />);
    const dialog = await openThreadViaReply();

    // 首屏：402–421（游标 421）
    await act(async () => {
      calls[0].resolve();
      await Promise.resolve();
    });
    await within(dialog).findByText("回复正文-402");

    // 删除与发表同时在途
    const replyCard = (
      await within(dialog).findByText("回复正文-402")
    ).closest("li")!;
    fireEvent.click(within(replyCard).getByRole("button", { name: "删除" }));
    fireEvent.click(
      within(replyCard).getByRole("button", { name: "确认删除" }),
    );
    await publishReply(dialog, "第二次写入");
    await waitFor(() => {
      expect(api.postBodies).toHaveLength(1);
    });

    // 第一次写入落定：面板发起权威刷新（响应挂起）
    await act(async () => {
      serverReplies = withoutReply(serverReplies, 402);
      deleteDeferred.resolve(new Response(null, { status: 204 }));
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(calls.length).toBe(2);
    });
    expect(calls[1].after).toBeNull();

    // 第二次写入落定：第一次刷新被打断，本轮重新发出一次权威刷新
    await act(async () => {
      const created = replyItem(500, { body: "第二次写入" });
      serverReplies = withReply(serverReplies, created);
      postDeferred.resolve(jsonResponse(created, 201));
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(calls.length).toBe(3);
    });

    // 被丢弃的刷新响应到达：整包丢弃，不得写入任何面板状态
    await act(async () => {
      calls[1].resolve();
      await Promise.resolve();
    });
    expect(calls.length).toBe(3);

    // 重发的刷新只覆盖 root，不写 nextAfter
    await act(async () => {
      calls[2].resolve();
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(within(dialog).getByText("相关回复共 21 条")).toBeInTheDocument();
    });
    // 刷新带回的 nextAfter（422）不得改写游标：展开仍然按 421 请求
    expect(api.repliesCalls.some((url) => url.includes("after=422"))).toBe(
      false,
    );
    fireEvent.click(
      within(dialog).getByRole("button", { name: "展开更多回复" }),
    );
    await waitFor(() => {
      expect(api.repliesCalls.some((url) => url.includes("after=421"))).toBe(
        true,
      );
    });
    expect(api.repliesCalls.some((url) => url.includes("after=422"))).toBe(
      false,
    );
  });

  it("写入失败后待重发的分页仍能继续：失败结算后重发同一游标并合并条目", async () => {
    const api = installApi();
    // 服务端快照：402–441 共 40 条
    let serverReplies = replyRange(402, 441);
    const { calls, replies } = snapshotReplies(() => serverReplies);
    api.state.replies = replies;
    api.state.post = () =>
      Promise.resolve(
        jsonResponse({ code: "server_error", message: "服务异常。" }, 500),
      );

    render(<NoteComments slug="cc-source-analysis" />);
    const dialog = await openThreadViaReply();

    // 首屏：402–421（游标 421）
    await act(async () => {
      calls[0].resolve();
      await Promise.resolve();
    });
    await within(dialog).findByText("回复正文-402");

    // 展开更多回复（响应挂起），同时发表失败
    fireEvent.click(
      within(dialog).getByRole("button", { name: "展开更多回复" }),
    );
    await waitFor(() => {
      expect(calls.filter((call) => call.after === 421).length).toBe(1);
    });
    await publishReply(dialog, "会失败的回复");
    await waitFor(() => {
      expect(within(dialog).getByText("服务异常。")).toBeInTheDocument();
    });

    // 失败结算后待重发的分页继续：同一游标被重发并合并
    await waitFor(() => {
      expect(calls.filter((call) => call.after === 421).length).toBe(2);
    });
    await act(async () => {
      calls[2].resolve();
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(within(dialog).getByText("回复正文-441")).toBeInTheDocument();
    });
    expect(threadReplyList(dialog).querySelectorAll("li").length).toBe(40);
    expect(within(dialog).getByText("相关回复共 40 条")).toBeInTheDocument();
  });

  it("发表第 41 条回复后再展开 21–40：按真实三页响应逐页推进，已发表条目不重复", async () => {
    const api = installApi();
    // 服务端快照：回复 402–441；第 41 条在测试里的发表动作落定后加入快照。
    // 分页、replyCount 与 latestReply 全部由同一份快照派生（后端分页契约）。
    let serverReplies = replyRange(402, 441);
    const { calls, replies } = snapshotReplies(() => serverReplies);
    api.state.replies = replies;
    api.state.post = () => {
      const created = replyItem(501, { body: "第 41 条回复" });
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

    // 先发表第 41 条
    await publishReply(dialog, "第 41 条回复");
    await waitFor(() => {
      expect(within(dialog).getByText("第 41 条回复")).toBeInTheDocument();
    });
    await waitFor(() => {
      expect(calls.length).toBe(2);
    });
    await act(async () => {
      calls[1].resolve();
      await Promise.resolve();
    });

    // 再展开 21–40：第 2 页只有 20 条，游标指向第 40 条（第 41 条在下一页）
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
      expect(within(dialog).getByText("回复正文-441")).toBeInTheDocument();
    });
    expect(
      within(dialog).getByRole("button", { name: "展开更多回复" }),
    ).toBeInTheDocument();

    // 再展开第 3 页：第 41 条所在页，游标到末页
    fireEvent.click(
      within(dialog).getByRole("button", { name: "展开更多回复" }),
    );
    await waitFor(() => {
      expect(calls.length).toBe(4);
    });
    expect(calls[3].after).toBe(441);
    await act(async () => {
      calls[3].resolve();
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(
        within(dialog).queryByRole("button", { name: "展开更多回复" }),
      ).toBeNull();
    });

    // 逐页断言请求游标：首屏（无游标）、结算刷新（无游标）、第 2 页 421、第 3 页 441
    expect(calls.map((call) => call.after)).toEqual([null, null, 421, 441]);
    // 每页最多 20 条（第 3 页只有已发表的那一条）
    const pageSizes = calls.map((call) =>
      replyPageView(call.snapshot, call.after).items.length,
    );
    expect(pageSizes.every((size) => size <= 20)).toBe(true);
    expect(pageSizes).toEqual([20, 20, 20, 1]);

    const ids = Array.from(
      threadReplyList(dialog).querySelectorAll("li[data-comment-id]"),
    ).map((el) => Number(el.getAttribute("data-comment-id")));
    expect(ids).toHaveLength(41);
    expect(ids).toEqual([...ids].sort((a, b) => a - b));
    expect(ids.slice(0, 40)).toEqual(
      Array.from({ length: 40 }, (_, i) => 402 + i),
    );
    expect(ids[40]).toBe(501);
    // 已乐观插入的第 41 条不得在第 3 页重复出现
    expect(
      threadReplyList(dialog).querySelectorAll('li[data-comment-id="501"]'),
    ).toHaveLength(1);
    // 摘要与权威回复数一致
    expect(within(dialog).getByText("相关回复共 41 条")).toBeInTheDocument();
  });

  it("首屏 GET 在写入落定前失败：落定后只重发一次首屏，列表恢复且新回复可见", async () => {
    const api = installApi();
    let serverReplies: Record<string, unknown>[] = [];
    const { calls, replies } = snapshotReplies(() => serverReplies);
    api.state.replies = replies;
    const postDeferred = deferred<Response>();
    api.state.post = () => postDeferred.promise;

    render(<NoteComments slug="cc-source-analysis" />);
    const dialog = await openThreadViaReply();
    await waitFor(() => {
      expect(calls.length).toBe(1);
    });

    // 首屏尚未返回时发表：写入在途
    await publishReply(dialog, "先发表的回复");
    await waitFor(() => {
      expect(api.postBodies).toHaveLength(1);
    });

    // 首屏 GET 此时返回 500：写入期间不得写错误态
    await act(async () => {
      calls[0].fail();
      await Promise.resolve();
    });
    expect(
      within(dialog).queryByText("回复暂时无法读取，请稍后重试。"),
    ).toBeNull();

    // 写入落定：结算重发首屏（只重发一次）
    await act(async () => {
      const created = replyItem(500, { body: "先发表的回复" });
      serverReplies = withReply(serverReplies, created);
      postDeferred.resolve(jsonResponse(created, 201));
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(calls.length).toBe(2);
    });
    expect(calls[1].after).toBeNull();

    // 重发的首屏返回：列表恢复且新回复可见
    await act(async () => {
      calls[1].resolve();
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(within(dialog).getByText("相关回复共 1 条")).toBeInTheDocument();
    });
    expect(within(dialog).getByText("先发表的回复")).toBeInTheDocument();
    expect(
      within(dialog).queryByText("回复暂时无法读取，请稍后重试。"),
    ).toBeNull();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(calls.length).toBe(2);
  });

  it("首屏 500 先于用户提交：结算按首屏类型重发一次，错误态消失且新回复可见", async () => {
    const api = installApi();
    let serverReplies: Record<string, unknown>[] = [];
    const { calls, replies } = snapshotReplies(() => serverReplies);
    api.state.replies = replies;
    api.state.post = () => {
      const created = replyItem(501, { body: "首屏失败后发表的回复" });
      serverReplies = withReply(serverReplies, created);
      return jsonResponse(created, 201);
    };

    render(<NoteComments slug="cc-source-analysis" />);
    const dialog = await openThreadViaReply();
    await waitFor(() => {
      expect(calls.length).toBe(1);
    });

    // 首屏 500 先于用户提交：面板已进入错误态（首屏尚未成功装载过列表）
    await act(async () => {
      calls[0].fail();
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(
        within(dialog).getByText("回复暂时无法读取，请稍后重试。"),
      ).toBeInTheDocument();
    });

    // 错误态下仍可发表
    await publishReply(dialog, "首屏失败后发表的回复");
    await waitFor(() => {
      expect(api.postBodies).toHaveLength(1);
    });

    // 结算只发一次权威读取：首屏尚未成功过，必须重新装载列表而不是只刷新摘要
    await waitFor(() => {
      expect(calls.length).toBe(2);
    });
    expect(calls[1].after).toBeNull();

    // 重发的首屏返回：错误态消失，新回复可见
    await act(async () => {
      calls[1].resolve();
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(within(dialog).getByText("相关回复共 1 条")).toBeInTheDocument();
    });
    expect(
      within(dialog).queryByText("回复暂时无法读取，请稍后重试。"),
    ).toBeNull();
    expect(within(dialog).getByText("首屏失败后发表的回复")).toBeInTheDocument();

    // 只发一次结算 GET
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(calls.length).toBe(2);
  });

  it("末页结算后的摘要读取失败：给出重试入口，权威读取成功后提示消失", async () => {
    const api = installApi();
    let serverReplies: Record<string, unknown>[] = [];
    const { calls, replies } = snapshotReplies(() => serverReplies);
    api.state.replies = replies;
    api.state.post = () => {
      const created = replyItem(501, { body: "摘要读取失败的回复" });
      serverReplies = withReply(serverReplies, created);
      return jsonResponse(created, 201);
    };

    render(<NoteComments slug="cc-source-analysis" />);
    const dialog = await openThreadViaReply();
    await act(async () => {
      calls[0].resolve();
      await Promise.resolve();
    });

    // 发表后结算的摘要读取返回 500
    await publishReply(dialog, "摘要读取失败的回复");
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
        within(dialog).getByText("回复摘要暂时无法读取，请重试。"),
      ).toBeInTheDocument();
    });
    // 末页没有翻页按钮：摘要失败必须有自己的重试入口
    expect(
      within(dialog).queryByRole("button", { name: "展开更多回复" }),
    ).toBeNull();

    // 重试成功：错误提示消失
    fireEvent.click(
      within(dialog).getByRole("button", { name: "重试读取摘要" }),
    );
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
        within(dialog).queryByText("回复摘要暂时无法读取，请重试。"),
      ).toBeNull();
    });
    expect(within(dialog).getByText("相关回复共 1 条")).toBeInTheDocument();
  });

  it("结算摘要刷新失败后原样重试：直接请求同一游标，不重读首屏也不多发一次读取", async () => {
    const api = installApi();
    // 服务端快照：1–40 共 40 条（正好两页）
    let serverReplies = replyRange(1, 40);
    const { calls, replies } = snapshotReplies(() => serverReplies);
    api.state.replies = replies;
    api.state.post = () => {
      const created = replyItem(41, { body: "本机发表的回复" });
      serverReplies = withReply(serverReplies, created);
      return jsonResponse(created, 201);
    };

    render(<NoteComments slug="cc-source-analysis" />);
    const dialog = await openThreadViaReply();

    // 首屏：1–20（游标 20）
    await deliverReplyPage(calls[0]);
    await waitFor(() => {
      expect(threadReplyList(dialog).querySelectorAll("li").length).toBe(20);
    });
    // 第 2 页：21–40，本地 40 条，已到末页
    const page1 = await expandMoreReplies(dialog, calls, 20);
    await deliverReplyPage(page1);
    await waitFor(() => {
      expect(threadReplyList(dialog).querySelectorAll("li").length).toBe(40);
    });

    // 发表第 41 条：结算按已装载的位置发一次摘要刷新（游标沿用第 2 页的 20）
    await publishReply(dialog, "本机发表的回复");
    await waitFor(() => {
      expect(calls.length).toBe(3);
    });
    expect(calls[2].after).toBe(20);

    // 这次摘要刷新返回 500：末页没有翻页按钮，必须给出摘要重试入口
    await act(async () => {
      calls[2].fail();
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(
        within(dialog).getByText("回复摘要暂时无法读取，请重试。"),
      ).toBeInTheDocument();
    });

    // 重试必须原样重发这次失败的请求：直接请求 after=20
    fireEvent.click(
      within(dialog).getByRole("button", { name: "重试读取摘要" }),
    );
    await waitFor(() => {
      expect(calls.length).toBe(4);
    });
    expect(calls[3].after).toBe(20);
    // 不得先重读无游标首屏
    expect(calls.slice(3).every((call) => call.after !== null)).toBe(true);
    await deliverReplyPage(calls[3]);

    // 权威读取成功后提示消失：列表与摘要都与服务端一致
    await waitFor(() => {
      expect(
        within(dialog).queryByText("回复摘要暂时无法读取，请重试。"),
      ).toBeNull();
    });
    expect(threadReplyList(dialog).querySelectorAll("li").length).toBe(41);
    expect(within(dialog).getByText("相关回复共 41 条")).toBeInTheDocument();
    // 重试成功后不得再重发同一游标的读取：尾页刷新（游标 20）返回后续游标（40）时，
    // 只多出一次 after=40 的尾页核对读
    await waitFor(() => {
      expect(calls.length).toBe(5);
    });
    expect(calls[4].after).toBe(40);
    // 游标 20 一共只被读过三次：末页翻页、失败的结算刷新、原样重试
    expect(
      api.repliesCalls.filter((url) => /\?after=20$/.test(url)).length,
    ).toBe(3);
    await deliverReplyPage(calls[4]);
    // 核对读不写摘要、也不触发重建
    expect(calls.length).toBe(5);
    expect(within(dialog).getByText("相关回复共 41 条")).toBeInTheDocument();
    expect(threadReplyList(dialog).querySelectorAll("li").length).toBe(41);
  });

  it("尾页核对读失败后出现重试入口：点击原样重发同一游标的核对读，成功核对不触发重建", async () => {
    const api = installApi();
    // 服务端快照：1–20 共 20 条（正好一页，首屏没有后续页）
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

    // 首屏：1–20 正好一页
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

    // 第二条：区间外变成两条 → 按权威区间上界读一次尾页核对（游标 20）
    await publishReply(dialog, "本机发表的第二条");
    await waitFor(() => {
      expect(calls.length).toBe(3);
    });
    expect(calls[2].after).toBeNull();
    await deliverReplyPage(calls[2]);
    await waitFor(() => {
      expect(calls.length).toBe(4);
    });
    expect(calls[3].after).toBe(20);

    // 尾页核对读失败：它是已加载尾部唯一的补救手段，必须留下重试入口
    await act(async () => {
      calls[3].fail();
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(
        within(dialog).getByText("回复摘要暂时无法读取，请重试。"),
      ).toBeInTheDocument();
    });
    expect(
      within(dialog).getByRole("button", { name: "重试读取摘要" }),
    ).toBeInTheDocument();
    // 失败不补发任何读取
    expect(calls.length).toBe(4);
    // 本地列表不受影响
    expect(threadReplyList(dialog).querySelectorAll("li").length).toBe(22);

    // 点击重试：原样重发同一游标的核对读（既不是摘要刷新，也不是重建）
    fireEvent.click(
      within(dialog).getByRole("button", { name: "重试读取摘要" }),
    );
    await waitFor(() => {
      expect(calls.length).toBe(5);
    });
    expect(calls[4].after).toBe(20);
    await deliverReplyPage(calls[4]);

    // 重试成功后提示消失；核对读不写摘要，摘要仍是权威读带回来的值
    expect(
      within(dialog).queryByText("回复摘要暂时无法读取，请重试。"),
    ).toBeNull();
    expect(within(dialog).getByText("相关回复共 22 条")).toBeInTheDocument();
    // 核对成功后不得触发重建
    expect(calls.length).toBe(5);
    expect(threadReplyList(dialog).querySelectorAll("li").length).toBe(22);
  });

  it("删除已被他人删除的回复（404）：不乐观减计数，权威刷新挂起时计数仍正确", async () => {
    const api = installApi();
    api.state.session = MEMBER_SESSION;
    const author = { kind: "member", id: 7, displayName: "成员甲" };
    // 服务端快照：402–442 共 41 条（402 属于本人）
    let serverReplies = replyRange(402, 442).map((item) =>
      item.id === 402 ? { ...item, author } : item,
    );
    const { calls, replies } = snapshotReplies(() => serverReplies);
    api.state.replies = replies;
    // A 已被他人删除：服务端对删除请求回 404
    api.state.remove = () =>
      jsonResponse(
        { code: "comment_not_found", message: "未找到对应的评论。" },
        404,
      );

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

    // 他人已删除 402：权威总数已扣除 A，本地合并后仍持有 A
    serverReplies = withoutReply(serverReplies, 402);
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
    expect(within(dialog).getByText("相关回复共 40 条")).toBeInTheDocument();

    // 删除 A：服务端回 404（目标已不存在）
    const cardA = await findCard(() => threadReplyList(dialog), "回复正文-402");
    fireEvent.click(within(cardA).getByRole("button", { name: "删除" }));
    fireEvent.click(within(cardA).getByRole("button", { name: "确认删除" }));

    // 条目被清理，但回复数不再乐观减一：权威总数已经扣过 A
    await waitFor(() => {
      expect(threadReplyList(dialog).querySelectorAll("li").length).toBe(39);
    });
    expect(within(dialog).getByText("相关回复共 40 条")).toBeInTheDocument();

    // 结算后的权威刷新挂起：错误的计数不会先出现
    await waitFor(() => {
      expect(calls.length).toBe(3);
    });
    expect(within(dialog).getByText("相关回复共 40 条")).toBeInTheDocument();
  });

  it("跨游标的 refresh 先返回时翻页按钮仍锁定", async () => {
    const api = installApi();
    // 服务端快照：402–461 共 60 条
    let serverReplies = replyRange(402, 461);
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
      expect(within(dialog).getByText("相关回复共 60 条")).toBeInTheDocument();
    });

    // 加载第二页：422–441（游标 441）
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

    // 发表：结算刷新在第二页的请求游标上发起（挂起）
    await publishReply(dialog, "同轮回复");
    await waitFor(() => {
      expect(calls.length).toBe(3);
    });
    expect(calls[2].after).toBe(421);

    // 展开第三页（另一游标），此时按钮锁定
    fireEvent.click(
      within(dialog).getByRole("button", { name: "展开更多回复" }),
    );
    await waitFor(() => {
      expect(calls.length).toBe(4);
    });
    expect(calls[3].after).toBe(441);
    expect(
      within(dialog).getByRole("button", { name: "正在读取更多回复…" }),
    ).toBeDisabled();

    // 摘要刷新先返回：不得提前解锁第三页按钮
    await act(async () => {
      calls[2].resolve();
      await Promise.resolve();
    });
    expect(
      within(dialog).getByRole("button", { name: "正在读取更多回复…" }),
    ).toBeDisabled();

    // 第三页返回后才解锁
    await act(async () => {
      calls[3].resolve();
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(
        within(dialog).queryByRole("button", { name: "正在读取更多回复…" }),
      ).toBeNull();
    });
  });

  it("摘要重试先成功、另一游标翻页后失败：翻页错误仍可见且可重试", async () => {
    const api = installApi();
    // 服务端快照：402–422 共 21 条
    let serverReplies = replyRange(402, 422);
    const { calls, replies } = snapshotReplies(() => serverReplies);
    api.state.replies = replies;
    api.state.post = () => {
      const created = replyItem(500, { body: "摘要读取失败的回复" });
      serverReplies = withReply(serverReplies, created);
      return jsonResponse(created, 201);
    };

    render(<NoteComments slug="cc-source-analysis" />);
    const dialog = await openThreadViaReply();
    // 首屏还有后续页：翻页入口存在
    await act(async () => {
      calls[0].resolve();
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(
        within(dialog).getByRole("button", { name: "展开更多回复" }),
      ).toBeInTheDocument();
    });

    // 发表回复：本轮权威读取（摘要）返回 500
    await publishReply(dialog, "摘要读取失败的回复");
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
        within(dialog).getByText("回复摘要暂时无法读取，请重试。"),
      ).toBeInTheDocument();
    });

    // 先点「展开更多回复」：该游标的翻页请求在途
    fireEvent.click(
      within(dialog).getByRole("button", { name: "展开更多回复" }),
    );
    await waitFor(() => {
      expect(calls.length).toBe(3);
    });
    expect(calls[2].after).toBe(421);

    // 再点「重试读取摘要」：后发的摘要请求先成功
    fireEvent.click(
      within(dialog).getByRole("button", { name: "重试读取摘要" }),
    );
    await waitFor(() => {
      expect(calls.length).toBe(4);
    });
    expect(calls[3].after).toBeNull();
    await act(async () => {
      calls[3].resolve();
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(
        within(dialog).queryByText("回复摘要暂时无法读取，请重试。"),
      ).toBeNull();
    });

    // 之后翻页请求才失败：翻页错误必须仍然可见
    // （摘要已更新不等于缺失的那一页已经读到）
    await act(async () => {
      calls[2].fail();
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(
        within(dialog).getByText("更多回复暂时无法读取，请重试。"),
      ).toBeInTheDocument();
    });

    // 翻页仍可重试：按钮恢复可用，再点一次会发出新的请求
    const moreButton = within(dialog).getByRole("button", {
      name: "展开更多回复",
    });
    expect(moreButton).not.toBeDisabled();
    fireEvent.click(moreButton);
    await waitFor(() => {
      expect(calls.length).toBe(5);
    });
    expect(calls[4].after).toBe(421);
  });

  it("摘要重试先成功：较新的摘要覆盖后，独立的翻页仍推进游标但不回写摘要", async () => {
    const api = installApi();
    // 服务端快照：402–441 共 40 条
    let serverReplies = replyRange(402, 441);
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
    await waitFor(() => {
      expect(threadReplyList(dialog).querySelectorAll("li").length).toBe(20);
    });

    // 发表一条：结算摘要刷新失败 → 给出「重试读取摘要」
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
        within(dialog).getByText("回复摘要暂时无法读取，请重试。"),
      ).toBeInTheDocument();
    });

    // 先点「展开更多回复」：该游标的翻页请求在途（冻结的是 41 条的快照）
    fireEvent.click(
      within(dialog).getByRole("button", { name: "展开更多回复" }),
    );
    await waitFor(() => {
      expect(calls.length).toBe(3);
    });
    expect(calls[2].after).toBe(421);

    // 他人发表一条：服务端此时比翻页请求更新
    serverReplies = withReply(
      serverReplies,
      replyItem(600, { body: "他人发表的回复" }),
    );

    // 再点「重试读取摘要」：后发的摘要请求在途
    fireEvent.click(
      within(dialog).getByRole("button", { name: "重试读取摘要" }),
    );
    await waitFor(() => {
      expect(calls.length).toBe(4);
    });
    expect(calls[3].after).toBeNull();

    // 摘要请求先成功：只覆盖首屏，不写列表也不写游标
    await act(async () => {
      calls[3].resolve();
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(within(dialog).getByText("相关回复共 42 条")).toBeInTheDocument();
    });
    // 摘要只覆盖首屏：不得把它当成整楼响应替换列表
    // （本地发表的 442 不在首屏里，仍必须在列）
    expect(threadReplyList(dialog).querySelectorAll("li").length).toBe(21);
    expect(
      threadReplyList(dialog).querySelector('li[data-comment-id="442"]'),
    ).not.toBeNull();

    // 随后到达的旧翻页已被更新摘要取代：不提交旧条目，按原游标 421 补读一次新页
    await act(async () => {
      calls[2].resolve();
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(calls.length).toBe(5);
    });
    expect(calls[4].after).toBe(421);
    await act(async () => {
      calls[4].resolve();
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(threadReplyList(dialog).querySelectorAll("li").length).toBe(41);
    });
    // 摘要仍是较新的那次（42 条），没有被旧翻页改回 41 条
    expect(within(dialog).getByText("相关回复共 42 条")).toBeInTheDocument();

    // 游标已推进到 441：下一次翻页必须用新游标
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
  });

  it("翻页 500 后删除一条回复使整楼缩为单页：旧翻页错误与展开入口同时消失", async () => {
    const api = installApi();
    api.state.session = MEMBER_SESSION;
    const author = { kind: "member" as const, id: 7, displayName: "成员甲" };
    // 服务端快照：1–21 共 21 条（第 1 条属于本人，可删）
    let serverReplies = replyRange(1, 21).map((item) =>
      item.id === 1 ? { ...item, author } : item,
    );
    const { calls, replies } = snapshotReplies(() => serverReplies);
    api.state.replies = replies;
    // 删除立即生效：服务端快照少一条，权威总数变成 20
    api.state.remove = (id) => {
      serverReplies = withoutReply(serverReplies, id);
      return new Response(null, { status: 204 });
    };

    render(<NoteComments slug="cc-source-analysis" />);
    const dialog = await openThreadViaReply();

    // 首屏：1–20（还有第 21 条在下一页，游标 20）
    await deliverReplyPage(calls[0]);
    await waitFor(() => {
      expect(threadReplyList(dialog).querySelectorAll("li").length).toBe(20);
    });

    // 展开第 21 条：请求返回 500 → 翻页错误提示出现，展开入口保留
    const page1 = await expandMoreReplies(dialog, calls, 20);
    await act(async () => {
      page1.fail();
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(
        within(dialog).getByText("更多回复暂时无法读取，请重试。"),
      ).toBeInTheDocument();
    });
    expect(
      within(dialog).getByRole("button", { name: "展开更多回复" }),
    ).toBeInTheDocument();

    // 删除首屏里的第 1 条：结算读返回剩余 20 条（整楼，无后续页）
    const targetCard = (await within(dialog).findByText("回复正文-1")).closest(
      "li",
    )!;
    fireEvent.click(within(targetCard).getByRole("button", { name: "删除" }));
    fireEvent.click(
      within(targetCard).getByRole("button", { name: "确认删除" }),
    );
    await waitFor(() => {
      expect(calls.length).toBe(3);
    });
    expect(calls[2].after).toBeNull();
    await deliverReplyPage(calls[2]);

    // refresh 只写摘要、不直接改写列表或收回游标；发现整楼缩为单页后触发显式重建
    expect(
      within(dialog).getByRole("button", { name: "展开更多回复" }),
    ).toBeInTheDocument();
    await waitFor(() => {
      expect(calls.length).toBe(4);
    });
    expect(calls[3].after).toBeNull();
    await deliverReplyPage(calls[3]);

    // 显式重建替换：权威的 20 条，第 1 条已消失
    await waitFor(() => {
      expect(threadReplyList(dialog).querySelectorAll("li").length).toBe(20);
    });
    expect(
      threadReplyList(dialog).querySelector('li[data-comment-id="1"]'),
    ).toBeNull();
    // 旧翻页错误必须随列表替换一起消失：它已经没有可重试的入口
    expect(
      within(dialog).queryByText("更多回复暂时无法读取，请重试。"),
    ).toBeNull();
    // 展开入口同样消失（整楼已读完）
    expect(
      within(dialog).queryByRole("button", { name: "展开更多回复" }),
    ).toBeNull();
    expect(within(dialog).getByText("相关回复共 20 条")).toBeInTheDocument();
  });
});
