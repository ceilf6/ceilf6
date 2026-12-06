/**
 * 楼中楼面板的请求调度（S5）。
 *
 * 请求的类型、游标与身份集中在这里：
 * 请求表、每个游标最新/已应用的请求 id、摘要令牌、翻页加载锁与待重发队列
 * 都由调度器统一记账，请求的成功、失败与作废只在这一处更新状态；
 * 面板只消费状态与操作（发起 / 失效 / 落定 / 取待重发）。
 */

import { CommentApiError, type CommentItem } from "../data/comments";

/**
 * 面板内请求类型：
 * advance 合并条目并独占写游标，refresh 只覆盖根摘要，rebuild 替换重建列表，
 * verify 只核对已加载尾部——不写摘要、不合并条目、不推进游标。
 */
export type RequestType = "advance" | "refresh" | "rebuild" | "verify";

/**
 * 请求描述：类型与游标必须成对传递，不得分别取用。
 *
 * rebuild 的游标固定为 null：重建会替换整份列表，
 * 而服务端按 pk > after 返回，带游标的重建只会拿到尾页（会把已加载的前几页丢掉）。
 */
export type RequestSpec =
  | { type: "advance"; cursor: number | null }
  | { type: "refresh"; cursor: number | null }
  | { type: "rebuild"; cursor: null }
  | { type: "verify"; cursor: number };

/** 面板内请求：本轮身份与写入权 + 已发出的请求描述。 */
export interface PendingRequest {
  id: number;
  cursor: number | null;
  type: RequestType;
  seqAtStart: number;
  /** 摘要写入权令牌：更早发起的请求后到时不得覆盖更新的权威摘要。 */
  summaryToken: number;
  /** 发起时的列表版本：之后列表被替换过，这份响应就属于旧版本。 */
  listVersionAtStart: number;
  /** 本次请求负责完成的刷新代次：更早代次的响应不得清除更新的重建/结算登记。 */
  refreshGeneration: number | null;
  /** 已被同轮请求接管或作废：迟到响应不再写入面板状态，也不再入队。 */
  invalidated: boolean;
  ctrl: AbortController;
}

/** 待重发条目：与请求描述同型，重建同样只能从首屏发起。 */
export type PendingRefetch = RequestSpec;

/**
 * 一次分页/摘要/重建/核对响应的完整写入权限决定。
 *
 * 所有请求类型的列表写入、游标推进、摘要回写、就绪态切换、目标校验与重读责任
 * 全部由调度器一次算清；面板只需按决定应用状态，不再分散判断请求新旧。
 */
export interface PageResponseDecision {
  /** 列表与游标更新方式：replace = 替换整份列表与游标，merge = 合并条目并推进游标，none = 不改列表与游标。 */
  listOp: "replace" | "merge" | "none";
  /** 是否允许写回根摘要、通知容器并按代次完成刷新登记。 */
  applySummary: boolean;
  /** 是否允许退出首屏/重建错误态并清空失败恢复描述。 */
  markReady: boolean;
  /** 本次响应是否已过期（被更新读取取代或属于旧列表版本）：供对账与目标校验使用。 */
  stale: boolean;
  /** 是否整包跳过后续对账与目标校验（被取代的末页或被取代的重建已安排重读）。 */
  skipFollowUp: boolean;
  /** 是否需要立即为被取代的重建重发一次首屏重建（保留重建责任）。 */
  reissueRebuild: boolean;
}

/**
 * 已发出的请求 → 可重发描述：类型与游标成对取出。
 *
 * 重建的游标恒为 null：重建会替换整份列表，
 * 而服务端按 pk > after 返回，带游标的重建只会拿到尾页（会把已加载的前几页丢掉）。
 */
export function toRefetchSpec(request: PendingRequest): RequestSpec {
  if (request.type === "rebuild") {
    return { type: "rebuild", cursor: null };
  }
  if (request.type === "refresh") {
    return { type: "refresh", cursor: request.cursor };
  }
  if (request.type === "verify") {
    return { type: "verify", cursor: request.cursor ?? 0 };
  }
  return { type: "advance", cursor: request.cursor };
}

/**
 * 待重发条目的类型优先级：rebuild 替换整份列表 > advance 合并条目 > refresh 只覆盖摘要。
 *
 * 重建必须先于合并执行：重建会替换掉整份列表，先合并再重建会把后到的分页条目抹掉。
 */
const REFETCH_TYPE_PRIORITY: Record<PendingRefetch["type"], number> = {
  rebuild: 3,
  advance: 2,
  refresh: 1,
  // 核对读永远不得被选成本轮结算的权威读：它无权写 root 摘要，
  // 顶替权威读会让主卡片摘要停在乐观值。取用前还会被显式丢弃。
  verify: 0,
};

/** 取待重发条目里类型最强的一条的下标。 */
export function pickStrongestRefetch(pending: PendingRefetch[]): number {
  let bestIndex = -1;
  let bestPriority = 0;
  pending.forEach((item, index) => {
    const priority = REFETCH_TYPE_PRIORITY[item.type];
    if (priority > bestPriority) {
      bestPriority = priority;
      bestIndex = index;
    }
  });
  return bestIndex;
}

/** 根评论已被删除（服务端 404 comment_not_found）。 */
export function isRootDeletedError(error: unknown): boolean {
  return (
    error instanceof CommentApiError &&
    error.status === 404 &&
    error.code === "comment_not_found"
  );
}

/**
 * 统一合并回复：剔除已删除 id → 清空指向已删除 id 的「回复 XXX：」前缀 → 按 id 去重 → 按 id 升序排序。
 *
 * 分页响应乱序到达（后一页先到）时，合并结果仍是严格升序且不丢条目；
 * 晚到的 201 也不会把已删除回复的引用前缀复活。
 */
export function mergeReplyItems(
  existing: CommentItem[],
  incoming: CommentItem[],
  deletedIds: ReadonlySet<number>,
): CommentItem[] {
  const byId = new Map<number, CommentItem>();
  const put = (item: CommentItem) => {
    if (deletedIds.has(item.id)) return;
    byId.set(
      item.id,
      item.replyTo && deletedIds.has(item.replyTo.id)
        ? { ...item, replyTo: null }
        : item,
    );
  };
  for (const item of existing) put(item);
  for (const item of incoming) put(item);
  return [...byId.values()].sort((a, b) => a.id - b.id);
}

/** 这份响应是否覆盖某个 id：下界 after（不含），上界 nextAfter（含）。 */
export function isIdInCoveredRange(
  id: number,
  after: number | null,
  nextAfter: number | null,
): boolean {
  return (after === null || id > after) && (nextAfter === null || id <= nextAfter);
}

/**
 * 这份权威响应实际覆盖的区间内，本地列表的条目身份是否已经变了。
 *
 * 只比总数会漏掉「等量替换」：他人删除一条、他人发表一条后总数不变，
 * 但本地仍留着已删除的条目，还可能把它选成回复目标。
 *
 * 覆盖区间按服务端契约算：响应返回 `pk > after` 的升序页，
 * 有后续页时 `nextAfter` 是本页最后一条的 id，没有后续页时区间到无穷大。
 * 首屏（`after === null`）没有下界——用响应首条 id 当下界会漏掉
 * 「首条被他人删除、刷新返回 2–21」这种情况。
 * 落在区间内、权威响应却没有的本地条目，说明这条回复已被删除：
 * 这时必须重建（替换语义），不能只比较总数。
 */
export function hasReplyIdentityMismatch(
  local: readonly CommentItem[],
  incoming: readonly CommentItem[],
  after: number | null,
  nextAfter: number | null,
  checkUnknown = false,
): boolean {
  const incomingIds = new Set(incoming.map((item) => item.id));
  const localIds = new Set(local.map((item) => item.id));
  const covers = (id: number): boolean => isIdInCoveredRange(id, after, nextAfter);
  if (local.some((item) => covers(item.id) && !incomingIds.has(item.id))) {
    return true;
  }
  // 双向比较：权威响应在覆盖范围内多出本地未知的条目，同样说明本地列表已经过时。
  // 只在本地已加载到末页时启用——翻页（advance）本来就会带回未知条目。
  if (checkUnknown) {
    return incoming.some((item) => covers(item.id) && !localIds.has(item.id));
  }
  return false;
}

/**
 * 本地声称已到末页时，这份权威响应能否证明「覆盖区间之外的本地条目」仍然可信。
 *
 * 「总数相等 + 最新回复相同」证明不了区间之外的条目没被等量替换：
 * 他人删掉一条、再发一条时两者都可能恰好相同，
 * 本地会留着已删除的回复、又没有展开入口，漏掉的新回复永远翻不到。
 *
 * 只有下界是首屏（`after === null`）时才能从这份响应算清区间外的权威条数
 * （= replyCount - 响应条目数）。即便如此也只放行一条快路径：
 * 区间外恰好一条本地条目、服务端也恰好一条、且它就是权威最新回复——
 * 那是本机刚发表、还没进入首屏覆盖区间的那一条。
 * 区间外一条本地条目都没有时不作判断：总数对不上由末页条数校验负责。
 *
 * 其余情况（下界不是首屏、响应覆盖到无穷大）无从算清，一律返回 false 交给调用方。
 */
export function hasUnverifiedTailItems(
  local: readonly CommentItem[],
  incoming: readonly CommentItem[],
  after: number | null,
  nextAfter: number | null,
  replyCount: number,
  latestReplyId: number | null,
): boolean {
  // 下界不是首屏：区间内有多少条权威条目，这份响应答不出来。
  if (after !== null) return false;
  // 响应覆盖到无穷大：区间外没有本地条目需要证明。
  if (nextAfter === null) return false;
  const localBeyond = local.filter((item) => item.id > nextAfter);
  // 区间外没有本地条目：本地缺条由末页条数校验（总数不一致）负责重建。
  if (localBeyond.length === 0) return false;
  if (localBeyond.length !== 1) return true;
  if (replyCount - incoming.length !== 1) return true;
  return localBeyond[0].id !== latestReplyId;
}

/** 页面对账判定所需的输入：一份权威响应 + 本地状态。 */
export interface ReconciliationInput {
  /** 本地列表（按 id 升序）。 */
  local: readonly CommentItem[];
  /** 本地是否自认已到末页（没有后续页）。 */
  localComplete: boolean;
  /** 这份响应的请求类型与游标。 */
  type: RequestType;
  after: number | null;
  /** 响应条目、后续游标与权威摘要。 */
  items: readonly CommentItem[];
  nextAfter: number | null;
  replyCount: number;
  latestReplyId: number | null;
  /** 已被更新的读取取代，或属于已被替换的旧列表版本。 */
  stale: boolean;
  /** 这份响应刚刚替换过整份列表：本地已经与它一致。 */
  replacesList: boolean;
}

/** 对账结论：什么都不做、替换重建，或按新游标读一次权威尾页。 */
export type ReconciliationAction =
  | { kind: "none" }
  | { kind: "rebuild" }
  | { kind: "verifyTail"; cursor: number };

/**
 * 一份权威响应落地后，列表是否需要补救读取——以及需要哪一种。
 *
 * 「是否可以宣告列表完整」集中在这一个纯函数里：摘要刷新与分页落地共用同一条规则，
 * 不再由面板的多个分支各自放行。
 *
 * 判定顺序（先便宜后昂贵，且能重建就不多发一次尾页读）：
 * 1. 已被取代 / 刚替换过列表：本地已经与权威一致，不做任何补救读取；
 * 2. 覆盖区间内条目身份不一致（含本地已到末页时的双向比较）→ 替换重建；
 * 3. 本地自认已到末页时，权威摘要逐项核对：
 *    - 条数或尾条与权威摘要不一致 → 重建；
 *    - 尾页刷新仍返回后续游标、或区间外尾部不可信 → 按新游标读一次权威尾页对账
 *      （游标本身不是不一致：已读完两页时发表第 41 条会合法多出一页）；
 */
export function decideReconciliation(
  input: ReconciliationInput,
): ReconciliationAction {
  const {
    local,
    localComplete,
    type,
    after,
    items,
    nextAfter,
    replyCount,
    latestReplyId,
    stale,
    replacesList,
  } = input;
  if (stale || replacesList) return { kind: "none" };

  const coversWholeThread = after === null && nextAfter === null;
  if (
    hasReplyIdentityMismatch(
      local,
      items,
      after,
      nextAfter,
      // 本地已到末页或权威响应覆盖整楼时做双向比较：
      // 权威响应多出本地未知的条目同样说明列表过时。
      // 翻页（advance）本来就会带回未知条目，不参与这项判定。
      (type === "refresh" || type === "verify") &&
        (localComplete || coversWholeThread),
    )
  ) {
    return { kind: "rebuild" };
  }

  // 权威响应覆盖整楼（无游标且无后续页）但本地仍有后续游标时，
  // 摘要刷新无权直接收回游标，交由显式重建替换列表并清空分页入口。
  if (coversWholeThread && !localComplete) {
    return { kind: "rebuild" };
  }

  if (!localComplete) return { kind: "none" };
  if (local.length !== replyCount) return { kind: "rebuild" };

  if (type === "refresh" || type === "verify") {
    const localTailId = local.length > 0 ? local[local.length - 1].id : null;
    if (localTailId !== latestReplyId) return { kind: "rebuild" };
    if (type === "verify") {
      // 非空游标之后仍有服务端条目，继续读取才能确认区间外没有等量替换。
      if (nextAfter !== null) {
        return { kind: "verifyTail", cursor: nextAfter };
      }
      return { kind: "none" };
    }
    // 权威页仍有后续游标时，本地自认完整这件事没有被证明：
    // 覆盖区间之外的更早几页可能已被他人等量替换（删一条 + 发一条），
    // 计数与最新回复恰好相同时上面几项全都发现不了。
    // 按该游标做一次不写摘要的核对读，确认差异后从首屏替换重建。
    if (after !== null && nextAfter !== null) {
      return { kind: "verifyTail", cursor: nextAfter };
    }
    if (
      nextAfter !== null &&
      hasUnverifiedTailItems(
        local,
        items,
        after,
        nextAfter,
        replyCount,
        latestReplyId,
      )
    ) {
      return { kind: "verifyTail", cursor: nextAfter };
    }
  }

  return { kind: "none" };
}

/**
 * 面板内请求调度器。
 *
 * 同一请求的生命周期（发起、成功、失败、作废）只在这里更新状态：
 * 请求表、每个游标最新/已应用的请求 id、摘要令牌、翻页加载锁与待重发队列。
 */
export class CommentThreadScheduler {
  /** 在途请求表：请求 id → 请求描述。 */
  private readonly requests = new Map<number, PendingRequest>();
  /** 请求 id 发放序号。 */
  private nextRequestId = 0;
  /** 每个游标最新发起的请求 id：更早的请求视为已被取代。 */
  private readonly latestRequestIdByCursor = new Map<number | null, number>();
  /** 每个游标最近一次成功应用的请求 id。 */
  private readonly appliedCursorRequestId = new Map<number | null, number>();
  /** 全局最近一次成功应用的请求 id：跨游标也用它判断「已被更新读取取代」。 */
  private latestAppliedRequestId = 0;
  /** 列表版本：每次整楼对账或重建替换列表时 +1。 */
  private listVersion = 0;
  /**
   * 每个游标最近一次成功应用的**列表读取**请求 id（只记 advance / rebuild）。
   *
   * 摘要刷新不写列表，它不能替代列表读取：
   * 摘要已更新不代表列表已修复，首屏与重建的失败不能被摘要令牌压掉。
   */
  private readonly appliedListRequestIds = new Map<number | null, number>();
  /** 摘要写入权令牌：发放给每个会写根摘要的请求。 */
  private summaryToken = 0;
  /** 最近一次成功写入根摘要的请求令牌：更旧的令牌不得再写。 */
  private appliedSummaryToken = 0;
  /** 持有翻页加载锁的请求 id：只有它能解锁。 */
  private loadingMoreOwner: number | null = null;
  /** 待重发条目：与请求描述同型。 */
  private pendingRefetch: PendingRefetch[] = [];
  /** 上一次失败请求的完整描述：手动重试与结算重发都沿用它。 */
  private failedSpec: RequestSpec | null = null;
  /**
   * 上一次失败的摘要读取的完整描述。
   *
   * 「重试读取摘要」必须原样重发这次失败请求：从摘要状态反推游标会让
   * 尾页核对失败后的重试先重读无游标的首屏，再触发一次尾页核对。
   */
  private failedSummarySpec: RequestSpec | null = null;
  /** 首屏请求是否已经发出。 */
  private firstPageRequested = false;
  /** 最近一次成功应用根摘要的请求游标。 */
  private appliedCursor: number | null = null;
  /** 重建在途期间用户点过「展开更多回复」：重建生效后按新游标补发。 */
  private expandAfterRebuild = false;
  /** 用户点「展开更多回复」发出的请求 id：只有它代表用户的展开意图。 */
  private userExpandRequestId: number | null = null;

  /**
   * 发起一个请求：登记身份、同游标旧请求作废、按类型登记加载锁。
   *
   * 重建的游标恒为 null（见 RequestSpec）：重建只替换整份列表。
   */
  issue(
    spec: RequestSpec,
    ctrl: AbortController,
    seqAtStart: number,
    options?: { userExpand?: boolean; refreshGeneration?: number | null },
  ): PendingRequest {
    const id = ++this.nextRequestId;
    const request: PendingRequest = {
      id,
      cursor: spec.cursor,
      type: spec.type,
      seqAtStart,
      summaryToken: ++this.summaryToken,
      listVersionAtStart: this.listVersion,
      refreshGeneration: options?.refreshGeneration ?? null,
      invalidated: false,
      ctrl,
    };
    // 同游标更早的请求作废：中止并移出调度表，
    // 否则结算重发会把已加载到的游标改回首屏游标。
    this.requests.forEach((other) => {
      if (other.cursor !== spec.cursor) return;
      this.invalidate(other);
    });
    this.requests.set(id, request);
    // 同游标最新发起的请求取代更早的请求：旧请求不得再写入面板状态
    this.latestRequestIdByCursor.set(spec.cursor, id);
    // 翻页类请求持有加载锁：只有它能解锁
    if (spec.type === "advance" && spec.cursor !== null) {
      this.loadingMoreOwner = id;
    }
    if (options?.userExpand) {
      this.userExpandRequestId = id;
    }
    return request;
  }

  /** 作废一个请求：中止它并移出调度表，迟到的响应不再入队。 */
  invalidate(request: PendingRequest): void {
    request.invalidated = true;
    request.ctrl.abort();
    this.requests.delete(request.id);
    // 作废的请求不会再落定：它持有的翻页加载锁必须在这里释放，
    // 否则「展开更多回复」会一直停在加载态。
    if (this.loadingMoreOwner === request.id) this.loadingMoreOwner = null;
    if (this.userExpandRequestId === request.id) this.userExpandRequestId = null;
  }

  /** 全部在途请求中止（面板卸载）：只中止，不再逐个作废。 */
  invalidateAll(): void {
    this.requests.forEach((request) => this.invalidate(request));
  }

  /** 请求是否仍然有效：未被作废，且同一游标没有更晚发起的请求取代它。 */
  isCurrent(request: PendingRequest): boolean {
    if (request.invalidated) return false;
    return this.latestRequestIdByCursor.get(request.cursor) === request.id;
  }

  /** 在途请求快照：结算时把在途的 advance / rebuild 记入待重发。 */
  inflightRequests(): PendingRequest[] {
    return [...this.requests.values()];
  }

  /**
   * 翻页加载锁是否被占用。
   *
   * 按钮禁用与点击准入都取自这一把锁：手动翻页、结算重发与重建后的自动补发
   * 走的是同一条路径，只看组件布尔值会让自动翻页挂起时重复发出同游标 GET。
   */
  isPaginationLocked(): boolean {
    return this.loadingMoreOwner !== null;
  }

  /** 请求落定：移出调度表；返回 true 表示本次落定释放了翻页加载锁。 */
  settle(request: PendingRequest): boolean {
    this.requests.delete(request.id);
    if (this.userExpandRequestId === request.id) {
      this.userExpandRequestId = null;
    }
    if (this.loadingMoreOwner !== request.id) return false;
    this.loadingMoreOwner = null;
    return true;
  }

  /** 摘要令牌是否已过期：更新的权威摘要已经生效。 */
  isSummaryStale(token: number): boolean {
    return token < this.appliedSummaryToken;
  }

  /** 记下一次成功的摘要应用：返回本次是否生效（更旧的令牌不再生效）。 */
  applySummaryToken(token: number): boolean {
    if (token <= this.appliedSummaryToken) return false;
    this.appliedSummaryToken = token;
    return true;
  }

  /** 最近一次成功应用根摘要的请求游标。 */
  lastAppliedCursor(): number | null {
    return this.appliedCursor;
  }

  /** 记下最近一次成功应用根摘要的请求游标。 */
  setLastAppliedCursor(cursor: number | null): void {
    this.appliedCursor = cursor;
  }

  /** 记下某游标上成功应用的请求 id。 */
  markApplied(cursor: number | null, id: number): void {
    this.appliedCursorRequestId.set(cursor, id);
    if (id > this.latestAppliedRequestId) this.latestAppliedRequestId = id;
  }

  /**
   * 这次请求是否已被更新的读取取代：更晚发起的请求已经成功应用过。
   *
   * 旧响应不得再改列表、游标与发表目标——否则会把已经可见的新回复
   * 整楼替换回旧快照，并误报「被回复的评论已被删除」。
   * 独立分页请求合并缺失页的能力不受影响：只有整楼替换与目标校验受它约束。
   */
  isSupersededByApplied(request: PendingRequest): boolean {
    return this.latestAppliedRequestId > request.id;
  }

  /** 这次请求发出之后列表是否被替换过：旧版本的翻页响应不得再落地。 */
  isListReplacedSince(request: PendingRequest): boolean {
    return this.listVersion > request.listVersionAtStart;
  }

  /**
   * 作废旧列表上的分页：迟到的旧分页不得落地，排队里的旧游标重发也不得再执行。
   *
   * 只保留**仍在途的用户展开意图**（点过「展开更多回复」），
   * 结算内部重发的翻页不记为展开意图，避免重建后多发一页。
   */
  invalidateStalePagination(): boolean {
    let hadInflight = false;
    for (const request of [...this.requests.values()]) {
      if (request.type !== "advance") continue;
      hadInflight = true;
      if (request.id === this.userExpandRequestId) {
        this.expandAfterRebuild = true;
      }
      this.invalidate(request);
    }
    this.pendingRefetch = this.pendingRefetch.filter(
      (item) => item.type !== "advance",
    );
    return hadInflight;
  }

  /**
   * 列表被整楼对账或重建替换：作废旧版本的在途与排队翻页，
   * 并按新游标排队补发尚未满足的展开意图。
   */
  replaceListVersion(nextAfter?: number | null): boolean {
    this.listVersion += 1;
    const hadQueued = this.pendingRefetch.some((item) => item.type === "advance");
    const hadInflight = this.invalidateStalePagination();
    const shouldExpand = hadInflight || hadQueued || this.expandAfterRebuild;
    this.expandAfterRebuild = false;
    if (shouldExpand && nextAfter !== undefined && nextAfter !== null) {
      this.addPendingRefetch({ type: "advance", cursor: nextAfter });
    }
    return shouldExpand;
  }

  /** 安排一次替换重建；已有重建在途或排队时不重复发起。 */
  prepareRebuild(): {
    spec: { type: "rebuild"; cursor: null };
    invalidatedPagination: boolean;
  } | null {
    if (this.isRebuildInFlight()) return null;
    if (this.pendingRefetch.some((item) => item.type === "rebuild")) return null;
    const invalidatedPagination = this.invalidateStalePagination();
    return { spec: { type: "rebuild", cursor: null }, invalidatedPagination };
  }

  /** 安排一次不写摘要的尾页核对读；重建中或同游标已在途时不抢发。 */
  prepareTailVerification(
    cursor: number,
  ): { type: "verify"; cursor: number } | null {
    if (this.isRebuildInFlight()) return null;
    if (this.pendingRefetch.some((item) => item.type === "rebuild")) return null;
    for (const request of this.requests.values()) {
      if (request.cursor === cursor) return null;
    }
    return { type: "verify", cursor };
  }

  /** 处理用户点击「展开更多回复」：重建在途时记录意图，锁占用时忽略。 */
  prepareUserExpand(
    cursor: number,
  ): { type: "advance"; cursor: number } | null {
    if (this.isPaginationLocked()) return null;
    if (this.isRebuildInFlight()) {
      this.expandAfterRebuild = true;
      return null;
    }
    return { type: "advance", cursor };
  }

  /**
   * 写入结算仲裁：选出本轮唯一权威请求、清理被覆盖队列、作废被替代请求。
   *
   * 首屏尚未发出时返回 null（挂载空窗由随后的首屏请求承担权威读）。
   */
  prepareSettlement(): {
    spec: RequestSpec;
    invalidatedPagination: boolean;
  } | null {
    if (!this.firstPageRequested) return null;
    for (const request of this.requests.values()) {
      if (request.type === "advance" || request.type === "rebuild") {
        this.addPendingRefetch(toRefetchSpec(request));
      }
    }
    if (this.failedSpec) {
      this.addPendingRefetch(this.failedSpec);
    }
    const spec: RequestSpec = this.takeStrongestRefetch() ?? {
      type: "refresh",
      cursor: this.appliedCursor,
    };
    this.retainPendingRefetch(
      (item) =>
        item.cursor !== spec.cursor &&
        item.type !== "refresh" &&
        item.type !== "verify",
    );
    const invalidatedPagination =
      spec.type === "rebuild" ? this.invalidateStalePagination() : false;
    for (const request of [...this.requests.values()]) {
      if (request.type !== "refresh" && request.type !== "verify") continue;
      this.invalidate(request);
    }
    return { spec, invalidatedPagination };
  }

  /** 写入期间被丢弃的响应入队待重发；同游标已有更新应用或在途请求时忽略。 */
  enqueueDiscarded(request: PendingRequest): boolean {
    const appliedId = this.appliedCursorRequestId.get(request.cursor);
    if (appliedId !== undefined && appliedId > request.id) return false;
    for (const other of this.requests.values()) {
      if (other.id !== request.id && other.cursor === request.cursor) {
        return false;
      }
    }
    this.addPendingRefetch(toRefetchSpec(request));
    return true;
  }

  /**
   * 成功与失败响应共用的准入、丢弃与入队判定：
   * - 已被同游标新请求取代 → ignore；
   * - 写入期间或写入序号已推进 → 入队待重发并返回 discard；
   * - 其余放行并返回 apply。
   */
  gateResponse(
    request: PendingRequest,
    currentSeq: number,
    currentInFlight: number,
  ): "ignore" | "discard" | "apply" {
    if (!this.isCurrent(request)) return "ignore";
    if (request.seqAtStart !== currentSeq || currentInFlight > 0) {
      this.enqueueDiscarded(request);
      return "discard";
    }
    return "apply";
  }

  /** 取出下一条待重发请求：重建在途时暂停，丢弃过时的核对读。 */
  takeNextPendingRefetch(): RequestSpec | null {
    if (this.isRebuildInFlight()) return null;
    this.retainPendingRefetch((item) => item.type !== "verify");
    return this.takeStrongestRefetch();
  }

  /**
   * 一次响应到达后的统一写入权仲裁：
   * 按请求类型、是否被更新读取取代、是否跨越列表版本与摘要令牌，
   * 一次性算出列表、游标、摘要、就绪态与补重发权限，并同步更新调度器内部状态。
   */
  resolvePageResponse(
    request: PendingRequest,
    pageNextAfter: number | null,
  ): PageResponseDecision {
    const superseded = this.isSupersededByApplied(request);
    const listReplacedSince = this.isListReplacedSince(request);
    const stale = superseded || listReplacedSince;

    // 1. 核对读（verify）：无权写列表、游标、摘要或就绪态。
    if (request.type === "verify") {
      return {
        listOp: "none",
        applySummary: false,
        markReady: false,
        stale,
        skipFollowUp: false,
        reissueRebuild: false,
      };
    }

    // 2. 重建（rebuild）：已被更新的权威读取取代时不得提交旧列表与旧游标
    //    （否则会留下「总数 21 却只列 20 且无展开入口」），保留重建责任并重发。
    if (request.type === "rebuild") {
      if (stale) {
        return {
          listOp: "none",
          applySummary: false,
          markReady: false,
          stale: true,
          skipFollowUp: true,
          reissueRebuild: !listReplacedSince,
        };
      }
      this.markApplied(request.cursor, request.id);
      this.markAppliedList(request.cursor, request.id);
      this.replaceListVersion(pageNextAfter);
      const applySummary = this.applySummaryToken(request.summaryToken);
      if (applySummary) {
        this.setLastAppliedCursor(request.cursor);
        this.setFailedSummary(null);
      }
      this.setRetrySpec(null);
      return {
        listOp: "replace",
        applySummary,
        markReady: true,
        stale: false,
        skipFollowUp: false,
        reissueRebuild: false,
      };
    }

    // 3. 摘要刷新（refresh）：绝不改写列表或游标，只按摘要令牌争夺根摘要写入权。
    if (request.type === "refresh") {
      if (!superseded) {
        this.markApplied(request.cursor, request.id);
      }
      const applySummary = this.applySummaryToken(request.summaryToken);
      if (applySummary) {
        this.setLastAppliedCursor(request.cursor);
        this.setFailedSummary(null);
      }
      return {
        listOp: "none",
        applySummary,
        markReady: false,
        stale,
        skipFollowUp: false,
        reissueRebuild: false,
      };
    }

    // 4. 分页/首屏读取（advance）：
    //    已被更新读取取代的分页（无论是否为末页）不得提交旧条目或旧游标，
    //    整包丢弃并按原游标入队去重补读一次；旧列表版本翻页不落地。
    if (!superseded) {
      this.markApplied(request.cursor, request.id);
      this.markAppliedList(request.cursor, request.id);
    }
    const discardedSuperseded = !listReplacedSince && superseded;
    if (discardedSuperseded) {
      this.addPendingRefetch({ type: "advance", cursor: request.cursor });
    }
    const listOp: PageResponseDecision["listOp"] =
      !listReplacedSince && !discardedSuperseded ? "merge" : "none";
    const applySummary = this.applySummaryToken(request.summaryToken);
    if (applySummary) {
      this.setLastAppliedCursor(request.cursor);
      this.setFailedSummary(null);
    }
    const markReady = request.cursor === null && !discardedSuperseded;
    if (markReady) {
      this.setRetrySpec(null);
    }
    return {
      listOp,
      applySummary,
      markReady,
      stale,
      skipFollowUp: discardedSuperseded,
      reissueRebuild: false,
    };
  }

  /** 某游标上最近一次成功应用的请求 id。 */
  appliedRequestId(cursor: number | null): number | undefined {
    return this.appliedCursorRequestId.get(cursor);
  }

  /** 记下某游标上成功应用的列表读取请求 id（只记 advance / rebuild）。 */
  markAppliedList(cursor: number | null, id: number): void {
    this.appliedListRequestIds.set(cursor, id);
  }

  /** 某游标上最近一次成功应用的列表读取请求 id。 */
  appliedListRequestId(cursor: number | null): number | undefined {
    return this.appliedListRequestIds.get(cursor);
  }

  /** 待重发条目：同一游标去重，类型取更强的一条（重建 > 合并 > 只刷新摘要）。 */
  addPendingRefetch(entry: PendingRefetch): void {
    const existing = this.pendingRefetch.find(
      (item) => item.cursor === entry.cursor,
    );
    if (existing) {
      if (REFETCH_TYPE_PRIORITY[entry.type] > REFETCH_TYPE_PRIORITY[existing.type]) {
        // 换成类型更强的一条：类型与游标必须成对替换
        const index = this.pendingRefetch.indexOf(existing);
        this.pendingRefetch[index] = entry;
      }
      return;
    }
    this.pendingRefetch.push(entry);
  }

  /** 取待重发条目里类型最强的一条并出队（没有则返回 null）。 */
  takeStrongestRefetch(): PendingRefetch | null {
    const index = pickStrongestRefetch(this.pendingRefetch);
    if (index < 0) return null;
    return this.pendingRefetch.splice(index, 1)[0];
  }

  /** 待重发条目快照。 */
  pendingRefetches(): PendingRefetch[] {
    return [...this.pendingRefetch];
  }

  /** 结算后只保留符合条件的待重发条目：其余已被本轮请求覆盖。 */
  retainPendingRefetch(keep: (entry: PendingRefetch) => boolean): void {
    this.pendingRefetch = this.pendingRefetch.filter(keep);
  }

  /**
   * 是否有重建在途：从在途请求表派生。
   *
   * 不再由面板在成功、失败与丢弃分支里手动清标志：
   * 请求一旦作废或落定就移出在途表，派生状态自然跟着变，
   * 取消在途重建后也不会留下阻塞翻页与下一次重建的旧状态。
   */
  isRebuildInFlight(): boolean {
    for (const request of this.requests.values()) {
      if (request.type === "rebuild") return true;
    }
    return false;
  }

  /** 上一次失败请求的完整描述（类型 + 游标成对）。 */
  retrySpec(): RequestSpec | null {
    return this.failedSpec;
  }

  /** 记下失败请求的完整描述：手动重试与结算重发都沿用它。 */
  setRetrySpec(spec: RequestSpec | null): void {
    this.failedSpec = spec;
  }

  /** 上一次失败的摘要读取的完整描述（类型 + 游标成对）。 */
  failedSummary(): RequestSpec | null {
    return this.failedSummarySpec;
  }

  /** 记下失败的摘要读取的完整描述；更晚的权威读成功应用后清空。 */
  setFailedSummary(spec: RequestSpec | null): void {
    this.failedSummarySpec = spec;
  }

  /** 标记首屏请求已发出。 */
  markFirstPageRequested(): void {
    this.firstPageRequested = true;
  }

  /** 首屏请求是否已经发出。 */
  isFirstPageRequested(): boolean {
    return this.firstPageRequested;
  }
}
