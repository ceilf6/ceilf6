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
});
