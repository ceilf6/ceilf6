import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { StrictMode, useLayoutEffect, useRef, useState } from "react";
import { NoteComments } from "./NoteComments";
import {
  resetCommentWriteStore,
  settleCommentWrite,
  startCommentWrite,
} from "./commentWriteStore";
import { MEMBER_SESSION, applyServerDelete, applyServerReply, closeThread, deferred, findCard, installApi, jsonResponse, mainCommentList, openThreadViaReply, panelComposer, publishReply, replyItem, rootItem, threadReplyList } from "./noteCommentsWriteTestKit";
import type { Deferred } from "./noteCommentsWriteTestKit";
import { CommentApiError } from "../data/comments";
import type { CommentItem } from "../data/comments";

describe("札记评论楼中楼写入侧（S5）· 摘要交接", () => {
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

  it("409 补拉挂起期间面板接管：补拉失败后旧计数不得进入确认文案与删除请求体", async () => {
    const api = installApi();
    api.state.session = MEMBER_SESSION;
    const author = { kind: "member" as const, id: 7, displayName: "成员甲" };
    api.state.listItems = [rootItem({ canDelete: true, author, replyCount: 3 })];
    api.state.remove = () =>
      jsonResponse(
        {
          code: "reply_count_changed",
          message: "该评论下已有 5 条回复，请刷新后重新确认删除。",
          replyCount: 5,
        },
        409,
      );
    const queue: Array<Deferred<unknown>> = [];
    api.state.replies = () => {
      const pending = deferred<unknown>();
      queue.push(pending);
      return pending.promise;
    };

    render(<NoteComments slug="cc-source-analysis" />);
    const card = (await screen.findByText("根评论正文")).closest("li")!;

    // 删除请求返回 409：卡片的补拉挂起
    fireEvent.click(within(card).getByRole("button", { name: "删除" }));
    fireEvent.click(within(card).getByRole("button", { name: "确认删除" }));
    await waitFor(() => {
      expect(queue.length).toBe(1);
    });

    // 补拉挂起期间面板接管该楼，并应用更新的权威摘要（6 条回复）
    fireEvent.click(within(card).getByRole("button", { name: "回复 成员甲" }));
    const dialog = await screen.findByRole("dialog");
    await waitFor(() => {
      expect(queue.length).toBe(2);
    });
    await act(async () => {
      queue[1].resolve({
        root: rootItem({ canDelete: true, author, replyCount: 6 }),
        items: Array.from({ length: 6 }, (_, index) => replyItem(600 + index)),
        nextAfter: null,
      });
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(within(card).getByText("共 6 条回复 ›")).toBeInTheDocument();
    });
    fireEvent.click(
      within(dialog).getByRole("button", { name: "关闭评论详情" }),
    );
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });

    // 补拉返回 500：确认资格已失效，旧计数不得进入确认文案与请求体
    await act(async () => {
      queue[0].resolve(
        jsonResponse({ code: "server_error", message: "服务异常。" }, 500),
      );
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(
        within(card).getByText("该评论下的回复数已变化，请再次确认删除。"),
      ).toBeInTheDocument();
    });
    // 确认按钮与下一次删除请求都按当前计数（主卡片现值 6）
    expect(within(card).getByText("确认删除？（含 6 条回复）")).toBeInTheDocument();
    expect(within(card).queryByText(/5 条回复/)).toBeNull();

    fireEvent.click(within(card).getByRole("button", { name: "确认删除" }));
    await waitFor(() => {
      expect(api.deleteBodies).toHaveLength(2);
    });
    expect(api.deleteBodies[1]).toBe(JSON.stringify({ expectedReplyCount: 6 }));
  });

  it("面板接管后交付的 409 补拉：关闭面板后旧补拉不得回退主卡计数与预览", async () => {
    const api = installApi();
    api.state.session = MEMBER_SESSION;
    const author = { kind: "member" as const, id: 7, displayName: "成员甲" };
    api.state.listItems = [rootItem({ canDelete: true, author, replyCount: 3 })];
    const deleteDeferred = deferred<Response>();
    api.state.remove = () => deleteDeferred.promise;
    const queue: Array<Deferred<unknown>> = [];
    api.state.replies = () => {
      const pending = deferred<unknown>();
      queue.push(pending);
      return pending.promise;
    };

    render(<NoteComments slug="cc-source-analysis" />);
    const card = (await screen.findByText("根评论正文")).closest("li")!;

    // 根卡删除在途
    fireEvent.click(within(card).getByRole("button", { name: "删除" }));
    fireEvent.click(within(card).getByRole("button", { name: "确认删除" }));
    await waitFor(() => {
      expect(api.deleteIds).toHaveLength(1);
    });

    // 打开面板：面板应用更新的权威摘要（6 条回复）
    fireEvent.click(within(card).getByRole("button", { name: "回复 成员甲" }));
    const dialog = await screen.findByRole("dialog");
    await waitFor(() => {
      expect(queue.length).toBe(1);
    });
    await act(async () => {
      queue[0].resolve({
        root: rootItem({
          canDelete: true,
          author,
          replyCount: 6,
          latestReply: replyItem(605, { body: "更新的回复" }),
        }),
        // 条数与权威回复数一致：不触发末页重建
        items: Array.from({ length: 6 }, (_, index) => replyItem(600 + index)),
        nextAfter: null,
      });
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(within(card).getByText("共 6 条回复 ›")).toBeInTheDocument();
    });

    // 交付 409：卡片的补拉挂起（补拉发起时面板已接管该楼摘要）
    await act(async () => {
      deleteDeferred.resolve(
        jsonResponse(
          {
            code: "reply_count_changed",
            message: "该评论下已有 5 条回复，请刷新后重新确认删除。",
            replyCount: 5,
          },
          409,
        ),
      );
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(queue.length).toBe(2);
    });

    // 关闭面板：容器重新接管该楼摘要
    fireEvent.click(
      within(dialog).getByRole("button", { name: "关闭评论详情" }),
    );
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });

    // 交付旧的补拉结果：主卡片计数与预览都不得回退
    await act(async () => {
      queue[1].resolve({
        root: rootItem({
          canDelete: true,
          author,
          replyCount: 5,
          latestReply: replyItem(599, { body: "旧摘要的回复" }),
        }),
        items: [],
        nextAfter: null,
      });
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(
        within(card).getByText("该评论下的回复数已变化，请再次确认删除。"),
      ).toBeInTheDocument();
    });
    expect(within(card).getByText("共 6 条回复 ›")).toBeInTheDocument();
    expect(within(card).queryByText(/旧摘要的回复/)).toBeNull();
  });

  it("挂载空窗：布局订阅前落定的结算由首屏读取承担，面板只发一次 GET", async () => {
    const api = installApi();
    const queue: Array<Deferred<unknown>> = [];
    api.state.replies = () => {
      const pending = deferred<unknown>();
      queue.push(pending);
      return pending.promise;
    };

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

  it("面板关闭时的在途发表：请求不中止，落定后重开面板只见一条回复、草稿已清空、主列表摘要已更新", async () => {
    const api = installApi();
    const postDeferred = deferred<Response>();
    api.state.post = () => postDeferred.promise;

    render(<NoteComments slug="cc-source-analysis" />);
    const dialog = await openThreadViaReply();
    await publishReply(dialog, "关闭面板前发出的回复");
    await waitFor(() => {
      expect(api.postBodies).toHaveLength(1);
    });

    // 关闭面板：在途请求不中止
    fireEvent.click(
      within(dialog).getByRole("button", { name: "关闭评论详情" }),
    );
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });

    // 服务端此时才返回 201
    await act(async () => {
      const reply = replyItem(500, { body: "关闭面板前发出的回复" });
      applyServerReply(api, reply);
      postDeferred.resolve(jsonResponse(reply, 201));
      await Promise.resolve();
    });

    // 主列表摘要被容器刷新更新
    await waitFor(async () => {
      const card = await findCard(() => mainCommentList(), "根评论正文");
      expect(
        within(card).getByRole("button", { name: "查看全部 1 条回复" }),
      ).toBeInTheDocument();
    });

    // 重开面板：只见一条回复，已发表的草稿已清空
    const dialog2 = await openThreadViaReply();
    await waitFor(() => {
      expect(threadReplyList(dialog2).querySelectorAll("li").length).toBe(1);
    });
    expect(panelComposer(dialog2)).toHaveValue("");
  });

  it("重开前 201 未送达：草稿未改写时只产生一次 POST，落定后正文框为空且按钮恢复可用", async () => {
    const api = installApi();
    const postDeferred = deferred<Response>();
    api.state.post = () => postDeferred.promise;

    render(<NoteComments slug="cc-source-analysis" />);
    const dialog = await openThreadViaReply();
    await publishReply(dialog, "草稿 A");
    await waitFor(() => {
      expect(api.postBodies).toHaveLength(1);
    });

    // 关闭后立即重开：提交按钮仍被在途写入禁用
    fireEvent.click(
      within(dialog).getByRole("button", { name: "关闭评论详情" }),
    );
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });
    const dialog2 = await openThreadViaReply();
    await waitFor(() => {
      expect(
        within(dialog2).getByRole("button", { name: "发表回复" }),
      ).toBeDisabled();
    });

    // 旧 201 送达前点击提交：按钮禁用，不会产生第二个 POST
    fireEvent.click(within(dialog2).getByRole("button", { name: "发表回复" }));
    expect(api.postBodies).toHaveLength(1);

    // 旧请求落定
    await act(async () => {
      const reply = replyItem(500, { body: "草稿 A" });
      applyServerReply(api, reply);
      postDeferred.resolve(jsonResponse(reply, 201));
      await Promise.resolve();
    });

    // 落定后正文框为空、提交按钮恢复可用
    await waitFor(() => {
      expect(panelComposer(dialog2)).toHaveValue("");
    });
    // 草稿清空后点击提交：仍然不会产生第二个 POST
    fireEvent.click(within(dialog2).getByRole("button", { name: "发表回复" }));
    expect(api.postBodies).toHaveLength(1);
    // 填入新草稿后按钮恢复可用
    fireEvent.change(panelComposer(dialog2), { target: { value: "第二条" } });
    await waitFor(() => {
      expect(
        within(dialog2).getByRole("button", { name: "发表回复" }),
      ).not.toBeDisabled();
    });
  });

  it("重开前 201 未送达且草稿被改写为 B：正文框仍显示 B，sessionStorage 中该 scope 仍是 B", async () => {
    const api = installApi();
    const postDeferred = deferred<Response>();
    api.state.post = () => postDeferred.promise;

    render(<NoteComments slug="cc-source-analysis" />);
    const dialog = await openThreadViaReply();
    await publishReply(dialog, "草稿 A");
    await waitFor(() => {
      expect(api.postBodies).toHaveLength(1);
    });

    // 等待期间把草稿改写成 B
    fireEvent.change(panelComposer(dialog), { target: { value: "草稿 B" } });

    fireEvent.click(
      within(dialog).getByRole("button", { name: "关闭评论详情" }),
    );
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });

    await act(async () => {
      const reply = replyItem(500, { body: "草稿 A" });
      applyServerReply(api, reply);
      postDeferred.resolve(jsonResponse(reply, 201));
      await Promise.resolve();
    });

    const dialog2 = await openThreadViaReply();
    await waitFor(() => {
      expect(panelComposer(dialog2)).toHaveValue("草稿 B");
    });
    expect(
      globalThis.sessionStorage.getItem(
        "wangjinghong:note-comment-draft:cc-source-analysis:reply:401",
      ),
    ).toBe("草稿 B");
  });

  it("离开札记页后在途发表落定：重新挂载并打开同一楼，计数归零、正文框不再显示草稿 A、不产生第二个 POST", async () => {
    const api = installApi();
    const postDeferred = deferred<Response>();
    api.state.post = () => postDeferred.promise;

    const { rerender } = render(<NoteComments slug="cc-source-analysis" />);
    const dialog = await openThreadViaReply();
    await publishReply(dialog, "离开前发出的回复");
    await waitFor(() => {
      expect(api.postBodies).toHaveLength(1);
    });

    // 离开札记页
    rerender(<NoteComments slug="cc-other" />);
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });

    // 在途发表落定（清草稿由 store 内部执行，与组件是否挂载无关）
    await act(async () => {
      const reply = replyItem(500, { body: "离开前发出的回复" });
      applyServerReply(api, reply);
      postDeferred.resolve(jsonResponse(reply, 201));
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(
        globalThis.sessionStorage.getItem(
          "wangjinghong:note-comment-draft:cc-source-analysis:reply:401",
        ),
      ).toBeNull();
    });

    // 回到同一篇札记并打开同一楼
    api.state.listItems = [rootItem({ replyCount: 1 })];
    rerender(<NoteComments slug="cc-source-analysis" />);
    const dialog2 = await openThreadViaReply();
    await waitFor(() => {
      expect(threadReplyList(dialog2).querySelectorAll("li").length).toBe(1);
    });
    expect(panelComposer(dialog2)).toHaveValue("");
    fireEvent.change(panelComposer(dialog2), { target: { value: "再来一条" } });
    await waitFor(() => {
      expect(
        within(dialog2).getByRole("button", { name: "发表回复" }),
      ).not.toBeDisabled();
    });
    // 不产生第二个 POST
    expect(api.postBodies).toHaveLength(1);
    // 主列表摘要已更新
    const card = await findCard(() => mainCommentList(), "根评论正文");
    expect(
      within(card).getByRole("button", { name: "查看全部 1 条回复" }),
    ).toBeInTheDocument();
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

  it("容器刷新遇到 404 comment_not_found：根评论卡片被移除", async () => {
    const api = installApi();
    const postDeferred = deferred<Response>();
    api.state.post = () => postDeferred.promise;
    let phase: "open" | "closed" = "open";
    api.state.replies = () => {
      if (phase === "open") {
        return Promise.resolve(
          jsonResponse({ root: rootItem(), items: [], nextAfter: null }),
        );
      }
      return Promise.resolve(
        jsonResponse(
          { code: "comment_not_found", message: "未找到对应的评论。" },
          404,
        ),
      );
    };

    render(<NoteComments slug="cc-source-analysis" />);
    const dialog = await openThreadViaReply();
    await publishReply(dialog, "会被 404 的回复");
    await waitFor(() => {
      expect(api.postBodies).toHaveLength(1);
    });

    phase = "closed";
    fireEvent.click(
      within(dialog).getByRole("button", { name: "关闭评论详情" }),
    );
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });

    await act(async () => {
      const reply = replyItem(500, { body: "会被 404 的回复" });
      applyServerReply(api, reply);
      postDeferred.resolve(jsonResponse(reply, 201));
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(screen.queryByText("根评论正文")).toBeNull();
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

  it("面板关闭后写入失败：仍欠的权威刷新被补做，摘要不停在旧值", async () => {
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

    // 发表失败：写入序号变化，第一次刷新被丢弃；失败结算必须补做仍欠的刷新
    await act(async () => {
      postDeferred.resolve(
        jsonResponse({ code: "server_error", message: "服务异常。" }, 500),
      );
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(refreshQueue.length).toBe(2);
    });

    // 第一次刷新的响应即便送达也不得改写摘要
    await act(async () => {
      refreshQueue[0].resolve({
        root: rootItem({ replyCount: 1 }),
        items: [],
        nextAfter: null,
      });
      await Promise.resolve();
    });

    // 补做的刷新返回权威值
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

  it("根评论被服务端确认删除后，晚到的列表响应不再把它加回来", async () => {
    const api = installApi();
    api.state.session = {
      user: { id: 7, displayName: "成员甲", isCommentAdmin: true },
      csrfToken: "csrf-member",
      guestCommentsAllowed: true,
    };
    api.state.listItems = [rootItem()];
    const listDeferred = deferred<unknown>();
    let listCalls = 0;
    api.state.list = () => {
      listCalls += 1;
      if (listCalls === 1) {
        return Promise.resolve({
          items: api.state.listItems,
          nextBefore: 500,
          repliesEnabled: true,
        });
      }
      return listDeferred.promise;
    };
    api.state.remove = () =>
      jsonResponse({ code: "comment_not_found", message: "评论不存在。" }, 404);

    render(<NoteComments slug="cc-source-analysis" />);
    const card = await findCard(() => mainCommentList(), "根评论正文");

    // 「读取更多评论」在途
    fireEvent.click(screen.getByRole("button", { name: "读取更多评论" }));
    await waitFor(() => {
      expect(listCalls).toBe(2);
    });

    // 删除：服务端返回 404，根评论被移除
    fireEvent.click(within(card).getByRole("button", { name: "删除" }));
    fireEvent.click(within(card).getByRole("button", { name: "确认删除" }));
    await waitFor(() => {
      expect(screen.queryByText("根评论正文")).toBeNull();
    });

    // 晚到的列表响应：不得把已删除的根评论加回来
    await act(async () => {
      listDeferred.resolve({
        items: [rootItem()],
        nextBefore: null,
        repliesEnabled: true,
      });
      await Promise.resolve();
    });

    expect(screen.queryByText("根评论正文")).toBeNull();
  });  it("面板重开后首屏仍挂起就关闭：刷新责任移交容器，主卡片最终得到权威摘要", async () => {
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

  it("根卡删除 409 的补拉挂起时打开面板并发表：晚到的补拉不回退主卡片摘要", async () => {
    const api = installApi();
    api.state.session = {
      user: { id: 7, displayName: "成员甲", isCommentAdmin: true },
      csrfToken: "csrf-member",
      guestCommentsAllowed: true,
    };
    api.state.root = rootItem({ replyCount: 2 });
    api.state.listItems = [rootItem({ replyCount: 2 })];
    const refetchDeferred = deferred<unknown>();
    let repliesCalls = 0;
    api.state.replies = () => {
      repliesCalls += 1;
      if (repliesCalls === 1) return refetchDeferred.promise;
      return Promise.resolve({
        root: api.state.root,
        items: [],
        nextAfter: null,
      });
    };
    api.state.remove = () =>
      jsonResponse(
        { code: "reply_count_changed", message: "回复数已变化。", replyCount: 3 },
        409,
      );

    render(<NoteComments slug="cc-source-analysis" />);
    const card = await findCard(() => mainCommentList(), "根评论正文");

    // 删除根评论：服务端 409，卡片补拉权威摘要（挂起）
    fireEvent.click(within(card).getByRole("button", { name: "删除" }));
    fireEvent.click(within(card).getByRole("button", { name: "确认删除" }));
    await waitFor(() => {
      expect(api.deleteIds).toEqual([401]);
    });

    // 打开面板并发表回复：面板接管该楼摘要
    const dialog = await openThreadViaReply();
    await publishReply(dialog, "面板里的回复");
    await waitFor(() => {
      expect(within(dialog).getByText("相关回复共 3 条")).toBeInTheDocument();
    });
    const card2 = await findCard(() => mainCommentList(), "根评论正文");
    await waitFor(() => {
      expect(
        within(card2).getByRole("button", { name: "查看全部 3 条回复" }),
      ).toBeInTheDocument();
    });

    // 晚到的 409 补拉：不得回退主卡片摘要
    await act(async () => {
      refetchDeferred.resolve({
        root: rootItem({ replyCount: 2 }),
        items: [],
        nextAfter: null,
      });
      await Promise.resolve();
    });
    expect(
      within(card2).getByRole("button", { name: "查看全部 3 条回复" }),
    ).toBeInTheDocument();
  });

  it("真正卸载容器后重新挂载：新面板打开且旧 201 未交付时提交不产生第二个 POST", async () => {
    const api = installApi();
    const postDeferred = deferred<Response>();
    api.state.post = () => postDeferred.promise;

    const first = render(<NoteComments slug="cc-source-analysis" />);
    const dialog = await openThreadViaReply();
    await publishReply(dialog, "卸载前提交的回复");
    await waitFor(() => {
      expect(api.postBodies).toHaveLength(1);
    });

    // 真正卸载容器：模块级 store 仍保留在途写入
    first.unmount();

    // 重新挂载并打开同一楼
    render(<NoteComments slug="cc-source-analysis" />);
    const dialog2 = await openThreadViaReply();

    // 旧写入仍在途：提交按钮不可用，不会产生第二个 POST
    await waitFor(() => {
      expect(
        within(dialog2).getByRole("button", { name: "发表回复" }),
      ).toBeDisabled();
    });
    fireEvent.click(within(dialog2).getByRole("button", { name: "发表回复" }));
    expect(api.postBodies).toHaveLength(1);

    // 旧 201 交付：草稿清空、计数一致、主列表摘要同步
    await act(async () => {
      const reply = replyItem(500, { body: "卸载前提交的回复" });
      applyServerReply(api, reply);
      postDeferred.resolve(jsonResponse(reply, 201));
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(within(dialog2).getByText("相关回复共 1 条")).toBeInTheDocument();
    });
    expect(panelComposer(dialog2)).toHaveValue("");
    const card = await findCard(() => mainCommentList(), "根评论正文");
    await waitFor(() => {
      expect(
        within(card).getByRole("button", { name: "查看全部 1 条回复" }),
      ).toBeInTheDocument();
    });
  });
  it("409 完成后发表并关闭面板：容器 GET 仍更新主卡片的计数与预览", async () => {
    const api = installApi();
    api.state.session = {
      user: { id: 7, displayName: "成员甲", isCommentAdmin: true },
      csrfToken: "csrf-member",
      guestCommentsAllowed: true,
    };
    const preview = replyItem(402);
    api.state.root = rootItem({ replyCount: 2, latestReply: preview });
    api.state.listItems = [
      rootItem({ replyCount: 2, latestReply: preview }),
    ];
    const refetchDeferred = deferred<unknown>();
    let repliesCalls = 0;
    api.state.replies = () => {
      repliesCalls += 1;
      if (repliesCalls === 1) return refetchDeferred.promise;
      return Promise.resolve({
        root: api.state.root,
        items: [],
        nextAfter: null,
      });
    };
    api.state.remove = () =>
      jsonResponse(
        { code: "reply_count_changed", message: "回复数已变化。", replyCount: 3 },
        409,
      );
    const postDeferred = deferred<Response>();
    api.state.post = () => postDeferred.promise;

    render(<NoteComments slug="cc-source-analysis" />);
    const card = await findCard(() => mainCommentList(), "根评论正文");

    // 删除根评论：服务端 409，卡片补拉（挂起）
    fireEvent.click(within(card).getByRole("button", { name: "删除" }));
    fireEvent.click(within(card).getByRole("button", { name: "确认删除" }));
    await waitFor(() => {
      expect(api.deleteIds).toEqual([401]);
    });

    // 打开面板并发表
    const dialog = await openThreadViaReply();
    await publishReply(dialog, "409 之后的回复");
    await waitFor(() => {
      expect(api.postBodies).toHaveLength(1);
    });

    // 关闭面板
    await closeThread();

    // 409 的补拉此时才返回：面板已接管过，不再覆盖主卡片
    await act(async () => {
      refetchDeferred.resolve({
        root: rootItem({ replyCount: 2, latestReply: preview }),
        items: [],
        nextAfter: null,
      });
      await Promise.resolve();
    });

    // 201 交付：容器 GET 拿到权威摘要
    await act(async () => {
      const reply = replyItem(500, { body: "409 之后的回复" });
      applyServerReply(api, reply);
      postDeferred.resolve(jsonResponse(reply, 201));
      await Promise.resolve();
    });

    const card2 = await findCard(() => mainCommentList(), "根评论正文");
    await waitFor(() => {
      expect(
        within(card2).getByRole("button", { name: "查看全部 3 条回复" }),
      ).toBeInTheDocument();
    });
    // 预览也同步为最新回复
    await waitFor(() => {
      expect(within(card2).getByText(/访客丙：409 之后的回复/)).toBeInTheDocument();
    });
  });

  it("关闭面板后交付发表 404：根评论被移除，晚到列表不再复活该楼", async () => {
    const api = installApi();
    api.state.session = MEMBER_SESSION;
    api.state.nextBefore = 500;
    const listDeferred = deferred<unknown>();
    let listCalls = 0;
    api.state.list = () => {
      listCalls += 1;
      if (listCalls === 1) {
        return Promise.resolve({
          items: api.state.listItems,
          nextBefore: 500,
          repliesEnabled: true,
        });
      }
      return listDeferred.promise;
    };
    const postDeferred = deferred<Response>();
    api.state.post = () => postDeferred.promise;

    render(<NoteComments slug="cc-source-analysis" />);
    await findCard(() => mainCommentList(), "根评论正文");

    // 「读取更多评论」在途
    fireEvent.click(screen.getByRole("button", { name: "读取更多评论" }));
    await waitFor(() => {
      expect(listCalls).toBe(2);
    });

    // 打开面板发表后关闭面板
    const dialog = await openThreadViaReply();
    await publishReply(dialog, "根评论已消失");
    await waitFor(() => {
      expect(api.postBodies).toHaveLength(1);
    });
    await closeThread();

    // 404 到达：根评论被移除
    await act(async () => {
      postDeferred.resolve(
        jsonResponse(
          { code: "comment_not_found", message: "未找到该评论。" },
          404,
        ),
      );
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(screen.queryByText("根评论正文")).toBeNull();
    });

    // 晚到的列表响应：不得把已删除的楼加回来
    await act(async () => {
      listDeferred.resolve({
        items: [rootItem()],
        nextBefore: null,
        repliesEnabled: true,
      });
      await Promise.resolve();
    });
    expect(screen.queryByText("根评论正文")).toBeNull();
  });

  it("409 补拉挂起期间开关过面板：旧响应不得回退主卡片的计数与预览", async () => {
    const api = installApi();
    api.state.session = {
      user: { id: 7, displayName: "成员甲", isCommentAdmin: true },
      csrfToken: "csrf-member",
      guestCommentsAllowed: true,
    };
    const preview = replyItem(402);
    api.state.root = rootItem({ replyCount: 2, latestReply: preview });
    api.state.listItems = [rootItem({ replyCount: 2, latestReply: preview })];
    const refetchDeferred = deferred<unknown>();
    let repliesCalls = 0;
    api.state.replies = () => {
      repliesCalls += 1;
      if (repliesCalls === 1) return refetchDeferred.promise;
      return Promise.resolve({
        root: api.state.root,
        items: [],
        nextAfter: null,
      });
    };
    api.state.remove = () =>
      jsonResponse(
        { code: "reply_count_changed", message: "回复数已变化。", replyCount: 9 },
        409,
      );

    render(<NoteComments slug="cc-source-analysis" />);
    const card = await findCard(() => mainCommentList(), "根评论正文");
    fireEvent.click(within(card).getByRole("button", { name: "删除" }));
    fireEvent.click(within(card).getByRole("button", { name: "确认删除" }));
    await waitFor(() => {
      expect(repliesCalls).toBe(1);
    });

    // 补拉挂起期间打开面板：面板接管该楼摘要，随后关闭
    await openThreadViaReply();
    await closeThread();

    // 面板关闭后才交付旧的补拉响应
    await act(async () => {
      refetchDeferred.resolve({
        root: rootItem({ replyCount: 9, latestReply: replyItem(999) }),
        items: [],
        nextAfter: null,
      });
      await Promise.resolve();
    });

    // 计数与预览都不回退
    const card2 = await findCard(() => mainCommentList(), "根评论正文");
    expect(
      within(card2).getByRole("button", { name: "查看全部 2 条回复" }),
    ).toBeInTheDocument();
    expect(within(card2).getByText(/访客丙：回复正文-402/)).toBeInTheDocument();
    expect(within(card2).queryByText(/回复正文-999/)).toBeNull();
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

  it("面板的权威 GET 返回根评论 404 后关闭：不再对该楼发 GET", async () => {
    const api = installApi();
    const calls: Array<Deferred<unknown>> = [];
    api.state.replies = () => {
      const pending = deferred<unknown>();
      calls.push(pending);
      return pending.promise;
    };
    api.state.post = () =>
      jsonResponse(replyItem(500, { body: "会落定的回复" }), 201);

    render(<NoteComments slug="cc-source-analysis" />);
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

    await publishReply(dialog, "会落定的回复");
    await waitFor(() => {
      expect(calls.length).toBe(2);
    });

    // 权威 GET 返回根评论 404：面板进入已删除态
    await act(async () => {
      calls[1].resolve(
        jsonResponse(
          { code: "comment_not_found", message: "评论不存在。" },
          404,
        ),
      );
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(within(dialog).getByText("该评论已被删除")).toBeInTheDocument();
    });

    // 关闭面板：刷新责任已结束，不得再为该楼发 GET
    await closeThread();

    // 关闭后交付仍在途的写入：已确认删除的根评论不得再被安排刷新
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
          comment: replyItem(600) as unknown as CommentItem,
        },
      );
      await Promise.resolve();
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(calls.length).toBe(2);
  });

  it("写入已提交但 201 未交付时重挂载：主卡片从未出现 N+2", async () => {
    const api = installApi();
    const postDeferred = deferred<Response>();
    api.state.post = () => postDeferred.promise;
    const calls: Array<Deferred<unknown>> = [];
    api.state.replies = () => {
      const pending = deferred<unknown>();
      calls.push(pending);
      return pending.promise;
    };
    api.state.root = rootItem({ replyCount: 1 });
    api.state.listItems = [rootItem({ replyCount: 1 })];

    const first = render(<NoteComments slug="cc-source-analysis" />);
    const dialog = await openThreadViaReply();
    await waitFor(() => {
      expect(calls.length).toBe(1);
    });
    await act(async () => {
      calls[0].resolve({
        root: rootItem({ replyCount: 1 }),
        items: [replyItem(402)],
        nextAfter: null,
      });
      await Promise.resolve();
    });
    await publishReply(dialog, "已提交的回复");
    await waitFor(() => {
      expect(api.postBodies).toHaveLength(1);
    });

    // 整页卸载：201 尚未交付，写入仍在途
    first.unmount();

    // 服务端已提交：根列表读到的新摘要已经包含这条回复
    api.state.root = rootItem({ replyCount: 2 });
    api.state.listItems = [rootItem({ replyCount: 2 })];
    render(<NoteComments slug="cc-source-analysis" />);
    const card = await findCard(() => mainCommentList(), "根评论正文");
    await waitFor(() => {
      expect(
        within(card).getByRole("button", { name: "查看全部 2 条回复" }),
      ).toBeInTheDocument();
    });

    // 重开面板：面板的首屏也已经包含这条回复
    const dialog2 = await openThreadViaReply();
    await waitFor(() => {
      expect(calls.length).toBe(2);
    });
    await act(async () => {
      calls[1].resolve({
        root: rootItem({ replyCount: 2 }),
        items: [replyItem(402), replyItem(500)],
        nextAfter: null,
      });
      await Promise.resolve();
    });

    // 旧的 201 此刻才交付：不得把计数加到 3
    await act(async () => {
      postDeferred.resolve(
        jsonResponse(replyItem(500, { body: "已提交的回复" }), 201),
      );
      await Promise.resolve();
    });

    const card2 = await findCard(() => mainCommentList(), "根评论正文");
    expect(
      within(card2).queryByRole("button", { name: "查看全部 3 条回复" }),
    ).toBeNull();
    expect(
      within(card2).getByRole("button", { name: "查看全部 2 条回复" }),
    ).toBeInTheDocument();
    // 面板同样不得显示重复加减后的计数
    expect(within(dialog2).queryByText("相关回复共 3 条")).toBeNull();

    // 权威读返回后：面板显示的仍是权威计数
    await act(async () => {
      calls[2].resolve({
        root: rootItem({ replyCount: 2 }),
        items: [replyItem(402), replyItem(500)],
        nextAfter: null,
      });
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(within(dialog2).getByText("相关回复共 2 条")).toBeInTheDocument();
    });
    expect(within(dialog2).queryByText("相关回复共 3 条")).toBeNull();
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

    // 一次失败写入：登记仍在 → 容器补做权威刷新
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
    await waitFor(() => {
      expect(calls.length).toBe(3);
    });
  });

  it("根卡删除落定前打开的面板：删除落定后面板进入已删除态", async () => {
    const api = installApi();
    api.state.session = {
      user: { id: 7, displayName: "成员甲", isCommentAdmin: true },
      csrfToken: "csrf-member",
      guestCommentsAllowed: true,
    };
    const deleteDeferred = deferred<Response>();
    api.state.remove = () => deleteDeferred.promise;
    const calls: Array<Deferred<unknown>> = [];
    api.state.replies = () => {
      const pending = deferred<unknown>();
      calls.push(pending);
      return pending.promise;
    };

    render(<NoteComments slug="cc-source-analysis" />);
    const card = await findCard(() => mainCommentList(), "根评论正文");
    fireEvent.click(within(card).getByRole("button", { name: "删除" }));
    fireEvent.click(within(card).getByRole("button", { name: "确认删除" }));
    await waitFor(() => {
      expect(api.deleteIds).toEqual([401]);
    });

    // 删除尚未落定：面板仍可打开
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

    // 删除落定：已打开的面板进入已删除态，主卡片被移除
    await act(async () => {
      deleteDeferred.resolve(new Response(null, { status: 204 }));
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(within(dialog).getByText("该评论已被删除")).toBeInTheDocument();
    });
    await waitFor(() => {
      expect(screen.queryByText("根评论正文")).toBeNull();
    });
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

  it("409 补拉失败：本地二次确认仍可用，主卡片不被兜底覆盖，权威计数最终应用", async () => {
    const api = installApi();
    api.state.session = {
      user: { id: 7, displayName: "成员甲", isCommentAdmin: true },
      csrfToken: "csrf-member",
      guestCommentsAllowed: true,
    };
    const preview = replyItem(402);
    api.state.root = rootItem({ replyCount: 2, latestReply: preview });
    api.state.listItems = [rootItem({ replyCount: 2, latestReply: preview })];
    const calls: Array<Deferred<unknown>> = [];
    let repliesCalls = 0;
    api.state.replies = () => {
      repliesCalls += 1;
      // 第四次是 409 补拉：服务端失败
      if (repliesCalls === 4) {
        return Promise.resolve(
          jsonResponse({ code: "server_error", message: "服务异常。" }, 500),
        );
      }
      const pending = deferred<unknown>();
      calls.push(pending);
      return pending.promise;
    };
    api.state.post = () =>
      jsonResponse(replyItem(500, { body: "先发表的回复" }), 201);
    api.state.remove = () =>
      jsonResponse(
        { code: "reply_count_changed", message: "回复数已变化。", replyCount: 4 },
        409,
      );

    render(<NoteComments slug="cc-source-analysis" />);
    const dialog = await openThreadViaReply();
    await waitFor(() => {
      expect(repliesCalls).toBe(1);
    });
    await act(async () => {
      calls[0].resolve({
        root: rootItem({ replyCount: 2, latestReply: preview }),
        items: [replyItem(402), replyItem(403)],
        nextAfter: null,
      });
      await Promise.resolve();
    });

    // 发表回复：面板发起权威刷新（挂起）
    await publishReply(dialog, "先发表的回复");
    await waitFor(() => {
      expect(repliesCalls).toBe(2);
    });

    // 关闭面板：未完成的刷新移交给容器接手（挂起）
    await closeThread();
    await waitFor(() => {
      expect(repliesCalls).toBe(3);
    });

    // 删除根评论遇到 409：补拉失败
    const card = await findCard(() => mainCommentList(), "根评论正文");
    fireEvent.click(within(card).getByRole("button", { name: "删除" }));
    fireEvent.click(within(card).getByRole("button", { name: "确认删除" }));
    await waitFor(() => {
      expect(repliesCalls).toBe(4);
    });

    // 本地二次确认仍可用
    await waitFor(() => {
      expect(
        within(card).getByText("该评论下已有 4 条回复，请再次确认删除。"),
      ).toBeInTheDocument();
    });
    expect(
      within(card).getByText("确认删除？（含 4 条回复）"),
    ).toBeInTheDocument();

    // 兜底只供本地使用：主卡片摘要不被改写，也没有被误记为已完成
    expect(
      within(card).getByRole("button", { name: "查看全部 3 条回复" }),
    ).toBeInTheDocument();

    // 容器接手的权威 GET 返回权威值：计数与预览照常应用
    // （失败的 409 补拉不得作废这次读取）
    await act(async () => {
      calls[2].resolve({
        root: rootItem({ replyCount: 5, latestReply: replyItem(600) }),
        items: [],
        nextAfter: null,
      });
      await Promise.resolve();
    });
    const card2 = await findCard(() => mainCommentList(), "根评论正文");
    await waitFor(() => {
      expect(
        within(card2).getByRole("button", { name: "查看全部 5 条回复" }),
      ).toBeInTheDocument();
    });
    expect(within(card2).getByText(/访客丙：回复正文-600/)).toBeInTheDocument();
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

});
