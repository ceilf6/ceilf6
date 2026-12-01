/**
 * 站内路由判断的唯一来源：顶栏显隐与主题装饰显隐共用，避免各写一份后口径漂移。
 * 旧站 .html 直链（/viewer.html、/index.html）与新路由按同一页面处理。
 */

/**
 * 先按 React Router 的匹配语义解码百分号编码（如 /v%69ewer 与 /viewer 匹配同一路由），
 * 再去掉末尾斜杠并转小写；根路径归一化为空串。非法编码保持原样。
 */
export function normalizePath(pathname: string): string {
  let decoded = pathname;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    // 非法的百分号序列：React Router 同样按原串匹配
  }
  return decoded.replace(/\/+$/, "").toLowerCase();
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
