/**
 * 极光对比度脚本的主题切换工具：在页面内按稳定的 data-theme-id 点选主题，
 * 并在采样前核对切换结果。浏览器编排与像素采样留在 verify-aurora-contrast.mjs。
 */

/** 非默认主题的极光 uSign 期望值：森林加色（1），海滩减色（-1） */
export const THEME_EXPECTED_AURORA_SIGN = Object.freeze({ forest: 1, shore: -1 });
export const DEFAULT_SWITCH_THEMES = Object.freeze(["forest", "shore"]);

/**
 * 生成在页面内点击主题选项的表达式。按稳定的 data-theme-id 查询，不依赖展示名；
 * 等待颜色过渡后返回 <html> 上实际生效的 data-theme，供 Node 端核对。
 */
export function buildThemeSwitchExpression(themeId) {
  const id = JSON.stringify(String(themeId));
  return `(() => {
    const trigger = document.querySelector('button[aria-label="切换主题"]');
    if (!trigger) throw new Error("未找到顶栏切换主题按钮");
    if (trigger.getAttribute("aria-expanded") !== "true") trigger.click();
    const opt = document.querySelector('[role="radio"][data-theme-id="' + CSS.escape(${id}) + '"]');
    if (!opt) throw new Error("未找到主题选项: " + ${id});
    opt.click();
    return new Promise((r) =>
      setTimeout(
        () => requestAnimationFrame(() => requestAnimationFrame(() => r(document.documentElement.dataset.theme ?? null))),
        260,
      ),
    );
  })()`;
}

/**
 * 解析 --themes=a,b。省略参数时返回 undefined，沿用默认的 forest/shore；
 * 显式传入空列表会让切换与采样循环执行零次却报告通过，因此直接报参数错误。
 */
export function parseThemesArg(argv) {
  const args = argv.filter((a) => a.startsWith("--themes="));
  if (args.length === 0) return undefined;
  if (args.length > 1) {
    throw new Error("--themes= 只能传一次，请写成 --themes=forest,shore");
  }
  const [arg] = args;
  const themes = arg
    .slice("--themes=".length)
    .split(",")
    .map((t) => t.trim())
    .filter(Boolean);
  if (themes.length === 0) {
    throw new Error("--themes= 不能为空：省略该参数即使用默认主题 forest,shore");
  }
  validateSwitchThemes(themes);
  return themes;
}

/**
 * 在启动静态服务与浏览器之前校验待切换主题：只接受有极光符号期望值的待切换主题。
 * midnight 是极光 WebGL 加色回归固定采样基线（由 verify-aurora-contrast.mjs 显式写入 Cookie 采样，与运行期新访客默认主题 shore 解耦），不能再列入切换列表。
 */
export function validateSwitchThemes(themes) {
  if (!Array.isArray(themes) || themes.length === 0) {
    throw new Error("themes 至少包含一个待切换的主题，否则非默认主题不会被采样");
  }
  const allowed = Object.keys(THEME_EXPECTED_AURORA_SIGN);
  for (const id of themes) {
    if (id === "midnight") {
      throw new Error("midnight 是基线主题，每次都会自动采样；--themes= 只可列出 " + allowed.join("、"));
    }
    if (!Object.hasOwn(THEME_EXPECTED_AURORA_SIGN, id)) {
      throw new Error(`未知主题 ${JSON.stringify(id)}：--themes= 只可列出 ${allowed.join("、")}`);
    }
  }
  if (new Set(themes).size !== themes.length) {
    throw new Error("--themes= 含重复主题");
  }
}

/** 切换求值抛错或实际主题与目标不符时立即失败，绝不在旧主题上继续采样 */
export function assertThemeSwitched(evalRes, themeId, label = "") {
  const where = label ? `${label} / ${themeId}` : themeId;
  if (!evalRes || evalRes.exceptionDetails) {
    throw new Error(
      `主题切换执行异常 (${where}): ${JSON.stringify(evalRes?.exceptionDetails ?? evalRes)}`,
    );
  }
  const actual = evalRes.result?.value;
  if (actual !== themeId) {
    throw new Error(`主题切换未生效 (${where}): 期望 ${themeId}，实际 ${JSON.stringify(actual)}`);
  }
}
