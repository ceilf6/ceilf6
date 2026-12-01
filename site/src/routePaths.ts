/**
 * 站内路由判断的唯一来源：顶栏显隐与主题装饰显隐共用，避免各写一份后口径漂移。
 * 旧站 .html 直链（/viewer.html、/index.html）与新路由按同一页面处理。
 */

/** 解码单个路径段；段内解出的 `/` 重新编码为 %2F，非法编码保持原样 */
function decodeSegment(segment: string): string {
  try {
    return decodeURIComponent(segment).replace(/\//g, "%2F");
  } catch {
    return segment;
  }
}

/**
 * 按 React Router 的匹配语义归一化路径：按字面 `/` 分段后逐段解码百分号编码
 * （/v%69ewer 与 /viewer 匹配同一路由，而段内的 %2F 不是路径分隔符），
 * 再去掉末尾斜杠并转小写；根路径归一化为空串。
 */
export function normalizePath(pathname: string): string {
  return pathname.split("/").map(decodeSegment).join("/").replace(/\/+$/, "").toLowerCase();
}

/** 沉浸式证书查看器：/viewer 与旧直链 /viewer.html */
export function isViewerPath(pathname: string): boolean {
  const p = normalizePath(pathname);
  return p === "/viewer" || p === "/viewer.html";
}

/** 首页：/ 与旧直链 /index.html */
export function isHomePath(pathname: string): boolean {
  const p = normalizePath(pathname);
  return p === "" || p === "/index.html";
}
