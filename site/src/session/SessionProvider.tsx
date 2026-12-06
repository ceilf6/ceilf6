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
  /** 占领一个新的共享会话请求代次并中止旧的 Provider 读取，供评论区与 Provider 共用代次。 */
  claimSessionRequest: () => number;
  /** 提交会话快照；传入 seq 且已被更新请求取代时拒绝写入并返回 false。 */
  syncSession: (session: ViewerSession, seq?: number) => boolean;
}

const VISIBILITY_REFRESH_THROTTLE_MS = 10_000;

const noopRefresh = (): Promise<ViewerSession | null> => Promise.resolve(null);
const noopClaim = (): number => 0;
const noopSync = (_session: ViewerSession, _seq?: number): boolean => true;

const DEFAULT_SESSION_CONTEXT: SessionContextValue = {
  status: "idle",
  session: null,
  refresh: noopRefresh,
  claimSessionRequest: noopClaim,
  syncSession: noopSync,
};

const SessionContext = createContext<SessionContextValue>(
  DEFAULT_SESSION_CONTEXT,
);

export function SessionProvider({ children }: { children: ReactNode }) {
  const [status, setStatus] = useState<SessionStatus>("loading");
  const [session, setSession] = useState<ViewerSession | null>(null);

  const requestSeqRef = useRef(0);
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

  const claimSessionRequest = useCallback((): number => {
    const seq = requestSeqRef.current + 1;
    requestSeqRef.current = seq;
    activeCtrlRef.current?.abort();
    activeCtrlRef.current = null;
    return seq;
  }, []);

  const syncSession = useCallback(
    (nextSession: ViewerSession, seq?: number): boolean => {
      if (seq !== undefined && seq !== requestSeqRef.current) {
        return false;
      }
      if (seq === undefined) {
        requestSeqRef.current += 1;
      }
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
      claimSessionRequest,
      syncSession,
    }),
    [status, session, refresh, claimSessionRequest, syncSession],
  );

  return (
    <SessionContext.Provider value={value}>{children}</SessionContext.Provider>
  );
}

export function useSession(): SessionContextValue {
  return useContext(SessionContext);
}
