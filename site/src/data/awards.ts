import raw from "./awards.json";

/** 画廊图片条目通用结构（证书画廊与光影图册共用）；src/thumb 为部署后的绝对路径。 */
export interface GalleryImage {
  src: string;
  thumb: string;
  /** viewer 展示级渲染；原件走 src */
  display: string;
  alt: string;
  /** 可选记录日期（ISO 格式 YYYY-MM-DD，光影图册用于展示日期，证书画廊留空） */
  date?: string;
  width: number;
  height: number;
  thumbWidth: number;
  thumbHeight: number;
}

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** 将画廊 ISO 日期（YYYY-MM-DD）格式化为极简点分展示口径（YYYY.MM.DD）。 */
export function formatGalleryDate(raw: string | undefined): string {
  if (!raw) return "";
  const trimmed = raw.trim();
  if (!trimmed) return "";
  return ISO_DATE_RE.test(trimmed) ? trimmed.replace(/-/g, ".") : trimmed;
}

/** 与旧 resume-awards/images.js 同构；width/height 由 site/scripts/update-image-metadata.mjs 维护，勿手改。 */
export type Award = GalleryImage;

export const awards: Award[] = raw;
