import * as commentWriteStore from "./commentWriteStore";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { StrictMode, useLayoutEffect, useRef, useState } from "react";
import { NoteComments } from "./NoteComments";
import { resetCommentWriteStore, settleCommentWrite, startCommentWrite } from "./commentWriteStore";
import { MEMBER_SESSION, applyServerDelete, applyServerReply, closeThread, deferred, findCard, installApi, jsonResponse, mainCommentList, openThreadViaReply, publishReply, replyItem, replyRange, rootItem, snapshotReplies, threadReplyList, withReply, withoutReply } from "./noteCommentsWriteTestKit";
import { deliverReplyPage, expandMoreReplies } from "./noteCommentsWritePaginationSetup";
import { CommentApiError } from "../data/comments";
import type { Deferred } from "./noteCommentsWriteTestKit";
import type { CommentItem } from "../data/comments";

describe("札记评论楼中楼写入侧（S5）· 刷新移交", () => {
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

it("根删除发生在面板订阅之前，打开时直接显示终止态", async () => {
  const api = installApi();
  render(<NoteComments slug="cc-source-analysis" />);
  const card = await findCard(() => mainCommentList(), "根评论正文");
  commentWriteStore.notifyCommentRootDeleted("cc-source-analysis", 401);
  fireEvent.click(within(card).getByRole("button", { name: "回复 成员乙" }));
  const dialog = await screen.findByRole("dialog");
  expect(await within(dialog).findByText("该评论已被删除")).toBeInTheDocument();
  expect(within(dialog).queryByRole("button", { name: "发表回复" })).toBeNull();
  expect(api.repliesCalls).toHaveLength(0);
});

it("挂载空窗：布局订阅前落定的结算由首屏读取承担，面板只发一次 GET", async () => {
    const api = installApi();
    const captured: Array<{
      pending: Deferred<unknown>;
      signal?: AbortSignal | null;
    }> = [];
    api.state.replies = (_after, _rootId, signal) => {
      const pending = deferred<unknown>();
      captured.push({ pending, signal });
      return pending.promise;
    };

    // 在位于面板之前的兄弟组件 useLayoutEffect 里落定写入：
    // 它发生在面板首帧渲染之后、面板布局订阅之前（无渲染期副作用），
    // 面板只能在挂载补发里拿到这次结算。
    let settleEnabled = false;
    let settledOnce = false;
    function SettleBeforePanel({ version }: { version: number }) {
      useLayoutEffect(() => {
        if (!settleEnabled || settledOnce) return;
        settledOnce = true;
        settleCommentWrite(
          "cc-source-analysis",
          { parentId: 401, kind: "create" },
          {
            status: "created",
            kind: "create",
            parentId: 401,
            comment: replyItem(500, { body: "空窗期落定的回复" }) as CommentItem,
          },
        );
      }, [version]);
      return null;
    }
    let bumpVersion: (() => void) | null = null;
    function Harness() {
      const [version, setVersion] = useState(0);
      bumpVersion = () => setVersion((n) => n + 1);
      return (
        <>
          <SettleBeforePanel version={version} />
          <NoteComments slug="cc-source-analysis" />
        </>
      );
    }

    render(
      <StrictMode>
        <Harness />
      </StrictMode>,
    );
    const card = (await screen.findByText("根评论正文")).closest("li")!;

    // 先登记真实在途写入表项，再在同一次提交里打开面板并由前置 layoutEffect 落定
    startCommentWrite("cc-source-analysis", { parentId: 401, kind: "create" });
    settleEnabled = true;
    await act(async () => {
      within(card)
        .getByRole("button", { name: "回复 成员乙" })
        .dispatchEvent(new MouseEvent("click", { bubbles: true }));
      bumpVersion?.();
      await Promise.resolve();
    });
    const dialog = await screen.findByRole("dialog");

    // 挂起首屏 GET 之前先验证挂载补发生效：
    // 主卡已因补发从 0 变为 1，且在 StrictMode 下不会因重复消费变成 2。
    await waitFor(() => {
      expect(
        within(card).getByRole("button", { name: "查看全部 1 条回复" }),
      ).toBeInTheDocument();
    });
    expect(
      within(card).queryByRole("button", { name: "查看全部 2 条回复" }),
    ).toBeNull();

    // 放行前核对 AbortSignal：StrictMode 首次挂载发出的面板 GET 已被取消，
    // 面板侧恰好只有一条有效首屏 GET（另有一条容器在面板订阅前发出的刷新 GET，
    // 挂载补发不会再额外发出第二条面板 refresh GET）。
    await waitFor(() => {
      expect(captured.some((entry) => entry.signal?.aborted)).toBe(true);
    });
    const active = captured.filter((entry) => !entry.signal?.aborted);
    expect(active).toHaveLength(2);
    const countBeforeResolve = api.repliesCalls.length;

    // 放行挂起响应：最终列表包含新回复，不因补发额外多发一次 refresh GET
    await act(async () => {
      captured.forEach(({ pending }) => {
        pending.resolve({
          root: rootItem({ replyCount: 1 }),
          items: [replyItem(500, { body: "空窗期落定的回复" })],
          nextAfter: null,
        });
      });
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(within(dialog).getByText("空窗期落定的回复")).toBeInTheDocument();
    });
    expect(within(dialog).getByText("相关回复共 1 条")).toBeInTheDocument();
    expect(api.repliesCalls).toHaveLength(countBeforeResolve);
  });

it("同 slug 在移交微任务执行前重挂载：只发一条接手 GET，迟到的移交不再多发", async () => {
    const api = installApi();
    const calls: Array<Deferred<unknown>> = [];
    api.state.replies = () => {
      const pending = deferred<unknown>();
      calls.push(pending);
      return pending.promise;
    };
    api.state.post = () =>
      jsonResponse(replyItem(500, { body: "离开后落定的回复" }), 201);

    const first = render(<NoteComments slug="cc-source-analysis" />);
    const dialog = await openThreadViaReply();
    await waitFor(() => {
      expect(calls.length).toBe(1);
    });
    await act(async () => {
      calls[0].resolve({
        root: rootItem({ replyCount: 0 }),
        items: [],
        nextAfter: null,
      });
      await Promise.resolve();
    });

    // 发表回复：面板发起本轮权威刷新并登记刷新责任
    await publishReply(dialog, "离开后落定的回复");
    await waitFor(() => {
      expect(calls.length).toBe(2);
    });

    // 整页卸载：面板退订，刷新责任留在 store 里（移交在微任务里广播）
    first.unmount();
    // 微任务执行前就挂载新实例（同一 slug）：新容器按共享登记接手那份责任
    render(<NoteComments slug="cc-source-analysis" />);
    await waitFor(() => {
      expect(calls.length).toBe(3);
    });

    // 迟到的移交不得为同一代责任再发一次 GET
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(calls.length).toBe(3);
  });

it("离开札记页后在途写入落定且不打开面板（列表响应先到）：主卡片摘要不停在写入前的值", async () => {
    const api = installApi();
    const postDeferred = deferred<Response>();
    api.state.post = () => postDeferred.promise;
    const listDeferred = deferred<unknown>();
    const refreshDeferred = deferred<unknown>();
    let phase: "panel" | "after" = "panel";
    api.state.list = () => {
      if (phase === "panel") {
        return Promise.resolve(
          jsonResponse({
            items: [rootItem()],
            nextBefore: null,
            repliesEnabled: true,
          }),
        );
      }
      return listDeferred.promise;
    };
    api.state.replies = () => {
      if (phase === "panel") {
        return Promise.resolve(
          jsonResponse({ root: rootItem(), items: [], nextAfter: null }),
        );
      }
      return refreshDeferred.promise;
    };

    const first = render(<NoteComments slug="cc-source-analysis" />);
    const dialog = await openThreadViaReply();
    await publishReply(dialog, "离开后落定的回复");
    await waitFor(() => {
      expect(api.postBodies).toHaveLength(1);
    });

    // 真实卸载并重新挂载（模拟生产路由切换后返回同一札记页且不打开面板）
    phase = "after";
    first.unmount();
    expect(screen.queryByRole("dialog")).toBeNull();
    render(<NoteComments slug="cc-source-analysis" />);

    await act(async () => {
      const reply = replyItem(500, { body: "离开后落定的回复" });
      applyServerReply(api, reply);
      postDeferred.resolve(jsonResponse(reply, 201));
      await Promise.resolve();
    });

    // 阶段 1：先交付旧列表（0 条），验证此时主卡尚未更新为 1 条
    await act(async () => {
      listDeferred.resolve({
        items: [rootItem({ replyCount: 0 })],
        nextBefore: null,
        repliesEnabled: true,
      });
      await Promise.resolve();
    });
    const cardMid = await findCard(() => mainCommentList(), "根评论正文");
    expect(
      within(cardMid).queryByRole("button", { name: "查看全部 1 条回复" }),
    ).toBeNull();

    // 阶段 2：再交付容器权威刷新（1 条），主卡更新为 1 条
    await act(async () => {
      refreshDeferred.resolve({
        root: rootItem({ replyCount: 1 }),
        items: [],
        nextAfter: null,
      });
      await Promise.resolve();
    });

    const card = await findCard(() => mainCommentList(), "根评论正文");
    await waitFor(() => {
      expect(
        within(card).getByRole("button", { name: "查看全部 1 条回复" }),
      ).toBeInTheDocument();
    });
  });

it("离开札记页后在途写入落定且不打开面板（容器刷新先到）：主卡片摘要不停在写入前的值", async () => {
    const api = installApi();
    const postDeferred = deferred<Response>();
    api.state.post = () => postDeferred.promise;
    const listDeferred = deferred<unknown>();
    const refreshDeferred = deferred<unknown>();
    let phase: "panel" | "after" = "panel";
    api.state.list = () => {
      if (phase === "panel") {
        return Promise.resolve(
          jsonResponse({
            items: [rootItem()],
            nextBefore: null,
            repliesEnabled: true,
          }),
        );
      }
      return listDeferred.promise;
    };
    api.state.replies = () => {
      if (phase === "panel") {
        return Promise.resolve(
          jsonResponse({ root: rootItem(), items: [], nextAfter: null }),
        );
      }
      return refreshDeferred.promise;
    };

    const first = render(<NoteComments slug="cc-source-analysis" />);
    const dialog = await openThreadViaReply();
    await publishReply(dialog, "离开后落定的回复");
    await waitFor(() => {
      expect(api.postBodies).toHaveLength(1);
    });

    // 真实卸载并重新挂载（模拟生产路由切换后返回同一札记页且不打开面板）
    phase = "after";
    first.unmount();
    expect(screen.queryByRole("dialog")).toBeNull();
    render(<NoteComments slug="cc-source-analysis" />);

    await act(async () => {
      const reply = replyItem(500, { body: "离开后落定的回复" });
      applyServerReply(api, reply);
      postDeferred.resolve(jsonResponse(reply, 201));
      await Promise.resolve();
    });

    // 阶段 1：先交付容器权威刷新（1 条），等待其彻底应用后再放行旧列表
    const appliedCountBefore = commentWriteStore.getCommentSummaryApplyCount();
    await act(async () => {
      refreshDeferred.resolve({
        root: rootItem({ replyCount: 1 }),
        items: [],
        nextAfter: null,
      });
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(commentWriteStore.getCommentSummaryApplyCount()).toBeGreaterThan(
        appliedCountBefore,
      );
    });
    expect(mainCommentList()).toBeNull();

    // 阶段 2：再交付较旧的列表响应（0 条），不得回退已应用的 1 条摘要
    await act(async () => {
      listDeferred.resolve({
        items: [rootItem({ replyCount: 0 })],
        nextBefore: null,
        repliesEnabled: true,
      });
      await Promise.resolve();
    });

    const card = await findCard(() => mainCommentList(), "根评论正文");
    await waitFor(() => {
      expect(
        within(card).getByRole("button", { name: "查看全部 1 条回复" }),
      ).toBeInTheDocument();
    });
  });

it("面板关闭时未完成的权威刷新移交给容器：乐观值与权威值不同，容器确实发出刷新", async () => {
    const api = installApi();
    api.state.session = MEMBER_SESSION;
    api.state.root = rootItem({ replyCount: 1 });
    api.state.listItems = [rootItem({ replyCount: 1 })];
    api.state.replyPages = {
      first: { items: [replyItem(402)], nextAfter: null },
    };
    const postDeferred = deferred<Response>();
    api.state.post = () => postDeferred.promise;
    let panelOpen = true;
    let repliesCalls = 0;
    api.state.replies = () => {
      repliesCalls += 1;
      if (repliesCalls === 1) {
        // 面板首屏
        return Promise.resolve({
          root: api.state.root,
          items: api.state.replyPages.first.items,
          nextAfter: null,
        });
      }
      if (panelOpen) {
        // 面板的权威刷新：挂起，等面板关闭后由容器接手
        return new Promise(() => {});
      }
      // 容器接手后的刷新：权威值与乐观值不同
      return Promise.resolve({
        root: rootItem({ replyCount: 3 }),
        items: [],
        nextAfter: null,
      });
    };

    render(<NoteComments slug="cc-source-analysis" />);
    const dialog = await openThreadViaReply();
    await within(dialog).findByText("回复正文-402");

    await publishReply(dialog, "移交回复");
    await waitFor(() => {
      expect(api.postBodies).toHaveLength(1);
    });

    // POST 落定：面板应用乐观摘要（2 条）并发起权威刷新（挂起）
    await act(async () => {
      const reply = replyItem(500, { body: "移交回复" });
      applyServerReply(api, reply);
      postDeferred.resolve(jsonResponse(reply, 201));
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(within(dialog).getByText("相关回复共 2 条")).toBeInTheDocument();
    });
    const card = await findCard(() => mainCommentList(), "根评论正文");
    await waitFor(() => {
      expect(
        within(card).getByRole("button", { name: "查看全部 2 条回复" }),
      ).toBeInTheDocument();
    });

    // 关闭面板：面板中止自己的刷新，未完成的刷新移交给容器
    panelOpen = false;
    fireEvent.click(
      within(dialog).getByRole("button", { name: "关闭评论详情" }),
    );
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });

    // 容器确实发出刷新，主卡片最终停在权威值
    await waitFor(() => {
      expect(
        within(card).getByRole("button", { name: "查看全部 3 条回复" }),
      ).toBeInTheDocument();
    });
    expect(repliesCalls).toBeGreaterThanOrEqual(3);
  });

it("面板关闭时的在途删除：主列表预览与「共 N 条回复」同步消失", async () => {
    const api = installApi();
    api.state.session = MEMBER_SESSION;
    const author = { kind: "member", id: 7, displayName: "成员甲" };
    api.state.root = rootItem({ replyCount: 1 });
    api.state.listItems = [rootItem({ replyCount: 1 })];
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

    const card = await findCard(() => mainCommentList(), "根评论正文");
    await waitFor(() => {
      expect(
        within(card).getByRole("button", { name: "查看全部 1 条回复" }),
      ).toBeInTheDocument();
    });

    const { calls, replies } = snapshotReplies(() => []);
    api.state.replies = replies;
    await act(async () => {
      applyServerDelete(api, 402);
      deleteDeferred.resolve(new Response(null, { status: 204 }));
      await Promise.resolve();
    });

    await waitFor(() => expect(calls).toHaveLength(1));
    await act(async () => calls[0].fail());
    fireEvent.click(await within(card).findByRole("button", { name: "重试读取摘要" }));
    await waitFor(() => expect(calls).toHaveLength(2));
    await act(async () => calls[1].resolve());
    expect(within(card).queryByRole("alert")).toBeNull();
    expect(calls).toHaveLength(2);
    await waitFor(() => {
      expect(
        within(card).queryByRole("button", { name: /查看全部/ }),
      ).toBeNull();
    });
  });

it("面板重开后容器仍在途的旧刷新不得覆盖主卡片摘要", async () => {
    const api = installApi();
    api.state.session = MEMBER_SESSION;
    api.state.root = rootItem({ replyCount: 1 });
    api.state.listItems = [rootItem({ replyCount: 1 })];
    api.state.replyPages = {
      first: { items: [replyItem(402)], nextAfter: null },
    };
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
    await publishReply(dialog, "关闭后落定的回复");
    await waitFor(() => {
      expect(api.postBodies).toHaveLength(1);
    });

    // 关闭面板：写入落定后由容器发起刷新（挂起）
    panelOpen = false;
    fireEvent.click(
      within(dialog).getByRole("button", { name: "关闭评论详情" }),
    );
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });
    await act(async () => {
      const reply = replyItem(500, { body: "关闭后落定的回复" });
      applyServerReply(api, reply);
      postDeferred.resolve(jsonResponse(reply, 201));
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(refreshQueue.length).toBe(1);
    });

    // 重开面板：面板首屏返回更新的权威摘要（3 条）
    panelOpen = true;
    api.state.root = rootItem({ replyCount: 3 });
    const dialog2 = await openThreadViaReply();
    await waitFor(() => {
      expect(within(dialog2).getByText("相关回复共 3 条")).toBeInTheDocument();
    });
    const card = await findCard(() => mainCommentList(), "根评论正文");
    await waitFor(() => {
      expect(
        within(card).getByRole("button", { name: "查看全部 3 条回复" }),
      ).toBeInTheDocument();
    });

    // 先关闭面板：面板接管已撤销容器旧请求的摘要写入权
    fireEvent.click(
      within(dialog2).getByRole("button", { name: "关闭评论详情" }),
    );
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });

    // 旧容器刷新随后返回：不得把主卡片摘要改回旧值
    await act(async () => {
      refreshQueue[0].resolve({
        root: rootItem({ replyCount: 2 }),
        items: [],
        nextAfter: null,
      });
      await Promise.resolve();
    });
    expect(
      within(card).getByRole("button", { name: "查看全部 3 条回复" }),
    ).toBeInTheDocument();
  });

it("容器在布局订阅前发生的结算靠挂载补发消费（StrictMode 下只消费一次）", async () => {
    const api = installApi();
    // 根列表不带该楼：列表响应不会额外触发补刷，刷新次数只反映事件消费
    api.state.listItems = [];

    /** 在容器订阅之前完成一次结算：容器只能靠挂载补发消费到它。 */
    function Settler() {
      const done = useRef(false);
      useLayoutEffect(() => {
        if (done.current) return;
        done.current = true;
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
            submitted: { parentId: 401, replyToId: null, body: "补发用的结算" },
          },
        );
      }, []);
      return null;
    }

    render(
      <StrictMode>
        <Settler />
        <NoteComments slug="cc-source-analysis" />
      </StrictMode>,
    );

    // 容器补发到这次结算，并发起该楼的权威刷新
    await waitFor(() => {
      expect(api.repliesCalls.length).toBe(1);
    });
    // StrictMode 重复挂载只消费一次
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(api.repliesCalls.length).toBe(1);
  });

it("面板重开后首屏仍挂起就关闭：刷新责任移交容器，主卡片最终得到权威摘要", async () => {
    const api = installApi();
    api.state.session = MEMBER_SESSION;
    api.state.root = rootItem({ replyCount: 1 });
    api.state.listItems = [rootItem({ replyCount: 1 })];
    api.state.replyPages = {
      first: { items: [replyItem(402)], nextAfter: null },
    };
    const postDeferred = deferred<Response>();
    api.state.post = () => postDeferred.promise;
    let panelOpen = true;
    let panelCalls = 0;
    const panelQueue: Array<Deferred<unknown>> = [];
    const refreshQueue: Array<Deferred<unknown>> = [];
    api.state.replies = () => {
      if (panelOpen) {
        panelCalls += 1;
        if (panelCalls === 1) {
          return Promise.resolve({
            root: api.state.root,
            items: api.state.replyPages.first.items,
            nextAfter: null,
          });
        }
        const pending = deferred<unknown>();
        panelQueue.push(pending);
        return pending.promise;
      }
      const pending = deferred<unknown>();
      refreshQueue.push(pending);
      return pending.promise;
    };

    render(<NoteComments slug="cc-source-analysis" />);
    const dialog = await openThreadViaReply();
    await within(dialog).findByText("回复正文-402");
    await publishReply(dialog, "关闭后落定的回复");
    await waitFor(() => {
      expect(api.postBodies).toHaveLength(1);
    });

    // 关闭面板：写入落定后容器发起刷新（挂起）
    panelOpen = false;
    await closeThread();
    await act(async () => {
      const reply = replyItem(500, { body: "关闭后落定的回复" });
      applyServerReply(api, reply);
      postDeferred.resolve(jsonResponse(reply, 201));
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(refreshQueue.length).toBe(1);
    });

    // 重开面板：首屏仍挂起（面板接管使容器的旧刷新失效）
    panelOpen = true;
    await openThreadViaReply();
    await waitFor(() => {
      expect(panelQueue.length).toBe(1);
    });

    // 首屏返回前就关闭面板：刷新责任移交容器
    panelOpen = false;
    await closeThread();

    await waitFor(() => {
      expect(refreshQueue.length).toBe(2);
    });
    await act(async () => {
      refreshQueue[0].resolve({
        root: rootItem({ replyCount: 1 }),
        items: [],
        nextAfter: null,
      });
      await Promise.resolve();
    });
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
  });

it("整页卸载时面板的权威 GET 未完成：重新挂载后恰好补一次刷新", async () => {
    const api = installApi();
    const calls: Array<Deferred<unknown>> = [];
    api.state.replies = () => {
      const pending = deferred<unknown>();
      calls.push(pending);
      return pending.promise;
    };
    api.state.post = () =>
      jsonResponse(replyItem(500, { body: "离开后落定的回复" }), 201);
    // 第二次挂载的根列表首屏挂起：用来验证「接手 GET 先成功」时的先后顺序
    let listCalls = 0;
    const listDeferred = deferred<unknown>();
    api.state.list = () => {
      listCalls += 1;
      if (listCalls === 1) {
        return Promise.resolve({
          items: [rootItem({ replyCount: 0 })],
          nextBefore: null,
          repliesEnabled: true,
        });
      }
      return listDeferred.promise;
    };

    const first = render(<NoteComments slug="cc-source-analysis" />);
    const dialog = await openThreadViaReply();
    await waitFor(() => {
      expect(calls.length).toBe(1);
    });
    await act(async () => {
      calls[0].resolve({
        root: rootItem({ replyCount: 0 }),
        items: [],
        nextAfter: null,
      });
      await Promise.resolve();
    });

    await publishReply(dialog, "离开后落定的回复");
    await waitFor(() => {
      expect(api.postBodies).toHaveLength(1);
    });
    await waitFor(() => {
      expect(calls.length).toBe(2);
    });

    // 整页卸载：面板退订时没有容器订阅者，刷新责任必须留在 store 里
    first.unmount();
    await act(async () => {
      await Promise.resolve();
    });

    // 重新挂载：容器接手，补一次权威刷新
    render(<NoteComments slug="cc-source-analysis" />);
    await waitFor(() => {
      expect(calls.length).toBe(3);
    });

    // 接手 GET 先成功：权威摘要写回缓存（计数与预览都与晚到列表不同）
    await act(async () => {
      calls[2].resolve({
        root: rootItem({ replyCount: 3, latestReply: replyItem(700) }),
        items: [],
        nextAfter: null,
      });
      await Promise.resolve();
    });

    // 根列表首屏后交付：较旧的列表快照不得回退已应用的权威摘要
    await act(async () => {
      listDeferred.resolve({
        items: [rootItem({ replyCount: 1, latestReply: replyItem(402) })],
        nextBefore: null,
        repliesEnabled: true,
      });
      await Promise.resolve();
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(calls.length).toBe(3);
    const card = await findCard(() => mainCommentList(), "根评论正文");
    expect(
      within(card).getByRole("button", { name: "查看全部 3 条回复" }),
    ).toBeInTheDocument();
    expect(within(card).getByText(/访客丙：回复正文-700/)).toBeInTheDocument();
  });

it("面板完成该楼权威读取后，关闭状态下的失败写入不再触发 GET", async () => {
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

    // 面板接管该楼并完成一次权威读取：刷新责任就此完成
    await openThreadViaReply();
    await waitFor(() => {
      expect(calls.length).toBe(2);
    });
    await act(async () => {
      calls[1].resolve({
        root: rootItem({ replyCount: 1 }),
        items: [replyItem(500)],
        nextAfter: null,
      });
      await Promise.resolve();
    });
    await closeThread();

    // 关闭状态下的一次失败写入：已完成的责任不再发 GET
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

it("旧刷新待移交时整页卸载、发表 404 在无订阅者时落定：重挂载不再为该楼补发 GET", async () => {
  const api = installApi();
  const calls: Array<Deferred<unknown>> = [];
  api.state.replies = () => {
    const pending = deferred<unknown>();
    calls.push(pending);
    return pending.promise;
  };
  // 第一次发表成功（201）：它的结算刷新会挂起 → 留下未完成的刷新登记。
  // 第二次发表在整页卸载后才落定，落定为 404（根评论已不存在）。
  const secondPost = deferred<Response>();
  let postCount = 0;
  api.state.post = () => {
    postCount += 1;
    if (postCount === 1) {
      return jsonResponse(replyItem(500, { body: "第一次发表的回复" }), 201);
    }
    return secondPost.promise;
  };

  const first = render(<NoteComments slug="cc-source-analysis" />);
  const dialog = await openThreadViaReply();
  // 面板首屏
  await waitFor(() => {
    expect(calls.length).toBe(1);
  });
  await act(async () => {
    calls[0].resolve({
      root: rootItem({ replyCount: 0 }),
      items: [],
      nextAfter: null,
    });
    await Promise.resolve();
  });

  // 第一次发表成功：结算刷新（GET）挂起，刷新登记留在 store 里
  await publishReply(dialog, "第一次发表的回复");
  await waitFor(() => {
    expect(api.postBodies).toHaveLength(1);
  });
  await waitFor(() => {
    expect(calls.length).toBe(2);
  });

  // 第二次发表在途
  await publishReply(dialog, "第二次发表的回复");
  await waitFor(() => {
    expect(api.postBodies).toHaveLength(2);
  });

  // 整页卸载：面板退订时没有容器订阅者，刷新责任必须留在 store 里
  first.unmount();
  await act(async () => {
    await Promise.resolve();
  });

  // 第二次发表在整页卸载后落定为 404：此刻没有任何订阅者，
  // 「根评论已不存在」只能由 store 在结算时登记
  await act(async () => {
    secondPost.resolve(
      jsonResponse(
        { code: "comment_not_found", message: "该评论已不存在。" },
        404,
      ),
    );
    await Promise.resolve();
  });

  // 重新挂载：容器不得为已确认不存在的楼接手旧登记并发 GET
  render(<NoteComments slug="cc-source-analysis" />);
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 50));
  });
  expect(calls.length).toBe(2);
});

it("核对读发现摘要已过期（41 → 40）后挂起重建并关闭面板：容器恰好接手一次，主卡更新为 40 条", async () => {
  const api = installApi();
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

  // 首屏 1–20 + 第 2 页 21–40
  await deliverReplyPage(calls[0]);
  const page1 = await expandMoreReplies(dialog, calls, 20);
  await deliverReplyPage(page1);
  await waitFor(() => {
    expect(threadReplyList(dialog).querySelectorAll("li").length).toBe(40);
  });

  // 发表第 41 条 → 结算刷新（after=20）已捕获 41 条快照；
  // 此时他人删除第 1 条，使随后的核对读（after=40）与重建读看到 40 条
  await publishReply(dialog, "本地发表的回复");
  await waitFor(() => expect(calls).toHaveLength(3));
  expect(calls[2].after).toBe(20);
  serverReplies = withoutReply(serverReplies, 1);
  await deliverReplyPage(calls[2]);

  await waitFor(() => expect(calls).toHaveLength(4));
  expect(calls[3].after).toBe(40);

  // 主卡此刻显示 41 条（结算刷新写入 41 并清除了首轮刷新登记）
  const cardBefore = await findCard(() => mainCommentList(), "根评论正文");
  expect(
    within(cardBefore).getByRole("button", { name: "查看全部 41 条回复" }),
  ).toBeInTheDocument();

  // 核对读带回 40 条 → 触发首屏重建并重新登记待完成刷新
  await deliverReplyPage(calls[3]);

  // 重建 GET（calls[4], after=null）发出并保持挂起
  await waitFor(() => expect(calls).toHaveLength(5));
  expect(calls[4].after).toBeNull();

  // 重建返回前关闭面板：容器恰好接手一次（calls[5]）
  await closeThread();
  await waitFor(() => expect(calls).toHaveLength(6));
  expect(calls[5].after).toBeNull();

  await deliverReplyPage(calls[5]);

  // 主卡更新为权威的 40 条，不再多发 GET
  await waitFor(async () => {
    const cardAfter = await findCard(() => mainCommentList(), "根评论正文");
    expect(
      within(cardAfter).getByRole("button", { name: "查看全部 40 条回复" }),
    ).toBeInTheDocument();
  });
  expect(calls).toHaveLength(6);
});

it("旧摘要重试与末页并行：末页触发重建、旧摘要先于重建返回后关闭面板，容器恰好接手一次并更新为最新计数与预览", async () => {
  const api = installApi();
  // 41 条初始回复（402–442）：首屏 402–421（游标 421），第 2 页 422–441（游标 441），末页 442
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

  // 本地发表第 42 条（500）→ 结算刷新（calls[2], after=421）失败 500，留下「重试读取摘要」（gen 1 未完成）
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

  // 他人删除首屏的 402（服务端变为 41 条：403–442 + 500）
  serverReplies = withoutReply(serverReplies, 402);

  // 先展开末页（calls[3], after=441, 绑定 gen 1），再点「重试读取摘要」（calls[4], after=421, 绑定 gen 1 且摘要令牌更新）
  const tailPage = await expandMoreReplies(dialog, calls, 441);
  fireEvent.click(within(dialog).getByRole("button", { name: "重试读取摘要" }));
  await waitFor(() => expect(calls).toHaveLength(5));
  expect(calls[4].after).toBe(421);

  // 服务端在重建发起前又新增一条 501（共 42 条，最新预览变化）
  serverReplies = withReply(
    serverReplies,
    replyItem(501, {
      body: "最新权威预览",
      author: { kind: "guest", id: null, displayName: "最新访客" },
    }),
  );

  // 末页（calls[3], after=441）先返回：本地合并后 42 条 !== 权威 41 条 → 触发首屏重建（calls[5], after=null, 登记 gen 2）
  await deliverReplyPage(tailPage);
  await waitFor(() => expect(calls).toHaveLength(6));
  expect(calls[5].after).toBeNull();

  // 跨游标旧摘要重试（calls[4], after=421, 绑定 gen 1, 41 条）在重建前返回：
  // 它的摘要令牌更新，可以写摘要，但不得清除 gen 2 的重建责任
  await deliverReplyPage(calls[4]);
  await waitFor(() => {
    expect(within(dialog).getByText("相关回复共 41 条")).toBeInTheDocument();
  });

  // 在重建（calls[5]）返回前关闭面板：容器必须恰好接手 gen 2 一次（calls[6]）
  await closeThread();
  await waitFor(() => expect(calls).toHaveLength(7));
  expect(calls[6].after).toBeNull();

  await deliverReplyPage(calls[6]);

  // 主卡最终采用最新的 42 条计数与预览，且不多发额外 GET
  await waitFor(async () => {
    const card = await findCard(() => mainCommentList(), "根评论正文");
    expect(
      within(card).getByRole("button", { name: "查看全部 42 条回复" }),
    ).toBeInTheDocument();
    expect(within(card).getByText("最新访客：最新权威预览")).toBeInTheDocument();
  });
  expect(calls).toHaveLength(7);
});

it("真实删除按钮 → 204 → 面板权威 GET 挂起 → 关闭面板：容器恰好接手一次，主卡更新为不同于乐观值的计数与预览", async () => {
  const api = installApi();
  api.state.session = MEMBER_SESSION;
  const selfAuthor = { kind: "member" as const, id: 7, displayName: "成员甲" };
  let serverReplies: Array<Record<string, unknown>> = [
    replyItem(402, { body: "较早的回复" }),
    replyItem(403, { body: "待删除的回复", author: selfAuthor, canDelete: true }),
  ];
  const { calls, replies } = snapshotReplies(() => serverReplies);
  api.state.replies = replies;
  api.state.root = rootItem({
    replyCount: 2,
    latestReply: serverReplies[1],
  });
  api.state.listItems = [api.state.root];
  api.state.remove = (id) => {
    serverReplies = withoutReply(serverReplies, id);
    return Promise.resolve(new Response(null, { status: 204 }));
  };

  render(<NoteComments slug="cc-source-analysis" />);
  const dialog = await openThreadViaReply();
  await deliverReplyPage(calls[0]);
  await within(dialog).findByText("待删除的回复");

  // 真实删除按钮触发 204：乐观摘要先更新为 1 条（预览为 402），面板权威 GET（calls[1]）挂起
  const targetCard = (await within(dialog).findByText("待删除的回复")).closest("li")!;
  fireEvent.click(within(targetCard).getByRole("button", { name: "删除" }));
  fireEvent.click(within(targetCard).getByRole("button", { name: "确认删除" }));
  await waitFor(() => expect(calls).toHaveLength(2));

  const cardOptimistic = await findCard(() => mainCommentList(), "根评论正文");
  await waitFor(() => {
    expect(
      within(cardOptimistic).getByRole("button", { name: "查看全部 1 条回复" }),
    ).toBeInTheDocument();
  });

  // 服务端在容器接手前新增他人回复 404（权威计数 2 条、预览为 404，均不同于乐观值）
  serverReplies = withReply(
    serverReplies,
    replyItem(404, {
      body: "他人刚发的新回复",
      author: { kind: "guest", id: null, displayName: "新访客" },
    }),
  );

  // 面板权威 GET 挂起时关闭面板：容器恰好接手一次（calls[2]）
  await closeThread();
  await waitFor(() => expect(calls).toHaveLength(3));
  await deliverReplyPage(calls[2]);

  await waitFor(async () => {
    const cardFinal = await findCard(() => mainCommentList(), "根评论正文");
    expect(
      within(cardFinal).getByRole("button", { name: "查看全部 2 条回复" }),
    ).toBeInTheDocument();
    expect(within(cardFinal).getByText("新访客：他人刚发的新回复")).toBeInTheDocument();
  });
  expect(calls).toHaveLength(3);
});
});
