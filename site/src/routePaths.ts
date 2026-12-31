/**
 * 站内路由判断的唯一来源：顶栏显隐与主题装饰显隐共用，避免各写一份后口径漂移。
 * 旧站 .html 直链（/viewer.html、/index.html）与新路由按同一页面处理。
 */
import { CREATION_WORK_SLUGS } from "./data/creationWorks";

/** 按段解码百分号编码；段内解出的 `/` 重新编码为 %2F，任一段出现非法编码时与 React Router decodePath 一致整串保持原样 */
export function decodePathPreservingEncodedSlashes(pathname: string): string {
  try {
    return pathname
      .split("/")
      .map((segment) => decodeURIComponent(segment).replace(/\//g, "%2F"))
      .join("/");
  } catch {
    return pathname;
  }
}

/**
 * 按 React Router 的匹配语义归一化路径：按字面 `/` 分段后逐段解码百分号编码
 * （/v%69ewer 与 /viewer 匹配同一路由，而段内的 %2F 不是路径分隔符），
 * 再去掉末尾斜杠并转小写；根路径归一化为空串。
 */
export function normalizePath(pathname: string): string {
  return decodePathPreservingEncodedSlashes(pathname).replace(/\/+$/, "").toLowerCase();
}

/** 沉浸式图廊查看器：规范路径 /awards/viewer、/albums/viewer 与旧链 /viewer、/viewer.html */
export function isViewerPath(pathname: string): boolean {
  const p = normalizePath(pathname);
  return (
    p === "/awards/viewer" ||
    p === "/albums/viewer" ||
    p === "/viewer" ||
    p === "/viewer.html"
  );
}

/** 首页：/ 与旧直链 /index.html */
export function isHomePath(pathname: string): boolean {
  const p = normalizePath(pathname);
  return p === "" || p === "/index.html";
}

/** 研究创作静态作品详情页：/creation/:slug（仅限已注册在 CREATION_WORK_SLUGS 的作品，不含 /creation/online） */
export function isCreationWorkPath(pathname: string): boolean {
  const p = normalizePath(pathname);
  const match = /^\/creation\/([^/]+)$/.exec(p);
  if (!match) return false;
  return CREATION_WORK_SLUGS.has(match[1]);
}

/** 研究创作栏目路由：/creation、/creation/online、/creation/harness-study、/creation/random、/creation/online/:slug 与已知作品 /creation/:slug */
export function isCreationPath(pathname: string): boolean {
  const p = normalizePath(pathname);
  return (
    p === "/creation" ||
    p === "/creation/online" ||
    p === "/creation/harness-study" ||
    p === "/creation/random" ||
    /^\/creation\/online\/[^/]+$/.test(p) ||
    isCreationWorkPath(pathname)
  );
}

/**
 * 由 PageTransition 包裹、切换时有退场动画的页面路由。其余路径（/viewer、/viewer.html、
 * /tokensig、/index.html、/blog.html、/vlog.html 及未知路径）是不挂 PageTransition 的重定向路由，
 * 离开时没有退场动画。
 */
export function hasPageTransition(pathname: string): boolean {
  const p = normalizePath(pathname);
  return (
    p === "" ||
    isCreationPath(pathname) ||
    p === "/awards" ||
    p === "/awards/viewer" ||
    p === "/albums" ||
    p === "/albums/viewer" ||
    p === "/blog" ||
    p === "/vlog" ||
    p === "/workshop" ||
    p === "/workshop/tokensig" ||
    p === "/workshop/git-wrapped" ||
    /^\/blog\/[^/]+$/.test(p)
  );
}

/** 二级页全局装饰层是否显示：首页有自己的首幕与窗帘两份装饰，查看器不挂装饰 */
export function showsGlobalDecor(pathname: string): boolean {
  return !isHomePath(pathname) && !isViewerPath(pathname);
}
