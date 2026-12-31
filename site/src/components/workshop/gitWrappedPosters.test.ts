import { describe, expect, it } from "vitest";
import type { GitWrappedSummary } from "../../data/gitWrapped";
import {
  POSTER_WATERMARK_URL,
  buildAllPosters,
} from "./gitWrappedPosters";

function sampleSummary(overrides: Partial<GitWrappedSummary> = {}): GitWrappedSummary {
  return {
    user: {
      login: "ceilf6",
      name: "王景宏",
      avatarDataUrl: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
      followers: 251,
    },
    year: 2026,
    contributions: {
      total: 18955,
      commits: 13226,
      privateContributions: 3473,
      prs: 1320,
      issues: 738,
      reviews: 71,
      newRepos: 74,
      prevYearTotal: 1336,
      yoyRatio: 14.2,
    },
    calendar: {
      weeks: [
        [
          { date: "2026-01-01", count: 12, weekday: 4 },
          { date: "2026-01-02", count: 40, weekday: 5 },
          { date: "2026-01-03", count: 0, weekday: 6 },
        ],
        [
          { date: "2026-06-11", count: 1306, weekday: 4 },
        ],
      ],
      calendarTotal: 18955,
      totalDays: 365,
      activeDays: 365,
      longestStreak: 365,
      continuousStreak: 418,
      peakDay: { date: "2026-06-11", count: 1306 },
      bestMonth: 6,
      bestMonthCount: 7330,
    },
    achievements: {
      totalStars: 1832,
      totalForks: 151,
      topRepoStars: 1081,
      rankGrade: "S",
      topPercent: "Top 0.5%",
      badges: [
        { name: "Pull Shark", tier: "×4" },
        { name: "Starstruck", tier: "×3" },
      ],
    },
    source: "graphql",
    ...overrides,
  };
}

describe("gitWrappedPosters", () => {
  it("为任意用户生成 4 张独立风格 SVG 海报，均包含指定落款、无 foreignObject 且无 NaN", () => {
    const posters = buildAllPosters(sampleSummary());
    expect(posters).toHaveLength(4);
    expect(posters.map((p) => p.id)).toEqual([
      "shore",
      "midnight",
      "swiss",
      "forest3d",
    ]);

    for (const poster of posters) {
      expect(poster.svg).toContain("<svg ");
      expect(poster.svg).toContain("</svg>");
      expect(poster.svg.toLowerCase()).toContain(POSTER_WATERMARK_URL);
      expect(poster.svg).not.toContain("<foreignObject");
      expect(poster.svg).not.toContain("NaN");
      expect(poster.svg).not.toContain("undefined");
      expect(poster.svg).not.toContain("朋友圈");
      expect(poster.previewUrl.startsWith("data:image/svg+xml;charset=utf-8,")).toBe(true);
      expect(poster.filename).toBe(`github-wrapped-ceilf6-2026-${poster.id}.png`);
    }
  });

  it("零贡献、无头像、无官方勋章与特殊字符用户名均安全转义且正常渲染", () => {
    const empty = sampleSummary({
      user: {
        login: "new-user-0",
        name: `<script>alert("x")</script>`,
        avatarDataUrl: null,
        followers: 0,
      },
      contributions: {
        total: 0,
        commits: 0,
        privateContributions: 0,
        prs: 0,
        issues: 0,
        reviews: 0,
        newRepos: 0,
        prevYearTotal: 0,
        yoyRatio: null,
      },
      calendar: {
        weeks: [[{ date: "2026-01-01", count: 0, weekday: 4 }]],
        calendarTotal: 0,
        totalDays: 365,
        activeDays: 0,
        longestStreak: 0,
        continuousStreak: 0,
        peakDay: { date: "2026-01-01", count: 0 },
        bestMonth: 1,
        bestMonthCount: 0,
      },
      achievements: {
        totalStars: 0,
        totalForks: 0,
        topRepoStars: 0,
        rankGrade: "C",
        topPercent: "Top 99%",
        badges: [],
      },
    });

    const posters = buildAllPosters(empty);
    expect(posters).toHaveLength(4);
    for (const p of posters) {
      expect(p.svg).not.toContain("<script>");
      expect(p.svg).toContain("&lt;script&gt;");
      expect(p.svg).not.toContain("NaN");
    }
  });

  it("森林 3D 天际线在 54 周满格且年初极早峰值（wi=0, weekday=0）时严守舞台边界且浮标不压柱体", () => {
    const weeks = Array.from({ length: 54 }, (_, wi) =>
      Array.from({ length: 7 }, (__, wd) => ({
        date: wi === 0 && wd === 0 ? "2026-01-01" : `2026-02-${String((wi + wd) % 28 + 1).padStart(2, "0")}`,
        count: wi === 0 && wd === 0 ? 1500 : 12,
        weekday: wd,
      })),
    );
    const earlyPeak = sampleSummary({
      calendar: {
        weeks,
        calendarTotal: 5900,
        totalDays: 365,
        activeDays: 365,
        longestStreak: 365,
        continuousStreak: 365,
        peakDay: { date: "2026-01-01", count: 1500 },
        bestMonth: 1,
        bestMonthCount: 1500,
      },
    });
    const forest = buildAllPosters(earlyPeak).find((p) => p.id === "forest3d")!;
    expect(forest.svg).toContain('clip-path="url(#forestStageClip)"');

    // 提取舞台 <g clip-path="url(#forestStageClip)"> 内部全部多边形顶点，校验均在 y ∈ [306, 938] 且 x ∈ [52, 1028]
    const stageMatch = forest.svg.match(
      /<g clip-path="url\(#forestStageClip\)">([\s\S]*?)<\/g>/,
    );
    expect(stageMatch).not.toBeNull();
    const stageContent = stageMatch![1];

    const polyMatches = [...stageContent.matchAll(/points="([^"]+)"/g)];
    expect(polyMatches.length).toBeGreaterThan(100);
    for (const pm of polyMatches) {
      for (const pair of pm[1].trim().split(/\s+/)) {
        const [xStr, yStr] = pair.split(",");
        const x = Number(xStr);
        const y = Number(yStr);
        expect(x).toBeGreaterThanOrEqual(52);
        expect(x).toBeLessThanOrEqual(1028);
        expect(y).toBeGreaterThanOrEqual(307);
        expect(y).toBeLessThanOrEqual(937);
      }
    }

    // 年初峰值浮标应走侧向引出（框在柱顶右侧、竖直方向落在舞台内且不向下压柱体）
    const circleM = stageContent.match(/<circle cx="([0-9.]+)" cy="([0-9.]+)"/);
    const calloutRectM = stageContent.match(
      /<rect x="([0-9.]+)" y="([0-9.]+)" width="212" height="36"/,
    );
    expect(circleM).not.toBeNull();
    expect(calloutRectM).not.toBeNull();
    const px = Number(circleM![1]);
    const py = Number(circleM![2]);
    const rx = Number(calloutRectM![1]);
    const ry = Number(calloutRectM![2]);
    expect(py).toBeGreaterThanOrEqual(330);
    expect(ry).toBeGreaterThanOrEqual(320);
    expect(rx).toBeGreaterThan(px);
  });

  it("瑞士极简海报在 18 字符上限用户名下自动缩减顶栏字号，不与右侧条形码碰撞", () => {
    const longHandle = sampleSummary({
      user: {
        login: "WWWWWWWWWWWWWWWWWW",
        name: "长用户名测试",
        avatarDataUrl: null,
        followers: 42,
      },
    });
    const swiss = buildAllPosters(longHandle).find((p) => p.id === "swiss")!;
    expect(swiss.svg).toContain('x="138" y="106" font-family=');
    expect(swiss.svg).toContain('font-size="26"');
    expect(swiss.svg).not.toContain('x="138" y="106" font-family="\'PingFang SC\', \'Noto Sans SC\', \'Hiragino Sans GB\', sans-serif" font-size="46"');
  });
});
