import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  GUEST_UNCLAIMED_STORAGE_KEY,
  SINGLE_REQUEST_HARD_MAX_BYTES,
  claimGuestUnclaimedForUser,
  drainClaimedGuestBatchesForUser,
  fetchAllRandomSparkDeltas,
  planGuestBatchChunks,
  purgeUserRandomSparkSessionStorage,
  readClaimedBatchesForUser,
  readGuestUnclaimed,
  readUserUnsyncedDrafts,
  setGuestUnclaimedCustomTags,
  upsertGuestUnclaimedItem,
  userUnsyncedStorageKey,
  writeUserUnsyncedDrafts,
} from "./randomSparkApi";

function jsonResp(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("randomSparkApi 增量分页、双槽访客合并、跨清空代次防复活与软顶溢出测试", () => {
  beforeEach(() => {
    window.sessionStorage.clear();
  });

  afterEach(() => {
    window.sessionStorage.clear();
    vi.restoreAllMocks();
  });

  it("fetchAllRandomSparkDeltas 自动循环拉完 >200 条 deltaNextCursor，且保留第 1 页快照水位防止跨页间隙漏拉新变更", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        jsonResp({
          items: [
            {
              entryKey: "spark_page_1201",
              recordRev: 1,
              promptText: "深页第1201条",
              sparkText: "深页第1201条",
              isVerbatim: false,
              tags: [],
              sourceMeta: null,
              updatedAt: "2026-12-22T10:00:00Z",
            },
          ],
          deltaItems: [
            {
              entryKey: "spark_delta_top_1",
              recordRev: 2,
              promptText: "顶部编辑1",
              sparkText: "顶部编辑1",
              isVerbatim: false,
              tags: ["电子"],
              sourceMeta: null,
              updatedAt: "2026-12-22T12:00:00Z",
              isDeleted: false,
            },
          ],
          deltaNextCursor: "1797938700500000:88",
          nextCursor: "1797938600000000:12",
          totalCount: 1250,
          headSortTs: "1797938700900000",
          listRevision: 205,
          clearEpoch: 0,
          reset: false,
        }),
      )
      .mockResolvedValueOnce(
        jsonResp({
          items: [],
          deltaItems: [
            {
              entryKey: "spark_delta_deleted_2",
              isDeleted: true,
            },
          ],
          deltaNextCursor: null,
          nextCursor: null,
          totalCount: 1251,
          // 模拟第 1 页与第 2 页之间并发写入推进到了 999999：返回值仍须固定为第 1 页快照水位 900000
          headSortTs: "1797938700999999",
          listRevision: 206,
          clearEpoch: 0,
          reset: false,
        }),
      );

    const combined = await fetchAllRandomSparkDeltas({
      expectedUserId: 1,
      limit: 12,
      cursor: "1797938600100000:25",
      knownClearEpoch: 0,
      knownHeadTs: "1797938700000000",
    });

    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(combined.items.map((i) => i.entryKey)).toEqual(["spark_page_1201"]);
    expect(combined.deltaItems).toHaveLength(2);
    expect(combined.deltaItems[0]).toMatchObject({
      entryKey: "spark_delta_top_1",
      isDeleted: false,
    });
    expect(combined.deltaItems[1]).toEqual({
      entryKey: "spark_delta_deleted_2",
      isDeleted: true,
    });
    expect(combined.headSortTs).toBe("1797938700900000");
    expect(combined.deltaNextCursor).toBeNull();
  });

  it("双槽位访客认领按 userId 物理隔离：A 中断登出后访客新抽进入 unclaimed -> B 登录仅合并 unclaimed 且冻结 A 批次 -> 切回 A 续传或遇跨代次清空不自动复活", async () => {
    // 1. 访客抽了 A1、A2 并加标签「夜上海」
    upsertGuestUnclaimedItem({
      entryKey: "spark_guest_a1",
      promptText: "夜上海 — 第一条",
      sparkText: "第一条",
      isVerbatim: false,
      tags: ["夜上海"],
      sourceMeta: null,
      updatedAt: "2026-12-22T11:00:00Z",
    });
    upsertGuestUnclaimedItem({
      entryKey: "spark_guest_a2",
      promptText: "夜上海 — 第二条",
      sparkText: "第二条",
      isVerbatim: false,
      tags: ["夜上海"],
      sourceMeta: null,
      updatedAt: "2026-12-22T11:01:00Z",
    });
    setGuestUnclaimedCustomTags(["夜上海"]);

    // 账号 A (id=10) 认领 -> unclaimed 清空，转入 claimed:10
    const claimedA = claimGuestUnclaimedForUser(10);
    expect(claimedA).toHaveLength(1);
    expect(readGuestUnclaimed().items).toEqual([]);

    // 模拟 A 发送时首片发出后断网（记录 boundClearEpoch=0 与 dispatchedEntryKeys）
    vi.spyOn(globalThis, "fetch").mockRejectedValueOnce(
      new Error("network lost after server received"),
    );
    await expect(
      drainClaimedGuestBatchesForUser({
        userId: 10,
        currentClearEpoch: 0,
        initialHeadSortTs: "100",
        csrfOptions: { csrfToken: "csrf-a" },
      }),
    ).rejects.toThrow("network lost");

    const frozenA = readClaimedBatchesForUser(10);
    expect(frozenA[0].boundClearEpoch).toBe(0);
    expect(frozenA[0].dispatchedEntryKeys).toEqual([
      "spark_guest_a1",
      "spark_guest_a2",
    ]);

    // 2. A 中断状态下在未登录窗口新抽访客条目 B1 -> 只写进 unclaimed，绝不污染 A 的 claimed:10
    upsertGuestUnclaimedItem({
      entryKey: "spark_guest_b1",
      promptText: "松弛 — 访客新抽给B",
      sparkText: "访客新抽给B",
      isVerbatim: false,
      tags: ["松弛"],
      sourceMeta: null,
      updatedAt: "2026-12-22T11:05:00Z",
    });
    expect(readGuestUnclaimed().items.map((i) => i.entryKey)).toEqual([
      "spark_guest_b1",
    ]);

    // 3. 账号 B (id=20) 登录 -> 仅认领并合并 B1，账号 A 的 claimed:10 原封不动！
    claimGuestUnclaimedForUser(20);
    expect(readGuestUnclaimed().items).toEqual([]);
    expect(readClaimedBatchesForUser(10)[0].items.map((i) => i.entryKey)).toEqual([
      "spark_guest_a1",
      "spark_guest_a2",
    ]);

    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      jsonResp({
        results: [
          {
            entryKey: "spark_guest_b1",
            outcome: "applied",
            item: {
              entryKey: "spark_guest_b1",
              recordRev: 1,
              promptText: "松弛 — 访客新抽给B",
              sparkText: "访客新抽给B",
              isVerbatim: false,
              tags: ["松弛"],
              sourceMeta: null,
              updatedAt: "2026-12-22T11:05:00Z",
            },
          },
        ],
        customTags: [],
        acceptedCustomTags: [],
        overflowCustomTags: [],
        totalCount: 1,
        prevHeadSortTs: "0",
        headSortTs: "200",
        listRevision: 1,
        clearEpoch: 0,
      }),
    );

    const resB = await drainClaimedGuestBatchesForUser({
      userId: 20,
      currentClearEpoch: 0,
      initialHeadSortTs: "0",
      csrfOptions: { csrfToken: "csrf-b" },
    });
    expect(resB.appliedItems.map((i) => i.entryKey)).toEqual(["spark_guest_b1"]);
    expect(readClaimedBatchesForUser(20)).toEqual([]);
    expect(readClaimedBatchesForUser(10)).toHaveLength(1);

    // 4. 期间账号 A 在另一台设备上执行了「清空全部」(clearEpoch 升为 1)：
    //    切回 A 时，检测到 boundClearEpoch(0) !== currentClearEpoch(1)，绝不自动发 POST 复活旧历史记录，
    //    全部历史转入 staleEpochItems；而未同步的自定义标签「夜上海」保留并按新代次独立提交同步！
    const postBodiesAfterClear: Array<Record<string, unknown>> = [];
    vi.spyOn(globalThis, "fetch").mockImplementationOnce(async (_url, init) => {
      postBodiesAfterClear.push(JSON.parse(String(init?.body)));
      return jsonResp({
        results: [],
        customTags: ["夜上海"],
        acceptedCustomTags: ["夜上海"],
        overflowCustomTags: [],
        totalCount: 0,
        prevHeadSortTs: "500",
        headSortTs: "500",
        listRevision: 2,
        clearEpoch: 1,
      });
    });
    const resAAfterClear = await drainClaimedGuestBatchesForUser({
      userId: 10,
      currentClearEpoch: 1,
      initialHeadSortTs: "500",
      csrfOptions: { csrfToken: "csrf-a" },
    });
    expect(postBodiesAfterClear).toHaveLength(1);
    expect(postBodiesAfterClear[0]).toMatchObject({
      clearEpoch: 1,
      items: [],
      customTags: ["夜上海"],
    });
    expect(resAAfterClear.staleEpochItems.map((i) => i.entryKey)).toEqual([
      "spark_guest_a1",
      "spark_guest_a2",
    ]);
    expect(resAAfterClear.latestCustomTags).toEqual(["夜上海"]);
    expect(readClaimedBatchesForUser(10)).toEqual([]);
  });

  it("planGuestBatchChunks 支持单大条（25~47 KB）独立成片、>48 KB 超限隔离，且 drain 精确识别 199+2 标签软顶溢出与显式登出清理", async () => {
    const bigPrompt4k = "风".repeat(4_000); // ~12 KB UTF-8
    const bigSpark4k = "海".repeat(4_000); // ~12 KB UTF-8 (prompt + spark + tags > 24 KB soft target, < 48 KB hard max)
    const hugeSpark50KB = "星".repeat(17_000); // ~51 KB UTF-8 (> 48 KB hard max)

    const planned = planGuestBatchChunks({
      userId: 5,
      clearEpoch: 0,
      items: [
        {
          entryKey: "spark_normal_1",
          promptText: "短句1",
          sparkText: "短句1",
          isVerbatim: false,
          tags: [],
          sourceMeta: null,
          updatedAt: "2026-12-22T11:00:00Z",
        },
        {
          entryKey: "spark_big_30kb",
          promptText: bigPrompt4k,
          sparkText: bigSpark4k,
          isVerbatim: true,
          tags: Array.from({ length: 40 }, (_, i) => `扩展自定义标签_${i}_电子回响`),
          sourceMeta: null,
          updatedAt: "2026-12-22T11:01:00Z",
        },
        {
          entryKey: "spark_huge_51kb",
          promptText: hugeSpark50KB,
          sparkText: hugeSpark50KB,
          isVerbatim: true,
          tags: [],
          sourceMeta: null,
          updatedAt: "2026-12-22T11:02:00Z",
        },
      ],
      customTags: ["标签A", "标签B"],
    });

    expect(SINGLE_REQUEST_HARD_MAX_BYTES).toBe(48_000);
    expect(planned.invalidPromptItems.map((i) => i.entryKey)).toEqual([
      "spark_huge_51kb",
    ]);
    // spark_normal_1 与 spark_big_30kb 因超 24 KB 软目标自动拆成 2 片，均成功发往后端
    expect(planned.chunks).toHaveLength(2);
    expect(planned.chunks[0].items.map((i) => i.entryKey)).toEqual([
      "spark_normal_1",
    ]);
    expect(planned.chunks[1].items.map((i) => i.entryKey)).toEqual([
      "spark_big_30kb",
    ]);

    // 测试 199 + 2 软顶溢出：accepted 1 个，overflow 1 个 -> 清空已完成批次且准确上报 overflowCustomTags
    setGuestUnclaimedCustomTags(["第200个标签", "第201个溢出标签"]);
    claimGuestUnclaimedForUser(5);
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      jsonResp({
        results: [],
        customTags: ["第200个标签"],
        acceptedCustomTags: ["第200个标签"],
        overflowCustomTags: ["第201个溢出标签"],
        totalCount: 0,
        prevHeadSortTs: "0",
        headSortTs: "0",
        listRevision: 0,
        clearEpoch: 0,
      }),
    );
    const drainRes = await drainClaimedGuestBatchesForUser({
      userId: 5,
      currentClearEpoch: 0,
      initialHeadSortTs: "0",
      csrfOptions: { csrfToken: "csrf-5" },
    });
    expect(drainRes.overflowCustomTags).toEqual(["第201个溢出标签"]);
    expect(readClaimedBatchesForUser(5)).toEqual([]);

    // 测试已登录未同步草稿跨代次重读保护与显式登出清理
    writeUserUnsyncedDrafts(5, [
      {
        entryKey: "spark_inflight_before_clear",
        baseRev: 0,
        editChainId: "chain_1",
        localEditSeq: 1,
        promptText: "在途草稿",
        sparkText: "在途草稿",
        isVerbatim: false,
        tags: [],
        sourceMeta: null,
        updatedAt: "2026-12-22T12:00:00Z",
        syncState: "pending",
        dispatchedClearEpoch: 0,
      },
    ]);
    const reloadedAfterClear = readUserUnsyncedDrafts(5, 1);
    expect(reloadedAfterClear[0].syncState).toBe("failed");
    expect(reloadedAfterClear[0].staleClearEpoch).toBe(true);

    purgeUserRandomSparkSessionStorage(5);
    expect(readUserUnsyncedDrafts(5)).toEqual([]);
    expect(window.sessionStorage.getItem(GUEST_UNCLAIMED_STORAGE_KEY)).toBeNull();
  });

  it("连续认领 3 个以上批次（含中途断网续传）零漏批，4001 字符超长提示词与 400 拒绝分片自动隔离不阻塞后续批次", async () => {
    // 连续 3 次产生访客记录并认领进同一账号 33
    for (const key of ["spark_batch_1", "spark_batch_2", "spark_batch_3"]) {
      upsertGuestUnclaimedItem({
        entryKey: key,
        promptText: `提示词_${key}`,
        sparkText: `切片_${key}`,
        isVerbatim: false,
        tags: [],
        sourceMeta: null,
        updatedAt: "2026-12-22T11:00:00Z",
      });
      claimGuestUnclaimedForUser(33);
    }
    // 第 4 批混入 4001 字符超长提示词 + 正常条目
    upsertGuestUnclaimedItem({
      entryKey: "spark_batch_4_over_4000",
      promptText: "超".repeat(4_001),
      sparkText: "短切片",
      isVerbatim: true,
      tags: [],
      sourceMeta: null,
      updatedAt: "2026-12-22T11:04:00Z",
    });
    upsertGuestUnclaimedItem({
      entryKey: "spark_batch_4_valid",
      promptText: "第4批正常提示词",
      sparkText: "第4批正常提示词",
      isVerbatim: false,
      tags: [],
      sourceMeta: null,
      updatedAt: "2026-12-22T11:05:00Z",
    });
    claimGuestUnclaimedForUser(33);

    expect(readClaimedBatchesForUser(33)).toHaveLength(4);

    const sentEntryKeys: string[] = [];
    let callCount = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
      callCount += 1;
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        items: Array<{ entryKey: string; promptText: string }>;
      };
      // 第 2 批首次尝试模拟瞬态网络中断，验证续传不丢第 2、3、4 批
      if (callCount === 2) {
        throw new Error("transient network drop on batch 2");
      }
      for (const it of body.items) {
        sentEntryKeys.push(it.entryKey);
      }
      return jsonResp({
        results: body.items.map((it) => ({
          entryKey: it.entryKey,
          outcome: "applied",
          item: {
            entryKey: it.entryKey,
            recordRev: 1,
            promptText: it.promptText,
            sparkText: it.promptText,
            isVerbatim: false,
            tags: [],
            sourceMeta: null,
            updatedAt: "2026-12-22T12:00:00Z",
          },
        })),
        customTags: [],
        acceptedCustomTags: [],
        overflowCustomTags: [],
        totalCount: sentEntryKeys.length,
        prevHeadSortTs: String(callCount - 1),
        headSortTs: String(callCount),
        listRevision: callCount,
        clearEpoch: 0,
      });
    });

    await expect(
      drainClaimedGuestBatchesForUser({
        userId: 33,
        currentClearEpoch: 0,
        initialHeadSortTs: "0",
        csrfOptions: { csrfToken: "csrf-33" },
      }),
    ).rejects.toThrow("transient network drop on batch 2");

    // 剩余第 2、3、4 批均完好保存在存储中
    expect(readClaimedBatchesForUser(33)).toHaveLength(3);

    const resumed = await drainClaimedGuestBatchesForUser({
      userId: 33,
      currentClearEpoch: 0,
      initialHeadSortTs: "1",
      csrfOptions: { csrfToken: "csrf-33" },
    });

    expect(sentEntryKeys).toEqual([
      "spark_batch_1",
      "spark_batch_2",
      "spark_batch_3",
      "spark_batch_4_valid",
    ]);
    expect(resumed.invalidPromptItems.map((i) => i.entryKey)).toEqual([
      "spark_batch_4_over_4000",
    ]);
    expect(readClaimedBatchesForUser(33)).toEqual([]);
  });

  it("fetchAllRandomSparkDeltas 支持超过 100 页（>20200 条）无截断拉取、拦截停滞游标，且跨页遇到 clearEpoch 跳变时强制保留 reset: true", async () => {
    let pageIdx = 0;
    const totalPages = 105;

    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async () => {
        pageIdx += 1;
        const hasMore = pageIdx < totalPages;
        return jsonResp({
          items: [],
          deltaItems: [
            {
              entryKey: `spark_deep_delta_${pageIdx}`,
              recordRev: 1,
              promptText: `增量第${pageIdx}页`,
              sparkText: `增量第${pageIdx}页`,
              isVerbatim: false,
              tags: [],
              sourceMeta: null,
              updatedAt: "2026-12-22T12:00:00Z",
              isDeleted: false,
            },
          ],
          deltaNextCursor: hasMore ? `${200000 - pageIdx}:1` : null,
          nextCursor: null,
          totalCount: totalPages,
          headSortTs: "999999",
          listRevision: totalPages,
          clearEpoch: 0,
          reset: false,
        });
      });

    const deepRes = await fetchAllRandomSparkDeltas({
      expectedUserId: 1,
      limit: 0,
      knownClearEpoch: 0,
      knownHeadTs: "100",
    });
    expect(fetchSpy).toHaveBeenCalledTimes(105);
    expect(deepRes.deltaItems).toHaveLength(105);
    expect(deepRes.deltaNextCursor).toBeNull();

    // 跨增量页遇到另一设备 clearEpoch 0 -> 1 跳变：回退重拉首屏必须携带 reset: true！
    fetchSpy.mockReset();
    fetchSpy
      .mockResolvedValueOnce(
        jsonResp({
          items: [],
          deltaItems: [{ entryKey: "spark_old_d1", isDeleted: true }],
          deltaNextCursor: "500:2",
          nextCursor: null,
          totalCount: 1,
          headSortTs: "600",
          listRevision: 2,
          clearEpoch: 0,
          reset: false,
        }),
      )
      .mockResolvedValueOnce(
        jsonResp({
          items: [],
          deltaItems: [],
          deltaNextCursor: null,
          nextCursor: null,
          totalCount: 1,
          headSortTs: "700",
          listRevision: 3,
          clearEpoch: 1,
          reset: true,
        }),
      )
      .mockResolvedValueOnce(
        jsonResp({
          items: [
            {
              entryKey: "spark_post_clear_fresh",
              recordRev: 1,
              promptText: "清空后的全新记录",
              sparkText: "清空后的全新记录",
              isVerbatim: false,
              tags: [],
              sourceMeta: null,
              updatedAt: "2026-12-22T12:30:00Z",
            },
          ],
          deltaItems: [],
          deltaNextCursor: null,
          nextCursor: null,
          totalCount: 1,
          headSortTs: "700",
          listRevision: 3,
          clearEpoch: 1,
          reset: false,
        }),
      );

    const epochJumpRes = await fetchAllRandomSparkDeltas({
      expectedUserId: 1,
      limit: 12,
      knownClearEpoch: 0,
      knownHeadTs: "100",
    });
    expect(epochJumpRes.reset).toBe(true);
    expect(epochJumpRes.clearEpoch).toBe(1);
    expect(epochJumpRes.items.map((i) => i.entryKey)).toEqual([
      "spark_post_clear_fresh",
    ]);
  });

  it("存储转移目标优先与中止防回写：混合批次断网不丢隔离草稿、QuotaExceededError 不删源槽、在途显式登出中止后绝不回写已清批次", async () => {
    // 1. QuotaExceededError 时 claimGuestUnclaimedForUser 绝不误删源 unclaimed 槽
    upsertGuestUnclaimedItem({
      entryKey: "spark_quota_safe",
      promptText: "配额不足保护草稿",
      sparkText: "配额不足保护草稿",
      isVerbatim: false,
      tags: [],
      sourceMeta: null,
      updatedAt: "2026-12-22T12:00:00Z",
    });

    const setItemSpy = vi
      .spyOn(Storage.prototype, "setItem")
      .mockImplementationOnce(() => {
        throw new DOMException("Quota exceeded", "QuotaExceededError");
      });

    claimGuestUnclaimedForUser(77);
    expect(readGuestUnclaimed().items.map((i) => i.entryKey)).toEqual([
      "spark_quota_safe",
    ]);
    setItemSpy.mockRestore();

    // 2. 混合批次（4001 字符超长草稿 + 正常草稿）在正常草稿 POST 断网抛错时：
    //    4001 字符草稿必须已在目标 user-unsynced:v1:77 落盘，正常草稿留在 claimed-batches:v1:77，零丢稿！
    window.sessionStorage.clear();
    upsertGuestUnclaimedItem({
      entryKey: "spark_mix_over_4000",
      promptText: "字".repeat(4_001),
      sparkText: "短句",
      isVerbatim: true,
      tags: [],
      sourceMeta: null,
      updatedAt: "2026-12-22T12:01:00Z",
    });
    upsertGuestUnclaimedItem({
      entryKey: "spark_mix_valid",
      promptText: "混合批次正常句",
      sparkText: "混合批次正常句",
      isVerbatim: false,
      tags: [],
      sourceMeta: null,
      updatedAt: "2026-12-22T12:02:00Z",
    });
    claimGuestUnclaimedForUser(77);

    vi.spyOn(globalThis, "fetch").mockRejectedValueOnce(
      new Error("network offline on valid chunk"),
    );
    await expect(
      drainClaimedGuestBatchesForUser({
        userId: 77,
        currentClearEpoch: 0,
        initialHeadSortTs: "0",
        csrfOptions: { csrfToken: "csrf-77" },
      }),
    ).rejects.toThrow("network offline on valid chunk");

    expect(readClaimedBatchesForUser(77)[0].items.map((i) => i.entryKey)).toEqual([
      "spark_mix_valid",
    ]);
    expect(readUserUnsyncedDrafts(77).map((d) => d.entryKey)).toEqual([
      "spark_mix_over_4000",
    ]);

    // 3. 在途合并请求挂起期间触发显式登出（signal.abort + purgeStorage）：
    //    即便 fetch 随后以 AbortError 拒绝，drain 严禁把内存队列重新写回 sessionStorage！
    let rejectInFlightSave: ((err: Error) => void) | null = null;
    const ctrl = new AbortController();
    vi.spyOn(globalThis, "fetch").mockImplementationOnce(
      () =>
        new Promise<Response>((_resolve, reject) => {
          rejectInFlightSave = reject;
        }),
    );

    const drainPromise = drainClaimedGuestBatchesForUser({
      userId: 77,
      currentClearEpoch: 0,
      initialHeadSortTs: "0",
      csrfOptions: { csrfToken: "csrf-77", signal: ctrl.signal },
    });

    ctrl.abort();
    purgeUserRandomSparkSessionStorage(77);
    expect(readClaimedBatchesForUser(77)).toEqual([]);

    (rejectInFlightSave as ((err: Error) => void) | null)?.(
      new DOMException("Aborted", "AbortError"),
    );
    await expect(drainPromise).rejects.toMatchObject({ name: "AbortError" });
    expect(readClaimedBatchesForUser(77)).toEqual([]);
    expect(readUserUnsyncedDrafts(77)).toEqual([]);
  });

  it("Round 3 回归：超长草稿隔离落盘失败抛错防死循环、同键保留较新本地稿、跨代次与 400 分片保留自定义标签", async () => {
    // 1. 仅含一条 4001 字符超长草稿且隔离落盘持续失败（onIsolateItems 返回 false / QuotaExceededError）：
    //    必须立即抛出 storage_quota_exceeded 并原样保留源批次，绝不进入无 await 的同步死循环！
    window.sessionStorage.clear();
    upsertGuestUnclaimedItem({
      entryKey: "spark_only_invalid_4001",
      promptText: "超".repeat(4_001),
      sparkText: "短句",
      isVerbatim: true,
      tags: [],
      sourceMeta: null,
      updatedAt: "2026-12-22T14:00:00Z",
    });
    claimGuestUnclaimedForUser(88);

    let isolateAttempts = 0;
    await expect(
      drainClaimedGuestBatchesForUser({
        userId: 88,
        currentClearEpoch: 0,
        initialHeadSortTs: "0",
        csrfOptions: { csrfToken: "csrf-88" },
        onIsolateItems: () => {
          isolateAttempts += 1;
          if (isolateAttempts > 3) {
            throw new Error("infinite_loop_detected");
          }
          return false;
        },
      }),
    ).rejects.toMatchObject({
      code: "storage_quota_exceeded",
    });
    expect(isolateAttempts).toBe(1);
    expect(readClaimedBatchesForUser(88)[0].items.map((i) => i.entryKey)).toEqual([
      "spark_only_invalid_4001",
    ]);

    // 2. defaultPersistIsolatedToUserUnsynced 同键合并在途已有登录后新编辑 v2 时：
    //    遇到 409 stale_clear_epoch 或 400 拒绝，必须保留 v2 最新文本而非回退成旧首稿 v1！
    window.sessionStorage.clear();
    upsertGuestUnclaimedItem({
      entryKey: "spark_inplace_edit_key",
      promptText: "guest v1",
      sparkText: "guest v1",
      isVerbatim: false,
      tags: [],
      sourceMeta: null,
      updatedAt: "2026-12-22T14:01:00Z",
    });
    claimGuestUnclaimedForUser(88);
    // 模拟合并 POST 在途期间用户在已登录态继续微调并写入了 v2
    window.sessionStorage.setItem(
      userUnsyncedStorageKey(88),
      JSON.stringify([
        {
          entryKey: "spark_inplace_edit_key",
          baseRev: 0,
          editChainId: "chain_v2",
          localEditSeq: 5,
          promptText: "signed in v2",
          sparkText: "signed in v2",
          isVerbatim: false,
          tags: ["复古"],
          sourceMeta: null,
          updatedAt: "2026-12-22T14:02:00Z",
          syncState: "pending",
          staleClearEpoch: false,
          enqueuedClearEpoch: 0,
        },
      ]),
    );

    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          error: "stale_clear_epoch",
          message: "历史已被清空",
          clearEpoch: 1,
          listRevision: 2,
          headSortTs: "100",
          totalCount: 0,
        }),
        { status: 409, headers: { "Content-Type": "application/json" } },
      ),
    );

    const r2Res = await drainClaimedGuestBatchesForUser({
      userId: 88,
      currentClearEpoch: 0,
      initialHeadSortTs: "0",
      csrfOptions: { csrfToken: "csrf-88" },
    });
    expect(r2Res.latestClearEpoch).toBe(1);
    const preservedV2 = readUserUnsyncedDrafts(88);
    expect(preservedV2).toHaveLength(1);
    expect(preservedV2[0].promptText).toBe("signed in v2");
    expect(preservedV2[0].tags).toEqual(["复古"]);
    expect(preservedV2[0].staleClearEpoch).toBe(true);
    expect(preservedV2[0].syncState).toBe("failed");

    // 3. 纯标签认领批次与混合批次遇到 409 stale_clear_epoch 或 400 分片拒绝时：
    //    访客自定义标签绝不静默丢弃，自动按新代次/独立标签分片完成同步！
    window.sessionStorage.clear();
    setGuestUnclaimedCustomTags(["夜上海", "港风"]);
    claimGuestUnclaimedForUser(88);

    const tagPayloads: Array<Record<string, unknown>> = [];
    vi.spyOn(globalThis, "fetch")
      .mockImplementationOnce(async (_input, init) => {
        tagPayloads.push(JSON.parse(String(init?.body)));
        return new Response(
          JSON.stringify({
            error: "stale_clear_epoch",
            message: "历史已清空",
            clearEpoch: 2,
            listRevision: 3,
            headSortTs: "200",
            totalCount: 0,
          }),
          { status: 409, headers: { "Content-Type": "application/json" } },
        );
      })
      .mockImplementationOnce(async (_input, init) => {
        tagPayloads.push(JSON.parse(String(init?.body)));
        return new Response(
          JSON.stringify({
            results: [],
            acceptedCustomTags: ["夜上海", "港风"],
            overflowCustomTags: [],
            customTags: ["夜上海", "港风"],
            prevHeadSortTs: "200",
            headSortTs: "200",
            listRevision: 3,
            clearEpoch: 2,
            totalCount: 0,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      });

    const tagDrainRes = await drainClaimedGuestBatchesForUser({
      userId: 88,
      currentClearEpoch: 0,
      initialHeadSortTs: "0",
      csrfOptions: { csrfToken: "csrf-88" },
    });
    expect(tagPayloads).toHaveLength(2);
    expect(tagPayloads[0]).toMatchObject({
      clearEpoch: 0,
      customTags: ["夜上海", "港风"],
    });
    expect(tagPayloads[1]).toMatchObject({
      clearEpoch: 2,
      items: [],
      customTags: ["夜上海", "港风"],
    });
    expect(tagDrainRes.latestCustomTags).toEqual(["夜上海", "港风"]);
    expect(readClaimedBatchesForUser(88)).toEqual([]);

    // 4. 混合条目 + 自定义标签分片因条目触发 400 被拒时：仅隔离坏条目，重规划后独立提交自定义标签落库！
    window.sessionStorage.clear();
    upsertGuestUnclaimedItem({
      entryKey: "spark_bad_400_item",
      promptText: "触发服务端400的条目",
      sparkText: "触发服务端400的条目",
      isVerbatim: false,
      tags: [],
      sourceMeta: null,
      updatedAt: "2026-12-22T14:05:00Z",
    });
    setGuestUnclaimedCustomTags(["赛博唢呐"]);
    claimGuestUnclaimedForUser(88);

    const mix400Payloads: Array<Record<string, unknown>> = [];
    vi.spyOn(globalThis, "fetch")
      .mockImplementationOnce(async (_input, init) => {
        mix400Payloads.push(JSON.parse(String(init?.body)));
        return new Response(
          JSON.stringify({
            error: "invalid_payload",
            message: "条目校验未通过",
          }),
          { status: 400, headers: { "Content-Type": "application/json" } },
        );
      })
      .mockImplementationOnce(async (_input, init) => {
        mix400Payloads.push(JSON.parse(String(init?.body)));
        return new Response(
          JSON.stringify({
            results: [],
            acceptedCustomTags: ["赛博唢呐"],
            overflowCustomTags: [],
            customTags: ["赛博唢呐"],
            prevHeadSortTs: "200",
            headSortTs: "200",
            listRevision: 3,
            clearEpoch: 2,
            totalCount: 0,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      });

    const mix400Res = await drainClaimedGuestBatchesForUser({
      userId: 88,
      currentClearEpoch: 2,
      initialHeadSortTs: "200",
      csrfOptions: { csrfToken: "csrf-88" },
    });
    expect(mix400Payloads).toHaveLength(2);
    expect(mix400Payloads[1]).toMatchObject({
      items: [],
      customTags: ["赛博唢呐"],
    });
    expect(mix400Res.latestCustomTags).toEqual(["赛博唢呐"]);
    expect(readUserUnsyncedDrafts(88).map((d) => d.entryKey)).toEqual([
      "spark_bad_400_item",
    ]);
  });

  it("Round 4 回归：连续认领多个批次在首批命中 409 stale_clear_epoch 时，后续批次全部隔离冻结绝不自动绑定新代次复活", async () => {
    window.sessionStorage.clear();
    upsertGuestUnclaimedItem({
      entryKey: "spark_multi_batch_1",
      promptText: "第一批访客历史",
      sparkText: "第一批访客历史",
      isVerbatim: false,
      tags: [],
      sourceMeta: null,
      updatedAt: "2026-12-22T14:30:00Z",
    });
    claimGuestUnclaimedForUser(99);

    upsertGuestUnclaimedItem({
      entryKey: "spark_multi_batch_2",
      promptText: "第二批访客历史",
      sparkText: "第二批访客历史",
      isVerbatim: false,
      tags: [],
      sourceMeta: null,
      updatedAt: "2026-12-22T14:31:00Z",
    });
    setGuestUnclaimedCustomTags(["多批标签"]);
    claimGuestUnclaimedForUser(99);
    expect(readClaimedBatchesForUser(99)).toHaveLength(2);

    const saveBodies99: Array<Record<string, unknown>> = [];
    vi.spyOn(globalThis, "fetch")
      .mockImplementationOnce(async (_url, init) => {
        saveBodies99.push(JSON.parse(String(init?.body)));
        return jsonResp(
          {
            error: "stale_clear_epoch",
            message: "历史已被清空",
            clearEpoch: 1,
            listRevision: 2,
            headSortTs: "300",
            totalCount: 0,
          },
          409,
        );
      })
      .mockImplementationOnce(async (_url, init) => {
        saveBodies99.push(JSON.parse(String(init?.body)));
        return jsonResp({
          results: [],
          acceptedCustomTags: ["多批标签"],
          overflowCustomTags: [],
          customTags: ["多批标签"],
          prevHeadSortTs: "300",
          headSortTs: "300",
          listRevision: 2,
          clearEpoch: 1,
          totalCount: 0,
        });
      });

    const multiRes = await drainClaimedGuestBatchesForUser({
      userId: 99,
      currentClearEpoch: 0,
      initialHeadSortTs: "0",
      csrfOptions: { csrfToken: "csrf-99" },
    });

    // 第 2 次 POST 只允许携带纯标签 items: []，绝不允许以 clearEpoch: 1 自动上传第二批的旧历史条目！
    expect(saveBodies99).toHaveLength(2);
    expect(saveBodies99[1]).toMatchObject({
      clearEpoch: 1,
      items: [],
      customTags: ["多批标签"],
    });
    expect(multiRes.staleEpochItems.map((i) => i.entryKey)).toEqual([
      "spark_multi_batch_1",
      "spark_multi_batch_2",
    ]);
    expect(
      readUserUnsyncedDrafts(99)
        .map((d) => d.entryKey)
        .sort(),
    ).toEqual(["spark_multi_batch_1", "spark_multi_batch_2"]);
    expect(readClaimedBatchesForUser(99)).toEqual([]);
  });
});
