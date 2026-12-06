import { describe, expect, it } from "vitest";
import {
  CommentThreadScheduler,
  decideReconciliation,
  isIdInCoveredRange,
  mergeReplyItems,
  pickStrongestRefetch,
  toRefetchSpec,
  type ReconciliationAction,
  type ReconciliationInput,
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

  it("取消单个或全部重建后可再次加载", () => {
    const scheduler = new CommentThreadScheduler();
    const rebuild = () => scheduler.issue({ type: "rebuild", cursor: null }, new AbortController(), 0);
    const first = rebuild();
    expect(scheduler.isRebuildInFlight()).toBe(true);
    scheduler.invalidate(first);
    expect(scheduler.isRebuildInFlight()).toBe(false);
    rebuild();
    scheduler.invalidateAll();
    expect(scheduler.isRebuildInFlight()).toBe(false);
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

  it("覆盖区间判定遵循 (after, nextAfter] 游标契约", () => {
    expect(isIdInCoveredRange(1, null, 20)).toBe(true);
    expect(isIdInCoveredRange(20, null, 20)).toBe(true);
    expect(isIdInCoveredRange(21, null, 20)).toBe(false);
    expect(isIdInCoveredRange(20, 20, 40)).toBe(false);
    expect(isIdInCoveredRange(21, 20, 40)).toBe(true);
    expect(isIdInCoveredRange(40, 20, 40)).toBe(true);
    expect(isIdInCoveredRange(41, 20, 40)).toBe(false);
    expect(isIdInCoveredRange(20, 20, null)).toBe(false);
    expect(isIdInCoveredRange(999, 20, null)).toBe(true);
    expect(isIdInCoveredRange(1, null, null)).toBe(true);
  });

  it("结算仲裁集中选请求、作废旧分页并保留用户展开意图", () => {
    const scheduler = new CommentThreadScheduler();
    scheduler.markFirstPageRequested();
    // 失败的重建 + 在途摘要刷新 + 用户点击的展开请求同时存在
    scheduler.setRetrySpec({ type: "rebuild", cursor: null });
    const oldRefresh = scheduler.issue(
      { type: "refresh", cursor: 20 },
      new AbortController(),
      0,
    );
    const userExpandSpec = scheduler.prepareUserExpand(20);
    expect(userExpandSpec).toEqual({ type: "advance", cursor: 20 });
    const userExpand = scheduler.issue(
      userExpandSpec!,
      new AbortController(),
      0,
      { userExpand: true },
    );
    expect(scheduler.isPaginationLocked()).toBe(true);

    // 结算仲裁选中重建，作废在途摘要与旧分页，释放翻页锁
    const plan = scheduler.prepareSettlement();
    expect(plan).toEqual({
      spec: { type: "rebuild", cursor: null },
      invalidatedPagination: true,
    });
    expect(oldRefresh.invalidated).toBe(true);
    expect(userExpand.invalidated).toBe(true);
    expect(scheduler.isPaginationLocked()).toBe(false);

    // 重建落地替换列表版本后，用户展开意图按新游标排队补发
    expect(scheduler.replaceListVersion(25)).toBe(true);
    expect(scheduler.takeNextPendingRefetch()).toEqual({
      type: "advance",
      cursor: 25,
    });
  });

  it("重建在途时点击展开记录意图，重建落地后按新游标补发", () => {
    const scheduler = new CommentThreadScheduler();
    const rebuild = scheduler.issue(
      { type: "rebuild", cursor: null },
      new AbortController(),
      0,
    );
    expect(scheduler.prepareUserExpand(20)).toBeNull();
    scheduler.settle(rebuild);
    expect(scheduler.replaceListVersion(30)).toBe(true);
    expect(scheduler.takeNextPendingRefetch()).toEqual({
      type: "advance",
      cursor: 30,
    });
  });

  it("响应写入权一次算清：四类请求的列表、游标、摘要与重发权限符合契约", () => {
    const scheduler = new CommentThreadScheduler();
    // 1. advance（首屏）正常落地：合并列表、写摘要、标记就绪
    const first = scheduler.issue(
      { type: "advance", cursor: null },
      new AbortController(),
      0,
    );
    expect(scheduler.resolvePageResponse(first, 20)).toEqual({
      listOp: "merge",
      applySummary: true,
      markReady: true,
      stale: false,
      skipFollowUp: false,
      reissueRebuild: false,
    });

    // 2. refresh 落地：绝不写列表或游标，只写摘要
    const refresh = scheduler.issue(
      { type: "refresh", cursor: 20 },
      new AbortController(),
      1,
    );
    expect(scheduler.resolvePageResponse(refresh, null)).toEqual({
      listOp: "none",
      applySummary: true,
      markReady: false,
      stale: false,
      skipFollowUp: false,
      reissueRebuild: false,
    });

    // 3. verify 落地：不写列表、游标、摘要或就绪态
    const verify = scheduler.issue(
      { type: "verify", cursor: 20 },
      new AbortController(),
      1,
    );
    expect(scheduler.resolvePageResponse(verify, null)).toEqual({
      listOp: "none",
      applySummary: false,
      markReady: false,
      stale: false,
      skipFollowUp: false,
      reissueRebuild: false,
    });

    // 4. 被更新的摘要刷新取代的重建：不得提交旧列表与旧游标，要求保留重建责任重发
    const staleRebuild = scheduler.issue(
      { type: "rebuild", cursor: null },
      new AbortController(),
      1,
    );
    const newerRefresh = scheduler.issue(
      { type: "refresh", cursor: 20 },
      new AbortController(),
      1,
    );
    expect(scheduler.resolvePageResponse(newerRefresh, null).applySummary).toBe(
      true,
    );
    expect(scheduler.resolvePageResponse(staleRebuild, null)).toEqual({
      listOp: "none",
      applySummary: false,
      markReady: false,
      stale: true,
      skipFollowUp: true,
      reissueRebuild: true,
    });

    // 5. 未被取代的新重建落地：替换列表与游标、写摘要并标记就绪
    const freshRebuild = scheduler.issue(
      { type: "rebuild", cursor: null },
      new AbortController(),
      1,
    );
    expect(scheduler.resolvePageResponse(freshRebuild, 20)).toEqual({
      listOp: "replace",
      applySummary: true,
      markReady: true,
      stale: false,
      skipFollowUp: false,
      reissueRebuild: false,
    });

    // 6. 被更新读取取代的旧中间页（nextAfter 非空）：整包丢弃并按原游标入队补读
    const staleMidPage = scheduler.issue(
      { type: "advance", cursor: 20 },
      new AbortController(),
      1,
    );
    const newerSummary = scheduler.issue(
      { type: "refresh", cursor: null },
      new AbortController(),
      1,
    );
    scheduler.resolvePageResponse(newerSummary, 20);
    expect(scheduler.resolvePageResponse(staleMidPage, 40)).toEqual({
      listOp: "none",
      applySummary: false,
      markReady: false,
      stale: true,
      skipFollowUp: true,
      reissueRebuild: false,
    });
    expect(scheduler.takeNextPendingRefetch()).toEqual({
      type: "advance",
      cursor: 20,
    });
  });

  it("gateResponse 统一收口响应准入：旧同游标忽略、写入中入队丢弃、正常放行", () => {
    const scheduler = new CommentThreadScheduler();
    const first = scheduler.issue(
      { type: "advance", cursor: 20 },
      new AbortController(),
      1,
    );
    const second = scheduler.issue(
      { type: "advance", cursor: 20 },
      new AbortController(),
      1,
    );
    expect(scheduler.gateResponse(first, 1, 0)).toBe("ignore");
    expect(scheduler.gateResponse(second, 1, 1)).toBe("discard");
    expect(scheduler.takeNextPendingRefetch()).toEqual({
      type: "advance",
      cursor: 20,
    });
    expect(scheduler.gateResponse(second, 1, 0)).toBe("apply");
  });
});

/** 连续的回复条目（按 id 升序）：便于构造对账判定的输入。 */
function ids(from: number, to: number): CommentItem[] {
  return Array.from({ length: to - from + 1 }, (_, index) => item(from + index));
}

/**
 * 对账判定的表驱动用例。
 *
 * 每个用例只改动一处，其余输入保持不变，这样失败时能直接看出是哪一支判定出的结论。
 * 判定顺序：已被取代/刚替换过列表 → 覆盖区间身份不一致 → 核对读分支 → 未到末页 →
 * 尾条不一致 / 区间外尾部不可信 → 条数不一致。
 */
const reconciliationCases: Array<{
  name: string;
  input: ReconciliationInput;
  expected: ReconciliationAction;
}> = [
  {
    name: "已被取代的响应：不做任何补救读取",
    input: {
      local: ids(1, 3),
      localComplete: true,
      type: "refresh",
      after: null,
      items: ids(1, 2),
      nextAfter: 3,
      replyCount: 3,
      latestReplyId: 3,
      stale: true,
      replacesList: false,
    },
    expected: { kind: "none" },
  },
  {
    name: "刚替换过列表的响应：不做任何补救读取",
    input: {
      local: ids(1, 3),
      localComplete: true,
      type: "rebuild",
      after: null,
      items: ids(1, 2),
      nextAfter: 3,
      replyCount: 3,
      latestReplyId: 3,
      stale: false,
      replacesList: true,
    },
    expected: { kind: "none" },
  },
  {
    name: "整楼摘要刷新发现身份不一致：交由显式重建替换列表",
    input: {
      local: [item(1), item(3)],
      localComplete: true,
      type: "refresh",
      after: null,
      items: [item(2), item(3)],
      nextAfter: null,
      replyCount: 2,
      latestReplyId: 3,
      stale: false,
      replacesList: false,
    },
    expected: { kind: "rebuild" },
  },
  {
    name: "整楼摘要刷新但本地仍有后续游标：交由显式重建收回游标",
    input: {
      local: [item(1), item(2)],
      localComplete: false,
      type: "refresh",
      after: null,
      items: [item(1), item(2)],
      nextAfter: null,
      replyCount: 2,
      latestReplyId: 2,
      stale: false,
      replacesList: false,
    },
    expected: { kind: "rebuild" },
  },
  {
    name: "同一份数据不是整楼：本地多出的条目触发重建",
    input: {
      local: [item(1), item(3)],
      localComplete: true,
      type: "refresh",
      after: null,
      items: [item(2), item(3)],
      nextAfter: 3,
      replyCount: 2,
      latestReplyId: 3,
      stale: false,
      replacesList: false,
    },
    expected: { kind: "rebuild" },
  },
  {
    name: "单向身份不一致：本地多出已被删除的条目",
    input: {
      local: [item(1), item(2), item(5)],
      localComplete: true,
      type: "refresh",
      after: null,
      items: [item(2), item(3), item(5)],
      nextAfter: 5,
      replyCount: 3,
      latestReplyId: 5,
      stale: false,
      replacesList: false,
    },
    expected: { kind: "rebuild" },
  },
  {
    name: "双向身份不一致：权威多出本地未知的条目",
    input: {
      local: [item(1), item(4), item(7)],
      localComplete: true,
      type: "refresh",
      after: 2,
      items: [item(4), item(5)],
      nextAfter: 5,
      replyCount: 3,
      latestReplyId: 7,
      stale: false,
      replacesList: false,
    },
    expected: { kind: "rebuild" },
  },
  {
    name: "翻页不做双向比对：权威多出未知条目也不重建",
    input: {
      local: [item(1), item(4), item(7)],
      localComplete: true,
      type: "advance",
      after: 2,
      items: [item(4), item(5)],
      nextAfter: 5,
      replyCount: 3,
      latestReplyId: 7,
      stale: false,
      replacesList: false,
    },
    expected: { kind: "none" },
  },
  {
    name: "本地未到末页：不做任何补救读取",
    input: {
      local: [item(2), item(3)],
      localComplete: false,
      type: "refresh",
      after: null,
      items: [item(2), item(3)],
      nextAfter: 3,
      replyCount: 3,
      latestReplyId: 3,
      stale: false,
      replacesList: false,
    },
    expected: { kind: "none" },
  },
  {
    name: "尾条不是权威最新回复：重建",
    input: {
      local: [item(2), item(3)],
      localComplete: true,
      type: "refresh",
      after: 1,
      items: [item(2), item(3)],
      nextAfter: 3,
      replyCount: 4,
      latestReplyId: 4,
      stale: false,
      replacesList: false,
    },
    expected: { kind: "rebuild" },
  },
  {
    // 已读完两页时发表第 41 条：尾页刷新仍会返回后续游标。
    // 计数（41 = 41）与尾条（41 = 41）都对得上，但「本地自认已完整」并没有被证明：
    // 覆盖区间之外的更早几页可能已被他人等量替换（删一条 + 发一条）。
    // 按该游标做一次不写摘要的尾页核对读，确认差异后再决定是否重建。
    name: "尾页刷新返回后续游标：按新游标做一次尾页核对读",
    input: {
      local: ids(1, 41),
      localComplete: true,
      type: "refresh",
      after: 20,
      items: ids(21, 40),
      nextAfter: 40,
      replyCount: 41,
      latestReplyId: 41,
      stale: false,
      replacesList: false,
    },
    expected: { kind: "verifyTail", cursor: 40 },
  },
  {
    // 核对读只回答「已加载尾部还对不对」：覆盖区间内的条目身份不一致 → 重建。
    name: "核对读：覆盖区间内条目身份不一致：重建",
    input: {
      local: ids(1, 41),
      localComplete: true,
      type: "verify",
      after: 20,
      items: ids(21, 39),
      nextAfter: 40,
      replyCount: 41,
      latestReplyId: 41,
      stale: false,
      replacesList: false,
    },
    expected: { kind: "rebuild" },
  },
  {
    // 核对读的覆盖区间与本地一致：不做任何补救读取。
    name: "核对读：覆盖区间内没有不一致：不做任何补救读取",
    input: {
      local: ids(1, 41),
      localComplete: true,
      type: "verify",
      after: 20,
      items: ids(21, 41),
      nextAfter: null,
      replyCount: 41,
      latestReplyId: 41,
      stale: false,
      replacesList: false,
    },
    expected: { kind: "none" },
  },
  {
    name: "本地仅剩一条时仍沿服务端游标核对下一页",
    input: {
      local: ids(1, 41),
      localComplete: true,
      type: "verify",
      after: 20,
      items: ids(21, 40),
      nextAfter: 40,
      replyCount: 41,
      latestReplyId: 41,
      stale: false,
      replacesList: false,
    },
    expected: { kind: "verifyTail", cursor: 40 },
  },
  {
    name: "区间外尾部不可信：按新游标读一次权威尾页",
    input: {
      local: [...ids(1, 20), item(21), item(23)],
      localComplete: true,
      type: "refresh",
      after: null,
      items: ids(1, 20),
      nextAfter: 20,
      replyCount: 22,
      latestReplyId: 23,
      stale: false,
      replacesList: false,
    },
    expected: { kind: "verifyTail", cursor: 20 },
  },
  {
    name: "区间外只有一条且正是权威最新回复：走快路径不重建",
    input: {
      local: [...ids(1, 20), item(21)],
      localComplete: true,
      type: "refresh",
      after: null,
      items: ids(1, 20),
      nextAfter: 20,
      replyCount: 21,
      latestReplyId: 21,
      stale: false,
      replacesList: false,
    },
    expected: { kind: "none" },
  },
  {
    name: "本地条数与权威回复数不一致：重建",
    input: {
      local: [item(2)],
      localComplete: true,
      type: "refresh",
      after: null,
      items: [item(2)],
      nextAfter: null,
      replyCount: 5,
      latestReplyId: 2,
      stale: false,
      replacesList: false,
    },
    expected: { kind: "rebuild" },
  },
];

describe("楼中楼对账判定（纯函数）", () => {
  it.each(reconciliationCases)("$name", ({ input, expected }) => {
    expect(decideReconciliation(input)).toEqual(expected);
  });
});
