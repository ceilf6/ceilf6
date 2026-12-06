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

describe("楼中楼回复目标与引用", () => {
  setupWritePaginationTestHooks();

  it("部分页刷新清空跨页引用时，移除已删目标并复位发表框", async () => {
    const api = installApi();
    const author = { kind: "guest" as const, id: null, displayName: "访客丙" };
    let server = replyRange(1, 41).map(item =>
      item.id === 22 ? { ...item, replyTo: { id: 1, author } } : item,
    );
    const { calls, replies } = snapshotReplies(() => server);
    api.state.replies = replies;
    api.state.post = () => {
      const created = replyItem(42);
      server = withReply(withoutReply(server, 1), created);
      return jsonResponse(created, 201);
    };
    render(<NoteComments slug="cc-source-analysis" />);
    const dialog = await openThreadViaReply();
    await deliverReplyPage(calls[0]);
    await deliverReplyPage(await expandMoreReplies(dialog, calls, 20));
    const target = within(dialog).getByText("回复正文-1").closest("li")!;
    await publishReply(dialog, "触发摘要刷新");
    await waitFor(() => expect(calls).toHaveLength(3));
    fireEvent.click(within(target).getByRole("button", { name: "回复 访客丙" }));
    expect(calls[2].after).toBe(20);
    await deliverReplyPage(calls[2]);
    expect(within(dialog).queryByText("回复正文-1")).toBeNull();
    expect(within(dialog).getByText("回复正文-22").closest("li")).not.toHaveTextContent("回复 访客丙：");
    expect(within(dialog).getByText("被回复的评论已被删除，已改为回复主评论，请再次确认发表。")).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "展开更多回复" })).toBeEnabled();
    expect(calls).toHaveLength(3);
  });

  it("末页他人删除：本地条数与服务端不符时从第 1 页重建，发表目标复位且线程草稿保留", async () => {
    const api = installApi();
    // 服务端快照：1–21 共 21 条
    let serverReplies = replyRange(1, 21);
    const { calls, replies } = snapshotReplies(() => serverReplies);
    api.state.replies = replies;

    render(<NoteComments slug="cc-source-analysis" />);
    const dialog = await openThreadViaReply();

    // 首屏：1–20（游标 20）
    await deliverReplyPage(calls[0]);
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
    const page1 = await expandMoreReplies(dialog, calls, 20);
    await deliverReplyPage(page1);

    // 本地条数与服务端不符：从第 1 页重建
    await waitFor(() => {
      expect(calls.length).toBe(3);
    });
    expect(calls[2].after).toBeNull();
    await deliverReplyPage(calls[2]);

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
    await deliverReplyPage(calls[0]);
    const targetCard = (await within(dialog).findByText("回复正文-402")).closest(
      "li",
    )!;

    // 展开到第 2 页：B 引用 A
    const page1 = await expandMoreReplies(dialog, calls, 421);
    await deliverReplyPage(page1);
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
    await deliverReplyPage(calls[2]);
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
    await deliverReplyPage(calls[0]);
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
    await deliverReplyPage(calls[1]);

    // 摘要刷新不直接改写列表，发现等量替换后由显式重建替换列表
    await waitFor(() => {
      expect(calls.length).toBe(3);
    });
    expect(calls[2].after).toBeNull();
    await deliverReplyPage(calls[2]);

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
    await deliverReplyPage(calls[0]);
    // 展开到第 2 页：422–441（游标 441）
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
    await deliverReplyPage(calls[2]);
    await waitFor(() => {
      expect(calls.length).toBe(4);
    });
    expect(calls[3].after).toBeNull();
    await deliverReplyPage(calls[3]);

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
    const page1 = await expandMoreReplies(dialog, calls, 421);
    await deliverReplyPage(page1);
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
    await deliverReplyPage(calls[0]);
    // 展开到末页：422–423，本地 22 条
    fireEvent.click(
      within(dialog).getByRole("button", { name: "展开更多回复" }),
    );
    await waitFor(() => {
      expect(calls.length).toBe(2);
    });
    await deliverReplyPage(calls[1]);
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
    await deliverReplyPage(calls[2]);
    await waitFor(() => {
      expect(calls.length).toBe(4);
    });
    expect(calls[3].after).toBeNull();
    await deliverReplyPage(calls[3]);

    // 刷新页中原有引用已被服务端清空，重建完成前即可确认 423 已删除。
    expect(within(dialog).queryByText("回复 成员甲")).toBeNull();
    // 重建用的是权威列表：指向已删除 423 的引用前缀不得复活
    expect(
      within(threadReplyList(dialog)).queryByText("回复 成员甲："),
    ).toBeNull();

    // 继续展开到末页后仍保留目标已删除的提示
    const page1 = await expandMoreReplies(dialog, calls, 421);
    await deliverReplyPage(page1);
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
    await deliverReplyPage(calls[0]);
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
    await deliverReplyPage(calls[1]);
    await waitFor(() => {
      expect(calls.length).toBe(3);
    });
    expect(calls[2].after).toBeNull();
    await deliverReplyPage(calls[2]);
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
    await deliverReplyPage(calls[0]);
    // 真实翻页：第 2 页（末页），425 引用首屏的 402
    const page1 = await expandMoreReplies(dialog, calls, 421);
    await deliverReplyPage(page1);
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
    await deliverReplyPage(calls[2]);

    // 刷新页的条目与总数都没暴露差异（422–441 逐条一致、41 = 41），
    // 只有尾页刷新仍返回后续游标才暴露差异 → 必须重建（替换语义）
    await waitFor(() => {
      expect(calls.length).toBe(4);
    });
    expect(calls[3].after).toBeNull();
    await deliverReplyPage(calls[3]);
    await waitFor(() => {
      expect(threadReplyList(dialog).querySelectorAll("li").length).toBe(20);
    });
    // 旧回复 402 消失
    expect(
      threadReplyList(dialog).querySelector('li[data-comment-id="402"]'),
    ).toBeNull();

    // 继续展开：第 2 页带回 442（本地发表）与 425（replyTo 已清空）
    const page2 = await expandMoreReplies(dialog, calls, 422);
    await deliverReplyPage(page2);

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
    const page3 = await expandMoreReplies(dialog, calls, 442);
    await deliverReplyPage(page3);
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

  it("他人的新回复先于本地发表：跨页等量替换下旧条目与引用前缀消失，缺失的新回复可达", async () => {
    const api = installApi();
    const author = { kind: "member" as const, id: 7, displayName: "成员甲" };
    // 服务端快照：402–441 共 40 条；末页的 441 引用同页的 440。
    let serverReplies = replyRange(402, 441).map((item) =>
      item.id === 441 ? { ...item, author, replyTo: { id: 440, author } } : item,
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
    expect(
      within(threadReplyList(dialog)).getByText("回复 成员甲："),
    ).toBeInTheDocument();

    // 他人先删除 440、再发表 442：本地随后发表 500。
    // 此时计数（41 = 41）与最新回复（500）都与本地一致，
    // 只有末页刷新的覆盖区间里少了一条（440）才暴露差异。
    serverReplies = withoutReply(serverReplies, 440);
    serverReplies = withReply(
      serverReplies,
      replyItem(442, { body: "他人发表的回复" }),
    );
    await publishReply(dialog, "本地发表的回复");
    await waitFor(() => {
      expect(calls.length).toBe(3);
    });
    expect(calls[2].after).toBe(421);

    // 末页刷新（游标 421）的覆盖区间里没有 440：跨页等量替换成立，直接重建。
    // 尾页刷新返回后续游标本身不是不一致：不再多发一次 after=442 的核对读
    await deliverReplyPage(calls[2]);
    await waitFor(() => {
      expect(calls.length).toBe(4);
    });
    expect(calls[3].after).toBeNull();
    await deliverReplyPage(calls[3]);
    await waitFor(() => {
      expect(threadReplyList(dialog).querySelectorAll("li").length).toBe(20);
    });
    // 旧条目 440 消失，指向它的引用前缀一并清理
    expect(
      threadReplyList(dialog).querySelector('li[data-comment-id="440"]'),
    ).toBeNull();
    expect(
      within(threadReplyList(dialog)).queryByText("回复 成员甲："),
    ).toBeNull();

    // 逐页展开：缺失的新回复 442 可达
    const page2 = await expandMoreReplies(dialog, calls, 421);
    await deliverReplyPage(page2);
    await waitFor(() => {
      expect(threadReplyList(dialog).querySelectorAll("li").length).toBe(40);
    });
    expect(
      threadReplyList(dialog).querySelector('li[data-comment-id="442"]'),
    ).not.toBeNull();

    const page3 = await expandMoreReplies(dialog, calls, 442);
    await deliverReplyPage(page3);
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

  it("多页重建首屏仍有后续游标、选中的首屏目标已被删除且无引用：无需翻页即复位目标并保留草稿", async () => {
    const api = installApi();
    api.state.session = MEMBER_SESSION;
    const targetAuthor = { kind: "member" as const, id: 3, displayName: "被回复者" };
    const selfAuthor = { kind: "member" as const, id: 7, displayName: "成员甲" };
    // 23 条回复（402–424），无任何回复引用 402；末条 424 属于本人可删除
    let serverReplies = replyRange(402, 424).map((item) => {
      if (item.id === 402) return { ...item, author: targetAuthor };
      if (item.id === 424) return { ...item, author: selfAuthor, canDelete: true };
      return item;
    });
    const { calls, replies } = snapshotReplies(() => serverReplies);
    api.state.replies = replies;
    api.state.remove = () => {
      serverReplies = withoutReply(serverReplies, 424);
      return Promise.resolve(new Response(null, { status: 204 }));
    };
    api.state.post = () => {
      const created = replyItem(501, { body: "保留的草稿" });
      serverReplies = withReply(serverReplies, created);
      return Promise.resolve(jsonResponse(created, 201));
    };

    render(<NoteComments slug="cc-source-analysis" />);
    const dialog = await openThreadViaReply();

    // 首屏：402–421（游标 421）
    await deliverReplyPage(calls[0]);
    // 展开到末页：422–424（本地 23 条，lastAppliedCursor = 421）
    const page1 = await expandMoreReplies(dialog, calls, 421);
    await deliverReplyPage(page1);
    await waitFor(() => {
      expect(threadReplyList(dialog).querySelectorAll("li").length).toBe(23);
    });

    // 选中首屏 402 作为回复目标，输入草稿
    const cardA = (await within(dialog).findByText("回复正文-402")).closest("li")!;
    fireEvent.click(within(cardA).getByRole("button", { name: "回复 被回复者" }));
    await waitFor(() => {
      expect(within(dialog).getByText("回复 被回复者")).toBeInTheDocument();
    });
    fireEvent.change(panelComposer(dialog), { target: { value: "保留的草稿" } });

    // 他人删除首屏 402，本地删除末页 424
    serverReplies = withoutReply(serverReplies, 402);
    const cardB = (await within(dialog).findByText("回复正文-424")).closest("li")!;
    fireEvent.click(within(cardB).getByRole("button", { name: "删除" }));
    fireEvent.click(within(cardB).getByRole("button", { name: "确认删除" }));

    // 结算刷新按游标 421 读回 422–423（不覆盖 402），条数 22 !== 21 触发首屏重建
    await waitFor(() => {
      expect(calls.length).toBe(3);
    });
    expect(calls[2].after).toBe(421);
    await deliverReplyPage(calls[2]);

    await waitFor(() => {
      expect(calls.length).toBe(4);
    });
    expect(calls[3].after).toBeNull();
    // 交付重建首屏：403–422（nextAfter=422，仍有后续页 423）
    await deliverReplyPage(calls[3]);

    // 无需继续翻页：首屏已越过 402，立即复位目标、展示提示并保留草稿
    await waitFor(() => {
      expect(
        within(dialog).getByText(
          "被回复的评论已被删除，已改为回复主评论，请再次确认发表。",
        ),
      ).toBeInTheDocument();
    });
    expect(within(dialog).queryByText("回复 被回复者")).toBeNull();
    expect(panelComposer(dialog)).toHaveValue("保留的草稿");
    expect(
      within(dialog).getByRole("button", { name: "展开更多回复" }),
    ).toBeInTheDocument();

    // 下一次提交省略 replyToId，201 成功后旧提示消失
    fireEvent.click(within(dialog).getByRole("button", { name: "发表回复" }));
    await waitFor(() => {
      expect(api.postBodies).toHaveLength(1);
    });
    expect(api.postBodies[0].replyToId).toBeUndefined();
    expect(api.postBodies[0].parentId).toBe(401);
    await waitFor(() => {
      expect(
        within(dialog).queryByText(
          "被回复的评论已被删除，已改为回复主评论，请再次确认发表。",
        ),
      ).toBeNull();
    });
  });
});
