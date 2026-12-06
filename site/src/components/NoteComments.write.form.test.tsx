import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { StrictMode } from "react";
import { NoteComments } from "./NoteComments";
import { resetCommentWriteStore, subscribeCommentSlugEvents } from "./commentWriteStore";
import type { CommentWriteEvent } from "./commentWriteStore";
import { MEMBER_SESSION, applyServerDelete, applyServerReply, deferred, findCard, installApi, jsonResponse, mainCommentList, openThreadViaReply, panelComposer, publishReply, replyItem, replyRange, reopenThread, rootItem, snapshotReplies, threadReplyList, withReply, withoutReply } from "./noteCommentsWriteTestKit";
import { deliverReplyPage } from "./noteCommentsWritePaginationSetup";
import type { Deferred } from "./noteCommentsWriteTestKit";

describe("札记评论楼中楼写入侧（S5）· 表单与草稿", () => {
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

  it("根评论卡渲染「回复」入口，点击后打开面板且焦点落在面板内回复输入框", async () => {
    installApi();
    render(<NoteComments slug="cc-source-analysis" />);

    const card = (await screen.findByText("根评论正文")).closest("li")!;
    const replyBtn = within(card).getByRole("button", { name: "回复 成员乙" });
    expect(replyBtn).toBeInTheDocument();

    fireEvent.click(replyBtn);
    const dialog = await screen.findByRole("dialog");
    await waitFor(() => {
      expect(panelComposer(dialog)).toHaveFocus();
    });
    expect(
      within(dialog).getByRole("button", { name: "发表回复" }),
    ).toBeInTheDocument();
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

  it("面板发表回复成功：请求携带 parentId 且省略 replyToId，主卡片摘要同步为「共 1 条回复」", async () => {
    const api = installApi();

    render(<NoteComments slug="cc-source-analysis" />);
    const dialog = await openThreadViaReply();

    await publishReply(dialog, "我的第一条回复");

    await waitFor(() => {
      expect(api.postBodies).toHaveLength(1);
    });
    expect(api.postBodies[0].parentId).toBe(401);
    expect(Object.prototype.hasOwnProperty.call(api.postBodies[0], "replyToId")).toBe(
      false,
    );

    // 面板内出现新回复，计数同步
    await waitFor(() => {
      expect(within(dialog).getByText("我的第一条回复")).toBeInTheDocument();
    });
    expect(within(dialog).getByText("相关回复共 1 条")).toBeInTheDocument();

    // 主卡片摘要同步
    await waitFor(() => {
      const card = screen
        .getAllByText("根评论正文")
        .map((el) => el.closest("li")!)
        .find((li) => li.querySelector(".note-comment-preview"))!;
      expect(
        within(card).getByRole("button", { name: "查看全部 1 条回复" }),
      ).toBeInTheDocument();
    });
  });

  it("回复他人回复时请求携带 parentId 与 replyToId，正文前显示「回复 XXX：」", async () => {
    const api = installApi();
    api.state.root = rootItem({ replyCount: 1 });
    api.state.replyPages = {
      first: {
        items: [
          replyItem(402, {
            author: { kind: "member", id: 3, displayName: "被回复者" },
          }),
        ],
        nextAfter: null,
      },
    };
    api.state.post = () => {
      const created = replyItem(503, {
        body: "回复被回复者",
        replyTo: {
          id: 402,
          author: { kind: "member", id: 3, displayName: "被回复者" },
        },
      });
      applyServerReply(api, created);
      return Promise.resolve(jsonResponse(created, 201));
    };

    render(<NoteComments slug="cc-source-analysis" />);
    const dialog = await openThreadViaReply();

    const replyCard = (await within(dialog).findByText("回复正文-402")).closest(
      "li",
    )!;
    fireEvent.click(
      within(replyCard).getByRole("button", { name: "回复 被回复者" }),
    );

    await waitFor(() => {
      expect(within(dialog).getByText("回复 被回复者")).toBeInTheDocument();
    });

    const beforeReplies = api.repliesCalls.length;
    await publishReply(dialog, "回复被回复者");

    await waitFor(() => {
      expect(api.postBodies).toHaveLength(1);
    });
    expect(api.postBodies[0].parentId).toBe(401);
    expect(api.postBodies[0].replyToId).toBe(402);

    // 权威 GET 落地后，新建回复卡渲染「回复 XXX：」前缀与正文
    await waitFor(() => {
      expect(api.repliesCalls.length).toBeGreaterThan(beforeReplies);
      expect(within(dialog).getByText("相关回复共 2 条")).toBeInTheDocument();
    });
    const createdCard = threadReplyList(dialog).querySelector(
      'li[data-comment-id="503"]',
    ) as HTMLElement | null;
    expect(createdCard).not.toBeNull();
    expect(within(createdCard!).getByText("回复 被回复者：")).toBeInTheDocument();
    expect(within(createdCard!).getByText("回复被回复者")).toBeInTheDocument();
  });

  it("一次写入恰好触发一次结算处理且只发一次重发 GET，落定后提交按钮恢复可用", async () => {
    const api = installApi();
    render(<NoteComments slug="cc-source-analysis" />);
    const dialog = await openThreadViaReply();
    await within(dialog).findByText("相关回复共 0 条");

    const before = api.repliesCalls.length;
    await publishReply(dialog, "只结算一次");

    await waitFor(() => {
      expect(within(dialog).getByText("只结算一次")).toBeInTheDocument();
    });
    // 本轮结算只发一次重发 GET
    expect(api.repliesCalls.length - before).toBe(1);

    // 落定后在途计数归零：写入新草稿后提交按钮恢复可用
    fireEvent.change(panelComposer(dialog), { target: { value: "再来一条" } });
    await waitFor(() => {
      expect(
        within(dialog).getByRole("button", { name: "发表回复" }),
      ).not.toBeDisabled();
    });
  });

  it("删除在途时面板发表按钮仍可用（inFlight 只看发表类写入）", async () => {
    const api = installApi();
    api.state.session = MEMBER_SESSION;
    const author = { kind: "member", id: 7, displayName: "成员甲" };
    api.state.root = rootItem({ replyCount: 1 });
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

    // 删除在途：发表按钮仍可用
    fireEvent.change(panelComposer(dialog), { target: { value: "删除期间的草稿" } });
    await waitFor(() => {
      expect(
        within(dialog).getByRole("button", { name: "发表回复" }),
      ).not.toBeDisabled();
    });

    await act(async () => {
      deleteDeferred.resolve(new Response(null, { status: 204 }));
      await Promise.resolve();
    });
  });

  it("两个写入在同一 tick 落定：两次结算都被处理", async () => {
    const api = installApi();
    api.state.session = MEMBER_SESSION;
    const author = { kind: "member", id: 7, displayName: "成员甲" };
    api.state.root = rootItem({ replyCount: 1 });
    api.state.replyPages = {
      first: { items: [replyItem(402, { author })], nextAfter: null },
    };
    const deleteDeferred = deferred<Response>();
    const postDeferred = deferred<Response>();
    // 结算后的权威读取挂起：先断言面板已消费两次结算，再交付权威响应。
    // 否则计数不符触发的重建会把列表修正好，漏消费一次结算也测不出来。
    const queue: Array<Deferred<unknown>> = [];
    api.state.remove = () => deleteDeferred.promise;
    api.state.post = () => postDeferred.promise;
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
    await act(async () => {
      queue[0].resolve({
        root: rootItem({ replyCount: 1 }),
        items: [replyItem(402, { author })],
        nextAfter: null,
      });
      await Promise.resolve();
    });
    const replyCard = (await within(dialog).findByText("回复正文-402")).closest(
      "li",
    )!;
    fireEvent.click(within(replyCard).getByRole("button", { name: "删除" }));
    fireEvent.click(
      within(replyCard).getByRole("button", { name: "确认删除" }),
    );
    await publishReply(dialog, "同一 tick 的回复");
    await waitFor(() => {
      expect(api.postBodies).toHaveLength(1);
    });

    // 两个写入在同一 tick 落定
    await act(async () => {
      const reply = replyItem(500, { body: "同一 tick 的回复" });
      applyServerReply(api, reply);
      postDeferred.resolve(jsonResponse(reply, 201));
      applyServerDelete(api, 402);
      deleteDeferred.resolve(new Response(null, { status: 204 }));
      await Promise.resolve();
    });

    // 两次结算都被处理：删除生效、新回复在列
    await waitFor(() => {
      expect(within(dialog).queryByText("回复正文-402")).toBeNull();
    });
    expect(within(dialog).getByText("同一 tick 的回复")).toBeInTheDocument();
    // 权威读取尚未交付：计数也必须已经按两次结算更新
    expect(within(dialog).getByText("相关回复共 1 条")).toBeInTheDocument();

    // 交付权威响应：列表与摘要最终以它为准
    await act(async () => {
      queue.slice(1).forEach((pending) => {
        pending.resolve({
          root: rootItem({ replyCount: 1 }),
          items: [replyItem(500, { body: "同一 tick 的回复" })],
          nextAfter: null,
        });
      });
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(within(dialog).getByText("相关回复共 1 条")).toBeInTheDocument();
    });
  });

  it("StrictMode 下重复订阅不会重复处理同一次结算", async () => {
    installApi();
    render(
      <StrictMode>
        <NoteComments slug="cc-source-analysis" />
      </StrictMode>,
    );

    const dialog = await openThreadViaReply();
    await publishReply(dialog, "只处理一次");
    await waitFor(() => {
      expect(within(dialog).getByText("只处理一次")).toBeInTheDocument();
    });
    expect(within(dialog).getByText("相关回复共 1 条")).toBeInTheDocument();
    expect(
      threadReplyList(dialog).querySelectorAll("li").length,
    ).toBe(1);
  });

  it("重开后旧请求以 error 落定：计数归零、第 1 页被应用、提交按钮恢复可用", async () => {
    const api = installApi();
    const postDeferred = deferred<Response>();
    api.state.post = () => postDeferred.promise;

    render(<NoteComments slug="cc-source-analysis" />);
    const dialog = await openThreadViaReply();
    await publishReply(dialog, "会失败的回复");
    await waitFor(() => {
      expect(api.postBodies).toHaveLength(1);
    });

    fireEvent.click(
      within(dialog).getByRole("button", { name: "关闭评论详情" }),
    );
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });
    const dialog2 = await openThreadViaReply();

    // 旧请求以失败落定
    await act(async () => {
      postDeferred.resolve(
        jsonResponse({ code: "server_error", message: "服务异常。" }, 500),
      );
      await Promise.resolve();
    });

    // 计数归零、提交按钮恢复可用（草稿未清空，按钮因此可提交）
    await waitFor(() => {
      expect(
        within(dialog2).getByRole("button", { name: "发表回复" }),
      ).not.toBeDisabled();
    });
    // 草稿保留：失败的请求不清草稿
    expect(panelComposer(dialog2)).toHaveValue("会失败的回复");
    // 第 1 页被应用
    expect(within(dialog2).getByText("相关回复共 0 条")).toBeInTheDocument();

    // 可以重新提交：再点一次发表会产生第二次 POST
    fireEvent.click(within(dialog2).getByRole("button", { name: "发表回复" }));
    await waitFor(() => {
      expect(api.postBodies).toHaveLength(2);
    });
  });

  it("重开时有删除在途：删除落定后新面板移除该条回复并刷新摘要", async () => {
    const api = installApi();
    api.state.session = MEMBER_SESSION;
    const author = { kind: "member", id: 7, displayName: "成员甲" };
    api.state.root = rootItem({ replyCount: 1 });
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
    const dialog2 = await openThreadViaReply();

    // 删除落定（删除在途期间分页响应整包丢弃，落定后由结算刷新重新取回）
    await act(async () => {
      applyServerDelete(api, 402);
      deleteDeferred.resolve(new Response(null, { status: 204 }));
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(within(dialog2).queryByText("回复正文-402")).toBeNull();
    });
    await waitFor(() => {
      expect(within(dialog2).getByText("相关回复共 0 条")).toBeInTheDocument();
    });
  });

  it("发表回复失败路径：身份冲突、限频与访客暂停都有明确提示且写入结算", async () => {
    const api = installApi();
    let mode: "conflict" | "rate" | "guest" = "conflict";
    api.state.post = () => {
      if (mode === "conflict") {
        return Promise.resolve(
          jsonResponse(
            {
              code: "author_state_changed",
              message: "发言身份已变化。",
              actualAuthorKind: "member",
            },
            409,
          ),
        );
      }
      if (mode === "rate") {
        return Promise.resolve(
          jsonResponse(
            { code: "rate_limited", message: "发言太频繁，请稍后再试。" },
            429,
          ),
        );
      }
      return Promise.resolve(
        jsonResponse(
          { code: "guest_comments_disabled", message: "当前已暂停访客评论。" },
          403,
        ),
      );
    };

    render(<NoteComments slug="cc-source-analysis" />);
    const dialog = await openThreadViaReply();

    await publishReply(dialog, "身份冲突的回复");
    await waitFor(() => {
      expect(
        within(dialog).getByText(/草稿已保留，请确认身份后再次点击发表/),
      ).toBeInTheDocument();
    });
    // 写入已结算：提交按钮恢复可用
    fireEvent.change(panelComposer(dialog), { target: { value: "再来一条" } });
    await waitFor(() => {
      expect(
        within(dialog).getByRole("button", { name: "发表回复" }),
      ).not.toBeDisabled();
    });

    mode = "rate";
    await publishReply(dialog, "限频的回复");
    await waitFor(() => {
      expect(
        within(dialog).getByText(/发言太频繁，请稍后再试/),
      ).toBeInTheDocument();
    });

    mode = "guest";
    await publishReply(dialog, "访客暂停的回复");
    await waitFor(() => {
      expect(
        within(dialog).getByText(/当前已暂停未登录访客发表评论/),
      ).toBeInTheDocument();
    });
  });

  it("切换回复对象后收到旧目标 404，下一条草稿仍发给新对象", async () => {
    const api = installApi();
    api.state.root = rootItem({ replyCount: 2 });
    api.state.replyPages = { first: { items: [replyItem(402), replyItem(403)], nextAfter: null } };
    const post = deferred<Response>();
    api.state.post = () => post.promise;
    render(<NoteComments slug="cc-source-analysis" />);
    const dialog = await openThreadViaReply();
    const choose = async (id: number) => {
      const card = (await within(dialog).findByText("回复正文-" + id)).closest("li")!;
      fireEvent.click(within(card).getByRole("button", { name: "回复 访客丙" }));
    };
    await choose(402);
    await publishReply(dialog, "给 A");
    await waitFor(() => expect(api.postBodies).toHaveLength(1));
    await choose(403);
    fireEvent.change(panelComposer(dialog), { target: { value: "给 B" } });
    applyServerDelete(api, 402);
    await act(async () => post.resolve(jsonResponse({ code: "reply_target_not_found" }, 404)));
    expect(panelComposer(dialog)).toHaveValue("给 B");
    expect(within(dialog).queryByText("回复正文-402")).toBeNull();
    expect(within(dialog).queryByText(/已改为回复主评论/)).toBeNull();
    api.state.post = () => jsonResponse(replyItem(500), 201);
    fireEvent.click(within(dialog).getByRole("button", { name: "发表回复" }));
    await waitFor(() => expect(api.postBodies[1]?.replyToId).toBe(403));
  });

  it("他人删除 A 后本地发表回复 A 得到 404 reply_target_not_found：草稿保留、A 移除、前缀消失、摘要刷新", async () => {
    const api = installApi();
    const author = { kind: "member", id: 3, displayName: "被回复者" };
    api.state.root = rootItem({ replyCount: 2 });
    api.state.replyPages = {
      first: {
        items: [
          replyItem(402, { author }),
          replyItem(403, {
            replyTo: { id: 402, author },
          }),
        ],
        nextAfter: null,
      },
    };
    let postCalls = 0;
    api.state.post = () => {
      postCalls += 1;
      if (postCalls === 1) {
        // 服务端侧：被回复的那条回复已被他人删除
        applyServerDelete(api, 402);
        return Promise.resolve(
          jsonResponse(
            { code: "reply_target_not_found", message: "未找到被回复的评论。" },
            404,
          ),
        );
      }
      const reply = replyItem(500, { body: "回复已删除的 A" });
      applyServerReply(api, reply);
      return Promise.resolve(jsonResponse(reply, 201));
    };

    render(<NoteComments slug="cc-source-analysis" />);
    const dialog = await openThreadViaReply();
    const targetCard = (await within(dialog).findByText("回复正文-402")).closest(
      "li",
    )!;
    fireEvent.click(
      within(targetCard).getByRole("button", { name: "回复 被回复者" }),
    );
    await publishReply(dialog, "回复已删除的 A");

    // 提示由面板统一展示（只一条），草稿保留
    await waitFor(() => {
      expect(
        within(dialog).getByText(
          "被回复的评论已被删除，已改为回复主评论，请再次确认发表。",
        ),
      ).toBeInTheDocument();
    });
    expect(
      within(dialog).getAllByText(
        "被回复的评论已被删除，已改为回复主评论，请再次确认发表。",
      ),
    ).toHaveLength(1);
    expect(panelComposer(dialog)).toHaveValue("回复已删除的 A");

    // A 从列表移除、引用 A 的前缀消失、发表目标复位
    await waitFor(() => {
      expect(within(dialog).queryByText("回复正文-402")).toBeNull();
    });
    expect(within(dialog).queryByText("回复 被回复者：")).toBeNull();
    expect(within(dialog).queryByText("回复 被回复者")).toBeNull();

    // 下一次提交通过真实表单发出：请求体不再携带 replyToId
    const beforeRetryGet = api.repliesCalls.length;
    await publishReply(dialog, "回复已删除的 A");
    await waitFor(() => {
      expect(api.postBodies).toHaveLength(2);
    });
    expect(api.postBodies[1].replyToId).toBeUndefined();
    expect(api.postBodies[1].parentId).toBe(401);

    // 201 结算并完成权威刷新后：新回复可见，旧的「请再次确认发表」提示消失
    await waitFor(() => {
      expect(api.repliesCalls.length).toBeGreaterThan(beforeRetryGet);
      expect(
        within(threadReplyList(dialog)).getByText("回复已删除的 A"),
      ).toBeInTheDocument();
    });
    expect(
      within(dialog).queryByText(
        "被回复的评论已被删除，已改为回复主评论，请再次确认发表。",
      ),
    ).toBeNull();
  });

  it("根评论已被删除（发表 404）：面板保活、焦点移到关闭按钮，关闭后焦点回退到评论区标题", async () => {
    const api = installApi();
    api.state.post = () =>
      Promise.resolve(
        jsonResponse(
          { code: "comment_not_found", message: "未找到对应的评论。" },
          404,
        ),
      );

    render(<NoteComments slug="cc-source-analysis" />);
    const dialog = await openThreadViaReply();
    await publishReply(dialog, "根评论已被删除");

    await waitFor(() => {
      expect(
        within(dialog).getByText("该评论已被删除"),
      ).toBeInTheDocument();
    });
    const closeBtn = within(dialog).getByRole("button", { name: "关闭评论详情" });
    await waitFor(() => {
      expect(closeBtn).toHaveFocus();
    });
    // 根评论卡片被容器移除
    await waitFor(() => {
      expect(screen.queryByText("根评论正文")).toBeNull();
    });

    fireEvent.click(closeBtn);
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });
    expect(document.activeElement).toBe(
      document.getElementById("note-comments-heading"),
    );
  });

  it("两个发表框同时挂载时无重复控件 id，面板 label 关联到面板输入框", async () => {
    installApi();
    render(<NoteComments slug="cc-source-analysis" />);
    const dialog = await openThreadViaReply();

    const labels = Array.from(
      document.querySelectorAll("label.note-comment-sr-only"),
    );
    const ids = labels.map((label) => label.getAttribute("for"));
    expect(ids.length).toBe(2);
    expect(new Set(ids).size).toBe(2);
    ids.forEach((id) => {
      expect(id).toBeTruthy();
      expect(document.getElementById(id!)).toBeTruthy();
    });

    // 面板的 label 关联到面板内的输入框
    const panelLabel = labels.find(
      (label) => label.getAttribute("for") === panelComposer(dialog).id,
    );
    expect(panelLabel).toBeTruthy();
    expect(panelLabel!.textContent).toBe("评论内容");
  });

  it("StrictMode：首次成功后提交按钮恢复可用，失败后显示错误并可重试", async () => {
    const api = installApi();
    let fail = false;
    api.state.post = () =>
      fail
        ? Promise.resolve(
            jsonResponse({ code: "server_error", message: "服务异常。" }, 500),
          )
        : Promise.resolve(jsonResponse(replyItem(500, { body: "StrictMode 回复" }), 201));

    render(
      <StrictMode>
        <NoteComments slug="cc-source-analysis" />
      </StrictMode>,
    );

    const dialog = await openThreadViaReply();
    await publishReply(dialog, "StrictMode 回复");
    await waitFor(() => {
      expect(within(dialog).getByText("StrictMode 回复")).toBeInTheDocument();
    });
    // 首次成功后提交态复位：按钮恢复可用
    fireEvent.change(panelComposer(dialog), { target: { value: "再来一条" } });
    await waitFor(() => {
      expect(
        within(dialog).getByRole("button", { name: "发表回复" }),
      ).not.toBeDisabled();
    });

    // 失败后显示错误并可重试
    fail = true;
    await publishReply(dialog, "会失败的回复");
    await waitFor(() => {
      expect(within(dialog).getByText("服务异常。")).toBeInTheDocument();
    });
    fireEvent.change(panelComposer(dialog), { target: { value: "重试一次" } });
    await waitFor(() => {
      expect(
        within(dialog).getByRole("button", { name: "发表回复" }),
      ).not.toBeDisabled();
    });
  });

  it("回复他人的回复在目标被删除后才送达：前缀不复活，条目仍在列", async () => {
    const api = installApi();
    api.state.session = MEMBER_SESSION;
    const author = { kind: "member", id: 7, displayName: "成员甲" };
    api.state.root = rootItem({ replyCount: 1 });
    api.state.replyPages = {
      first: { items: [replyItem(402, { author })], nextAfter: null },
    };
    const postDeferred = deferred<Response>();
    api.state.post = () => postDeferred.promise;
    const deleteDeferred = deferred<Response>();
    api.state.remove = () => deleteDeferred.promise;

    render(<NoteComments slug="cc-source-analysis" />);
    const dialog = await openThreadViaReply();
    const replyCard = (await within(dialog).findByText("回复正文-402")).closest(
      "li",
    )!;

    // 回复「成员甲」：发表请求在途
    fireEvent.click(
      within(replyCard).getByRole("button", { name: "回复 成员甲" }),
    );
    await publishReply(dialog, "晚到的回复");

    // 目标被删除：前缀立即消失
    fireEvent.click(within(replyCard).getByRole("button", { name: "删除" }));
    fireEvent.click(
      within(replyCard).getByRole("button", { name: "确认删除" }),
    );
    await act(async () => {
      applyServerDelete(api, 402);
      deleteDeferred.resolve(new Response(null, { status: 204 }));
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(within(dialog).queryByText("回复正文-402")).toBeNull();
    });

    // 201 晚到：不得复活「回复 成员甲：」前缀
    await act(async () => {
      const reply = replyItem(500, {
        body: "晚到的回复",
        replyTo: { id: 402, author },
      });
      applyServerReply(api, reply);
      postDeferred.resolve(jsonResponse(reply, 201));
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(within(dialog).getByText("晚到的回复")).toBeInTheDocument();
    });
    expect(within(dialog).queryByText("回复 成员甲：")).toBeNull();
  });

  it("删除目标后重开面板，再交付首屏之外的旧 201：条目出现但不带指向已删目标的引用前缀", async () => {
    const api = installApi();
    api.state.session = MEMBER_SESSION;
    const author = { kind: "member", id: 7, displayName: "成员甲" };
    // 服务端快照：402–422 共 21 条（402 属于本人，可删）
    let serverReplies = replyRange(402, 422).map((item) =>
      item.id === 402 ? { ...item, author } : item,
    );
    const { calls, replies } = snapshotReplies(() => serverReplies);
    api.state.replies = replies;
    // 发表请求在途：201 暂不交付
    const postDeferred = deferred<Response>();
    api.state.post = () => postDeferred.promise;
    // 本地删除 402：服务端同步删除
    api.state.remove = () => {
      serverReplies = withoutReply(serverReplies, 402);
      return new Response(null, { status: 204 });
    };

    render(<NoteComments slug="cc-source-analysis" />);
    const dialog = await openThreadViaReply();
    await deliverReplyPage(calls[0]);
    const replyCard = (await within(dialog).findByText("回复正文-402")).closest(
      "li",
    )!;

    // 回复 402：发表请求在途，201 暂不交付
    fireEvent.click(
      within(replyCard).getByRole("button", { name: "回复 成员甲" }),
    );
    await publishReply(dialog, "晚到的回复");

    // 删除 402：删除先落定，被删 id 记进逐楼 store
    fireEvent.click(
      within(replyCard).getByRole("button", { name: "删除" }),
    );
    fireEvent.click(
      within(replyCard).getByRole("button", { name: "确认删除" }),
    );
    await waitFor(() => {
      expect(within(dialog).queryByText("回复正文-402")).toBeNull();
    });

    // 关闭并重开面板：新实例的已删除集合从 store 读出
    const reopened = await reopenThread();
    await waitFor(() => {
      expect(calls.length).toBeGreaterThan(2);
    });

    // 旧 201 这时才交付：回复 B 在首屏之外（权威首屏是 403–422，覆盖不到它）
    const beforeSettle = calls.length;
    await act(async () => {
      const reply = replyItem(500, {
        body: "晚到的回复",
        replyTo: { id: 402, author },
      });
      serverReplies = withReply(serverReplies, reply);
      postDeferred.resolve(jsonResponse(reply, 201));
      await Promise.resolve();
    });

    // 结算后的权威读取：交付它，面板才有权威首屏（403–422）
    await waitFor(() => {
      expect(calls.length).toBe(beforeSettle + 1);
    });
    await deliverReplyPage(calls[beforeSettle]);

    // B 出现：条目仍在列
    await waitFor(() => {
      expect(within(reopened).getByText("晚到的回复")).toBeInTheDocument();
    });
    // 指向已删目标的引用前缀不得复活
    expect(within(reopened).queryByText("回复 成员甲：")).toBeNull();
    // 已删回复本身不得复活
    expect(within(reopened).queryByText("回复正文-402")).toBeNull();
  });

  it("存储写入失败时旧发表成功不会清掉尚未发表的新正文", async () => {
    const api = installApi();
    const postDeferred = deferred<Response>();
    api.state.post = () => postDeferred.promise;
    // 可控存储：B 的写入因配额失败，存储里仍留着 A
    const storageData = new Map<string, string>();
    vi.stubGlobal("sessionStorage", {
      getItem: (key: string) => storageData.get(key) ?? null,
      setItem: (key: string, value: string) => {
        if (value === "存储写不进去的新正文") {
          throw new Error("QuotaExceededError");
        }
        storageData.set(key, value);
      },
      removeItem: (key: string) => {
        storageData.delete(key);
      },
      clear: () => {
        storageData.clear();
      },
      key: () => null,
      length: 0,
    });

    render(<NoteComments slug="cc-source-analysis" />);
    const dialog = await openThreadViaReply();

    // A 已持久化并提交
    fireEvent.change(panelComposer(dialog), {
      target: { value: "先发表的正文" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "发表回复" }));
    await waitFor(() => {
      expect(api.postBodies).toHaveLength(1);
    });
    expect(
      storageData.get(
        "wangjinghong:note-comment-draft:cc-source-analysis:reply:401",
      ),
    ).toBe("先发表的正文");

    // 用户改写为 B：存储写入失败，B 只存在于输入框
    fireEvent.change(panelComposer(dialog), {
      target: { value: "存储写不进去的新正文" },
    });
    expect(panelComposer(dialog).value).toBe("存储写不进去的新正文");
    expect(
      storageData.get(
        "wangjinghong:note-comment-draft:cc-source-analysis:reply:401",
      ),
    ).toBe("先发表的正文");

    // A 的 201 到达：不得清掉 B
    await act(async () => {
      const reply = replyItem(500, { body: "先发表的正文" });
      applyServerReply(api, reply);
      postDeferred.resolve(jsonResponse(reply, 201));
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(panelComposer(dialog).value).toBe("存储写不进去的新正文");
    });
  });

  it("关闭并重开面板后才交付目标 404：重开的面板给出提示并复位回复目标", async () => {
    const api = installApi();
    api.state.session = MEMBER_SESSION;
    const author = { kind: "member", id: 7, displayName: "成员甲" };
    api.state.root = rootItem({ replyCount: 1 });
    api.state.replyPages = {
      first: { items: [replyItem(402, { author })], nextAfter: null },
    };
    const postDeferred = deferred<Response>();
    api.state.post = () => postDeferred.promise;

    render(<NoteComments slug="cc-source-analysis" />);
    const dialog = await openThreadViaReply();
    const replyCard = (await within(dialog).findByText("回复正文-402")).closest(
      "li",
    )!;

    // 回复成员甲并提交（请求在途）
    fireEvent.click(
      within(replyCard).getByRole("button", { name: "回复 成员甲" }),
    );
    await publishReply(dialog, "会被拒绝的回复");
    await waitFor(() => {
      expect(api.postBodies).toHaveLength(1);
    });

    // 关闭并重开面板
    fireEvent.click(
      within(dialog).getByRole("button", { name: "关闭评论详情" }),
    );
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });
    const dialog2 = await openThreadViaReply();

    // 旧请求的 404 此刻才送达
    await act(async () => {
      postDeferred.resolve(
        jsonResponse(
          { code: "reply_target_not_found", message: "被回复的评论已被删除。" },
          404,
        ),
      );
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(
        within(dialog2).getByText(
          "先前回复的评论已被删除，该次发表未成功。",
        ),
      ).toBeInTheDocument();
    });
    // 完整提示只出现一次
    expect(
      within(dialog2).getAllByText(
        "先前回复的评论已被删除，该次发表未成功。",
      ),
    ).toHaveLength(1);
    expect(within(dialog2).queryByText("回复 成员甲")).toBeNull();
  });

  it("关闭并重开面板后才交付旧 201：回复只出现一次且计数不翻倍", async () => {
    const api = installApi();
    const postDeferred = deferred<Response>();
    api.state.post = () => postDeferred.promise;

    render(<NoteComments slug="cc-source-analysis" />);
    const dialog = await openThreadViaReply();
    await publishReply(dialog, "迟到才送达的回复");
    await waitFor(() => {
      expect(api.postBodies).toHaveLength(1);
    });

    // 关闭并重开同一楼
    fireEvent.click(
      within(dialog).getByRole("button", { name: "关闭评论详情" }),
    );
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });
    const dialog2 = await openThreadViaReply();

    // 旧 201 此刻才送达
    await act(async () => {
      const reply = replyItem(500, { body: "迟到才送达的回复" });
      applyServerReply(api, reply);
      postDeferred.resolve(jsonResponse(reply, 201));
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(within(dialog2).getByText("迟到才送达的回复")).toBeInTheDocument();
    });
    expect(within(dialog2).getByText("相关回复共 1 条")).toBeInTheDocument();
    expect(threadReplyList(dialog2).querySelectorAll("li").length).toBe(1);
  });

  it("关闭并重开同一楼后才交付旧 201：旧草稿清空、空表单不再提交", async () => {
    const api = installApi();
    const postDeferred = deferred<Response>();
    api.state.post = () => postDeferred.promise;

    render(<NoteComments slug="cc-source-analysis" />);
    const dialog = await openThreadViaReply();
    await publishReply(dialog, "关闭面板前提交的回复");
    await waitFor(() => {
      expect(api.postBodies).toHaveLength(1);
    });

    // 关闭并重开同一楼
    fireEvent.click(
      within(dialog).getByRole("button", { name: "关闭评论详情" }),
    );
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });
    const dialog2 = await openThreadViaReply();

    // 旧 201 此刻才送达
    await act(async () => {
      const reply = replyItem(500, { body: "关闭面板前提交的回复" });
      applyServerReply(api, reply);
      postDeferred.resolve(jsonResponse(reply, 201));
      await Promise.resolve();
    });

    // 旧草稿被清空，且不产生第二次 POST
    await waitFor(() => {
      expect(panelComposer(dialog2)).toHaveValue("");
    });
    expect(api.postBodies).toHaveLength(1);
  });

  it("重开的面板内改写草稿为 B：再次关闭重开仍保留 B", async () => {
    const api = installApi();
    const postDeferred = deferred<Response>();
    api.state.post = () => postDeferred.promise;

    render(<NoteComments slug="cc-source-analysis" />);
    const dialog = await openThreadViaReply();
    await publishReply(dialog, "先提交的回复");
    await waitFor(() => {
      expect(api.postBodies).toHaveLength(1);
    });

    // 关闭并重开同一楼
    fireEvent.click(
      within(dialog).getByRole("button", { name: "关闭评论详情" }),
    );
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });
    const dialog2 = await openThreadViaReply();

    // 在重开的面板内把草稿改成 B
    fireEvent.change(panelComposer(dialog2), {
      target: { value: "改写后的草稿 B" },
    });
    expect(panelComposer(dialog2)).toHaveValue("改写后的草稿 B");

    // 旧 201 此刻才送达：不得清掉 B
    await act(async () => {
      const reply = replyItem(500, { body: "先提交的回复" });
      applyServerReply(api, reply);
      postDeferred.resolve(jsonResponse(reply, 201));
      await Promise.resolve();
    });

    // 再关闭重开：B 仍在
    fireEvent.click(
      within(dialog2).getByRole("button", { name: "关闭评论详情" }),
    );
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });
    const dialog3 = await openThreadViaReply();
    await waitFor(() => {
      expect(panelComposer(dialog3)).toHaveValue("改写后的草稿 B");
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
});
