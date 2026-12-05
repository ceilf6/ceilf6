import { describe, expect, it } from "vitest";
import {
  CommentThreadScheduler,
  mergeReplyItems,
  pickStrongestRefetch,
  toRefetchSpec,
} from "./noteCommentThreadScheduler";
import type { CommentItem } from "../data/comments";

function item(id: number, replyToId: number | null = null): CommentItem {
  return {
    id,
    body: "回复正文-" + id,
    createdAt: "2026-12-04T09:00:00Z",
    canDelete: false,
    author: { kind: "guest", id: null, displayName: "访客丙" },
    parentId: 401,
    replyTo:
      replyToId === null
        ? null
        : {
            id: replyToId,
            author: { kind: "member", id: 3, displayName: "被回复者" },
          },
    replyCount: 0,
    latestReply: null,
  };
}

describe("楼中楼面板请求调度", () => {
  it("同游标更早的请求作废：迟到的响应不得写入面板状态", () => {
    const scheduler = new CommentThreadScheduler();
    const first = scheduler.issue(
      { type: "advance", cursor: 20 },
      new AbortController(),
      0,
    );
    const second = scheduler.issue(
      { type: "advance", cursor: 20 },
      new AbortController(),
      0,
    );
    expect(scheduler.isCurrent(first)).toBe(false);
    expect(scheduler.isCurrent(second)).toBe(true);
    expect(first.invalidated).toBe(true);
    expect(first.ctrl.signal.aborted).toBe(true);
  });

  it("不同游标的请求互不取代：另一页的分页仍在途", () => {
    const scheduler = new CommentThreadScheduler();
    const first = scheduler.issue(
      { type: "advance", cursor: 20 },
      new AbortController(),
      0,
    );
    const second = scheduler.issue(
      { type: "advance", cursor: 40 },
      new AbortController(),
      0,
    );
    expect(scheduler.isCurrent(first)).toBe(true);
    expect(scheduler.isCurrent(second)).toBe(true);
    expect(scheduler.inflightRequests()).toHaveLength(2);
  });

  it("重建的游标恒为 null：重发描述保留替换语义", () => {
    const scheduler = new CommentThreadScheduler();
    const request = scheduler.issue(
      { type: "rebuild", cursor: null },
      new AbortController(),
      0,
    );
    expect(toRefetchSpec(request)).toEqual({ type: "rebuild", cursor: null });
  });

  it("待重发条目按类型取最强：重建 > 合并 > 只刷新摘要", () => {
    const scheduler = new CommentThreadScheduler();
    scheduler.addPendingRefetch({ type: "refresh", cursor: 10 });
    scheduler.addPendingRefetch({ type: "advance", cursor: 20 });
    scheduler.addPendingRefetch({ type: "rebuild", cursor: null });
    expect(scheduler.takeStrongestRefetch()).toEqual({
      type: "rebuild",
      cursor: null,
    });
    expect(scheduler.takeStrongestRefetch()).toEqual({
      type: "advance",
      cursor: 20,
    });
    expect(scheduler.takeStrongestRefetch()).toEqual({
      type: "refresh",
      cursor: 10,
    });
    expect(scheduler.takeStrongestRefetch()).toBeNull();
  });

  it("同一游标的待重发条目只保留类型更强的一条", () => {
    const scheduler = new CommentThreadScheduler();
    scheduler.addPendingRefetch({ type: "refresh", cursor: 10 });
    scheduler.addPendingRefetch({ type: "advance", cursor: 10 });
    expect(scheduler.pendingRefetches()).toHaveLength(1);
    expect(scheduler.pendingRefetches()[0].type).toBe("advance");
  });

  it("摘要令牌：更旧的令牌不得再写摘要", () => {
    const scheduler = new CommentThreadScheduler();
    const first = scheduler.issue(
      { type: "refresh", cursor: null },
      new AbortController(),
      0,
    );
    const second = scheduler.issue(
      { type: "refresh", cursor: null },
      new AbortController(),
      0,
    );
    expect(scheduler.applySummaryToken(second.summaryToken)).toBe(true);
    expect(scheduler.applySummaryToken(first.summaryToken)).toBe(false);
    expect(scheduler.isSummaryStale(first.summaryToken)).toBe(true);
    expect(scheduler.isSummaryStale(second.summaryToken)).toBe(false);
  });

  it("翻页加载锁：只有持有者能解锁", () => {
    const scheduler = new CommentThreadScheduler();
    const refresh = scheduler.issue(
      { type: "refresh", cursor: null },
      new AbortController(),
      0,
    );
    const advance = scheduler.issue(
      { type: "advance", cursor: 20 },
      new AbortController(),
      0,
    );
    expect(scheduler.settle(refresh)).toBe(false);
    expect(scheduler.settle(advance)).toBe(true);
  });

  it("已应用游标：同一游标上更新的请求成功应用后，旧请求的失败不再展示", () => {
    const scheduler = new CommentThreadScheduler();
    const first = scheduler.issue(
      { type: "advance", cursor: 20 },
      new AbortController(),
      0,
    );
    scheduler.markApplied(20, first.id);
    expect(scheduler.appliedRequestId(20)).toBe(first.id);
    const second = scheduler.issue(
      { type: "advance", cursor: 20 },
      new AbortController(),
      0,
    );
    scheduler.markApplied(20, second.id);
    expect(scheduler.appliedRequestId(20)).toBe(second.id);
  });

  it("合并回复：剔除已删除 id、清空指向它的前缀、按 id 升序去重", () => {
    const merged = mergeReplyItems(
      [item(2, 1)],
      [item(1), item(3)],
      new Set([1]),
    );
    expect(merged.map((entry) => entry.id)).toEqual([2, 3]);
    expect(merged[0].replyTo).toBeNull();
  });

  it("待重发条目的类型优先级：重建替换整份列表", () => {
    expect(pickStrongestRefetch([{ type: "refresh", cursor: 1 }])).toBe(0);
    expect(
      pickStrongestRefetch([
        { type: "advance", cursor: 1 },
        { type: "rebuild", cursor: null },
      ]),
    ).toBe(1);
    expect(pickStrongestRefetch([])).toBe(-1);
  });
});
