import raw from "./awards.json";

/** 画廊图片条目通用结构（证书画廊与光影图册共用）；src/thumb 为部署后的绝对路径。 */
export interface GalleryImage {
  src: string;
  thumb: string;
  /** viewer 展示级渲染；原件走 src */
  display: string;
  alt: string;
  width: number;
  height: number;
  thumbWidth: number;
  thumbHeight: number;
}

/** 与旧 resume-awards/images.js 同构；width/height 由 site/scripts/update-image-metadata.mjs 维护，勿手改。 */
export type Award = GalleryImage;

export const awards: Award[] = raw;
