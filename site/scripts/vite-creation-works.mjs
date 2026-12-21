import { readFileSync } from "node:fs";

/**
 * `/content/creations/*.json?meta` ➔ 仅导出 `/creation` 总览卡片与路由校验所需的轻量元数据
 * （保留定稿单轨的 `audioSrc` 与 `durationSec`，剥离各阶段长篇 `story` 与整套双语 `lyrics`）。
 *
 * 与 `vite-md-notes.mjs` 的 `?meta` 同构：裸 `.json` 仅由懒加载的 `CreationWork` 详情分包通过
 * `creationWorksDetail.ts` 引入，`?meta` 由主入口包 `creationWorks.ts` 引入，两个模块 ID 物理分离，
 * 避免新增音乐作品时将长篇演进故事与双语时间轴歌词打入全站首页主入口包 `index-*.js`。
 */
export function creationWorksMeta() {
  return {
    name: "creation-works-meta",
    enforce: "pre",
    load(id) {
      const [file, query] = id.split("?");
      if (!/\/content\/creations\/[^/]+\.json$/.test(file)) return null;
      if (!query || !new URLSearchParams(query).has("meta")) return null;

      const raw = JSON.parse(readFileSync(file, "utf8"));
      const finalStage =
        raw &&
        typeof raw === "object" &&
        !Array.isArray(raw) &&
        Array.isArray(raw.stages)
          ? raw.stages.find(
              (s) =>
                s &&
                typeof s === "object" &&
                s.id === raw.finalStageId &&
                s.isFinal === true,
            )
          : null;

      const slim =
        raw && typeof raw === "object" && !Array.isArray(raw)
          ? {
              ...raw,
              stages: finalStage
                ? [
                    {
                      id: finalStage.id,
                      stepLabel: finalStage.stepLabel,
                      title: finalStage.title,
                      meta: finalStage.meta,
                      verdict: finalStage.verdict,
                      story: "_",
                      audioSrc: finalStage.audioSrc,
                      durationSec: finalStage.durationSec,
                      isFinal: true,
                    },
                  ]
                : raw.stages,
              lyrics: [],
            }
          : raw;

      return {
        code: `export default ${JSON.stringify(slim)};`,
        moduleSideEffects: false,
      };
    },
  };
}
