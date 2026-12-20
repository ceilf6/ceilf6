import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type RefObject,
} from "react";
import { useLocation, useNavigate } from "react-router";
import {
  decodeHashTarget,
  extractNoteTocItems,
  findNoteHeadingById,
  pickActiveHeadingId,
  type NoteTocItem,
} from "../data/noteToc";
import "./NoteToc.css";

export const COMPACT_TOC_MEDIA_QUERY = "(max-width: 1199px)";
const REDUCED_MOTION_MEDIA_QUERY = "(prefers-reduced-motion: reduce)";
const DESKTOP_ACTIVATION_OFFSET_PX = 88;
const COMPACT_ACTIVATION_OFFSET_PX = 132;
const DESKTOP_SCROLL_MARGIN_TOP_PX = 80;
const COMPACT_SCROLL_MARGIN_TOP_PX = 124;
const INITIAL_NO_SCROLL_SETTLE_MS = 220;
const SCROLL_IDLE_SETTLE_MS = 180;
const MAX_SCROLL_FLIGHT_MS = 4000;
const ARRIVAL_TOLERANCE_PX = 24;
const PINNED_SCROLL_DRIFT_PX = 2;

interface ProgrammaticScrollLock {
  generation: number;
  id: string;
  kind: "heading" | "top";
  phase: "scrolling" | "pinned";
  settledScrollY: number;
  settleTimer: number | null;
  maxFlightTimer: number | null;
}

function prefersReducedMotionNow(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia(REDUCED_MOTION_MEDIA_QUERY).matches
  );
}

function readCompactViewportNow(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia(COMPACT_TOC_MEDIA_QUERY).matches
  );
}

export interface TocIndicatorMetrics {
  top: number;
  height: number;
  visible: boolean;
}

export interface NoteTocController {
  items: NoteTocItem[];
  activeId: string | null;
  activeIndex: number;
  activeItem: NoteTocItem | null;
  isCompactViewport: boolean;
  mobileOpen: boolean;
  setMobileOpen: (open: boolean) => void;
  toggleMobileOpen: () => void;
  closeMobileOpen: (restoreFocus?: boolean) => void;
  handleItemClick: (e: ReactMouseEvent<HTMLAnchorElement>, id: string) => void;
  handleScrollTop: () => void;
  desktopListRef: RefObject<HTMLDivElement | null>;
  mobileRootRef: RefObject<HTMLDivElement | null>;
  mobileListRef: RefObject<HTMLDivElement | null>;
  mobileToggleRef: RefObject<HTMLButtonElement | null>;
  indicator: TocIndicatorMetrics;
  panelId: string;
}

export function useNoteTocController({
  bodyRef,
  readyKey,
  lightboxOpen = false,
}: {
  bodyRef: RefObject<HTMLDivElement | null>;
  /** 正文就绪标识（如 `${slug}:${bodyHtml}`），loading / error 态传 null 立即清空旧目录 */
  readyKey: string | null;
  lightboxOpen?: boolean;
}): NoteTocController {
  const location = useLocation();
  const navigate = useNavigate();
  const panelId = useId();

  const [items, setItems] = useState<NoteTocItem[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [isCompactViewport, setIsCompactViewport] = useState<boolean>(readCompactViewportNow);
  const [mobileOpen, setMobileOpen] = useState(false);
  const [indicator, setIndicator] = useState<TocIndicatorMetrics>({
    top: 0,
    height: 24,
    visible: false,
  });

  const desktopListRef = useRef<HTMLDivElement | null>(null);
  const mobileRootRef = useRef<HTMLDivElement | null>(null);
  const mobileListRef = useRef<HTMLDivElement | null>(null);
  const mobileToggleRef = useRef<HTMLButtonElement | null>(null);

  const scrollLockRef = useRef<ProgrammaticScrollLock | null>(null);
  const lockGenRef = useRef(0);
  const computeActiveRef = useRef<(() => void) | null>(null);
  const lastProgrammaticHashRef = useRef<string | null>(null);
  const initialHashHandledKeyRef = useRef<string | null>(null);

  const clearProgrammaticLock = useCallback(() => {
    const cur = scrollLockRef.current;
    if (!cur) return;
    if (cur.settleTimer !== null) {
      window.clearTimeout(cur.settleTimer);
    }
    if (cur.maxFlightTimer !== null) {
      window.clearTimeout(cur.maxFlightTimer);
    }
    scrollLockRef.current = null;
  }, []);

  const hasArrivedAtLockTarget = useCallback(
    (lock: ProgrammaticScrollLock): boolean => {
      if (lock.kind === "top") {
        return window.scrollY <= 4;
      }
      const targetEl = findNoteHeadingById(bodyRef.current, lock.id);
      if (!targetEl) return false;
      const targetTop = targetEl.getBoundingClientRect().top;
      const expectedMarginTop = readCompactViewportNow()
        ? COMPACT_SCROLL_MARGIN_TOP_PX
        : DESKTOP_SCROLL_MARGIN_TOP_PX;
      if (Math.abs(targetTop - expectedMarginTop) <= ARRIVAL_TOLERANCE_PX) {
        return true;
      }
      const docEl = document.documentElement;
      const isAtPageBottom =
        window.innerHeight + window.scrollY >= docEl.scrollHeight - 4;
      return (
        isAtPageBottom &&
        targetTop > expectedMarginTop - 8 &&
        targetTop < window.innerHeight
      );
    },
    [bodyRef],
  );

  const settleProgrammaticLock = useCallback(
    (generation: number) => {
      const lock = scrollLockRef.current;
      if (!lock || lock.generation !== generation) return;
      if (lock.settleTimer !== null) {
        window.clearTimeout(lock.settleTimer);
        lock.settleTimer = null;
      }
      if (lock.maxFlightTimer !== null) {
        window.clearTimeout(lock.maxFlightTimer);
        lock.maxFlightTimer = null;
      }
      if (hasArrivedAtLockTarget(lock)) {
        lock.phase = "pinned";
        lock.settledScrollY = window.scrollY;
      } else {
        clearProgrammaticLock();
        computeActiveRef.current?.();
      }
    },
    [clearProgrammaticLock, hasArrivedAtLockTarget],
  );

  const startProgrammaticScrollLock = useCallback(
    (id: string, kind: "heading" | "top") => {
      clearProgrammaticLock();
      const generation = ++lockGenRef.current;
      const settleTimer = window.setTimeout(() => {
        settleProgrammaticLock(generation);
      }, INITIAL_NO_SCROLL_SETTLE_MS);
      const maxFlightTimer = window.setTimeout(() => {
        settleProgrammaticLock(generation);
      }, MAX_SCROLL_FLIGHT_MS);
      scrollLockRef.current = {
        generation,
        id,
        kind,
        phase: "scrolling",
        settledScrollY: typeof window !== "undefined" ? window.scrollY : 0,
        settleTimer,
        maxFlightTimer,
      };
    },
    [clearProgrammaticLock, settleProgrammaticLock],
  );

  useEffect(() => {
    return () => {
      clearProgrammaticLock();
    };
  }, [clearProgrammaticLock]);

  // 订阅紧凑视口媒体查询，确保桌面侧栏与窄屏胶囊在同一时刻只挂载唯一一套 <nav aria-label="文章目录">
  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const mql = window.matchMedia(COMPACT_TOC_MEDIA_QUERY);
    const sync = () => {
      const compact = mql.matches;
      setIsCompactViewport(compact);
      if (!compact) setMobileOpen(false);
    };
    sync();
    mql.addEventListener("change", sync);
    return () => mql.removeEventListener("change", sync);
  }, []);

  // 配图灯箱开启时自动收起窄屏展开面板
  useEffect(() => {
    if (lightboxOpen) {
      setMobileOpen(false);
    }
  }, [lightboxOpen]);

  // 正文挂载后提取目录树；切页 loading 或错误态立即清空，绝不残留上一篇目录
  useLayoutEffect(() => {
    clearProgrammaticLock();
    lastProgrammaticHashRef.current = null;
    setMobileOpen(false);

    if (!readyKey || !bodyRef.current) {
      setItems([]);
      setActiveId(null);
      return;
    }

    const extracted = extractNoteTocItems(bodyRef.current);
    setItems(extracted);
    setActiveId(extracted[0]?.id ?? null);
  }, [readyKey, bodyRef, clearProgrammaticLock]);

  const closeMobileOpen = useCallback((restoreFocus = false) => {
    setMobileOpen(false);
    if (restoreFocus) {
      mobileToggleRef.current?.focus();
    }
  }, []);

  const toggleMobileOpen = useCallback(() => {
    setMobileOpen((prev) => !prev);
  }, []);

  const scrollHeadingIntoPosition = useCallback(
    (id: string, behavior: ScrollBehavior, moveFocus: boolean) => {
      const target = findNoteHeadingById(bodyRef.current, id);
      if (!target) return false;
      startProgrammaticScrollLock(id, "heading");
      setActiveId(id);
      if (typeof target.scrollIntoView === "function") {
        target.scrollIntoView({ behavior, block: "start" });
      }
      if (moveFocus) {
        if (!target.hasAttribute("tabindex")) {
          target.setAttribute("tabindex", "-1");
        }
        target.focus({ preventScroll: true });
      }
      return true;
    },
    [bodyRef, startProgrammaticScrollLock],
  );

  // 初始 #hash 深链定位与浏览器前进/后退（React Router location.hash 变化）
  useEffect(() => {
    if (!readyKey || items.length === 0) return;
    if (!location.hash) {
      initialHashHandledKeyRef.current = readyKey;
      return;
    }

    const isFirstReadyForArticle = initialHashHandledKeyRef.current !== readyKey;
    initialHashHandledKeyRef.current = readyKey;

    if (!isFirstReadyForArticle && lastProgrammaticHashRef.current === location.hash) {
      lastProgrammaticHashRef.current = null;
      return;
    }
    lastProgrammaticHashRef.current = null;

    const targetId = decodeHashTarget(location.hash);
    if (!targetId) return;
    const behavior: ScrollBehavior =
      isFirstReadyForArticle || prefersReducedMotionNow() ? "auto" : "smooth";
    scrollHeadingIntoPosition(targetId, behavior, false);
  }, [readyKey, items, location.hash, scrollHeadingIntoPosition]);

  // 原生 hashchange 兜底：仅处理用户在地址栏手动改 #hash 而未经过 React Router 的情况
  useEffect(() => {
    if (!readyKey || items.length === 0) return;
    const onNativeHashChange = () => {
      if (window.location.hash === location.hash) return;
      const targetId = decodeHashTarget(window.location.hash);
      if (!targetId) return;
      const behavior: ScrollBehavior = prefersReducedMotionNow() ? "auto" : "smooth";
      scrollHeadingIntoPosition(targetId, behavior, false);
    };
    window.addEventListener("hashchange", onNativeHashChange);
    return () => window.removeEventListener("hashchange", onNativeHashChange);
  }, [readyKey, items, location.hash, scrollHeadingIntoPosition]);

  // Scroll-Spy：rAF 节流监听滚动、尺寸变化与正文重排（图片加载/折叠），通过事件驱动两阶段锁覆盖任意时长平滑滚动
  useEffect(() => {
    if (!readyKey || items.length === 0) return;

    let rafId: number | null = null;
    let scheduled = false;
    const computeActive = () => {
      scheduled = false;
      rafId = null;
      const container = bodyRef.current;
      if (!container) return;

      const lock = scrollLockRef.current;
      if (lock) {
        if (lock.phase === "scrolling") {
          return;
        }
        if (Math.abs(window.scrollY - lock.settledScrollY) <= PINNED_SCROLL_DRIFT_PX) {
          return;
        }
        clearProgrammaticLock();
      }

      const samples: Array<{ id: string; top: number }> = [];
      for (const item of items) {
        const el = findNoteHeadingById(container, item.id);
        if (el) {
          samples.push({ id: item.id, top: el.getBoundingClientRect().top });
        }
      }
      if (samples.length === 0) return;

      const activationOffsetPx = isCompactViewport
        ? COMPACT_ACTIVATION_OFFSET_PX
        : DESKTOP_ACTIVATION_OFFSET_PX;
      const docEl = document.documentElement;
      const isAtPageBottom =
        window.scrollY > 0 &&
        window.innerHeight + window.scrollY >= docEl.scrollHeight - 4;

      const nextActive = pickActiveHeadingId(samples, {
        activationOffsetPx,
        isAtPageBottom,
      });
      if (nextActive) {
        setActiveId((prev) => (prev === nextActive ? prev : nextActive));
      }
    };

    computeActiveRef.current = computeActive;

    const scheduleCompute = () => {
      if (scheduled) return;
      scheduled = true;
      const id = window.requestAnimationFrame(computeActive);
      if (scheduled) {
        rafId = id;
      }
    };

    const resetScrollingIdleTimer = (lock: ProgrammaticScrollLock) => {
      const gen = lock.generation;
      if (lock.settleTimer !== null) {
        window.clearTimeout(lock.settleTimer);
      }
      lock.settleTimer = window.setTimeout(() => {
        settleProgrammaticLock(gen);
      }, SCROLL_IDLE_SETTLE_MS);
    };

    const onScroll = () => {
      const lock = scrollLockRef.current;
      if (lock && lock.phase === "scrolling") {
        resetScrollingIdleTimer(lock);
      }
      scheduleCompute();
    };

    const onScrollEnd = () => {
      const lock = scrollLockRef.current;
      if (!lock || lock.phase !== "scrolling") return;
      if (hasArrivedAtLockTarget(lock)) {
        settleProgrammaticLock(lock.generation);
      } else {
        // 防御快速改点 B 后收到前一次滚动 A 的迟到 scrollend：不立即清锁，交由静置定时器续期或收束
        resetScrollingIdleTimer(lock);
      }
    };

    const clearLockOnManualInput = () => {
      clearProgrammaticLock();
    };
    const clearLockOnScrollKeys = (e: KeyboardEvent) => {
      if (
        e.key === "ArrowDown" ||
        e.key === "ArrowUp" ||
        e.key === "PageDown" ||
        e.key === "PageUp" ||
        e.key === "Home" ||
        e.key === "End" ||
        e.key === " "
      ) {
        clearProgrammaticLock();
      }
    };

    window.addEventListener("scroll", onScroll, { passive: true });
    window.addEventListener("scrollend", onScrollEnd, { passive: true });
    window.addEventListener("resize", scheduleCompute);
    window.addEventListener("wheel", clearLockOnManualInput, { passive: true });
    window.addEventListener("touchmove", clearLockOnManualInput, { passive: true });
    window.addEventListener("keydown", clearLockOnScrollKeys);

    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver === "function" && bodyRef.current) {
      ro = new ResizeObserver(scheduleCompute);
      ro.observe(bodyRef.current);
    }

    return () => {
      computeActiveRef.current = null;
      if (rafId !== null) window.cancelAnimationFrame(rafId);
      window.removeEventListener("scroll", onScroll);
      window.removeEventListener("scrollend", onScrollEnd);
      window.removeEventListener("resize", scheduleCompute);
      window.removeEventListener("wheel", clearLockOnManualInput);
      window.removeEventListener("touchmove", clearLockOnManualInput);
      window.removeEventListener("keydown", clearLockOnScrollKeys);
      ro?.disconnect();
    };
  }, [
    readyKey,
    items,
    isCompactViewport,
    bodyRef,
    clearProgrammaticLock,
    hasArrivedAtLockTarget,
    settleProgrammaticLock,
  ]);

  // 同步左侧金色激活滑块几何与长目录容器自身 scrollTop（绝不调用 link.scrollIntoView 连带滚动窗口）
  useLayoutEffect(() => {
    const activeList = isCompactViewport
      ? mobileOpen
        ? mobileListRef.current
        : null
      : desktopListRef.current;

    if (!activeList || !activeId) {
      setIndicator((prev) => (prev.visible ? { ...prev, visible: false } : prev));
      return;
    }

    const links = activeList.querySelectorAll<HTMLAnchorElement>("a.note-toc-link[data-toc-id]");
    let activeLink: HTMLAnchorElement | null = null;
    for (const link of links) {
      if (link.dataset.tocId === activeId) {
        activeLink = link;
        break;
      }
    }

    if (!activeLink) {
      setIndicator((prev) => (prev.visible ? { ...prev, visible: false } : prev));
      return;
    }

    const linkTop = activeLink.offsetTop;
    const linkHeight = Math.max(18, activeLink.offsetHeight || 24);
    setIndicator({
      top: linkTop + 3,
      height: Math.max(14, linkHeight - 6),
      visible: true,
    });

    const listHeight = activeList.clientHeight;
    if (listHeight > 0 && activeList.scrollHeight > listHeight) {
      const padding = 20;
      const curTop = activeList.scrollTop;
      if (linkTop < curTop + padding) {
        activeList.scrollTop = Math.max(0, linkTop - padding);
      } else if (linkTop + linkHeight > curTop + listHeight - padding) {
        activeList.scrollTop = Math.min(
          activeList.scrollHeight - listHeight,
          linkTop + linkHeight - listHeight + padding,
        );
      }
    }
  }, [activeId, items, isCompactViewport, mobileOpen]);

  // 窄屏展开态：Escape 关闭并归还焦点，点击面板外部自动关闭
  useEffect(() => {
    if (!mobileOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        closeMobileOpen(true);
      }
    };
    const onPointerDown = (e: PointerEvent) => {
      const root = mobileRootRef.current;
      if (root && e.target instanceof Node && !root.contains(e.target)) {
        closeMobileOpen(false);
      }
    };
    document.addEventListener("keydown", onKeyDown);
    document.addEventListener("pointerdown", onPointerDown);
    return () => {
      document.removeEventListener("keydown", onKeyDown);
      document.removeEventListener("pointerdown", onPointerDown);
    };
  }, [mobileOpen, closeMobileOpen]);

  const handleItemClick = useCallback(
    (e: ReactMouseEvent<HTMLAnchorElement>, id: string) => {
      // 保留修饰键或非左键的新标签/系统默认行为
      if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) {
        return;
      }
      e.preventDefault();
      setMobileOpen(false);

      const encodedHash = `#${encodeURIComponent(id)}`;
      if (location.hash !== encodedHash) {
        lastProgrammaticHashRef.current = encodedHash;
        navigate(
          {
            pathname: location.pathname,
            search: location.search,
            hash: encodedHash,
          },
          { state: location.state },
        );
      }

      const behavior: ScrollBehavior = prefersReducedMotionNow() ? "auto" : "smooth";
      scrollHeadingIntoPosition(id, behavior, true);
    },
    [location.hash, location.pathname, location.search, location.state, navigate, scrollHeadingIntoPosition],
  );

  const handleScrollTop = useCallback(() => {
    setMobileOpen(false);
    if (items.length > 0) {
      setActiveId(items[0].id);
      startProgrammaticScrollLock(items[0].id, "top");
    } else {
      clearProgrammaticLock();
    }
    const behavior: ScrollBehavior = prefersReducedMotionNow() ? "auto" : "smooth";
    window.scrollTo({ top: 0, behavior });
  }, [items, startProgrammaticScrollLock, clearProgrammaticLock]);

  const activeIndex = useMemo(() => {
    if (items.length === 0) return -1;
    const found = items.findIndex((it) => it.id === activeId);
    return found >= 0 ? found : 0;
  }, [items, activeId]);

  const activeItem = activeIndex >= 0 ? items[activeIndex] : null;

  return {
    items,
    activeId,
    activeIndex,
    activeItem,
    isCompactViewport,
    mobileOpen,
    setMobileOpen,
    toggleMobileOpen,
    closeMobileOpen,
    handleItemClick,
    handleScrollTop,
    desktopListRef,
    mobileRootRef,
    mobileListRef,
    mobileToggleRef,
    indicator,
    panelId,
  };
}

function TocItemList({
  controller,
  listRef,
}: {
  controller: NoteTocController;
  listRef: RefObject<HTMLDivElement | null>;
}) {
  const { items, activeId, indicator, handleItemClick } = controller;
  return (
    <div ref={listRef} className="note-toc-list">
      <div className="note-toc-track-wrap">
        <span className="note-toc-track" aria-hidden="true" />
        <span
          className="note-toc-indicator"
          aria-hidden="true"
          style={{
            top: `${indicator.top}px`,
            height: `${indicator.height}px`,
            opacity: indicator.visible ? 1 : 0,
          }}
        />
        <ol className="note-toc-items">
          {items.map((item) => {
            const isActive = item.id === activeId;
            return (
              <li key={item.id} className={`note-toc-entry is-depth-${item.depth}`}>
                <a
                  href={`#${encodeURIComponent(item.id)}`}
                  data-toc-id={item.id}
                  className={`note-toc-link is-depth-${item.depth}${isActive ? " is-active" : ""}`}
                  aria-current={isActive ? "location" : undefined}
                  onClick={(e) => handleItemClick(e, item.id)}
                >
                  {item.text}
                </a>
              </li>
            );
          })}
        </ol>
      </div>
    </div>
  );
}

export function NoteTocRail({ controller }: { controller: NoteTocController }) {
  if (controller.items.length === 0) return null;
  const { items, activeIndex, desktopListRef } = controller;
  return (
    <aside className="note-toc-rail">
      <nav className="note-toc-card" aria-label="文章目录">
        <div className="note-toc-header">
          <span className="note-toc-kicker">目录</span>
          <span
            className="note-toc-count"
            aria-label={`当前第 ${activeIndex + 1} 节，共 ${items.length} 节`}
          >
            {activeIndex + 1}/{items.length}
          </span>
        </div>
        <TocItemList controller={controller} listRef={desktopListRef} />
      </nav>
    </aside>
  );
}

export function NoteTocMobile({ controller }: { controller: NoteTocController }) {
  if (controller.items.length === 0) return null;
  const {
    items,
    activeIndex,
    activeItem,
    mobileOpen,
    toggleMobileOpen,
    handleScrollTop,
    mobileRootRef,
    mobileListRef,
    mobileToggleRef,
    panelId,
  } = controller;

  return (
    <div
      ref={mobileRootRef}
      className={`note-toc-mobile${mobileOpen ? " is-open" : ""}`}
    >
      <div className="note-toc-mobile-bar">
        <button
          ref={mobileToggleRef}
          type="button"
          className="note-toc-mobile-toggle"
          aria-expanded={mobileOpen}
          aria-controls={panelId}
          onClick={toggleMobileOpen}
        >
          <span className="note-toc-mobile-badge">目录</span>
          <span className="note-toc-mobile-current">
            {activeItem?.text ?? items[0]?.text ?? ""}
          </span>
          <span className="note-toc-count">
            {activeIndex + 1}/{items.length}
          </span>
          <svg
            className="note-toc-chevron"
            width="12"
            height="12"
            viewBox="0 0 12 12"
            fill="none"
            aria-hidden="true"
          >
            <path
              d="M2.5 4.5L6 8L9.5 4.5"
              stroke="currentColor"
              strokeWidth="1.5"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
        </button>
        <button
          type="button"
          className="note-toc-mobile-top-btn"
          onClick={handleScrollTop}
          aria-label="回到顶部"
        >
          ↑
        </button>
      </div>
      {mobileOpen && (
        <nav
          id={panelId}
          className="note-toc-mobile-panel"
          aria-label="文章目录"
        >
          <TocItemList controller={controller} listRef={mobileListRef} />
        </nav>
      )}
    </div>
  );
}
