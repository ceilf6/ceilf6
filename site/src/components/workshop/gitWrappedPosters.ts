import type { GitWrappedBadge, GitWrappedSummary } from "../../data/gitWrapped";

export type PosterVariantId = "shore" | "midnight" | "swiss" | "forest3d";

export interface GeneratedPoster {
  id: PosterVariantId;
  label: string;
  svg: string;
  previewUrl: string;
  filename: string;
}

export const POSTER_WIDTH = 1080;
export const POSTER_HEIGHT = 1440;
export const EXPORT_PNG_WIDTH = 2160;
export const EXPORT_PNG_HEIGHT = 2880;
export const POSTER_WATERMARK_URL = "wangjinghong.com/workshop/git-wrapped";

const MONTH_SHORT = [
  "JAN",
  "FEB",
  "MAR",
  "APR",
  "MAY",
  "JUN",
  "JUL",
  "AUG",
  "SEP",
  "OCT",
  "NOV",
  "DEC",
] as const;

const SANS_FONT = "'PingFang SC', 'Noto Sans SC', 'Hiragino Sans GB', sans-serif";
const SERIF_FONT = "'Bodoni 72', 'Didot', 'Songti SC', Georgia, serif";
const MONO_FONT = "'Azeret Mono', 'Sarasa Fixed SC', 'SF Mono', Menlo, monospace";

function escapeXml(raw: string): string {
  return String(raw)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function fmt(n: number): string {
  return Number.isFinite(n) ? Math.round(n).toLocaleString("en-US") : "0";
}

function truncateText(text: string, maxChars: number): string {
  const clean = text.trim();
  if (clean.length <= maxChars) return clean;
  return `${clean.slice(0, Math.max(1, maxChars - 1))}…`;
}

function computeThresholds(data: GitWrappedSummary): {
  thresholds: [number, number, number, number];
  maxDayCount: number;
} {
  const nonZero = data.calendar.weeks
    .flat()
    .map((d) => d.count)
    .filter((c) => c > 0)
    .sort((a, b) => a - b);

  if (nonZero.length === 0) {
    return { thresholds: [1, 2, 4, 8], maxDayCount: 0 };
  }
  const pick = (p: number) =>
    nonZero[Math.min(nonZero.length - 1, Math.floor(nonZero.length * p))] || 1;
  return {
    thresholds: [pick(0.22), pick(0.5), pick(0.76), pick(0.92)],
    maxDayCount: nonZero[nonZero.length - 1],
  };
}

function levelOf(count: number, thresholds: [number, number, number, number]): number {
  if (count <= 0) return 0;
  if (count <= thresholds[0]) return 1;
  if (count <= thresholds[1]) return 2;
  if (count <= thresholds[2]) return 3;
  if (count <= thresholds[3]) return 4;
  return 5;
}

function resolveDisplayBadges(data: GitWrappedSummary): GitWrappedBadge[] {
  if (data.achievements.badges.length > 0) {
    return data.achievements.badges.slice(0, 5);
  }
  const fallbacks: GitWrappedBadge[] = [
    { name: "Active Days", tier: `${data.calendar.activeDays}d` },
    { name: "Longest Streak", tier: `${data.calendar.continuousStreak}d` },
    { name: "Peak Day", tier: fmt(data.calendar.peakDay.count) },
    { name: "Forks", tier: fmt(data.achievements.totalForks) },
  ];
  if (data.achievements.topRepoStars > 0) {
    fallbacks.push({
      name: "Top Repo",
      tier: `${fmt(data.achievements.topRepoStars)}★`,
    });
  } else {
    fallbacks.push({
      name: "New Repos",
      tier: fmt(data.contributions.newRepos),
    });
  }
  return fallbacks.slice(0, 5);
}

function renderAvatarSvg(
  data: GitWrappedSummary,
  cx: number,
  cy: number,
  r: number,
  clipId: string,
  ringColor: string,
  fallbackBg: string,
  fallbackFg: string,
  roundedRect = false,
): string {
  const x = cx - r;
  const y = cy - r;
  const size = r * 2;
  const clipShape = roundedRect
    ? `<rect x="${x}" y="${y}" width="${size}" height="${size}" rx="8" />`
    : `<circle cx="${cx}" cy="${cy}" r="${r}" />`;
  const borderShape = roundedRect
    ? `<rect x="${x}" y="${y}" width="${size}" height="${size}" rx="8" fill="none" stroke="${ringColor}" stroke-width="2.5" />`
    : `<circle cx="${cx}" cy="${cy}" r="${r}" fill="none" stroke="${ringColor}" stroke-width="2.5" />`;

  if (data.user.avatarDataUrl) {
    return `
      <defs><clipPath id="${clipId}">${clipShape}</clipPath></defs>
      <image href="${escapeXml(data.user.avatarDataUrl)}" x="${x}" y="${y}" width="${size}" height="${size}" preserveAspectRatio="xMidYMid slice" clip-path="url(#${clipId})" />
      ${borderShape}
    `;
  }
  const initial = escapeXml((data.user.login[0] || "G").toUpperCase());
  return `
    ${roundedRect ? `<rect x="${x}" y="${y}" width="${size}" height="${size}" rx="8" fill="${fallbackBg}" />` : `<circle cx="${cx}" cy="${cy}" r="${r}" fill="${fallbackBg}" />`}
    <text x="${cx}" y="${cy + r * 0.34}" text-anchor="middle" font-family="${SERIF_FONT}" font-size="${Math.round(r * 0.95)}" font-weight="700" fill="${fallbackFg}">${initial}</text>
    ${borderShape}
  `;
}

function renderHeatmapGroup(
  data: GitWrappedSummary,
  x0: number,
  y0: number,
  palette: {
    empty: string;
    levels: [string, string, string, string, string];
    label: string;
    peakStroke: string;
  },
  cell = 14.2,
  gap = 3.4,
  rx = 3,
): string {
  const { thresholds } = computeThresholds(data);
  const leftPad = 32;
  const parts: string[] = [];
  let lastMonth = "";

  [
    [1, "Mon"],
    [3, "Wed"],
    [5, "Fri"],
  ].forEach(([row, label]) => {
    const ty = y0 + Number(row) * (cell + gap) + cell * 0.78;
    parts.push(
      `<text x="${x0}" y="${ty.toFixed(1)}" font-family="${MONO_FONT}" font-size="10.5" fill="${palette.label}" opacity="0.76">${label}</text>`,
    );
  });

  data.calendar.weeks.slice(0, 54).forEach((week, wi) => {
    const firstDay = week[0];
    if (firstDay) {
      const m = firstDay.date.slice(5, 7);
      if (m !== lastMonth && Number(m) >= 1 && Number(m) <= 12) {
        lastMonth = m;
        const tx = x0 + leftPad + wi * (cell + gap);
        parts.push(
          `<text x="${tx.toFixed(1)}" y="${(y0 - 11).toFixed(1)}" font-family="${MONO_FONT}" font-size="10.5" font-weight="600" fill="${palette.label}" opacity="0.86">${MONTH_SHORT[Number(m) - 1]}</text>`,
        );
      }
    }
    week.forEach((d) => {
      const cx = x0 + leftPad + wi * (cell + gap);
      const cy = y0 + d.weekday * (cell + gap);
      const lvl = levelOf(d.count, thresholds);
      const fill = lvl === 0 ? palette.empty : palette.levels[lvl - 1];
      const isPeak = d.count > 0 && d.date === data.calendar.peakDay.date;
      parts.push(
        `<rect x="${cx.toFixed(1)}" y="${cy.toFixed(1)}" width="${cell}" height="${cell}" rx="${rx}" fill="${fill}"${isPeak ? ` stroke="${palette.peakStroke}" stroke-width="2"` : ""} />`,
      );
    });
  });

  return parts.join("");
}

function renderBadgesRowSvg(
  badges: GitWrappedBadge[],
  startX: number,
  y: number,
  maxWidth: number,
  style: {
    bg: string;
    border: string;
    text: string;
    tier: string;
    rx: number;
  },
): string {
  const parts: string[] = [];
  let cursorX = startX;
  for (const b of badges) {
    const label = truncateText(b.name, 20);
    const tier = truncateText(b.tier, 8);
    // Approximate monospace + sans width cleanly
    const pillW = Math.min(240, Math.round((label.length + tier.length + 1) * 7.8 + 26));
    if (cursorX + pillW > startX + maxWidth) break;
    parts.push(`
      <rect x="${cursorX}" y="${y}" width="${pillW}" height="32" rx="${style.rx}" fill="${style.bg}" stroke="${style.border}" stroke-width="1.2" />
      <text x="${cursorX + pillW / 2}" y="${y + 20.5}" text-anchor="middle" font-family="${MONO_FONT}" font-size="12" font-weight="600" fill="${style.text}">${escapeXml(label)} <tspan fill="${style.tier}" font-weight="700">${escapeXml(tier)}</tspan></text>
    `);
    cursorX += pillW + 10;
  }
  return parts.join("");
}

function heroNumberFontSize(formatted: string, base: number): number {
  if (formatted.length >= 8) return Math.round(base * 0.78);
  if (formatted.length >= 7) return Math.round(base * 0.88);
  return base;
}

function headerHandleFontSize(textLength: number, base: number): number {
  if (textLength > 26) return Math.round(base * 0.68);
  if (textLength > 18) return Math.round(base * 0.8);
  return base;
}

function swissHandleFontSize(upperHandleLength: number): number {
  if (upperHandleLength <= 10) return 46;
  if (upperHandleLength <= 14) return 36;
  return 26;
}

function starPath(x: number, y: number, size: number, fill: string): string {
  const scale = size / 24;
  return `<g transform="translate(${x.toFixed(1)},${y.toFixed(1)}) scale(${scale.toFixed(3)})"><path d="M12 2.2l2.92 5.91 6.53.95-4.72 4.6 1.11 6.5L12 17.09l-5.84 3.07 1.11-6.5-4.72-4.6 6.53-.95L12 2.2z" fill="${fill}"/></g>`;
}

// =========================================================================
// 1. SHORE EDITORIAL (暖沙刊物风)
// =========================================================================
function buildShoreSvg(data: GitWrappedSummary): string {
  const totalStr = fmt(data.contributions.total);
  const fullYear =
    data.calendar.totalDays > 0 &&
    data.calendar.activeDays >= data.calendar.totalDays;
  const avgPerDay =
    data.calendar.totalDays > 0
      ? (data.contributions.total / data.calendar.totalDays).toFixed(1)
      : "0.0";
  const handle = `@${truncateText(data.user.login, 24)}`;
  const displayName = data.user.name ? truncateText(data.user.name, 16) : "";
  const badges = resolveDisplayBadges(data);
  const peakText =
    data.calendar.peakDay.count > 0
      ? `${data.calendar.peakDay.date.replace(/-/g, ".")} · ${fmt(data.calendar.peakDay.count)} 次`
      : "暂无峰值记录";
  const yoyText =
    data.contributions.yoyRatio !== null
      ? `↑ ${data.contributions.yoyRatio}× vs ${data.year - 1}`
      : `日均 ${avgPerDay} 次贡献`;

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${POSTER_WIDTH} ${POSTER_HEIGHT}" width="${POSTER_WIDTH}" height="${POSTER_HEIGHT}">
  <defs>
    <linearGradient id="shoreBg" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#FAF4E8" />
      <stop offset="52%" stop-color="#F4EBDA" />
      <stop offset="100%" stop-color="#EDE1CB" />
    </linearGradient>
    <radialGradient id="shoreOrb1" cx="10%" cy="6%" r="55%">
      <stop offset="0%" stop-color="#8A4808" stop-opacity="0.09" />
      <stop offset="100%" stop-color="#8A4808" stop-opacity="0" />
    </radialGradient>
    <radialGradient id="shoreOrb2" cx="92%" cy="14%" r="52%">
      <stop offset="0%" stop-color="#135C6B" stop-opacity="0.09" />
      <stop offset="100%" stop-color="#135C6B" stop-opacity="0" />
    </radialGradient>
    <pattern id="shoreGrid" width="36" height="36" patternUnits="userSpaceOnUse">
      <path d="M 36 0 L 0 0 0 36" fill="none" stroke="#8A7A5F" stroke-opacity="0.08" stroke-width="1" />
    </pattern>
  </defs>

  <rect width="1080" height="1440" fill="url(#shoreBg)" />
  <rect width="1080" height="1440" fill="url(#shoreOrb1)" />
  <rect width="1080" height="1440" fill="url(#shoreOrb2)" />
  <rect width="1080" height="1440" fill="url(#shoreGrid)" />

  <!-- Outer Editorial Double Frame -->
  <rect x="36" y="36" width="1008" height="1368" fill="#FFFCF5" fill-opacity="0.62" stroke="#8A4808" stroke-opacity="0.34" stroke-width="1.5" />
  <rect x="42" y="42" width="996" height="1356" fill="none" stroke="#8A4808" stroke-opacity="0.16" stroke-width="1" />

  <!-- Masthead -->
  ${renderAvatarSvg(data, 120, 122, 36, "av-shore", "#8A4808", "#EDE1CB", "#8A4808")}
  <text x="174" y="106" font-family="${MONO_FONT}" font-size="12.5" font-weight="600" letter-spacing="2.4" fill="#8A4808">GITHUB ANNUAL CHRONICLE · ${data.year}</text>
  <text x="174" y="144" font-family="${SERIF_FONT}" font-size="${headerHandleFontSize(handle.length + displayName.length, 36)}" font-weight="700" fill="#1B2A32">${escapeXml(handle)}${displayName ? `  <tspan font-family="${SANS_FONT}" font-size="17" font-weight="500" fill="#405662">${escapeXml(displayName)}</tspan>` : ""}</text>

  <!-- Attendance Stamp -->
  <g transform="translate(932, 122) rotate(-8)">
    <circle cx="0" cy="0" r="58" fill="#9A3418" fill-opacity="0.05" stroke="#9A3418" stroke-width="2" />
    <circle cx="0" cy="0" r="52" fill="none" stroke="#9A3418" stroke-opacity="0.35" stroke-width="1" />
    <text x="0" y="-20" text-anchor="middle" font-family="${MONO_FONT}" font-size="9.5" font-weight="700" letter-spacing="1.4" fill="#9A3418">ATTENDANCE</text>
    <text x="0" y="9" text-anchor="middle" font-family="${SERIF_FONT}" font-size="27" font-weight="700" fill="#9A3418">${data.calendar.activeDays}/${data.calendar.totalDays || 365}</text>
    <text x="0" y="30" text-anchor="middle" font-family="${SANS_FONT}" font-size="12" font-weight="600" fill="#9A3418">${fullYear ? "全年满勤" : "活跃天数"}</text>
  </g>
  <line x1="84" y1="194" x2="996" y2="194" stroke="#23323A" stroke-opacity="0.16" stroke-width="1.5" />

  <!-- Hero Total + Rank Card -->
  <text x="84" y="254" font-family="${MONO_FONT}" font-size="13.5" font-weight="700" letter-spacing="2.6" fill="#135C6B">${data.year} TOTAL CONTRIBUTIONS</text>
  <text x="80" y="372" font-family="${SERIF_FONT}" font-size="${heroNumberFontSize(totalStr, 128)}" font-weight="700" letter-spacing="-2.5" fill="#1B2A32">${escapeXml(totalStr)}</text>

  <rect x="84" y="394" width="218" height="32" rx="16" fill="#135C6B" fill-opacity="0.10" stroke="#135C6B" stroke-opacity="0.32" stroke-width="1" />
  <text x="193" y="415" text-anchor="middle" font-family="${MONO_FONT}" font-size="13" font-weight="700" fill="#135C6B">${escapeXml(yoyText)}</text>

  <rect x="314" y="394" width="206" height="32" rx="16" fill="#8A4808" fill-opacity="0.09" stroke="#8A4808" stroke-opacity="0.32" stroke-width="1" />
  <text x="417" y="415" text-anchor="middle" font-family="${SANS_FONT}" font-size="13.5" font-weight="600" fill="#8A4808">最长连续 ${data.calendar.continuousStreak} 天</text>

  <!-- Right Rank Medallion -->
  <rect x="728" y="256" width="268" height="162" rx="16" fill="#FFFFFF" fill-opacity="0.76" stroke="#8A4808" stroke-opacity="0.32" stroke-width="1.5" />
  <text x="970" y="290" text-anchor="end" font-family="${MONO_FONT}" font-size="11.5" font-weight="700" letter-spacing="2" fill="#8A4808">DEVELOPER RANK</text>
  <text x="970" y="358" text-anchor="end" font-family="${SERIF_FONT}" font-size="60" font-weight="700" fill="#8A4808">Rank ${escapeXml(data.achievements.rankGrade)}</text>
  <text x="970" y="394" text-anchor="end" font-family="${MONO_FONT}" font-size="14" font-weight="600" fill="#405662">${escapeXml(data.achievements.topPercent)} · ${data.year} 年度评级</text>

  <!-- Heatmap Card -->
  <rect x="84" y="466" width="912" height="278" rx="16" fill="#FFFFFF" fill-opacity="0.74" stroke="#8A4808" stroke-opacity="0.20" stroke-width="1.2" />
  <text x="112" y="506" font-family="${SERIF_FONT}" font-size="21" font-weight="700" fill="#1B2A32">${data.year} 全年贡献热力图</text>
  <text x="790" y="504" text-anchor="end" font-family="${MONO_FONT}" font-size="11.5" fill="#566C78">Less</text>
  <rect x="802" y="494" width="12" height="12" rx="3" fill="#EAE2D3" />
  <rect x="820" y="494" width="12" height="12" rx="3" fill="#DFECEA" />
  <rect x="838" y="494" width="12" height="12" rx="3" fill="#9DD0CC" />
  <rect x="856" y="494" width="12" height="12" rx="3" fill="#4A99A0" />
  <rect x="874" y="494" width="12" height="12" rx="3" fill="#135C6B" />
  <rect x="892" y="494" width="12" height="12" rx="3" fill="#8A4808" />
  <text x="914" y="504" font-family="${MONO_FONT}" font-size="11.5" fill="#566C78">More</text>

  ${renderHeatmapGroup(
    data,
    102,
    548,
    {
      empty: "#EAE2D3",
      levels: ["#DFECEA", "#9DD0CC", "#4A99A0", "#135C6B", "#8A4808"],
      label: "#405662",
      peakStroke: "#9A3418",
    },
    12.8,
    3.1,
    2.8,
  )}
  <line x1="112" y1="690" x2="968" y2="690" stroke="#8A4808" stroke-opacity="0.22" stroke-dasharray="4 4" />
  <text x="112" y="722" font-family="${MONO_FONT}" font-size="13" fill="#405662">${data.calendar.activeDays} / ${data.calendar.totalDays || 365} 天活跃 · 日均 <tspan fill="#9A3418" font-weight="700">${avgPerDay}</tspan> 次贡献</text>
  <text x="968" y="722" text-anchor="end" font-family="${MONO_FONT}" font-size="13" fill="#405662">单日最高峰 <tspan fill="#9A3418" font-weight="700">${escapeXml(peakText)}</tspan></text>

  <!-- Contributions 3-col -->
  <text x="84" y="794" font-family="${SERIF_FONT}" font-size="21" font-weight="700" fill="#1B2A32">年度贡献量</text>
  <text x="996" y="792" text-anchor="end" font-family="${MONO_FONT}" font-size="12.5" fill="#566C78">COMMITS · PULL REQUESTS · ISSUES</text>

  <rect x="84" y="814" width="292" height="162" rx="14" fill="#FFFFFF" fill-opacity="0.74" stroke="#8A4808" stroke-opacity="0.18" stroke-width="1.2" />
  <text x="108" y="848" font-family="${MONO_FONT}" font-size="12.5" font-weight="600" letter-spacing="1.6" fill="#566C78">COMMITS</text>
  <text x="108" y="914" font-family="${SERIF_FONT}" font-size="52" font-weight="700" fill="#135C6B">${fmt(data.contributions.commits)}</text>
  <text x="108" y="950" font-family="${SANS_FONT}" font-size="13.5" fill="#566C78">${data.contributions.privateContributions > 0 ? `公开提交 · 另有 +${fmt(data.contributions.privateContributions)} 私有贡献` : "全年公开代码提交"}</text>

  <rect x="394" y="814" width="292" height="162" rx="14" fill="#FFFFFF" fill-opacity="0.74" stroke="#8A4808" stroke-opacity="0.18" stroke-width="1.2" />
  <text x="418" y="848" font-family="${MONO_FONT}" font-size="12.5" font-weight="600" letter-spacing="1.6" fill="#566C78">PULL REQUESTS</text>
  <text x="418" y="914" font-family="${SERIF_FONT}" font-size="52" font-weight="700" fill="#1B2A32">${fmt(data.contributions.prs)}</text>
  <text x="418" y="950" font-family="${SANS_FONT}" font-size="13.5" fill="#566C78">全年发起 PR · ${fmt(data.contributions.reviews)} 次 Reviews</text>

  <rect x="704" y="814" width="292" height="162" rx="14" fill="#FFFFFF" fill-opacity="0.74" stroke="#8A4808" stroke-opacity="0.18" stroke-width="1.2" />
  <text x="728" y="848" font-family="${MONO_FONT}" font-size="12.5" font-weight="600" letter-spacing="1.6" fill="#566C78">ISSUES</text>
  <text x="728" y="914" font-family="${SERIF_FONT}" font-size="52" font-weight="700" fill="#1B2A32">${fmt(data.contributions.issues)}</text>
  <text x="728" y="950" font-family="${SANS_FONT}" font-size="13.5" fill="#566C78">问题追踪 · 新建 ${fmt(data.contributions.newRepos)} 个仓库</text>

  <!-- Achievements Card -->
  <rect x="84" y="1014" width="912" height="286" rx="16" fill="#FFFFFF" fill-opacity="0.74" stroke="#8A4808" stroke-opacity="0.22" stroke-width="1.2" />
  <text x="112" y="1054" font-family="${SERIF_FONT}" font-size="21" font-weight="700" fill="#1B2A32">成就与里程碑</text>
  <text x="968" y="1052" text-anchor="end" font-family="${MONO_FONT}" font-size="12" fill="#566C78">STARS · RANK · ACHIEVEMENTS</text>

  <text x="112" y="1096" font-family="${SANS_FONT}" font-size="13.5" fill="#566C78">原创仓库累计星标</text>
  <text x="112" y="1152" font-family="${SERIF_FONT}" font-size="46" font-weight="700" fill="#8A4808">${fmt(data.achievements.totalStars)}</text>
  ${starPath(118 + fmt(data.achievements.totalStars).length * 25, 1118, 28, "#8A4808")}
  <text x="112" y="1182" font-family="${MONO_FONT}" font-size="12" fill="#566C78">${fmt(data.achievements.totalForks)} Forks · 单仓最高 ${fmt(data.achievements.topRepoStars)}★</text>

  <text x="418" y="1096" font-family="${SANS_FONT}" font-size="13.5" fill="#566C78">开发者全球排名</text>
  <text x="418" y="1152" font-family="${SERIF_FONT}" font-size="46" font-weight="700" fill="#1B2A32">${escapeXml(data.achievements.topPercent)}</text>
  <text x="418" y="1182" font-family="${MONO_FONT}" font-size="12" fill="#566C78">Rank ${escapeXml(data.achievements.rankGrade)} · ${fmt(data.user.followers)} Followers</text>

  <text x="720" y="1096" font-family="${SANS_FONT}" font-size="13.5" fill="#566C78">单日最高爆发</text>
  <text x="720" y="1152" font-family="${SERIF_FONT}" font-size="46" font-weight="700" fill="#1B2A32">${fmt(data.calendar.peakDay.count)}</text>
  <text x="720" y="1182" font-family="${MONO_FONT}" font-size="12" fill="#566C78">${escapeXml(data.calendar.peakDay.date.replace(/-/g, "."))} · 最强 ${data.calendar.bestMonth} 月</text>

  <line x1="112" y1="1210" x2="968" y2="1210" stroke="#8A4808" stroke-opacity="0.22" stroke-dasharray="4 4" />
  ${renderBadgesRowSvg(badges, 112, 1234, 856, {
    bg: "rgba(19, 92, 107, 0.08)",
    border: "rgba(19, 92, 107, 0.25)",
    text: "#1B2A32",
    tier: "#8A4808",
    rx: 16,
  })}

  <!-- Footer -->
  <line x1="84" y1="1338" x2="996" y2="1338" stroke="#23323A" stroke-opacity="0.16" stroke-width="1.5" />
  <text x="84" y="1370" font-family="${MONO_FONT}" font-size="12.5" fill="#566C78">GITHUB YEAR IN REVIEW · ${data.year}</text>
  <text x="996" y="1370" text-anchor="end" font-family="${MONO_FONT}" font-size="13" font-weight="700" fill="#8A4808">${POSTER_WATERMARK_URL}</text>
</svg>`;
}

// =========================================================================
// 2. MIDNIGHT OBSERVATORY (星夜流金风)
// =========================================================================
function buildMidnightSvg(data: GitWrappedSummary): string {
  const totalStr = fmt(data.contributions.total);
  const fullYear =
    data.calendar.totalDays > 0 &&
    data.calendar.activeDays >= data.calendar.totalDays;
  const avgPerDay =
    data.calendar.totalDays > 0
      ? (data.contributions.total / data.calendar.totalDays).toFixed(1)
      : "0.0";
  const handle = `@${truncateText(data.user.login, 24)}`;
  const displayName = data.user.name ? truncateText(data.user.name, 16) : "";
  const badges = resolveDisplayBadges(data);
  const yoyBadge =
    data.contributions.yoyRatio !== null
      ? `↗ 同比 ${data.contributions.yoyRatio}×`
      : `↗ 日均 ${avgPerDay} 次`;

  let starDots = "";
  let seed = 20261231 + data.year;
  const rnd = () => {
    seed = (seed * 1664525 + 1013904223) % 4294967296;
    return seed / 4294967296;
  };
  for (let i = 0; i < 80; i += 1) {
    const x = Math.round(rnd() * 1080);
    const y = Math.round(rnd() * 1440);
    const r = (rnd() * 1.6 + 0.5).toFixed(2);
    const op = (rnd() * 0.5 + 0.15).toFixed(2);
    starDots += `<circle cx="${x}" cy="${y}" r="${r}" fill="${i % 4 === 0 ? "#ECC878" : "#F5F8FF"}" opacity="${op}" />`;
  }

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${POSTER_WIDTH} ${POSTER_HEIGHT}" width="${POSTER_WIDTH}" height="${POSTER_HEIGHT}">
  <defs>
    <linearGradient id="midBg" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#090F20" />
      <stop offset="50%" stop-color="#132148" />
      <stop offset="100%" stop-color="#1C2F57" />
    </linearGradient>
    <radialGradient id="midGlow1" cx="10%" cy="8%" r="55%">
      <stop offset="0%" stop-color="#ECC878" stop-opacity="0.22" />
      <stop offset="100%" stop-color="#ECC878" stop-opacity="0" />
    </radialGradient>
    <radialGradient id="midGlow2" cx="92%" cy="14%" r="55%">
      <stop offset="0%" stop-color="#BF91F3" stop-opacity="0.20" />
      <stop offset="100%" stop-color="#BF91F3" stop-opacity="0" />
    </radialGradient>
    <radialGradient id="midGlow3" cx="50%" cy="100%" r="55%">
      <stop offset="0%" stop-color="#FF9A62" stop-opacity="0.18" />
      <stop offset="100%" stop-color="#FF9A62" stop-opacity="0" />
    </radialGradient>
    <linearGradient id="goldText" x1="0" y1="0" x2="1" y2="0">
      <stop offset="0%" stop-color="#FFFFFF" />
      <stop offset="55%" stop-color="#F6E2B8" />
      <stop offset="100%" stop-color="#ECC878" />
    </linearGradient>
    <linearGradient id="avatarRingGrad" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#ECC878" />
      <stop offset="50%" stop-color="#57E3CF" />
      <stop offset="100%" stop-color="#BF91F3" />
    </linearGradient>
  </defs>

  <rect width="1080" height="1440" fill="url(#midBg)" />
  <rect width="1080" height="1440" fill="url(#midGlow1)" />
  <rect width="1080" height="1440" fill="url(#midGlow2)" />
  <rect width="1080" height="1440" fill="url(#midGlow3)" />
  ${starDots}
  <circle cx="940" cy="180" r="310" fill="none" stroke="#ECC878" stroke-opacity="0.12" stroke-width="1" />
  <circle cx="940" cy="180" r="258" fill="none" stroke="#57E3CF" stroke-opacity="0.08" stroke-width="1" />

  <!-- Top Bar -->
  <circle cx="96" cy="96" r="41" fill="none" stroke="url(#avatarRingGrad)" stroke-width="3.5" />
  ${renderAvatarSvg(data, 96, 96, 37, "av-mid", "#0B1226", "#1C2F57", "#ECC878")}
  <text x="156" y="80" font-family="${MONO_FONT}" font-size="12.5" letter-spacing="2.4" fill="#ECC878">GITHUB YEAR IN CODE · MIDNIGHT</text>
  <text x="156" y="118" font-family="${SANS_FONT}" font-size="${headerHandleFontSize(handle.length + displayName.length, 32)}" font-weight="700" fill="#F5F8FF">${escapeXml(handle)}${displayName ? `  <tspan font-size="17" font-weight="400" fill="#C2D2EA">${escapeXml(displayName)}</tspan>` : ""}</text>

  <text x="1026" y="106" text-anchor="end" font-family="${SERIF_FONT}" font-size="62" font-weight="700" fill="#ECC878">${data.year}</text>
  <text x="1026" y="130" text-anchor="end" font-family="${MONO_FONT}" font-size="12" letter-spacing="2" fill="#57E3CF">${data.calendar.activeDays} / ${data.calendar.totalDays || 365} DAYS ACTIVE</text>

  <!-- Hero Card -->
  <rect x="54" y="176" width="972" height="266" rx="22" fill="#121C36" fill-opacity="0.78" stroke="#F6E2B8" stroke-opacity="0.24" stroke-width="1.2" />
  <text x="94" y="226" font-family="${MONO_FONT}" font-size="13.5" letter-spacing="2.2" fill="#AFC3DD">TOTAL CONTRIBUTIONS IN ${data.year}</text>
  <text x="90" y="340" font-family="${SANS_FONT}" font-size="${heroNumberFontSize(totalStr, 112)}" font-weight="800" letter-spacing="-2.5" fill="url(#goldText)">${escapeXml(totalStr)}</text>

  <rect x="94" y="366" width="166" height="32" rx="16" fill="#38E094" fill-opacity="0.14" stroke="#38E094" stroke-opacity="0.46" />
  <text x="177" y="387" text-anchor="middle" font-family="${MONO_FONT}" font-size="13" font-weight="600" fill="#38E094">● ${fullYear ? "全年满勤" : `${data.calendar.activeDays} 天活跃`}</text>

  <rect x="272" y="366" width="174" height="32" rx="16" fill="#ECC878" fill-opacity="0.15" stroke="#ECC878" stroke-opacity="0.48" />
  <text x="359" y="387" text-anchor="middle" font-family="${MONO_FONT}" font-size="13" font-weight="600" fill="#F4D692">★ 连续 ${data.calendar.continuousStreak} 天</text>

  <rect x="458" y="366" width="154" height="32" rx="16" fill="#57E3CF" fill-opacity="0.14" stroke="#57E3CF" stroke-opacity="0.44" />
  <text x="535" y="387" text-anchor="middle" font-family="${MONO_FONT}" font-size="13" font-weight="600" fill="#57E3CF">${escapeXml(yoyBadge)}</text>

  <!-- Rank Orb -->
  <circle cx="882" cy="309" r="98" fill="#0B1226" fill-opacity="0.82" stroke="#ECC878" stroke-opacity="0.68" stroke-width="2" />
  <circle cx="882" cy="309" r="88" fill="none" stroke="#57E3CF" stroke-opacity="0.18" stroke-width="1" />
  <text x="882" y="264" text-anchor="middle" font-family="${MONO_FONT}" font-size="11.5" letter-spacing="2" fill="#C2D2EA">RANK</text>
  <text x="882" y="330" text-anchor="middle" font-family="${SERIF_FONT}" font-size="72" font-weight="700" fill="#ECC878">${escapeXml(data.achievements.rankGrade)}</text>
  <text x="882" y="366" text-anchor="middle" font-family="${MONO_FONT}" font-size="15.5" font-weight="700" fill="#57E3CF">${escapeXml(data.achievements.topPercent)}</text>

  <!-- Heatmap Panel -->
  <rect x="54" y="476" width="972" height="278" rx="20" fill="#0D162C" fill-opacity="0.68" stroke="#F6E2B8" stroke-opacity="0.20" stroke-width="1.2" />
  <text x="84" y="516" font-family="${SANS_FONT}" font-size="19" font-weight="600" fill="#F5F8FF">${data.year} 星空贡献热力图</text>
  <text x="996" y="514" text-anchor="end" font-family="${MONO_FONT}" font-size="12.5" fill="#AFC3DD">53 WEEKS · 橙框标示单日峰值</text>
  ${renderHeatmapGroup(
    data,
    78,
    556,
    {
      empty: "rgba(255,255,255,0.06)",
      levels: ["rgba(87,227,207,0.18)", "rgba(87,227,207,0.38)", "rgba(87,227,207,0.68)", "#57E3CF", "#ECC878"],
      label: "#AFC3DD",
      peakStroke: "#FF9A62",
    },
    13.6,
    3.2,
    3,
  )}
  <line x1="84" y1="702" x2="996" y2="702" stroke="#FFFFFF" stroke-opacity="0.09" />
  <text x="84" y="732" font-family="${MONO_FONT}" font-size="13" fill="#C2D2EA">日均 <tspan fill="#ECC878" font-weight="700">${avgPerDay}</tspan> 次贡献 · 最强 <tspan fill="#ECC878" font-weight="700">${data.calendar.bestMonth} 月 (${fmt(data.calendar.bestMonthCount)})</tspan></text>
  <text x="996" y="732" text-anchor="end" font-family="${MONO_FONT}" font-size="13" fill="#C2D2EA">单日最高 <tspan fill="#ECC878" font-weight="700">${escapeXml(data.calendar.peakDay.date.replace(/-/g, "."))} · ${fmt(data.calendar.peakDay.count)} 次</tspan></text>

  <!-- Contributions 3-col -->
  <rect x="54" y="788" width="312" height="172" rx="18" fill="#0D162C" fill-opacity="0.70" stroke="#F6E2B8" stroke-opacity="0.18" stroke-width="1.2" />
  <text x="80" y="826" font-family="${MONO_FONT}" font-size="12.5" letter-spacing="1.8" fill="#9FB5D1">COMMITS</text>
  <text x="80" y="896" font-family="${SANS_FONT}" font-size="50" font-weight="800" fill="#57E3CF">${fmt(data.contributions.commits)}</text>
  <text x="80" y="932" font-family="${SANS_FONT}" font-size="13.5" fill="#9FB5D1">${data.contributions.privateContributions > 0 ? `公开提交 · +${fmt(data.contributions.privateContributions)} 私有贡献` : "公开代码提交"}</text>

  <rect x="384" y="788" width="312" height="172" rx="18" fill="#0D162C" fill-opacity="0.70" stroke="#F6E2B8" stroke-opacity="0.18" stroke-width="1.2" />
  <text x="410" y="826" font-family="${MONO_FONT}" font-size="12.5" letter-spacing="1.8" fill="#9FB5D1">PULL REQUESTS</text>
  <text x="410" y="896" font-family="${SANS_FONT}" font-size="50" font-weight="800" fill="#F5F8FF">${fmt(data.contributions.prs)}</text>
  <text x="410" y="932" font-family="${SANS_FONT}" font-size="13.5" fill="#9FB5D1">${fmt(data.contributions.reviews)} 次 Code Reviews</text>

  <rect x="714" y="788" width="312" height="172" rx="18" fill="#0D162C" fill-opacity="0.70" stroke="#F6E2B8" stroke-opacity="0.18" stroke-width="1.2" />
  <text x="740" y="826" font-family="${MONO_FONT}" font-size="12.5" letter-spacing="1.8" fill="#9FB5D1">ISSUES</text>
  <text x="740" y="896" font-family="${SANS_FONT}" font-size="50" font-weight="800" fill="#D2B0FA">${fmt(data.contributions.issues)}</text>
  <text x="740" y="932" font-family="${SANS_FONT}" font-size="13.5" fill="#9FB5D1">全年新建 ${fmt(data.contributions.newRepos)} 个仓库</text>

  <!-- Achievements Panel -->
  <rect x="54" y="994" width="972" height="332" rx="20" fill="#0D162C" fill-opacity="0.68" stroke="#F6E2B8" stroke-opacity="0.20" stroke-width="1.2" />
  <text x="84" y="1034" font-family="${SANS_FONT}" font-size="19" font-weight="600" fill="#F5F8FF">年度成就</text>
  <text x="996" y="1032" text-anchor="end" font-family="${MONO_FONT}" font-size="12" fill="#AFC3DD">STARS · RANK · ACHIEVEMENTS</text>

  <rect x="84" y="1056" width="292" height="162" rx="14" fill="#080E1E" fill-opacity="0.58" stroke="#FFFFFF" stroke-opacity="0.09" />
  <text x="106" y="1090" font-family="${SANS_FONT}" font-size="13" fill="#9FB5D1">累计原创 Star</text>
  <text x="106" y="1146" font-family="${SANS_FONT}" font-size="40" font-weight="800" fill="#ECC878">${fmt(data.achievements.totalStars)}</text>
  ${starPath(114 + fmt(data.achievements.totalStars).length * 24, 1116, 26, "#ECC878")}
  <text x="106" y="1186" font-family="${MONO_FONT}" font-size="12" fill="#8FA7C7">${fmt(data.achievements.totalForks)} Forks · 单仓最高 ${fmt(data.achievements.topRepoStars)}★</text>

  <rect x="394" y="1056" width="292" height="162" rx="14" fill="#080E1E" fill-opacity="0.58" stroke="#FFFFFF" stroke-opacity="0.09" />
  <text x="416" y="1090" font-family="${SANS_FONT}" font-size="13" fill="#9FB5D1">最长连续活跃</text>
  <text x="416" y="1146" font-family="${SANS_FONT}" font-size="40" font-weight="800" fill="#57E3CF">${data.calendar.continuousStreak} 天</text>
  <text x="416" y="1186" font-family="${MONO_FONT}" font-size="12" fill="#8FA7C7">${data.calendar.activeDays} / ${data.calendar.totalDays || 365} 天活跃</text>

  <rect x="704" y="1056" width="292" height="162" rx="14" fill="#080E1E" fill-opacity="0.58" stroke="#FFFFFF" stroke-opacity="0.09" />
  <text x="726" y="1090" font-family="${SANS_FONT}" font-size="13" fill="#9FB5D1">单日爆发峰值</text>
  <text x="726" y="1146" font-family="${SANS_FONT}" font-size="40" font-weight="800" fill="#FF9A62">${fmt(data.calendar.peakDay.count)}</text>
  <text x="726" y="1186" font-family="${MONO_FONT}" font-size="12" fill="#8FA7C7">${escapeXml(data.calendar.peakDay.date.replace(/-/g, "."))} · ${fmt(data.user.followers)} Followers</text>

  ${renderBadgesRowSvg(badges, 84, 1252, 912, {
    bg: "rgba(191, 145, 243, 0.12)",
    border: "rgba(191, 145, 243, 0.34)",
    text: "#EEF4FF",
    tier: "#ECC878",
    rx: 16,
  })}

  <!-- Footer -->
  <text x="54" y="1394" font-family="${MONO_FONT}" font-size="13" fill="#9FB5D1">GITHUB YEAR IN REVIEW · ${data.year}</text>
  <text x="1026" y="1394" text-anchor="end" font-family="${MONO_FONT}" font-size="13" font-weight="700" fill="#ECC878">${POSTER_WATERMARK_URL}</text>
</svg>`;
}

// =========================================================================
// 3. SWISS MINIMAL POSTER (瑞士极简网格风)
// =========================================================================
function buildSwissSvg(data: GitWrappedSummary): string {
  const totalStr = fmt(data.contributions.total);
  const fullYear =
    data.calendar.totalDays > 0 &&
    data.calendar.activeDays >= data.calendar.totalDays;
  const avgPerDay =
    data.calendar.totalDays > 0
      ? (data.contributions.total / data.calendar.totalDays).toFixed(1)
      : "0.0";
  const upperHandle = `@${truncateText(data.user.login.toUpperCase(), 18)}`;
  const subName = data.user.name
    ? `${truncateText(data.user.name, 16)} · GITHUB YEAR IN REVIEW`
    : "GITHUB YEAR IN REVIEW";
  const badges = resolveDisplayBadges(data);
  const yoyStrip =
    data.contributions.yoyRatio !== null
      ? `↑ ${data.contributions.yoyRatio}× YoY`
      : `AVG ${avgPerDay}/DAY`;

  // Crisp barcode graphic
  let barcode = "";
  let bx = 816;
  const pat = [3, 1, 2, 1, 4, 2, 1, 3, 1, 2, 1, 1, 4, 1, 2, 3, 1, 2, 2, 1, 3, 1, 4, 1, 2, 1, 3, 2, 1, 2, 4, 1, 2];
  pat.forEach((w, idx) => {
    if (idx % 2 === 0) {
      barcode += `<rect x="${bx.toFixed(1)}" y="74" width="${(w * 2.1).toFixed(1)}" height="46" fill="#111315" />`;
    }
    bx += w * 2.1 + 1.6;
  });

  const swissFontSize = swissHandleFontSize(upperHandle.length);
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${POSTER_WIDTH} ${POSTER_HEIGHT}" width="${POSTER_WIDTH}" height="${POSTER_HEIGHT}">
  <rect width="1080" height="1440" fill="#F4F3EE" />

  <!-- Top Band -->
  <line x1="48" y1="48" x2="1032" y2="48" stroke="#111315" stroke-width="7" />
  ${renderAvatarSvg(data, 84, 104, 34, "av-swiss", "#111315", "#111315", "#00E676", true)}
  <text x="138" y="106" font-family="${SANS_FONT}" font-size="${swissFontSize}" font-weight="900" letter-spacing="${swissFontSize >= 36 ? "-1.5" : "-1"}" fill="#111315">${data.year}<tspan fill="#00A859">//</tspan>${escapeXml(upperHandle)}</text>
  <text x="138" y="134" font-family="${MONO_FONT}" font-size="13.5" letter-spacing="1" fill="#4A4E54">${escapeXml(subName)}</text>
  ${barcode}
  <text x="1032" y="138" text-anchor="end" font-family="${MONO_FONT}" font-size="11.5" letter-spacing="1.6" fill="#4A4E54">${data.calendar.activeDays}D · ${data.contributions.total} · RANK-${escapeXml(data.achievements.rankGrade)}</text>
  <line x1="48" y1="164" x2="1032" y2="164" stroke="#111315" stroke-width="2" />

  <!-- Hero Split -->
  <line x1="696" y1="164" x2="696" y2="430" stroke="#111315" stroke-width="2" />
  <text x="48" y="212" font-family="${MONO_FONT}" font-size="12.5" letter-spacing="2" fill="#4A4E54">01 // TOTAL CONTRIBUTIONS</text>
  <text x="44" y="344" font-family="${SANS_FONT}" font-size="${heroNumberFontSize(totalStr, 128)}" font-weight="900" letter-spacing="-4" fill="#111315">${escapeXml(totalStr)}</text>

  <rect x="48" y="368" width="268" height="34" fill="#111315" />
  <text x="182" y="390" text-anchor="middle" font-family="${MONO_FONT}" font-size="13" font-weight="700" fill="#00E676">■ ${data.calendar.activeDays} / ${data.calendar.totalDays || 365} ${fullYear ? "FULL ATTENDANCE" : "DAYS ACTIVE"}</text>

  <rect x="328" y="368" width="136" height="34" fill="none" stroke="#111315" stroke-width="1.5" />
  <text x="396" y="390" text-anchor="middle" font-family="${MONO_FONT}" font-size="13" font-weight="700" fill="#111315">STREAK ${data.calendar.continuousStreak}d</text>

  <rect x="476" y="368" width="132" height="34" fill="none" stroke="#111315" stroke-width="1.5" />
  <text x="542" y="390" text-anchor="middle" font-family="${MONO_FONT}" font-size="13" font-weight="700" fill="#111315">${escapeXml(yoyStrip)}</text>

  <!-- Right Rank -->
  <text x="724" y="212" font-family="${MONO_FONT}" font-size="12" letter-spacing="2" fill="#4A4E54">GLOBAL PERCENTILE</text>
  <text x="724" y="286" font-family="${SANS_FONT}" font-size="60" font-weight="900" letter-spacing="-2" fill="#00924B">${escapeXml(data.achievements.topPercent)}</text>
  <rect x="724" y="306" width="112" height="34" fill="#00A859" />
  <text x="780" y="329" text-anchor="middle" font-family="${MONO_FONT}" font-size="15" font-weight="800" letter-spacing="1" fill="#F4F3EE">RANK ${escapeXml(data.achievements.rankGrade)}</text>
  <text x="724" y="398" font-family="${MONO_FONT}" font-size="12.5" fill="#4A4E54">${data.contributions.prevYearTotal > 0 ? `${data.year - 1}: ${fmt(data.contributions.prevYearTotal)} → ${totalStr}` : `FOLLOWERS: ${fmt(data.user.followers)}`}</text>
  <line x1="48" y1="430" x2="1032" y2="430" stroke="#111315" stroke-width="2" />

  <!-- Heatmap Section -->
  <text x="48" y="476" font-family="${SANS_FONT}" font-size="18" font-weight="800" letter-spacing="0.8" fill="#111315">02 // 365-DAY CONTRIBUTION HEATMAP</text>
  <text x="1032" y="474" text-anchor="end" font-family="${MONO_FONT}" font-size="12.5" fill="#4A4E54">53 WEEKS · ${avgPerDay} AVG/DAY</text>
  ${renderHeatmapGroup(
    data,
    48,
    522,
    {
      empty: "#E5E4DE",
      levels: ["#C6F0CF", "#82DD95", "#36BC5D", "#18883B", "#094D20"],
      label: "#4A4E54",
      peakStroke: "#111315",
    },
    14.5,
    3.5,
    2.2,
  )}
  <text x="48" y="688" font-family="${MONO_FONT}" font-size="13" fill="#363A40">PEAK MONTH: <tspan fill="#008B47" font-weight="700">${MONTH_SHORT[data.calendar.bestMonth - 1]} (${fmt(data.calendar.bestMonthCount)})</tspan></text>
  <text x="1032" y="688" text-anchor="end" font-family="${MONO_FONT}" font-size="13" fill="#363A40">PEAK SINGLE DAY: <tspan fill="#008B47" font-weight="700">${escapeXml(data.calendar.peakDay.date)} (${fmt(data.calendar.peakDay.count)})</tspan></text>
  <line x1="48" y1="718" x2="1032" y2="718" stroke="#111315" stroke-width="2" />

  <!-- Contributions 3-col -->
  <line x1="376" y1="718" x2="376" y2="958" stroke="#111315" stroke-width="2" />
  <line x1="704" y1="718" x2="704" y2="958" stroke="#111315" stroke-width="2" />

  <text x="48" y="768" font-family="${MONO_FONT}" font-size="12.5" letter-spacing="1.6" fill="#555A60">03 // COMMITS</text>
  <text x="48" y="858" font-family="${SANS_FONT}" font-size="56" font-weight="900" letter-spacing="-1.5" fill="#00924B">${fmt(data.contributions.commits)}</text>
  <text x="48" y="908" font-family="${SANS_FONT}" font-size="13" fill="#555A60">${data.contributions.privateContributions > 0 ? `+${fmt(data.contributions.privateContributions)} 私有仓贡献` : "公开代码提交"}</text>

  <text x="404" y="768" font-family="${MONO_FONT}" font-size="12.5" letter-spacing="1.6" fill="#555A60">04 // PULL REQUESTS</text>
  <text x="404" y="858" font-family="${SANS_FONT}" font-size="56" font-weight="900" letter-spacing="-1.5" fill="#111315">${fmt(data.contributions.prs)}</text>
  <text x="404" y="908" font-family="${MONO_FONT}" font-size="13" fill="#555A60">${fmt(data.contributions.reviews)} Code Reviews</text>

  <text x="732" y="768" font-family="${MONO_FONT}" font-size="12.5" letter-spacing="1.6" fill="#555A60">05 // ISSUES</text>
  <text x="732" y="858" font-family="${SANS_FONT}" font-size="56" font-weight="900" letter-spacing="-1.5" fill="#111315">${fmt(data.contributions.issues)}</text>
  <text x="732" y="908" font-family="${MONO_FONT}" font-size="13" fill="#555A60">${fmt(data.contributions.newRepos)} New Repositories</text>
  <line x1="48" y1="958" x2="1032" y2="958" stroke="#111315" stroke-width="2" />

  <!-- Achievements Section -->
  <text x="48" y="1008" font-family="${SANS_FONT}" font-size="18" font-weight="800" letter-spacing="0.8" fill="#111315">06 // ACHIEVEMENTS &amp; STARS</text>
  <text x="1032" y="1006" text-anchor="end" font-family="${MONO_FONT}" font-size="12.5" fill="#4A4E54">GITHUB ANNUAL RECAP</text>

  <line x1="48" y1="1044" x2="48" y2="1152" stroke="#00A859" stroke-width="4" />
  <text x="68" y="1062" font-family="${MONO_FONT}" font-size="12" letter-spacing="1" fill="#555A60">TOTAL STARS (ORIG)</text>
  <text x="68" y="1116" font-family="${SANS_FONT}" font-size="42" font-weight="900" fill="#111315">${fmt(data.achievements.totalStars)}</text>
  ${starPath(76 + fmt(data.achievements.totalStars).length * 25, 1086, 26, "#00924B")}
  <text x="68" y="1146" font-family="${MONO_FONT}" font-size="12" fill="#555A60">${fmt(data.achievements.totalForks)} Forks · 单仓最高 ${fmt(data.achievements.topRepoStars)}★</text>

  <line x1="388" y1="1044" x2="388" y2="1152" stroke="#111315" stroke-width="4" />
  <text x="408" y="1062" font-family="${MONO_FONT}" font-size="12" letter-spacing="1" fill="#555A60">PEAK SINGLE DAY</text>
  <text x="408" y="1116" font-family="${SANS_FONT}" font-size="42" font-weight="900" fill="#111315">${fmt(data.calendar.peakDay.count)}</text>
  <text x="408" y="1146" font-family="${MONO_FONT}" font-size="12" fill="#555A60">${escapeXml(data.calendar.peakDay.date)} · 最强 ${data.calendar.bestMonth} 月</text>

  <line x1="728" y1="1044" x2="728" y2="1152" stroke="#111315" stroke-width="4" />
  <text x="748" y="1062" font-family="${MONO_FONT}" font-size="12" letter-spacing="1" fill="#555A60">ACTIVE STREAK</text>
  <text x="748" y="1116" font-family="${SANS_FONT}" font-size="42" font-weight="900" fill="#111315">${data.calendar.continuousStreak}d</text>
  <text x="748" y="1146" font-family="${MONO_FONT}" font-size="12" fill="#555A60">${data.calendar.activeDays} / ${data.calendar.totalDays || 365} 天活跃</text>

  ${renderBadgesRowSvg(badges, 48, 1208, 984, {
    bg: "#FFFFFF",
    border: "#111315",
    text: "#111315",
    tier: "#008B47",
    rx: 0,
  })}

  <!-- Footer -->
  <line x1="48" y1="1334" x2="1032" y2="1334" stroke="#111315" stroke-width="5" />
  <text x="48" y="1374" font-family="${MONO_FONT}" font-size="13" font-weight="700" fill="#111315">EOF // GITHUB ${data.year} ANNUAL RECAP</text>
  <text x="1032" y="1374" text-anchor="end" font-family="${MONO_FONT}" font-size="13" font-weight="700" fill="#008B47">${POSTER_WATERMARK_URL.toUpperCase()}</text>
</svg>`;
}

// =========================================================================
// 4. FOREST 3D SKYLINE (森林 3D 天际线)
// =========================================================================
function buildForest3DSvg(data: GitWrappedSummary): string {
  const totalStr = fmt(data.contributions.total);
  const fullYear =
    data.calendar.totalDays > 0 &&
    data.calendar.activeDays >= data.calendar.totalDays;
  const handle = `@${truncateText(data.user.login, 24)}`;
  const displayName = data.user.name ? truncateText(data.user.name, 16) : "";
  const badges = resolveDisplayBadges(data);
  const { maxDayCount } = computeThresholds(data);
  const denom = Math.max(1, maxDayCount);

  // Isometric 3D projection strictly bounded inside stage (x: 52..1028, y: 306..938)
  const cw = 12.2;
  const cy = 5.6;
  const rw = -12.6;
  const ry = 7.6;
  const originX = 236;
  const originY = 550;
  const project = (c: number, r: number, z: number): [number, number] => [
    originX + c * cw + r * rw,
    originY + c * cy + r * ry - z,
  ];
  const calcH = (cnt: number): number =>
    cnt <= 0 ? 4 : 8 + Math.pow(cnt / denom, 0.72) * 205;
  const pt = (p: [number, number]) => `${p[0].toFixed(1)},${p[1].toFixed(1)}`;

  const p0 = project(-0.6, -0.6, 0);
  const p1 = project(53.4, -0.6, 0);
  const p2 = project(53.4, 7.4, 0);
  const p3 = project(-0.6, 7.4, 0);
  const pd = 20;
  const b1: [number, number] = [p1[0], p1[1] + pd];
  const b2: [number, number] = [p2[0], p2[1] + pd];
  const b3: [number, number] = [p3[0], p3[1] + pd];

  const skyParts: string[] = [
    `<polygon points="${pt(p0)} ${pt(p1)} ${pt(p2)} ${pt(p3)}" fill="#0E2518" stroke="rgba(232,197,106,0.34)" stroke-width="1.2" />`,
    `<polygon points="${pt(p3)} ${pt(p2)} ${pt(b2)} ${pt(b3)}" fill="#09180F" stroke="rgba(111,214,176,0.22)" stroke-width="0.8" />`,
    `<polygon points="${pt(p2)} ${pt(p1)} ${pt(b1)} ${pt(b2)}" fill="#06110A" stroke="rgba(232,197,106,0.22)" stroke-width="0.8" />`,
  ];

  let peakTop: [number, number] | null = null;
  const gF = 0.14;
  const { thresholds } = computeThresholds(data);

  const visibleWeeks = data.calendar.weeks.slice(0, 54);
  for (let wi = 0; wi < visibleWeeks.length; wi += 1) {
    const week = visibleWeeks[wi];
    for (const d of week) {
      const r = d.weekday;
      const cnt = d.count;
      const h = calcH(cnt);
      const isPeak = cnt > 0 && d.date === data.calendar.peakDay.date;
      const c0 = wi + gF;
      const c1 = wi + 1 - gF;
      const r0 = r + gF;
      const r1 = r + 1 - gF;

      const t0 = project(c0, r0, h);
      const t1 = project(c1, r0, h);
      const t2 = project(c1, r1, h);
      const t3 = project(c0, r1, h);
      const g1 = project(c1, r0, 0);
      const g2 = project(c1, r1, 0);
      const g3 = project(c0, r1, 0);

      if (isPeak) {
        peakTop = [(t0[0] + t2[0]) / 2, (t0[1] + t2[1]) / 2];
      }

      const lvl = levelOf(cnt, thresholds);
      let topC = "#1E4B32";
      let leftC = "#133222";
      let rightC = "#0B1E14";
      if (isPeak) {
        topC = "#FFF2C2";
        leftC = "#E8C56A";
        rightC = "#B89640";
      } else if (lvl === 5) {
        topC = "#F0D488";
        leftC = "#7AE89E";
        rightC = "#2F8A56";
      } else if (lvl === 4) {
        topC = "#8FE06A";
        leftC = "#45B873";
        rightC = "#1F663E";
      } else if (lvl === 3) {
        topC = "#58D68D";
        leftC = "#2E8F5B";
        rightC = "#164B2E";
      } else if (lvl >= 1) {
        topC = "#359B69";
        leftC = "#1F6342";
        rightC = "#103623";
      }

      skyParts.push(
        `<polygon points="${pt(t3)} ${pt(t2)} ${pt(g2)} ${pt(g3)}" fill="${leftC}" />`,
        `<polygon points="${pt(t2)} ${pt(t1)} ${pt(g1)} ${pt(g2)}" fill="${rightC}" />`,
        `<polygon points="${pt(t0)} ${pt(t1)} ${pt(t2)} ${pt(t3)}" fill="${topC}" />`,
      );
    }
  }

  if (peakTop) {
    const [px, py] = peakTop;
    const boxW = 212;
    const boxH = 36;
    const shortDate = data.calendar.peakDay.date.slice(5).replace("-", ".");
    const labelText = `PEAK · ${shortDate} · ${fmt(data.calendar.peakDay.count)}`;

    if (py - 76 >= 320) {
      const rectX = Math.max(70, Math.min(796, px - boxW / 2));
      const labelY = py - 76;
      const anchorX = Math.max(rectX + 16, Math.min(rectX + boxW - 16, px));
      skyParts.push(
        `<line x1="${px.toFixed(1)}" y1="${(py - 4).toFixed(1)}" x2="${anchorX.toFixed(1)}" y2="${(labelY + boxH).toFixed(1)}" stroke="#E8C56A" stroke-width="1.6" stroke-dasharray="3 3" />`,
        `<circle cx="${px.toFixed(1)}" cy="${(py - 2).toFixed(1)}" r="4.5" fill="#FFF2C2" stroke="#E8C56A" stroke-width="2" />`,
        `<rect x="${rectX.toFixed(1)}" y="${labelY.toFixed(1)}" width="${boxW}" height="${boxH}" rx="8" fill="#07120C" fill-opacity="0.90" stroke="#E8C56A" stroke-width="1.3" />`,
        `<text x="${(rectX + boxW / 2).toFixed(1)}" y="${(labelY + 23).toFixed(1)}" text-anchor="middle" font-family="${MONO_FONT}" font-size="12.5" font-weight="700" fill="#F0D488">${escapeXml(labelText)}</text>`,
      );
    } else {
      // Early-year peak near top of stage: route callout laterally beside the column
      const toRight = px < 540;
      const rectX = toRight
        ? Math.min(796, px + 36)
        : Math.max(70, px - 36 - boxW);
      const labelY = Math.max(324, Math.min(880, py - boxH / 2));
      const lineEndX = toRight ? rectX : rectX + boxW;
      const lineEndY = labelY + boxH / 2;
      skyParts.push(
        `<line x1="${(px + (toRight ? 4 : -4)).toFixed(1)}" y1="${py.toFixed(1)}" x2="${lineEndX.toFixed(1)}" y2="${lineEndY.toFixed(1)}" stroke="#E8C56A" stroke-width="1.6" stroke-dasharray="3 3" />`,
        `<circle cx="${px.toFixed(1)}" cy="${py.toFixed(1)}" r="4.5" fill="#FFF2C2" stroke="#E8C56A" stroke-width="2" />`,
        `<rect x="${rectX.toFixed(1)}" y="${labelY.toFixed(1)}" width="${boxW}" height="${boxH}" rx="8" fill="#07120C" fill-opacity="0.90" stroke="#E8C56A" stroke-width="1.3" />`,
        `<text x="${(rectX + boxW / 2).toFixed(1)}" y="${(labelY + 23).toFixed(1)}" text-anchor="middle" font-family="${MONO_FONT}" font-size="12.5" font-weight="700" fill="#F0D488">${escapeXml(labelText)}</text>`,
      );
    }
  }

  const eng = project(24, 7.6, -12);
  const engLabel = `@${truncateText(data.user.login.toUpperCase(), 16)} · ${data.year} SKYLINE`;
  skyParts.push(
    `<text x="${eng[0].toFixed(1)}" y="${eng[1].toFixed(1)}" transform="rotate(24.7 ${eng[0].toFixed(1)} ${eng[1].toFixed(1)})" font-family="${MONO_FONT}" font-size="12.5" letter-spacing="3.5" fill="#E8C56A" opacity="0.88">${escapeXml(engLabel)}</text>`,
  );

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${POSTER_WIDTH} ${POSTER_HEIGHT}" width="${POSTER_WIDTH}" height="${POSTER_HEIGHT}">
  <defs>
    <linearGradient id="forBg" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#06100A" />
      <stop offset="52%" stop-color="#0E2418" />
      <stop offset="100%" stop-color="#14301F" />
    </linearGradient>
    <radialGradient id="forGlow1" cx="14%" cy="8%" r="55%">
      <stop offset="0%" stop-color="#8FE06A" stop-opacity="0.16" />
      <stop offset="100%" stop-color="#8FE06A" stop-opacity="0" />
    </radialGradient>
    <radialGradient id="forGlow2" cx="88%" cy="18%" r="52%">
      <stop offset="0%" stop-color="#E8C56A" stop-opacity="0.15" />
      <stop offset="100%" stop-color="#E8C56A" stop-opacity="0" />
    </radialGradient>
    <linearGradient id="forNumGrad" x1="0" y1="0" x2="1" y2="0">
      <stop offset="0%" stop-color="#EEF7EF" />
      <stop offset="58%" stop-color="#8FE06A" />
      <stop offset="100%" stop-color="#E8C56A" />
    </linearGradient>
    <pattern id="forGrid" width="48" height="48" patternUnits="userSpaceOnUse">
      <path d="M 48 0 L 0 0 0 48" fill="none" stroke="#B0CCB2" stroke-opacity="0.05" stroke-width="1" />
    </pattern>
    <clipPath id="forestStageClip">
      <rect x="53" y="307" width="974" height="630" rx="21" />
    </clipPath>
  </defs>

  <rect width="1080" height="1440" fill="url(#forBg)" />
  <rect width="1080" height="1440" fill="url(#forGlow1)" />
  <rect width="1080" height="1440" fill="url(#forGlow2)" />
  <rect width="1080" height="1440" fill="url(#forGrid)" />

  <!-- Top Header -->
  ${renderAvatarSvg(data, 88, 88, 34, "av-for", "#E8C56A", "#0E2418", "#8FE06A")}
  <text x="140" y="74" font-family="${MONO_FONT}" font-size="12" letter-spacing="2.4" fill="#8FE06A">3D CONTRIBUTION SKYLINE · FOREST</text>
  <text x="140" y="110" font-family="${SANS_FONT}" font-size="${headerHandleFontSize(handle.length + displayName.length, 30)}" font-weight="700" fill="#EEF7EF">${escapeXml(handle)}${displayName ? `  <tspan font-size="16" font-weight="400" fill="#B3CCB8">${escapeXml(displayName)}</tspan>` : ""}</text>

  <text x="1028" y="96" text-anchor="end" font-family="${SERIF_FONT}" font-size="56" font-weight="700" fill="#E8C56A">${data.year}</text>
  <text x="1028" y="120" text-anchor="end" font-family="${MONO_FONT}" font-size="12" letter-spacing="1.8" fill="#6FD6B0">${data.calendar.activeDays} / ${data.calendar.totalDays || 365} ${fullYear ? "FULL ATTENDANCE" : "DAYS ACTIVE"}</text>

  <!-- Hero Number Band -->
  <text x="52" y="232" font-family="${SANS_FONT}" font-size="${heroNumberFontSize(totalStr, 98)}" font-weight="800" letter-spacing="-2.5" fill="url(#forNumGrad)">${escapeXml(totalStr)}</text>
  <text x="54" y="264" font-family="${SANS_FONT}" font-size="15.5" fill="#B3CCB8">${data.year} 全年总贡献${data.contributions.yoyRatio !== null ? ` · 同比 <tspan fill="#F0D488" font-family="${MONO_FONT}" font-weight="700">${data.contributions.yoyRatio}×</tspan>` : ""} · 最长连续 <tspan fill="#F0D488" font-family="${MONO_FONT}" font-weight="700">${data.calendar.continuousStreak} 天</tspan></text>

  <rect x="814" y="170" width="214" height="34" rx="17" fill="#E8C56A" fill-opacity="0.15" stroke="#E8C56A" stroke-opacity="0.48" />
  <text x="921" y="192" text-anchor="middle" font-family="${MONO_FONT}" font-size="13.5" font-weight="700" fill="#F0D488">★ ${escapeXml(data.achievements.topPercent)} · Rank ${escapeXml(data.achievements.rankGrade)}</text>

  <rect x="822" y="214" width="206" height="34" rx="17" fill="#58E888" fill-opacity="0.14" stroke="#58E888" stroke-opacity="0.46" />
  <text x="925" y="236" text-anchor="middle" font-family="${MONO_FONT}" font-size="13.5" font-weight="700" fill="#58E888">● ${fullYear ? "365 天全年无休" : `${data.calendar.activeDays} 天活跃`}</text>
  <line x1="52" y1="284" x2="1028" y2="284" stroke="#E6F0D7" stroke-opacity="0.16" />

  <!-- 3D Skyline Stage -->
  <rect x="52" y="306" width="976" height="632" rx="22" fill="#07120C" fill-opacity="0.54" stroke="#E6F0D7" stroke-opacity="0.18" stroke-width="1.2" />
  <text x="1002" y="340" text-anchor="end" font-family="${MONO_FONT}" font-size="12" letter-spacing="1.4" fill="#96B49E">53 WEEKS × 7 DAYS · <tspan fill="#E8C56A" font-weight="700">3D HEATMAP SKYLINE</tspan></text>
  <g clip-path="url(#forestStageClip)">${skyParts.join("")}</g>

  <!-- Contributions 3-col -->
  <rect x="52" y="964" width="314" height="148" rx="16" fill="#0A1A11" fill-opacity="0.76" stroke="#E6F0D7" stroke-opacity="0.16" />
  <text x="76" y="998" font-family="${MONO_FONT}" font-size="12" letter-spacing="1.4" fill="#96B49E">COMMITS</text>
  <text x="76" y="1054" font-family="${SANS_FONT}" font-size="42" font-weight="800" fill="#8FE06A">${fmt(data.contributions.commits)}</text>
  <text x="76" y="1088" font-family="${MONO_FONT}" font-size="11.5" fill="#88AA92">${data.contributions.privateContributions > 0 ? `公开提交 · +${fmt(data.contributions.privateContributions)} 私有贡献` : "公开代码提交"}</text>

  <rect x="383" y="964" width="314" height="148" rx="16" fill="#0A1A11" fill-opacity="0.76" stroke="#E6F0D7" stroke-opacity="0.16" />
  <text x="407" y="998" font-family="${MONO_FONT}" font-size="12" letter-spacing="1.4" fill="#96B49E">PULL REQUESTS</text>
  <text x="407" y="1054" font-family="${SANS_FONT}" font-size="42" font-weight="800" fill="#EEF7EF">${fmt(data.contributions.prs)}</text>
  <text x="407" y="1088" font-family="${MONO_FONT}" font-size="11.5" fill="#88AA92">${fmt(data.contributions.reviews)} 次 Code Reviews</text>

  <rect x="714" y="964" width="314" height="148" rx="16" fill="#0A1A11" fill-opacity="0.76" stroke="#E6F0D7" stroke-opacity="0.16" />
  <text x="738" y="998" font-family="${MONO_FONT}" font-size="12" letter-spacing="1.4" fill="#96B49E">ISSUES</text>
  <text x="738" y="1054" font-family="${SANS_FONT}" font-size="42" font-weight="800" fill="#EEF7EF">${fmt(data.contributions.issues)}</text>
  <text x="738" y="1088" font-family="${MONO_FONT}" font-size="11.5" fill="#88AA92">全年新建 ${fmt(data.contributions.newRepos)} 个仓库</text>

  <!-- Achievements Bar -->
  <rect x="52" y="1136" width="976" height="218" rx="16" fill="#0A1A11" fill-opacity="0.76" stroke="#E8C56A" stroke-opacity="0.24" />
  <text x="78" y="1172" font-family="${SANS_FONT}" font-size="12.5" fill="#96B49E">累计原创 Star</text>
  <text x="78" y="1218" font-family="${SANS_FONT}" font-size="36" font-weight="800" fill="#E8C56A">${fmt(data.achievements.totalStars)}</text>
  ${starPath(86 + fmt(data.achievements.totalStars).length * 22, 1192, 22, "#E8C56A")}

  <text x="404" y="1172" font-family="${SANS_FONT}" font-size="12.5" fill="#96B49E">全球活跃排名</text>
  <text x="404" y="1218" font-family="${SANS_FONT}" font-size="36" font-weight="800" fill="#58E888">${escapeXml(data.achievements.topPercent)} <tspan font-size="16" fill="#B3CCB8" font-weight="600">· Rank ${escapeXml(data.achievements.rankGrade)}</tspan></text>

  <text x="742" y="1172" font-family="${SANS_FONT}" font-size="12.5" fill="#96B49E">单日最高爆发</text>
  <text x="742" y="1218" font-family="${SANS_FONT}" font-size="36" font-weight="800" fill="#EEF7EF">${fmt(data.calendar.peakDay.count)} <tspan font-size="15" fill="#96B49E" font-weight="500">· ${escapeXml(data.calendar.peakDay.date.slice(5).replace("-", "."))}</tspan></text>

  <line x1="78" y1="1248" x2="1002" y2="1248" stroke="#E6F0D7" stroke-opacity="0.14" />
  ${renderBadgesRowSvg(badges, 78, 1280, 924, {
    bg: "rgba(143, 224, 106, 0.10)",
    border: "rgba(143, 224, 106, 0.28)",
    text: "#DEEEE1",
    tier: "#F0D488",
    rx: 16,
  })}

  <!-- Footer -->
  <text x="52" y="1398" font-family="${MONO_FONT}" font-size="12.5" fill="#96B49E">GITHUB ${data.year} · 3D SKYLINE EDITION</text>
  <text x="1028" y="1398" text-anchor="end" font-family="${MONO_FONT}" font-size="13" font-weight="700" fill="#E8C56A">${POSTER_WATERMARK_URL}</text>
</svg>`;
}

export function svgToDataUrl(svg: string): string {
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}

export function buildAllPosters(data: GitWrappedSummary): GeneratedPoster[] {
  const safeUser = data.user.login.replace(/[^A-Za-z0-9_-]/g, "_");
  const specs: Array<{
    id: PosterVariantId;
    label: string;
    build: (d: GitWrappedSummary) => string;
  }> = [
    { id: "shore", label: "暖沙刊物", build: buildShoreSvg },
    { id: "midnight", label: "星夜流金", build: buildMidnightSvg },
    { id: "swiss", label: "瑞士极简", build: buildSwissSvg },
    { id: "forest3d", label: "森林 3D 天际线", build: buildForest3DSvg },
  ];

  return specs.map((spec) => {
    const svg = spec.build(data);
    return {
      id: spec.id,
      label: spec.label,
      svg,
      previewUrl: svgToDataUrl(svg),
      filename: `github-wrapped-${safeUser}-${data.year}-${spec.id}.png`,
    };
  });
}

export function rasterizeSvgToPngBlob(
  svg: string,
  width: number = EXPORT_PNG_WIDTH,
  height: number = EXPORT_PNG_HEIGHT,
): Promise<Blob> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.decoding = "sync";
    img.onload = () => {
      try {
        const canvas = document.createElement("canvas");
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext("2d");
        if (!ctx) {
          reject(new Error("Canvas 2D 上下文不可用"));
          return;
        }
        ctx.drawImage(img, 0, 0, width, height);
        canvas.toBlob((blob) => {
          if (blob) {
            resolve(blob);
          } else {
            reject(new Error("导出 PNG 失败"));
          }
        }, "image/png");
      } catch (err) {
        reject(err instanceof Error ? err : new Error("导出 PNG 失败"));
      }
    };
    img.onerror = () => reject(new Error("渲染海报图像失败"));
    img.src = svgToDataUrl(svg);
  });
}
