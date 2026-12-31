import { useEffect, useRef, useState } from "react";
import { useLocation, useNavigate, useSearchParams } from "react-router";
import { albums } from "../data/albums";
import { awards, formatGalleryDate, type GalleryImage } from "../data/awards";
import { PageTransition } from "../components/PageTransition";
import { resumeFxProbe, suspendFxProbe } from "../fx/quality";
import "./Viewer.css";

export type ViewerCollection = "awards" | "albums";

interface ViewerCollectionConfig {
  items: readonly GalleryImage[];
  allowedFrom: readonly string[];
  defaultFrom: string;
  titlePrefix: string;
  loadingText: string;
}

const VIEWER_COLLECTIONS: Readonly<Record<ViewerCollection, ViewerCollectionConfig>> = {
  awards: {
    items: awards,
    allowedFrom: ["/", "/awards"],
    defaultFrom: "/",
    titlePrefix: "王景宏 · 证书画廊",
    loadingText: "加载奖状中",
  },
  albums: {
    items: albums,
    allowedFrom: ["/albums"],
    defaultFrom: "/albums",
    titlePrefix: "王景宏 · 光影图册",
    loadingText: "加载图片中",
  },
};

/** ?img=N 是对外契约（README 深链 0 基索引）：非纯数字或越界一律 -1 → 错误态 */
function parseIndex(raw: string | null, length: number): number {
  if (raw === null || !/^\d+$/.test(raw)) return -1;
  const n = Number(raw);
  return n >= 0 && n < length ? n : -1;
}

/** 仅接受站内画廊来源白名单，防止伪造外站或未知路径开放重定向 */
function resolveViewerFrom(state: unknown, config: ViewerCollectionConfig): string {
  if (typeof state === "object" && state !== null && "from" in state) {
    const from = (state as { from?: unknown }).from;
    if (typeof from === "string" && config.allowedFrom.includes(from)) return from;
  }
  return config.defaultFrom;
}

export default function Viewer({
  collection = "awards",
}: {
  collection?: ViewerCollection;
}) {
  const config = VIEWER_COLLECTIONS[collection];
  const { items } = config;
  const location = useLocation();
  const [params, setParams] = useSearchParams();
  const navigate = useNavigate();
  const fromRef = useRef<string>(resolveViewerFrom(location.state, config));
  const index = parseIndex(params.get("img"), items.length);
  const item = index >= 0 ? items[index] : null;
  const canNavigate = items.length > 1;
  const [imgState, setImgState] = useState<"loading" | "loaded" | "error">("loading");
  const touchStart = useRef({ x: 0, y: 0 });

  const show = (i: number) => {
    setImgState("loading");
    setParams({ img: String(i) }, { replace: true, state: { from: fromRef.current } });
  };
  // 错误态（index=-1）也可导航：对齐旧站从 currentIndex=-1 出发 prev→末张、next→0；
  // 单图集下仅 1 张图时不触发切图重载（错误态除外，允许导航恢复到 0）
  const prev = () => {
    if (!canNavigate && index === 0) return;
    show(index <= 0 ? items.length - 1 : index - 1);
  };
  const next = () => {
    if (!canNavigate && index === 0) return;
    show(index >= items.length - 1 ? 0 : index + 1);
  };
  const close = () => navigate(fromRef.current);

  // 查看器解码大图会拖慢帧率：停留期间暂停全站动效帧率采样，离开后重新采样
  useEffect(() => {
    suspendFxProbe();
    return () => resumeFxProbe();
  }, []);

  useEffect(() => {
    document.title = item ? `${config.titlePrefix} · ${item.alt}` : config.titlePrefix;
  }, [config.titlePrefix, item]);

  // 关键：不带依赖数组、每渲染重绑——react-router v8 非 data-router 模式下
  // useNavigate/setParams 引用不稳定，锁死依赖会产生过期闭包（P8 评审已确认）
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") close();
      else if (e.key === "ArrowLeft") prev();
      else if (e.key === "ArrowRight") next();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  });

  // 触摸滑动同理每渲染重绑；起点存 ref 跨渲染保留。
  // 阈值与 passive:true 照抄旧 viewer.html 393–419 行（监听挂 document，旧站如此）
  useEffect(() => {
    const onTouchStart = (e: TouchEvent) => {
      touchStart.current = { x: e.touches[0].clientX, y: e.touches[0].clientY };
    };
    const onTouchEnd = (e: TouchEvent) => {
      const dx = e.changedTouches[0].clientX - touchStart.current.x;
      const dy = e.changedTouches[0].clientY - touchStart.current.y;
      // 水平滑动距离 > 50px 且水平位移大于垂直位移才触发
      if (Math.abs(dx) > 50 && Math.abs(dx) > Math.abs(dy)) {
        if (dx < 0) {
          next();
        } else {
          prev();
        }
      }
    };
    document.addEventListener("touchstart", onTouchStart, { passive: true });
    document.addEventListener("touchend", onTouchEnd, { passive: true });
    return () => {
      document.removeEventListener("touchstart", onTouchStart);
      document.removeEventListener("touchend", onTouchEnd);
    };
  });

  const showError = !item || imgState === "error";
  const showLoading = item !== null && imgState === "loading";
  const formattedDate = formatGalleryDate(item?.date);

  return (
    <PageTransition testId="page-viewer">
      <div className="viewer-screen">
        {canNavigate && (
          <button
            className="nav-btn prev"
            title="上一张 (←)"
            onClick={(e) => {
              e.stopPropagation();
              prev();
            }}
          >
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
              <path d="M15 18l-6-6 6-6" />
            </svg>
          </button>
        )}
        {canNavigate && (
          <button
            className="nav-btn next"
            title="下一张 (→)"
            onClick={(e) => {
              e.stopPropagation();
              next();
            }}
          >
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
              <path d="M9 18l6-6-6-6" />
            </svg>
          </button>
        )}

        <div className="viewer">
          {item && showLoading && (
            /* 渐进加载：缩略图（画廊里大概率已有缓存）先顶上，展示图到位后替换 */
            <img
              className="viewer-preview"
              src={item.thumb}
              alt=""
              aria-hidden="true"
            />
          )}
          {item && (
            <img
              src={item.display}
              alt={item.alt}
              style={{ display: imgState === "loaded" ? "block" : "none" }}
              onLoad={() => setImgState("loaded")}
              onError={() => setImgState("error")}
              onClick={close}
            />
          )}
          {showLoading && <div className="loading">{config.loadingText}</div>}
          {showError && <div className="error">图片未找到</div>}
        </div>
        {item && imgState === "loaded" && formattedDate && (
          <time
            className="viewer-date"
            dateTime={item.date?.trim()}
            onClick={(e) => e.stopPropagation()}
          >
            {formattedDate}
          </time>
        )}
        {item && imgState === "loaded" && (
          <a
            className="original-link"
            href={item.src}
            target="_blank"
            rel="noopener noreferrer"
            onClick={(e) => e.stopPropagation()}
          >
            查看原件
          </a>
        )}
      </div>
    </PageTransition>
  );
}
