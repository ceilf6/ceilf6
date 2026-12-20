/** 构建期与前端同构的确定性标题锚点生成器：
    严格对齐浏览器 heading.textContent 语义（剥除 <img> 等所有标签且单次反转义 HTML 实体），
    保留中日韩及 Unicode 字母数字，通过 usedIds 集合防止 "foo" + "foo" + "foo-2" 二次碰撞。 */

const HTML_ENTITY_MAP = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  "#39": "'",
};

export function stripInlineHtmlToText(inlineHtml) {
  return String(inlineHtml ?? "")
    .replace(/<[^>]+>/g, "")
    .replace(/&(amp|lt|gt|quot|#39);/g, (full, key) => HTML_ENTITY_MAP[key] ?? full);
}

export function slugifyHeadingBase(text) {
  const slug = String(text ?? "")
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "-")
    .replace(/^-+|-+$/g, "");
  return slug || "section";
}

export function createHeadingSlugger() {
  const usedIds = new Set();
  function nextSlug(text) {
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
  }
  nextSlug.reserve = (existingId) => {
    if (existingId) usedIds.add(String(existingId));
  };
  return nextSlug;
}
