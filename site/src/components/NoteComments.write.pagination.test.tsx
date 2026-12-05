import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, waitFor, within } from "@testing-library/react";
import { NoteComments } from "./NoteComments";
import { resetCommentWriteStore } from "./commentWriteStore";
import { MEMBER_SESSION, REPLY_PAGE_SIZE, applyServerDelete, applyServerReply, deferred, deferredReplies, findCard, installApi, jsonResponse, openThreadViaReply, panelComposer, publishReply, replyItem, replyPageResponse, replyPageView, replyRange, rootItem, threadReplyList, withReply, withoutReply } from "./noteCommentsWriteTestKit";
import type { Deferred } from "./noteCommentsWriteTestKit";

describe("札记评论楼中楼写入侧（S5）· 请求失效与分页", () => {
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

  it("陈旧分页响应整包丢弃：引用已删除回复的条目不复活「回复 XXX：」前缀，游标以重发响应为准", async () => {
    const api = installApi();
    api.state.session = MEMBER_SESSION;
    const author = { kind: "member", id: 7, displayName: "成员甲" };
    const target = { id: 402, author };
    const stalePage = deferred<Response>();

    const freshPage = jsonResponse({
      root: rootItem({ replyCount: 1 }),
      items: [replyItem(403)],
      nextAfter: null,
    });
    let page2Calls = 0;
    api.state.replies = (after) => {
      if (after === 99) {
        page2Calls += 1;
        if (page2Calls === 1) return stalePage.promise;
        return Promise.resolve(freshPage);
      }
      return Promise.resolve(
        jsonResponse({
          root: rootItem({ replyCount: 2 }),
          items: [replyItem(402, { author })],
          nextAfter: 99,
        }),
      );
    };

    render(<NoteComments slug="cc-source-analysis" />);
    const dialog = await openThreadViaReply();
    await within(dialog).findByText("回复正文-402");

    // 展开更多回复：陈旧响应在途
    fireEvent.click(within(dialog).getByRole("button", { name: "展开更多回复" }));
    await waitFor(() => {
      expect(
        api.repliesCalls.filter((url) => url.includes("after=99")).length,
      ).toBe(1);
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
      expect(
        api.repliesCalls.filter((url) => url.includes("after=99")).length,
      ).toBe(2);
    });

    // 陈旧响应此刻到达：整包丢弃，不得让「回复 XXX：」前缀复活
    await act(async () => {
      stalePage.resolve(
        jsonResponse({
          root: rootItem({ replyCount: 2 }),
          items: [replyItem(403, { replyTo: target })],
          nextAfter: null,
        }),
      );
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(within(dialog).getByText("回复正文-403")).toBeInTheDocument();
    });
    expect(within(dialog).queryByText("回复 成员甲：")).toBeNull();
    // 陈旧响应不得触发额外重发
    expect(
      api.repliesCalls.filter((url) => url.includes("after=99")).length,
    ).toBe(2);
  });

  it("写入与分页交叉：POST 在途时先交付已含新回复的 GET，最终回复数恰为 N+1", async () => {
    const api = installApi();
    const pageDeferred = deferred<Response>();
    const postDeferred = deferred<Response>();
    let repliesCalls = 0;
    api.state.replies = () => {
      repliesCalls += 1;
      if (repliesCalls === 1) return pageDeferred.promise;
      return Promise.resolve(
        jsonResponse({
          root: api.state.root,
          items: api.state.replyPages.first.items,
          nextAfter: null,
        }),
      );
    };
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
      pageDeferred.resolve(
        jsonResponse({
          root: rootItem({ replyCount: 1 }),
          items: [replyItem(500, { body: "交叉回复" })],
          nextAfter: null,
        }),
      );
      await Promise.resolve();
    });

    // POST 落定
    await act(async () => {
      const reply = replyItem(500, { body: "交叉回复" });
      applyServerReply(api, reply);
      postDeferred.resolve(jsonResponse(reply, 201));
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(within(dialog).getByText("相关回复共 1 条")).toBeInTheDocument();
    });
    expect(
      within(dialog).getAllByText("交叉回复").length,
    ).toBe(1);
  });

  it("末页他人删除：本地条数与服务端不符时从第 1 页重建，发表目标复位且线程草稿保留", async () => {
    const api = installApi();
    const range = (from: number, to: number) => {
      const items = [];
      for (let id = from; id <= to; id += 1) items.push(replyItem(id));
      return items;
    };
    let repliesCalls = 0;
    api.state.replies = (after) => {
      repliesCalls += 1;
      if (repliesCalls === 1) {
        return Promise.resolve(
          jsonResponse({
            root: rootItem({ replyCount: 21 }),
            items: range(1, 20),
            nextAfter: 99,
          }),
        );
      }
      if (after === 99) {
        // 他人删除了 A：服务端剩 20 条，末页只剩一条
        return Promise.resolve(
          jsonResponse({
            root: rootItem({ replyCount: 20 }),
            items: [replyItem(21)],
            nextAfter: null,
          }),
        );
      }
      // 重建：第 1 页覆盖全部剩余回复（A 已被删除）
      return Promise.resolve(
        jsonResponse({
          root: rootItem({ replyCount: 20 }),
          items: range(2, 21),
          nextAfter: null,
        }),
      );
    };

    render(<NoteComments slug="cc-source-analysis" />);
    const dialog = await openThreadViaReply();
    const firstReply = (await within(dialog).findByText("回复正文-1")).closest(
      "li",
    )!;

    // 先把第 1 页的 A 选为发表目标，并写下线程草稿
    fireEvent.click(
      within(firstReply).getByRole("button", { name: "回复 访客丙" }),
    );
    fireEvent.change(panelComposer(dialog), { target: { value: "线程草稿" } });

    // 展开末页：服务端说 20 条，本地合并后 21 条
    fireEvent.click(within(dialog).getByRole("button", { name: "展开更多回复" }));

    await waitFor(() => {
      expect(threadReplyList(dialog).querySelectorAll("li").length).toBe(20);
    });
    // 重建后条目数与服务端一致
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
    api.state.root = rootItem({ replyCount: 2 });
    // 游标 = 上一页最后一条 id：第 1 页只有 402，第 2 页从 402 之后取
    api.state.replyPages = {
      first: { items: [replyItem(402, { author })], nextAfter: 402 },
      "402": {
        items: [
          replyItem(403, {
            replyTo: { id: 402, author },
          }),
        ],
        nextAfter: null,
      },
    };

    render(<NoteComments slug="cc-source-analysis" />);
    const dialog = await openThreadViaReply();
    const targetCard = (await within(dialog).findByText("回复正文-402")).closest(
      "li",
    )!;

    // 展开到第 2 页：B 引用 A
    fireEvent.click(within(dialog).getByRole("button", { name: "展开更多回复" }));
    await within(dialog).findByText("回复正文-403");
    expect(within(dialog).getByText("回复 成员甲：")).toBeInTheDocument();

    // 把 A 选为发表目标
    fireEvent.click(
      within(targetCard).getByRole("button", { name: "回复 成员甲" }),
    );
    expect(within(dialog).getByText("回复 成员甲")).toBeInTheDocument();

    // 删除 A
    fireEvent.click(within(targetCard).getByRole("button", { name: "删除" }));
    fireEvent.click(
      within(targetCard).getByRole("button", { name: "确认删除" }),
    );

    await waitFor(() => {
      expect(within(dialog).queryByText("回复正文-402")).toBeNull();
    });
    // 引用 A 的前缀清空、发表目标复位
    expect(within(dialog).queryByText("回复 成员甲：")).toBeNull();
    expect(within(dialog).queryByText("回复 成员甲")).toBeNull();
    // 摘要刷新
    await waitFor(() => {
      expect(within(dialog).getByText("相关回复共 1 条")).toBeInTheDocument();
    });
  });

  it("权威摘要刷新只覆盖 root、不写 nextAfter：游标不被重发响应改写", async () => {
    const api = installApi();
    let page1Calls = 0;
    api.state.replies = () => {
      page1Calls += 1;
      if (page1Calls === 1) {
        // 首屏：服务端游标 99
        return Promise.resolve({
          root: rootItem({ replyCount: 1 }),
          items: [replyItem(402)],
          nextAfter: 99,
        });
      }
      // 结算后的权威刷新：服务端此时已有更多回复（游标 199），但刷新不得写游标
      return Promise.resolve({
        root: rootItem({ replyCount: 2 }),
        items: [replyItem(402)],
        nextAfter: 199,
      });
    };

    render(<NoteComments slug="cc-source-analysis" />);
    const dialog = await openThreadViaReply();
    await within(dialog).findByText("回复正文-402");

    await publishReply(dialog, "触发权威刷新");
    await waitFor(() => {
      expect(within(dialog).getByText("相关回复共 2 条")).toBeInTheDocument();
    });

    // 展开更多回复仍然按服务端首屏游标 99 请求
    fireEvent.click(within(dialog).getByRole("button", { name: "展开更多回复" }));
    await waitFor(() => {
      expect(
        api.repliesCalls.some((url) => url.includes("after=99")),
      ).toBe(true);
    });
    expect(
      api.repliesCalls.some((url) => url.includes("after=199")),
    ).toBe(false);
  });

  it("末页本地条数少于权威回复数时从第 1 页重建，缺失回复可被取回", async () => {
    const api = installApi();
    let page1Calls = 0;
    api.state.replies = () => {
      page1Calls += 1;
      if (page1Calls === 1) {
        // 首屏只拿到 1 条，服务端说共有 2 条
        return Promise.resolve({
          root: rootItem({ replyCount: 2 }),
          items: [replyItem(402)],
          nextAfter: null,
        });
      }
      // 重建后拿到完整的两条
      return Promise.resolve({
        root: rootItem({ replyCount: 2 }),
        items: [replyItem(402), replyItem(403)],
        nextAfter: null,
      });
    };

    render(<NoteComments slug="cc-source-analysis" />);
    const dialog = await openThreadViaReply();

    await waitFor(() => {
      expect(threadReplyList(dialog).querySelectorAll("li").length).toBe(2);
    });
    expect(within(dialog).getByText("相关回复共 2 条")).toBeInTheDocument();
    expect(within(dialog).getByText("回复正文-403")).toBeInTheDocument();
  });

  it("刷新被第二次写入打断后再重发：被丢弃的刷新重新发出并只覆盖 root", async () => {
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
    let repliesCalls = 0;
    api.state.replies = () => {
      repliesCalls += 1;
      if (repliesCalls === 1) {
        // 面板首屏：服务端游标 99
        return Promise.resolve({
          root: api.state.root,
          items: api.state.replyPages.first.items,
          nextAfter: 99,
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
    await publishReply(dialog, "第二次写入");
    await waitFor(() => {
      expect(api.postBodies).toHaveLength(1);
    });

    // 第一次写入落定：面板发起权威刷新（响应挂起）
    await act(async () => {
      const reply = replyItem(500, { body: "第二次写入" });
      applyServerReply(api, reply);
      postDeferred.resolve(jsonResponse(reply, 201));
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(refreshQueue.length).toBeGreaterThanOrEqual(1);
    });
    const refreshCountBefore = refreshQueue.length;

    // 第二次写入落定：第一次刷新被打断
    await act(async () => {
      applyServerDelete(api, 402);
      deleteDeferred.resolve(new Response(null, { status: 204 }));
      await Promise.resolve();
    });

    // 被丢弃的刷新响应到达 → 重新发出一次刷新
    await act(async () => {
      refreshQueue[0].resolve({
        root: rootItem({ replyCount: 1 }),
        items: [],
        nextAfter: null,
      });
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(refreshQueue.length).toBeGreaterThan(refreshCountBefore);
    });

    // 重发的刷新只覆盖 root，不写 nextAfter
    await act(async () => {
      const last = refreshQueue[refreshQueue.length - 1];
      last.resolve({
        root: rootItem({ replyCount: 2 }),
        items: [],
        nextAfter: 199,
      });
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(within(dialog).getByText("相关回复共 2 条")).toBeInTheDocument();
    });
    expect(
      api.repliesCalls.some((url) => url.includes("after=199")),
    ).toBe(false);

    // 实际点击「展开更多回复」仍使用原游标 99：刷新不得改写游标
    fireEvent.click(
      within(dialog).getByRole("button", { name: "展开更多回复" }),
    );
    await waitFor(() => {
      expect(
        api.repliesCalls.some((url) => url.includes("after=99")),
      ).toBe(true);
    });
    expect(
      api.repliesCalls.some((url) => url.includes("after=199")),
    ).toBe(false);
  });

  it("写入失败后待重发的分页仍能继续：失败结算后重发同一游标并合并条目", async () => {
    const api = installApi();
    const range = (from: number, to: number) => {
      const items = [];
      for (let id = from; id <= to; id += 1) items.push(replyItem(id));
      return items;
    };
    const page2 = deferred<unknown>();
    let page2Calls = 0;
    api.state.replies = (after) => {
      if (after === 99) {
        page2Calls += 1;
        if (page2Calls === 1) return page2.promise;
        return Promise.resolve({
          root: rootItem({ replyCount: 40 }),
          items: range(21, 40),
          nextAfter: null,
        });
      }
      return Promise.resolve({
        root: rootItem({ replyCount: 40 }),
        items: range(1, 20),
        nextAfter: 99,
      });
    };
    api.state.post = () =>
      Promise.resolve(
        jsonResponse({ code: "server_error", message: "服务异常。" }, 500),
      );

    render(<NoteComments slug="cc-source-analysis" />);
    const dialog = await openThreadViaReply();
    await within(dialog).findByText("回复正文-1");

    // 展开更多回复（响应挂起），同时发表失败
    fireEvent.click(within(dialog).getByRole("button", { name: "展开更多回复" }));
    await waitFor(() => {
      expect(page2Calls).toBe(1);
    });
    await publishReply(dialog, "会失败的回复");
    await waitFor(() => {
      expect(within(dialog).getByText("服务异常。")).toBeInTheDocument();
    });

    // 失败结算后待重发的分页继续：同一游标被重发并合并
    await waitFor(() => {
      expect(page2Calls).toBe(2);
    });
    await act(async () => {
      page2.resolve({
        root: rootItem({ replyCount: 40 }),
        items: range(21, 40),
        nextAfter: null,
      });
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(within(dialog).getByText("回复正文-40")).toBeInTheDocument();
    });
    expect(threadReplyList(dialog).querySelectorAll("li").length).toBe(40);
  });

  it("发表第 41 条回复后再展开 21–40：按真实三页响应逐页推进，已发表条目不重复", async () => {
    const api = installApi();
    // 服务端快照：回复 1–40；第 41 条在测试里的发表动作落定后加入快照。
    // 分页、replyCount 与 latestReply 全部由同一份快照派生（后端分页契约）。
    let serverReplies = replyRange(1, 40);
    const afters: Array<number | null> = [];
    const pageSizes: number[] = [];
    api.state.replies = (after) => {
      afters.push(after);
      pageSizes.push(replyPageView(serverReplies, after).items.length);
      return Promise.resolve(replyPageResponse(serverReplies, after));
    };
    api.state.post = () => {
      const created = replyItem(501, { body: "第 41 条回复" });
      serverReplies = withReply(serverReplies, created);
      return jsonResponse(created, 201);
    };

    render(<NoteComments slug="cc-source-analysis" />);
    const dialog = await openThreadViaReply();
    await within(dialog).findByText("回复正文-1");

    // 先发表第 41 条
    await publishReply(dialog, "第 41 条回复");
    await waitFor(() => {
      expect(within(dialog).getByText("第 41 条回复")).toBeInTheDocument();
    });

    // 再展开 21–40：第 2 页只有 20 条，游标指向第 40 条（第 41 条在下一页）
    fireEvent.click(within(dialog).getByRole("button", { name: "展开更多回复" }));
    await waitFor(() => {
      expect(within(dialog).getByText("回复正文-40")).toBeInTheDocument();
    });
    expect(
      within(dialog).getByRole("button", { name: "展开更多回复" }),
    ).toBeInTheDocument();

    // 再展开第 3 页：第 41 条所在页，游标到末页
    fireEvent.click(within(dialog).getByRole("button", { name: "展开更多回复" }));
    await waitFor(() => {
      expect(
        within(dialog).queryByRole("button", { name: "展开更多回复" }),
      ).toBeNull();
    });

    // 逐页断言请求游标：首屏（无游标）、结算刷新（无游标）、第 2 页 20、第 3 页 40
    expect(afters).toEqual([null, null, 20, 40]);
    // 每页最多 20 条（第 3 页只有已发表的那一条）
    expect(pageSizes.every((size) => size <= REPLY_PAGE_SIZE)).toBe(true);
    expect(pageSizes).toEqual([20, 20, 20, 1]);

    const ids = Array.from(
      threadReplyList(dialog).querySelectorAll("li[data-comment-id]"),
    ).map((el) => Number(el.getAttribute("data-comment-id")));
    expect(ids).toHaveLength(41);
    expect(ids).toEqual([...ids].sort((a, b) => a - b));
    expect(ids.slice(0, 40)).toEqual(
      Array.from({ length: 40 }, (_, i) => i + 1),
    );
    expect(ids[40]).toBe(501);
    // 已乐观插入的第 41 条不得在第 3 页重复出现
    expect(
      threadReplyList(dialog).querySelectorAll('li[data-comment-id="501"]'),
    ).toHaveLength(1);
    // 摘要与权威回复数一致
    expect(within(dialog).getByText("相关回复共 41 条")).toBeInTheDocument();
  });

  it("重建被写入打断后重发仍是替换语义：多出的旧条目被移除", async () => {
    const api = installApi();
    const serverItems = () =>
      Array.from({ length: 20 }, (_, index) => replyItem(402 + index));
    const queue: Array<Deferred<unknown>> = [];
    api.state.replies = () => {
      const pending = deferred<unknown>();
      queue.push(pending);
      return pending.promise;
    };
    let postCalls = 0;
    api.state.post = () => {
      postCalls += 1;
      return jsonResponse(
        replyItem(500 + postCalls, { body: "重建期间的回复" }),
        201,
      );
    };

    render(<NoteComments slug="cc-source-analysis" />);
    const dialog = await openThreadViaReply();

    // 首屏 21 条，权威 21 条：一致，不重建
    await act(async () => {
      queue[0].resolve({
        root: rootItem({ replyCount: 21 }),
        items: [...serverItems(), replyItem(422)],
        nextAfter: null,
      });
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(threadReplyList(dialog).querySelectorAll("li").length).toBe(21);
    });

    // 发表一条：乐观计数 22，落定后发起权威刷新
    await publishReply(dialog, "重建期间的回复");
    await waitFor(() => {
      expect(queue.length).toBe(2);
    });

    // 权威刷新只覆盖前一页（还有后续页）：他人删除了 422 并发表了 423。
    // 条数不是唯一判据——已加载区间的条目身份变了就必须重建。
    await act(async () => {
      queue[1].resolve({
        root: rootItem({ replyCount: 21 }),
        items: [...serverItems(), replyItem(423)],
        nextAfter: 99,
      });
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(queue.length).toBe(3);
    });

    // 重建在途时再写入一次：重建响应被丢弃，重发必须保持替换语义
    await publishReply(dialog, "第二条回复");
    await waitFor(() => {
      expect(queue.length).toBe(4);
    });
    await act(async () => {
      queue[2].resolve({
        root: rootItem({ replyCount: 21 }),
        items: [...serverItems(), replyItem(423)],
        nextAfter: null,
      });
      await Promise.resolve();
    });
    await act(async () => {
      queue[3].resolve({
        root: rootItem({ replyCount: 21 }),
        items: [...serverItems(), replyItem(423)],
        nextAfter: null,
      });
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(threadReplyList(dialog).querySelectorAll("li").length).toBe(21);
    });
    // 已被他人删除的 422 不得残留
    expect(
      threadReplyList(dialog).querySelector('li[data-comment-id="422"]'),
    ).toBeNull();
  });

  it("权威整楼响应与本地后续页冲突：直接对账并收回游标，不残留已删除回复", async () => {
    const api = installApi();
    // 服务端快照：402–441 与本地发表的 501，共 41 条。
    // 分页、replyCount 与 latestReply 全部由同一份快照派生（后端分页契约）。
    const serverReplies = replyRange(402, 441).concat([replyItem(501)]);
    let calls = 0;
    api.state.replies = (after) => {
      calls += 1;
      if (calls === 1) {
        // 首屏：还有后续页（游标 = 本页最后一条 id）
        return Promise.resolve(replyPageResponse(serverReplies, after));
      }
      // 他人删掉了后半段与 421：整楼只剩 20 条（402–420 与已发表的 501），且没有后续页
      const trimmed = serverReplies.filter(
        (item) => Number(item.id) <= 420 || Number(item.id) === 501,
      );
      return Promise.resolve(replyPageResponse(trimmed, after));
    };
    api.state.post = () =>
      jsonResponse(replyItem(501, { body: "新回复" }), 201);

    render(<NoteComments slug="cc-source-analysis" />);
    const dialog = await openThreadViaReply();
    await within(dialog).findByText("回复正文-402");
    expect(
      within(dialog).getByRole("button", { name: "展开更多回复" }),
    ).toBeInTheDocument();

    // 发表一条：落定后发起权威刷新（游标沿用已装载的位置：首屏 = 无游标）
    await publishReply(dialog, "新回复");
    await waitFor(() => {
      expect(calls).toBe(2);
    });

    // 权威响应已覆盖整楼：本地必须直接对账，多出的后续页游标一并收回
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
    expect(calls).toBe(2);
  });

  it("权威读取等量替换：他人删除的回复消失、新回复出现、失效的回复目标复位", async () => {
    const api = installApi();
    let calls = 0;
    api.state.replies = () => {
      calls += 1;
      if (calls === 1) {
        // 首屏：单页一条回复
        return Promise.resolve(
          jsonResponse({
            root: rootItem({ replyCount: 1 }),
            items: [replyItem(402)],
            nextAfter: null,
          }),
        );
      }
      // 权威读取：他人删除了 402、发表了 404，总数不变（等量替换）
      return Promise.resolve(
        jsonResponse({
          root: rootItem({ replyCount: 2 }),
          items: [
            replyItem(403, { body: "本地发表的回复" }),
            replyItem(404, { body: "他人发表的回复" }),
          ],
          nextAfter: null,
        }),
      );
    };
    api.state.post = () =>
      jsonResponse(replyItem(403, { body: "本地发表的回复" }), 201);

    render(<NoteComments slug="cc-source-analysis" />);
    const dialog = await openThreadViaReply();
    const cardA = await findCard(() => threadReplyList(dialog), "回复正文-402");

    // 把 402 选为回复目标
    fireEvent.click(
      within(cardA).getByRole("button", { name: "回复 访客丙" }),
    );
    expect(within(dialog).getByText("回复 访客丙")).toBeInTheDocument();

    // 本地发表一条：权威读取时他人已删除 402、另发表 404
    await publishReply(dialog, "本地发表的回复");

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
    // 夹具按服务端分页契约：每页 20 条、游标 = 本页最后一条 id
    // 首屏 402–421（游标 421）；第 2 页 422–441（游标 441）；第 3 页 442–446（末页）
    const range = (from: number, to: number) =>
      Array.from({ length: to - from + 1 }, (_, index) => replyItem(from + index));
    const page1 = range(402, 421);
    const page2 = range(422, 441);
    const page3 = range(442, 446);
    const calls: Array<{ after: number | null; pending: Deferred<unknown> }> = [];
    api.state.replies = (after: number | null) => {
      const pending = deferred<unknown>();
      calls.push({ after, pending });
      return pending.promise;
    };
    api.state.post = () =>
      jsonResponse(replyItem(448, { body: "本地发表的回复" }), 201);

    render(<NoteComments slug="cc-source-analysis" />);
    const dialog = await openThreadViaReply();

    // 首屏：20 条（402–421），游标 421
    await act(async () => {
      calls[0].pending.resolve({
        root: rootItem({ replyCount: 45 }),
        items: page1,
        nextAfter: 421,
      });
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(threadReplyList(dialog).querySelectorAll("li").length).toBe(20);
    });

    // 真实翻页建立额外本地条目：第 2 页 422–441，游标 441
    fireEvent.click(
      within(dialog).getByRole("button", { name: "展开更多回复" }),
    );
    await waitFor(() => {
      expect(calls.length).toBe(2);
    });
    expect(calls[1].after).toBe(421);
    await act(async () => {
      calls[1].pending.resolve({
        root: rootItem({ replyCount: 45 }),
        items: page2,
        nextAfter: 441,
      });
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
      calls[2].pending.resolve({
        root: rootItem({ replyCount: 45 }),
        items: page3,
        nextAfter: null,
      });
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
    // 末页摘要刷新带回 447、448 与第 3 页：
    await publishReply(dialog, "本地发表的回复");
    await waitFor(() => {
      expect(calls.length).toBe(4);
    });
    expect(calls[3].after).toBe(441);
    await act(async () => {
      calls[3].pending.resolve({
        root: rootItem({ replyCount: 46 }),
        items: [
          ...page3,
          replyItem(447, { body: "他人发表的回复" }),
          replyItem(448, { body: "本地发表的回复" }),
        ],
        nextAfter: null,
      });
      await Promise.resolve();
    });

    // 末页摘要刷新比出了本地未知的 447：覆盖区间身份不一致 → 从第 1 页重建
    await waitFor(() => {
      expect(calls.length).toBe(5);
    });
    expect(calls[4].after).toBeNull();

    // 旧重建随后失败：摘要已更新不代表列表已修复，必须给出「重新读取」
    await act(async () => {
      calls[4].pending.resolve(
        jsonResponse({ code: "server_error", message: "服务异常。" }, 500),
      );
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
      calls[5].pending.resolve({
        root: rootItem({ replyCount: 46 }),
        // 服务端首屏：402 已被他人删除，首屏变为 403–422（游标 422）
        items: range(403, 422),
        nextAfter: 422,
      });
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
    const { queue, replies } = deferredReplies();
    api.state.replies = replies;

    render(<NoteComments slug="cc-source-analysis" />);
    const dialog = await openThreadViaReply();

    // 首屏：23 条（402–424），还有下一页
    await act(async () => {
      queue[0].resolve({
        root: rootItem({ replyCount: 23 }),
        items: Array.from({ length: 23 }, (_, index) => replyItem(402 + index)),
        nextAfter: 421,
      });
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(threadReplyList(dialog).querySelectorAll("li").length).toBe(23);
    });

    // 展开第 2 页：服务端已删除 424，本地仍留着它
    fireEvent.click(within(dialog).getByRole("button", { name: "展开更多回复" }));
    await waitFor(() => {
      expect(queue.length).toBe(2);
    });
    await act(async () => {
      queue[1].resolve({
        root: rootItem({ replyCount: 26 }),
        items: [replyItem(422), replyItem(423), replyItem(425), replyItem(426)],
        nextAfter: 426,
      });
      await Promise.resolve();
    });

    // 身份不一致 → 从第 1 页重建（替换语义），总数相同也不放过
    await waitFor(() => {
      expect(queue.length).toBe(3);
    });
    expect(api.repliesCalls.at(-1)?.includes("after=")).toBe(false);
    await act(async () => {
      queue[2].resolve({
        root: rootItem({ replyCount: 25 }),
        items: [
          ...Array.from({ length: 22 }, (_, index) => replyItem(402 + index)),
          replyItem(425),
          replyItem(426),
          replyItem(427),
        ],
        nextAfter: null,
      });
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(threadReplyList(dialog).querySelectorAll("li").length).toBe(25);
    });
    expect(within(threadReplyList(dialog)).queryByText("回复正文-424")).toBeNull();
  });

  it("同一轮里的旧刷新后到时不得覆盖较新的分页摘要", async () => {
    const api = installApi();
    const queue: Array<Deferred<unknown>> = [];
    api.state.replies = () => {
      const pending = deferred<unknown>();
      queue.push(pending);
      return pending.promise;
    };
    api.state.post = () =>
      jsonResponse(replyItem(500, { body: "同轮回复" }), 201);

    render(<NoteComments slug="cc-source-analysis" />);
    const dialog = await openThreadViaReply();

    await act(async () => {
      queue[0].resolve({
        root: rootItem({ replyCount: 20 }),
        items: Array.from({ length: 20 }, (_, index) => replyItem(402 + index)),
        nextAfter: 20,
      });
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(within(dialog).getByText("相关回复共 20 条")).toBeInTheDocument();
    });

    // 发表 → 结算刷新（挂起）；随后展开更多回复（分页请求，同一写入序号）
    await publishReply(dialog, "同轮回复");
    await waitFor(() => {
      expect(queue.length).toBe(2);
    });
    fireEvent.click(
      within(dialog).getByRole("button", { name: "展开更多回复" }),
    );
    await waitFor(() => {
      expect(queue.length).toBe(3);
    });

    // 分页响应先到：权威摘要 22 条
    await act(async () => {
      queue[2].resolve({
        root: rootItem({ replyCount: 22 }),
        items: [replyItem(422)],
        nextAfter: null,
      });
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(within(dialog).getByText("相关回复共 22 条")).toBeInTheDocument();
    });

    // 同一轮里更早发起的刷新后到：不得把摘要改回 21 条
    await act(async () => {
      queue[1].resolve({
        root: rootItem({ replyCount: 21 }),
        items: [],
        nextAfter: null,
      });
      await Promise.resolve();
    });
    expect(within(dialog).getByText("相关回复共 22 条")).toBeInTheDocument();
  });

  it("跨游标晚到的旧刷新不得多发一次 GET，也不得把较新的分页整楼换回旧快照", async () => {
    const api = installApi();
    const calls: Array<{ after: number | null; pending: Deferred<unknown> }> = [];
    api.state.replies = (after: number | null) => {
      const pending = deferred<unknown>();
      calls.push({ after, pending });
      return pending.promise;
    };
    // 服务端快照：402–422 共 21 条；两次发表各加入一条
    let serverReplies = replyRange(402, 422);
    api.state.post = () => {
      const created = replyItem(500 + api.postBodies.length, { body: "回复" });
      serverReplies = withReply(serverReplies, created);
      return jsonResponse(created, 201);
    };

    render(<NoteComments slug="cc-source-analysis" />);
    const dialog = await openThreadViaReply();

    // 首屏：402–421，游标 421（本页最后一条 id），服务端还有 422
    await act(async () => {
      calls[0].pending.resolve(replyPageResponse(serverReplies, null));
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

    // 翻页成功：游标推进到 421，第 2 页含 422 与已发表的 501
    fireEvent.click(
      within(dialog).getByRole("button", { name: "展开更多回复" }),
    );
    await waitFor(() => {
      expect(calls.length).toBe(3);
    });
    expect(calls[2].after).toBe(421);
    await act(async () => {
      calls[2].pending.resolve(replyPageResponse(serverReplies, 421));
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(within(dialog).getByText("相关回复共 22 条")).toBeInTheDocument();
    });

    // 旧刷新晚到：服务端在两次发表之前读到的首屏（按契约最多 20 条，还有后续页）。
    // 不得把较新的分页换回旧快照，也不得多发一次 GET。
    await act(async () => {
      calls[1].pending.resolve(replyPageResponse(serverReplies, null));
      await Promise.resolve();
    });

    // 第二次发表：结算在新游标上发起权威刷新
    await publishReply(dialog, "第二次回复");
    await waitFor(() => {
      expect(calls.length).toBe(4);
    });
    expect(calls[3].after).toBe(421);
    await act(async () => {
      calls[3].pending.resolve(replyPageResponse(serverReplies, 421));
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(within(dialog).getByText("相关回复共 23 条")).toBeInTheDocument();
    });

    expect(calls.length).toBe(4);
    expect(within(dialog).getByText("相关回复共 23 条")).toBeInTheDocument();
    // 回复 ID 不回退：较新的分页与两次发表的回复都还在
    const ids = Array.from(
      threadReplyList(dialog).querySelectorAll("li[data-comment-id]"),
    ).map((el) => Number(el.getAttribute("data-comment-id")));
    expect(ids).toEqual([
      ...Array.from({ length: 21 }, (_, index) => 402 + index),
      501,
      502,
    ]);
    // 游标不回退：末页仍然没有「展开更多回复」
    expect(
      within(dialog).queryByRole("button", { name: "展开更多回复" }),
    ).toBeNull();
  });

  it("旧首屏请求晚到的 500 不把面板切回错误态", async () => {
    const api = installApi();
    const queue: Array<Deferred<unknown>> = [];
    api.state.replies = () => {
      const pending = deferred<unknown>();
      queue.push(pending);
      return pending.promise;
    };
    api.state.post = () =>
      jsonResponse(replyItem(500, { body: "先发表" }), 201);

    render(<NoteComments slug="cc-source-analysis" />);
    const dialog = await openThreadViaReply();

    // 首屏在途时发表回复：结算重发的首屏先成功
    await publishReply(dialog, "先发表");
    await waitFor(() => {
      expect(queue.length).toBe(2);
    });
    await act(async () => {
      queue[1].resolve({
        root: rootItem({ replyCount: 1 }),
        items: [replyItem(500, { body: "先发表" })],
        nextAfter: null,
      });
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(within(dialog).getByText("相关回复共 1 条")).toBeInTheDocument();
    });

    // 旧首屏随后返回 500：不得把面板切回错误态，也不得回退列表
    await act(async () => {
      queue[0].resolve(
        jsonResponse({ code: "server_error", message: "服务异常。" }, 500),
      );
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
    const queue: Array<Deferred<unknown>> = [];
    api.state.replies = () => {
      const pending = deferred<unknown>();
      queue.push(pending);
      return pending.promise;
    };
    api.state.post = () =>
      jsonResponse(replyItem(500, { body: "先发表" }), 201);

    render(<NoteComments slug="cc-source-analysis" />);
    const dialog = await openThreadViaReply();

    await act(async () => {
      queue[0].resolve({
        root: rootItem({ replyCount: 20 }),
        items: Array.from({ length: 20 }, (_, index) => replyItem(402 + index)),
        nextAfter: 20,
      });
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
      expect(queue.length).toBe(2);
    });

    // 发表回复：结算重发同一游标
    await publishReply(dialog, "先发表");
    await waitFor(() => {
      expect(queue.length).toBe(3);
    });

    // 旧分页请求返回 500：不得解锁分页、不得写错误提示
    await act(async () => {
      queue[1].resolve(
        jsonResponse({ code: "server_error", message: "服务异常。" }, 500),
      );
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
      queue[2].resolve({
        root: rootItem({ replyCount: 21 }),
        items: Array.from({ length: 20 }, (_, index) => replyItem(402 + index)),
        nextAfter: null,
      });
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(within(dialog).getByText("相关回复共 21 条")).toBeInTheDocument();
    });
  });

  it("旧首屏尚未返回时被替代：再次结算不得重发首屏，末页游标不回退", async () => {
    const api = installApi();
    const queue: Array<Deferred<unknown>> = [];
    api.state.replies = () => {
      const pending = deferred<unknown>();
      queue.push(pending);
      return pending.promise;
    };
    // 服务端快照：402–422 共 21 条；每次发表加入一条
    let serverReplies = replyRange(402, 422);
    let postCalls = 0;
    api.state.post = () => {
      postCalls += 1;
      const created = replyItem(500 + postCalls, { body: "第 " + postCalls + " 次回复" });
      serverReplies = withReply(serverReplies, created);
      return jsonResponse(created, 201);
    };

    render(<NoteComments slug="cc-source-analysis" />);
    const dialog = await openThreadViaReply();

    // 第一次发表：结算重发的首屏（替代仍挂起的旧首屏）先成功
    await publishReply(dialog, "第一次回复");
    await waitFor(() => {
      expect(queue.length).toBe(2);
    });
    await act(async () => {
      queue[1].resolve(replyPageResponse(serverReplies, null));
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
      expect(queue.length).toBe(3);
    });
    await act(async () => {
      queue[2].resolve(replyPageResponse(serverReplies, 421));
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
      expect(queue.length).toBe(4);
    });
    await act(async () => {
      queue[3].resolve(replyPageResponse(serverReplies, 421));
      await Promise.resolve();
    });

    // 末页游标不回退：既不重发首屏分页，也不重新出现「展开更多回复」
    expect(
      api.repliesCalls.filter((url) => !url.includes("after=")).length,
    ).toBe(firstPageCallsBefore);
    expect(
      within(dialog).queryByRole("button", { name: "展开更多回复" }),
    ).toBeNull();
  });  it("不同游标的旧 refresh 晚到不再追加一次 GET：本轮只由重发的 advance 写入摘要与游标", async () => {
    const api = installApi();
    const queue: Array<Deferred<unknown>> = [];
    api.state.replies = () => {
      const pending = deferred<unknown>();
      queue.push(pending);
      return pending.promise;
    };
    let postCalls = 0;
    api.state.post = () => {
      postCalls += 1;
      return jsonResponse(
        replyItem(500 + postCalls, { body: "第 " + postCalls + " 次发表" }),
        201,
      );
    };

    render(<NoteComments slug="cc-source-analysis" />);
    const dialog = await openThreadViaReply();

    // 首屏：20 条，nextAfter=20
    await act(async () => {
      queue[0].resolve({
        root: rootItem({ replyCount: 20 }),
        items: Array.from({ length: 20 }, (_, index) => replyItem(402 + index)),
        nextAfter: 20,
      });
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
      expect(queue.length).toBe(2);
    });

    // 用户展开下一页：分页请求在途
    fireEvent.click(
      within(dialog).getByRole("button", { name: "展开更多回复" }),
    );
    await waitFor(() => {
      expect(queue.length).toBe(3);
    });

    // 第二次发表落定：本轮摘要刷新由分页 advance 接管
    await publishReply(dialog, "第二次发表");
    await waitFor(() => {
      expect(api.postBodies).toHaveLength(2);
    });
    await waitFor(() => {
      expect(queue.length).toBe(4);
    });

    // 旧的刷新响应晚到：已被接管作废，不得再追加一次 GET
    await act(async () => {
      queue[1].resolve({
        root: rootItem({ replyCount: 21 }),
        items: [],
        nextAfter: 99,
      });
      await Promise.resolve();
    });
    expect(queue.length).toBe(4);

    // 重发的 advance 写入摘要与游标
    await act(async () => {
      queue[3].resolve({
        root: rootItem({ replyCount: 22 }),
        items: Array.from({ length: 20 }, (_, index) => replyItem(402 + index)),
        nextAfter: null,
      });
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(within(dialog).getByText("相关回复共 22 条")).toBeInTheDocument();
    });
    expect(
      within(dialog).queryByRole("button", { name: "展开更多回复" }),
    ).toBeNull();
  });

  it("删除其他回复触发重建后：仍在后续页的发表目标不被复位", async () => {
    const api = installApi();
    api.state.session = MEMBER_SESSION;
    const author = { kind: "member", id: 7, displayName: "成员甲" };
    // 游标 = 上一页最后一条 id：第 1 页 402，第 2 页从 402 之后取 403
    api.state.root = rootItem({ replyCount: 2 });
    api.state.replyPages = {
      first: { items: [replyItem(402, { author })], nextAfter: 402 },
      "402": { items: [replyItem(403, { author })], nextAfter: null },
    };
    const queue: Array<Deferred<unknown>> = [];
    api.state.replies = (after) => {
      if (after === null) {
        const pending = deferred<unknown>();
        queue.push(pending);
        return pending.promise;
      }
      return Promise.resolve({
        root: api.state.root,
        items: api.state.replyPages["402"].items,
        nextAfter: null,
      });
    };

    render(<NoteComments slug="cc-source-analysis" />);
    const dialog = await openThreadViaReply();

    // 首屏
    await act(async () => {
      queue[0].resolve({
        root: rootItem({ replyCount: 2 }),
        items: api.state.replyPages.first.items,
        nextAfter: 402,
      });
      await Promise.resolve();
    });
    // 展开到末页：两条回复都在列
    fireEvent.click(
      within(dialog).getByRole("button", { name: "展开更多回复" }),
    );
    await waitFor(() => {
      expect(threadReplyList(dialog).querySelectorAll("li").length).toBe(2);
    });

    // 选中第二页的 403 作为回复目标
    const targetCard = (await within(dialog).findByText("回复正文-403")).closest(
      "li",
    )!;
    fireEvent.click(
      within(targetCard).getByRole("button", { name: "回复 成员甲" }),
    );
    await waitFor(() => {
      expect(within(dialog).getByText("回复 成员甲")).toBeInTheDocument();
    });

    // 他人删除一条回复：本地条数与权威回复数不符，触发从第 1 页重建
    api.state.root = rootItem({ replyCount: 1 });
    await publishReply(dialog, "重建期间的回复");
    await waitFor(() => {
      expect(queue.length).toBe(2);
    });
    await act(async () => {
      queue[1].resolve({
        root: rootItem({ replyCount: 1 }),
        items: api.state.replyPages.first.items,
        nextAfter: 402,
      });
      await Promise.resolve();
    });

    // 重建首屏仍不含 403（它在后续页）：不得据此判定删除并复位目标
    await waitFor(() => {
      expect(
        within(dialog).queryByText("回复正文-403"),
      ).toBeNull();
    });
    expect(within(dialog).getByText("回复 成员甲")).toBeInTheDocument();
    expect(
      within(dialog).queryByText(
        "被回复的评论已被删除，已改为回复主评论，请再次确认发表。",
      ),
    ).toBeNull();
  });
  it("多页重建后加载到末页：已删除的目标被复位，下一次提交省略 replyToId", async () => {
    const api = installApi();
    api.state.session = MEMBER_SESSION;
    const author = { kind: "member", id: 7, displayName: "成员甲" };
    const page1 = Array.from({ length: 20 }, (_, index) =>
      replyItem(402 + index, { author }),
    );
    const page2 = [replyItem(422, { author }), replyItem(423, { author })];
    // 游标 = 上一页最后一条 id：第 1 页 402–421（游标 421），第 2 页 422–423
    api.state.root = rootItem({ replyCount: 22 });
    api.state.replyPages = {
      first: { items: page1, nextAfter: 421 },
      "421": { items: page2, nextAfter: null },
    };
    const queue: Array<Deferred<unknown>> = [];
    api.state.replies = (after) => {
      if (after === null) {
        const pending = deferred<unknown>();
        queue.push(pending);
        return pending.promise;
      }
      return Promise.resolve({
        root: api.state.root,
        items: api.state.replyPages["421"].items,
        nextAfter: null,
      });
    };
    let postCalls = 0;
    api.state.post = () => {
      postCalls += 1;
      return jsonResponse(
        replyItem(500 + postCalls, { body: "末页之后的回复" }),
        201,
      );
    };

    render(<NoteComments slug="cc-source-analysis" />);
    const dialog = await openThreadViaReply();

    // 首屏
    await act(async () => {
      queue[0].resolve({
        root: rootItem({ replyCount: 22 }),
        items: page1,
        nextAfter: 421,
      });
      await Promise.resolve();
    });
    // 展开到末页
    fireEvent.click(
      within(dialog).getByRole("button", { name: "展开更多回复" }),
    );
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

    // 他人删除 423：本地条数与权威数不符，触发从第 1 页重建
    api.state.root = rootItem({ replyCount: 21 });
    // 服务端第 2 页也不再返回已删除的 423
    api.state.replyPages["421"] = {
      items: [replyItem(422, { author })],
      nextAfter: null,
    };
    await publishReply(dialog, "重建期间的回复");
    await waitFor(() => {
      expect(queue.length).toBe(2);
    });
    await act(async () => {
      queue[1].resolve({
        root: rootItem({ replyCount: 21 }),
        items: page1,
        nextAfter: 421,
      });
      await Promise.resolve();
    });

    // 重建首屏不含 423（仍在后续页）：目标先保留
    expect(threadReplyList(dialog).querySelectorAll("li").length).toBe(20);
    expect(within(dialog).getByText("回复 成员甲")).toBeInTheDocument();

    // 继续展开到末页：列表已完整且确实没有 423 → 复位目标并提示
    fireEvent.click(
      within(dialog).getByRole("button", { name: "展开更多回复" }),
    );
    await waitFor(() => {
      expect(
        within(dialog).getByText(
          "被回复的评论已被删除，已改为回复主评论，请再次确认发表。",
        ),
      ).toBeInTheDocument();
    });
    expect(within(dialog).queryByText("回复 成员甲")).toBeNull();

    // 下一次提交省略 replyToId
    await publishReply(dialog, "末页之后的回复");
    await waitFor(() => {
      expect(api.postBodies).toHaveLength(2);
    });
    expect(api.postBodies[1].replyToId).toBeUndefined();
    expect(api.postBodies[1].parentId).toBe(401);
  });

  it("跨游标的旧刷新返回 500：较新的分页成功后不出现错误提示", async () => {
    const api = installApi();
    const queue: Array<Deferred<unknown>> = [];
    api.state.replies = () => {
      const pending = deferred<unknown>();
      queue.push(pending);
      return pending.promise;
    };
    api.state.post = () =>
      jsonResponse(replyItem(500, { body: "同轮回复" }), 201);

    render(<NoteComments slug="cc-source-analysis" />);
    const dialog = await openThreadViaReply();

    await act(async () => {
      queue[0].resolve({
        root: rootItem({ replyCount: 20 }),
        items: Array.from({ length: 20 }, (_, index) => replyItem(402 + index)),
        nextAfter: 20,
      });
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(within(dialog).getByText("相关回复共 20 条")).toBeInTheDocument();
    });

    // 发表 → 结算刷新（挂起）；随后展开更多回复（分页请求，另一游标）
    await publishReply(dialog, "同轮回复");
    await waitFor(() => {
      expect(queue.length).toBe(2);
    });
    fireEvent.click(
      within(dialog).getByRole("button", { name: "展开更多回复" }),
    );
    await waitFor(() => {
      expect(queue.length).toBe(3);
    });

    // 较新的分页先到：已到末页
    await act(async () => {
      queue[2].resolve({
        root: rootItem({ replyCount: 22 }),
        items: [replyItem(422)],
        nextAfter: null,
      });
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(within(dialog).getByText("相关回复共 22 条")).toBeInTheDocument();
    });

    // 同一轮里更早发起的刷新返回 500：不得再显示无法读取的提示
    await act(async () => {
      queue[1].resolve(
        jsonResponse({ code: "server_error", message: "服务异常。" }, 500),
      );
      await Promise.resolve();
    });
    expect(
      within(dialog).queryByText("更多回复暂时无法读取，请重试。"),
    ).toBeNull();
    expect(within(dialog).getByText("相关回复共 22 条")).toBeInTheDocument();
  });

  it("跨游标的旧刷新在第二次写入期间返回并入队：权威分页成功后仍无额外 GET", async () => {
    const api = installApi();
    const queue: Array<Deferred<unknown>> = [];
    api.state.replies = () => {
      const pending = deferred<unknown>();
      queue.push(pending);
      return pending.promise;
    };
    const postDeferred = deferred<Response>();
    let postCalls = 0;
    api.state.post = () => {
      postCalls += 1;
      if (postCalls === 1) {
        return Promise.resolve(
          jsonResponse(replyItem(500, { body: "第一次回复" }), 201),
        );
      }
      return postDeferred.promise;
    };

    render(<NoteComments slug="cc-source-analysis" />);
    const dialog = await openThreadViaReply();

    // 首屏：402–421，游标 421（本页最后一条 id），服务端还有 422
    await act(async () => {
      queue[0].resolve({
        root: rootItem({ replyCount: 21 }),
        items: Array.from({ length: 20 }, (_, index) => replyItem(402 + index)),
        nextAfter: 421,
      });
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(within(dialog).getByText("相关回复共 21 条")).toBeInTheDocument();
    });

    // 第一次发表：结算刷新（挂起）
    await publishReply(dialog, "第一次回复");
    await waitFor(() => {
      expect(queue.length).toBe(2);
    });

    // 翻页在途（另一游标）
    fireEvent.click(
      within(dialog).getByRole("button", { name: "展开更多回复" }),
    );
    await waitFor(() => {
      expect(queue.length).toBe(3);
    });

    // 第二次发表：写入在途
    await publishReply(dialog, "第二次回复");
    await waitFor(() => {
      expect(api.postBodies).toHaveLength(2);
    });

    // 旧的刷新在第二次写入期间返回：进入待重发队列
    await act(async () => {
      queue[1].resolve({
        root: rootItem({ replyCount: 22 }),
        items: Array.from({ length: 20 }, (_, index) => replyItem(402 + index)),
        nextAfter: 421,
      });
      await Promise.resolve();
    });
    expect(queue.length).toBe(3);

    // 第二次写入落定：结算选中另一游标的 advance
    await act(async () => {
      postDeferred.resolve(
        jsonResponse(replyItem(501, { body: "第二次回复" }), 201),
      );
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(queue.length).toBe(4);
    });

    // advance 成功后不得再多发一次 GET
    await act(async () => {
      queue[3].resolve({
        root: rootItem({ replyCount: 23 }),
        items: [
          replyItem(422),
          replyItem(500, { body: "第一次回复" }),
          replyItem(501, { body: "第二次回复" }),
        ],
        nextAfter: null,
      });
      await Promise.resolve();
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(queue.length).toBe(4);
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

  it("首屏 GET 在写入落定前失败：落定后只重发一次首屏，列表恢复且新回复可见", async () => {
    const api = installApi();
    const queue: Array<Deferred<unknown>> = [];
    api.state.replies = () => {
      const pending = deferred<unknown>();
      queue.push(pending);
      return pending.promise;
    };
    const postDeferred = deferred<Response>();
    api.state.post = () => postDeferred.promise;

    render(<NoteComments slug="cc-source-analysis" />);
    const dialog = await openThreadViaReply();
    await waitFor(() => {
      expect(queue.length).toBe(1);
    });

    // 首屏尚未返回时发表：写入在途
    await publishReply(dialog, "先发表的回复");
    await waitFor(() => {
      expect(api.postBodies).toHaveLength(1);
    });

    // 首屏 GET 此时返回 500：写入期间不得写错误态
    await act(async () => {
      queue[0].resolve(
        jsonResponse({ code: "server_error", message: "服务异常。" }, 500),
      );
      await Promise.resolve();
    });
    expect(
      within(dialog).queryByText("回复暂时无法读取，请稍后重试。"),
    ).toBeNull();

    // 写入落定：结算重发首屏（只重发一次）
    await act(async () => {
      postDeferred.resolve(
        jsonResponse(replyItem(500, { body: "先发表的回复" }), 201),
      );
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(queue.length).toBe(2);
    });

    // 重发的首屏返回：列表恢复且新回复可见
    await act(async () => {
      queue[1].resolve({
        root: rootItem({ replyCount: 1 }),
        items: [replyItem(500)],
        nextAfter: null,
      });
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(within(dialog).getByText("相关回复共 1 条")).toBeInTheDocument();
    });
    expect(within(dialog).getByText("回复正文-500")).toBeInTheDocument();
    expect(
      within(dialog).queryByText("回复暂时无法读取，请稍后重试。"),
    ).toBeNull();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(queue.length).toBe(2);
  });

  it("首屏 500 先于用户提交：结算按首屏类型重发一次，错误态消失且新回复可见", async () => {
    const api = installApi();
    const queue: Array<Deferred<unknown>> = [];
    api.state.replies = () => {
      const pending = deferred<unknown>();
      queue.push(pending);
      return pending.promise;
    };

    render(<NoteComments slug="cc-source-analysis" />);
    const dialog = await openThreadViaReply();
    await waitFor(() => {
      expect(queue.length).toBe(1);
    });

    // 首屏 500 先于用户提交：面板已进入错误态（首屏尚未成功装载过列表）
    await act(async () => {
      queue[0].resolve(
        jsonResponse({ code: "server_error", message: "服务异常。" }, 500),
      );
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
      expect(queue.length).toBe(2);
    });

    // 重发的首屏返回：错误态消失，新回复可见
    await act(async () => {
      queue[1].resolve({
        root: rootItem({ replyCount: 1 }),
        items: [replyItem(501, { body: "首屏失败后发表的回复" })],
        nextAfter: null,
      });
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
    expect(queue.length).toBe(2);
  });

  it("末页结算后的摘要读取失败：给出重试入口，权威读取成功后提示消失", async () => {
    const api = installApi();
    const queue: Array<Deferred<unknown>> = [];
    api.state.replies = () => {
      const pending = deferred<unknown>();
      queue.push(pending);
      return pending.promise;
    };

    render(<NoteComments slug="cc-source-analysis" />);
    const dialog = await openThreadViaReply();
    await act(async () => {
      queue[0].resolve({
        root: rootItem({ replyCount: 0 }),
        items: [],
        nextAfter: null,
      });
      await Promise.resolve();
    });

    // 发表后结算的摘要读取返回 500
    await publishReply(dialog, "摘要读取失败的回复");
    await waitFor(() => {
      expect(queue.length).toBe(2);
    });
    await act(async () => {
      queue[1].resolve(
        jsonResponse({ code: "server_error", message: "服务异常。" }, 500),
      );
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
    fireEvent.click(within(dialog).getByRole("button", { name: "重试读取摘要" }));
    await waitFor(() => {
      expect(queue.length).toBe(3);
    });
    await act(async () => {
      queue[2].resolve({
        root: rootItem({ replyCount: 1 }),
        items: [replyItem(501, { body: "摘要读取失败的回复" })],
        nextAfter: null,
      });
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(
        within(dialog).queryByText("回复摘要暂时无法读取，请重试。"),
      ).toBeNull();
    });
  });

  it("删除已被他人删除的回复（404）：不乐观减计数，权威刷新挂起时计数仍正确", async () => {
    const api = installApi();
    api.state.session = MEMBER_SESSION;
    const author = { kind: "member", id: 7, displayName: "成员甲" };
    const queue: Array<Deferred<unknown>> = [];
    api.state.replies = () => {
      const pending = deferred<unknown>();
      queue.push(pending);
      return pending.promise;
    };
    // A 已被他人删除：服务端对删除请求回 404
    api.state.remove = () =>
      jsonResponse(
        { code: "comment_not_found", message: "未找到对应的评论。" },
        404,
      );

    render(<NoteComments slug="cc-source-analysis" />);
    const dialog = await openThreadViaReply();

    // 首屏：A、B，还有下一页
    await act(async () => {
      queue[0].resolve({
        root: rootItem({ replyCount: 3 }),
        items: [replyItem(402, { author }), replyItem(403, { author })],
        nextAfter: 10,
      });
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(threadReplyList(dialog).querySelectorAll("li").length).toBe(2);
    });

    // 中间页：权威总数已扣除 A（他人删除），本地合并后仍持有 A
    fireEvent.click(within(dialog).getByRole("button", { name: "展开更多回复" }));
    await waitFor(() => {
      expect(queue.length).toBe(2);
    });
    await act(async () => {
      queue[1].resolve({
        root: rootItem({ replyCount: 2 }),
        items: [replyItem(404, { author })],
        nextAfter: 20,
      });
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(threadReplyList(dialog).querySelectorAll("li").length).toBe(3);
    });
    expect(within(dialog).getByText("相关回复共 2 条")).toBeInTheDocument();

    // 删除 A：服务端回 404（目标已不存在）
    const cardA = await findCard(() => threadReplyList(dialog), "回复正文-402");
    fireEvent.click(within(cardA).getByRole("button", { name: "删除" }));
    fireEvent.click(within(cardA).getByRole("button", { name: "确认删除" }));

    // 条目被清理，但回复数不再乐观减一：权威总数已经扣过 A
    await waitFor(() => {
      expect(threadReplyList(dialog).querySelectorAll("li").length).toBe(2);
    });
    expect(within(dialog).getByText("相关回复共 2 条")).toBeInTheDocument();

    // 结算后的权威刷新挂起：错误的计数不会先出现
    await waitFor(() => {
      expect(queue.length).toBe(3);
    });
    expect(within(dialog).getByText("相关回复共 2 条")).toBeInTheDocument();
  });

  it("末页重建失败后发表：结算只发一次不带 after 的恢复 GET 并退出错误态", async () => {
    const api = installApi();
    const queue: Array<Deferred<unknown>> = [];
    const afters: Array<number | null> = [];
    api.state.replies = (after) => {
      afters.push(after);
      const pending = deferred<unknown>();
      queue.push(pending);
      return pending.promise;
    };

    render(<NoteComments slug="cc-source-analysis" />);
    const dialog = await openThreadViaReply();

    // 首屏：20 条回复，还有下一页
    await act(async () => {
      queue[0].resolve({
        root: rootItem({ replyCount: 21 }),
        items: Array.from({ length: 20 }, (_, index) => replyItem(400 + index)),
        nextAfter: 20,
      });
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(threadReplyList(dialog).querySelectorAll("li").length).toBe(20);
    });

    // 展开更多：加载到末页，游标变成 20
    fireEvent.click(within(dialog).getByRole("button", { name: "展开更多回复" }));
    await waitFor(() => {
      expect(queue.length).toBe(2);
    });
    await act(async () => {
      queue[1].resolve({
        root: rootItem({ replyCount: 20 }),
        items: [replyItem(420)],
        nextAfter: null,
      });
      await Promise.resolve();
    });

    // 末页条数与权威回复数不符：触发从第 1 页替换重建
    await waitFor(() => {
      expect(queue.length).toBe(3);
    });
    expect(afters[2]).toBeNull();

    // 重建 500：面板进入错误态
    await act(async () => {
      queue[2].resolve(
        jsonResponse({ code: "server_error", message: "服务异常。" }, 500),
      );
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
      expect(queue.length).toBe(4);
    });
    expect(afters[3]).toBeNull();

    // 恢复请求返回：错误态退出，列表按重建语义整体替换
    await act(async () => {
      queue[3].resolve({
        root: rootItem({ replyCount: 2 }),
        items: [replyItem(430), replyItem(501)],
        nextAfter: null,
      });
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(within(dialog).getByText("相关回复共 2 条")).toBeInTheDocument();
    });
    expect(
      within(dialog).queryByText("回复暂时无法读取，请稍后重试。"),
    ).toBeNull();
    expect(threadReplyList(dialog).querySelectorAll("li").length).toBe(2);
    expect(within(dialog).getByText("回复正文-430")).toBeInTheDocument();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(queue.length).toBe(4);
  });

  it("重建失败后手动重试仍按重建替换列表", async () => {
    const api = installApi();
    const queue: Array<Deferred<unknown>> = [];
    api.state.replies = () => {
      const pending = deferred<unknown>();
      queue.push(pending);
      return pending.promise;
    };

    render(<NoteComments slug="cc-source-analysis" />);
    const dialog = await openThreadViaReply();

    // 首屏条数与权威回复数不符：触发从第 1 页替换重建
    await act(async () => {
      queue[0].resolve({
        root: rootItem({ replyCount: 2 }),
        items: [replyItem(402), replyItem(403), replyItem(404)],
        nextAfter: null,
      });
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(queue.length).toBe(2);
    });
    expect(within(dialog).getByText("回复正文-404")).toBeInTheDocument();

    // 重建失败：错误态给出「重新读取」
    await act(async () => {
      queue[1].resolve(
        jsonResponse({ code: "server_error", message: "服务异常。" }, 500),
      );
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
      expect(queue.length).toBe(3);
    });
    await act(async () => {
      queue[2].resolve({
        root: rootItem({ replyCount: 2 }),
        items: [replyItem(402), replyItem(403)],
        nextAfter: null,
      });
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(within(dialog).queryByText("回复正文-404")).toBeNull();
    });
    expect(within(dialog).getByText("回复正文-402")).toBeInTheDocument();
  });

  it("跨游标的 refresh 先返回时翻页按钮仍锁定", async () => {
    const api = installApi();
    const queue: Array<Deferred<unknown>> = [];
    api.state.replies = () => {
      const pending = deferred<unknown>();
      queue.push(pending);
      return pending.promise;
    };
    api.state.post = () =>
      jsonResponse(replyItem(500, { body: "同轮回复" }), 201);

    render(<NoteComments slug="cc-source-analysis" />);
    const dialog = await openThreadViaReply();

    await act(async () => {
      queue[0].resolve({
        root: rootItem({ replyCount: 40 }),
        items: Array.from({ length: 20 }, (_, index) => replyItem(402 + index)),
        nextAfter: 20,
      });
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(within(dialog).getByText("相关回复共 40 条")).toBeInTheDocument();
    });

    // 加载第二页
    fireEvent.click(
      within(dialog).getByRole("button", { name: "展开更多回复" }),
    );
    await waitFor(() => {
      expect(queue.length).toBe(2);
    });
    await act(async () => {
      queue[1].resolve({
        root: rootItem({ replyCount: 40 }),
        items: Array.from({ length: 20 }, (_, index) => replyItem(422 + index)),
        nextAfter: 40,
      });
      await Promise.resolve();
    });

    // 发表：结算刷新在第二页的游标上发起（挂起）
    await publishReply(dialog, "同轮回复");
    await waitFor(() => {
      expect(queue.length).toBe(3);
    });

    // 展开第三页（另一游标），此时按钮锁定
    fireEvent.click(
      within(dialog).getByRole("button", { name: "展开更多回复" }),
    );
    await waitFor(() => {
      expect(queue.length).toBe(4);
    });
    expect(
      within(dialog).getByRole("button", { name: "正在读取更多回复…" }),
    ).toBeDisabled();

    // 摘要刷新先返回：不得提前解锁第三页按钮
    await act(async () => {
      queue[2].resolve({
        root: rootItem({ replyCount: 41 }),
        items: [],
        nextAfter: null,
      });
      await Promise.resolve();
    });
    expect(
      within(dialog).getByRole("button", { name: "正在读取更多回复…" }),
    ).toBeDisabled();

    // 第三页返回后才解锁
    await act(async () => {
      queue[3].resolve({
        root: rootItem({ replyCount: 41 }),
        items: [replyItem(442)],
        nextAfter: null,
      });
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
    const queue: Array<Deferred<unknown>> = [];
    api.state.replies = () => {
      const pending = deferred<unknown>();
      queue.push(pending);
      return pending.promise;
    };

    render(<NoteComments slug="cc-source-analysis" />);
    const dialog = await openThreadViaReply();
    // 首屏还有后续页：翻页入口存在
    await act(async () => {
      queue[0].resolve({
        root: rootItem({ replyCount: 1 }),
        items: [replyItem(402)],
        nextAfter: 20,
      });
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
      expect(queue.length).toBe(2);
    });
    await act(async () => {
      queue[1].resolve(
        jsonResponse({ code: "server_error", message: "服务异常。" }, 500),
      );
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
      expect(queue.length).toBe(3);
    });

    // 再点「重试读取摘要」：后发的摘要请求先成功
    fireEvent.click(
      within(dialog).getByRole("button", { name: "重试读取摘要" }),
    );
    await waitFor(() => {
      expect(queue.length).toBe(4);
    });
    await act(async () => {
      queue[3].resolve({
        root: rootItem({ replyCount: 2 }),
        items: [replyItem(402)],
        nextAfter: 20,
      });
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
      queue[2].resolve(
        jsonResponse({ code: "server_error", message: "服务异常。" }, 500),
      );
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
      expect(queue.length).toBe(5);
    });
  });

  it("迟到的整楼刷新不得回退较新的分页：回复 ID、发表目标与游标都不回退", async () => {
    const api = installApi();
    // 夹具按服务端契约分页：游标 = 本页最后一条 id
    // 首屏：402-404（游标 404，服务端还有 405）
    // 第 2 页（after=404）：405 与已发表的 501
    // 迟到的整楼刷新：服务端在本次发表提交前读到的旧快照（整楼，无后续页）
    const calls: Array<{ after: number | null; pending: Deferred<unknown> }> = [];
    api.state.replies = (after: number | null) => {
      const pending = deferred<unknown>();
      calls.push({ after, pending });
      return pending.promise;
    };
    api.state.post = () => jsonResponse(replyItem(501, { body: "新回复" }), 201);

    render(<NoteComments slug="cc-source-analysis" />);
    const dialog = await openThreadViaReply();

    // 首屏
    await act(async () => {
      calls[0].pending.resolve({
        root: rootItem({ replyCount: 4 }),
        items: [replyItem(402), replyItem(403), replyItem(404)],
        nextAfter: 404,
      });
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(threadReplyList(dialog).querySelectorAll("li").length).toBe(3);
    });

    // 发表一条回复：结算在首屏游标上发起权威刷新（挂起）
    await publishReply(dialog, "新回复");
    await waitFor(() => {
      expect(calls.length).toBe(2);
    });
    expect(calls[1].after).toBeNull();

    // 展开到末页：405 与已发表的 501
    fireEvent.click(
      within(dialog).getByRole("button", { name: "展开更多回复" }),
    );
    await waitFor(() => {
      expect(calls.length).toBe(3);
    });
    expect(calls[2].after).toBe(404);
    await act(async () => {
      calls[2].pending.resolve({
        root: rootItem({ replyCount: 5 }),
        items: [replyItem(405), replyItem(501, { body: "新回复" })],
        nextAfter: null,
      });
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(threadReplyList(dialog).querySelectorAll("li").length).toBe(5);
    });

    // 选中新页里的回复作为发表目标
    const targetCard = await waitFor(() => {
      const card = threadReplyList(dialog).querySelector(
        'li[data-comment-id="501"]',
      );
      if (!card) throw new Error("未找到新页里的回复 501");
      return card as HTMLElement;
    });
    fireEvent.click(
      within(targetCard).getByRole("button", { name: "回复 访客丙" }),
    );
    expect(within(dialog).getByText("回复 访客丙")).toBeInTheDocument();

    // 迟到的整楼刷新到达：服务端在本次发表提交前读到的旧快照
    await act(async () => {
      calls[1].pending.resolve({
        root: rootItem({ replyCount: 4 }),
        items: [replyItem(402), replyItem(403), replyItem(404)],
        nextAfter: null,
      });
      await Promise.resolve();
    });

    // 回复 ID 不回退：较新的分页与已发表的回复都还在
    const ids = Array.from(
      threadReplyList(dialog).querySelectorAll("li[data-comment-id]"),
    ).map((el) => Number(el.getAttribute("data-comment-id")));
    expect(ids).toEqual([402, 403, 404, 405, 501]);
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

  it("首屏首条被他人删除、刷新仍有后续页：被删条目与指向它的引用前缀一并清理", async () => {
    const api = installApi();
    const author = { kind: "member" as const, id: 7, displayName: "成员甲" };
    // 服务端分页契约：游标 = 本页最后一条 id，每页 20 条
    // 首屏：402-421（游标 421）；403 引用 402
    // 402 被他人删除后首屏变为 403-422（游标 422，仍有后续页）
    const firstPage = Array.from({ length: 20 }, (_, index) =>
      replyItem(402 + index, {
        author,
        ...(index === 1 ? { replyTo: { id: 402, author } } : {}),
      }),
    );
    const afterDelete = Array.from({ length: 20 }, (_, index) =>
      replyItem(403 + index, { author }),
    );
    let repliesCalls = 0;
    api.state.replies = () => {
      repliesCalls += 1;
      if (repliesCalls === 1) {
        return Promise.resolve({
          root: rootItem({ replyCount: 22 }),
          items: firstPage,
          nextAfter: 421,
        });
      }
      // 402 被他人删除后的首屏：仍有后续页
      return Promise.resolve({
        root: rootItem({ replyCount: 22 }),
        items: afterDelete,
        nextAfter: 422,
      });
    };

    render(<NoteComments slug="cc-source-analysis" />);
    const dialog = await openThreadViaReply();
    await within(dialog).findByText("回复正文-402");
    // 403 引用 402：前缀先在列
    expect(within(dialog).getByText("回复 成员甲：")).toBeInTheDocument();

    // 发表一条回复：结算刷新拿到删除后的首屏（首条已被他人删除）
    await publishReply(dialog, "触发刷新");
    await waitFor(() => {
      expect(repliesCalls).toBe(2);
    });

    // 覆盖区间按服务端契约判定：首条落在区间内却不在权威响应里 → 必须重建
    await waitFor(() => {
      expect(repliesCalls).toBe(3);
    });
    expect(api.repliesCalls.at(-1)?.includes("after=")).toBe(false);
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
    // 夹具按服务端分页契约：每页 20 条、游标 = 本页最后一条 id
    // 首屏 402–421（游标 421）；第 2 页 422–441（游标 441）
    // 第 3 页 442–461（游标 461）；第 4 页 462–466（末页）
    const range = (from: number, to: number) =>
      Array.from({ length: to - from + 1 }, (_, index) => replyItem(from + index));
    const page1 = range(402, 421);
    const page2 = range(422, 441);
    const page3 = range(442, 461);
    const page4 = range(462, 466);
    const calls: Array<{ after: number | null; pending: Deferred<unknown> }> = [];
    api.state.replies = (after: number | null) => {
      const pending = deferred<unknown>();
      calls.push({ after, pending });
      return pending.promise;
    };
    api.state.post = () =>
      jsonResponse(replyItem(467, { body: "本地发表的回复" }), 201);

    render(<NoteComments slug="cc-source-analysis" />);
    const dialog = await openThreadViaReply();

    // 首屏
    await act(async () => {
      calls[0].pending.resolve({
        root: rootItem({ replyCount: 65 }),
        items: page1,
        nextAfter: 421,
      });
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(threadReplyList(dialog).querySelectorAll("li").length).toBe(20);
    });

    // 真实翻页：第 2 页（游标 441）
    fireEvent.click(
      within(dialog).getByRole("button", { name: "展开更多回复" }),
    );
    await waitFor(() => {
      expect(calls.length).toBe(2);
    });
    expect(calls[1].after).toBe(421);
    await act(async () => {
      calls[1].pending.resolve({
        root: rootItem({ replyCount: 65 }),
        items: page2,
        nextAfter: 441,
      });
      await Promise.resolve();
    });

    // 真实翻页：第 3 页（游标 461），本地已装载 60 条
    fireEvent.click(
      within(dialog).getByRole("button", { name: "展开更多回复" }),
    );
    await waitFor(() => {
      expect(calls.length).toBe(3);
    });
    expect(calls[2].after).toBe(441);
    await act(async () => {
      calls[2].pending.resolve({
        root: rootItem({ replyCount: 65 }),
        items: page3,
        nextAfter: 461,
      });
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(threadReplyList(dialog).querySelectorAll("li").length).toBe(60);
    });

    // 他人删除第 3 页里的 445；本地发表一条 → 结算刷新（游标 441）在途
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
      calls[3].pending.resolve({
        root: rootItem({ replyCount: 64 }),
        items: range(442, 444).concat(range(446, 461)),
        nextAfter: 461,
      });
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(calls.length).toBe(6);
    });
    expect(calls[5].after).toBeNull();

    // 交付重建：服务端首屏 402–421（游标 421），列表被整份替换
    await act(async () => {
      calls[5].pending.resolve({
        root: rootItem({ replyCount: 64 }),
        items: page1,
        nextAfter: 421,
      });
      await Promise.resolve();
    });

    // 旧游标 461 属于旧列表：必须作废，并按新游标 421 重发（中间页不跳过）
    await waitFor(() => {
      expect(calls.length).toBe(7);
    });
    expect(calls[6].after).toBe(421);
    await act(async () => {
      calls[6].pending.resolve({
        root: rootItem({ replyCount: 64 }),
        items: page2,
        nextAfter: 441,
      });
      await Promise.resolve();
    });

    // 旧列表版本的迟到响应（第 4 页，游标 461）不得落地
    await act(async () => {
      calls[4].pending.resolve({
        root: rootItem({ replyCount: 64 }),
        items: page4,
        nextAfter: null,
      });
      await Promise.resolve();
    });

    // 最终回复 ID 连续且无缺失：中间页 422–441 完整取回，旧页不得混入
    await waitFor(() => {
      expect(threadReplyList(dialog).querySelectorAll("li").length).toBe(40);
    });
    const ids = Array.from(
      threadReplyList(dialog).querySelectorAll("li[data-comment-id]"),
    ).map((el) => Number(el.getAttribute("data-comment-id")));
    expect(ids).toEqual(range(402, 441).map((item) => item.id));
    expect(
      threadReplyList(dialog).querySelector('li[data-comment-id="462"]'),
    ).toBeNull();
  });

  it("尾页刷新遇到跨页等量替换（未知新回复落在刷新页之外）：旧回复与引用前缀消失，新回复可见", async () => {
    const api = installApi();
    const author = { kind: "member" as const, id: 7, displayName: "成员甲" };
    // 服务端快照：402–441 共 40 条；425 引用首屏的 402。
    // 首屏 402–421（游标 421）；第 2 页 422–441（末页）。
    let serverReplies = replyRange(402, 441, { author }).map((item) =>
      item.id === 425 ? { ...item, replyTo: { id: 402, author } } : item,
    );
    const calls: Array<{ after: number | null; pending: Deferred<unknown> }> = [];
    api.state.replies = (after: number | null) => {
      const pending = deferred<unknown>();
      calls.push({ after, pending });
      return pending.promise;
    };
    api.state.post = () => {
      const created = replyItem(442, { body: "本地发表的回复" });
      serverReplies = withReply(serverReplies, created);
      return jsonResponse(created, 201);
    };

    render(<NoteComments slug="cc-source-analysis" />);
    const dialog = await openThreadViaReply();

    // 首屏
    await act(async () => {
      calls[0].pending.resolve(replyPageResponse(serverReplies, null));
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
      calls[1].pending.resolve(replyPageResponse(serverReplies, 421));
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
      // 末页摘要刷新带回 422–441（还有后续页，游标 441）：443 落在刷新页之外
      calls[2].pending.resolve(replyPageResponse(serverReplies, 421));
      await Promise.resolve();
    });

    // 刷新页的条目与总数都没暴露差异（422–441 逐条一致、41 = 41），
    // 只有摘要的最新回复（443）超出这一页 → 必须重建（替换语义）
    await waitFor(() => {
      expect(calls.length).toBe(4);
    });
    expect(calls[3].after).toBeNull();
    await act(async () => {
      // 服务端首屏：402 已被他人删除，首屏变为 403–422（游标 422）
      calls[3].pending.resolve(replyPageResponse(serverReplies, null));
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
      calls[4].pending.resolve(replyPageResponse(serverReplies, 422));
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
      calls[5].pending.resolve(replyPageResponse(serverReplies, 442));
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

  it("摘要重试先成功：较新的摘要覆盖后，独立的翻页仍推进游标但不回写摘要", async () => {
    const api = installApi();
    // 夹具按服务端分页契约：每页 20 条、游标 = 本页最后一条 id
    // 首屏 402–421（游标 421）；第 2 页 422–441（末页）
    const range = (from: number, to: number) =>
      Array.from({ length: to - from + 1 }, (_, index) => replyItem(from + index));
    const page1 = range(402, 421);
    const page2 = range(422, 441);
    const calls: Array<{ after: number | null; pending: Deferred<unknown> }> = [];
    api.state.replies = (after: number | null) => {
      const pending = deferred<unknown>();
      calls.push({ after, pending });
      return pending.promise;
    };
    api.state.post = () =>
      jsonResponse(replyItem(442, { body: "本地发表的回复" }), 201);

    render(<NoteComments slug="cc-source-analysis" />);
    const dialog = await openThreadViaReply();

    // 首屏
    await act(async () => {
      calls[0].pending.resolve({
        root: rootItem({ replyCount: 40 }),
        items: page1,
        nextAfter: 421,
      });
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
      calls[1].pending.resolve(
        jsonResponse({ code: "server_error", message: "服务异常。" }, 500),
      );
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
      calls[3].pending.resolve({
        root: rootItem({ replyCount: 42 }),
        items: page1,
        nextAfter: 421,
      });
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

    // 随后成功的翻页：合并条目并推进游标，但不得回写摘要
    await act(async () => {
      calls[2].pending.resolve({
        root: rootItem({ replyCount: 41 }),
        items: page2,
        nextAfter: 441,
      });
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(threadReplyList(dialog).querySelectorAll("li").length).toBe(41);
    });
    // 摘要仍是较新的那次（42 条），没有被较旧的翻页改回 41 条
    expect(within(dialog).getByText("相关回复共 42 条")).toBeInTheDocument();

    // 游标已推进到 441：下一次翻页必须用新游标
    fireEvent.click(
      within(dialog).getByRole("button", { name: "展开更多回复" }),
    );
    await waitFor(() => {
      expect(calls.length).toBe(5);
    });
    expect(calls[4].after).toBe(441);
    await act(async () => {
      calls[4].pending.resolve({
        root: rootItem({ replyCount: 42 }),
        items: [],
        nextAfter: null,
      });
      await Promise.resolve();
    });
  });

  it("重建在途时不发普通翻页：重建不被吞掉，展开意图按新游标补发", async () => {
    const api = installApi();
    // 服务端快照：402–462 共 61 条
    let serverReplies = replyRange(402, 462);
    const calls: Array<{ after: number | null; pending: Deferred<unknown> }> = [];
    api.state.replies = (after: number | null) => {
      const pending = deferred<unknown>();
      calls.push({ after, pending });
      return pending.promise;
    };
    api.state.post = () => {
      const created = replyItem(470, { body: "本地发表的回复" });
      serverReplies = withReply(serverReplies, created);
      return jsonResponse(created, 201);
    };

    render(<NoteComments slug="cc-source-analysis" />);
    const dialog = await openThreadViaReply();

    // 首屏：402–421（游标 421）
    await act(async () => {
      calls[0].pending.resolve(replyPageResponse(serverReplies, null));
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
      calls[1].pending.resolve(replyPageResponse(serverReplies, 421));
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
      calls[2].pending.resolve(replyPageResponse(serverReplies, 421));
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
      calls[3].pending.resolve(replyPageResponse(serverReplies, null));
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
      calls[4].pending.resolve(replyPageResponse(serverReplies, 421));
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
    const calls: Array<{ after: number | null; pending: Deferred<unknown> }> = [];
    api.state.replies = (after: number | null) => {
      const pending = deferred<unknown>();
      calls.push({ after, pending });
      return pending.promise;
    };
    api.state.post = () => {
      const created = replyItem(462, { body: "本地发表的回复" });
      serverReplies = withReply(serverReplies, created);
      return jsonResponse(created, 201);
    };

    render(<NoteComments slug="cc-source-analysis" />);
    const dialog = await openThreadViaReply();

    // 三页全部装载：本地已到末页（60 条，游标停在第 3 页）
    await act(async () => {
      calls[0].pending.resolve(replyPageResponse(serverReplies, null));
      await Promise.resolve();
    });
    fireEvent.click(
      within(dialog).getByRole("button", { name: "展开更多回复" }),
    );
    await waitFor(() => {
      expect(calls.length).toBe(2);
    });
    await act(async () => {
      calls[1].pending.resolve(replyPageResponse(serverReplies, 421));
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
      calls[2].pending.resolve(replyPageResponse(serverReplies, 441));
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
      // 末页摘要刷新带回 442–461（还有后续页，游标 461）：463 落在刷新页之外
      calls[3].pending.resolve(replyPageResponse(serverReplies, 441));
      await Promise.resolve();
    });

    // 刷新页的条目与总数都没暴露差异（442–461 逐条一致、61 = 61），
    // 只有摘要的最新回复（463）超出这一页 → 必须重建
    await waitFor(() => {
      expect(calls.length).toBe(5);
    });
    expect(calls[4].after).toBeNull();
    await act(async () => {
      calls[4].pending.resolve(replyPageResponse(serverReplies, null));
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
      calls[5].pending.resolve(replyPageResponse(serverReplies, 422));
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
      calls[6].pending.resolve(replyPageResponse(serverReplies, 442));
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
      calls[7].pending.resolve(replyPageResponse(serverReplies, 462));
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

});
