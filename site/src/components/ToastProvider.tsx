import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FocusEvent,
  type ReactNode,
} from "react";
import "./ToastProvider.css";

export const TOAST_DEFAULT_DURATION_MS = 4500;
export const TOAST_MAX_VISIBLE = 3;
const RESUME_MIN_DURATION_MS = 300;

export type ToastTone = "ok" | "error" | "info";

export interface ToastInput {
  tone?: ToastTone;
  text: string;
  durationMs?: number;
}

export interface ToastContextValue {
  showToast: (input: ToastInput) => string;
  dismissToast: (id: string) => void;
  clearToasts: () => void;
}

interface ToastItem {
  id: string;
  tone: ToastTone;
  text: string;
}

interface ToastTimerMeta {
  timerId: number | null;
  remainingMs: number;
  startedAt: number | null;
  hovered: boolean;
  focused: boolean;
}

const NOOP_TOAST_CONTEXT: ToastContextValue = {
  showToast: () => "",
  dismissToast: () => {},
  clearToasts: () => {},
};

const ToastContext = createContext<ToastContextValue>(NOOP_TOAST_CONTEXT);

export interface ToastProviderProps {
  children: ReactNode;
  hideSiteHeader?: boolean;
  sessionKey?: string | number | null;
}

export function ToastProvider({
  children,
  hideSiteHeader = false,
  sessionKey,
}: ToastProviderProps) {
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const toastsRef = useRef<ToastItem[]>([]);
  const timersRef = useRef<Map<string, ToastTimerMeta>>(new Map());
  const seqRef = useRef(0);
  const prevSessionKeyRef = useRef<string | number | null | undefined>(sessionKey);

  const clearTimerOnly = useCallback((id: string) => {
    const meta = timersRef.current.get(id);
    if (meta && meta.timerId !== null) {
      window.clearTimeout(meta.timerId);
      meta.timerId = null;
    }
  }, []);

  const dismissToast = useCallback(
    (id: string) => {
      clearTimerOnly(id);
      timersRef.current.delete(id);
      const next = toastsRef.current.filter((item) => item.id !== id);
      toastsRef.current = next;
      setToasts(next);
    },
    [clearTimerOnly],
  );

  const scheduleDismiss = useCallback(
    (id: string, delayMs: number) => {
      clearTimerOnly(id);
      const meta = timersRef.current.get(id);
      if (!meta) return;
      const safeDelay = Math.max(0, delayMs);
      meta.remainingMs = safeDelay;
      meta.startedAt = Date.now();
      meta.timerId = window.setTimeout(() => {
        dismissToast(id);
      }, safeDelay);
    },
    [clearTimerOnly, dismissToast],
  );

  const clearToasts = useCallback(() => {
    for (const meta of timersRef.current.values()) {
      if (meta.timerId !== null) {
        window.clearTimeout(meta.timerId);
      }
    }
    timersRef.current.clear();
    if (toastsRef.current.length > 0) {
      toastsRef.current = [];
      setToasts([]);
    }
  }, []);

  const showToast = useCallback(
    (input: ToastInput): string => {
      const text = input.text.trim();
      if (!text) return "";
      const tone: ToastTone = input.tone ?? "info";
      const durationMs =
        typeof input.durationMs === "number" && input.durationMs > 0
          ? input.durationMs
          : TOAST_DEFAULT_DURATION_MS;

      const existing = toastsRef.current.find(
        (item) => item.tone === tone && item.text === text,
      );
      if (existing) {
        const reordered = [
          ...toastsRef.current.filter((item) => item.id !== existing.id),
          existing,
        ];
        toastsRef.current = reordered;
        setToasts(reordered);
        const meta = timersRef.current.get(existing.id);
        if (meta && (meta.hovered || meta.focused)) {
          clearTimerOnly(existing.id);
          meta.remainingMs = durationMs;
          meta.startedAt = null;
        } else {
          if (!meta) {
            timersRef.current.set(existing.id, {
              timerId: null,
              remainingMs: durationMs,
              startedAt: null,
              hovered: false,
              focused: false,
            });
          }
          scheduleDismiss(existing.id, durationMs);
        }
        return existing.id;
      }

      seqRef.current += 1;
      const id = `toast-${seqRef.current}`;
      const next: ToastItem[] = [...toastsRef.current, { id, tone, text }];

      while (next.length > TOAST_MAX_VISIBLE) {
        const evicted = next.shift();
        if (evicted) {
          clearTimerOnly(evicted.id);
          timersRef.current.delete(evicted.id);
        }
      }

      toastsRef.current = next;
      timersRef.current.set(id, {
        timerId: null,
        remainingMs: durationMs,
        startedAt: null,
        hovered: false,
        focused: false,
      });
      setToasts(next);
      scheduleDismiss(id, durationMs);
      return id;
    },
    [clearTimerOnly, scheduleDismiss],
  );

  const pauseToast = useCallback(
    (id: string, reason: "hover" | "focus") => {
      const meta = timersRef.current.get(id);
      if (!meta) return;
      const wasPaused = meta.hovered || meta.focused;
      if (reason === "hover") {
        meta.hovered = true;
      } else {
        meta.focused = true;
      }
      if (!wasPaused && meta.startedAt !== null) {
        const elapsed = Math.max(0, Date.now() - meta.startedAt);
        meta.remainingMs = Math.max(0, meta.remainingMs - elapsed);
        meta.startedAt = null;
      }
      clearTimerOnly(id);
    },
    [clearTimerOnly],
  );

  const resumeToast = useCallback(
    (id: string, reason: "hover" | "focus") => {
      const meta = timersRef.current.get(id);
      if (!meta) return;
      if (reason === "hover") {
        meta.hovered = false;
      } else {
        meta.focused = false;
      }
      if (meta.hovered || meta.focused) return;
      scheduleDismiss(id, Math.max(RESUME_MIN_DURATION_MS, meta.remainingMs));
    },
    [scheduleDismiss],
  );

  // Clear visible toasts on any session identity change so account-scoped messages never leak across users.
  useEffect(() => {
    if (prevSessionKeyRef.current !== sessionKey) {
      prevSessionKeyRef.current = sessionKey;
      clearToasts();
    }
  }, [sessionKey, clearToasts]);

  useEffect(() => {
    const timers = timersRef.current;
    return () => {
      for (const meta of timers.values()) {
        if (meta.timerId !== null) {
          window.clearTimeout(meta.timerId);
        }
      }
      timers.clear();
    };
  }, []);

  const contextValue = useMemo<ToastContextValue>(
    () => ({ showToast, dismissToast, clearToasts }),
    [showToast, dismissToast, clearToasts],
  );

  const politeToasts = toasts.filter((item) => item.tone !== "error");
  const assertiveToasts = toasts.filter((item) => item.tone === "error");

  const renderToastItem = (item: ToastItem) => (
    <div
      key={item.id}
      className={`site-toast site-toast--${item.tone}`}
      data-testid="site-toast"
      data-toast-tone={item.tone}
      data-toast-id={item.id}
      onMouseEnter={() => pauseToast(item.id, "hover")}
      onMouseLeave={() => resumeToast(item.id, "hover")}
      onFocus={() => pauseToast(item.id, "focus")}
      onBlur={(e: FocusEvent<HTMLDivElement>) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
          resumeToast(item.id, "focus");
        }
      }}
    >
      <span className="site-toast-text">{item.text}</span>
      <button
        type="button"
        className="site-toast-close"
        aria-label="关闭提示"
        onClick={() => dismissToast(item.id)}
      >
        ×
      </button>
    </div>
  );

  return (
    <ToastContext.Provider value={contextValue}>
      {children}
      <div
        className={`site-toasts${hideSiteHeader ? " site-toasts--no-header" : ""}`}
        data-testid="site-toast-viewport"
      >
        <div
          className="site-toast-region"
          role="status"
          aria-live="polite"
          aria-atomic="false"
        >
          {politeToasts.map(renderToastItem)}
        </div>
        <div
          className="site-toast-region"
          role="alert"
          aria-live="assertive"
          aria-atomic="false"
        >
          {assertiveToasts.map(renderToastItem)}
        </div>
      </div>
    </ToastContext.Provider>
  );
}

export function useToast(): ToastContextValue {
  return useContext(ToastContext);
}
