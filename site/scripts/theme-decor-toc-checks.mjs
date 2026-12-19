/** 札记详情页目录（NoteToc）真实浏览器 14 视口吸附、列宽防溢出、顶角装饰正间隙与 70 节长文内滚门禁。 */
import assert from "node:assert/strict";
import { ROUTE_MATRIX, VIEWPORT_MATRIX } from "./theme-decor-geometry.mjs";
import { PRELOAD_CLASSIC_SCROLLBAR_SCRIPT, WAIT_TWO_FRAMES_EXPR } from "./theme-decor-probe.mjs";

export async function runBlogTocStickyAndGeometryChecks(cdp, serverOrigin, pageOps, deliveredThemes) {
  const { evalInPage, applyViewport, navigateTo, reloadPage, waitForRouteReady, applyScrollPosition } =
    pageOps;
  const tocViewports = [
    ...VIEWPORT_MATRIX,
    { name: "1200x800", width: 1200, height: 800, mobile: false },
    { name: "1120x800", width: 1120, height: 800, mobile: false },
    { name: "430x800_classic_sb", width: 430, height: 800, mobile: false, forceClassicScrollbar: true },
  ];
  const studentRoute = ROUTE_MATRIX.find((r) => r.path === "/blog/student") ?? {
    path: "/blog/student",
    testId: "page-note",
    extraReadySelector: ".note-body",
    scrolls: ["top", "mid"],
  };

  const checkedThemes = deliveredThemes.includes("shore")
    ? ["shore", ...deliveredThemes.filter((t) => t !== "shore")]
    : [...deliveredThemes];

  let checkedCount = 0;

  for (const themeId of checkedThemes) {
    await evalInPage(
      cdp,
      `window.localStorage.setItem("wjh-theme", ${JSON.stringify(themeId)}); document.cookie = "wjh_theme=${themeId};path=/";`,
    );
    await navigateTo(cdp, `${serverOrigin}/blog/student`);
    await reloadPage(cdp);
    await waitForRouteReady(cdp, studentRoute);

    for (const vp of tocViewports) {
      let classicSbScript = null;
      try {
        if (vp.forceClassicScrollbar) {
          classicSbScript = await cdp.send("Page.addScriptToEvaluateOnNewDocument", {
            source: PRELOAD_CLASSIC_SCROLLBAR_SCRIPT,
          });
          await applyViewport(cdp, vp, `toc:${vp.name}`);
          await reloadPage(cdp);
          await waitForRouteReady(cdp, studentRoute);
        } else {
          await applyViewport(cdp, vp, `toc:${vp.name}`);
        }

        await applyScrollPosition(cdp, "mid", `toc:${vp.name}:${themeId}:mid`);
        await waitForRouteReady(cdp, studentRoute);

        const metrics = await evalInPage(
          cdp,
          `(() => {
            const plain = (el) => {
              if (!el) return null;
              const cs = getComputedStyle(el);
              if (cs.display === "none" || cs.visibility === "hidden") return null;
              const r = el.getBoundingClientRect();
              if (r.width <= 0 || r.height <= 0) return null;
              return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height };
            };
            const isCompact = window.matchMedia("(max-width: 1199px)").matches;
            return {
              innerWidth: window.innerWidth,
              clientWidth: document.documentElement.clientWidth,
              scrollY: window.scrollY,
              isCompact,
              navCount: document.querySelectorAll('nav[aria-label="文章目录"]').length,
              noteRect: plain(document.querySelector("article.note")),
              desktopCardRect: plain(document.querySelector(".note-toc-card")),
              mobileBarRect: plain(document.querySelector(".note-toc-mobile-bar")),
              gullsRect: plain(document.querySelector('[data-decor-part="shore-gulls"]')),
              sunRect: plain(document.querySelector('[data-decor-part="shore-sun"]')),
            };
          })()`,
          { step: `tocMetrics:${vp.name}:${themeId}` },
        );

        const tag = `[NoteToc ${vp.name} / ${themeId}]`;
        assert.ok(metrics.noteRect, `${tag} 未找到可见 article.note`);
        assert.ok(
          metrics.noteRect.width <= 720.5,
          `${tag} article.note 宽度 (${metrics.noteRect.width}) 超出 720px 上限`,
        );

        if (!metrics.isCompact) {
          assert.equal(metrics.navCount, 1, `${tag} 桌面端应挂载唯一文章目录 nav`);
          assert.ok(metrics.desktopCardRect, `${tag} 桌面端 (>=1200px) 未渲染 .note-toc-card`);
          assert.equal(metrics.mobileBarRect, null, `${tag} 桌面端不应渲染 .note-toc-mobile-bar`);
          assert.ok(
            metrics.desktopCardRect.top >= 56 && metrics.desktopCardRect.top <= 110,
            `${tag} 桌面端滚动至 mid 后 .note-toc-card 未保持顶部吸附: top=${metrics.desktopCardRect.top}`,
          );
          const colGap = metrics.desktopCardRect.left - metrics.noteRect.right;
          assert.ok(
            colGap >= 20,
            `${tag} 桌面端 .note 右缘与 .note-toc-card 左缘间距不足 (${colGap.toFixed(2)}px < 20px)`,
          );
          if (metrics.gullsRect) {
            assert.ok(
              metrics.noteRect.left - metrics.gullsRect.right >= 4,
              `${tag} 桌面端 .note 左缘与 shore-gulls 水平间隙不足: note.left=${metrics.noteRect.left}, gulls.right=${metrics.gullsRect.right}`,
            );
            assert.ok(
              metrics.desktopCardRect.left - metrics.gullsRect.right >= 4,
              `${tag} 桌面端 .note-toc-card 与 shore-gulls 水平间隙不足`,
            );
          }
          if (metrics.sunRect) {
            assert.ok(
              metrics.sunRect.left - metrics.desktopCardRect.right >= 4,
              `${tag} 桌面端 .note-toc-card 右缘与 shore-sun 左缘水平间隙不足: card.right=${metrics.desktopCardRect.right}, sun.left=${metrics.sunRect.left}`,
            );
            assert.ok(
              metrics.sunRect.left - metrics.noteRect.right >= 4,
              `${tag} 桌面端 .note 右缘与 shore-sun 左缘水平间隙不足`,
            );
          }
        } else {
          assert.ok(metrics.mobileBarRect, `${tag} 紧凑视口 (<1200px) 未渲染 .note-toc-mobile-bar`);
          assert.equal(metrics.desktopCardRect, null, `${tag} 紧凑视口不应渲染 .note-toc-card`);
          assert.ok(
            metrics.mobileBarRect.height <= 44.5,
            `${tag} 窄屏折叠目录栏高度 (${metrics.mobileBarRect.height}) 超出 44px 单行契约`,
          );
          assert.ok(
            metrics.mobileBarRect.top >= 56 && metrics.mobileBarRect.top <= 90,
            `${tag} 紧凑视口滚动至 mid 后 .note-toc-mobile-bar 未保持顶部吸附: top=${metrics.mobileBarRect.top}`,
          );
          if (metrics.gullsRect) {
            const leftGap = metrics.mobileBarRect.left - metrics.gullsRect.right;
            assert.ok(
              leftGap >= 4,
              `${tag} 紧凑视口目录胶囊左缘与 shore-gulls 右缘水平间隙不足 (${leftGap.toFixed(2)}px < 4px)`,
            );
          }
          if (metrics.sunRect) {
            const rightGap = metrics.sunRect.left - metrics.mobileBarRect.right;
            assert.ok(
              rightGap >= 4,
              `${tag} 紧凑视口目录胶囊右缘与 shore-sun 左缘水平间隙不足 (${rightGap.toFixed(2)}px < 4px)`,
            );
          }
        }

        checkedCount += 1;
      } finally {
        if (classicSbScript) {
          await cdp.send("Page.removeScriptToEvaluateOnNewDocument", {
            identifier: classicSbScript.identifier,
          });
          await reloadPage(cdp);
          await waitForRouteReady(cdp, studentRoute);
        }
      }
    }
  }

  // 70 节超长目录（/blog/cc-source-analysis）在 390×844 窄屏展开时的限高与内滚校验
  await applyViewport(cdp, { name: "390x844", width: 390, height: 844, mobile: true }, "toc:long70");
  await navigateTo(cdp, `${serverOrigin}/blog/cc-source-analysis`);
  await reloadPage(cdp);
  await waitForRouteReady(cdp, {
    ...studentRoute,
    path: "/blog/cc-source-analysis",
  });

  const longTocResult = await evalInPage(
    cdp,
    `(() => {
      const toggle = document.querySelector(".note-toc-mobile-toggle");
      if (!toggle) throw new Error("390x844 /blog/cc-source-analysis 未找到 .note-toc-mobile-toggle");
      toggle.click();
      return ${WAIT_TWO_FRAMES_EXPR}.then(() => {
        const panel = document.querySelector(".note-toc-mobile-panel");
        const list = panel ? panel.querySelector(".note-toc-list") : null;
        if (!panel || !list) throw new Error("展开后未找到 .note-toc-mobile-panel 或 .note-toc-list");
        const pr = panel.getBoundingClientRect();
        const cs = getComputedStyle(list);
        return {
          expanded: toggle.getAttribute("aria-expanded"),
          itemCount: list.querySelectorAll("a.note-toc-link").length,
          panelBottom: pr.bottom,
          innerHeight: window.innerHeight,
          scrollHeight: list.scrollHeight,
          clientHeight: list.clientHeight,
          overflowY: cs.overflowY,
        };
      });
    })()`,
    { awaitPromise: true, step: "toc:long70Expand" },
  );

  assert.equal(longTocResult.expanded, "true", "长目录窄屏点击后 aria-expanded 应为 true");
  assert.ok(
    longTocResult.itemCount >= 60,
    `/blog/cc-source-analysis 目录项数量异常: ${longTocResult.itemCount}`,
  );
  assert.ok(
    longTocResult.panelBottom <= longTocResult.innerHeight - 8,
    `390×844 展开 70 节目录面板越出视口底边: bottom=${longTocResult.panelBottom}, innerHeight=${longTocResult.innerHeight}`,
  );
  assert.equal(longTocResult.overflowY, "auto", "长目录窄屏列表必须启用 overflow-y: auto");
  assert.ok(
    longTocResult.scrollHeight > longTocResult.clientHeight,
    `70 节长目录窄屏列表应产生内部纵向可滚动区间: scrollHeight=${longTocResult.scrollHeight}, clientHeight=${longTocResult.clientHeight}`,
  );

  return {
    checkedViewportThemePairs: checkedCount,
    longMobileToc390x844: longTocResult,
  };
}
