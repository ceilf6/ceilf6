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

describe("楼中楼跨页对账与尾页核对", () => {
  setupWritePaginationTestHooks();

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
    await deliverReplyPage(calls[0]);
    await waitFor(() => {
      expect(threadReplyList(dialog).querySelectorAll("li").length).toBe(20);
    });
    expect(within(dialog).getByText("相关回复共 40 条")).toBeInTheDocument();

    // 展开第 2 页：422–441（末页），本地 40 条
    const page1 = await expandMoreReplies(dialog, calls, 421);
    await deliverReplyPage(page1);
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
    await deliverReplyPage(calls[2]);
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
    await deliverReplyPage(calls[3]);
    await waitFor(() => {
      expect(threadReplyList(dialog).querySelectorAll("li").length).toBe(20);
    });
    expect(within(threadReplyList(dialog)).queryByText("回复正文-424")).toBeNull();
    expect(within(threadReplyList(dialog)).getByText("回复正文-421")).toBeInTheDocument();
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
    await deliverReplyPage(calls[0]);
    fireEvent.click(
      within(dialog).getByRole("button", { name: "展开更多回复" }),
    );
    await waitFor(() => {
      expect(calls.length).toBe(2);
    });
    await deliverReplyPage(calls[1]);
    const page1 = await expandMoreReplies(dialog, calls, 441);
    await deliverReplyPage(page1);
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
    await deliverReplyPage(calls[3]);

    // 刷新页的条目与总数都没暴露差异（442–461 逐条一致、61 = 61），
    // 只有尾页刷新仍返回后续游标才暴露差异 → 必须重建
    await waitFor(() => {
      expect(calls.length).toBe(5);
    });
    expect(calls[4].after).toBeNull();
    await deliverReplyPage(calls[4]);
    await waitFor(() => {
      expect(threadReplyList(dialog).querySelectorAll("li").length).toBe(20);
    });
    // 旧回复 402 消失
    expect(
      threadReplyList(dialog).querySelector('li[data-comment-id="402"]'),
    ).toBeNull();

    // 逐页展开：中间页不得跳过（422 → 442 → 462）
    const page2 = await expandMoreReplies(dialog, calls, 422);
    await deliverReplyPage(page2);

    const page3 = await expandMoreReplies(dialog, calls, 442);
    await deliverReplyPage(page3);

    const page4 = await expandMoreReplies(dialog, calls, 462);
    await deliverReplyPage(page4);

    // 本地发表的 462 与他人发表的 463 都可达，末页不再有「展开更多回复」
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

  /**
   * 被删条目落在本轮权威读的游标之前时，这份读覆盖不到它（覆盖区间从游标之后开始），
   * 计数与尾条又恰好一致 → 这份读本身发现不了差异。
   * 尾页刷新的后续游标会引出一次不写摘要的核对读：
   * 核对读发现本地未知的他人新回复后，才从首屏替换重建。
   */
  it("他人的新回复先于本地发表：被删条目在权威读游标之前时也必须重建", async () => {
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
    await deliverReplyPage(calls[0]);
    // 第 2 页（末页）：422–441，本地 40 条
    const page1 = await expandMoreReplies(dialog, calls, 421);
    await deliverReplyPage(page1);
    await waitFor(() => {
      expect(threadReplyList(dialog).querySelectorAll("li").length).toBe(40);
    });

    // 他人先删除 402（在本轮权威读游标 421 之前）、再发表 442：本地随后发表 500。
    // 计数（41 = 41）与最新回复（500）都与本地一致。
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
    await deliverReplyPage(calls[2]);

    // 末页刷新仍返回后续游标（441）→ 按该游标做一次不写摘要的核对读。
    await waitFor(() => {
      expect(calls.length).toBe(4);
    });
    expect(calls[3].after).toBe(441);
    await deliverReplyPage(calls[3]);

    // 核对读发现本地未知的 442：差异确认后从首屏替换重建
    await waitFor(() => {
      expect(calls.length).toBe(5);
    });
    expect(calls[4].after).toBeNull();
    await deliverReplyPage(calls[4]);

    // 被删的 402 消失、指向它的引用前缀一并清理
    await waitFor(() => {
      expect(
        threadReplyList(dialog).querySelector('li[data-comment-id="402"]'),
      ).toBeNull();
    });
    expect(
      within(threadReplyList(dialog)).queryByText("回复 成员甲："),
    ).toBeNull();

    // 重建的首屏是权威的 403–422：按新游标 422 逐页展开
    await waitFor(() => {
      expect(threadReplyList(dialog).querySelectorAll("li").length).toBe(20);
    });
    const page2 = await expandMoreReplies(dialog, calls, 422);
    await deliverReplyPage(page2);
    const page3 = await expandMoreReplies(dialog, calls, 442);
    await deliverReplyPage(page3);
    await waitFor(() => {
      expect(
        threadReplyList(dialog).querySelector('li[data-comment-id="442"]'),
      ).not.toBeNull();
    });
    // 本机发表的 500 也在列：末页已经读完
    expect(
      threadReplyList(dialog).querySelector('li[data-comment-id="500"]'),
    ).not.toBeNull();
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
    await deliverReplyPage(calls[0]);
    // 第 2 页：422–441（游标 441），本地 40 条（已到末页）
    const page1 = await expandMoreReplies(dialog, calls, 421);
    await deliverReplyPage(page1);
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
    await deliverReplyPage(calls[2]);

    // 第一次重建（不带 after）
    await waitFor(() => {
      expect(calls.length).toBe(4);
    });
    expect(calls[3].after).toBeNull();
    await deliverReplyPage(calls[3]);
    await waitFor(() => {
      expect(threadReplyList(dialog).querySelectorAll("li").length).toBe(20);
    });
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
    await deliverReplyPage(calls[4]);

    // 权威证据再次确认不一致：不得被「上次重建后的本地状态」否决
    await waitFor(() => {
      expect(calls.length).toBe(6);
    });
    expect(calls[5].after).toBeNull();
    await deliverReplyPage(calls[5]);
    await waitFor(() => {
      expect(threadReplyList(dialog).querySelectorAll("li").length).toBe(20);
    });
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
    await deliverReplyPage(calls[0]);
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
    await deliverReplyPage(calls[1]);

    // 首屏刷新（不带游标）不得触发重建：权威总数与最新回复都已确认这条回复
    await waitFor(() => {
      expect(threadReplyList(dialog).querySelectorAll("li").length).toBe(21);
    });
    expect(
      threadReplyList(dialog).querySelector('li[data-comment-id="500"]'),
    ).not.toBeNull();
    expect(within(dialog).getByText("相关回复共 21 条")).toBeInTheDocument();
    expect(calls.length).toBe(2);
  });

  it("满两页后正常发表第 41 条：两页与刚发表的回复都不消失，也不触发替换重建", async () => {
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
    expect(
      within(dialog).queryByRole("button", { name: "展开更多回复" }),
    ).toBeNull();

    // 发表第 41 条：服务端 41 条，本地乐观插入后也是 41 条
    await publishReply(dialog, "本地发表的回复");
    await waitFor(() => {
      expect(calls.length).toBe(3);
    });
    expect(calls[2].after).toBe(20);
    await deliverReplyPage(calls[2]);

    // 尾页刷新（游标 20）返回后续游标（40）：多发一次 after=40 的尾页核对读
    await waitFor(() => {
      expect(calls.length).toBe(4);
    });
    expect(calls[3].after).toBe(40);

    // 核对读不得写回根摘要：它带回的预览不能覆盖主卡片的权威摘要
    await deliverReplyPage(calls[3], {
      latestReply: replyItem(41, {
        body: "核对读带回的预览",
        author: { kind: "guest", id: null, displayName: "核对读者" },
      }),
    });

    // 尾页与本地尾部一致：两页与刚发表的回复都还在
    await waitFor(() => {
      expect(threadReplyList(dialog).querySelectorAll("li").length).toBe(41);
    });
    const ids = Array.from(
      threadReplyList(dialog).querySelectorAll("li[data-comment-id]"),
    ).map((el) => Number(el.getAttribute("data-comment-id")));
    expect(ids).toEqual(Array.from({ length: 41 }, (_, index) => 1 + index));
    expect(
      threadReplyList(dialog).querySelector('li[data-comment-id="41"]'),
    ).not.toBeNull();
    expect(within(dialog).getByText("相关回复共 41 条")).toBeInTheDocument();

    // 不得触发替换重建：重建只能从第 1 页发起，这里一次都没有
    expect(calls.length).toBe(4);
    expect(calls.slice(1).every((call) => call.after !== null)).toBe(true);
    const card = await findCard(() => mainCommentList(), "根评论正文");
    expect(
      within(card).getByRole("button", { name: "查看全部 41 条回复" }),
    ).toBeInTheDocument();
    expect(within(card).getByText("访客丙：本地发表的回复")).toBeInTheDocument();
    expect(within(card).queryByText("核对读者：核对读带回的预览")).toBeNull();
  });

  it("首屏之外的等量替换：本地尾部不止一条时先读权威尾页再重建，被删除的回复消失、他人新发表的可达", async () => {
    const api = installApi();
    let serverReplies = replyRange(1, 20);
    const { calls, replies } = snapshotReplies(() => serverReplies);
    api.state.replies = replies;
    const localReplyIds = [21, 23];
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

    await deliverReplyPage(calls[0]);
    await waitFor(() => {
      expect(threadReplyList(dialog).querySelectorAll("li").length).toBe(20);
    });
    expect(
      within(dialog).queryByRole("button", { name: "展开更多回复" }),
    ).toBeNull();

    // 本机发表第 21 条：走快路径不重建
    await publishReply(dialog, "本机发表的第一条");
    await waitFor(() => {
      expect(calls.length).toBe(2);
    });
    expect(calls[1].after).toBeNull();
    await deliverReplyPage(calls[1]);
    await waitFor(() => {
      expect(threadReplyList(dialog).querySelectorAll("li").length).toBe(21);
    });
    expect(
      threadReplyList(dialog).querySelector('li[data-comment-id="21"]'),
    ).not.toBeNull();
    expect(calls.length).toBe(2);

    // 他人删除第 21 条并发表第 22 条，本机再发表第 23 条
    serverReplies = withoutReply(serverReplies, 21);
    serverReplies = withReply(
      serverReplies,
      replyItem(22, { body: "他人发表的回复" }),
    );
    await publishReply(dialog, "本机发表的第三条");
    await waitFor(() => {
      expect(calls.length).toBe(3);
    });
    expect(calls[2].after).toBeNull();
    await deliverReplyPage(calls[2]);

    // 先按权威区间上界读一次尾页，再由双向身份比对决定重建
    await waitFor(() => {
      expect(calls.length).toBe(4);
    });
    expect(calls[3].after).toBe(20);
    await deliverReplyPage(calls[3]);

    // 权威尾页缺少 21、多出 22 → 重建
    await waitFor(() => {
      expect(calls.length).toBe(5);
    });
    expect(calls[4].after).toBeNull();
    await deliverReplyPage(calls[4]);

    await waitFor(() => {
      expect(threadReplyList(dialog).querySelectorAll("li").length).toBe(20);
    });
    expect(
      within(dialog).getByRole("button", { name: "展开更多回复" }),
    ).toBeInTheDocument();

    const page1 = await expandMoreReplies(dialog, calls, 20);
    await deliverReplyPage(page1);

    await waitFor(() => {
      expect(threadReplyList(dialog).querySelectorAll("li").length).toBe(22);
    });
    const ids = Array.from(
      threadReplyList(dialog).querySelectorAll("li[data-comment-id]"),
    ).map((el) => Number(el.getAttribute("data-comment-id")));
    expect(ids).toEqual([
      ...Array.from({ length: 20 }, (_, index) => 1 + index),
      22,
      23,
    ]);
    expect(
      threadReplyList(dialog).querySelector('li[data-comment-id="21"]'),
    ).toBeNull();
    expect(
      within(dialog).queryByRole("button", { name: "展开更多回复" }),
    ).toBeNull();
    expect(within(dialog).getByText("相关回复共 22 条")).toBeInTheDocument();
  });

  it("游标之前的删除与游标之后的未知新回复：核对读失败后可重试，核对成功才从首屏重建", async () => {
    const api = installApi();
    const author = { kind: "member" as const, id: 7, displayName: "成员甲" };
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

    await deliverReplyPage(calls[0]);
    const page1 = await expandMoreReplies(dialog, calls, 421);
    await deliverReplyPage(page1);
    await waitFor(() => {
      expect(threadReplyList(dialog).querySelectorAll("li").length).toBe(40);
    });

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
    await deliverReplyPage(calls[2]);

    await waitFor(() => {
      expect(calls.length).toBe(4);
    });
    expect(calls[3].after).toBe(441);

    // 核对读失败：留下重试入口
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
    expect(calls.length).toBe(4);

    // 点重试：原样重发同一游标的核对读
    fireEvent.click(
      within(dialog).getByRole("button", { name: "重试读取摘要" }),
    );
    await waitFor(() => {
      expect(calls.length).toBe(5);
    });
    expect(calls[4].after).toBe(441);
    await deliverReplyPage(calls[4]);

    // 核对读发现 442 → 从首屏替换重建
    await waitFor(() => {
      expect(calls.length).toBe(6);
    });
    expect(calls[5].after).toBeNull();
    await deliverReplyPage(calls[5]);

    await waitFor(() => {
      expect(
        threadReplyList(dialog).querySelector('li[data-comment-id="402"]'),
      ).toBeNull();
    });
    expect(
      within(threadReplyList(dialog)).queryByText("回复 成员甲："),
    ).toBeNull();

    await waitFor(() => {
      expect(threadReplyList(dialog).querySelectorAll("li").length).toBe(20);
    });
    const page2 = await expandMoreReplies(dialog, calls, 422);
    await deliverReplyPage(page2);
    const page3 = await expandMoreReplies(dialog, calls, 442);
    await deliverReplyPage(page3);
    await waitFor(() => {
      expect(
        threadReplyList(dialog).querySelector('li[data-comment-id="442"]'),
      ).not.toBeNull();
    });
    expect(
      threadReplyList(dialog).querySelector('li[data-comment-id="500"]'),
    ).not.toBeNull();
    expect(within(dialog).getByText("相关回复共 41 条")).toBeInTheDocument();
  });
});
