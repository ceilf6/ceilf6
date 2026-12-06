/**
 * 札记评论楼中楼「逐楼刷新责任与摘要守卫」状态模块（S5）。
 *
 * 将「刷新代次、认领令牌、面板接管版本、摘要写入守卫与不确定摘要标记」
 * 收拢到单一模块，由 store 统一校验认领有效性与按代次完成：
 * - 容器只需保留每楼一条活跃请求记录，不再维护独立的认领镜像表；
 * - 面板与容器共用同一份逐楼刷新登记，移交与完成都按代次推进。
 */

export interface CommentPendingRefresh {
  rootKey: string;
  slug: string;
  parentId: number | null;
  cursor: number | null;
  /** 刷新责任的代次：接手方据此识别「同一份责任」。 */
  generation: number;
}

interface PendingRefresh {
  slug: string;
  parentId: number | null;
  cursor: number | null;
  generation: number;
}

interface RefreshClaim {
  /** 被认领的代次。 */
  generation: number;
  /** 认领令牌：只有发起这次认领的请求能释放它。 */
  token: string;
  /** 认领时的面板接管版本：面板此后接管过该楼，这份认领即失效。 */
  takeoverVersion: number;
}

/**
 * 摘要写入守卫：发起权威读取时登记，响应到达时校验是否仍然有效。
 *
 * 把面板接管版本、结算序号、成功写入序号、目标已删水位、摘要令牌与刷新代次
 * 固定在一起，供容器刷新与 409 补拉共用。
 */
export interface CommentSummaryGuard {
  rootKey: string;
  takeoverVersion: number;
  /** 发起时该楼是否已被面板接管：面板随后关闭也不会把写入权还给旧读取。 */
  panelOwned: boolean;
  seq: number;
  writeSeq: number;
  targetGoneWatermark: number;
  token: number;
  /** 发起时该楼已登记的刷新代次（没有未完成刷新时为 null）。 */
  refreshGeneration: number | null;
}

/** 在途写入表按（slug, parentId）归组：主列表根评论 parentId 为 null。 */
export function commentRootKey(slug: string, parentId: number | null): string {
  return `${slug}:${parentId === null ? "root" : parentId}`;
}

const rootTakeoverVersions = new Map<string, number>();
const pendingRefreshes = new Map<string, PendingRefresh>();
const terminatedRoots = new Set<string>();
const refreshGenerations = new Map<string, number>();
const refreshClaims = new Map<string, RefreshClaim>();
const summaryTokens = new Map<string, number>();
const summaryAppliedTokens = new Map<string, number>();
const summaryAppliedSeq = new Map<string, number>();
const summaryAppliedCounter = new Map<string, number>();
let summaryApplyCounter = 0;
const uncertainSummaries = new Map<string, number>();
const targetGoneWatermarks = new Map<string, number>();
let targetGoneCounter = 0;

/** 面板接管该楼时递增接管版本，使容器此前发出的刷新永久失去摘要写入权。 */
export function bumpCommentRootTakeoverVersion(rootKey: string): void {
  rootTakeoverVersions.set(
    rootKey,
    (rootTakeoverVersions.get(rootKey) ?? 0) + 1,
  );
}

/** 该根评论的面板接管次数：容器用它判断自己发出的请求是否已被面板接管撤销。 */
export function getCommentRootTakeoverVersion(rootKey: string): number {
  return rootTakeoverVersions.get(rootKey) ?? 0;
}

/** 目标 404 时推进该楼的水位：早于此水位发出的读取不得写回旧摘要。 */
export function bumpCommentTargetGoneWatermark(rootKey: string): void {
  targetGoneCounter += 1;
  targetGoneWatermarks.set(rootKey, targetGoneCounter);
}

/** 写入落定后若该楼处于「不确定摘要」态，记录最小可清除门槛为当前全局序号。 */
export function updateUncertainSummaryWatermark(
  rootKey: string,
  settledGlobalSeq: number,
): void {
  if (uncertainSummaries.has(rootKey)) {
    uncertainSummaries.set(rootKey, settledGlobalSeq);
  }
}

/** 标记「当前摘要可能已包含在途写入」：落定前不做乐观加减。 */
export function markCommentRootSummaryUncertain(rootKey: string): void {
  uncertainSummaries.set(rootKey, Number.POSITIVE_INFINITY);
}

/** 当前摘要是否可能已包含在途写入。 */
export function isCommentRootSummaryUncertain(rootKey: string): boolean {
  return uncertainSummaries.has(rootKey);
}

/** 权威摘要已应用且发起于写入落定之后时，清除「不确定」标记。 */
export function clearCommentRootSummaryUncertain(
  rootKey: string,
  appliedSeq: number,
): void {
  const threshold = uncertainSummaries.get(rootKey);
  if (threshold === undefined) return;
  if (appliedSeq < threshold) return;
  uncertainSummaries.delete(rootKey);
}

/** 根评论已确认不存在：该楼不再有「可能已包含在途写入」的摘要。 */
export function forgetCommentRootSummaryUncertain(rootKey: string): void {
  uncertainSummaries.delete(rootKey);
}

/** 记录某根评论已确认不存在：此后不再为它创建或认领刷新责任。 */
export function markCommentRootTerminated(
  slug: string,
  rootId: number | null,
): void {
  terminatedRoots.add(commentRootKey(slug, rootId));
}

/** 某根评论是否已确认不存在（跨挂载有效）。 */
export function isCommentRootTerminated(
  slug: string,
  rootId: number | null,
): boolean {
  return terminatedRoots.has(commentRootKey(slug, rootId));
}

/** 某根评论键当前是否有未完成的权威刷新登记。 */
export function hasPendingRefreshByKey(rootKey: string): boolean {
  return pendingRefreshes.has(rootKey);
}

/** 某根评论当前是否有未完成的权威刷新登记。 */
export function hasCommentPendingRefresh(
  slug: string,
  parentId: number | null,
): boolean {
  return pendingRefreshes.has(commentRootKey(slug, parentId));
}

/** 读取某根评论当前未完成权威刷新的代次（无未完成刷新时为 null）。 */
export function getCommentPendingRefreshGeneration(
  slug: string,
  parentId: number | null,
): number | null {
  return pendingRefreshes.get(commentRootKey(slug, parentId))?.generation ?? null;
}

/**
 * 读取某根评论在退订移交时待移交的未完成刷新。
 *
 * 若该代次已被有效认领（未发生面板接管），返回 null 避免迟到移交重复发 GET。
 */
export function getUnclaimedPendingRefresh(
  rootKey: string,
): PendingRefresh | null {
  const pending = pendingRefreshes.get(rootKey);
  if (!pending) return null;
  const claim = refreshClaims.get(rootKey);
  if (
    claim &&
    claim.generation === pending.generation &&
    (rootTakeoverVersions.get(rootKey) ?? 0) === claim.takeoverVersion
  ) {
    return null;
  }
  return pending;
}

/** 列出某 slug 下仍未完成的权威刷新：新挂载的容器据此接手。 */
export function getCommentPendingRefreshes(slug: string): CommentPendingRefresh[] {
  const result: CommentPendingRefresh[] = [];
  pendingRefreshes.forEach((pending, rootKey) => {
    if (pending.slug !== slug) return;
    result.push({
      rootKey,
      slug: pending.slug,
      parentId: pending.parentId,
      cursor: pending.cursor,
      generation: pending.generation,
    });
  });
  return result;
}

/** 开一份新的「未完成的权威刷新」责任：代次 +1。 */
export function openCommentPendingRefresh(
  slug: string,
  parentId: number | null,
  cursor: number | null,
): number | null {
  const rootKey = commentRootKey(slug, parentId);
  if (terminatedRoots.has(rootKey)) return null;
  const generation = (refreshGenerations.get(rootKey) ?? 0) + 1;
  refreshGenerations.set(rootKey, generation);
  pendingRefreshes.set(rootKey, { slug, parentId, cursor, generation });
  return generation;
}

/**
 * 认领某根评论当前未完成的刷新责任：返回其代次；没有未完成责任时返回 null。
 */
export function claimCommentPendingRefresh(
  slug: string,
  parentId: number | null,
  token: string,
): number | null {
  const rootKey = commentRootKey(slug, parentId);
  if (terminatedRoots.has(rootKey)) return null;
  const pending = pendingRefreshes.get(rootKey);
  if (!pending) return null;
  refreshClaims.set(rootKey, {
    generation: pending.generation,
    token,
    takeoverVersion: rootTakeoverVersions.get(rootKey) ?? 0,
  });
  return pending.generation;
}

/**
 * 认领或新开某根评论的刷新责任：
 * 已有未完成责任时沿用原代次并认领，否则新开一代并立即认领。
 * 该楼已确认不存在时返回 null。
 */
export function acquireCommentPendingRefresh(
  slug: string,
  parentId: number | null,
  token: string,
): number | null {
  const claimed = claimCommentPendingRefresh(slug, parentId, token);
  if (claimed !== null) return claimed;
  const opened = openCommentPendingRefresh(slug, parentId, null);
  if (opened === null) return null;
  claimCommentPendingRefresh(slug, parentId, token);
  return opened;
}

/**
 * 某楼刷新责任是否仍由指定令牌有效认领（且中途未被面板接管）。
 *
 * 传入 generation 时额外校验认领的正是该代次；
 * 容器直接向 store 查询，不再在组件内另建认领代次与接管版本镜像表。
 */
export function isCommentPendingRefreshClaimedBy(
  slug: string,
  parentId: number | null,
  token: string,
  generation?: number,
): boolean {
  const rootKey = commentRootKey(slug, parentId);
  const claim = refreshClaims.get(rootKey);
  if (!claim) return false;
  if (claim.token !== token) return false;
  if (generation !== undefined && claim.generation !== generation) return false;
  return claim.takeoverVersion === (rootTakeoverVersions.get(rootKey) ?? 0);
}

/** 释放认领：令牌不匹配时不动（这份认领已被更新的请求取代）。 */
export function releaseCommentPendingRefreshClaim(
  slug: string,
  parentId: number | null,
  token: string,
): void {
  const rootKey = commentRootKey(slug, parentId);
  const claim = refreshClaims.get(rootKey);
  if (!claim || claim.token !== token) return;
  refreshClaims.delete(rootKey);
}

/**
 * 清除某根评论已完成的权威刷新登记（连同它的认领）。
 *
 * 传入 generation 时，由 store 统一校验代次：
 * 未绑定代次（null）或较早代次的请求不得清除更新代次的重建/结算责任；
 * 不传 generation 仅用于根评论确认删除（终止态）或测试清理。
 */
export function clearCommentPendingRefresh(
  slug: string,
  parentId: number | null,
  generation?: number | null,
): void {
  const rootKey = commentRootKey(slug, parentId);
  if (generation !== undefined) {
    const pending = pendingRefreshes.get(rootKey);
    if (!pending) return;
    if (generation === null || pending.generation > generation) return;
  }
  pendingRefreshes.delete(rootKey);
  refreshClaims.delete(rootKey);
}

/** 构造摘要写入守卫（由 commentWriteStore 注入快照序号与面板订阅状态）。 */
export function createCommentSummaryGuard(params: {
  rootKey: string;
  panelOwned: boolean;
  seq: number;
  writeSeq: number;
}): CommentSummaryGuard {
  const token = (summaryTokens.get(params.rootKey) ?? 0) + 1;
  summaryTokens.set(params.rootKey, token);
  return {
    rootKey: params.rootKey,
    takeoverVersion: rootTakeoverVersions.get(params.rootKey) ?? 0,
    panelOwned: params.panelOwned,
    seq: params.seq,
    writeSeq: params.writeSeq,
    targetGoneWatermark: targetGoneWatermarks.get(params.rootKey) ?? 0,
    token,
    refreshGeneration: pendingRefreshes.get(params.rootKey)?.generation ?? null,
  };
}

/** 校验摘要写入守卫是否仍有效。 */
export function checkCommentSummaryGuardValid(
  guard: CommentSummaryGuard,
  currentWriteSeq: number,
): boolean {
  if (guard.panelOwned) return false;
  if ((rootTakeoverVersions.get(guard.rootKey) ?? 0) !== guard.takeoverVersion) {
    return false;
  }
  if (currentWriteSeq !== guard.writeSeq) return false;
  if ((targetGoneWatermarks.get(guard.rootKey) ?? 0) !== guard.targetGoneWatermark) {
    return false;
  }
  return (summaryAppliedTokens.get(guard.rootKey) ?? 0) < guard.token;
}

/** 记录一次权威摘要的应用（含不确定标记与摘要令牌）。 */
export function recordCommentRootSummaryApplied(params: {
  rootKey: string;
  appliedSeq: number;
  globalSeq: number;
  inFlight: number;
  token?: number;
}): void {
  const { rootKey, appliedSeq, globalSeq, inFlight, token } = params;
  if (token !== undefined) {
    summaryAppliedTokens.set(rootKey, token);
  }
  summaryAppliedSeq.set(rootKey, globalSeq);
  summaryApplyCounter += 1;
  summaryAppliedCounter.set(rootKey, summaryApplyCounter);
  if (inFlight > 0) {
    markCommentRootSummaryUncertain(rootKey);
    return;
  }
  clearCommentRootSummaryUncertain(rootKey, appliedSeq);
}

/** 某根评论最近一次应用权威摘要时的全局序号（从未应用过为 0）。 */
export function getCommentRootSummaryAppliedSeq(rootKey: string): number {
  return summaryAppliedSeq.get(rootKey) ?? 0;
}

/** 某根评论最近一次应用权威摘要的计数器值（从未应用过为 0）。 */
export function getCommentRootSummaryAppliedCount(rootKey: string): number {
  return summaryAppliedCounter.get(rootKey) ?? 0;
}

/** 当前的权威摘要应用计数器：列表请求发起时记录为基线。 */
export function getCommentSummaryApplyCount(): number {
  return summaryApplyCounter;
}

/** 重置全部逐楼刷新与摘要守卫状态（仅供测试重置调用）。 */
export function resetCommentRefreshStore(): void {
  rootTakeoverVersions.clear();
  pendingRefreshes.clear();
  terminatedRoots.clear();
  refreshGenerations.clear();
  refreshClaims.clear();
  summaryTokens.clear();
  summaryAppliedTokens.clear();
  summaryAppliedSeq.clear();
  summaryAppliedCounter.clear();
  summaryApplyCounter = 0;
  uncertainSummaries.clear();
  targetGoneWatermarks.clear();
  targetGoneCounter = 0;
}
