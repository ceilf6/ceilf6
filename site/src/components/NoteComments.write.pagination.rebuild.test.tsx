import { describe, expect, it } from "vitest";
import {
  act,
  fireEvent,
  render,
  waitFor,
  within,
} from "@testing-library/react";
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
  publishReply,
  replyItem,
  replyRange,
  snapshotReplies,
  threadReplyList,
  withReply,
  withoutReply,
} from "./noteCommentsWriteTestKit";

describe("楼中楼重建恢复", () => {
  setupWritePaginationTestHooks();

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
    await deliverReplyPage(calls[0]);
    // 展开到末页：422–441，本地 40 条
    const page1 = await expandMoreReplies(dialog, calls, 421);
    await deliverReplyPage(page1);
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
    await deliverReplyPage(calls[2]);

    // 服务端 42 条、本地 41 条，已能直接确认缺失。
    await waitFor(() => expect(calls).toHaveLength(4));
    expect(calls[3].after).toBeNull();
    await deliverReplyPage(calls[3]);

    // 重建后只剩首屏 20 条，游标换成新列表的游标 421
    await waitFor(() => {
      expect(threadReplyList(dialog).querySelectorAll("li").length).toBe(20);
    });
    expect(within(dialog).getByText("回复正文-403")).toBeInTheDocument();
    expect(
      threadReplyList(dialog).querySelector('li[data-comment-id="442"]'),
    ).toBeNull();

    // 缺失的回复可以逐页取回：422–441，然后是 442 与本地发表的 500
    const page2 = await expandMoreReplies(dialog, calls, 421);
    await deliverReplyPage(page2);
    const page3 = await expandMoreReplies(dialog, calls, 441);
    await deliverReplyPage(page3);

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

  it("权威整楼响应与本地后续页冲突：refresh 只覆盖摘要不写游标，由显式重建对账并收回游标", async () => {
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
    await deliverReplyPage(calls[0]);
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

    // 发表落定：结算刷新（游标沿用首屏 = 无游标）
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

    // refresh 落地：只写根摘要（20 条），不直接清空 nextAfter 或替换列表
    await deliverReplyPage(calls[1]);
    await waitFor(() => {
      expect(within(dialog).getByText("相关回复共 20 条")).toBeInTheDocument();
    });
    expect(
      within(dialog).getByRole("button", { name: "展开更多回复" }),
    ).toBeInTheDocument();
    expect(
      threadReplyList(dialog).querySelector('li[data-comment-id="421"]'),
    ).not.toBeNull();

    // 显式重建落地：替换列表并收回分页游标，不再残留 421
    await waitFor(() => {
      expect(calls.length).toBe(3);
    });
    expect(calls[2].after).toBeNull();
    await deliverReplyPage(calls[2]);
    await waitFor(() => {
      expect(threadReplyList(dialog).querySelectorAll("li").length).toBe(20);
    });
    expect(
      threadReplyList(dialog).querySelector('li[data-comment-id="421"]'),
    ).toBeNull();
    expect(
      within(dialog).queryByRole("button", { name: "展开更多回复" }),
    ).toBeNull();
    expect(calls.length).toBe(3);
  });

  it("两次删除打断刷新且重发返回整楼：refresh 不直接改写游标，由显式重建收回分页入口", async () => {
    const api = installApi();
    api.state.session = MEMBER_SESSION;
    const author = { kind: "member" as const, id: 7, displayName: "成员甲" };
    // 22 条回复（402–423）：420 与 421 属于本人，两次删除后整楼缩为 20 条
    let serverReplies = replyRange(402, 423).map((item) =>
      item.id === 420 || item.id === 421 ? { ...item, author, canDelete: true } : item,
    );
    const { calls, replies } = snapshotReplies(() => serverReplies);
    api.state.replies = replies;
    api.state.remove = (id) => {
      serverReplies = withoutReply(serverReplies, id);
      return Promise.resolve(new Response(null, { status: 204 }));
    };

    render(<NoteComments slug="cc-source-analysis" />);
    const dialog = await openThreadViaReply();

    // 首屏：402–421（游标 421，有展开按钮）
    await deliverReplyPage(calls[0]);
    await waitFor(() => {
      expect(threadReplyList(dialog).querySelectorAll("li").length).toBe(20);
    });
    expect(
      within(dialog).getByRole("button", { name: "展开更多回复" }),
    ).toBeInTheDocument();

    // 第一次删除 420：触发结算 refresh（calls[1] 挂起）
    const card420 = (await within(dialog).findByText("回复正文-420")).closest("li")!;
    fireEvent.click(within(card420).getByRole("button", { name: "删除" }));
    fireEvent.click(within(card420).getByRole("button", { name: "确认删除" }));
    await waitFor(() => expect(calls).toHaveLength(2));

    // 第二次删除 421 打断第一次 refresh，重新发起 refresh（calls[2]）
    const card421 = (await within(dialog).findByText("回复正文-421")).closest("li")!;
    fireEvent.click(within(card421).getByRole("button", { name: "删除" }));
    fireEvent.click(within(card421).getByRole("button", { name: "确认删除" }));
    await waitFor(() => expect(calls).toHaveLength(3));
    expect(calls[2].after).toBeNull();

    // 重发的 refresh 返回整楼 20 条（nextAfter=null）：不直接改写 nextAfter
    await deliverReplyPage(calls[2]);
    await waitFor(() => {
      expect(within(dialog).getByText("相关回复共 20 条")).toBeInTheDocument();
    });
    expect(
      within(dialog).getByRole("button", { name: "展开更多回复" }),
    ).toBeInTheDocument();

    // 交由显式重建（calls[3]）替换列表并收回游标
    await waitFor(() => expect(calls).toHaveLength(4));
    expect(calls[3].after).toBeNull();
    await deliverReplyPage(calls[3]);
    await waitFor(() => {
      expect(
        within(dialog).queryByRole("button", { name: "展开更多回复" }),
      ).toBeNull();
    });
    expect(threadReplyList(dialog).querySelectorAll("li").length).toBe(20);
    expect(
      threadReplyList(dialog).querySelector('li[data-comment-id="423"]'),
    ).not.toBeNull();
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
    await deliverReplyPage(calls[0]);
    await waitFor(() => {
      expect(threadReplyList(dialog).querySelectorAll("li").length).toBe(20);
    });

    // 他人删除 419：展开到末页时服务端只剩 20 条
    serverReplies = withoutReply(serverReplies, 419);
    const page1 = await expandMoreReplies(dialog, calls, 419);
    await deliverReplyPage(page1);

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
    await deliverReplyPage(calls[3]);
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
    await deliverReplyPage(calls[0]);
    // 展开到末页：422–441，本地 40 条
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

    // 他人删除 441：它落在结算刷新（游标 421）的覆盖区间内
    serverReplies = withoutReply(serverReplies, 441);
    await publishReply(dialog, "触发重建");
    await waitFor(() => {
      expect(calls.length).toBe(3);
    });
    expect(calls[2].after).toBe(421);
    await deliverReplyPage(calls[2]);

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
    await deliverReplyPage(calls[4]);
    await waitFor(() => {
      expect(within(dialog).queryByText("回复正文-441")).toBeNull();
    });
    expect(within(dialog).getByText("回复正文-402")).toBeInTheDocument();
    expect(threadReplyList(dialog).querySelectorAll("li").length).toBe(20);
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
    await deliverReplyPage(calls[0]);
    await waitFor(() => {
      expect(threadReplyList(dialog).querySelectorAll("li").length).toBe(20);
    });

    // 真实翻页：第 2 页 422–441（游标 441）
    const page1 = await expandMoreReplies(dialog, calls, 421);
    await deliverReplyPage(page1);

    // 真实翻页：第 3 页 442–461（游标 461），本地已装载 60 条
    const page2 = await expandMoreReplies(dialog, calls, 441);
    await deliverReplyPage(page2);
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
    const page3 = await expandMoreReplies(dialog, calls, 461);

    // 交付刷新：第 3 页少了已被删除的 445 → 覆盖区间身份不一致 → 从第 1 页重建
    await deliverReplyPage(calls[3]);
    await waitFor(() => {
      expect(calls.length).toBe(6);
    });
    expect(calls[5].after).toBeNull();

    // 交付重建：服务端首屏 402–421（游标 421），列表被整份替换
    await deliverReplyPage(calls[5]);

    // 旧游标 461 属于旧列表：必须作废，并按新游标 421 重发（中间页不跳过）
    await waitFor(() => {
      expect(calls.length).toBe(7);
    });
    expect(calls[6].after).toBe(421);
    await deliverReplyPage(calls[6]);

    // 旧列表版本的迟到响应（第 4 页，游标 461）不得落地
    await deliverReplyPage(page3);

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

  it("本地删除已成功但服务端读模型仍返回该回复：显式重建替换列表后不得自我循环重建", async () => {
    const api = installApi();
    api.state.session = MEMBER_SESSION;
    const author = { kind: "member" as const, id: 7, displayName: "成员甲" };
    // 服务端快照：402–421 共 20 条（410 属于本人，可删）
    const serverReplies = replyRange(402, 421).map((item) =>
      item.id === 410 ? { ...item, author } : item,
    );
    const { calls, replies } = snapshotReplies(() => serverReplies);
    api.state.replies = replies;
    // 服务端读模型滞后：删除已被接受（204），读路径仍返回这条回复。
    api.state.remove = () => new Response(null, { status: 204 });

    render(<NoteComments slug="cc-source-analysis" />);
    const dialog = await openThreadViaReply();

    // 首屏：402–421 正好 20 条（游标为空）
    await deliverReplyPage(calls[0]);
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

    // 结算 refresh 返回含 410 的整楼响应 → refresh 不直接替换列表，触发一次显式重建
    await waitFor(() => {
      expect(calls.length).toBe(2);
    });
    expect(calls[1].after).toBeNull();
    await deliverReplyPage(calls[1]);

    await waitFor(() => {
      expect(calls.length).toBe(3);
    });
    expect(calls[2].after).toBeNull();
    await deliverReplyPage(calls[2]);

    // 显式重建已替换列表：410 仍被过滤，且不得再触发下一次重建（无自我循环）
    await waitFor(() => {
      expect(threadReplyList(dialog).querySelectorAll("li").length).toBe(19);
    });
    expect(
      threadReplyList(dialog).querySelector('li[data-comment-id="410"]'),
    ).toBeNull();
    expect(within(dialog).getByText("相关回复共 20 条")).toBeInTheDocument();
    expect(calls.length).toBe(3);
  });

  it("被更新摘要取代的旧重建不得提交旧列表与空游标：只补发一次重建且第 21 条仍可达", async () => {
    const api = installApi();
    // 初始 41 条（402–442）：首屏 402–421（游标 421），第 2 页 422–441（游标 441），末页 442
    let serverReplies = replyRange(402, 442);
    const { calls, replies } = snapshotReplies(() => serverReplies);
    api.state.replies = replies;
    api.state.post = () => {
      const created = replyItem(500, { body: "本地发表的回复" });
      serverReplies = withReply(serverReplies, created);
      return jsonResponse(created, 201);
    };

    render(<NoteComments slug="cc-source-analysis" />);
    const dialog = await openThreadViaReply();
    await deliverReplyPage(calls[0]);
    const page2 = await expandMoreReplies(dialog, calls, 421);
    await deliverReplyPage(page2);
    await waitFor(() => {
      expect(threadReplyList(dialog).querySelectorAll("li").length).toBe(40);
    });

    // 发表第 42 条（500）→ 结算刷新（calls[2], after=421）失败 500，留下「重试读取摘要」
    await publishReply(dialog, "本地发表的回复");
    await waitFor(() => expect(calls).toHaveLength(3));
    expect(calls[2].after).toBe(421);
    await act(async () => {
      calls[2].fail();
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(
        within(dialog).getByRole("button", { name: "重试读取摘要" }),
      ).toBeInTheDocument();
    });

    // 他人删除前 22 条（402–423），服务端只剩 20 条（424–442 + 500，无后续游标）
    serverReplies = serverReplies.filter((item) => Number(item.id) >= 424);

    // 先展开末页（calls[3], after=441），再点「重试读取摘要」（calls[4], after=421，令牌更新）
    const tailPage = await expandMoreReplies(dialog, calls, 441);
    fireEvent.click(within(dialog).getByRole("button", { name: "重试读取摘要" }));
    await waitFor(() => expect(calls).toHaveLength(5));
    expect(calls[4].after).toBe(421);

    // 末页（calls[3]）先返回：本地 42 条 !== 权威 20 条 → 触发首屏重建（calls[5], after=null, 捕获 20 条且 nextAfter=null）
    await deliverReplyPage(tailPage);
    await waitFor(() => expect(calls).toHaveLength(6));
    expect(calls[5].after).toBeNull();
    expect(calls[5].snapshot).toHaveLength(20);

    // calls[4]（after=421，令牌大于 calls[3]）失败 500 → 重试入口重现，此时旧重建 calls[5] 仍在途
    await act(async () => {
      calls[4].fail();
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(
        within(dialog).getByRole("button", { name: "重试读取摘要" }),
      ).toBeInTheDocument();
    });

    // 服务端新增第 21 条（501）
    serverReplies = withReply(
      serverReplies,
      replyItem(501, { body: "第 21 条新回复" }),
    );

    // 用户点击「重试读取摘要」发出更新的跨游标摘要刷新（calls[6], after=421, 捕获 21 条）并先于旧重建返回
    fireEvent.click(within(dialog).getByRole("button", { name: "重试读取摘要" }));
    await waitFor(() => expect(calls).toHaveLength(7));
    expect(calls[6].after).toBe(421);
    await deliverReplyPage(calls[6]);
    await waitFor(() => {
      expect(within(dialog).getByText("相关回复共 21 条")).toBeInTheDocument();
    });

    // 交付被取代的旧重建（calls[5], 20 条且 nextAfter=null）：
    // 不得提交旧列表或把 nextAfter 写为 null，必须补发恰好一次新重建（calls[7], after=null）
    await deliverReplyPage(calls[5]);
    await waitFor(() => expect(calls).toHaveLength(8));
    expect(calls[7].after).toBeNull();
    expect(calls[7].snapshot).toHaveLength(21);

    // 交付新重建：首屏 20 条且仍有后续游标，展开后第 21 条可达，且不再额外重建
    await deliverReplyPage(calls[7]);
    await waitFor(() => {
      expect(threadReplyList(dialog).querySelectorAll("li").length).toBe(20);
    });
    expect(
      within(dialog).getByRole("button", { name: "展开更多回复" }),
    ).toBeInTheDocument();

    const lastPage = await expandMoreReplies(dialog, calls, 500);
    await deliverReplyPage(lastPage);
    await waitFor(() => {
      expect(threadReplyList(dialog).querySelectorAll("li").length).toBe(21);
    });
    expect(within(dialog).getByText("第 21 条新回复")).toBeInTheDocument();
    expect(within(dialog).getByText("相关回复共 21 条")).toBeInTheDocument();
    // 全程仅补发一次重建（calls[7]），随后是用户手动展开（calls[8]）
    expect(calls).toHaveLength(9);
  });
});
