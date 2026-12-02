/**
 * 首页首幕（.theme-decor--hero）与窗帘（.theme-decor--curtain）交界对齐、
 * clip-path 像素裁剪定位，以及 1920×1080 首张 README 卡片标题对齐的浏览器探针表达式。
 */
import { PAGE_GEOMETRY_HELPERS_SOURCE } from "./theme-decor-probe.mjs";

/** 构建窗帘交界处首幕与窗帘两份 surface 图元动画同步及包围盒对齐采样表达式。 */
export function buildCollectCurtainSeamExpression({ label, tallHero = false }) {
  return `(() => {
    ${PAGE_GEOMETRY_HELPERS_SOURCE}

    const heroRoot = document.querySelector(".theme-decor--hero");
    const curtainRoot = document.querySelector(".theme-decor--curtain");
    if (!heroRoot || !curtainRoot) {
      throw new Error("首页缺少 .theme-decor--hero 或 .theme-decor--curtain");
    }
    const hasStaticDecor =
      heroRoot.classList.contains("theme-decor--static") ||
      curtainRoot.classList.contains("theme-decor--static");

    const heroSurfaces = [...heroRoot.querySelectorAll('[data-decor-kind="surface"]')];
    const curtainSurfaces = [...curtainRoot.querySelectorAll('[data-decor-kind="surface"]')];
    if (heroSurfaces.length !== curtainSurfaces.length) {
      throw new Error(
        "首幕与窗帘 surface 图元总数不一致: " + heroSurfaces.length + " vs " + curtainSurfaces.length,
      );
    }

    const records = [];
    for (const hPart of heroSurfaces) {
      const partName = hPart.getAttribute("data-decor-part");
      const cPart = curtainRoot.querySelector('[data-decor-part="' + CSS.escape(partName) + '"]');
      if (!cPart) {
        throw new Error("窗帘层缺少同名 surface 图元: " + partName);
      }
      const hAnims = getInfiniteAnims(hPart);
      const cAnims = getInfiniteAnims(cPart);
      if (hAnims.length !== cAnims.length) {
        throw new Error("首幕与窗帘动画数量不一致 (" + partName + "): " + hAnims.length + " vs " + cAnims.length);
      }
      const animMeta = hAnims.map((ha, idx) => {
        const ca = cAnims[idx];
        const ht = ha.effect.getTiming();
        const ct = ca.effect.getTiming();
        return {
          ha,
          ca,
          meta: {
            name: ha.animationName || String(idx),
            hero: {
              startTime: ha.startTime === null ? null : Number(ha.startTime),
              duration: Number(ht.duration),
              delay: Number(ht.delay) || 0,
              direction: ht.direction || "normal",
            },
            curtain: {
              startTime: ca.startTime === null ? null : Number(ca.startTime),
              duration: Number(ct.duration),
              delay: Number(ct.delay) || 0,
              direction: ct.direction || "normal",
            },
          },
        };
      });
      records.push({ partName, hPart, cPart, animMeta });
    }

    const now = Number(document.timeline.currentTime);
    for (const rec of records) {
      for (const item of rec.animMeta) {
        const hStart = item.meta.hero.startTime ?? 0;
        const cStart = item.meta.curtain.startTime ?? 0;
        item.ha.pause();
        item.ca.pause();
        item.ha.currentTime = now - hStart;
        item.ca.currentTime = now - cStart;
      }
    }

    const pairs = records.map((rec) => {
      const hTargets = rec.animMeta.map((x) => x.ha.effect?.target).filter(Boolean);
      const cTargets = rec.animMeta.map((x) => x.ca.effect?.target).filter(Boolean);
      const heroRect = unionRects([rec.hPart.getBoundingClientRect(), ...hTargets.map((t) => t.getBoundingClientRect())]);
      const curtainRect = unionRects([rec.cPart.getBoundingClientRect(), ...cTargets.map((t) => t.getBoundingClientRect())]);
      return {
        part: rec.partName,
        isBand: rec.hPart.classList.contains("decor-band") || rec.partName.endsWith("-band"),
        heroRect,
        curtainRect,
        animations: rec.animMeta.map((x) => x.meta),
      };
    });

    const actHeroHeight = document.querySelector(".act-hero")?.getBoundingClientRect().height ?? 0;

    window.scrollTo(0, document.documentElement.scrollHeight);
    const heroBand = heroRoot.querySelector(".decor-band");
    const curtainBand = curtainRoot.querySelector(".decor-band");
    const bottomScrollBands =
      heroBand && curtainBand
        ? {
            innerHeight: window.innerHeight,
            heroBandBottom: heroBand.getBoundingClientRect().bottom,
            curtainBandBottom: curtainBand.getBoundingClientRect().bottom,
          }
        : undefined;

    document.getElementById("__decor-tall-hero-test")?.remove();

    return {
      label: ${JSON.stringify(label)},
      innerHeight: window.innerHeight,
      actHeroHeight,
      expectTallHero: ${JSON.stringify(tallHero)},
      hasStaticDecor,
      pairs,
      bottomScrollBands,
    };
  })()`;
}

/** 构建窗帘交界像素裁剪测试定位与异色纯色填充注入表达式。 */
export function buildSetupSeamPaintTestExpression() {
  return `(() => {
    const now = Number(document.timeline.currentTime);
    for (const anim of document.querySelectorAll(".theme-decor")) {
      for (const a of anim.getAnimations({ subtree: true })) {
        if (a.effect?.getTiming?.().iterations === Infinity) {
          const st = a.startTime === null ? 0 : Number(a.startTime);
          a.pause();
          a.currentTime = now - st;
        }
      }
    }

    const heroRoot = document.querySelector(".theme-decor--hero");
    const candidates = [
      heroRoot?.querySelector('[data-decor-part="forest-fern"]'),
      heroRoot?.querySelector(".decor-corner--left"),
      heroRoot?.querySelector(".decor-band"),
    ].filter(Boolean);

    const dy = 5;
    let chosen = null;

    for (const partEl of candidates) {
      const partName = partEl.getAttribute("data-decor-part");
      const rect = partEl.getBoundingClientRect();
      if (rect.width <= 4 || rect.height <= dy * 3) continue;
      const midY = Math.round(rect.top + rect.height / 2);
      const svg = partEl.tagName.toLowerCase() === "svg" ? partEl : partEl.querySelector("svg");
      if (!svg || typeof svg.createSVGPoint !== "function") continue;
      const paths = [...svg.querySelectorAll("path, circle, rect, polygon")].filter(
        (p) => typeof p.isPointInFill === "function" && getComputedStyle(p).fill !== "none",
      );

      const pt = svg.createSVGPoint();
      const isFilledAt = (screenX, screenY) => {
        for (const p of paths) {
          const ctm = p.getScreenCTM();
          if (!ctm) continue;
          pt.x = screenX;
          pt.y = screenY;
          const local = pt.matrixTransform(ctm.inverse());
          if (p.isPointInFill(local)) return true;
        }
        return false;
      };

      for (let yOffset = 0; yOffset <= Math.floor(rect.height / 2) - dy - 2; yOffset += 2) {
        for (const sign of [0, 1, -1]) {
          if (yOffset === 0 && sign !== 0) continue;
          const y = midY + sign * yOffset;
          for (let x = Math.ceil(rect.left) + 2; x <= Math.floor(rect.right) - 2; x += 1) {
            if (
              isFilledAt(x, y - dy) &&
              isFilledAt(x, y - 2) &&
              isFilledAt(x, y + 2) &&
              isFilledAt(x, y + dy)
            ) {
              chosen = { partName, sampleX: x, targetSeamY: y, dy, midY };
              break;
            }
          }
          if (chosen) break;
        }
        if (chosen) break;
      }
      if (chosen) break;
    }

    if (!chosen) {
      throw new Error("未能在可见左下主体或底边带中找到填充路径覆盖列");
    }

    const curtain = document.querySelector(".acts-curtain");
    const curTop = curtain.getBoundingClientRect().top;
    window.scrollTo(0, Math.max(0, window.scrollY + (curTop - chosen.targetSeamY)));

    const style = document.createElement("style");
    style.id = "__decor-seam-paint-test";
    const esc = CSS.escape(chosen.partName);
    style.textContent = [
      ".theme-decor--hero .theme-decor-scene, .theme-decor--curtain .theme-decor-scene { opacity: 1 !important; }",
      ".theme-decor--hero [data-decor-part=\\"" + esc + "\\"], .theme-decor--hero [data-decor-part=\\"" + esc + "\\"] * { fill: rgb(255, 0, 0) !important; fill-opacity: 1 !important; stroke: none !important; }",
      ".theme-decor--curtain [data-decor-part=\\"" + esc + "\\"], .theme-decor--curtain [data-decor-part=\\"" + esc + "\\"] * { fill: rgb(0, 220, 0) !important; fill-opacity: 1 !important; stroke: none !important; }",
    ].join("\\n");
    document.head.appendChild(style);

    return new Promise((r) =>
      requestAnimationFrame(() =>
        requestAnimationFrame(() => {
          const actualCurtainTop = curtain.getBoundingClientRect().top;
          r({
            ...chosen,
            curtainTop: actualCurtainTop,
            innerWidth: window.innerWidth,
            innerHeight: window.innerHeight,
          });
        }),
      ),
    );
  })()`;
}

/**
 * 构建 1920×1080 首页首张 README 卡片标题与首幕亮点垂直中心对齐表达式：
 * 若首次对齐后偏差仍 > 1.5px，则按残差再微调滚动重试一次后返回实测坐标。
 */
export function buildReadmeCardTitleAlignExpression() {
  return `new Promise((resolveAlign, rejectAlign) => {
    const heroAccent = document.querySelector('.theme-decor--hero [data-decor-kind="accent"]');
    const firstCardSvgText = document.querySelector('.readme-card.is-loaded svg text');
    if (!heroAccent || !firstCardSvgText) {
      rejectAlign(new Error('1920x1080 缺少首幕亮点或已加载 README 卡片 SVG <text>'));
      return;
    }
    const waitFrames = (cb) => {
      let done = false;
      const finish = () => {
        if (!done) {
          done = true;
          cb();
        }
      };
      requestAnimationFrame(() => requestAnimationFrame(finish));
      setTimeout(finish, 80);
    };
    const accentRect = heroAccent.getBoundingClientRect();
    const targetY = accentRect.top + accentRect.height / 2;
    const textRect = firstCardSvgText.getBoundingClientRect();
    const textCenterY = textRect.top + textRect.height / 2;
    window.scrollTo(0, Math.max(0, window.scrollY + (textCenterY - targetY)));

    const actCards = document.querySelector('.act-cards');
    const deadline = performance.now() + 5000;
    const poll = () => {
      const cs = actCards ? getComputedStyle(actCards) : null;
      if (!cs || (parseFloat(cs.opacity) >= 0.99 && cs.transform === 'none')) {
        const adjustOnce = (retriesLeft) => {
          const curRect = firstCardSvgText.getBoundingClientRect();
          const curCenterY = curRect.top + curRect.height / 2;
          if (Math.abs(curCenterY - targetY) > 1.5 && retriesLeft > 0) {
            window.scrollTo(0, Math.max(0, window.scrollY + (curCenterY - targetY)));
            waitFrames(() => adjustOnce(retriesLeft - 1));
            return;
          }
          resolveAlign({
            targetY,
            settledTextCenterY: curCenterY,
            settledTextLeft: curRect.left,
            curtainTop: document.querySelector('.acts-curtain').getBoundingClientRect().top,
          });
        };
        adjustOnce(2);
        return;
      }
      if (performance.now() > deadline) {
        rejectAlign(new Error('等待 .act-cards 入场动画完成超时'));
        return;
      }
      setTimeout(poll, 40);
    };
    poll();
  })`;
}
