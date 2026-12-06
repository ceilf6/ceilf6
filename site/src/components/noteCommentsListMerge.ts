/**
 * 根列表合并（S5）。
 *
 * 合并逻辑独立成模块：容器只提供状态、拿到结果。
 * 「发表回复之后再执行根列表合并」这类边界可以直接测生产函数，
 * 不必为了测试另开一个 UI 入口。
 */

import {
  commentRootKey,
  getCommentRootSnapshot,
  getCommentRootSummaryAppliedCount,
  markCommentRootSummaryUncertain,
} from "./commentWriteStore";
import type { CommentItem } from "../data/comments";

/** 合并一页根评论所需的全部状态。 */
export interface RootListMergeInput {
  /** 所属札记 slug：在途写入与摘要都按（slug, 根评论 id）归组。 */
  slug: string;
  /** 服务端返回的这一页根评论。 */
  pageItems: CommentItem[];
  /** 当前列表项（本地镜像）。 */
  existingItems: CommentItem[];
  /** 本页新建、尚未被服务端收录的根评论。 */
  localCreated: CommentItem[];
  /** 各根评论最近一次已知的权威摘要缓存。 */
  cachedSummaries: Map<number, CommentItem>;
  /** 已确认删除的根评论 id：晚到的列表响应不得把它们加回来。 */
  deletedRootIds: ReadonlySet<number>;
  /** 列表请求发起时的全局结算序号基线。 */
  baselineSeq: number;
  /** 列表请求发起时的权威摘要应用基线。 */
  baselineApplyCount: number;
}

/** 合并结果。 */
export interface RootListMergeResult {
  /** 合并后的列表项。 */
  items: CommentItem[];
  /** 合并后仍需保留的本地新建根评论。 */
  localCreated: CommentItem[];
  /** 摘要已陈旧、需要补一次权威刷新的根评论 id。 */
  staleRoots: number[];
}

/**
 * 逐根比对：序号变化说明期间有写入落地，该根评论的摘要保留现值，
 * 并在应用完列表后补一次权威刷新。
 *
 * 较旧的列表快照不得回退已经应用过的权威摘要。
 */
export function compareRootListItems(
  input: RootListMergeInput,
  staleRoots: number[],
): CommentItem[] {
  return input.pageItems.map((item) => {
    const rootKey = commentRootKey(input.slug, item.id);
    const current = getCommentRootSnapshot(rootKey);
    const existing = input.existingItems.find((prev) => prev.id === item.id);
    const cached = input.cachedSummaries.get(item.id);
    // 仍有在途写入：只保留现值、不发刷新，交给该写入落定后的结算刷新处理
    // （此时发出的刷新读到的是提交前快照，可能晚于结算刷新返回并把权威值改回旧值）
    if (current.inFlight > 0) {
      if (!existing && !cached) {
        // 在途写入期间读到的列表摘要：可能已包含尚未交付的写入，标记为不确定。
        // 面板收到该写入的 201 时不得再做乐观加减，计数等权威读确认。
        markCommentRootSummaryUncertain(rootKey);
        return item;
      }
      const keepNow = cached ?? existing!;
      return {
        ...item,
        replyCount: keepNow.replyCount,
        latestReply: keepNow.latestReply,
        canDelete: keepNow.canDelete,
      };
    }
    // 列表请求之后已经应用过权威摘要：保留权威值。
    // 较旧的列表快照不得回退计数与预览，也不再补一次刷新。
    if (getCommentRootSummaryAppliedCount(rootKey) > input.baselineApplyCount) {
      const keep = cached ?? existing;
      if (!keep) return item;
      return {
        ...item,
        replyCount: keep.replyCount,
        latestReply: keep.latestReply,
        canDelete: keep.canDelete,
      };
    }
    // 请求发起之后确有结算，列表项才变陈旧
    if (current.seq <= input.baselineSeq) return item;
    if (!existing && !cached) return item;
    // 序号变化且无在途写入：保留现值，应用完列表后补一次权威摘要刷新
    staleRoots.push(item.id);
    const keep = cached ?? existing!;
    return {
      ...item,
      replyCount: keep.replyCount,
      latestReply: keep.latestReply,
      canDelete: keep.canDelete,
    };
  });
}

/**
 * 合并一页根评论：本地新建且尚未被服务端收录的根评论保留在列表头部，
 * 服务端条目逐根比对后合并。
 *
 * 楼中楼回复永远不进入根列表：合并只处理根评论，
 * 本地新建缓存里也不得有回复。
 */
export function mergeRootList(input: RootListMergeInput): RootListMergeResult {
  // 已确认删除的根评论不再出现在列表里（晚到的响应也不得加回来）
  const visibleItems = input.pageItems.filter(
    (item) => !input.deletedRootIds.has(item.id),
  );
  const pageIds = new Set(visibleItems.map((item) => item.id));
  const highestPageId = visibleItems.reduce(
    (max, item) => Math.max(max, item.id),
    0,
  );
  // 本地新建且服务端尚未收录的根评论保留在列表头部
  const unsyncedLocal = input.localCreated.filter(
    (item) => !pageIds.has(item.id) && item.id > highestPageId,
  );
  const staleRoots: number[] = [];
  const merged = compareRootListItems(
    { ...input, pageItems: visibleItems },
    staleRoots,
  );
  return {
    items: [...unsyncedLocal, ...merged],
    localCreated: unsyncedLocal,
    staleRoots,
  };
}
