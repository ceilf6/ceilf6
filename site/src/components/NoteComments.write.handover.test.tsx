import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { StrictMode, useLayoutEffect, useRef, useState } from "react";
import { NoteComments } from "./NoteComments";
import * as commentWriteStore from "./commentWriteStore";
import { resetCommentWriteStore, settleCommentWrite, startCommentWrite } from "./commentWriteStore";
import { MEMBER_SESSION, applyServerDelete, applyServerReply, closeThread, deferred, deferredReplies, findCard, installApi, jsonResponse, mainCommentList, openThreadViaReply, publishReply, replyItem, replyRange, rootItem, snapshotReplies, withoutReply } from "./noteCommentsWriteTestKit";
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

it("挂载空窗：布局订阅前落定的结算由首屏读取承担，面板只发一次 GET", async () => {
    const api = installApi();
    const { queue, replies } = deferredReplies();
    api.state.replies = replies;

    // 渲染期落定一次写入：它发生在面板首帧之后、布局订阅之前，
    // 面板只能在挂载补发里拿到这次结算。
    let settleEnabled = false;
    function SettleOnRender({ version }: { version: number }) {
      const lastRef = useRef(-1);
      if (settleEnabled && lastRef.current !== version) {
        lastRef.current = version;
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
      }
      return null;
    }
    let bumpVersion: (() => void) | null = null;
    function Harness() {
      const [version, setVersion] = useState(0);
      bumpVersion = () => setVersion((n) => n + 1);
      return (
        <>
          <NoteComments slug="cc-source-analysis" />
          <SettleOnRender version={version} />
        </>
      );
    }

    render(<Harness />);
    const card = (await screen.findByText("根评论正文")).closest("li")!;

    // 同一次提交里打开面板并落定写入
    settleEnabled = true;
    await act(async () => {
      within(card)
        .getByRole("button", { name: "回复 成员乙" })
        .dispatchEvent(new MouseEvent("click", { bubbles: true }));
      bumpVersion?.();
      await Promise.resolve();
    });
    const dialog = await screen.findByRole("dialog");

    // 这次结算的权威读取由首屏请求承担：面板只发一次 GET。
    // 总计两次：容器在面板尚未订阅时的摘要刷新 + 面板的首屏读取；
    // 挂载补发不再额外发一次 refresh。
    await waitFor(() => {
      expect(queue.length).toBe(2);
    });
    expect(api.repliesCalls).toHaveLength(2);

    // 首屏响应同时恢复列表并更新主卡摘要
    await act(async () => {
      queue.forEach((pending) => {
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
    expect(api.repliesCalls).toHaveLength(2);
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

    const { rerender } = render(<NoteComments slug="cc-source-analysis" />);
    const dialog = await openThreadViaReply();
    await publishReply(dialog, "离开后落定的回复");
    await waitFor(() => {
      expect(api.postBodies).toHaveLength(1);
    });

    phase = "after";
    rerender(<NoteComments slug="cc-other" />);
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });
    rerender(<NoteComments slug="cc-source-analysis" />);

    await act(async () => {
      const reply = replyItem(500, { body: "离开后落定的回复" });
      applyServerReply(api, reply);
      postDeferred.resolve(jsonResponse(reply, 201));
      await Promise.resolve();
    });

    await act(async () => {
      listDeferred.resolve({
        items: [rootItem({ replyCount: 0 })],
        nextBefore: null,
        repliesEnabled: true,
      });
      await Promise.resolve();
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

    const { rerender } = render(<NoteComments slug="cc-source-analysis" />);
    const dialog = await openThreadViaReply();
    await publishReply(dialog, "离开后落定的回复");
    await waitFor(() => {
      expect(api.postBodies).toHaveLength(1);
    });

    phase = "after";
    rerender(<NoteComments slug="cc-other" />);
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });
    rerender(<NoteComments slug="cc-source-analysis" />);

    await act(async () => {
      const reply = replyItem(500, { body: "离开后落定的回复" });
      applyServerReply(api, reply);
      postDeferred.resolve(jsonResponse(reply, 201));
      await Promise.resolve();
    });

    await act(async () => {
      refreshDeferred.resolve({
        root: rootItem({ replyCount: 1 }),
        items: [],
        nextAfter: null,
      });
      await Promise.resolve();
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

it("两次写入先后落定且第一次刷新最后返回：主卡片摘要以最新发起的那次刷新为准", async () => {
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
    let panelOpen = true;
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
    const replyCard = (await within(dialog).findByText("回复正文-402")).closest(
      "li",
    )!;

    // 删除在途（写一）
    fireEvent.click(within(replyCard).getByRole("button", { name: "删除" }));
    fireEvent.click(
      within(replyCard).getByRole("button", { name: "确认删除" }),
    );
    await waitFor(() => {
      expect(api.deleteIds).toEqual([402]);
    });

    // 发表在途（写二）：删除在途时提交按钮仍可用
    await publishReply(dialog, "第二次写入");
    await waitFor(() => {
      expect(api.postBodies).toHaveLength(1);
    });

    // 关闭面板：容器独占刷新
    panelOpen = false;
    fireEvent.click(
      within(dialog).getByRole("button", { name: "关闭评论详情" }),
    );
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });

    // 写二先落定 → 容器发起第一次刷新
    await act(async () => {
      const reply = replyItem(500, { body: "第二次写入" });
      applyServerReply(api, reply);
      postDeferred.resolve(jsonResponse(reply, 201));
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(refreshQueue.length).toBe(1);
    });

    // 写一后落定 → 容器发起第二次刷新
    await act(async () => {
      applyServerDelete(api, 402);
      deleteDeferred.resolve(new Response(null, { status: 204 }));
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(refreshQueue.length).toBe(2);
    });

    // 第二次刷新的响应先到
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

    // 第一次刷新的响应最后到：不得把摘要改回旧值
    await act(async () => {
      refreshQueue[0].resolve({
        root: rootItem({ replyCount: 1 }),
        items: [],
        nextAfter: null,
      });
      await Promise.resolve();
    });
    expect(
      within(card).getByRole("button", { name: "查看全部 2 条回复" }),
    ).toBeInTheDocument();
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

    await act(async () => {
      applyServerDelete(api, 402);
      deleteDeferred.resolve(new Response(null, { status: 204 }));
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(
        within(card).queryByRole("button", { name: /查看全部/ }),
      ).toBeNull();
    });
  });

it("列表在写入落定前到达：不发补刷新、主卡片保持现值，写入落定后由结算刷新更新", async () => {
    const api = installApi();
    api.state.nextBefore = 500;
    const postDeferred = deferred<Response>();
    api.state.post = () => postDeferred.promise;
    const listDeferred = deferred<unknown>();
    let listCalls = 0;
    api.state.list = () => {
      listCalls += 1;
      if (listCalls === 1) {
        return Promise.resolve(
          jsonResponse({
            items: [rootItem({ replyCount: 0 })],
            nextBefore: 500,
            repliesEnabled: true,
          }),
        );
      }
      return listDeferred.promise;
    };

    render(<NoteComments slug="cc-source-analysis" />);
    const dialog = await openThreadViaReply();
    await publishReply(dialog, "在途的回复");
    await waitFor(() => {
      expect(api.postBodies).toHaveLength(1);
    });

    // 关闭面板（写入继续在途），触发一次列表读取
    fireEvent.click(
      within(dialog).getByRole("button", { name: "关闭评论详情" }),
    );
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });
    fireEvent.click(screen.getByRole("button", { name: "读取更多评论" }));
    await waitFor(() => {
      expect(listCalls).toBeGreaterThan(1);
    });

    // 列表响应在写入落定前到达：保持现值，不发补刷新
    const refreshCallsBefore = api.repliesCalls.length;
    await act(async () => {
      listDeferred.resolve({
        items: [rootItem({ replyCount: 0 })],
        nextBefore: null,
        repliesEnabled: true,
      });
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(api.listCalls.length).toBeGreaterThan(1);
    });
    expect(api.repliesCalls.length).toBe(refreshCallsBefore);

    // 写入落定后由结算刷新更新主卡片
    await act(async () => {
      const reply = replyItem(500, { body: "在途的回复" });
      applyServerReply(api, reply);
      postDeferred.resolve(jsonResponse(reply, 201));
      await Promise.resolve();
    });
    const card = await findCard(() => mainCommentList(), "根评论正文");
    await waitFor(() => {
      expect(
        within(card).getByRole("button", { name: "查看全部 1 条回复" }),
      ).toBeInTheDocument();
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

it("面板关闭后写入失败：仍有效的在途刷新不被中止，摘要由原 GET 更新", async () => {
    const api = installApi();
    api.state.session = MEMBER_SESSION;
    const author = { kind: "member", id: 7, displayName: "成员甲" };
    api.state.root = rootItem({ replyCount: 1 });
    api.state.listItems = [rootItem({ replyCount: 3 })];
    api.state.replyPages = {
      first: { items: [replyItem(402, { author })], nextAfter: null },
    };
    const deleteDeferred = deferred<Response>();
    api.state.remove = () => deleteDeferred.promise;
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
    await publishReply(dialog, "面板关闭后失败的回复");
    await waitFor(() => {
      expect(api.postBodies).toHaveLength(1);
    });

    panelOpen = false;
    fireEvent.click(
      within(dialog).getByRole("button", { name: "关闭评论详情" }),
    );
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });

    // 删除落定：容器发起权威刷新（挂起）
    await act(async () => {
      applyServerDelete(api, 402);
      deleteDeferred.resolve(new Response(null, { status: 204 }));
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(refreshQueue.length).toBe(1);
    });

    // 发表失败：失败写入不改变成功写入序号，第一次刷新仍然有效
    await act(async () => {
      postDeferred.resolve(
        jsonResponse({ code: "server_error", message: "服务异常。" }, 500),
      );
      await Promise.resolve();
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    // 不得补发第二次 GET：中止仍有效的在途读取再发一次，
    // 第二次若失败，主卡片就停在删除前的计数与预览，而且没有任何错误提示
    expect(refreshQueue.length).toBe(1);

    // 原来那次 GET 继续读并成功应用权威摘要
    await act(async () => {
      refreshQueue[0].resolve({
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

it("容器 GET 挂起时卸载并重挂载：旧 GET 不得清除新实例接手的登记", async () => {
    const api = installApi();
    const calls: Array<Deferred<unknown>> = [];
    api.state.replies = () => {
      const pending = deferred<unknown>();
      calls.push(pending);
      return pending.promise;
    };

    const first = render(<NoteComments slug="cc-source-analysis" />);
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

    // 卸载并重新挂载：新实例接手，补一次权威刷新
    first.unmount();
    render(<NoteComments slug="cc-source-analysis" />);
    await waitFor(() => {
      expect(calls.length).toBe(2);
    });

    // 旧实例的 GET 此时返回：不得清除新实例接手的登记
    await act(async () => {
      calls[0].resolve({
        root: rootItem({ replyCount: 9 }),
        items: [],
        nextAfter: null,
      });
      await Promise.resolve();
    });

    // 一次失败写入：新实例接手的 GET 仍在途且有效 → 不得补发第三次 GET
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

it("原 GET 在另一个写入在途时被丢弃：最后一次写入失败时必须补发权威刷新", async () => {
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

  // 另一次写入在途：这次 GET 的响应被丢弃（读到的摘要可能已经过期）
  await act(async () => {
    startCommentWrite("cc-source-analysis", {
      parentId: 401,
      kind: "create",
    });
    await Promise.resolve();
  });
  await act(async () => {
    calls[0].resolve({
      root: rootItem({ replyCount: 9 }),
      items: [],
      nextAfter: null,
    });
    await Promise.resolve();
  });
  // 这次 GET 没有生效：权威摘要未写回主卡片
  const card = await findCard(() => mainCommentList(), "根评论正文");
  expect(
    within(card).queryByRole("button", { name: "查看全部 9 条回复" }),
  ).toBeNull();

  // 在途的写入最后失败：仍欠的权威刷新必须补发
  await act(async () => {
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
  await waitFor(() => {
    expect(calls.length).toBe(2);
  });
});

it("普通 500 失败先于仍有效的容器 GET 返回：不补发第二次 GET，原 GET 成功应用摘要且没有错误提示", async () => {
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

  // 写入失败（普通 500）：失败不改变成功写入序号，也不提供「有回复被删除」的证据，
  // 上一次成功写入发起的 GET 仍有资格写摘要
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
  // 不得补发第二次 GET
  expect(calls.length).toBe(1);

  // 原 GET 成功返回：权威摘要写回主卡片
  await act(async () => {
    calls[0].resolve({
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
  // 没有任何错误提示：失败写入不该把用户引向一条已经发不出的请求
  expect(document.querySelectorAll('[role="alert"]').length).toBe(0);
});

it("目标 404 先于仍有效的容器 GET 返回：中止旧 GET 并补发权威读，旧 GET 的旧计数与预览不得写回", async () => {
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

  // 目标已被他人删除（404 reply_target_not_found）：这是「有回复被删除」的证据，
  // 早于它发出的读取已失去应用资格 → 必须中止旧 GET 并补发一次权威读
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
        error: new CommentApiError(
          "未找到被回复的评论。",
          404,
          "reply_target_not_found",
        ),
      },
    );
    await Promise.resolve();
  });
  await waitFor(() => {
    expect(calls.length).toBe(2);
  });

  // 旧 GET 随后返回：它的响应仍带着已删目标的旧计数与预览，不得写回主卡片
  await act(async () => {
    calls[0].resolve({
      root: rootItem({ replyCount: 3, latestReply: replyItem(403) }),
      items: [],
      nextAfter: null,
    });
    await Promise.resolve();
  });
  const card = await findCard(() => mainCommentList(), "根评论正文");
  expect(
    within(card).queryByRole("button", { name: "查看全部 3 条回复" }),
  ).toBeNull();
  expect(within(card).queryByText("访客丙：回复正文-403")).toBeNull();

  // 补发的权威读返回：主卡片拿到删除之后的计数与预览
  await act(async () => {
    calls[1].resolve({
      root: rootItem({ replyCount: 2, latestReply: replyItem(404) }),
      items: [],
      nextAfter: null,
    });
    await Promise.resolve();
  });
  await waitFor(() => {
    expect(
      within(card).getByRole("button", { name: "查看全部 2 条回复" }),
    ).toBeInTheDocument();
  });
  expect(
    within(card).queryByRole("button", { name: "查看全部 3 条回复" }),
  ).toBeNull();
  expect(within(card).queryByText("访客丙：回复正文-403")).toBeNull();
  expect(within(card).getByText("访客丙：回复正文-404")).toBeInTheDocument();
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

it("切换札记后旧 slug 的容器刷新迟到 200：不得写回新 slug 的同 ID 根评论摘要", async () => {
    const api = installApi();
    const postDeferred = deferred<Response>();
    api.state.post = () => postDeferred.promise;
    // A、B 两篇札记都有 id=401 的根评论，摘要不同
    api.state.list = () => {
      const url = api.listCalls.at(-1) ?? "";
      if (url.includes("/notes/student/")) {
        return {
          items: [
            rootItem({ body: "B 札记的根评论", replyCount: 0, latestReply: null }),
          ],
          nextBefore: null,
          repliesEnabled: true,
        };
      }
      return { items: [rootItem()], nextBefore: null, repliesEnabled: true };
    };
    let repliesCount = 0;
    const containerRefresh = deferred<Response>();
    api.state.replies = () => {
      repliesCount += 1;
      // 面板首屏读取立即返回；面板关闭后的容器权威刷新挂起
      if (repliesCount === 1) {
        return { root: rootItem(), items: [], nextAfter: null };
      }
      return containerRefresh.promise;
    };

    const { rerender } = render(<NoteComments slug="cc-source-analysis" />);
    const dialog = await openThreadViaReply();
    await publishReply(dialog, "A 札记的回复");
    await waitFor(() => {
      expect(api.postBodies).toHaveLength(1);
    });

    // 关闭面板后交付 201：容器接手一次权威刷新并挂起
    await closeThread();
    await act(async () => {
      const reply = replyItem(500, { body: "A 札记的回复" });
      applyServerReply(api, reply);
      postDeferred.resolve(jsonResponse(reply, 201));
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(repliesCount).toBe(2);
    });

    // 切换到 B 札记：旧作用域的刷新全部过期
    rerender(<NoteComments slug="student" />);
    const cardB = await findCard(() => mainCommentList(), "B 札记的根评论");
    expect(within(cardB).queryByRole("button", { name: /查看全部/ })).toBeNull();

    // 交付 A 札记的迟到 200：不得把 A 的计数与预览写进 B 的同 ID 根评论
    await act(async () => {
      containerRefresh.resolve(
        jsonResponse({
          root: rootItem({ replyCount: 1, latestReply: replyItem(500) }),
          items: [replyItem(500)],
          nextAfter: null,
        }),
      );
      await Promise.resolve();
    });

    const cardB2 = await findCard(() => mainCommentList(), "B 札记的根评论");
    expect(
      within(cardB2).queryByRole("button", { name: /查看全部/ }),
    ).toBeNull();
  });

it("切换札记后旧 slug 的容器刷新迟到 404：不得删除新 slug 的同 ID 根评论", async () => {
    const api = installApi();
    const postDeferred = deferred<Response>();
    api.state.post = () => postDeferred.promise;
    api.state.list = () => {
      const url = api.listCalls.at(-1) ?? "";
      if (url.includes("/notes/student/")) {
        return {
          items: [
            rootItem({ body: "B 札记的根评论", replyCount: 0, latestReply: null }),
          ],
          nextBefore: null,
          repliesEnabled: true,
        };
      }
      return { items: [rootItem()], nextBefore: null, repliesEnabled: true };
    };
    let repliesCount = 0;
    const containerRefresh = deferred<Response>();
    api.state.replies = () => {
      repliesCount += 1;
      if (repliesCount === 1) {
        return { root: rootItem(), items: [], nextAfter: null };
      }
      return containerRefresh.promise;
    };

    const { rerender } = render(<NoteComments slug="cc-source-analysis" />);
    const dialog = await openThreadViaReply();
    await publishReply(dialog, "A 札记的回复");
    await waitFor(() => {
      expect(api.postBodies).toHaveLength(1);
    });

    await closeThread();
    await act(async () => {
      const reply = replyItem(500, { body: "A 札记的回复" });
      applyServerReply(api, reply);
      postDeferred.resolve(jsonResponse(reply, 201));
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(repliesCount).toBe(2);
    });

    rerender(<NoteComments slug="student" />);
    await findCard(() => mainCommentList(), "B 札记的根评论");

    // 交付 A 札记的迟到 404：不得移除 B 札记里相同 ID 的根评论
    await act(async () => {
      containerRefresh.resolve(
        jsonResponse(
          { code: "comment_not_found", message: "未找到对应的评论。" },
          404,
        ),
      );
      await Promise.resolve();
    });

    const cardB = await findCard(() => mainCommentList(), "B 札记的根评论");
    expect(cardB).toBeInTheDocument();
  });

it("目标 404 先交付、旧容器 GET 后交付：旧 GET 的响应仍含已删目标，主卡不得保留旧计数或预览", async () => {
  const api = installApi();
  // 服务端快照：402–404 共 3 条；404 是稍后会被他人删掉的目标
  let serverReplies = replyRange(402, 404);
  const { calls, replies } = snapshotReplies(() => serverReplies);
  api.state.replies = replies;

  render(<NoteComments slug="cc-source-analysis" />);
  await findCard(() => mainCommentList(), "根评论正文");

  // 写入结算触发容器发起权威刷新（挂起）：
  // 这份请求在发出时捕获的快照仍含后来被删掉的目标 404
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

  // 他人删掉了目标 404：写入因此得到 404 reply_target_not_found
  serverReplies = withoutReply(serverReplies, 404);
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
        error: new CommentApiError(
          "未找到被回复的评论。",
          404,
          "reply_target_not_found",
        ),
      },
    );
    await Promise.resolve();
  });

  // 目标 404 必须中止旧 GET 并补发一次权威读
  await waitFor(() => {
    expect(calls.length).toBe(2);
  });
  // 旧 GET 在发出时捕获的快照仍含已删目标；补发的读已经看不到它
  expect(calls[0].snapshot.map((item) => Number(item.id))).toContain(404);
  expect(calls[1].snapshot.map((item) => Number(item.id))).not.toContain(404);

  // 旧 GET 后交付：它的响应仍带着已删目标的旧计数与预览，不得写回主卡片
  await act(async () => {
    calls[0].resolve();
    await Promise.resolve();
  });
  const card = await findCard(() => mainCommentList(), "根评论正文");
  expect(
    within(card).queryByRole("button", { name: "查看全部 3 条回复" }),
  ).toBeNull();
  expect(within(card).queryByText("访客丙：回复正文-404")).toBeNull();

  // 补发的权威读交付：主卡片拿到删除之后的计数与预览
  await act(async () => {
    calls[1].resolve();
    await Promise.resolve();
  });
  await waitFor(() => {
    expect(
      within(card).getByRole("button", { name: "查看全部 2 条回复" }),
    ).toBeInTheDocument();
  });
  expect(within(card).queryByText("访客丙：回复正文-404")).toBeNull();
  expect(within(card).getByText("访客丙：回复正文-403")).toBeInTheDocument();
});

it("GET 响应已丢弃、认领尚未释放时最后一笔写入失败：容器必须补发权威刷新", async () => {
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

  // 另一次写入在途：这次 GET 的响应会被整包丢弃（读到的摘要可能已经过期）
  await act(async () => {
    startCommentWrite("cc-source-analysis", {
      parentId: 401,
      kind: "create",
    });
    await Promise.resolve();
  });

  // 守卫校验是容器处理响应时「结果不可应用」的第一个分支。
  // 在它之后排队让这次写入失败落定，正好落在
  // 「响应已丢弃、但请求的 finally 尚未执行」的窗口里：
  // 此时这次刷新已不再有效，容器必须补发权威刷新。
  const originalGuardCheck = commentWriteStore.isCommentSummaryGuardValid;
  let armed = false;
  vi.spyOn(commentWriteStore, "isCommentSummaryGuardValid").mockImplementation(
    (guard) => {
      const valid = originalGuardCheck(guard);
      if (armed) {
        armed = false;
        queueMicrotask(() => {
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
        });
      }
      return valid;
    },
  );

  // 交付旧 GET 的响应：在途写入还在 → 整包丢弃
  await act(async () => {
    armed = true;
    calls[0].resolve({
      root: rootItem({ replyCount: 9 }),
      items: [],
      nextAfter: null,
    });
    // 让微任务队列排空：响应已处理完，但请求的 finally 尚未执行
    await new Promise((resolve) => setTimeout(resolve, 0));
  });

  // 这次 GET 没有生效：权威摘要未写回主卡片
  const card = await findCard(() => mainCommentList(), "根评论正文");
  expect(
    within(card).queryByRole("button", { name: "查看全部 9 条回复" }),
  ).toBeNull();

  // 在途的写入最后失败：仍欠的权威刷新必须补发
  await waitFor(() => {
    expect(calls.length).toBe(2);
  });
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
});
