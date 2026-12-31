import { useLayoutEffect, useRef, useState } from "react";
import { useLocation, useNavigate } from "react-router";
import { awards, formatGalleryDate, type GalleryImage } from "../data/awards";
import { RippleOverlay } from "../fx/RippleOverlay";
import "./WaterfallGallery.css";

const ROW_GAP = 24; // 与旧站 resizeCard 的 +24 一致（gap 补偿）

type LoadState = "loading" | "loaded" | "error";

export interface WaterfallGalleryProps {
  items?: readonly GalleryImage[];
  viewerPath?: string;
  itemLabel?: string;
}

/** 旧站 getDisplaySize/resizeCard/reserveCardSpace 的等价实现：
    span 由「manifest 尺寸比 × 容器实宽」算出，manifest 恒有缩略图尺寸（P4 测试保证），
    因此不必等 img onload 再用 naturalWidth 兜底重算；窗口 resize 监听换成 ResizeObserver。
    loader 节点常驻，只有文案随状态切换，靠 CSS 淡出（与 ReadmeCards 同款处理）。 */
function GalleryCard({
  item,
  index,
  from,
  viewerPath,
  itemLabel,
}: {
  item: GalleryImage;
  index: number;
  from: string;
  viewerPath: string;
  itemLabel: string;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const mediaRef = useRef<HTMLDivElement>(null);
  const metaRef = useRef<HTMLDivElement>(null);
  const [state, setState] = useState<LoadState>("loading");
  const navigate = useNavigate();
  const openViewer = () => navigate(`${viewerPath}?img=${index}`, { state: { from } });

  const formattedDate = formatGalleryDate(item.date);
  const hasMeta = formattedDate.length > 0;

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const apply = () => {
      const ratio =
        (item.thumbHeight || item.height) / (item.thumbWidth || item.width);
      if (hasMeta) {
        const mediaWidth = mediaRef.current?.offsetWidth || el.clientWidth || el.offsetWidth;
        const metaHeight = metaRef.current?.offsetHeight ?? 0;
        const borderY = Math.max(0, el.offsetHeight - el.clientHeight);
        el.style.gridRowEnd = `span ${Math.ceil(mediaWidth * ratio + metaHeight + borderY + ROW_GAP)}`;
      } else {
        el.style.gridRowEnd = `span ${Math.ceil(el.offsetWidth * ratio + ROW_GAP)}`;
      }
    };
    apply();
    const ro = new ResizeObserver(apply);
    ro.observe(el);
    if (metaRef.current) ro.observe(metaRef.current);
    return () => ro.disconnect();
  }, [hasMeta, item]);

  const mediaNodes = (
    <>
      <div className="card-loader" aria-hidden="true">
        {state === "error" ? "加载失败" : state === "loading" ? "加载中" : null}
      </div>
      <img
        alt={item.alt}
        /* 首屏前三张 eager+首张高优先级：lazy 会被浏览器降权，拖累 LCP */
        loading={index < 3 ? "eager" : "lazy"}
        fetchPriority={index === 0 ? "high" : undefined}
        decoding="async"
        src={item.thumb || item.src}
        onLoad={() => setState("loaded")}
        onError={() => setState("error")}
      />
    </>
  );

  return (
    <div
      ref={ref}
      className={`card is-${state}${hasMeta ? " has-meta" : ""}`}
      role="button"
      tabIndex={0}
      aria-label={
        hasMeta
          ? `查看${itemLabel}：${item.alt}（${formattedDate}）`
          : `查看${itemLabel}：${item.alt}`
      }
      style={
        hasMeta
          ? undefined
          : { aspectRatio: `${item.thumbWidth} / ${item.thumbHeight}` }
      }
      onClick={openViewer}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          openViewer();
        }
      }}
    >
      {hasMeta ? (
        <>
          <div
            ref={mediaRef}
            className="card-media"
            style={{ aspectRatio: `${item.thumbWidth} / ${item.thumbHeight}` }}
          >
            {mediaNodes}
          </div>
          <div ref={metaRef} className="card-meta">
            <time className="card-date" dateTime={item.date?.trim()}>
              {formattedDate}
            </time>
          </div>
        </>
      ) : (
        mediaNodes
      )}
    </div>
  );
}

export function WaterfallGallery({
  items = awards,
  viewerPath = "/awards/viewer",
  itemLabel = "证书",
}: WaterfallGalleryProps) {
  const ref = useRef<HTMLDivElement>(null);
  const { pathname } = useLocation();
  return (
    <div ref={ref} className="gallery waterfall active">
      {items.map((item, i) => (
        <GalleryCard
          key={item.src}
          item={item}
          index={i}
          from={pathname}
          viewerPath={viewerPath}
          itemLabel={itemLabel}
        />
      ))}
      <RippleOverlay containerRef={ref} />
    </div>
  );
}
