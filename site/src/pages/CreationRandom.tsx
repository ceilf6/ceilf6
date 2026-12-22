import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
} from "react";
import { useToast } from "../components/ToastProvider";
import { CreationStatusBanner } from "../components/creation/CreationAccessGate";
import { CreationPageShell } from "../components/creation/CreationPageShell";
import { isAbortLike, type ViewerSession } from "../data/comments";
import {
  CreationApiError,
  isCreationServiceUnavailable,
  type PostCreationJsonOptions,
} from "../data/creation";
import {
  MAX_PROMPT_SAVE_CHARS,
  PRESET_MOOD_TAGS,
  PRESET_VOCAL_TAGS,
  SUNO_SIMPLE_MAX_CHARS,
  addCustomInspirationTag,
  codePointLength,
  composeSunoSimplePrompt,
  composeVerbatimPrompt,
  computeSparkRecordFingerprint,
  createInspirationSessionState,
  drawOpenWorldInspiration,
  extractPromptBody,
  generateSparkEntryKey,
  isPresetInspirationTag,
  normalizeSparkRecordFields,
  primeInspirationSeenKeys,
  removeCustomTagFromPool,
  sanitizeTagText,
  toggleInspirationTag,
  upsertCustomTagPool,
  type InspirationSourceMeta,
  type NormalizedSparkSourceMeta,
} from "../data/randomInspiration";
import {
  EXPLICIT_LOGOUT_EVENT,
  SINGLE_REQUEST_HARD_MAX_BYTES,
  applyIsolatedGuestDraftEntries,
  claimGuestUnclaimedForUser,
  clearAllRandomSparkRecords,
  clearGuestUnclaimedItemsOnly,
  clearItemsFromClaimedBatchesKeepingTags,
  deleteRandomSparkRecord,
  drainClaimedGuestBatchesForUser,
  fetchAllRandomSparkDeltas,
  fetchRandomSparkState,
  measureSavePayloadBytes,
  mutateRandomSparkCustomTag,
  readClaimedBatchesForUser,
  readGuestUnclaimed,
  readUserUnsyncedDrafts,
  removeEntryKeyFromClaimedBatches,
  removeGuestUnclaimedItem,
  saveRandomSparkRecords,
  setGuestUnclaimedCustomTags,
  upsertGuestUnclaimedItem,
  writeClaimedBatchesForUser,
  writeUserUnsyncedDrafts,
  type ClaimedGuestBatch,
  type GuestSparkItem,
  type IsolatedGuestDraftEntry,
  type PersistedUnsyncedDraft,
  type SparkRecordDto,
  type SparkSyncState,
} from "../data/randomSparkApi";
import { useSession } from "../session/SessionProvider";
import { copyText } from "../utils/clipboard";
import "./Creation.css";
import "./CreationRandom.css";

const LOGIN_NEXT_HREF = "/accounts/login/?next=%2Fcreation%2Frandom";
const PAGE_SIZE = 12;

interface DisplayHistoryRow {
  readonly entryKey: string;
  readonly recordRev: number;
  readonly promptText: string;
  readonly sparkText: string;
  readonly isVerbatim: boolean;
  readonly tags: readonly string[];
  readonly sourceMeta: NormalizedSparkSourceMeta | null;
  readonly syncState: "synced" | SparkSyncState;
  readonly errorMessage?: string;
  readonly conflictServerItem?: SparkRecordDto | null;
  readonly staleClearEpoch?: boolean;
}

interface RecomposeComputation {
  readonly preservedBody: string;
  readonly bodyUnchangedFromDisplayed: boolean;
  readonly nextComposed: string;
  readonly hadSep: boolean;
  readonly nextDisplayedBody: string;
}

function computeRecomposedPromptState(params: {
  readonly promptText: string;
  readonly lastAppliedTags: readonly string[];
  readonly lastAppliedHadSeparator: boolean;
  readonly prevDisplayedBody: string;
  readonly targetTags: readonly string[];
  readonly currentSparkText: string;
  readonly sparkIsVerbatim: boolean;
}): RecomposeComputation {
  const preservedBody = extractPromptBody(
    params.promptText,
    params.lastAppliedTags,
    {
      hadSeparator: params.lastAppliedHadSeparator,
      previousBody: params.prevDisplayedBody,
    },
  );
  const bodyUnchangedFromDisplayed =
    Boolean(preservedBody) && preservedBody === params.prevDisplayedBody;
  const useAutoBudgetFromSpark =
    bodyUnchangedFromDisplayed && !params.sparkIsVerbatim;
  const nextComposed = useAutoBudgetFromSpark
    ? composeSunoSimplePrompt(params.currentSparkText, params.targetTags)
    : composeVerbatimPrompt(preservedBody, params.targetTags);
  const effectiveSourceBody = useAutoBudgetFromSpark
    ? params.currentSparkText
    : preservedBody;
  const hadSep =
    params.targetTags.length > 0 && effectiveSourceBody.trim().length > 0;
  const nextDisplayedBody = extractPromptBody(nextComposed, params.targetTags, {
    hadSeparator: hadSep,
  });
  return {
    preservedBody,
    bodyUnchangedFromDisplayed,
    nextComposed,
    hadSep,
    nextDisplayedBody,
  };
}

export default function CreationRandom() {
  const { showToast, dismissToast } = useToast();
  const {
    status: sessionStatus,
    session: viewerSession,
    refresh: refreshViewerSession,
    syncSession,
  } = useSession();

  const viewerUser = viewerSession?.user ?? null;
  const viewerUserId = viewerUser?.id ?? null;

  const mountedRef = useRef(true);
  const accountGenRef = useRef(0);
  const activeUserIdRef = useRef<number | null>(viewerUserId);
  activeUserIdRef.current = viewerUserId;
  const prevUserIdRef = useRef<number | null | undefined>(undefined);
  const guestBootstrappedRef = useRef(false);

  const csrfTokenRef = useRef(viewerSession?.csrfToken ?? "");
  csrfTokenRef.current = viewerSession?.csrfToken ?? "";

  const drawSeqRef = useRef(0);
  const copySeqRef = useRef(0);
  const localEditSeqRef = useRef(0);
  const listReadGenRef = useRef(0);
  const lastCopyToastIdRef = useRef<string | null>(null);
  const drawAbortRef = useRef<AbortController | null>(null);
  const syncAbortRef = useRef<AbortController | null>(null);
  const readAbortRef = useRef<AbortController | null>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const sessionRef = useRef(createInspirationSessionState());

  // 当前编辑器绑定的历史记录键、固定基准版本与编辑链标识
  const currentEntryKeyRef = useRef<string | null>(null);
  const editorPinnedBaseRevRef = useRef<number | null>(null);
  const editChainIdRef = useRef<string>("");
  const confirmedRevByChainRef = useRef<Map<string, number>>(new Map());
  const lastSavedFingerprintByKeyRef = useRef<Map<string, string>>(new Map());

  // 账号同步水位与串行写队列状态
  const clearEpochRef = useRef<number | null>(null);
  const consumedHeadSortTsRef = useRef<string>("0");
  const listRevisionRef = useRef<number>(0);
  const localClearSeqRef = useRef<number>(0);
  const clearedUpToEditSeqRef = useRef<number>(-1);
  const locallyDeletedKeysRef = useRef<Set<string>>(new Set());
  const deletedAtEditSeqRef = useRef<Map<string, number>>(new Map());
  const pendingDeleteKeysRef = useRef<Set<string>>(new Set());
  const pendingDeleteSnapshotsRef = useRef<
    Map<
      string,
      {
        readonly serverItem: SparkRecordDto | null;
        readonly serverIndex: number;
        readonly unsyncedDraft: PersistedUnsyncedDraft | null;
        readonly epochAtDelete: number | null;
        readonly headSortTsAtDelete: string;
      }
    >
  >(new Map());
  const pendingClearAllRef = useRef(false);
  const clearAllSnapshotRef = useRef<{
    readonly serverHistory: SparkRecordDto[];
    readonly nextCursor: string | null;
    readonly totalCount: number;
    readonly unsyncedDrafts: Map<string, PersistedUnsyncedDraft>;
    readonly claimedBatches: ClaimedGuestBatch[];
    readonly pendingDeleteKeys: Set<string>;
    readonly locallyDeletedKeys: Set<string>;
    readonly deletedAtEditSeq: Map<string, number>;
    readonly pendingDeleteSnapshots: Map<
      string,
      {
        readonly serverItem: SparkRecordDto | null;
        readonly serverIndex: number;
        readonly unsyncedDraft: PersistedUnsyncedDraft | null;
        readonly epochAtDelete: number | null;
        readonly headSortTsAtDelete: string;
      }
    >;
  } | null>(null);
  const activeReadAbortsRef = useRef<Set<AbortController>>(new Set());
  const listReadChainRef = useRef<Promise<void>>(Promise.resolve());
  const pendingTagOpsRef = useRef<
    Array<{ readonly action: "add" | "remove"; readonly tag: string }>
  >([]);
  const confirmedServerTagsRef = useRef<string[]>([]);
  const syncLoopRunningRef = useRef(false);
  const syncLoopNeedsRerunRef = useRef(false);

  const [activeTags, setActiveTags] = useState<string[]>([]);
  const activeTagsRef = useRef<string[]>([]);
  activeTagsRef.current = activeTags;

  const [customTagPool, setCustomTagPool] = useState<string[]>([]);
  const customTagPoolRef = useRef<string[]>([]);
  customTagPoolRef.current = customTagPool;

  const [lastAppliedTags, setLastAppliedTags] = useState<string[]>([]);
  const lastAppliedTagsRef = useRef<string[]>([]);
  lastAppliedTagsRef.current = lastAppliedTags;
  const [lastAppliedHadSeparator, setLastAppliedHadSeparator] = useState(false);
  const lastAppliedHadSeparatorRef = useRef(false);
  lastAppliedHadSeparatorRef.current = lastAppliedHadSeparator;
  const [lastDisplayedBody, setLastDisplayedBody] = useState("");
  const lastDisplayedBodyRef = useRef("");
  lastDisplayedBodyRef.current = lastDisplayedBody;
  const [lastComposedPrompt, setLastComposedPrompt] = useState("");
  const lastComposedPromptRef = useRef("");
  lastComposedPromptRef.current = lastComposedPrompt;
  const [manualPrefixStripped, setManualPrefixStripped] = useState(false);
  const manualPrefixStrippedRef = useRef(false);
  manualPrefixStrippedRef.current = manualPrefixStripped;

  const [customTagInput, setCustomTagInput] = useState("");
  const [currentSparkText, setCurrentSparkText] = useState("");
  const [currentSourceMeta, setCurrentSourceMeta] =
    useState<InspirationSourceMeta | null>(null);
  const [promptText, setPromptText] = useState("");
  const [isManuallyEdited, setIsManuallyEdited] = useState(false);
  const [sparkIsVerbatim, setSparkIsVerbatim] = useState(false);

  const [drawing, setDrawing] = useState(false);
  const [hasDrawnOnce, setHasDrawnOnce] = useState(false);
  const [drawError, setDrawError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  // 访客态与账号态历史状态
  const [guestHistory, setGuestHistory] = useState<GuestSparkItem[]>([]);
  const [serverHistory, setServerHistory] = useState<SparkRecordDto[]>([]);
  const serverHistoryRef = useRef<SparkRecordDto[]>([]);
  serverHistoryRef.current = serverHistory;

  const [unsyncedList, setUnsyncedList] = useState<PersistedUnsyncedDraft[]>(
    [],
  );
  const unsyncedMapRef = useRef<Map<string, PersistedUnsyncedDraft>>(new Map());

  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const nextCursorRef = useRef<string | null>(null);
  nextCursorRef.current = nextCursor;

  const [totalCount, setTotalCount] = useState(0);
  const totalCountRef = useRef(0);
  totalCountRef.current = totalCount;
  const [historyLoading, setHistoryLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [refreshingDelta, setRefreshingDelta] = useState(false);
  const [historyLoadError, setHistoryLoadError] = useState<string | null>(null);
  const [confirmClearAll, setConfirmClearAll] = useState(false);

  useEffect(() => {
    document.title = "王景宏 · 随机灵感";
  }, []);

  const isCurrentAccount = useCallback((gen: number, uid: number | null) => {
    return (
      mountedRef.current &&
      gen === accountGenRef.current &&
      activeUserIdRef.current === uid
    );
  }, []);

  const commitUnsyncedMap = useCallback(
    (
      uid: number | null,
      nextMap: Map<string, PersistedUnsyncedDraft>,
    ): boolean => {
      const arr = Array.from(nextMap.values()).sort(
        (a, b) => b.localEditSeq - a.localEditSeq,
      );
      if (uid !== null) {
        let toPersist = arr;
        // 清空请求尚未经服务端 200 确认前：落盘时保留清空前未同步备份与清空后新稿的并集，防止刷新/崩溃丢稿
        if (
          pendingClearAllRef.current &&
          clearAllSnapshotRef.current !== null
        ) {
          const unionMap = new Map<string, PersistedUnsyncedDraft>(
            clearAllSnapshotRef.current.unsyncedDrafts,
          );
          for (const [k, d] of nextMap.entries()) {
            const prev = unionMap.get(k);
            if (!prev || d.localEditSeq >= prev.localEditSeq) {
              unionMap.set(k, d);
            }
          }
          toPersist = Array.from(unionMap.values()).sort(
            (a, b) => b.localEditSeq - a.localEditSeq,
          );
        }
        const persisted = writeUserUnsyncedDrafts(uid, toPersist);
        if (!persisted && toPersist.length > 0) {
          unsyncedMapRef.current = nextMap;
          setUnsyncedList(arr);
          return false;
        }
      }
      unsyncedMapRef.current = nextMap;
      setUnsyncedList(arr);
      return true;
    },
    [],
  );

  const reconcileTagPoolWithPendingOps = useCallback(
    (baseServerTags: readonly string[]): string[] => {
      let reconciled = [...baseServerTags];
      for (const op of pendingTagOpsRef.current) {
        if (op.action === "add") {
          reconciled = upsertCustomTagPool(reconciled, op.tag).pool;
        } else {
          reconciled = removeCustomTagFromPool(reconciled, op.tag);
        }
      }
      return reconciled;
    },
    [],
  );

  const invalidateInFlightListReads = useCallback(() => {
    listReadGenRef.current += 1;
    readAbortRef.current?.abort();
    readAbortRef.current = null;
    for (const ctrl of activeReadAbortsRef.current) {
      ctrl.abort();
    }
    activeReadAbortsRef.current.clear();
    listReadChainRef.current = Promise.resolve();
    setLoadingMore(false);
  }, []);

  const enqueueSerializedListRead = useCallback(
    <T,>(task: () => Promise<T>): Promise<T> => {
      const run = listReadChainRef.current.then(task, task);
      listReadChainRef.current = run.then(
        () => undefined,
        () => undefined,
      );
      return run;
    },
    [],
  );

  const cancelInFlightDraw = useCallback(() => {
    drawSeqRef.current += 1;
    drawAbortRef.current?.abort();
    drawAbortRef.current = null;
    setDrawing(false);
  }, []);

  const resetCopiedState = useCallback(() => {
    copySeqRef.current += 1;
    if (copyTimerRef.current !== null) {
      clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
    setCopied(false);
  }, []);

  const resetEditorAndPrivateWorkspace = useCallback(() => {
    cancelInFlightDraw();
    resetCopiedState();
    activeTagsRef.current = [];
    lastAppliedTagsRef.current = [];
    lastAppliedHadSeparatorRef.current = false;
    lastDisplayedBodyRef.current = "";
    lastComposedPromptRef.current = "";
    manualPrefixStrippedRef.current = false;
    currentEntryKeyRef.current = null;
    editorPinnedBaseRevRef.current = null;
    editChainIdRef.current = "";

    setActiveTags([]);
    setLastAppliedTags([]);
    setLastAppliedHadSeparator(false);
    setLastDisplayedBody("");
    setLastComposedPrompt("");
    setManualPrefixStripped(false);
    setCustomTagInput("");
    setCurrentSparkText("");
    setCurrentSourceMeta(null);
    setPromptText("");
    setIsManuallyEdited(false);
    setSparkIsVerbatim(false);
    setHasDrawnOnce(false);
    setDrawError(null);
  }, [cancelInFlightDraw, resetCopiedState]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      // 重置 prevUserIdRef 与 guestBootstrappedRef，确保 React 19 StrictMode 模拟卸载重挂载时重新建立首屏请求
      prevUserIdRef.current = undefined;
      guestBootstrappedRef.current = false;
      syncLoopRunningRef.current = false;
      syncLoopNeedsRerunRef.current = false;
      accountGenRef.current += 1;
      listReadGenRef.current += 1;
      drawSeqRef.current += 1;
      copySeqRef.current += 1;
      drawAbortRef.current?.abort();
      drawAbortRef.current = null;
      syncAbortRef.current?.abort();
      syncAbortRef.current = null;
      readAbortRef.current?.abort();
      readAbortRef.current = null;
      for (const ctrl of activeReadAbortsRef.current) {
        ctrl.abort();
      }
      activeReadAbortsRef.current.clear();
      listReadChainRef.current = Promise.resolve();
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, []);

  const buildCsrfOptions = useCallback(
    (uid: number, signal?: AbortSignal): PostCreationJsonOptions => ({
      csrfToken: csrfTokenRef.current,
      expectedUserId: uid,
      signal,
      refreshSession: async () => refreshViewerSession(),
      onSessionRefreshed: (next: ViewerSession) => {
        csrfTokenRef.current = next.csrfToken ?? "";
        syncSession(next);
      },
    }),
    [refreshViewerSession, syncSession],
  );

  const freezePreClearDraftsOnly = useCallback(
    (uid: number | null, detectedClearEpoch: number) => {
      if (uid === null) return;
      const staleMap = new Map(unsyncedMapRef.current);
      let changed = false;
      for (const [k, d] of staleMap.entries()) {
        if (
          (d.syncState === "saving" || d.syncState === "pending") &&
          (d.enqueuedClearEpoch !== detectedClearEpoch ||
            (d.dispatchedClearEpoch !== null &&
              d.dispatchedClearEpoch !== undefined &&
              d.dispatchedClearEpoch !== detectedClearEpoch))
        ) {
          changed = true;
          staleMap.set(k, {
            ...d,
            syncState: "failed",
            staleClearEpoch: true,
            errorMessage:
              "历史记录已在其他窗口清空，如需保留此草稿请点击重试同步。",
          });
        }
      }
      if (changed) {
        commitUnsyncedMap(uid, staleMap);
      }
    },
    [commitUnsyncedMap],
  );

  const applyIncrementalStateResponse = useCallback(
    (
      resp: Awaited<ReturnType<typeof fetchRandomSparkState>>,
      options: { readonly isDeltaOnlyLimitZero: boolean },
    ): "applied" | "ignored" | "stale_head" => {
      if (pendingClearAllRef.current) {
        return "ignored";
      }
      const prevEpoch = clearEpochRef.current;
      if (prevEpoch !== null && resp.clearEpoch < prevEpoch) {
        // 拒绝早于当前已确认清空代次的迟到翻页/刷新响应，防止旧记录复活与水位回退
        return "ignored";
      }

      const sameEpoch = prevEpoch === resp.clearEpoch && !resp.reset;
      if (sameEpoch) {
        // 同代次严格单调水位屏障：拒绝晚到的旧快照响应覆盖已消费的删除墓碑或较新版本
        let isOlderSnapshot = false;
        try {
          if (
            BigInt(resp.headSortTs) < BigInt(consumedHeadSortTsRef.current)
          ) {
            isOlderSnapshot = true;
          }
        } catch {
          isOlderSnapshot = resp.listRevision < listRevisionRef.current;
        }
        if (isOlderSnapshot) {
          return "stale_head";
        }
      }

      if (prevEpoch !== null && resp.clearEpoch > prevEpoch) {
        freezePreClearDraftsOnly(activeUserIdRef.current, resp.clearEpoch);
      }

      clearEpochRef.current = resp.clearEpoch;
      listRevisionRef.current = sameEpoch
        ? Math.max(listRevisionRef.current, resp.listRevision)
        : resp.listRevision;
      if (sameEpoch) {
        try {
          if (
            BigInt(resp.headSortTs) >= BigInt(consumedHeadSortTsRef.current)
          ) {
            consumedHeadSortTsRef.current = resp.headSortTs;
          }
        } catch {
          consumedHeadSortTsRef.current = resp.headSortTs;
        }
      } else {
        consumedHeadSortTsRef.current = resp.headSortTs;
      }

      setTotalCount(resp.totalCount);
      if (resp.customTags !== undefined) {
        confirmedServerTagsRef.current = resp.customTags;
        const overlaid = reconcileTagPoolWithPendingOps(resp.customTags);
        customTagPoolRef.current = overlaid;
        setCustomTagPool(overlaid);
      }

      if (resp.reset || (prevEpoch !== null && resp.clearEpoch > prevEpoch)) {
        const filtered = resp.items.filter(
          (it) => !locallyDeletedKeysRef.current.has(it.entryKey),
        );
        serverHistoryRef.current = filtered;
        setServerHistory(filtered);
        nextCursorRef.current = resp.nextCursor;
        setNextCursor(resp.nextCursor);
        for (const it of filtered) {
          lastSavedFingerprintByKeyRef.current.set(
            it.entryKey,
            computeSparkRecordFingerprint(normalizeSparkRecordFields(it)),
          );
        }
        return "applied";
      }

      const deletedDeltaKeys = new Set<string>();
      const upsertedDeltas: SparkRecordDto[] = [];
      for (const d of resp.deltaItems) {
        if (d.isDeleted) {
          deletedDeltaKeys.add(d.entryKey);
        } else if (!locallyDeletedKeysRef.current.has(d.entryKey)) {
          const { isDeleted: _omit, ...dto } = d;
          void _omit;
          upsertedDeltas.push(dto);
        }
      }
      const upsertedKeySet = new Set(upsertedDeltas.map((d) => d.entryKey));

      const retained = serverHistoryRef.current.filter(
        (it) =>
          !deletedDeltaKeys.has(it.entryKey) &&
          !upsertedKeySet.has(it.entryKey) &&
          !locallyDeletedKeysRef.current.has(it.entryKey),
      );
      const mergedTop = [...upsertedDeltas, ...retained];
      const existingSet = new Set(mergedTop.map((i) => i.entryKey));
      const appendedDownward = resp.items.filter(
        (it) =>
          !existingSet.has(it.entryKey) &&
          !deletedDeltaKeys.has(it.entryKey) &&
          !locallyDeletedKeysRef.current.has(it.entryKey),
      );
      const nextList = [...mergedTop, ...appendedDownward];
      serverHistoryRef.current = nextList;
      setServerHistory(nextList);

      for (const it of [...upsertedDeltas, ...appendedDownward]) {
        lastSavedFingerprintByKeyRef.current.set(
          it.entryKey,
          computeSparkRecordFingerprint(normalizeSparkRecordFields(it)),
        );
      }

      if (!options.isDeltaOnlyLimitZero) {
        nextCursorRef.current = resp.nextCursor;
        setNextCursor(resp.nextCursor);
      } else if (resp.totalCount <= nextList.length) {
        nextCursorRef.current = null;
        setNextCursor(null);
      }
      return "applied";
    },
    [freezePreClearDraftsOnly, reconcileTagPoolWithPendingOps],
  );

  const pullTopDeltas = useCallback(
    async (
      uid: number,
      gen: number,
      options?: { readonly notifyOnError?: boolean },
    ) => {
      if (clearEpochRef.current === null || !isCurrentAccount(gen, uid)) {
        return;
      }
      const readGen = listReadGenRef.current;
      await enqueueSerializedListRead(async () => {
        if (
          clearEpochRef.current === null ||
          !isCurrentAccount(gen, uid) ||
          readGen !== listReadGenRef.current
        ) {
          return;
        }
        const readCtrl = new AbortController();
        readAbortRef.current = readCtrl;
        activeReadAbortsRef.current.add(readCtrl);
        try {
          const resp = await fetchAllRandomSparkDeltas(
            {
              expectedUserId: uid,
              limit: 0,
              knownClearEpoch: clearEpochRef.current,
              knownHeadTs: consumedHeadSortTsRef.current,
            },
            readCtrl.signal,
          );
          if (
            !isCurrentAccount(gen, uid) ||
            readGen !== listReadGenRef.current ||
            readCtrl.signal.aborted
          ) {
            return;
          }
          setHistoryLoadError(null);
          applyIncrementalStateResponse(resp, {
            isDeltaOnlyLimitZero: !resp.reset,
          });
        } catch (err) {
          if (
            isAbortLike(err, readCtrl.signal) ||
            !isCurrentAccount(gen, uid)
          ) {
            return;
          }
          if (
            err instanceof CreationApiError &&
            (err.status === 401 ||
              (err.status === 409 && err.code === "account_mismatch"))
          ) {
            void refreshViewerSession();
            return;
          }
          if (options?.notifyOnError) {
            showToast({
              tone: "error",
              text: isCreationServiceUnavailable(err)
                ? "研究创作同步服务维护中，请稍后重试。"
                : err instanceof Error && err.message
                  ? err.message
                  : "同步刷新失败，请稍后重试。",
            });
          }
        } finally {
          activeReadAbortsRef.current.delete(readCtrl);
          if (readAbortRef.current === readCtrl) {
            readAbortRef.current = null;
          }
        }
      });
    },
    [
      applyIncrementalStateResponse,
      enqueueSerializedListRead,
      isCurrentAccount,
      refreshViewerSession,
      showToast,
    ],
  );

  const resyncFullFirstPage = useCallback(
    async (uid: number, gen: number) => {
      if (!isCurrentAccount(gen, uid)) return;
      const readGen = listReadGenRef.current;
      await enqueueSerializedListRead(async () => {
        if (!isCurrentAccount(gen, uid) || readGen !== listReadGenRef.current) {
          return;
        }
        const readCtrl = new AbortController();
        readAbortRef.current = readCtrl;
        activeReadAbortsRef.current.add(readCtrl);
        try {
          const resp = await fetchRandomSparkState(
            {
              expectedUserId: uid,
              limit: PAGE_SIZE,
            },
            readCtrl.signal,
          );
          if (
            !isCurrentAccount(gen, uid) ||
            readGen !== listReadGenRef.current ||
            readCtrl.signal.aborted
          ) {
            return;
          }
          setHistoryLoadError(null);
          applyIncrementalStateResponse(
            { ...resp, reset: true },
            { isDeltaOnlyLimitZero: false },
          );
        } catch (err) {
          if (
            isAbortLike(err, readCtrl.signal) ||
            !isCurrentAccount(gen, uid)
          ) {
            return;
          }
          if (
            err instanceof CreationApiError &&
            (err.status === 401 ||
              (err.status === 409 && err.code === "account_mismatch"))
          ) {
            void refreshViewerSession();
            return;
          }
          setHistoryLoadError(
            isCreationServiceUnavailable(err)
              ? "研究创作同步服务维护中，恢复后点击重试即可加载最新记录。"
              : err instanceof Error && err.message
                ? err.message
                : "账号历史记录同步失败，请点击重试。",
          );
        } finally {
          activeReadAbortsRef.current.delete(readCtrl);
          if (readAbortRef.current === readCtrl) {
            readAbortRef.current = null;
          }
        }
      });
    },
    [
      applyIncrementalStateResponse,
      enqueueSerializedListRead,
      isCurrentAccount,
      refreshViewerSession,
    ],
  );

  const freezePreClearDraftsAndResetState = useCallback(
    (uid: number, detectedClearEpoch: number) => {
      invalidateInFlightListReads();
      clearEpochRef.current = detectedClearEpoch;
      consumedHeadSortTsRef.current = "0";
      serverHistoryRef.current = [];
      setServerHistory([]);
      nextCursorRef.current = null;
      setNextCursor(null);
      setTotalCount(0);
      freezePreClearDraftsOnly(uid, detectedClearEpoch);
    },
    [freezePreClearDraftsOnly, invalidateInFlightListReads],
  );

  const runSerialSyncQueue = useCallback(
    async (uid: number, gen: number) => {
      if (!isCurrentAccount(gen, uid) || clearEpochRef.current === null) {
        return;
      }
      if (syncLoopRunningRef.current) {
        syncLoopNeedsRerunRef.current = true;
        return;
      }

      syncLoopRunningRef.current = true;
      let needsTopDeltaPull = false;
      let needsFullResetFetch = false;

      try {
        do {
          syncLoopNeedsRerunRef.current = false;
          let skipClaimedDrainThisPass = false;
          let skipTagOpsThisPass = false;

          while (isCurrentAccount(gen, uid) && clearEpochRef.current !== null) {
            const signal = syncAbortRef.current?.signal;
            const csrfOpts = buildCsrfOptions(uid, signal);

            // 1. 全量清空优先（仅在服务端确认成功后才清理持久化未同步草稿，失败完整回滚快照）
            if (pendingClearAllRef.current) {
              invalidateInFlightListReads();
              try {
                const resp = await clearAllRandomSparkRecords(
                  { expectedUserId: uid },
                  csrfOpts,
                );
                if (!isCurrentAccount(gen, uid)) return;
                invalidateInFlightListReads();
                const cutoffSeq = clearedUpToEditSeqRef.current;
                clearAllSnapshotRef.current = null;
                pendingClearAllRef.current = false;
                pendingDeleteKeysRef.current.clear();
                locallyDeletedKeysRef.current.clear();
                deletedAtEditSeqRef.current.clear();
                pendingDeleteSnapshotsRef.current.clear();
                clearEpochRef.current = resp.clearEpoch;
                listRevisionRef.current = resp.listRevision;
                consumedHeadSortTsRef.current = resp.headSortTs;
                serverHistoryRef.current = [];
                setServerHistory([]);
                nextCursorRef.current = null;
                setNextCursor(null);
                setTotalCount(0);

                // 服务端确认清空成功：移除此前认领队列中未合并的访客历史条目，仅保留自定义标签
                clearItemsFromClaimedBatchesKeepingTags(uid);

                // 仅保留确认清空之后用户新抽取/新微调的草稿，并绑定至新清空代次避免误冻结
                const postClearMap = new Map<string, PersistedUnsyncedDraft>();
                for (const [k, d] of unsyncedMapRef.current.entries()) {
                  if (d.localEditSeq > cutoffSeq) {
                    postClearMap.set(k, {
                      ...d,
                      createdWhileEpochUnknown: false,
                      enqueuedClearEpoch:
                        d.enqueuedClearEpoch ?? resp.clearEpoch,
                    });
                  }
                }
                commitUnsyncedMap(uid, postClearMap);
              } catch (err) {
                if (isAbortLike(err, signal) || !isCurrentAccount(gen, uid)) {
                  return;
                }
                const snap = clearAllSnapshotRef.current;
                const cutoffSeq = clearedUpToEditSeqRef.current;
                clearAllSnapshotRef.current = null;
                pendingClearAllRef.current = false;
                clearedUpToEditSeqRef.current = -1;

                if (snap) {
                  if (snap.claimedBatches.length > 0) {
                    writeClaimedBatchesForUser(uid, snap.claimedBatches);
                  }
                  pendingDeleteKeysRef.current = new Set(
                    snap.pendingDeleteKeys,
                  );
                  locallyDeletedKeysRef.current = new Set(
                    snap.locallyDeletedKeys,
                  );
                  deletedAtEditSeqRef.current = new Map(snap.deletedAtEditSeq);
                  pendingDeleteSnapshotsRef.current = new Map(
                    snap.pendingDeleteSnapshots,
                  );
                  serverHistoryRef.current = snap.serverHistory;
                  setServerHistory(snap.serverHistory);
                  nextCursorRef.current = snap.nextCursor;
                  setNextCursor(snap.nextCursor);
                  setTotalCount(snap.totalCount);

                  const restoredDrafts = new Map<
                    string,
                    PersistedUnsyncedDraft
                  >();
                  for (const [k, d] of snap.unsyncedDrafts.entries()) {
                    restoredDrafts.set(
                      k,
                      d.syncState === "saving"
                        ? {
                            ...d,
                            syncState: "failed",
                            errorMessage:
                              d.errorMessage || "同步未完成，可点击重试同步。",
                          }
                        : d,
                    );
                  }
                  for (const [k, d] of unsyncedMapRef.current.entries()) {
                    if (d.localEditSeq > cutoffSeq) {
                      restoredDrafts.set(k, {
                        ...d,
                        enqueuedClearEpoch:
                          d.enqueuedClearEpoch ?? clearEpochRef.current,
                      });
                    }
                  }
                  commitUnsyncedMap(uid, restoredDrafts);
                } else {
                  needsFullResetFetch = true;
                }

                if (
                  err instanceof CreationApiError &&
                  (err.status === 401 ||
                    (err.status === 409 && err.code === "account_mismatch"))
                ) {
                  void refreshViewerSession();
                } else {
                  showToast({
                    tone: "error",
                    text:
                      err instanceof Error && err.message
                        ? err.message
                        : "清空历史记录失败，请稍后重试。",
                  });
                }
                break;
              }
              continue;
            }

            // 2. 单条删除（失败时精确回滚乐观移除的记录、计数与草稿）
            const firstDelKey = pendingDeleteKeysRef.current
              .values()
              .next().value as string | undefined;
            if (firstDelKey) {
              try {
                const resp = await deleteRandomSparkRecord(
                  { expectedUserId: uid, entryKey: firstDelKey },
                  csrfOpts,
                );
                if (!isCurrentAccount(gen, uid)) return;
                pendingDeleteKeysRef.current.delete(firstDelKey);
                pendingDeleteSnapshotsRef.current.delete(firstDelKey);
                if (pendingClearAllRef.current || clearEpochRef.current === null) {
                  continue;
                }
                const curEpoch = clearEpochRef.current;
                if (resp.clearEpoch < curEpoch) {
                  continue;
                }
                if (resp.clearEpoch > curEpoch) {
                  listRevisionRef.current = resp.listRevision;
                  freezePreClearDraftsAndResetState(uid, resp.clearEpoch);
                  needsFullResetFetch = true;
                } else {
                  listRevisionRef.current = Math.max(
                    listRevisionRef.current,
                    resp.listRevision,
                  );
                  if (resp.prevHeadSortTs === consumedHeadSortTsRef.current) {
                    consumedHeadSortTsRef.current = resp.headSortTs;
                  } else {
                    needsTopDeltaPull = true;
                  }
                  const nextSrv = serverHistoryRef.current.filter(
                    (it) => it.entryKey !== firstDelKey,
                  );
                  serverHistoryRef.current = nextSrv;
                  setServerHistory(nextSrv);
                  setTotalCount(
                    Math.max(
                      0,
                      resp.totalCount - pendingDeleteKeysRef.current.size,
                    ),
                  );
                  if (
                    nextSrv.length === 0 &&
                    resp.totalCount > 0 &&
                    nextCursorRef.current !== null
                  ) {
                    needsFullResetFetch = true;
                  }
                }
              } catch (err) {
                if (isAbortLike(err, signal) || !isCurrentAccount(gen, uid)) {
                  return;
                }
                // 单删失败时一次性回滚本轮全部未完成的待删项，杜绝后续排队删除项悬在内存假删状态
                const keysToRollback = Array.from(
                  new Set([
                    firstDelKey,
                    ...Array.from(pendingDeleteKeysRef.current),
                  ]),
                );
                pendingDeleteKeysRef.current.clear();

                if (!pendingClearAllRef.current) {
                  const restoredSrv = [...serverHistoryRef.current];
                  let restoredSrvCount = 0;
                  let restoredDraftMap: Map<
                    string,
                    PersistedUnsyncedDraft
                  > | null = null;

                  // 按原始快照索引升序回插，保持多条连删回滚后的原有顺序
                  const rollbackEntries = keysToRollback
                    .map((key) => {
                      locallyDeletedKeysRef.current.delete(key);
                      deletedAtEditSeqRef.current.delete(key);
                      const snap = pendingDeleteSnapshotsRef.current.get(key);
                      pendingDeleteSnapshotsRef.current.delete(key);
                      return { key, snap };
                    })
                    .sort(
                      (a, b) =>
                        (a.snap?.serverIndex ?? 0) - (b.snap?.serverIndex ?? 0),
                    );

                  for (const { key, snap } of rollbackEntries) {
                    if (!snap) continue;
                    const sameDeleteEpoch =
                      snap.epochAtDelete !== null &&
                      snap.epochAtDelete === clearEpochRef.current;

                    if (sameDeleteEpoch) {
                      if (
                        snap.headSortTsAtDelete ===
                        consumedHeadSortTsRef.current
                      ) {
                        if (
                          snap.serverItem &&
                          !restoredSrv.some((it) => it.entryKey === key)
                        ) {
                          const insertAt = Math.min(
                            Math.max(0, snap.serverIndex),
                            restoredSrv.length,
                          );
                          restoredSrv.splice(insertAt, 0, snap.serverItem);
                          restoredSrvCount += 1;
                        }
                      } else if (snap.serverItem) {
                        // 删除在途期间并发刷新已推进同代次水位：重拉权威首屏，避免直接插回已被墓碑删除的旧 DTO
                        needsFullResetFetch = true;
                      }

                      if (
                        snap.unsyncedDraft &&
                        !unsyncedMapRef.current.has(key)
                      ) {
                        if (!restoredDraftMap) {
                          restoredDraftMap = new Map(unsyncedMapRef.current);
                        }
                        restoredDraftMap.set(
                          key,
                          snap.unsyncedDraft.syncState === "saving"
                            ? {
                                ...snap.unsyncedDraft,
                                syncState: "failed",
                                errorMessage:
                                  snap.unsyncedDraft.errorMessage ||
                                  "删除未完成，草稿已保留在本地。",
                              }
                            : snap.unsyncedDraft,
                        );
                      }
                    } else if (
                      clearEpochRef.current !== null &&
                      snap.unsyncedDraft &&
                      !unsyncedMapRef.current.has(key)
                    ) {
                      // 跨端清空已推进 clearEpoch：绝不插回旧代次云端记录，未同步草稿仅以冻结状态保留供确认
                      if (!restoredDraftMap) {
                        restoredDraftMap = new Map(unsyncedMapRef.current);
                      }
                      restoredDraftMap.set(key, {
                        ...snap.unsyncedDraft,
                        baseRev: 0,
                        syncState: "failed",
                        staleClearEpoch: true,
                        errorMessage:
                          "历史记录已在其他窗口清空，如需保留此草稿请点击重试同步。",
                      });
                    }
                  }

                  if (restoredSrvCount > 0) {
                    serverHistoryRef.current = restoredSrv;
                    setServerHistory(restoredSrv);
                    setTotalCount((prev) =>
                      Math.max(prev + restoredSrvCount, restoredSrv.length),
                    );
                  }
                  if (restoredDraftMap) {
                    commitUnsyncedMap(uid, restoredDraftMap);
                  }
                } else {
                  for (const key of keysToRollback) {
                    locallyDeletedKeysRef.current.delete(key);
                    deletedAtEditSeqRef.current.delete(key);
                    pendingDeleteSnapshotsRef.current.delete(key);
                  }
                }

                if (
                  err instanceof CreationApiError &&
                  (err.status === 401 ||
                    (err.status === 409 && err.code === "account_mismatch"))
                ) {
                  void refreshViewerSession();
                } else {
                  showToast({
                    tone: "error",
                    text:
                      err instanceof Error && err.message
                        ? err.message
                        : "删除记录失败，已恢复原记录。",
                  });
                }
                break;
              }
              continue;
            }

            // 3. 访客认领批次分片合并
            if (
              !skipClaimedDrainThisPass &&
              readClaimedBatchesForUser(uid).length > 0
            ) {
              const initHead = consumedHeadSortTsRef.current;
              try {
                const drainRes = await drainClaimedGuestBatchesForUser({
                  userId: uid,
                  currentClearEpoch: clearEpochRef.current,
                  initialHeadSortTs: initHead,
                  csrfOptions: csrfOpts,
                  shouldPersist: () =>
                    !signal?.aborted && isCurrentAccount(gen, uid),
                  shouldStopItems: () => pendingClearAllRef.current,
                  isEntryDeleted: (k) => locallyDeletedKeysRef.current.has(k),
                  onIsolateItems: (
                    entries: readonly IsolatedGuestDraftEntry[],
                    isolateClearEpoch: number,
                  ) => {
                    if (signal?.aborted || !isCurrentAccount(gen, uid)) {
                      return false;
                    }
                    const nextMap = applyIsolatedGuestDraftEntries({
                      currentMap: unsyncedMapRef.current,
                      entries,
                      nextLocalEditSeq: () => {
                        localEditSeqRef.current += 1;
                        return localEditSeqRef.current;
                      },
                      activeClearEpoch: isolateClearEpoch,
                      skipEntryKey: (k) =>
                        locallyDeletedKeysRef.current.has(k),
                    });
                    return commitUnsyncedMap(uid, nextMap);
                  },
                });
                if (!isCurrentAccount(gen, uid)) return;

                if (drainRes.latestCustomTags !== null) {
                  confirmedServerTagsRef.current = drainRes.latestCustomTags;
                  const overlaid = reconcileTagPoolWithPendingOps(
                    drainRes.latestCustomTags,
                  );
                  customTagPoolRef.current = overlaid;
                  setCustomTagPool(overlaid);
                }
                if (drainRes.overflowCustomTags.length > 0) {
                  showToast({
                    tone: "info",
                    text: `常用自定义标签已达 200 个上限，${drainRes.overflowCustomTags.length} 个溢出标签未并入云端。`,
                  });
                }

                if (
                  pendingClearAllRef.current ||
                  clearEpochRef.current === null
                ) {
                  continue;
                }

                const curEpochAfterDrain = clearEpochRef.current;
                if (drainRes.latestClearEpoch < curEpochAfterDrain) {
                  // 并发读路径已推进到更新的 clearEpoch：绝不回退代次或水位，将迟到旧代次条目转入冻结草稿待用户确认
                  if (drainRes.appliedItems.length > 0) {
                    const lateEntries: IsolatedGuestDraftEntry[] =
                      drainRes.appliedItems.map((it) => ({
                        item: {
                          entryKey: it.entryKey,
                          promptText: it.promptText,
                          sparkText: it.sparkText,
                          isVerbatim: it.isVerbatim,
                          tags: it.tags,
                          sourceMeta: it.sourceMeta,
                          updatedAt: it.updatedAt,
                        },
                        staleClearEpoch: true,
                        errorMessage:
                          "合并期间历史曾被清空，如需保留请点击重试同步。",
                      }));
                    const frozenMap = applyIsolatedGuestDraftEntries({
                      currentMap: unsyncedMapRef.current,
                      entries: lateEntries,
                      nextLocalEditSeq: () => {
                        localEditSeqRef.current += 1;
                        return localEditSeqRef.current;
                      },
                      activeClearEpoch: curEpochAfterDrain,
                      skipEntryKey: (k) =>
                        locallyDeletedKeysRef.current.has(k),
                    });
                    commitUnsyncedMap(uid, frozenMap);
                  }
                } else if (drainRes.latestClearEpoch > curEpochAfterDrain) {
                  freezePreClearDraftsAndResetState(
                    uid,
                    drainRes.latestClearEpoch,
                  );
                  needsFullResetFetch = true;
                } else {
                  let isDrainOlderThanConsumed = false;
                  if (drainRes.latestHeadSortTs !== null) {
                    try {
                      isDrainOlderThanConsumed =
                        BigInt(drainRes.latestHeadSortTs) <
                        BigInt(consumedHeadSortTsRef.current);
                    } catch {
                      isDrainOlderThanConsumed = false;
                    }
                  }
                  if (drainRes.latestListRevision !== null) {
                    listRevisionRef.current = Math.max(
                      listRevisionRef.current,
                      drainRes.latestListRevision,
                    );
                  }
                  if (
                    !isDrainOlderThanConsumed &&
                    drainRes.latestTotalCount !== null
                  ) {
                    setTotalCount(
                      Math.max(
                        0,
                        drainRes.latestTotalCount -
                          pendingDeleteKeysRef.current.size,
                      ),
                    );
                  }
                  if (drainRes.latestHeadSortTs !== null) {
                    if (drainRes.allStepsContiguousFromHead(initHead)) {
                      try {
                        if (
                          BigInt(drainRes.latestHeadSortTs) >=
                          BigInt(consumedHeadSortTsRef.current)
                        ) {
                          consumedHeadSortTsRef.current =
                            drainRes.latestHeadSortTs;
                        }
                      } catch {
                        consumedHeadSortTsRef.current =
                          drainRes.latestHeadSortTs;
                      }
                    } else if (!isDrainOlderThanConsumed) {
                      needsTopDeltaPull = true;
                    }
                  }
                  if (drainRes.appliedItems.length > 0) {
                    const newestFirst = [...drainRes.appliedItems]
                      .reverse()
                      .filter(
                        (it) => !locallyDeletedKeysRef.current.has(it.entryKey),
                      );
                    if (!isDrainOlderThanConsumed && newestFirst.length > 0) {
                      const appliedKeys = new Set(
                        newestFirst.map((i) => i.entryKey),
                      );
                      const merged = [
                        ...newestFirst,
                        ...serverHistoryRef.current.filter(
                          (i) => !appliedKeys.has(i.entryKey),
                        ),
                      ];
                      serverHistoryRef.current = merged;
                      setServerHistory(merged);
                    }
                    for (const it of newestFirst) {
                      lastSavedFingerprintByKeyRef.current.set(
                        it.entryKey,
                        computeSparkRecordFingerprint(
                          normalizeSparkRecordFields(it),
                        ),
                      );
                      // 衔接访客原地转登录时仍在当前编辑器中继续微调的记录基准版本，消除假冲突
                      if (
                        currentEntryKeyRef.current === it.entryKey &&
                        (editorPinnedBaseRevRef.current === null ||
                          editorPinnedBaseRevRef.current === 0)
                      ) {
                        editorPinnedBaseRevRef.current = it.recordRev;
                        if (editChainIdRef.current) {
                          confirmedRevByChainRef.current.set(
                            editChainIdRef.current,
                            it.recordRev,
                          );
                        }
                      }
                      const queuedSameKey = unsyncedMapRef.current.get(
                        it.entryKey,
                      );
                      if (queuedSameKey && queuedSameKey.baseRev === 0) {
                        confirmedRevByChainRef.current.set(
                          queuedSameKey.editChainId,
                          it.recordRev,
                        );
                      }
                    }
                  }
                }
              } catch (err) {
                if (isAbortLike(err, signal) || !isCurrentAccount(gen, uid)) {
                  return;
                }
                if (
                  err instanceof CreationApiError &&
                  (err.status === 401 ||
                    (err.status === 409 && err.code === "account_mismatch"))
                ) {
                  void refreshViewerSession();
                  break;
                }
                skipClaimedDrainThisPass = true;
                showToast({
                  tone: "error",
                  text:
                    err instanceof Error && err.message
                      ? err.message
                      : "访客记录合并暂未完成，稍后将自动重试。",
                });
              }
              continue;
            }

            // 4. 自定义标签池增删（瞬态失败保留在队列中待重试，确定性 400 回滚至已确认云端标签池）
            const nextTagOp = !skipTagOpsThisPass
              ? pendingTagOpsRef.current[0]
              : undefined;
            if (nextTagOp) {
              try {
                const resp = await mutateRandomSparkCustomTag(
                  {
                    expectedUserId: uid,
                    action: nextTagOp.action,
                    tag: nextTagOp.tag,
                  },
                  csrfOpts,
                );
                if (!isCurrentAccount(gen, uid)) return;
                if (pendingTagOpsRef.current[0] === nextTagOp) {
                  pendingTagOpsRef.current.shift();
                }
                confirmedServerTagsRef.current = resp.customTags;
                const reconciled = reconcileTagPoolWithPendingOps(
                  resp.customTags,
                );
                customTagPoolRef.current = reconciled;
                setCustomTagPool(reconciled);
              } catch (err) {
                if (isAbortLike(err, signal) || !isCurrentAccount(gen, uid)) {
                  return;
                }
                if (
                  err instanceof CreationApiError &&
                  (err.status === 401 ||
                    (err.status === 409 && err.code === "account_mismatch"))
                ) {
                  void refreshViewerSession();
                  break;
                }
                if (err instanceof CreationApiError && err.status === 400) {
                  if (pendingTagOpsRef.current[0] === nextTagOp) {
                    pendingTagOpsRef.current.shift();
                  }
                  const rolledBack = reconcileTagPoolWithPendingOps(
                    confirmedServerTagsRef.current,
                  );
                  customTagPoolRef.current = rolledBack;
                  setCustomTagPool(rolledBack);
                  showToast({
                    tone: err.code === "tag_limit_reached" ? "info" : "error",
                    text: err.message || "自定义标签不符合保存条件。",
                  });
                  continue;
                }
                skipTagOpsThisPass = true;
                showToast({
                  tone: "error",
                  text:
                    err instanceof Error && err.message
                      ? `${err.message}（点击「同步刷新」可重试）`
                      : "自定义标签同步暂未完成，点击「同步刷新」可重试。",
                });
              }
              continue;
            }

            // 5. 待保存记录草稿（按 localEditSeq 从早到晚串行提交）
            const pendingDrafts = Array.from(unsyncedMapRef.current.values())
              .filter(
                (d) =>
                  d.syncState === "pending" &&
                  !locallyDeletedKeysRef.current.has(d.entryKey),
              )
              .sort((a, b) => a.localEditSeq - b.localEditSeq);

            if (pendingDrafts.length === 0) {
              break;
            }

            const draft = pendingDrafts[0];
            const epochForSend = clearEpochRef.current;
            if (
              draft.enqueuedClearEpoch !== undefined &&
              draft.enqueuedClearEpoch !== null &&
              draft.enqueuedClearEpoch !== epochForSend
            ) {
              const staleEpochDraftMap = new Map(unsyncedMapRef.current);
              staleEpochDraftMap.set(draft.entryKey, {
                ...draft,
                syncState: "failed",
                staleClearEpoch: true,
                errorMessage:
                  "历史记录已在其他窗口清空，如需保留此草稿请点击重试同步。",
              });
              commitUnsyncedMap(uid, staleEpochDraftMap);
              continue;
            }
            const effectiveBaseRev =
              confirmedRevByChainRef.current.get(draft.editChainId) ??
              draft.baseRev;
            const normFields = normalizeSparkRecordFields(draft);
            if (codePointLength(normFields.promptText) > MAX_PROMPT_SAVE_CHARS) {
              const tooLongMap = new Map(unsyncedMapRef.current);
              tooLongMap.set(draft.entryKey, {
                ...draft,
                baseRev: effectiveBaseRev,
                syncState: "failed",
                errorMessage: `提示词超出 ${MAX_PROMPT_SAVE_CHARS} 字符同步上限，请精简后再试。`,
              });
              commitUnsyncedMap(uid, tooLongMap);
              showToast({
                tone: "error",
                text: `提示词超出 ${MAX_PROMPT_SAVE_CHARS} 字符同步上限，已保留在本地。`,
              });
              continue;
            }
            const sentFp = computeSparkRecordFingerprint(normFields);

            const wireBytes = measureSavePayloadBytes({
              expectedUserId: uid,
              clearEpoch: epochForSend,
              items: [
                {
                  entryKey: draft.entryKey,
                  baseRev: effectiveBaseRev,
                  ...normFields,
                },
              ],
            });
            if (wireBytes > SINGLE_REQUEST_HARD_MAX_BYTES) {
              const overMap = new Map(unsyncedMapRef.current);
              overMap.set(draft.entryKey, {
                ...draft,
                baseRev: effectiveBaseRev,
                syncState: "failed",
                errorMessage:
                  "单条灵感文本体积超出 48 KB 同步上限，已保留在本地供复制使用。",
              });
              commitUnsyncedMap(uid, overMap);
              showToast({
                tone: "error",
                text: "单条灵感文本超出 48 KB 同步上限，已保留在本地。",
              });
              continue;
            }

            const prevSentFingerprints = [...(draft.sentFingerprints ?? [])];
            const revBoundFp = `${effectiveBaseRev + 1}:${sentFp}`;
            const nextFingerprints = Array.from(
              new Set([...prevSentFingerprints, revBoundFp]),
            ).slice(-8);

            const clearSeqAtSend = localClearSeqRef.current;
            const savingDraft: PersistedUnsyncedDraft = {
              ...draft,
              baseRev: effectiveBaseRev,
              syncState: "saving",
              dispatchedClearEpoch: epochForSend,
              sentFingerprints: nextFingerprints,
            };
            const savingMap = new Map(unsyncedMapRef.current);
            savingMap.set(draft.entryKey, savingDraft);
            commitUnsyncedMap(uid, savingMap);

            try {
              const resp = await saveRandomSparkRecords(
                {
                  expectedUserId: uid,
                  clearEpoch: epochForSend,
                  items: [
                    {
                      entryKey: draft.entryKey,
                      baseRev: effectiveBaseRev,
                      ...normFields,
                    },
                  ],
                },
                csrfOpts,
              );
              if (!isCurrentAccount(gen, uid)) return;

              const wasLocallyCleared =
                pendingClearAllRef.current ||
                localClearSeqRef.current !== clearSeqAtSend ||
                draft.localEditSeq <= clearedUpToEditSeqRef.current;
              const deletedSeq = deletedAtEditSeqRef.current.get(
                draft.entryKey,
              );
              const wasLocallyDeleted =
                locallyDeletedKeysRef.current.has(draft.entryKey) ||
                (deletedSeq !== undefined && deletedSeq >= draft.localEditSeq);

              if (wasLocallyCleared) {
                const resItemCleared = resp.results[0];
                if (
                  clearAllSnapshotRef.current &&
                  resItemCleared?.item &&
                  (resItemCleared.outcome === "applied" ||
                    resItemCleared.outcome === "unchanged")
                ) {
                  const snap = clearAllSnapshotRef.current;
                  const nextSnapDrafts = new Map(snap.unsyncedDrafts);
                  const savedItem = resItemCleared.item;
                  const snapDraft = nextSnapDrafts.get(draft.entryKey);
                  if (
                    snapDraft &&
                    snapDraft.localEditSeq > draft.localEditSeq
                  ) {
                    nextSnapDrafts.set(draft.entryKey, {
                      ...snapDraft,
                      baseRev:
                        snapDraft.editChainId === draft.editChainId
                          ? savedItem.recordRev
                          : snapDraft.baseRev,
                    });
                  } else {
                    nextSnapDrafts.delete(draft.entryKey);
                  }
                  const nextSnapSrv = [
                    savedItem,
                    ...snap.serverHistory.filter(
                      (it) => it.entryKey !== savedItem.entryKey,
                    ),
                  ];
                  clearAllSnapshotRef.current = {
                    ...snap,
                    unsyncedDrafts: nextSnapDrafts,
                    serverHistory: nextSnapSrv,
                    totalCount: Math.max(snap.totalCount, nextSnapSrv.length),
                  };
                }
                const cleanMap = new Map(unsyncedMapRef.current);
                const latestInMem = cleanMap.get(draft.entryKey);
                if (
                  latestInMem &&
                  latestInMem.localEditSeq <= clearedUpToEditSeqRef.current
                ) {
                  cleanMap.delete(draft.entryKey);
                  if (!pendingClearAllRef.current) {
                    commitUnsyncedMap(uid, cleanMap);
                  } else {
                    unsyncedMapRef.current = cleanMap;
                    setUnsyncedList(
                      Array.from(cleanMap.values()).sort(
                        (a, b) => b.localEditSeq - a.localEditSeq,
                      ),
                    );
                  }
                }
                break;
              }

              const curEpochAfterSave = clearEpochRef.current;
              if (
                curEpochAfterSave === null ||
                resp.clearEpoch < curEpochAfterSave
              ) {
                // 并发读路径已推进到更新的 clearEpoch：严格丢弃旧代次写响应，绝不回退代次或删除已冻结草稿
                if (!wasLocallyDeleted && curEpochAfterSave !== null) {
                  const staleKeepMap = new Map(unsyncedMapRef.current);
                  const latest = staleKeepMap.get(draft.entryKey);
                  if (
                    latest &&
                    (latest.enqueuedClearEpoch !== curEpochAfterSave ||
                      latest.localEditSeq === draft.localEditSeq)
                  ) {
                    staleKeepMap.set(draft.entryKey, {
                      ...latest,
                      baseRev: 0,
                      syncState: "failed",
                      staleClearEpoch: true,
                      errorMessage:
                        latest.errorMessage ||
                        "历史记录已在其他窗口清空，如需保留此草稿请点击重试同步。",
                    });
                    commitUnsyncedMap(uid, staleKeepMap);
                  }
                }
                continue;
              }

              if (resp.clearEpoch > curEpochAfterSave) {
                listRevisionRef.current = resp.listRevision;
                freezePreClearDraftsAndResetState(uid, resp.clearEpoch);
                needsFullResetFetch = true;
                break;
              }

              let isSaveOlderThanConsumed = false;
              try {
                isSaveOlderThanConsumed =
                  BigInt(resp.headSortTs) <
                  BigInt(consumedHeadSortTsRef.current);
              } catch {
                isSaveOlderThanConsumed = false;
              }

              listRevisionRef.current = Math.max(
                listRevisionRef.current,
                resp.listRevision,
              );
              if (resp.prevHeadSortTs === consumedHeadSortTsRef.current) {
                consumedHeadSortTsRef.current = resp.headSortTs;
              } else if (!isSaveOlderThanConsumed) {
                needsTopDeltaPull = true;
              }

              const resItem = resp.results[0];
              const afterMap = new Map(unsyncedMapRef.current);
              const latestLocal = afterMap.get(draft.entryKey);

              if (wasLocallyDeleted) {
                if (
                  resItem?.item &&
                  pendingDeleteSnapshotsRef.current.has(draft.entryKey)
                ) {
                  const prevSnap = pendingDeleteSnapshotsRef.current.get(
                    draft.entryKey,
                  )!;
                  const savedItem = resItem.item;
                  const nextSnapUnsynced =
                    prevSnap.unsyncedDraft &&
                    prevSnap.unsyncedDraft.localEditSeq > draft.localEditSeq
                      ? {
                          ...prevSnap.unsyncedDraft,
                          baseRev:
                            prevSnap.unsyncedDraft.editChainId ===
                            draft.editChainId
                              ? savedItem.recordRev
                              : prevSnap.unsyncedDraft.baseRev,
                        }
                      : null;
                  pendingDeleteSnapshotsRef.current.set(draft.entryKey, {
                    ...prevSnap,
                    serverItem: prevSnap.serverItem ?? savedItem,
                    serverIndex:
                      prevSnap.serverIndex >= 0 ? prevSnap.serverIndex : 0,
                    unsyncedDraft: nextSnapUnsynced,
                  });
                }
                if (
                  !latestLocal ||
                  latestLocal.localEditSeq <=
                    (deletedSeq ?? draft.localEditSeq)
                ) {
                  afterMap.delete(draft.entryKey);
                  commitUnsyncedMap(uid, afterMap);
                }
                continue;
              }

              if (!isSaveOlderThanConsumed) {
                setTotalCount(
                  Math.max(
                    0,
                    resp.totalCount - pendingDeleteKeysRef.current.size,
                  ),
                );
              }

              if (
                resItem &&
                (resItem.outcome === "applied" ||
                  resItem.outcome === "unchanged") &&
                resItem.item
              ) {
                const savedDto = resItem.item;
                const prevConfirmedRev =
                  confirmedRevByChainRef.current.get(draft.editChainId) ?? 0;
                const nextConfirmedRev = Math.max(
                  prevConfirmedRev,
                  savedDto.recordRev,
                );
                confirmedRevByChainRef.current.set(
                  draft.editChainId,
                  nextConfirmedRev,
                );
                if (editChainIdRef.current === draft.editChainId) {
                  editorPinnedBaseRevRef.current = nextConfirmedRev;
                }
                if (!isSaveOlderThanConsumed) {
                  lastSavedFingerprintByKeyRef.current.set(
                    draft.entryKey,
                    sentFp,
                  );

                  const nextSrv =
                    resItem.outcome === "applied"
                      ? [
                          savedDto,
                          ...serverHistoryRef.current.filter(
                            (it) => it.entryKey !== savedDto.entryKey,
                          ),
                        ]
                      : serverHistoryRef.current.some(
                            (it) => it.entryKey === savedDto.entryKey,
                          )
                        ? serverHistoryRef.current.map((it) =>
                            it.entryKey === savedDto.entryKey ? savedDto : it,
                          )
                        : [savedDto, ...serverHistoryRef.current];
                  serverHistoryRef.current = nextSrv;
                  setServerHistory(nextSrv);
                }

                if (
                  latestLocal &&
                  latestLocal.localEditSeq > draft.localEditSeq
                ) {
                  afterMap.set(draft.entryKey, {
                    ...latestLocal,
                    baseRev:
                      latestLocal.editChainId === draft.editChainId
                        ? nextConfirmedRev
                        : latestLocal.baseRev,
                    syncState: "pending",
                  });
                } else {
                  afterMap.delete(draft.entryKey);
                }
                commitUnsyncedMap(uid, afterMap);
                continue;
              }

              if (resItem && resItem.outcome === "conflict" && resItem.item) {
                const srvDto = resItem.item;
                const srvFp = computeSparkRecordFingerprint(
                  normalizeSparkRecordFields(srvDto),
                );
                const curDraft = latestLocal ?? savingDraft;
                const expectedOwnToken = `${srvDto.recordRev}:${srvFp}`;
                const isOwnTimedOutPredecessor = (
                  curDraft.sentFingerprints ?? []
                ).includes(expectedOwnToken);

                if (!isSaveOlderThanConsumed) {
                  const nextSrv = serverHistoryRef.current.some(
                    (it) => it.entryKey === srvDto.entryKey,
                  )
                    ? serverHistoryRef.current.map((it) =>
                        it.entryKey === srvDto.entryKey ? srvDto : it,
                      )
                    : [srvDto, ...serverHistoryRef.current];
                  serverHistoryRef.current = nextSrv;
                  setServerHistory(nextSrv);
                }

                if (isOwnTimedOutPredecessor) {
                  confirmedRevByChainRef.current.set(
                    curDraft.editChainId,
                    srvDto.recordRev,
                  );
                  if (editChainIdRef.current === curDraft.editChainId) {
                    editorPinnedBaseRevRef.current = srvDto.recordRev;
                  }
                  const curFp = computeSparkRecordFingerprint(
                    normalizeSparkRecordFields(curDraft),
                  );
                  if (curFp === srvFp) {
                    afterMap.delete(draft.entryKey);
                  } else {
                    afterMap.set(draft.entryKey, {
                      ...curDraft,
                      baseRev: srvDto.recordRev,
                      syncState: "pending",
                    });
                  }
                  commitUnsyncedMap(uid, afterMap);
                  continue;
                }

                afterMap.set(draft.entryKey, {
                  ...curDraft,
                  syncState: "conflict",
                  conflictServerItem: srvDto,
                  errorMessage:
                    "该记录已在其他设备修改，可另存为新记录或采用云端版本。",
                });
                commitUnsyncedMap(uid, afterMap);
                showToast({
                  tone: "info",
                  text: "检测到跨设备编辑冲突，已在历史列表保留本地草稿供选择。",
                });
                continue;
              }

              if (resItem && resItem.outcome === "deleted") {
                const nextSrv = serverHistoryRef.current.filter(
                  (it) => it.entryKey !== draft.entryKey,
                );
                serverHistoryRef.current = nextSrv;
                setServerHistory(nextSrv);

                const curDraft = latestLocal ?? savingDraft;
                afterMap.set(draft.entryKey, {
                  ...curDraft,
                  syncState: "failed",
                  staleClearEpoch: true,
                  remoteDeletedTombstone: true,
                  errorMessage:
                    "原记录已在其他窗口删除，点击重试同步可另存为新记录。",
                });
                commitUnsyncedMap(uid, afterMap);
                continue;
              }

              afterMap.delete(draft.entryKey);
              commitUnsyncedMap(uid, afterMap);
            } catch (err) {
              if (isAbortLike(err, signal) || !isCurrentAccount(gen, uid)) {
                return;
              }

              // 收到明确 HTTP 错误响应（如 429/400/503）表明服务端在落库前已确定性拒绝：
              // 移除本次候选指纹，防止其他设备恰好写入同内容时被误判为本端超时前序版本而绕过冲突提示
              const isDeterministicHttpRejection =
                err instanceof CreationApiError;
              const stripRejectedFp = (
                fps: readonly string[] | undefined,
              ): string[] =>
                isDeterministicHttpRejection
                  ? (fps ?? []).filter((f) => f !== revBoundFp)
                  : [...(fps ?? [])];

              const wasLocallyCleared =
                pendingClearAllRef.current ||
                localClearSeqRef.current !== clearSeqAtSend ||
                draft.localEditSeq <= clearedUpToEditSeqRef.current;
              const deletedSeq = deletedAtEditSeqRef.current.get(
                draft.entryKey,
              );
              const wasLocallyDeleted =
                locallyDeletedKeysRef.current.has(draft.entryKey) ||
                (deletedSeq !== undefined && deletedSeq >= draft.localEditSeq);

              const errMsg =
                err instanceof Error && err.message
                  ? err.message
                  : "同步失败，请点击重试同步。";

              if (wasLocallyCleared) {
                // 清空期间失败的在途保存：绝不重新写回已被用户清空的草稿；若回滚快照中已有同键较新草稿则保留较新草稿
                if (clearAllSnapshotRef.current?.unsyncedDrafts.has(draft.entryKey)) {
                  const snap = clearAllSnapshotRef.current;
                  const nextSnapDrafts = new Map(snap.unsyncedDrafts);
                  const snapDraft = nextSnapDrafts.get(draft.entryKey)!;
                  if (snapDraft.localEditSeq > draft.localEditSeq) {
                    nextSnapDrafts.set(draft.entryKey, {
                      ...snapDraft,
                      sentFingerprints: stripRejectedFp(
                        snapDraft.sentFingerprints,
                      ),
                    });
                  } else {
                    nextSnapDrafts.set(draft.entryKey, {
                      ...savingDraft,
                      sentFingerprints: stripRejectedFp(
                        savingDraft.sentFingerprints,
                      ),
                      syncState: "failed",
                      errorMessage: errMsg,
                    });
                  }
                  clearAllSnapshotRef.current = {
                    ...snap,
                    unsyncedDrafts: nextSnapDrafts,
                  };
                }
                const cleanMap = new Map(unsyncedMapRef.current);
                const latestInMem = cleanMap.get(draft.entryKey);
                if (
                  latestInMem &&
                  latestInMem.localEditSeq <= clearedUpToEditSeqRef.current
                ) {
                  cleanMap.delete(draft.entryKey);
                  if (!pendingClearAllRef.current) {
                    commitUnsyncedMap(uid, cleanMap);
                  } else {
                    unsyncedMapRef.current = cleanMap;
                    setUnsyncedList(
                      Array.from(cleanMap.values()).sort(
                        (a, b) => b.localEditSeq - a.localEditSeq,
                      ),
                    );
                  }
                }
                if (
                  err instanceof CreationApiError &&
                  (err.status === 401 ||
                    (err.status === 409 && err.code === "account_mismatch"))
                ) {
                  void refreshViewerSession();
                }
                break;
              }

              if (wasLocallyDeleted) {
                // 单删期间失败的在途保存：绝不将用户已删草稿重新写回 user-unsynced，且保留回滚快照中的较新第二稿
                if (pendingDeleteSnapshotsRef.current.has(draft.entryKey)) {
                  const prevSnap = pendingDeleteSnapshotsRef.current.get(
                    draft.entryKey,
                  )!;
                  if (prevSnap.unsyncedDraft !== null) {
                    if (
                      prevSnap.unsyncedDraft.localEditSeq > draft.localEditSeq
                    ) {
                      pendingDeleteSnapshotsRef.current.set(draft.entryKey, {
                        ...prevSnap,
                        unsyncedDraft: {
                          ...prevSnap.unsyncedDraft,
                          sentFingerprints: stripRejectedFp(
                            prevSnap.unsyncedDraft.sentFingerprints,
                          ),
                        },
                      });
                    } else {
                      pendingDeleteSnapshotsRef.current.set(draft.entryKey, {
                        ...prevSnap,
                        unsyncedDraft: {
                          ...savingDraft,
                          sentFingerprints: stripRejectedFp(
                            savingDraft.sentFingerprints,
                          ),
                          syncState: "failed",
                          errorMessage: errMsg,
                        },
                      });
                    }
                  }
                }
                const cleanMap = new Map(unsyncedMapRef.current);
                const latestInMem = cleanMap.get(draft.entryKey);
                if (
                  latestInMem &&
                  latestInMem.localEditSeq <= (deletedSeq ?? draft.localEditSeq)
                ) {
                  cleanMap.delete(draft.entryKey);
                  commitUnsyncedMap(uid, cleanMap);
                }
                if (
                  err instanceof CreationApiError &&
                  (err.status === 401 ||
                    (err.status === 409 && err.code === "account_mismatch"))
                ) {
                  void refreshViewerSession();
                  break;
                }
                continue;
              }

              if (
                err instanceof CreationApiError &&
                err.status === 409 &&
                err.code === "stale_clear_epoch"
              ) {
                const curKnown = clearEpochRef.current ?? 0;
                const nextEpoch = Math.max(
                  curKnown,
                  err.details?.clearEpoch ?? curKnown + 1,
                );
                if (err.details?.listRevision !== undefined) {
                  listRevisionRef.current = Math.max(
                    listRevisionRef.current,
                    err.details.listRevision,
                  );
                }
                const cleanFpMap = new Map(unsyncedMapRef.current);
                const latestBeforeFreeze = cleanFpMap.get(draft.entryKey);
                if (latestBeforeFreeze) {
                  cleanFpMap.set(draft.entryKey, {
                    ...latestBeforeFreeze,
                    sentFingerprints: stripRejectedFp(
                      latestBeforeFreeze.sentFingerprints,
                    ),
                  });
                  unsyncedMapRef.current = cleanFpMap;
                }
                freezePreClearDraftsAndResetState(uid, nextEpoch);
                needsFullResetFetch = true;
                showToast({
                  tone: "info",
                  text: "历史记录已在其他窗口清空，本地未同步草稿已保留供手动确认。",
                });
                break;
              }

              const failMap = new Map(unsyncedMapRef.current);
              const curDraft = failMap.get(draft.entryKey) ?? savingDraft;
              const hasNewerQueuedEdit =
                curDraft.localEditSeq > draft.localEditSeq;
              failMap.set(draft.entryKey, {
                ...curDraft,
                sentFingerprints: stripRejectedFp(curDraft.sentFingerprints),
                syncState: hasNewerQueuedEdit ? curDraft.syncState : "failed",
                ...(hasNewerQueuedEdit ? {} : { errorMessage: errMsg }),
              });
              commitUnsyncedMap(uid, failMap);

              if (
                err instanceof CreationApiError &&
                (err.status === 401 ||
                  (err.status === 409 && err.code === "account_mismatch"))
              ) {
                void refreshViewerSession();
              } else {
                showToast({
                  tone: "error",
                  text:
                    err instanceof Error && err.message
                      ? err.message
                      : "灵感记录同步未完成，可点击重试同步。",
                });
              }
              break;
            }
          }
        } while (syncLoopNeedsRerunRef.current && isCurrentAccount(gen, uid));
      } finally {
        syncLoopRunningRef.current = false;
      }

      if (needsFullResetFetch && isCurrentAccount(gen, uid)) {
        await resyncFullFirstPage(uid, gen);
      } else if (needsTopDeltaPull && isCurrentAccount(gen, uid)) {
        await pullTopDeltas(uid, gen);
      }
    },
    [
      buildCsrfOptions,
      commitUnsyncedMap,
      freezePreClearDraftsAndResetState,
      invalidateInFlightListReads,
      isCurrentAccount,
      pullTopDeltas,
      reconcileTagPoolWithPendingOps,
      refreshViewerSession,
      resyncFullFirstPage,
      showToast,
    ],
  );

  const loadAccountInitialState = useCallback(
    async (uid: number, gen: number) => {
      syncAbortRef.current?.abort();
      const ctrl = new AbortController();
      syncAbortRef.current = ctrl;

      setHistoryLoading(true);
      setHistoryLoadError(null);

      // 先认领访客未归属暂存，并将同账号当前内存草稿（如 503 维护 + 配额受限期间新建的内存稿）与磁盘草稿按 localEditSeq 合并
      claimGuestUnclaimedForUser(uid);
      const restoredDrafts = readUserUnsyncedDrafts(uid);
      const restoredMap = new Map<string, PersistedUnsyncedDraft>();
      let maxDiskSeq = 0;
      for (const d of restoredDrafts) {
        if (!locallyDeletedKeysRef.current.has(d.entryKey)) {
          restoredMap.set(d.entryKey, d);
        }
        if (d.localEditSeq > maxDiskSeq) {
          maxDiskSeq = d.localEditSeq;
        }
      }
      let maxSeq = Math.max(localEditSeqRef.current, maxDiskSeq);
      for (const memDraft of unsyncedMapRef.current.values()) {
        if (locallyDeletedKeysRef.current.has(memDraft.entryKey)) {
          continue;
        }
        const diskDraft = restoredMap.get(memDraft.entryKey);
        if (!diskDraft || memDraft.localEditSeq >= diskDraft.localEditSeq) {
          restoredMap.set(memDraft.entryKey, memDraft);
        }
        if (memDraft.localEditSeq > maxSeq) {
          maxSeq = memDraft.localEditSeq;
        }
      }
      const maxRestoredSeqBeforeFetch = maxDiskSeq;
      localEditSeqRef.current = maxSeq;
      if (!pendingClearAllRef.current) {
        unsyncedMapRef.current = restoredMap;
        setUnsyncedList(
          Array.from(restoredMap.values()).sort(
            (a, b) => b.localEditSeq - a.localEditSeq,
          ),
        );
      }

      try {
        const resp = await fetchRandomSparkState(
          { expectedUserId: uid, limit: PAGE_SIZE },
          ctrl.signal,
        );
        if (!isCurrentAccount(gen, uid) || ctrl.signal.aborted) {
          return;
        }

        clearEpochRef.current = resp.clearEpoch;
        listRevisionRef.current = resp.listRevision;
        consumedHeadSortTsRef.current = resp.headSortTs;
        if (!pendingClearAllRef.current) {
          const filteredInitial = resp.items.filter(
            (it) => !locallyDeletedKeysRef.current.has(it.entryKey),
          );
          serverHistoryRef.current = filteredInitial;
          setServerHistory(filteredInitial);
          nextCursorRef.current = resp.nextCursor;
          setNextCursor(resp.nextCursor);
          setTotalCount(
            Math.max(0, resp.totalCount - pendingDeleteKeysRef.current.size),
          );
        }
        const tags = resp.customTags ?? [];
        confirmedServerTagsRef.current = tags;
        const overlaid = reconcileTagPoolWithPendingOps(tags);
        customTagPoolRef.current = overlaid;
        setCustomTagPool(overlaid);
        setHistoryLoadError(null);

        for (const it of resp.items) {
          lastSavedFingerprintByKeyRef.current.set(
            it.entryKey,
            computeSparkRecordFingerprint(normalizeSparkRecordFields(it)),
          );
        }
        primeInspirationSeenKeys(
          sessionRef.current,
          resp.items.map((i) => i.sparkText),
        );

        // 合并持久化草稿与首屏请求期间仅保留在内存的新草稿（应对 Storage.setItem 配额异常场景）
        const epochChecked = readUserUnsyncedDrafts(uid, resp.clearEpoch);
        const checkedMap = new Map<string, PersistedUnsyncedDraft>();
        for (const d of epochChecked) {
          if (!locallyDeletedKeysRef.current.has(d.entryKey)) {
            checkedMap.set(d.entryKey, d);
          }
        }
        for (const memDraft of unsyncedMapRef.current.values()) {
          if (locallyDeletedKeysRef.current.has(memDraft.entryKey)) {
            continue;
          }
          const diskDraft = checkedMap.get(memDraft.entryKey);
          if (!diskDraft || memDraft.localEditSeq >= diskDraft.localEditSeq) {
            const createdDuringUnknownOrFetch =
              Boolean(memDraft.createdWhileEpochUnknown) ||
              memDraft.localEditSeq > maxRestoredSeqBeforeFetch;
            if (createdDuringUnknownOrFetch) {
              checkedMap.set(memDraft.entryKey, {
                ...memDraft,
                createdWhileEpochUnknown: false,
                enqueuedClearEpoch: pendingClearAllRef.current
                  ? null
                  : (memDraft.enqueuedClearEpoch ?? resp.clearEpoch),
              });
            } else if (
              memDraft.syncState === "pending" &&
              ((memDraft.dispatchedClearEpoch !== null &&
                memDraft.dispatchedClearEpoch !== undefined &&
                memDraft.dispatchedClearEpoch !== resp.clearEpoch) ||
                (memDraft.enqueuedClearEpoch !== null &&
                  memDraft.enqueuedClearEpoch !== undefined &&
                  memDraft.enqueuedClearEpoch !== resp.clearEpoch))
            ) {
              checkedMap.set(memDraft.entryKey, {
                ...memDraft,
                syncState: "failed",
                staleClearEpoch: true,
                errorMessage:
                  memDraft.errorMessage ||
                  "同步期间历史曾被清空，如需保留请点击重试同步。",
              });
            } else {
              checkedMap.set(memDraft.entryKey, memDraft);
            }
          }
        }
        if (!pendingClearAllRef.current) {
          commitUnsyncedMap(uid, checkedMap);
        }

        void runSerialSyncQueue(uid, gen);
      } catch (err) {
        if (
          isAbortLike(err) ||
          !isCurrentAccount(gen, uid) ||
          ctrl.signal.aborted
        ) {
          return;
        }
        if (
          err instanceof CreationApiError &&
          (err.status === 401 ||
            (err.status === 409 && err.code === "account_mismatch"))
        ) {
          void refreshViewerSession();
          return;
        }
        setHistoryLoadError(
          isCreationServiceUnavailable(err)
            ? "研究创作同步服务维护中，新抽取的灵感将暂存在本地，恢复后点击重试即可同步。"
            : err instanceof Error && err.message
              ? err.message
              : "账号历史记录加载失败，请检查网络后重试。",
        );
      } finally {
        if (isCurrentAccount(gen, uid)) {
          setHistoryLoading(false);
        }
      }
    },
    [
      commitUnsyncedMap,
      isCurrentAccount,
      reconcileTagPoolWithPendingOps,
      refreshViewerSession,
      runSerialSyncQueue,
    ],
  );

  // 监听显式登出事件（全站顶栏 AccountPanel 退出表单提交前同步触发）：立即中止在途请求且绝不再回写 sessionStorage
  useEffect(() => {
    const handleExplicitLogout = (ev: Event) => {
      const detail = (ev as CustomEvent<{ userId?: number }>).detail;
      const logoutUid = detail?.userId;
      if (
        logoutUid !== undefined &&
        logoutUid !== activeUserIdRef.current &&
        logoutUid !== prevUserIdRef.current
      ) {
        return;
      }
      accountGenRef.current += 1;
      invalidateInFlightListReads();
      activeUserIdRef.current = null;
      prevUserIdRef.current = null;
      syncAbortRef.current?.abort();
      syncAbortRef.current = null;
      syncLoopRunningRef.current = false;
      syncLoopNeedsRerunRef.current = false;
      pendingClearAllRef.current = false;
      clearAllSnapshotRef.current = null;
      clearedUpToEditSeqRef.current = -1;
      pendingDeleteKeysRef.current.clear();
      pendingDeleteSnapshotsRef.current.clear();
      pendingTagOpsRef.current = [];
      confirmedServerTagsRef.current = [];
      locallyDeletedKeysRef.current.clear();
      deletedAtEditSeqRef.current.clear();
      confirmedRevByChainRef.current.clear();
      lastSavedFingerprintByKeyRef.current.clear();
      clearEpochRef.current = null;
      consumedHeadSortTsRef.current = "0";
      listRevisionRef.current = 0;

      unsyncedMapRef.current = new Map();
      setUnsyncedList([]);
      serverHistoryRef.current = [];
      setServerHistory([]);
      setNextCursor(null);
      nextCursorRef.current = null;
      setTotalCount(0);
      setHistoryLoadError(null);
      setConfirmClearAll(false);
      customTagPoolRef.current = [];
      setCustomTagPool([]);
      resetEditorAndPrivateWorkspace();
    };

    window.addEventListener(EXPLICIT_LOGOUT_EVENT, handleExplicitLogout);
    return () => {
      window.removeEventListener(EXPLICIT_LOGOUT_EVENT, handleExplicitLogout);
    };
  }, [invalidateInFlightListReads, resetEditorAndPrivateWorkspace]);

  // 监听会话与账号切换：严密隔离账号代次、首次确认访客身份零打断在途抽卡、会话过期保留 sessionStorage 待重登恢复
  useEffect(() => {
    if (sessionStatus === "loading") {
      return;
    }

    const prevUid = prevUserIdRef.current;

    // 首次从 loading 确认仍为未登录访客（prevUid === undefined && viewerUserId === null）：
    // 绝不推进 accountGenRef 也绝不打断用户在探测期间已发起的在途抽卡！
    if (
      (prevUid === undefined || prevUid === null) &&
      viewerUserId === null
    ) {
      prevUserIdRef.current = null;
      if (!guestBootstrappedRef.current) {
        guestBootstrappedRef.current = true;
        const guestBucket = readGuestUnclaimed();
        setGuestHistory([...guestBucket.items].reverse());
        const mergedTags = Array.from(
          new Set([...guestBucket.customTags, ...customTagPoolRef.current]),
        );
        customTagPoolRef.current = mergedTags;
        setCustomTagPool(mergedTags);
        primeInspirationSeenKeys(
          sessionRef.current,
          guestBucket.items.map((i) => i.sparkText),
        );
      }
      return;
    }

    if (prevUid === viewerUserId) {
      return;
    }

    prevUserIdRef.current = viewerUserId;
    accountGenRef.current += 1;
    const nextGen = accountGenRef.current;

    // 真实账号身份变更时显式中止并复位任何在途抽卡与同步请求，防止按钮悬挂在 drawing=true
    cancelInFlightDraw();
    invalidateInFlightListReads();
    syncAbortRef.current?.abort();
    syncAbortRef.current = null;
    syncLoopRunningRef.current = false;
    syncLoopNeedsRerunRef.current = false;
    pendingClearAllRef.current = false;
    clearAllSnapshotRef.current = null;
    clearedUpToEditSeqRef.current = -1;
    pendingDeleteKeysRef.current.clear();
    pendingDeleteSnapshotsRef.current.clear();
    pendingTagOpsRef.current = [];
    confirmedServerTagsRef.current = [];
    locallyDeletedKeysRef.current.clear();
    deletedAtEditSeqRef.current.clear();
    confirmedRevByChainRef.current.clear();
    lastSavedFingerprintByKeyRef.current.clear();
    clearEpochRef.current = null;
    consumedHeadSortTsRef.current = "0";
    listRevisionRef.current = 0;

    setServerHistory([]);
    serverHistoryRef.current = [];
    unsyncedMapRef.current = new Map();
    setUnsyncedList([]);
    setNextCursor(null);
    nextCursorRef.current = null;
    setTotalCount(0);
    setHistoryLoadError(null);
    setConfirmClearAll(false);
    setLoadingMore(false);
    setRefreshingDelta(false);

    if (prevUid !== undefined && prevUid !== null) {
      // 从已登录账号 A 切换至账号 B 或被动检测到会话过期（user -> null）：
      // 清空内存与编辑器私有文稿（被动会话过期保留 user-unsynced:${prevUid} 供重登恢复；显式退出由 EXPLICIT_LOGOUT_EVENT / 登出表单清理）
      resetEditorAndPrivateWorkspace();
      customTagPoolRef.current = [];
      setCustomTagPool([]);
    }

    if (viewerUserId === null) {
      guestBootstrappedRef.current = true;
      const guestBucket = readGuestUnclaimed();
      setGuestHistory([...guestBucket.items].reverse());
      customTagPoolRef.current = guestBucket.customTags;
      setCustomTagPool(guestBucket.customTags);
      primeInspirationSeenKeys(
        sessionRef.current,
        guestBucket.items.map((i) => i.sparkText),
      );
      return;
    }

    setGuestHistory([]);
    void loadAccountInitialState(viewerUserId, nextGen);
  }, [
    cancelInFlightDraw,
    invalidateInFlightListReads,
    loadAccountInitialState,
    resetEditorAndPrivateWorkspace,
    sessionStatus,
    viewerUserId,
  ]);

  const enqueueRecordUpsert = useCallback(
    (params: {
      readonly entryKey: string;
      readonly baseRev: number;
      readonly editChainId: string;
      readonly promptText: string;
      readonly sparkText: string;
      readonly isVerbatim: boolean;
      readonly tags: readonly string[];
      readonly sourceMeta:
        | InspirationSourceMeta
        | NormalizedSparkSourceMeta
        | null;
      readonly forceSaveEvenIfSameFingerprint?: boolean;
    }) => {
      const norm = normalizeSparkRecordFields(params);
      if (!norm.promptText) return;
      const fp = computeSparkRecordFingerprint(norm);

      const uid = activeUserIdRef.current;
      if (uid === null) {
        const guestItem: GuestSparkItem = {
          entryKey: params.entryKey,
          promptText: norm.promptText,
          sparkText: norm.sparkText,
          isVerbatim: norm.isVerbatim,
          tags: norm.tags,
          sourceMeta: norm.sourceMeta,
          updatedAt: new Date().toISOString(),
        };
        const nextBucket = upsertGuestUnclaimedItem(guestItem);
        setGuestHistory([...nextBucket.items].reverse());
        lastSavedFingerprintByKeyRef.current.set(params.entryKey, fp);
        return;
      }

      const existingDraft = unsyncedMapRef.current.get(params.entryKey);
      if (!params.forceSaveEvenIfSameFingerprint) {
        if (existingDraft) {
          const existingFp = computeSparkRecordFingerprint(
            normalizeSparkRecordFields(existingDraft),
          );
          if (
            existingFp === fp &&
            (existingDraft.syncState === "pending" ||
              existingDraft.syncState === "saving")
          ) {
            return;
          }
        } else if (
          lastSavedFingerprintByKeyRef.current.get(params.entryKey) === fp
        ) {
          return;
        }
      }

      locallyDeletedKeysRef.current.delete(params.entryKey);
      deletedAtEditSeqRef.current.delete(params.entryKey);
      pendingDeleteKeysRef.current.delete(params.entryKey);
      pendingDeleteSnapshotsRef.current.delete(params.entryKey);
      localEditSeqRef.current += 1;
      const nextDraft: PersistedUnsyncedDraft = {
        entryKey: params.entryKey,
        baseRev: existingDraft ? existingDraft.baseRev : params.baseRev,
        editChainId: params.editChainId,
        localEditSeq: localEditSeqRef.current,
        promptText: norm.promptText,
        sparkText: norm.sparkText,
        isVerbatim: norm.isVerbatim,
        tags: norm.tags,
        sourceMeta: norm.sourceMeta,
        updatedAt: new Date().toISOString(),
        syncState: "pending",
        staleClearEpoch: false,
        remoteDeletedTombstone: false,
        createdWhileEpochUnknown:
          clearEpochRef.current === null && !pendingClearAllRef.current,
        enqueuedClearEpoch: pendingClearAllRef.current
          ? null
          : clearEpochRef.current,
        dispatchedClearEpoch: existingDraft?.dispatchedClearEpoch ?? null,
        sentFingerprints:
          existingDraft && existingDraft.editChainId === params.editChainId
            ? existingDraft.sentFingerprints
            : [],
      };
      const nextMap = new Map(unsyncedMapRef.current);
      nextMap.set(params.entryKey, nextDraft);
      commitUnsyncedMap(uid, nextMap);

      if (clearEpochRef.current !== null) {
        void runSerialSyncQueue(uid, accountGenRef.current);
      }
    },
    [commitUnsyncedMap, runSerialSyncQueue],
  );

  const applyNextTags = useCallback(
    (nextTags: string[]) => {
      activeTagsRef.current = nextTags;
      setActiveTags(nextTags);
      resetCopiedState();

      // 修复空文本框（0/500 字符）点选/新增标签时残留「已手动微调」横幅且不入框的问题
      const isPromptCurrentlyEmpty = promptText.trim() === "";
      if (!isManuallyEdited || isPromptCurrentlyEmpty) {
        const baseSparkText = isPromptCurrentlyEmpty ? "" : currentSparkText;
        const baseVerbatim = isPromptCurrentlyEmpty ? false : sparkIsVerbatim;
        if (isPromptCurrentlyEmpty) {
          setCurrentSparkText("");
          setCurrentSourceMeta(null);
          setSparkIsVerbatim(false);
          currentEntryKeyRef.current = null;
          editorPinnedBaseRevRef.current = null;
          editChainIdRef.current = "";
        }
        const applied = [...nextTags];
        const nextComposed = baseVerbatim
          ? composeVerbatimPrompt(baseSparkText, applied)
          : composeSunoSimplePrompt(baseSparkText, applied);
        const hadSep = applied.length > 0 && baseSparkText.trim().length > 0;
        const nextDisplayedBody = extractPromptBody(nextComposed, applied, {
          hadSeparator: hadSep,
        });
        lastAppliedTagsRef.current = applied;
        lastAppliedHadSeparatorRef.current = hadSep;
        lastDisplayedBodyRef.current = nextDisplayedBody;
        lastComposedPromptRef.current = nextComposed;
        manualPrefixStrippedRef.current = false;
        setLastAppliedTags(applied);
        setLastAppliedHadSeparator(hadSep);
        setLastDisplayedBody(nextDisplayedBody);
        setLastComposedPrompt(nextComposed);
        setManualPrefixStripped(false);
        setIsManuallyEdited(false);
        setPromptText(nextComposed);
      }
    },
    [
      currentSparkText,
      isManuallyEdited,
      promptText,
      resetCopiedState,
      sparkIsVerbatim,
    ],
  );

  const handleToggleTag = useCallback(
    (tag: string) => {
      applyNextTags(toggleInspirationTag(activeTagsRef.current, tag));
    },
    [applyNextTags],
  );

  const handleAddCustomTag = useCallback(
    (event: FormEvent<HTMLFormElement>) => {
      event.preventDefault();
      const cleaned = sanitizeTagText(customTagInput);
      setCustomTagInput("");
      if (!cleaned) {
        return;
      }

      if (!isPresetInspirationTag(cleaned)) {
        const uid = activeUserIdRef.current;
        const basePool =
          uid === null
            ? Array.from(
                new Set([
                  ...readGuestUnclaimed().customTags,
                  ...customTagPoolRef.current,
                ]),
              )
            : customTagPoolRef.current;
        const poolRes = upsertCustomTagPool(basePool, cleaned);
        if (poolRes.limitReached) {
          showToast({
            tone: "info",
            text: "常用自定义标签最多保存 200 个，请先点击 × 移除不常用标签。",
          });
        } else if (poolRes.added) {
          customTagPoolRef.current = poolRes.pool;
          setCustomTagPool(poolRes.pool);
          if (uid === null) {
            setGuestUnclaimedCustomTags(poolRes.pool);
          } else {
            pendingTagOpsRef.current.push({ action: "add", tag: cleaned });
            if (clearEpochRef.current !== null) {
              void runSerialSyncQueue(uid, accountGenRef.current);
            }
          }
        } else if (uid === null) {
          customTagPoolRef.current = poolRes.pool;
          setCustomTagPool(poolRes.pool);
          setGuestUnclaimedCustomTags(poolRes.pool);
        } else if (
          pendingTagOpsRef.current.length > 0 &&
          clearEpochRef.current !== null
        ) {
          void runSerialSyncQueue(uid, accountGenRef.current);
        }
      }

      const prev = activeTagsRef.current;
      const next = addCustomInspirationTag(prev, cleaned);
      if (next.length === prev.length && next.every((t, i) => t === prev[i])) {
        return;
      }
      applyNextTags(next);
    },
    [applyNextTags, customTagInput, runSerialSyncQueue, showToast],
  );

  const handleRemoveCustomTag = useCallback(
    (tag: string) => {
      const uid = activeUserIdRef.current;
      const basePool =
        uid === null
          ? Array.from(
              new Set([
                ...readGuestUnclaimed().customTags,
                ...customTagPoolRef.current,
              ]),
            )
          : customTagPoolRef.current;
      const nextPool = removeCustomTagFromPool(basePool, tag);
      customTagPoolRef.current = nextPool;
      setCustomTagPool(nextPool);

      if (uid === null) {
        setGuestUnclaimedCustomTags(nextPool);
      } else {
        pendingTagOpsRef.current.push({ action: "remove", tag });
        if (clearEpochRef.current !== null) {
          void runSerialSyncQueue(uid, accountGenRef.current);
        }
      }

      if (activeTagsRef.current.includes(tag)) {
        applyNextTags(activeTagsRef.current.filter((t) => t !== tag));
      }
    },
    [applyNextTags, runSerialSyncQueue],
  );

  const handleClearTags = useCallback(() => {
    applyNextTags([]);
  }, [applyNextTags]);

  const handleRecomposeWithTags = useCallback(() => {
    cancelInFlightDraw();
    setDrawError(null);
    const latestTags = [...activeTagsRef.current];
    const effectiveLastTags = manualPrefixStrippedRef.current
      ? []
      : lastAppliedTagsRef.current;
    const effectiveHadSep = manualPrefixStrippedRef.current
      ? false
      : lastAppliedHadSeparatorRef.current;
    const recomposed = computeRecomposedPromptState({
      promptText,
      lastAppliedTags: effectiveLastTags,
      lastAppliedHadSeparator: effectiveHadSep,
      prevDisplayedBody: lastDisplayedBodyRef.current,
      targetTags: latestTags,
      currentSparkText,
      sparkIsVerbatim,
    });

    lastAppliedTagsRef.current = latestTags;
    lastAppliedHadSeparatorRef.current = recomposed.hadSep;
    lastDisplayedBodyRef.current = recomposed.nextDisplayedBody;
    lastComposedPromptRef.current = recomposed.nextComposed;
    manualPrefixStrippedRef.current = false;
    setLastAppliedTags(latestTags);
    setLastAppliedHadSeparator(recomposed.hadSep);
    setLastDisplayedBody(recomposed.nextDisplayedBody);
    setLastComposedPrompt(recomposed.nextComposed);
    setManualPrefixStripped(false);

    if (!recomposed.bodyUnchangedFromDisplayed) {
      setCurrentSourceMeta(null);
      setCurrentSparkText(recomposed.preservedBody);
      setSparkIsVerbatim(Boolean(recomposed.preservedBody));
    }
    setIsManuallyEdited(false);
    resetCopiedState();
    setPromptText(recomposed.nextComposed);
  }, [
    cancelInFlightDraw,
    currentSparkText,
    promptText,
    resetCopiedState,
    sparkIsVerbatim,
  ]);

  const handleTextareaChange = useCallback(
    (nextValue: string) => {
      cancelInFlightDraw();
      setDrawError(null);
      resetCopiedState();
      setPromptText(nextValue);

      const trimmed = nextValue.trim();
      if (trimmed === "") {
        setIsManuallyEdited(
          Boolean(lastComposedPromptRef.current) ||
            activeTagsRef.current.length > 0 ||
            lastAppliedTagsRef.current.length > 0,
        );
        return;
      }

      if (
        lastComposedPromptRef.current &&
        trimmed === lastComposedPromptRef.current
      ) {
        manualPrefixStrippedRef.current = false;
        setManualPrefixStripped(false);
        const tagsUnchanged =
          activeTagsRef.current.length === lastAppliedTagsRef.current.length &&
          activeTagsRef.current.every(
            (t, idx) => t === lastAppliedTagsRef.current[idx],
          );
        setIsManuallyEdited(!tagsUnchanged);
        return;
      }

      setIsManuallyEdited(true);
      if (
        lastAppliedHadSeparatorRef.current &&
        lastDisplayedBodyRef.current &&
        trimmed === lastDisplayedBodyRef.current
      ) {
        manualPrefixStrippedRef.current = true;
        setManualPrefixStripped(true);
      }
    },
    [cancelInFlightDraw, resetCopiedState],
  );

  const handleDraw = useCallback(async () => {
    drawAbortRef.current?.abort();
    const seq = ++drawSeqRef.current;
    const gen = accountGenRef.current;
    const uidAtStart = activeUserIdRef.current;
    const controller = new AbortController();
    drawAbortRef.current = controller;

    setDrawing(true);
    setDrawError(null);
    setConfirmClearAll(false);
    resetCopiedState();

    try {
      const spark = await drawOpenWorldInspiration({
        signal: controller.signal,
        session: sessionRef.current,
      });
      if (
        !isCurrentAccount(gen, uidAtStart) ||
        seq !== drawSeqRef.current ||
        controller.signal.aborted
      ) {
        return;
      }

      const latestTags = [...activeTagsRef.current];
      const composed = composeSunoSimplePrompt(spark.text, latestTags);
      const hadSep = latestTags.length > 0 && spark.text.trim().length > 0;
      const displayedBody = extractPromptBody(composed, latestTags, {
        hadSeparator: hadSep,
      });

      const entryKey = generateSparkEntryKey();
      const chainId = generateSparkEntryKey();
      currentEntryKeyRef.current = entryKey;
      editorPinnedBaseRevRef.current = 0;
      editChainIdRef.current = chainId;

      resetCopiedState();
      lastAppliedTagsRef.current = latestTags;
      lastAppliedHadSeparatorRef.current = hadSep;
      lastDisplayedBodyRef.current = displayedBody;
      lastComposedPromptRef.current = composed;
      manualPrefixStrippedRef.current = false;
      setLastAppliedTags(latestTags);
      setLastAppliedHadSeparator(hadSep);
      setLastDisplayedBody(displayedBody);
      setLastComposedPrompt(composed);
      setManualPrefixStripped(false);
      setCurrentSparkText(spark.text);
      setSparkIsVerbatim(false);
      setCurrentSourceMeta(spark.sourceMeta);
      setPromptText(composed);
      setIsManuallyEdited(false);
      setHasDrawnOnce(true);
      setDrawError(null);

      enqueueRecordUpsert({
        entryKey,
        baseRev: 0,
        editChainId: chainId,
        promptText: composed,
        sparkText: spark.text,
        isVerbatim: false,
        tags: latestTags,
        sourceMeta: spark.sourceMeta,
      });
    } catch (err) {
      if (
        isAbortLike(err) ||
        !isCurrentAccount(gen, uidAtStart) ||
        seq !== drawSeqRef.current ||
        controller.signal.aborted
      ) {
        return;
      }
      setDrawError(
        err instanceof Error && err.message
          ? err.message
          : "当前无法连接开放世界随机源，请检查网络后重试。",
      );
    } finally {
      if (drawAbortRef.current === controller) {
        drawAbortRef.current = null;
      }
      if (mountedRef.current && seq === drawSeqRef.current) {
        setDrawing(false);
      }
    }
  }, [enqueueRecordUpsert, isCurrentAccount, resetCopiedState]);

  const effectiveAppliedTagsForRead = manualPrefixStripped
    ? []
    : lastAppliedTags;
  const effectiveHadSepForRead = manualPrefixStripped
    ? false
    : lastAppliedHadSeparator;

  const visibleSourceMeta =
    currentSourceMeta !== null &&
    (!isManuallyEdited
      ? lastDisplayedBody.length > 0
      : lastDisplayedBody.length > 0 &&
        extractPromptBody(promptText, effectiveAppliedTagsForRead, {
          hadSeparator: effectiveHadSepForRead,
          previousBody: lastDisplayedBody,
        }) === lastDisplayedBody)
      ? currentSourceMeta
      : null;

  const persistCurrentEditorOnExport = useCallback(() => {
    const trimmedPrompt = promptText.trim();
    if (!trimmedPrompt) return;

    let entryKey = currentEntryKeyRef.current;
    let baseRev = editorPinnedBaseRevRef.current ?? 0;
    let chainId = editChainIdRef.current;
    if (
      !entryKey ||
      locallyDeletedKeysRef.current.has(entryKey)
    ) {
      entryKey = generateSparkEntryKey();
      baseRev = 0;
      chainId = generateSparkEntryKey();
      currentEntryKeyRef.current = entryKey;
      editorPinnedBaseRevRef.current = 0;
      editChainIdRef.current = chainId;
    } else if (!chainId) {
      chainId = generateSparkEntryKey();
      editChainIdRef.current = chainId;
    }

    let snapSpark = currentSparkText;
    let snapVerbatim = sparkIsVerbatim;
    let snapSource: InspirationSourceMeta | null = visibleSourceMeta;

    if (isManuallyEdited && visibleSourceMeta === null) {
      const effLastTags = manualPrefixStrippedRef.current
        ? []
        : lastAppliedTagsRef.current;
      const effHadSep = manualPrefixStrippedRef.current
        ? false
        : lastAppliedHadSeparatorRef.current;
      const extracted = extractPromptBody(trimmedPrompt, effLastTags, {
        hadSeparator: effHadSep,
        previousBody: lastDisplayedBodyRef.current,
      });
      snapSpark = extracted || trimmedPrompt;
      snapVerbatim = true;
      snapSource = null;
    }

    enqueueRecordUpsert({
      entryKey,
      baseRev,
      editChainId: chainId,
      promptText: trimmedPrompt,
      sparkText: snapSpark,
      isVerbatim: snapVerbatim,
      tags: [...activeTagsRef.current],
      sourceMeta: snapSource,
    });
  }, [
    currentSparkText,
    enqueueRecordUpsert,
    isManuallyEdited,
    promptText,
    sparkIsVerbatim,
    visibleSourceMeta,
  ]);

  const handleCopyPrompt = useCallback(async () => {
    const targetText = promptText.trim();
    if (!targetText) return;

    persistCurrentEditorOnExport();
    resetCopiedState();
    const copySeq = ++copySeqRef.current;
    const isStillCurrent = () =>
      mountedRef.current && copySeq === copySeqRef.current;
    const ok = await copyText(targetText, {
      shouldFallback: isStillCurrent,
    });
    if (!isStillCurrent()) return;

    if (lastCopyToastIdRef.current) {
      dismissToast(lastCopyToastIdRef.current);
      lastCopyToastIdRef.current = null;
    }

    if (ok) {
      setCopied(true);
      copyTimerRef.current = setTimeout(() => {
        if (!mountedRef.current || copySeq !== copySeqRef.current) return;
        setCopied(false);
        copyTimerRef.current = null;
      }, 2000);
      lastCopyToastIdRef.current =
        showToast({
          tone: "ok",
          text: "提示词已复制，可直接前往粘贴生成。",
        }) || null;
    } else {
      setCopied(false);
      lastCopyToastIdRef.current =
        showToast({
          tone: "error",
          text: "复制失败，请手动选中文本框内容复制。",
        }) || null;
    }
  }, [
    dismissToast,
    persistCurrentEditorOnExport,
    promptText,
    resetCopiedState,
    showToast,
  ]);

  const handleRestoreHistory = useCallback(
    (item: DisplayHistoryRow) => {
      cancelInFlightDraw();
      setDrawError(null);
      setConfirmClearAll(false);
      resetCopiedState();

      const restoredTags = [...item.tags];
      const prefixWithSep =
        restoredTags.length > 0 ? `${restoredTags.join(", ")} — ` : "";
      const hadSep =
        restoredTags.length > 0 &&
        item.sparkText.trim().length > 0 &&
        (prefixWithSep === "" || item.promptText.startsWith(prefixWithSep));
      const displayedBody = extractPromptBody(item.promptText, restoredTags, {
        hadSeparator: hadSep,
      });

      const existingDraft = unsyncedMapRef.current.get(item.entryKey);
      const pinnedRev = existingDraft ? existingDraft.baseRev : item.recordRev;
      const newChainId =
        existingDraft?.editChainId || generateSparkEntryKey();

      currentEntryKeyRef.current = item.entryKey;
      editorPinnedBaseRevRef.current = pinnedRev;
      editChainIdRef.current = newChainId;

      activeTagsRef.current = restoredTags;
      lastAppliedTagsRef.current = restoredTags;
      lastAppliedHadSeparatorRef.current = hadSep;
      lastDisplayedBodyRef.current = displayedBody;
      lastComposedPromptRef.current = item.promptText;
      manualPrefixStrippedRef.current = false;

      setActiveTags(restoredTags);
      setLastAppliedTags(restoredTags);
      setLastAppliedHadSeparator(hadSep);
      setLastDisplayedBody(displayedBody);
      setLastComposedPrompt(item.promptText);
      setManualPrefixStripped(false);
      setCurrentSparkText(item.sparkText);
      setSparkIsVerbatim(item.isVerbatim);
      setCurrentSourceMeta(item.sourceMeta);
      setPromptText(item.promptText);
      setIsManuallyEdited(false);
      setHasDrawnOnce(true);
    },
    [cancelInFlightDraw, resetCopiedState],
  );

  const handleDeleteHistoryItem = useCallback(
    (entryKey: string) => {
      setConfirmClearAll(false);
      if (currentEntryKeyRef.current === entryKey) {
        currentEntryKeyRef.current = null;
        editorPinnedBaseRevRef.current = null;
        editChainIdRef.current = "";
      }

      const uid = activeUserIdRef.current;
      if (uid === null) {
        const nextBucket = removeGuestUnclaimedItem(entryKey);
        setGuestHistory([...nextBucket.items].reverse());
        return;
      }

      const prevServerIndex = serverHistoryRef.current.findIndex(
        (it) => it.entryKey === entryKey,
      );
      const prevServerItem =
        prevServerIndex >= 0 ? serverHistoryRef.current[prevServerIndex] : null;
      const prevUnsyncedDraft = unsyncedMapRef.current.get(entryKey) ?? null;

      // 同步清理认领批次中的同键历史（若已在途派发则必须走墓碑删除路径防止旧访客首稿落库复活）
      const claimedRemoval = removeEntryKeyFromClaimedBatches(uid, entryKey);

      const isPurelyLocalNeverSent =
        !claimedRemoval.wasDispatched &&
        prevServerItem === null &&
        prevUnsyncedDraft !== null &&
        prevUnsyncedDraft.baseRev === 0 &&
        prevUnsyncedDraft.syncState !== "saving" &&
        (prevUnsyncedDraft.sentFingerprints?.length ?? 0) === 0 &&
        !confirmedRevByChainRef.current.has(prevUnsyncedDraft.editChainId);

      const nextMap = new Map(unsyncedMapRef.current);
      nextMap.delete(entryKey);
      commitUnsyncedMap(uid, nextMap);

      if (isPurelyLocalNeverSent) {
        return;
      }

      if (!pendingDeleteSnapshotsRef.current.has(entryKey)) {
        pendingDeleteSnapshotsRef.current.set(entryKey, {
          serverItem: prevServerItem,
          serverIndex: prevServerIndex,
          unsyncedDraft: prevUnsyncedDraft,
          epochAtDelete: clearEpochRef.current,
          headSortTsAtDelete: consumedHeadSortTsRef.current,
        });
      }
      locallyDeletedKeysRef.current.add(entryKey);
      deletedAtEditSeqRef.current.set(entryKey, localEditSeqRef.current);
      pendingDeleteKeysRef.current.add(entryKey);

      if (prevServerItem !== null) {
        const nextSrv = serverHistoryRef.current.filter(
          (it) => it.entryKey !== entryKey,
        );
        serverHistoryRef.current = nextSrv;
        setServerHistory(nextSrv);
        setTotalCount((prev) => Math.max(0, prev - 1));
      }

      if (clearEpochRef.current !== null) {
        void runSerialSyncQueue(uid, accountGenRef.current);
      }
    },
    [commitUnsyncedMap, runSerialSyncQueue],
  );

  const handleConfirmClearAll = useCallback(() => {
    setConfirmClearAll(false);
    currentEntryKeyRef.current = null;
    editorPinnedBaseRevRef.current = null;
    editChainIdRef.current = "";

    const uid = activeUserIdRef.current;
    if (uid === null) {
      clearGuestUnclaimedItemsOnly();
      setGuestHistory([]);
      return;
    }

    invalidateInFlightListReads();
    localClearSeqRef.current += 1;
    clearedUpToEditSeqRef.current = localEditSeqRef.current;

    if (clearAllSnapshotRef.current === null) {
      clearAllSnapshotRef.current = {
        serverHistory: [...serverHistoryRef.current],
        nextCursor: nextCursorRef.current,
        totalCount: totalCountRef.current,
        unsyncedDrafts: new Map(unsyncedMapRef.current),
        claimedBatches: readClaimedBatchesForUser(uid),
        pendingDeleteKeys: new Set(pendingDeleteKeysRef.current),
        locallyDeletedKeys: new Set(locallyDeletedKeysRef.current),
        deletedAtEditSeq: new Map(deletedAtEditSeqRef.current),
        pendingDeleteSnapshots: new Map(pendingDeleteSnapshotsRef.current),
      };
    }

    pendingDeleteKeysRef.current.clear();
    locallyDeletedKeysRef.current.clear();
    deletedAtEditSeqRef.current.clear();
    pendingDeleteSnapshotsRef.current.clear();
    pendingClearAllRef.current = true;

    // 仅清空内存视图，保留 sessionStorage 中的未同步草稿直至服务端 clearAll 200 确认成功后再物理移除
    unsyncedMapRef.current = new Map();
    setUnsyncedList([]);
    serverHistoryRef.current = [];
    setServerHistory([]);
    nextCursorRef.current = null;
    setNextCursor(null);
    setTotalCount(0);

    if (clearEpochRef.current !== null) {
      void runSerialSyncQueue(uid, accountGenRef.current);
    }
  }, [invalidateInFlightListReads, runSerialSyncQueue]);

  const handleRetryDraft = useCallback(
    (entryKey: string) => {
      const uid = activeUserIdRef.current;
      if (uid === null) return;
      const draft = unsyncedMapRef.current.get(entryKey);
      if (!draft) return;

      const nextMap = new Map(unsyncedMapRef.current);
      if (
        draft.remoteDeletedTombstone ||
        (draft.staleClearEpoch && draft.baseRev > 0)
      ) {
        // 原记录已被墓碑删除或跨代次清空：无论 baseRev 是否为 0，生成全新 entryKey 与编辑链作为新记录落库
        const forkedKey = generateSparkEntryKey();
        const forkedChain = generateSparkEntryKey();
        nextMap.delete(entryKey);
        localEditSeqRef.current += 1;
        nextMap.set(forkedKey, {
          ...draft,
          entryKey: forkedKey,
          baseRev: 0,
          editChainId: forkedChain,
          localEditSeq: localEditSeqRef.current,
          syncState: "pending",
          staleClearEpoch: false,
          remoteDeletedTombstone: false,
          createdWhileEpochUnknown: clearEpochRef.current === null,
          enqueuedClearEpoch: clearEpochRef.current,
          dispatchedClearEpoch: null,
          errorMessage: undefined,
          sentFingerprints: [],
        });
        if (currentEntryKeyRef.current === entryKey) {
          currentEntryKeyRef.current = forkedKey;
          editorPinnedBaseRevRef.current = 0;
          editChainIdRef.current = forkedChain;
        }
      } else {
        localEditSeqRef.current += 1;
        nextMap.set(entryKey, {
          ...draft,
          baseRev: draft.staleClearEpoch ? 0 : draft.baseRev,
          localEditSeq: localEditSeqRef.current,
          syncState: "pending",
          staleClearEpoch: false,
          remoteDeletedTombstone: false,
          createdWhileEpochUnknown: clearEpochRef.current === null,
          enqueuedClearEpoch: clearEpochRef.current,
          dispatchedClearEpoch: null,
          errorMessage: undefined,
        });
      }
      commitUnsyncedMap(uid, nextMap);

      if (clearEpochRef.current === null) {
        void loadAccountInitialState(uid, accountGenRef.current);
      } else {
        void runSerialSyncQueue(uid, accountGenRef.current);
      }
    },
    [commitUnsyncedMap, loadAccountInitialState, runSerialSyncQueue],
  );

  const handleForkConflictAsNew = useCallback(
    (entryKey: string) => {
      const uid = activeUserIdRef.current;
      if (uid === null) return;
      const draft = unsyncedMapRef.current.get(entryKey);
      if (!draft) return;

      const forkedKey = generateSparkEntryKey();
      const forkedChain = generateSparkEntryKey();
      const nextMap = new Map(unsyncedMapRef.current);
      nextMap.delete(entryKey);
      localEditSeqRef.current += 1;
      nextMap.set(forkedKey, {
        ...draft,
        entryKey: forkedKey,
        baseRev: 0,
        editChainId: forkedChain,
        localEditSeq: localEditSeqRef.current,
        syncState: "pending",
        conflictServerItem: null,
        errorMessage: undefined,
        enqueuedClearEpoch: clearEpochRef.current,
        dispatchedClearEpoch: null,
        sentFingerprints: [],
      });
      if (currentEntryKeyRef.current === entryKey) {
        currentEntryKeyRef.current = forkedKey;
        editorPinnedBaseRevRef.current = 0;
        editChainIdRef.current = forkedChain;
      }
      commitUnsyncedMap(uid, nextMap);
      if (clearEpochRef.current !== null) {
        void runSerialSyncQueue(uid, accountGenRef.current);
      }
    },
    [commitUnsyncedMap, runSerialSyncQueue],
  );

  const handleAcceptServerVersion = useCallback(
    (entryKey: string) => {
      const uid = activeUserIdRef.current;
      if (uid === null) return;
      const draft = unsyncedMapRef.current.get(entryKey);
      const srvItem =
        draft?.conflictServerItem ??
        serverHistoryRef.current.find((i) => i.entryKey === entryKey) ??
        null;

      const nextMap = new Map(unsyncedMapRef.current);
      nextMap.delete(entryKey);
      commitUnsyncedMap(uid, nextMap);

      if (srvItem && currentEntryKeyRef.current === entryKey) {
        handleRestoreHistory({
          ...srvItem,
          syncState: "synced",
        });
      }
    },
    [commitUnsyncedMap, handleRestoreHistory],
  );

  const handleLoadMoreHistory = useCallback(async () => {
    const uid = activeUserIdRef.current;
    const gen = accountGenRef.current;
    const initialCursor = nextCursorRef.current;
    if (
      uid === null ||
      !initialCursor ||
      loadingMore ||
      clearEpochRef.current === null
    ) {
      return;
    }

    const readGen = listReadGenRef.current;
    setLoadingMore(true);
    await enqueueSerializedListRead(async () => {
      if (
        !isCurrentAccount(gen, uid) ||
        readGen !== listReadGenRef.current ||
        clearEpochRef.current === null
      ) {
        if (isCurrentAccount(gen, uid)) {
          setLoadingMore(false);
        }
        return;
      }
      const activeCursor = nextCursorRef.current;
      if (!activeCursor) {
        setLoadingMore(false);
        return;
      }
      const readCtrl = new AbortController();
      readAbortRef.current = readCtrl;
      activeReadAbortsRef.current.add(readCtrl);
      try {
        let resp = await fetchAllRandomSparkDeltas(
          {
            expectedUserId: uid,
            limit: PAGE_SIZE,
            cursor: activeCursor,
            knownClearEpoch: clearEpochRef.current,
            knownHeadTs: consumedHeadSortTsRef.current,
          },
          readCtrl.signal,
        );
        if (
          !isCurrentAccount(gen, uid) ||
          readGen !== listReadGenRef.current ||
          readCtrl.signal.aborted
        ) {
          return;
        }
        const outcome = applyIncrementalStateResponse(resp, {
          isDeltaOnlyLimitZero: false,
        });
        if (
          outcome === "stale_head" &&
          clearEpochRef.current !== null &&
          nextCursorRef.current !== null
        ) {
          // 翻页请求期间并发写推进了水位：按最新水位重新拉取向下分页，杜绝过时增量复活已删除记录
          resp = await fetchAllRandomSparkDeltas(
            {
              expectedUserId: uid,
              limit: PAGE_SIZE,
              cursor: nextCursorRef.current,
              knownClearEpoch: clearEpochRef.current,
              knownHeadTs: consumedHeadSortTsRef.current,
            },
            readCtrl.signal,
          );
          if (
            !isCurrentAccount(gen, uid) ||
            readGen !== listReadGenRef.current ||
            readCtrl.signal.aborted
          ) {
            return;
          }
          applyIncrementalStateResponse(resp, {
            isDeltaOnlyLimitZero: false,
          });
        }
      } catch (err) {
        if (
          isAbortLike(err, readCtrl.signal) ||
          !isCurrentAccount(gen, uid)
        ) {
          return;
        }
        if (
          err instanceof CreationApiError &&
          (err.status === 401 ||
            (err.status === 409 && err.code === "account_mismatch"))
        ) {
          void refreshViewerSession();
        } else {
          showToast({
            tone: "error",
            text:
              err instanceof Error && err.message
                ? err.message
                : "加载更多历史记录失败，请稍后重试。",
          });
        }
      } finally {
        activeReadAbortsRef.current.delete(readCtrl);
        if (readAbortRef.current === readCtrl) {
          readAbortRef.current = null;
        }
        if (isCurrentAccount(gen, uid)) {
          setLoadingMore(false);
        }
      }
    });
  }, [
    applyIncrementalStateResponse,
    enqueueSerializedListRead,
    isCurrentAccount,
    loadingMore,
    refreshViewerSession,
    showToast,
  ]);

  const handleManualRefreshSync = useCallback(async () => {
    const uid = activeUserIdRef.current;
    const gen = accountGenRef.current;
    if (uid === null || refreshingDelta) return;

    if (clearEpochRef.current === null) {
      await loadAccountInitialState(uid, gen);
      return;
    }

    setRefreshingDelta(true);
    try {
      await pullTopDeltas(uid, gen, { notifyOnError: true });
      if (isCurrentAccount(gen, uid)) {
        void runSerialSyncQueue(uid, gen);
      }
    } finally {
      if (isCurrentAccount(gen, uid)) {
        setRefreshingDelta(false);
      }
    }
  }, [
    isCurrentAccount,
    loadAccountInitialState,
    pullTopDeltas,
    refreshingDelta,
    runSerialSyncQueue,
  ]);

  const displayHistory: DisplayHistoryRow[] = useMemo(() => {
    if (viewerUserId === null) {
      return guestHistory.map((it) => ({
        entryKey: it.entryKey,
        recordRev: 0,
        promptText: it.promptText,
        sparkText: it.sparkText,
        isVerbatim: it.isVerbatim,
        tags: it.tags,
        sourceMeta: it.sourceMeta,
        syncState: "synced",
      }));
    }

    const unsyncedKeys = new Set<string>();
    const topRows: DisplayHistoryRow[] = [];
    for (const d of unsyncedList) {
      if (locallyDeletedKeysRef.current.has(d.entryKey)) continue;
      unsyncedKeys.add(d.entryKey);
      topRows.push({
        entryKey: d.entryKey,
        recordRev: d.baseRev,
        promptText: d.promptText,
        sparkText: d.sparkText,
        isVerbatim: d.isVerbatim,
        tags: d.tags,
        sourceMeta: d.sourceMeta,
        syncState: d.syncState,
        errorMessage: d.errorMessage,
        conflictServerItem: d.conflictServerItem,
        staleClearEpoch: d.staleClearEpoch,
      });
    }

    const srvRows: DisplayHistoryRow[] = serverHistory
      .filter(
        (it) =>
          !unsyncedKeys.has(it.entryKey) &&
          !locallyDeletedKeysRef.current.has(it.entryKey),
      )
      .map((it) => ({
        entryKey: it.entryKey,
        recordRev: it.recordRev,
        promptText: it.promptText,
        sparkText: it.sparkText,
        isVerbatim: it.isVerbatim,
        tags: it.tags,
        sourceMeta: it.sourceMeta,
        syncState: "synced",
      }));

    return [...topRows, ...srvRows];
  }, [guestHistory, serverHistory, unsyncedList, viewerUserId]);

  const ephemeralActiveTags = activeTags.filter(
    (tag) => !isPresetInspirationTag(tag) && !customTagPool.includes(tag),
  );

  const tagsChangedSinceApply =
    activeTags.length !== lastAppliedTags.length ||
    activeTags.some((tag, idx) => tag !== lastAppliedTags[idx]);
  const recomposePreview = isManuallyEdited
    ? computeRecomposedPromptState({
        promptText,
        lastAppliedTags: effectiveAppliedTagsForRead,
        lastAppliedHadSeparator: effectiveHadSepForRead,
        prevDisplayedBody: lastDisplayedBody,
        targetTags: activeTags,
        currentSparkText,
        sparkIsVerbatim,
      })
    : null;
  const hasPendingTagSync =
    isManuallyEdited &&
    (tagsChangedSinceApply ||
      (activeTags.length > 0 &&
        recomposePreview !== null &&
        recomposePreview.nextComposed !== promptText.trim()));

  const charCount = codePointLength(promptText);
  const isOverLimit = charCount > SUNO_SIMPLE_MAX_CHARS;
  const isCopyDisabled = promptText.trim().length === 0;

  const shouldRenderHistoryCard =
    displayHistory.length > 0 ||
    (viewerUserId !== null &&
      (historyLoadError !== null ||
        historyLoading ||
        nextCursor !== null ||
        totalCount > 0));

  return (
    <CreationPageShell
      testId="page-creation-random"
      backTo="/creation"
      backLabel="← 返回研究创作"
    >
      <header className="creation-hero creation-random-hero">
        <span className="creation-eyebrow">RANDOM · SPARK</span>
        <h1 className="creation-headline">随机灵感</h1>
      </header>

      <section className="creation-random-card" aria-label="随机灵感工作台">
        <div className="creation-random-section">
          <div className="creation-random-section-head">
            <span className="creation-random-label">
              可选偏好标签（不选即全随机，可多选或自由添加）
            </span>
            {activeTags.length > 0 && (
              <button
                type="button"
                className="creation-random-clear-btn"
                data-testid="creation-random-clear-tags"
                onClick={handleClearTags}
              >
                清空标签
              </button>
            )}
          </div>

          <div className="creation-random-tag-groups">
            <div
              className="creation-random-tag-row"
              role="group"
              aria-label="语种与人声偏好"
            >
              {PRESET_VOCAL_TAGS.map((tag) => {
                const active = activeTags.includes(tag);
                return (
                  <button
                    key={tag}
                    type="button"
                    aria-pressed={active}
                    data-testid={`creation-random-tag-${tag}`}
                    className={`creation-random-tag-btn${active ? " is-active" : ""}`}
                    onClick={() => handleToggleTag(tag)}
                  >
                    {tag}
                  </button>
                );
              })}
            </div>

            <div
              className="creation-random-tag-row"
              role="group"
              aria-label="情绪与自定义偏好"
            >
              {PRESET_MOOD_TAGS.map((tag) => {
                const active = activeTags.includes(tag);
                return (
                  <button
                    key={tag}
                    type="button"
                    aria-pressed={active}
                    data-testid={`creation-random-tag-${tag}`}
                    className={`creation-random-tag-btn${active ? " is-active" : ""}`}
                    onClick={() => handleToggleTag(tag)}
                  >
                    {tag}
                  </button>
                );
              })}

              {customTagPool.map((tag) => {
                const active = activeTags.includes(tag);
                return (
                  <span
                    key={tag}
                    className="creation-random-custom-group"
                    data-testid={`creation-random-custom-group-${tag}`}
                  >
                    <button
                      type="button"
                      aria-pressed={active}
                      data-testid={`creation-random-custom-tag-${tag}`}
                      className={`creation-random-tag-btn creation-random-custom-select-btn${active ? " is-active" : ""}`}
                      onClick={() => handleToggleTag(tag)}
                    >
                      {tag}
                    </button>
                    <button
                      type="button"
                      aria-label={`删除自定义标签 ${tag}`}
                      data-testid={`creation-random-custom-remove-${tag}`}
                      className={`creation-random-custom-remove-btn${active ? " is-active" : ""}`}
                      onClick={() => handleRemoveCustomTag(tag)}
                    >
                      ×
                    </button>
                  </span>
                );
              })}

              {ephemeralActiveTags.map((tag) => (
                <button
                  key={tag}
                  type="button"
                  aria-pressed={true}
                  data-testid={`creation-random-ephemeral-tag-${tag}`}
                  className="creation-random-tag-btn is-active"
                  onClick={() => handleToggleTag(tag)}
                >
                  {tag}
                </button>
              ))}
            </div>
          </div>

          <form
            className="creation-random-custom-form"
            onSubmit={handleAddCustomTag}
          >
            <input
              type="text"
              value={customTagInput}
              onChange={(e) => setCustomTagInput(e.target.value)}
              placeholder="输入任意自定义词回车添加（如：赛博、电子、回响）"
              aria-label="输入自定义标签"
              data-testid="creation-random-custom-input"
              className="creation-random-custom-input"
            />
            <button
              type="submit"
              disabled={customTagInput.trim().length === 0}
              data-testid="creation-random-add-tag"
              className="creation-random-add-btn"
            >
              + 添加
            </button>
          </form>

          {isManuallyEdited && hasPendingTagSync && (
            <div
              className="creation-random-edited-notice"
              data-testid="creation-random-recompose-bar"
            >
              <span>
                {tagsChangedSinceApply
                  ? "当前提示词已手动微调，标签变更未自动覆盖手改内容。"
                  : "当前提示词已手动微调，可一键将已选标签重新同步至文本框。"}
              </span>
              <button
                type="button"
                className="creation-random-recompose-btn"
                data-testid="creation-random-recompose-btn"
                onClick={handleRecomposeWithTags}
              >
                重新应用当前标签
              </button>
            </div>
          )}
        </div>

        {drawError && (
          <CreationStatusBanner
            tone="warn"
            title="随机灵感源连接未就绪"
            description={drawError}
            actionLabel="立即重试抽取"
            onAction={() => void handleDraw()}
            testId="creation-random-error-banner"
          />
        )}

        <div className="creation-random-section">
          <div className="creation-random-section-head">
            <label
              htmlFor="creation-random-prompt-box"
              className="creation-random-label"
            >
              灵感提示词（可直接微调后复制）
            </label>
            <span
              className={`creation-random-counter${isOverLimit ? " is-over-limit" : ""}`}
              data-testid="creation-random-char-count"
            >
              {charCount} / {SUNO_SIMPLE_MAX_CHARS} 字符
            </span>
          </div>

          {visibleSourceMeta && (
            <div
              className="creation-random-source-bar"
              data-testid="creation-random-source-meta"
            >
              <div className="creation-random-source-info">
                <span className="creation-random-source-badge">
                  {visibleSourceMeta.sourceLabel}
                </span>
                {visibleSourceMeta.detail && (
                  <span>{visibleSourceMeta.detail}</span>
                )}
              </div>
              {visibleSourceMeta.url && (
                <a
                  href={visibleSourceMeta.url}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="creation-random-source-btn"
                  data-testid="creation-random-source-link"
                >
                  查看词条 ↗
                </a>
              )}
            </div>
          )}

          <textarea
            id="creation-random-prompt-box"
            value={promptText}
            onChange={(e) => handleTextareaChange(e.target.value)}
            placeholder="点击下方「抽一次灵感」，从开放世界随机抽取一段原生态切片；也可随时叠加上方标签或直接在此自由编写…"
            data-testid="creation-random-textarea"
            className={`creation-random-textarea${isOverLimit ? " is-over-limit" : ""}`}
          />

          {isOverLimit && (
            <p
              className="creation-random-limit-warn"
              role="status"
              data-testid="creation-random-limit-warn"
            >
              当前提示词共 {charCount} 字符，已超出常见简单生成模式的{" "}
              {SUNO_SIMPLE_MAX_CHARS} 字符上限，建议精简部分标签或正文后再复制。
            </p>
          )}

          <div className="creation-random-actions">
            <div className="creation-random-actions-main">
              <button
                type="button"
                disabled={drawing}
                data-testid="creation-random-draw-btn"
                className="creation-random-draw-btn"
                onClick={() => void handleDraw()}
              >
                {drawing
                  ? "正在抽取灵感…"
                  : hasDrawnOnce
                    ? "再抽一次"
                    : "抽一次灵感"}
              </button>

              <button
                type="button"
                disabled={isCopyDisabled}
                data-testid="creation-random-copy-btn"
                className={`creation-random-copy-btn${copied ? " is-copied" : ""}`}
                onClick={() => void handleCopyPrompt()}
              >
                {copied ? "✓ 已复制" : "复制提示词"}
              </button>
            </div>

            <div className="creation-random-actions-sub">
              <a
                href="https://suno.com/create"
                target="_blank"
                rel="noopener noreferrer"
                data-testid="creation-random-suno-link"
                className="creation-random-suno-btn"
                onClick={persistCurrentEditorOnExport}
              >
                打开 Suno 粘贴 ↗
              </a>
            </div>
          </div>
        </div>
      </section>

      {shouldRenderHistoryCard && (
        <section
          className="creation-random-card"
          aria-label="灵感抽取历史记录"
          data-testid="creation-random-history"
        >
          <div className="creation-random-section-head">
            <span className="creation-random-label">
              {viewerUser
                ? `账号灵感记录${totalCount > 0 ? `（共 ${Math.max(totalCount, displayHistory.length)} 条，点击即可找回）` : "（点击即可找回）"}`
                : "本次最近抽过（点击即可找回）"}
            </span>

            <div className="creation-random-head-actions">
              {viewerUser ? (
                <>
                  <span className="creation-random-hint">
                    已绑定 {viewerUser.displayName} 跨设备保存
                  </span>
                  <button
                    type="button"
                    disabled={refreshingDelta || historyLoading}
                    data-testid="creation-random-history-refresh-btn"
                    className="creation-random-history-refresh-btn"
                    onClick={() => void handleManualRefreshSync()}
                  >
                    {refreshingDelta ? "同步中…" : "同步刷新"}
                  </button>
                </>
              ) : (
                <a
                  href={LOGIN_NEXT_HREF}
                  className="creation-random-login-btn"
                  data-testid="creation-random-login-link"
                >
                  登录账号跨设备永久保存 →
                </a>
              )}

              {displayHistory.length > 0 &&
                (!confirmClearAll ? (
                  <button
                    type="button"
                    className="creation-random-history-clear-btn"
                    data-testid="creation-random-history-clear-btn"
                    onClick={() => setConfirmClearAll(true)}
                  >
                    清空记录
                  </button>
                ) : (
                  <>
                    <button
                      type="button"
                      className="creation-random-history-clear-btn is-confirm"
                      data-testid="creation-random-history-clear-confirm-btn"
                      onClick={handleConfirmClearAll}
                    >
                      确认清空
                    </button>
                    <button
                      type="button"
                      className="creation-random-history-clear-btn"
                      data-testid="creation-random-history-clear-cancel-btn"
                      onClick={() => setConfirmClearAll(false)}
                    >
                      取消
                    </button>
                  </>
                ))}
            </div>
          </div>

          {historyLoadError && viewerUser && (
            <CreationStatusBanner
              tone="warn"
              title="账号灵感历史同步未就绪"
              description={historyLoadError}
              actionLabel="重试加载记录"
              onAction={() =>
                void loadAccountInitialState(
                  viewerUser.id,
                  accountGenRef.current,
                )
              }
              testId="creation-random-sync-error-banner"
            />
          )}

          {displayHistory.length > 0 && (
            <div className="creation-random-history-list">
              {displayHistory.map((item) => (
                <div
                  key={item.entryKey}
                  className="creation-random-history-row"
                  data-testid={`creation-random-history-row-${item.entryKey}`}
                >
                  <button
                    type="button"
                    className="creation-random-history-btn"
                    data-testid={`creation-random-history-item-${item.entryKey}`}
                    title={item.errorMessage || item.promptText}
                    onClick={() => handleRestoreHistory(item)}
                  >
                    <span className="creation-random-history-preview">
                      {item.promptText}
                    </span>
                    {item.syncState === "conflict" && (
                      <span className="creation-random-history-badge">
                        版本冲突
                      </span>
                    )}
                    {item.syncState === "failed" && (
                      <span className="creation-random-history-badge">
                        待重试
                      </span>
                    )}
                  </button>

                  {item.syncState === "failed" && (
                    <button
                      type="button"
                      className="creation-random-history-retry-btn"
                      data-testid={`creation-random-history-retry-${item.entryKey}`}
                      onClick={() => handleRetryDraft(item.entryKey)}
                    >
                      重试同步
                    </button>
                  )}

                  {item.syncState === "conflict" && (
                    <>
                      <button
                        type="button"
                        className="creation-random-history-retry-btn"
                        data-testid={`creation-random-history-fork-${item.entryKey}`}
                        onClick={() => handleForkConflictAsNew(item.entryKey)}
                      >
                        另存新条
                      </button>
                      <button
                        type="button"
                        className="creation-random-history-retry-btn"
                        data-testid={`creation-random-history-accept-server-${item.entryKey}`}
                        onClick={() =>
                          handleAcceptServerVersion(item.entryKey)
                        }
                      >
                        采用云端
                      </button>
                    </>
                  )}

                  <button
                    type="button"
                    aria-label="删除此条记录"
                    className="creation-random-history-del-btn"
                    data-testid={`creation-random-history-delete-${item.entryKey}`}
                    onClick={() => handleDeleteHistoryItem(item.entryKey)}
                  >
                    ×
                  </button>
                </div>
              ))}
            </div>
          )}

          {viewerUser && nextCursor && (
            <div className="creation-random-history-foot">
              <button
                type="button"
                disabled={loadingMore}
                className="creation-random-history-more-btn"
                data-testid="creation-random-history-more-btn"
                onClick={() => void handleLoadMoreHistory()}
              >
                {loadingMore ? "加载中…" : "加载更多记录"}
              </button>
            </div>
          )}
        </section>
      )}
    </CreationPageShell>
  );
}
