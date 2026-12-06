import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  fetchViewerSession,
  isAbortLike,
  type ViewerSession,
} from "../data/comments";

export type SessionStatus = "idle" | "loading" | "ready" | "error";

export interface SessionContextValue {
  status: SessionStatus;
  session: ViewerSession | null;
  refresh: () => Promise<ViewerSession | null>;
  /** 当前共享会话已提交版本号：用于拒绝早于最新提交的旧响应，不中止全站读取。 */
  getSessionVersion: () => number;
  /** 提交会话快照；传入 expectedVersion 且已有更新提交时拒绝写入并返回 false。 */
  syncSession: (session: ViewerSession, expectedVersion?: number) => boolean;
}

const VISIBILITY_REFRESH_THROTTLE_MS = 10_000;

const noopRefresh = (): Promise<ViewerSession | null> => Promise.resolve(null);
const noopVersion = (): number => 0;
const noopSync = (
  _session: ViewerSession,
  _expectedVersion?: number,
): boolean => true;

const DEFAULT_SESSION_CONTEXT: SessionContextValue = {
  status: "idle",
  session: null,
  refresh: noopRefresh,
  getSessionVersion: noopVersion,
  syncSession: noopSync,
};

const SessionContext = createContext<SessionContextValue>(
  DEFAULT_SESSION_CONTEXT,
);

export function SessionProvider({ children }: { children: ReactNode }) {
  const [status, setStatus] = useState<SessionStatus>("loading");
  const [session, setSession] = useState<ViewerSession | null>(null);

  const requestSeqRef = useRef(0);
  /** 每次成功应用共享会话时递增：失败或中止不推进，避免页面离开导致顶栏永久停在加载态。 */
  const sessionVersionRef = useRef(0);
  const activeCtrlRef = useRef<AbortController | null>(null);
  const lastFetchedAtRef = useRef<number>(0);
  const hasReadySessionRef = useRef(false);

  const refresh = useCallback(async (): Promise<ViewerSession | null> => {
    const seq = requestSeqRef.current + 1;
    requestSeqRef.current = seq;

    activeCtrlRef.current?.abort();
    const ctrl = new AbortController();
    activeCtrlRef.current = ctrl;

    try {
      const next = await fetchViewerSession(ctrl.signal);
      if (seq !== requestSeqRef.current || ctrl.signal.aborted) {
        return null;
      }
      sessionVersionRef.current += 1;
      hasReadySessionRef.current = true;
      lastFetchedAtRef.current = Date.now();
      setSession(next);
      setStatus("ready");
      return next;
    } catch (error: unknown) {
      if (seq !== requestSeqRef.current || isAbortLike(error, ctrl.signal)) {
        return null;
      }
      if (!hasReadySessionRef.current) {
        setSession(null);
        setStatus("error");
      }
      return null;
    } finally {
      if (activeCtrlRef.current === ctrl) {
        activeCtrlRef.current = null;
      }
    }
  }, []);

  const getSessionVersion = useCallback((): number => {
    return sessionVersionRef.current;
  }, []);

  const syncSession = useCallback(
    (nextSession: ViewerSession, expectedVersion?: number): boolean => {
      if (
        expectedVersion !== undefined &&
        expectedVersion !== sessionVersionRef.current
      ) {
        return false;
      }
      sessionVersionRef.current += 1;
      requestSeqRef.current += 1;
      activeCtrlRef.current?.abort();
      activeCtrlRef.current = null;
      hasReadySessionRef.current = true;
      lastFetchedAtRef.current = Date.now();
      setSession(nextSession);
      setStatus("ready");
      return true;
    },
    [],
  );

  useEffect(() => {
    void refresh();
    return () => {
      requestSeqRef.current += 1;
      activeCtrlRef.current?.abort();
      activeCtrlRef.current = null;
    };
  }, [refresh]);

  useEffect(() => {
    const handleVisibilityChange = () => {
      if (document.visibilityState !== "visible") return;
      if (Date.now() - lastFetchedAtRef.current > VISIBILITY_REFRESH_THROTTLE_MS) {
        void refresh();
      }
    };

    document.addEventListener("visibilitychange", handleVisibilityChange);
    return () => {
      document.removeEventListener("visibilitychange", handleVisibilityChange);
    };
  }, [refresh]);

  const value = useMemo<SessionContextValue>(
    () => ({
      status,
      session,
      refresh,
      getSessionVersion,
      syncSession,
    }),
    [status, session, refresh, getSessionVersion, syncSession],
  );

  return (
    <SessionContext.Provider value={value}>{children}</SessionContext.Provider>
  );
}

export function useSession(): SessionContextValue {
  return useContext(SessionContext);
}
