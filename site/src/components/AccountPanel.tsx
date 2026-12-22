import {
  useEffect,
  useRef,
  useState,
  type FocusEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { useLocation } from "react-router";
import { extractAvatarInitial, isValidAvatarColor } from "../data/avatar";
import { isValidAdminUrl, type SessionUser } from "../data/comments";
import { notifyExplicitLogoutAndPurgeStorage } from "../data/randomSparkStorageKeys";

const HOVER_CLOSE_DELAY_MS = 150;

function supportsFineHover(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(hover: hover) and (pointer: fine)").matches
  );
}

type PanelMode = "closed" | "hover" | "pinned";

export interface AccountPanelProps {
  user: SessionUser;
  csrfToken: string;
  nextTarget?: string;
  onOpen?: () => void;
  forceClosed?: boolean;
}

export function AccountPanel({
  user,
  csrfToken,
  nextTarget,
  onOpen,
  forceClosed = false,
}: AccountPanelProps) {
  const location = useLocation();
  const effectiveNext = nextTarget ?? `${location.pathname}${location.search}`;

  const [mode, setMode] = useState<PanelMode>("closed");
  const open = mode !== "closed";

  const containerRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const closeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pointerDownInsideRef = useRef(false);

  const clearCloseTimer = () => {
    if (closeTimerRef.current !== null) {
      clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
  };

  useEffect(() => {
    return () => {
      if (closeTimerRef.current !== null) {
        clearTimeout(closeTimerRef.current);
        closeTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    if (closeTimerRef.current !== null) {
      clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
    setMode("closed");
  }, [location.pathname, location.search, location.hash, location.key]);

  useEffect(() => {
    if (!forceClosed) return;
    if (closeTimerRef.current !== null) {
      clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
    setMode("closed");
  }, [forceClosed]);

  useEffect(() => {
    if (!open) return;

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        const root = containerRef.current;
        const focusInside = Boolean(
          root && root.contains(document.activeElement),
        );
        const shouldRestoreFocus = mode === "pinned" || focusInside;
        clearCloseTimer();
        setMode("closed");
        if (shouldRestoreFocus) {
          triggerRef.current?.focus();
        }
      }
    };

    const handleOutsideDown = (event: PointerEvent) => {
      const root = containerRef.current;
      if (!root) return;
      if (event.target instanceof Node && !root.contains(event.target)) {
        clearCloseTimer();
        setMode("closed");
      }
    };

    document.addEventListener("keydown", handleKeyDown);
    document.addEventListener("pointerdown", handleOutsideDown);

    return () => {
      document.removeEventListener("keydown", handleKeyDown);
      document.removeEventListener("pointerdown", handleOutsideDown);
    };
  }, [open, mode]);

  const handlePointerEnter = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.pointerType === "touch") return;
    if (!supportsFineHover()) return;
    clearCloseTimer();
    onOpen?.();
    setMode((prev) => (prev === "closed" ? "hover" : prev));
  };

  const handlePointerLeave = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.pointerType === "touch") return;
    if (!supportsFineHover()) return;
    clearCloseTimer();
    closeTimerRef.current = setTimeout(() => {
      closeTimerRef.current = null;
      if (
        containerRef.current?.contains(document.activeElement) &&
        panelRef.current?.contains(document.activeElement)
      ) {
        return;
      }
      setMode((prev) => (prev === "hover" ? "closed" : prev));
    }, HOVER_CLOSE_DELAY_MS);
  };

  const handleTriggerClick = () => {
    clearCloseTimer();
    const next: PanelMode = mode === "pinned" ? "closed" : "pinned";
    if (next === "pinned") {
      onOpen?.();
    }
    setMode(next);
  };

  const markPointerDownInside = () => {
    pointerDownInsideRef.current = true;
    setTimeout(() => {
      pointerDownInsideRef.current = false;
    }, 0);
  };

  const handleContainerBlur = (event: FocusEvent<HTMLDivElement>) => {
    const root = containerRef.current;
    if (!root || !open) return;

    const nextFocused = event.relatedTarget;
    if (nextFocused instanceof Node) {
      if (!root.contains(nextFocused)) {
        clearCloseTimer();
        setMode("closed");
      }
      return;
    }

    if (pointerDownInsideRef.current) {
      return;
    }

    queueMicrotask(() => {
      const currentRoot = containerRef.current;
      if (!currentRoot) return;
      if (!currentRoot.contains(document.activeElement)) {
        clearCloseTimer();
        setMode("closed");
      }
    });
  };

  const initial = extractAvatarInitial(user.displayName);
  const roleLabel = user.isCommentAdmin ? "站主" : "用户";
  const validAvatarColor = isValidAvatarColor(user.avatarColor)
    ? user.avatarColor
    : undefined;
  const hasCustomColor = validAvatarColor !== undefined;
  const encodedNext = encodeURIComponent(effectiveNext);
  const settingsHref = `/accounts/settings/?next=${encodedNext}`;
  const adminHref = isValidAdminUrl(user.adminUrl) ? user.adminUrl : undefined;
  const logoutAction = `/accounts/logout/?next=${encodedNext}`;

  return (
    <div
      ref={containerRef}
      className="account-disclosure"
      onPointerEnter={handlePointerEnter}
      onPointerLeave={handlePointerLeave}
      onPointerDownCapture={markPointerDownInside}
      onBlur={handleContainerBlur}
    >
      <button
        ref={triggerRef}
        type="button"
        className={`account-trigger${hasCustomColor ? " has-custom-color" : ""}`}
        style={hasCustomColor ? { backgroundColor: validAvatarColor } : undefined}
        aria-expanded={open}
        aria-controls="account-panel"
        aria-label={`账号：${user.displayName}`}
        onClick={handleTriggerClick}
      >
        <span className="account-avatar-initial" aria-hidden="true">
          {initial}
        </span>
      </button>

      <div
        ref={panelRef}
        id="account-panel"
        className="account-panel account-panel-frosted"
        hidden={!open}
      >
        <div className="account-panel-header">
          <span className="account-panel-name">{user.displayName}</span>
          <span className="account-panel-sep" aria-hidden="true">
            {" · "}
          </span>
          <span className="account-panel-role">{roleLabel}</span>
        </div>

        <a href={settingsHref} className="account-panel-item">
          设置
        </a>

        {adminHref !== undefined && (
          <a href={adminHref} className="account-panel-item">
            后台管理入口
          </a>
        )}

        <form
          className="account-logout-form"
          method="post"
          action={logoutAction}
          onSubmit={() => notifyExplicitLogoutAndPurgeStorage(user.id)}
        >
          <input type="hidden" name="csrfmiddlewaretoken" value={csrfToken} />
          <input type="hidden" name="next" value={effectiveNext} />
          <button type="submit" className="account-logout-btn">
            退出登录
          </button>
        </form>
      </div>
    </div>
  );
}
