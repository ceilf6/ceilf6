import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearCommentAttachmentsIfUnchanged,
  clearCommentPendingRefresh,
  commentReplyScope,
  commentRootKey,
  disposeCommentDraftAttachments,
  getCommentDraftAttachments,
  getCommentDraftVersion,
  getCommentEventBufferStart,
  getCommentRootEventsAfter,
  getCommentRootSnapshot,
  hasCommentPendingRefresh,
  invalidateCommentAttachments,
  markCommentRootTerminated,
  notifyCommentRootDeleted,
  openCommentPendingRefresh,
  resetCommentWriteStore,
  setCommentDraftAttachments,
  settleCommentWrite,
  startCommentWrite,
  subscribeCommentDraftVersion,
  subscribeCommentRootEvents,
  subscribeCommentSlugEvents,
} from "./commentWriteStore";
import type { CommentWriteEvent } from "./commentWriteStore";
import { replyItem } from "./noteCommentsWriteTestKit";
import { readCommentDraft, writeCommentDraft } from "../data/comments";
import type { CommentItem } from "../data/comments";

describe("札记评论楼中楼写入侧（S5）· 写入侧 store 单测", () => {
  beforeEach(() => {
    resetCommentWriteStore();
    globalThis.sessionStorage.clear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    globalThis.sessionStorage.clear();
    resetCommentWriteStore();
  });

  it("store 结算成功时清空草稿：订阅者收到版本通知时草稿已清空", () => {
    const scope = commentReplyScope(401);
    writeCommentDraft("cc-source-analysis", "草稿正文", scope);
    const seen: Array<{ body: string | null; version: number }> = [];
    const unsubscribe = subscribeCommentDraftVersion(
      "cc-source-analysis",
      scope,
      () => {
        seen.push({
          body: readCommentDraft("cc-source-analysis", scope),
          version: getCommentDraftVersion("cc-source-analysis", scope),
        });
      },
    );

    startCommentWrite("cc-source-analysis", { parentId: 401, kind: "create" });
    settleCommentWrite(
      "cc-source-analysis",
      { parentId: 401, kind: "create" },
      {
        status: "created",
        kind: "create",
        parentId: 401,
        comment: replyItem(500) as unknown as CommentItem,
        submitted: { parentId: 401, replyToId: null, body: "草稿正文" },
      },
    );
    unsubscribe();

    // 草稿清理由 store 在结算时完成：通知到达时草稿与版本都已同步
    expect(seen).toHaveLength(1);
    expect(seen[0].body).toBe("");
    expect(seen[0].version).toBe(1);
    expect(readCommentDraft("cc-source-analysis", scope)).toBe("");
  });

  it("补发缓冲有界：超出上限后丢弃最旧事件，在途写入与未完成刷新登记独立保留", () => {
    const rootKey = commentRootKey("cc-source-analysis", 401);
    // 先给 401 楼结算一次：它的序号会成为后来挂载面板的补发基线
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
    const baseline = getCommentRootSnapshot(rootKey).seq;
    // 未完成的权威刷新登记独立于事件缓冲
    openCommentPendingRefresh("cc-source-analysis", 401, null);

    // 其他楼的写入把缓冲撑过上限
    for (let index = 0; index < 260; index += 1) {
      settleCommentWrite(
        "cc-source-analysis",
        { parentId: 500 + index, kind: "create" },
        {
          status: "created",
          kind: "create",
          parentId: 500 + index,
          comment: replyItem(600 + index) as unknown as CommentItem,
        },
      );
    }

    // 更早的历史已被丢弃：补发不再完整，订阅者必须走权威读取对账
    expect(getCommentEventBufferStart()).toBeGreaterThan(baseline);
    expect(getCommentRootEventsAfter(rootKey, baseline)).toHaveLength(0);
    // 在途写入与未完成刷新登记不受缓冲上限影响
    expect(hasCommentPendingRefresh("cc-source-analysis", 401)).toBe(true);
  });

  it("store 事件通道：补发快照序号之后的事件，事件自带完整载荷，失败与中止同样移除表项", () => {
    const rootKey = commentRootKey("cc-source-analysis", 401);
    const seen: CommentWriteEvent[] = [];
    const unsubscribe = subscribeCommentRootEvents(rootKey, (event) => {
      seen.push(event);
    });

    startCommentWrite("cc-source-analysis", { parentId: 401, kind: "create" });
    expect(getCommentRootSnapshot(rootKey).inFlight).toBe(1);

    settleCommentWrite(
      "cc-source-analysis",
      { parentId: 401, kind: "create" },
      {
        status: "created",
        kind: "create",
        parentId: 401,
        comment: replyItem(500) as unknown as CommentItem,
        submitted: { parentId: 401, replyToId: null, body: "正文" },
      },
    );
    expect(seen).toHaveLength(1);
    expect(seen[0].outcome?.status).toBe("created");
    // 事件自带完整载荷
    const created = seen[0].outcome as { comment: { id: number } };
    expect(created.comment.id).toBe(500);
    // 补发：快照序号之后的事件
    const replayed = getCommentRootEventsAfter(rootKey, 0);
    expect(replayed).toHaveLength(1);
    expect(replayed[0].seq).toBe(seen[0].seq);
    // 表项在落定后移除
    expect(getCommentRootSnapshot(rootKey).inFlight).toBe(0);

    // 失败与中止同样移除表项
    startCommentWrite("cc-source-analysis", {
      parentId: 401,
      kind: "delete",
      commentId: 402,
    });
    expect(getCommentRootSnapshot(rootKey).inFlight).toBe(1);
    settleCommentWrite(
      "cc-source-analysis",
      { parentId: 401, kind: "delete", commentId: 402 },
      {
        status: "aborted",
        kind: "delete",
        parentId: 401,
        commentId: 402,
      },
    );
    expect(getCommentRootSnapshot(rootKey).inFlight).toBe(0);

    unsubscribe();
  });

  it("登记未完成的权威刷新：最后一个订阅者退订时移交给容器，登记清除后不再移交", async () => {
    const rootKey = commentRootKey("cc-source-analysis", 401);
    // 移交事件走 slug 通道（容器订阅的就是这一路）
    const seen: CommentWriteEvent[] = [];
    const unsubscribeSlug = subscribeCommentSlugEvents(
      "cc-source-analysis",
      (event) => {
        seen.push(event);
      },
    );
    const handovers = () => seen.filter((event) => event.type === "handover");

    // 未登记：退订不产生移交
    const unsubscribeFirst = subscribeCommentRootEvents(rootKey, () => {});
    unsubscribeFirst();
    await Promise.resolve();
    expect(handovers()).toHaveLength(0);

    // 已登记：最后一个订阅者退订时移交仍未完成的刷新
    const unsubscribeSecond = subscribeCommentRootEvents(rootKey, () => {});
    openCommentPendingRefresh("cc-source-analysis", 401, 20);
    unsubscribeSecond();
    await Promise.resolve();
    expect(handovers()).toHaveLength(1);
    expect(handovers()[0].parentId).toBe(401);
    expect(handovers()[0].cursor).toBe(20);

    // 登记已清除：退订不再移交
    const unsubscribeThird = subscribeCommentRootEvents(rootKey, () => {});
    clearCommentPendingRefresh("cc-source-analysis", 401);
    unsubscribeThird();
    await Promise.resolve();
    expect(handovers()).toHaveLength(1);

    unsubscribeSlug();
  });

  it("纯浏览未登记根评论返回共享空快照，不逐楼分配状态；代次校验防止旧请求清除新刷新登记", () => {
    const snapA = getCommentRootSnapshot(commentRootKey("cc-source-analysis", 1001));
    const snapB = getCommentRootSnapshot(commentRootKey("cc-source-analysis", 1002));
    expect(Object.is(snapA, snapB)).toBe(true);
    expect(snapA).toEqual({ inFlight: 0, createInFlight: 0, seq: 0 });

    const gen1 = openCommentPendingRefresh("cc-source-analysis", 401, 20);
    const gen2 = openCommentPendingRefresh("cc-source-analysis", 401, null);
    expect(gen1).toBe(1);
    expect(gen2).toBe(2);

    // 未绑定代次（null）与旧代次（gen1）都不得清除 gen2
    clearCommentPendingRefresh("cc-source-analysis", 401, null);
    clearCommentPendingRefresh("cc-source-analysis", 401, gen1);
    expect(hasCommentPendingRefresh("cc-source-analysis", 401)).toBe(true);

    // 对应代次（gen2）才允许完成清除
    clearCommentPendingRefresh("cc-source-analysis", 401, gen2);
    expect(hasCommentPendingRefresh("cc-source-analysis", 401)).toBe(false);
  });

  it("图片附件草稿 store：按提交快照清理、400 invalid_images 翻转可重试错误态、根评终止态自动取消上传并释放 ObjectURL", () => {
    const revokeSpy = vi
      .spyOn(URL, "revokeObjectURL")
      .mockImplementation(() => {});
    const f1 = new File(["1"], "a.png", { type: "image/png" });
    const f2 = new File(["2"], "b.png", { type: "image/png" });
    const tok1 = "1".repeat(32);
    const tok2 = "2".repeat(32);

    setCommentDraftAttachments("slug-a", undefined, () => [
      {
        localId: "att-1",
        file: f1,
        previewUrl: "blob:att-1",
        status: "ready",
        uploadToken: tok1,
        width: 100,
        height: 80,
        errorMessage: null,
      },
      {
        localId: "att-2",
        file: f2,
        previewUrl: "blob:att-2",
        status: "ready",
        uploadToken: tok2,
        width: 120,
        height: 90,
        errorMessage: null,
      },
    ]);

    clearCommentAttachmentsIfUnchanged("slug-a", undefined, [tok1]);
    expect(
      getCommentDraftAttachments("slug-a").map((a) => a.localId),
    ).toEqual(["att-2"]);
    expect(revokeSpy).toHaveBeenCalledWith("blob:att-1");

    invalidateCommentAttachments("slug-a", undefined, [tok2]);
    const invalidated = getCommentDraftAttachments("slug-a")[0];
    expect(invalidated.status).toBe("error");
    expect(invalidated.uploadToken).toBeNull();
    expect(invalidated.file).toBe(f2);
    expect(invalidated.previewUrl).toBe("blob:att-2");

    const replyScope401 = commentReplyScope(401);
    const replyScope402 = commentReplyScope(402);
    setCommentDraftAttachments("slug-a", replyScope401, () => [
      {
        localId: "r-401",
        file: f1,
        previewUrl: "blob:r-401",
        status: "uploading",
        uploadToken: null,
        width: null,
        height: null,
        errorMessage: null,
      },
    ]);
    setCommentDraftAttachments("slug-a", replyScope402, () => [
      {
        localId: "r-402",
        file: f2,
        previewUrl: "blob:r-402",
        status: "ready",
        uploadToken: "3".repeat(32),
        width: 60,
        height: 60,
        errorMessage: null,
      },
    ]);

    notifyCommentRootDeleted("slug-a", 401);
    expect(getCommentDraftAttachments("slug-a", replyScope401)).toEqual([]);
    expect(revokeSpy).toHaveBeenCalledWith("blob:r-401");
    expect(getCommentDraftAttachments("slug-a", replyScope402)).toHaveLength(1);
    expect(getCommentDraftAttachments("slug-a")).toHaveLength(1);

    markCommentRootTerminated("slug-a", 403);
    setCommentDraftAttachments("slug-a", commentReplyScope(403), () => [
      {
        localId: "late-403",
        file: f1,
        previewUrl: "blob:late-403",
        status: "ready",
        uploadToken: "4".repeat(32),
        width: 50,
        height: 50,
        errorMessage: null,
      },
    ]);
    expect(
      getCommentDraftAttachments("slug-a", commentReplyScope(403)),
    ).toEqual([]);
    expect(revokeSpy).toHaveBeenCalledWith("blob:late-403");

    disposeCommentDraftAttachments("slug-a");
    revokeSpy.mockRestore();
  });
});
