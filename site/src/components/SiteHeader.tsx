import {
  useEffect,
  useRef,
  useState,
  type FocusEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent,
} from "react";
import { Link, useLocation } from "react-router";
import { GITHUB_URL } from "../data/site";
import { useSession } from "../session/SessionProvider";
import { THEME_OPTIONS, useTheme, type ThemeId } from "../theme/theme";
import { AccountPanel } from "./AccountPanel";
import "./SiteHeader.css";

/** 主题图标的线性路径：星夜为新月加一颗小星，森林为叶片，海滩为遮阳伞。颜色全部继承 currentColor。 */
const THEME_ICON_PATHS: Readonly<Record<ThemeId, readonly string[]>> = {
  midnight: [
    "M20 14.5A8 8 0 1 1 9.5 4a6.5 6.5 0 0 0 10.5 10.5z",
    "M17.5 3v3M16 4.5h3",
  ],
  forest: ["M5 19c0-8.5 5.5-14 14-14 0 8.5-5.5 14-14 14z", "M5 19l8.5-8.5"],
  shore: ["M3 12a9 9 0 0 1 18 0z", "M12 12v7a2 2 0 0 1-4 0", "M12 1.5v1.5"],
};

function ThemeIcon({ theme, size }: { theme: ThemeId; size: number }) {
  return (
    <svg
      viewBox="0 0 24 24"
      width={size}
      height={size}
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      data-icon={theme}
    >
      {THEME_ICON_PATHS[theme].map((d) => (
        <path key={d} d={d} />
      ))}
    </svg>
  );
}

interface NavItem {
  label: string;
  shortLabel: string;
  to: string;
  matches: (pathname: string) => boolean;
}

const NAV_ITEMS: readonly NavItem[] = [
  {
    label: "首页",
    shortLabel: "首页",
    to: "/",
    matches: (pathname) => pathname === "/",
  },
  {
    label: "研究创作",
    shortLabel: "创作",
    to: "/creation",
    matches: (pathname) =>
      pathname === "/creation" || pathname.startsWith("/creation/"),
  },
  {
    label: "博客论坛",
    shortLabel: "博客",
    to: "/blog",
    matches: (pathname) => pathname === "/blog" || pathname.startsWith("/blog/"),
  },
  {
    label: "项目视频",
    shortLabel: "视频",
    to: "/vlog",
    matches: (pathname) => pathname === "/vlog" || pathname.startsWith("/vlog/"),
  },
  {
    label: "证书画廊",
    shortLabel: "证书",
    to: "/awards",
    matches: (pathname) =>
      pathname === "/awards" || pathname.startsWith("/awards/"),
  },
  {
    label: "光影图册",
    shortLabel: "图册",
    to: "/albums",
    matches: (pathname) =>
      pathname === "/albums" || pathname.startsWith("/albums/"),
  },
  {
    label: "数字工坊",
    shortLabel: "工坊",
    to: "/workshop",
    matches: (pathname) =>
      pathname === "/workshop" ||
      pathname.startsWith("/workshop/") ||
      pathname === "/tokensig" ||
      pathname.startsWith("/tokensig/"),
  },
];

export function SiteHeader() {
  const location = useLocation();
  const { status, session } = useSession();
  const { theme, setTheme } = useTheme();
  const [scrolled, setScrolled] = useState(
    () => typeof window !== "undefined" && window.scrollY > 8,
  );
  const [themeOpen, setThemeOpen] = useState(false);
  const [navScrollable, setNavScrollable] = useState(false);

  const navRef = useRef<HTMLElement | null>(null);
  const themeContainerRef = useRef<HTMLDivElement | null>(null);
  const themeTriggerRef = useRef<HTMLButtonElement | null>(null);
  const radioRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const pointerDownInsideThemeRef = useRef(false);

  useEffect(() => {
    const syncScrollState = () => {
      setScrolled(window.scrollY > 8);
    };
    syncScrollState();
    window.addEventListener("scroll", syncScrollState, { passive: true });
    return () => {
      window.removeEventListener("scroll", syncScrollState);
    };
  }, [location.pathname]);

  useEffect(() => {
    const navEl = navRef.current;
    if (!navEl || typeof window === "undefined") return;

    const checkOverflow = () => {
      const current = navRef.current;
      if (!current) return;
      const overflowing = current.scrollWidth > current.clientWidth + 1;
      setNavScrollable((prev) => (prev === overflowing ? prev : overflowing));
    };

    checkOverflow();
    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined") {
      observer = new ResizeObserver(checkOverflow);
      observer.observe(navEl);
      if (navEl.parentElement) {
        observer.observe(navEl.parentElement);
      }
    }
    window.addEventListener("resize", checkOverflow, { passive: true });
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", checkOverflow);
    };
  }, []);

  useEffect(() => {
    setThemeOpen(false);
  }, [location.pathname, location.search, location.hash, location.key]);

  useEffect(() => {
    if (!themeOpen) return;

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        setThemeOpen(false);
        themeTriggerRef.current?.focus();
      }
    };

    const handleOutsideDown = (event: PointerEvent) => {
      const root = themeContainerRef.current;
      if (!root) return;
      if (event.target instanceof Node && !root.contains(event.target)) {
        setThemeOpen(false);
      }
    };

    document.addEventListener("keydown", handleKeyDown);
    document.addEventListener("pointerdown", handleOutsideDown);

    return () => {
      document.removeEventListener("keydown", handleKeyDown);
      document.removeEventListener("pointerdown", handleOutsideDown);
    };
  }, [themeOpen]);

  const isTransparent = location.pathname === "/" && !scrolled;
  const nextTarget = `${location.pathname}${location.search}`;
  const loginHref = `/accounts/login/?next=${encodeURIComponent(nextTarget)}`;

  const handleHomeClick = (event: MouseEvent<HTMLAnchorElement>) => {
    if (
      event.metaKey ||
      event.ctrlKey ||
      event.shiftKey ||
      event.altKey ||
      event.button !== 0
    ) {
      return;
    }
    if (location.pathname !== "/") return;
    event.preventDefault();
    const prefersReducedMotion =
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    window.scrollTo({
      top: 0,
      behavior: prefersReducedMotion ? "auto" : "smooth",
    });
  };

  const handleThemeTriggerClick = () => {
    setThemeOpen((prev) => !prev);
  };

  const markPointerDownInsideTheme = () => {
    pointerDownInsideThemeRef.current = true;
    setTimeout(() => {
      pointerDownInsideThemeRef.current = false;
    }, 0);
  };

  const handleThemeContainerBlur = (event: FocusEvent<HTMLDivElement>) => {
    const root = themeContainerRef.current;
    if (!root || !themeOpen) return;

    const nextFocused = event.relatedTarget;
    if (nextFocused instanceof Node) {
      if (!root.contains(nextFocused)) {
        setThemeOpen(false);
      }
      return;
    }

    if (pointerDownInsideThemeRef.current) {
      return;
    }

    queueMicrotask(() => {
      const currentRoot = themeContainerRef.current;
      if (!currentRoot) return;
      if (!currentRoot.contains(document.activeElement)) {
        setThemeOpen(false);
      }
    });
  };

  const selectAndFocusIndex = (targetIdx: number) => {
    const normalizedIdx =
      ((targetIdx % THEME_OPTIONS.length) + THEME_OPTIONS.length) %
      THEME_OPTIONS.length;
    const option = THEME_OPTIONS[normalizedIdx];
    setTheme(option.id);
    radioRefs.current[normalizedIdx]?.focus();
  };

  const handleRadioKeyDown = (
    event: ReactKeyboardEvent<HTMLButtonElement>,
    idx: number,
  ) => {
    if (event.key === "ArrowDown" || event.key === "ArrowRight") {
      event.preventDefault();
      selectAndFocusIndex(idx + 1);
    } else if (event.key === "ArrowUp" || event.key === "ArrowLeft") {
      event.preventDefault();
      selectAndFocusIndex(idx - 1);
    } else if (event.key === "Home") {
      event.preventDefault();
      selectAndFocusIndex(0);
    } else if (event.key === "End") {
      event.preventDefault();
      selectAndFocusIndex(THEME_OPTIONS.length - 1);
    }
  };

  const handleSelectTheme = (id: ThemeId) => {
    setTheme(id);
  };

  return (
    <header
      className={`site-header ${isTransparent ? "is-transparent" : "is-frosted"}`}
    >
      <div className="site-header-inner">
        <nav
          ref={navRef}
          className={`site-header-nav${navScrollable ? " is-scrollable" : ""}`}
          aria-label="主导航"
        >
          {NAV_ITEMS.map((item) => {
            const active = item.matches(location.pathname);
            return (
              <Link
                key={item.to}
                to={item.to}
                aria-label={item.label}
                data-short-label={item.shortLabel}
                className={`site-header-nav-link${active ? " is-active" : ""}`}
                aria-current={active ? "page" : undefined}
                onClick={item.to === "/" ? handleHomeClick : undefined}
              >
                <span className="site-header-nav-label">{item.label}</span>
              </Link>
            );
          })}
        </nav>

        <div className="site-header-actions">
          <div
            ref={themeContainerRef}
            className="site-theme-disclosure"
            onPointerDownCapture={markPointerDownInsideTheme}
            onBlur={handleThemeContainerBlur}
          >
            <button
              ref={themeTriggerRef}
              type="button"
              className="site-header-theme-trigger"
              aria-label="切换主题"
              aria-expanded={themeOpen}
              aria-controls="site-theme-panel"
              onClick={handleThemeTriggerClick}
            >
              <ThemeIcon theme={theme} size={18} />
            </button>

            <div
              id="site-theme-panel"
              className="site-theme-panel account-panel-frosted"
              hidden={!themeOpen}
            >
              <div
                role="radiogroup"
                aria-label="站点主题"
                className="site-theme-radiogroup"
              >
                {THEME_OPTIONS.map((option, idx) => {
                  const active = option.id === theme;
                  return (
                    <button
                      key={option.id}
                      ref={(el) => {
                        radioRefs.current[idx] = el;
                      }}
                      type="button"
                      role="radio"
                      aria-checked={active}
                      aria-label={option.label}
                      data-theme-id={option.id}
                      tabIndex={active ? 0 : -1}
                      className={`site-theme-option${active ? " is-active" : ""}`}
                      onClick={() => handleSelectTheme(option.id)}
                      onKeyDown={(event) => handleRadioKeyDown(event, idx)}
                    >
                      <span className="site-theme-option-icon" aria-hidden="true">
                        <ThemeIcon theme={option.id} size={16} />
                      </span>
                      <span className="site-theme-option-label">
                        {option.label}
                      </span>
                      {active && (
                        <svg
                          className="site-theme-option-check"
                          data-check=""
                          viewBox="0 0 24 24"
                          width="14"
                          height="14"
                          fill="none"
                          stroke="currentColor"
                          strokeWidth="2.2"
                          strokeLinecap="round"
                          strokeLinejoin="round"
                          aria-hidden="true"
                        >
                          <path d="M5 12.5l4.5 4.5L19 7.5" />
                        </svg>
                      )}
                    </button>
                  );
                })}
              </div>
            </div>
          </div>

          <a
            href={GITHUB_URL}
            target="_blank"
            rel="noopener noreferrer"
            aria-label="GitHub 主页（新窗口打开）"
            className="site-header-github"
          >
            <svg
              viewBox="0 0 24 24"
              width="20"
              height="20"
              fill="currentColor"
              aria-hidden="true"
            >
              <path d="M12 .5C5.65.5.5 5.65.5 12a11.5 11.5 0 0 0 7.86 10.92c.58.1.79-.25.79-.56v-2.02c-3.2.7-3.88-1.38-3.88-1.38-.52-1.33-1.28-1.68-1.28-1.68-1.05-.72.08-.7.08-.7 1.16.08 1.77 1.19 1.77 1.19 1.03 1.77 2.7 1.26 3.36.96.1-.75.4-1.26.73-1.55-2.55-.29-5.24-1.28-5.24-5.69 0-1.26.45-2.29 1.19-3.1-.12-.29-.52-1.46.11-3.05 0 0 .97-.31 3.18 1.18a11.05 11.05 0 0 1 5.8 0c2.2-1.49 3.17-1.18 3.17-1.18.63 1.59.23 2.76.11 3.05.74.81 1.19 1.84 1.19 3.1 0 4.42-2.7 5.39-5.27 5.68.42.36.78 1.06.78 2.14v3.17c0 .31.21.67.8.56A11.5 11.5 0 0 0 23.5 12C23.5 5.65 18.35.5 12 .5Z" />
            </svg>
          </a>

          {status === "loading" || status === "idle" ? (
            <span
              className="site-header-account-skeleton"
              aria-hidden="true"
            />
          ) : status === "error" || !session || !session.user ? (
            <a href={loginHref} className="site-header-login">
              登录
            </a>
          ) : (
            <AccountPanel
              user={session.user}
              csrfToken={session.csrfToken}
              nextTarget={nextTarget}
              forceClosed={themeOpen}
              onOpen={() => setThemeOpen(false)}
            />
          )}
        </div>
      </div>
    </header>
  );
}
