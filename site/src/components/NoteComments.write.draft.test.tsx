import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { NoteComments } from "./NoteComments";
import { resetCommentWriteStore } from "./commentWriteStore";
import { applyServerReply, deferred, findCard, installApi, jsonResponse, mainCommentList, openThreadViaReply, panelComposer, publishReply, replyItem, rootItem, threadReplyList } from "./noteCommentsWriteTestKit";
import type { Deferred } from "./noteCommentsWriteTestKit";

describe("札记评论楼中楼写入侧（S5）· 草稿生命周期", () => {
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
    // 空表单不再触发二次 POST
    expect(panelComposer(dialog2)).toHaveValue("");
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
});
