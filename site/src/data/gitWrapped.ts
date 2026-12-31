export interface GitWrappedCalendarDay {
  date: string;
  count: number;
  weekday: number;
}

export interface GitWrappedBadge {
  name: string;
  tier: string;
}

export interface GitWrappedSummary {
  user: {
    login: string;
    name: string;
    avatarDataUrl: string | null;
    followers: number;
  };
  year: number;
  contributions: {
    total: number;
    commits: number;
    privateContributions: number;
    prs: number;
    issues: number;
    reviews: number;
    newRepos: number;
    prevYearTotal: number;
    yoyRatio: number | null;
  };
  calendar: {
    weeks: GitWrappedCalendarDay[][];
    calendarTotal: number;
    totalDays: number;
    activeDays: number;
    longestStreak: number;
    continuousStreak: number;
    peakDay: {
      date: string;
      count: number;
    };
    bestMonth: number;
    bestMonthCount: number;
  };
  achievements: {
    totalStars: number;
    totalForks: number;
    topRepoStars: number;
    rankGrade: string;
    topPercent: string;
    badges: GitWrappedBadge[];
  };
  source: "graphql" | "public_rest";
}

export class GitWrappedApiError extends Error {
  readonly code: string;
  readonly status: number;

  constructor(code: string, message: string, status: number) {
    super(message);
    this.name = "GitWrappedApiError";
    this.code = code;
    this.status = status;
  }
}

export const GITHUB_USERNAME_RE =
  /^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}$/;

export const MIN_WRAPPED_YEAR = 2008;

export function getDefaultWrappedYear(now: Date = new Date()): number {
  try {
    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone: "Asia/Shanghai",
      year: "numeric",
    }).formatToParts(now);
    const yearStr = parts.find((p) => p.type === "year")?.value;
    if (yearStr && /^\d{4}$/.test(yearStr)) {
      return Number(yearStr);
    }
  } catch {
    // Fallback to local year when Intl timeZone is unavailable
  }
  return now.getFullYear();
}

export function normalizeGithubUsername(raw: string): string {
  const trimmed = raw.trim();
  return trimmed.startsWith("@") ? trimmed.slice(1).trim() : trimmed;
}

export function isValidGithubUsername(raw: string): boolean {
  const normalized = normalizeGithubUsername(raw);
  return GITHUB_USERNAME_RE.test(normalized);
}

export async function fetchGitWrappedSummary(
  username: string,
  year: number,
  signal?: AbortSignal,
): Promise<GitWrappedSummary> {
  const clean = normalizeGithubUsername(username);
  const qs = new URLSearchParams({
    username: clean,
    year: String(year),
  });
  let res: Response;
  try {
    res = await fetch(`/api/workshop/git-wrapped/?${qs.toString()}`, {
      method: "GET",
      headers: { Accept: "application/json" },
      signal,
    });
  } catch (err) {
    if (err instanceof DOMException && err.name === "AbortError") {
      throw err;
    }
    throw new GitWrappedApiError(
      "network_error",
      "网络请求失败，请检查连接后重试。",
      0,
    );
  }

  let data: unknown = null;
  try {
    data = await res.json();
  } catch {
    data = null;
  }

  if (!res.ok) {
    const body =
      data && typeof data === "object"
        ? (data as { code?: string; message?: string })
        : {};
    throw new GitWrappedApiError(
      body.code || "request_failed",
      body.message || "生成失败，请稍后重试。",
      res.status,
    );
  }

  if (!data || typeof data !== "object") {
    throw new GitWrappedApiError("invalid_response", "返回数据格式异常。", 502);
  }
  return data as GitWrappedSummary;
}
