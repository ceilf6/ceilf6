export interface NoteTocItem {
  id: string;
  text: string;
  depth: 0 | 1 | 2;
}

export interface HeadingSlugger {
  (text: string): string;
  reserve(existingId: string): void;
}

export interface HeadingOffsetSample {
  id: string;
  top: number;
}

export function slugifyHeadingBase(text: string): string {
  const slug = String(text ?? "")
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "-")
    .replace(/^-+|-+$/g, "");
  return slug || "section";
}

export function createHeadingSlugger(): HeadingSlugger {
  const usedIds = new Set<string>();
  const nextSlug = ((text: string): string => {
    const base = slugifyHeadingBase(text);
    if (!usedIds.has(base)) {
      usedIds.add(base);
      return base;
    }
    let suffix = 2;
    while (usedIds.has(`${base}-${suffix}`)) {
      suffix += 1;
    }
    const candidate = `${base}-${suffix}`;
    usedIds.add(candidate);
    return candidate;
  }) as HeadingSlugger;

  nextSlug.reserve = (existingId: string) => {
    if (existingId) usedIds.add(String(existingId));
  };
  return nextSlug;
}

/**
 * 扫描正文容器内的 h2/h3/h4 构建目录项：
 * 1. 按 DOM 顺序先为所有标题消费或补齐唯一 id（与构建期 markdown.mjs 严格同构，
 *    使纯图片等无文本标题同样消费 "section"，保证后续标题碰撞编号逐项一致）；
 * 2. 过滤无可见文本的标题不进入可视目录列表；
 * 3. 按篇内最小标题层级归一化相对缩进 depth (0 | 1 | 2)。
 */
export function extractNoteTocItems(container: ParentNode | null): NoteTocItem[] {
  if (!container) return [];
  const headings = [...container.querySelectorAll<HTMLHeadingElement>("h2, h3, h4")];
  if (headings.length === 0) return [];

  const slugger = createHeadingSlugger();
  const candidates: Array<{ id: string; text: string; tagLevel: number }> = [];

  for (const el of headings) {
    const rawText = el.textContent ?? "";
    const existingId = el.getAttribute("id")?.trim() ?? "";
    let resolvedId: string;
    if (existingId) {
      slugger.reserve(existingId);
      resolvedId = existingId;
    } else {
      resolvedId = slugger(rawText);
      el.id = resolvedId;
    }

    const trimmed = rawText.replace(/\s+/g, " ").trim();
    if (!trimmed) continue;

    const tagLevel = Number(el.tagName.slice(1));
    candidates.push({
      id: resolvedId,
      text: trimmed,
      tagLevel: Number.isFinite(tagLevel) ? tagLevel : 2,
    });
  }

  if (candidates.length === 0) return [];
  const minTagLevel = Math.min(...candidates.map((c) => c.tagLevel));

  return candidates.map((c) => ({
    id: c.id,
    text: c.text,
    depth: Math.min(2, Math.max(0, c.tagLevel - minTagLevel)) as 0 | 1 | 2,
  }));
}

/**
 * 在指定正文容器内部按精确 id 查找标题元素：
 * 绝不拼接未转义的 `#${id}` CSS 选择器（兼容存量文章 `1-运行外壳-获取输入` 等数字开头 id），
 * 同时严格限制在正文容器内，防止外部同 id 节点被误命中。
 */
export function findNoteHeadingById(
  container: ParentNode | null,
  targetId: string,
): HTMLHeadingElement | null {
  if (!container || !targetId) return null;
  const headings = container.querySelectorAll<HTMLHeadingElement>("h2, h3, h4");
  for (const el of headings) {
    if (el.id === targetId) return el;
  }
  return null;
}

/** 安全解码 URL `#hash`：对空锚点或畸形百分号编码返回 null 而不抛异常。 */
export function decodeHashTarget(hash: string): string | null {
  const raw = String(hash ?? "").replace(/^#/, "").trim();
  if (!raw) return null;
  try {
    const decoded = decodeURIComponent(raw).trim();
    return decoded || null;
  } catch {
    return null;
  }
}

/**
 * 根据各标题相对视口顶部的偏移量计算当前激活章节：
 * - 当用户已真实滚动且抵达页面最底部（`isAtPageBottom`）时直接激活最后一节，
 *   避免短文末尾小节高度不足一屏而停留在激活线下方无法高亮；
 * - 常规位置取最后一个 `top <= activationOffsetPx` 的章节，首节越线前默认取首节。
 */
export function pickActiveHeadingId(
  headings: ReadonlyArray<HeadingOffsetSample>,
  options: { activationOffsetPx: number; isAtPageBottom: boolean },
): string | null {
  if (headings.length === 0) return null;
  if (options.isAtPageBottom) {
    return headings[headings.length - 1].id;
  }
  let active = headings[0].id;
  for (const sample of headings) {
    if (sample.top <= options.activationOffsetPx) {
      active = sample.id;
    } else {
      break;
    }
  }
  return active;
}
