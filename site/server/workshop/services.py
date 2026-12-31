"""GitHub annual summary aggregation, avatar sanitization, and ranking helpers."""

from __future__ import annotations

import base64
from concurrent.futures import ThreadPoolExecutor
import io
import json
import logging
import re
import time
from datetime import date
from typing import Any
from urllib import error as urlerror
from urllib import parse as urlparse
from urllib import request as urlrequest

from django.conf import settings
from django.core.cache import cache
from django.utils import timezone
from PIL import Image, ImageOps, UnidentifiedImageError

logger = logging.getLogger(__name__)

GITHUB_USERNAME_RE = re.compile(
    r"^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}$"
)
MIN_WRAPPED_YEAR = 2008
USER_AGENT = (
    "wangjinghong-git-wrapped/1.0 "
    "(+https://www.wangjinghong.com/workshop/git-wrapped)"
)

GITHUB_GRAPHQL_URL = "https://api.github.com/graphql"
GITHUB_REST_ORIGIN = "https://api.github.com"
ALLOWED_AVATAR_HOSTS = frozenset({"avatars.githubusercontent.com", "github.com"})
MAX_AVATAR_BYTES = 2 * 1024 * 1024
MAX_AVATAR_DIMENSION = 4096
AVATAR_TARGET_SIZE = 160

TOTAL_UPSTREAM_BUDGET_SEC = 14.0
CACHE_TTL_SUCCESS = 1800  # 30 minutes
CACHE_TTL_DEGRADED = 60  # 1 minute when optional calendar HTML degraded
CACHE_TTL_NOT_FOUND = 300  # 5 minutes
CACHE_VERSION = "v2"

HIGHLIGHT_ACHIEVEMENT_ORDER = (
    "Pull Shark",
    "Pair Extraordinaire",
    "Starstruck",
    "Galaxy Brain",
    "Public Sponsor",
    "YOLO",
    "Quickdraw",
    "Arctic Code Vault Contributor",
)

_GRAPHQL_USER_YEAR_QUERY = """
query($login: String!, $from: DateTime!, $to: DateTime!, $prevFrom: DateTime!, $prevTo: DateTime!) {
  user(login: $login) {
    login
    name
    avatarUrl
    followers { totalCount }
    repositories(first: 100, ownerAffiliations: OWNER, privacy: PUBLIC, orderBy: {field: STARGAZERS, direction: DESC}) {
      totalCount
      pageInfo { hasNextPage endCursor }
      nodes {
        isFork
        stargazerCount
        forkCount
        createdAt
      }
    }
    contributionsCollection(from: $from, to: $to) {
      totalCommitContributions
      totalPullRequestContributions
      totalIssueContributions
      totalPullRequestReviewContributions
      totalRepositoryContributions
      restrictedContributionsCount
      contributionCalendar {
        totalContributions
        weeks {
          contributionDays {
            date
            contributionCount
            weekday
          }
        }
      }
    }
    prevYear: contributionsCollection(from: $prevFrom, to: $prevTo) {
      contributionCalendar {
        totalContributions
        weeks {
          contributionDays {
            date
            contributionCount
          }
        }
      }
    }
  }
}
"""

_GRAPHQL_REPOS_PAGE_QUERY = """
query($login: String!, $cursor: String!) {
  user(login: $login) {
    repositories(first: 100, after: $cursor, ownerAffiliations: OWNER, privacy: PUBLIC, orderBy: {field: STARGAZERS, direction: DESC}) {
      pageInfo { hasNextPage endCursor }
      nodes {
        isFork
        stargazerCount
        forkCount
        createdAt
      }
    }
  }
}
"""


class GitWrappedError(Exception):
    """Domain error with explicit HTTP status and error code."""

    def __init__(self, code: str, message: str, *, status: int = 502) -> None:
        super().__init__(message)
        self.code = code
        self.message = message
        self.status = status


def is_git_wrapped_disabled() -> bool:
    if not getattr(settings, "GIT_WRAPPED_ENABLED", True):
        return True
    disable_file = getattr(settings, "GIT_WRAPPED_DISABLE_FILE", None)
    if disable_file is not None:
        try:
            if disable_file.exists():
                return True
        except OSError:
            return True
    return False


def current_wrapped_year() -> int:
    return timezone.localdate().year


def validate_username(raw: str) -> str:
    cleaned = raw.strip()
    if cleaned.startswith("@"):
        cleaned = cleaned[1:].strip()
    if not cleaned or not GITHUB_USERNAME_RE.fullmatch(cleaned):
        raise GitWrappedError(
            "invalid_username",
            "请输入合法的 GitHub ID（1-39 位字母、数字或单连字符）。",
            status=400,
        )
    return cleaned


def validate_year(raw: str | None) -> int:
    max_year = current_wrapped_year()
    if raw is None or not str(raw).strip():
        return max_year
    text = str(raw).strip()
    if not re.fullmatch(r"\d{4}", text):
        raise GitWrappedError(
            "invalid_year",
            f"年份须为 {MIN_WRAPPED_YEAR} 至 {max_year} 之间的四位整数。",
            status=400,
        )
    year = int(text)
    if year < MIN_WRAPPED_YEAR or year > max_year:
        raise GitWrappedError(
            "invalid_year",
            f"年份须在 {MIN_WRAPPED_YEAR} 至 {max_year} 之间。",
            status=400,
        )
    return year


def _remaining_timeout(deadline: float | None, step_cap: float) -> float:
    if deadline is None:
        return step_cap
    remaining = deadline - time.monotonic()
    if remaining <= 0.15:
        raise GitWrappedError(
            "upstream_unavailable",
            "连接 GitHub 服务超时，请稍后重试。",
            status=502,
        )
    return min(step_cap, remaining)


def _decode_json(raw_bytes: bytes) -> Any:
    try:
        return json.loads(raw_bytes.decode("utf-8"))
    except (UnicodeDecodeError, ValueError) as exc:
        raise GitWrappedError(
            "upstream_error",
            "GitHub 上游返回格式异常，请稍后重试。",
            status=502,
        ) from exc


def _http_request(
    url: str,
    *,
    method: str = "GET",
    headers: dict[str, str] | None = None,
    body: bytes | None = None,
    timeout: float = 10.0,
    max_bytes: int = 4 * 1024 * 1024,
) -> tuple[int, bytes, dict[str, str]]:
    req_headers = {"User-Agent": USER_AGENT}
    if headers:
        req_headers.update(headers)
    req = urlrequest.Request(url, data=body, headers=req_headers, method=method)
    try:
        with urlrequest.urlopen(req, timeout=timeout) as resp:
            status = getattr(resp, "status", 200)
            resp_headers = {k.lower(): v for k, v in resp.headers.items()}
            data = resp.read(max_bytes + 1)
            if len(data) > max_bytes:
                raise GitWrappedError(
                    "upstream_too_large",
                    "上游响应体过大，请稍后重试。",
                    status=502,
                )
            return status, data, resp_headers
    except urlerror.HTTPError as exc:
        err_body = b""
        try:
            err_body = exc.read(65536)
        except Exception:
            pass
        resp_headers = (
            {k.lower(): v for k, v in exc.headers.items()} if exc.headers else {}
        )
        return exc.code, err_body, resp_headers
    except (urlerror.URLError, TimeoutError, OSError) as exc:
        raise GitWrappedError(
            "upstream_unavailable",
            "连接 GitHub 服务超时，请稍后重试。",
            status=502,
        ) from exc


def compute_rank(
    *,
    total_contributions: int,
    commits: int,
    prs: int,
    issues: int,
    reviews: int,
    stars: int,
    followers: int,
) -> tuple[str, str]:
    """Compute transparent developer grade (`S`..`C`) and top percentile label."""
    effective_commits = max(commits, total_contributions)

    def exp_cdf(x: float) -> float:
        return 1.0 - (2.0 ** (-max(0.0, x)))

    def log_normal_cdf(x: float) -> float:
        val = max(0.0, x)
        return val / (1.0 + val)

    score = (
        2.0 * exp_cdf(effective_commits / 250.0)
        + 3.0 * exp_cdf(prs / 50.0)
        + 1.0 * exp_cdf(issues / 25.0)
        + 1.0 * exp_cdf(reviews / 2.0)
        + 4.0 * log_normal_cdf(stars / 50.0)
        + 1.0 * log_normal_cdf(followers / 10.0)
    ) / 12.0
    percentile = max(0.1, min(99.0, (1.0 - score) * 100.0))

    if percentile <= 1.25 or total_contributions >= 10000:
        grade = "S"
    elif percentile <= 12.5:
        grade = "A+"
    elif percentile <= 25.0:
        grade = "A"
    elif percentile <= 37.5:
        grade = "A-"
    elif percentile <= 50.0:
        grade = "B+"
    elif percentile <= 62.5:
        grade = "B"
    elif percentile <= 75.0:
        grade = "B-"
    elif percentile <= 87.5:
        grade = "C+"
    else:
        grade = "C"

    if total_contributions >= 10000 or percentile <= 0.5:
        top_label = "Top 0.5%"
    elif percentile < 1.0:
        top_label = "Top 1%"
    elif percentile < 10.0:
        top_label = f"Top {percentile:.1f}%"
    else:
        top_label = f"Top {round(percentile)}%"

    return grade, top_label


def sanitize_avatar_to_data_url(
    avatar_url: str | None, *, deadline: float | None = None
) -> str | None:
    """Fetch allowed GitHub avatar host and re-encode cleanly to square PNG data URL."""
    if not avatar_url or not isinstance(avatar_url, str):
        return None
    parsed = urlparse.urlparse(avatar_url)
    if (
        parsed.scheme != "https"
        or (parsed.hostname or "").lower() not in ALLOWED_AVATAR_HOSTS
    ):
        return None

    fetch_url = avatar_url
    if (parsed.hostname or "").lower() == "avatars.githubusercontent.com":
        query = urlparse.parse_qs(parsed.query)
        query["s"] = ["200"]
        fetch_url = urlparse.urlunparse(
            parsed._replace(query=urlparse.urlencode(query, doseq=True))
        )

    try:
        timeout = _remaining_timeout(deadline, 4.0)
        status, raw_bytes, _ = _http_request(
            fetch_url, timeout=timeout, max_bytes=MAX_AVATAR_BYTES
        )
    except GitWrappedError:
        return None
    if status != 200 or not raw_bytes:
        return None

    try:
        with Image.open(io.BytesIO(raw_bytes)) as img:
            width, height = img.size
            if (
                width <= 0
                or height <= 0
                or width > MAX_AVATAR_DIMENSION
                or height > MAX_AVATAR_DIMENSION
            ):
                return None
            img.load()
            rgba = ImageOps.exif_transpose(img).convert("RGBA")
            fitted = ImageOps.fit(
                rgba,
                (AVATAR_TARGET_SIZE, AVATAR_TARGET_SIZE),
                method=Image.Resampling.LANCZOS,
            )
            out = io.BytesIO()
            fitted.save(out, format="PNG", optimize=True)
            encoded = base64.b64encode(out.getvalue()).decode("ascii")
            return f"data:image/png;base64,{encoded}"
    except (UnidentifiedImageError, Image.DecompressionBombError, OSError, ValueError):
        return None


def fetch_official_achievements(
    username: str, *, deadline: float | None = None
) -> list[dict[str, str]]:
    """Best-effort fetch of public GitHub achievement badges with strict per-card slicing."""
    url = f"https://github.com/{urlparse.quote(username)}?tab=achievements"
    try:
        timeout = _remaining_timeout(deadline, 2.5)
        status, raw_bytes, _ = _http_request(
            url, timeout=timeout, max_bytes=1024 * 1024
        )
    except GitWrappedError:
        return []
    if status != 200 or not raw_bytes:
        return []

    html = raw_bytes.decode("utf-8", errors="ignore")
    matches = list(re.finditer(r'alt="Achievement:\s*([^"]+)"', html))
    found: dict[str, str] = {}
    for idx, match in enumerate(matches):
        name = match.group(1).strip()
        if not name or len(name) > 64:
            continue
        next_start = matches[idx + 1].start() if idx + 1 < len(matches) else len(html)
        slice_end = min(match.start() + 520, next_start)
        chunk = html[match.start() : slice_end]
        tier_match = re.search(r"achievement-tier-label[^>]*>\s*([^<\s]+)", chunk)
        tier = tier_match.group(1).strip() if tier_match else "x1"
        if tier.lower().startswith("x"):
            tier = "×" + tier[1:]
        if name not in found or (tier != "×1" and found[name] == "×1"):
            found[name] = tier

    order_map = {name: idx for idx, name in enumerate(HIGHLIGHT_ACHIEVEMENT_ORDER)}
    ordered = sorted(
        found.items(),
        key=lambda item: (order_map.get(item[0], 999), item[0]),
    )
    return [{"name": name, "tier": tier} for name, tier in ordered[:5]]


def _fetch_optional_enrichment(
    username: str, avatar_url: str | None, *, deadline: float
) -> tuple[str | None, list[dict[str, str]]]:
    """Fetch sanitized avatar and official achievements in parallel under shared deadline."""
    with ThreadPoolExecutor(max_workers=2) as pool:
        avatar_future = pool.submit(
            sanitize_avatar_to_data_url, avatar_url, deadline=deadline
        )
        badges_future = pool.submit(
            fetch_official_achievements, username, deadline=deadline
        )
        avatar_data = avatar_future.result()
        badges = badges_future.result()
    return avatar_data, badges


def _compute_prev_year_trailing_streak(
    prev_year_days: list[dict[str, Any]] | None, year: int
) -> int:
    """Count contiguous active days ending on `{year-1}-12-31`."""
    if not prev_year_days:
        return 0
    by_date = {
        str(d.get("date", "")): max(0, int(d.get("count") or 0))
        for d in prev_year_days
    }
    cur = date(year - 1, 12, 31)
    start = date(year - 1, 1, 1)
    trailing = 0
    while cur >= start:
        if by_date.get(cur.isoformat(), 0) > 0:
            trailing += 1
            cur = date.fromordinal(cur.toordinal() - 1)
        else:
            break
    return trailing


def _summarize_calendar(
    weeks: list[dict[str, Any]],
    year: int,
    prev_year_days: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    prefix = f"{year}-"
    year_days: list[dict[str, Any]] = []
    normalized_weeks: list[list[dict[str, Any]]] = []

    for week in weeks:
        days_in_week: list[dict[str, Any]] = []
        for day in week.get("contributionDays", []):
            d_str = str(day.get("date", ""))
            cnt = max(0, int(day.get("contributionCount") or 0))
            wd = int(day.get("weekday") or 0)
            if d_str.startswith(prefix):
                entry = {"date": d_str, "count": cnt, "weekday": wd}
                days_in_week.append(entry)
                year_days.append(entry)
        if days_in_week:
            normalized_weeks.append(days_in_week)

    year_days.sort(key=lambda d: d["date"])

    today_iso = timezone.localdate().isoformat()
    if year == current_wrapped_year():
        cutoff_iso = min(today_iso, f"{year}-12-31")
    else:
        cutoff_iso = f"{year}-12-31"

    elapsed_days = [d for d in year_days if d["date"] <= cutoff_iso]
    total_days = len(elapsed_days)
    active_days = sum(1 for d in elapsed_days if d["count"] > 0)
    calendar_total = sum(d["count"] for d in elapsed_days)

    prev_trailing = _compute_prev_year_trailing_streak(prev_year_days, year)

    longest_streak = 0
    cur_in_year = 0
    continuous_streak = 0
    cur_continuous = 0
    prev_ord: int | None = None

    for d in elapsed_days:
        try:
            d_ord = date.fromisoformat(d["date"]).toordinal()
        except ValueError:
            continue
        is_contiguous = prev_ord is None or d_ord == prev_ord + 1
        if d["count"] > 0:
            if is_contiguous and cur_in_year > 0:
                cur_in_year += 1
                cur_continuous += 1
            else:
                cur_in_year = 1
                if d["date"] == f"{year}-01-01" and prev_trailing > 0:
                    cur_continuous = prev_trailing + 1
                else:
                    cur_continuous = 1
            if cur_in_year > longest_streak:
                longest_streak = cur_in_year
            if cur_continuous > continuous_streak:
                continuous_streak = cur_continuous
        else:
            cur_in_year = 0
            cur_continuous = 0
        prev_ord = d_ord

    peak_day = (
        max(elapsed_days, key=lambda d: d["count"])
        if elapsed_days
        else {"date": f"{year}-01-01", "count": 0, "weekday": 0}
    )

    monthly_totals = [0] * 12
    for d in elapsed_days:
        try:
            m_idx = int(d["date"][5:7]) - 1
            if 0 <= m_idx < 12:
                monthly_totals[m_idx] += d["count"]
        except ValueError:
            pass
    best_month = max(range(12), key=lambda idx: monthly_totals[idx]) + 1
    best_month_count = monthly_totals[best_month - 1]

    return {
        "weeks": normalized_weeks,
        "calendarTotal": calendar_total,
        "totalDays": total_days,
        "activeDays": active_days,
        "longestStreak": longest_streak,
        "continuousStreak": continuous_streak,
        "peakDay": {"date": peak_day["date"], "count": peak_day["count"]},
        "bestMonth": best_month,
        "bestMonthCount": best_month_count,
    }


def _raise_for_graphql_errors(errors: list[dict[str, Any]], username: str) -> None:
    if any(str(e.get("type") or "").upper() == "NOT_FOUND" for e in errors):
        raise GitWrappedError(
            "user_not_found", f"未找到 GitHub 用户 @{username}。", status=404
        )
    if any(
        str(e.get("type") or "").upper() in {"RATE_LIMITED", "FORBIDDEN"}
        or "rate limit" in str(e.get("message") or "").lower()
        for e in errors
    ):
        raise GitWrappedError(
            "upstream_rate_limited",
            "GitHub 接口请求频率受限，请稍后再试。",
            status=503,
        )
    raise GitWrappedError(
        "upstream_error",
        "拉取 GitHub 数据不完整，请稍后重试。",
        status=502,
    )


def _fetch_via_graphql(
    username: str, year: int, token: str, *, deadline: float
) -> tuple[dict[str, Any], int]:
    headers = {
        "Authorization": f"Bearer {token}",
        "Content-Type": "application/json",
        "Accept": "application/json",
    }
    variables = {
        "login": username,
        "from": f"{year}-01-01T00:00:00Z",
        "to": f"{year}-12-31T23:59:59Z",
        "prevFrom": f"{year - 1}-01-01T00:00:00Z",
        "prevTo": f"{year - 1}-12-31T23:59:59Z",
    }
    body = json.dumps(
        {"query": _GRAPHQL_USER_YEAR_QUERY, "variables": variables}
    ).encode("utf-8")
    status, raw_bytes, _ = _http_request(
        GITHUB_GRAPHQL_URL,
        method="POST",
        headers=headers,
        body=body,
        timeout=_remaining_timeout(deadline, 10.0),
    )
    if status == 401:
        raise GitWrappedError(
            "upstream_auth_failed",
            "GitHub 查询凭据无效，请稍后重试。",
            status=503,
        )
    if status in {403, 429}:
        raise GitWrappedError(
            "upstream_rate_limited",
            "GitHub 接口请求频率受限，请稍后再试。",
            status=503,
        )
    if status != 200:
        raise GitWrappedError(
            "upstream_error",
            "拉取 GitHub 数据失败，请稍后重试。",
            status=502,
        )

    payload = _decode_json(raw_bytes)
    if not isinstance(payload, dict):
        raise GitWrappedError("upstream_error", "GitHub 返回格式异常。", status=502)

    errors = payload.get("errors") or []
    if errors:
        _raise_for_graphql_errors(errors, username)

    user = (payload.get("data") or {}).get("user")
    if not isinstance(user, dict):
        raise GitWrappedError(
            "user_not_found", f"未找到 GitHub 用户 @{username}。", status=404
        )

    repos_conn = user.get("repositories")
    cc = user.get("contributionsCollection")
    if not isinstance(repos_conn, dict) or not isinstance(cc, dict):
        raise GitWrappedError(
            "upstream_error",
            "拉取 GitHub 核心统计字段缺失，请稍后重试。",
            status=502,
        )
    cal = cc.get("contributionCalendar")
    if not isinstance(cal, dict):
        raise GitWrappedError(
            "upstream_error",
            "拉取 GitHub 贡献日历缺失，请稍后重试。",
            status=502,
        )

    repo_nodes = list(repos_conn.get("nodes") or [])
    page_info = repos_conn.get("pageInfo") or {}
    pages_fetched = 1
    while (
        page_info.get("hasNextPage")
        and page_info.get("endCursor")
        and pages_fetched < 3
    ):
        page_body = json.dumps(
            {
                "query": _GRAPHQL_REPOS_PAGE_QUERY,
                "variables": {
                    "login": user["login"],
                    "cursor": page_info["endCursor"],
                },
            }
        ).encode("utf-8")
        p_status, p_bytes, _ = _http_request(
            GITHUB_GRAPHQL_URL,
            method="POST",
            headers=headers,
            body=page_body,
            timeout=_remaining_timeout(deadline, 5.0),
        )
        if p_status in {403, 429}:
            raise GitWrappedError(
                "upstream_rate_limited",
                "GitHub 接口请求频率受限，请稍后再试。",
                status=503,
            )
        if p_status != 200:
            raise GitWrappedError(
                "upstream_error",
                "拉取 GitHub 仓库列表失败，请稍后重试。",
                status=502,
            )
        p_data = _decode_json(p_bytes)
        if isinstance(p_data, dict) and p_data.get("errors"):
            _raise_for_graphql_errors(p_data["errors"], username)
        p_repos = (
            ((p_data.get("data") or {}).get("user") or {}).get("repositories")
            if isinstance(p_data, dict)
            else None
        )
        if not isinstance(p_repos, dict):
            raise GitWrappedError(
                "upstream_error",
                "拉取 GitHub 仓库分页数据异常，请稍后重试。",
                status=502,
            )
        repo_nodes.extend(p_repos.get("nodes") or [])
        page_info = p_repos.get("pageInfo") or {}
        pages_fetched += 1

    orig_repos = [r for r in repo_nodes if isinstance(r, dict) and not r.get("isFork")]
    total_stars = sum(int(r.get("stargazerCount") or 0) for r in orig_repos)
    total_forks = sum(int(r.get("forkCount") or 0) for r in orig_repos)
    top_repo_stars = max(
        (int(r.get("stargazerCount") or 0) for r in orig_repos), default=0
    )

    prev_cc = user.get("prevYear") or {}
    prev_cal = prev_cc.get("contributionCalendar") or {}
    prev_total = int(prev_cal.get("totalContributions") or 0)
    prev_days = [
        {
            "date": str(d.get("date", "")),
            "count": max(0, int(d.get("contributionCount") or 0)),
        }
        for w in (prev_cal.get("weeks") or [])
        for d in (w.get("contributionDays") or [])
        if str(d.get("date", "")).startswith(f"{year - 1}-")
    ]

    cal_summary = _summarize_calendar(cal.get("weeks") or [], year, prev_days)
    total_contributions = max(
        int(cal.get("totalContributions") or 0), cal_summary["calendarTotal"]
    )
    commits = int(cc.get("totalCommitContributions") or 0)
    prs = int(cc.get("totalPullRequestContributions") or 0)
    issues = int(cc.get("totalIssueContributions") or 0)
    reviews = int(cc.get("totalPullRequestReviewContributions") or 0)
    new_repos = int(cc.get("totalRepositoryContributions") or 0)
    private_contributions = int(cc.get("restrictedContributionsCount") or 0)
    followers = int((user.get("followers") or {}).get("totalCount") or 0)

    rank_grade, top_percent = compute_rank(
        total_contributions=total_contributions,
        commits=commits,
        prs=prs,
        issues=issues,
        reviews=reviews,
        stars=total_stars,
        followers=followers,
    )

    yoy_ratio = (
        round(total_contributions / prev_total, 1)
        if prev_total > 0 and total_contributions > 0
        else None
    )

    avatar_data, badges = _fetch_optional_enrichment(
        user["login"], user.get("avatarUrl"), deadline=deadline
    )

    return (
        {
            "user": {
                "login": user["login"],
                "name": user.get("name") or "",
                "avatarDataUrl": avatar_data,
                "followers": followers,
            },
            "year": year,
            "contributions": {
                "total": total_contributions,
                "commits": commits,
                "privateContributions": private_contributions,
                "prs": prs,
                "issues": issues,
                "reviews": reviews,
                "newRepos": new_repos,
                "prevYearTotal": prev_total,
                "yoyRatio": yoy_ratio,
            },
            "calendar": cal_summary,
            "achievements": {
                "totalStars": total_stars,
                "totalForks": total_forks,
                "topRepoStars": top_repo_stars,
                "rankGrade": rank_grade,
                "topPercent": top_percent,
                "badges": badges,
            },
            "source": "graphql",
        },
        CACHE_TTL_SUCCESS,
    )


def _build_empty_year_weeks(year: int) -> list[dict[str, Any]]:
    start = date(year, 1, 1)
    end = date(year, 12, 31)
    weeks_out: list[dict[str, Any]] = []
    cur_week: list[dict[str, Any]] = []
    cur = start
    while cur <= end:
        gh_wd = (cur.weekday() + 1) % 7
        if gh_wd == 0 and cur_week:
            weeks_out.append({"contributionDays": cur_week})
            cur_week = []
        cur_week.append(
            {"date": cur.isoformat(), "contributionCount": 0, "weekday": gh_wd}
        )
        cur = date.fromordinal(cur.toordinal() + 1)
    if cur_week:
        weeks_out.append({"contributionDays": cur_week})
    return weeks_out


def _parse_contributions_html_calendar(
    html: str, year: int
) -> list[dict[str, Any]]:
    """Parse GitHub public contributions HTML fragment into weekly contributionDays."""
    day_counts: dict[str, int] = {}
    cell_id_to_date: dict[str, str] = {}
    for m in re.finditer(r'<td\b[^>]*data-date="(\d{4}-\d{2}-\d{2})"[^>]*>', html):
        tag = m.group(0)
        d_str = m.group(1)
        if not d_str.startswith(f"{year}-"):
            continue
        id_m = re.search(r'\bid="([^"]+)"', tag)
        if id_m:
            cell_id_to_date[id_m.group(1)] = d_str
        day_counts.setdefault(d_str, 0)

    for tm in re.finditer(
        r'<tool-tip\b[^>]*for="([^"]+)"[^>]*>([^<]+)</tool-tip>', html
    ):
        cell_id, text = tm.group(1), tm.group(2).strip()
        d_str = cell_id_to_date.get(cell_id)
        if not d_str:
            continue
        num_m = re.search(r"^([\d,]+)\s+contribution", text, re.IGNORECASE)
        if num_m:
            day_counts[d_str] = int(num_m.group(1).replace(",", ""))
        elif text.lower().startswith("no contribution"):
            day_counts[d_str] = 0

    if not day_counts:
        return []

    start = date(year, 1, 1)
    end = date(year, 12, 31)
    weeks_out: list[dict[str, Any]] = []
    cur_week: list[dict[str, Any]] = []
    cur = start
    while cur <= end:
        gh_weekday = (cur.weekday() + 1) % 7
        if gh_weekday == 0 and cur_week:
            weeks_out.append({"contributionDays": cur_week})
            cur_week = []
        iso = cur.isoformat()
        cur_week.append(
            {
                "date": iso,
                "contributionCount": day_counts.get(iso, 0),
                "weekday": gh_weekday,
            }
        )
        cur = date.fromordinal(cur.toordinal() + 1)
    if cur_week:
        weeks_out.append({"contributionDays": cur_week})
    return weeks_out


def _fetch_via_public_rest(
    username: str, year: int, *, deadline: float
) -> tuple[dict[str, Any], int]:
    """Tokenless fallback using GitHub public REST API + best-effort calendar HTML."""
    headers = {"Accept": "application/vnd.github+json"}
    u_status, u_bytes, _ = _http_request(
        f"{GITHUB_REST_ORIGIN}/users/{urlparse.quote(username)}",
        headers=headers,
        timeout=_remaining_timeout(deadline, 6.0),
    )
    if u_status == 404:
        raise GitWrappedError(
            "user_not_found", f"未找到 GitHub 用户 @{username}。", status=404
        )
    if u_status in {401, 403, 429}:
        raise GitWrappedError(
            "upstream_rate_limited",
            "GitHub 公开接口请求频率受限，请稍后再试。",
            status=503,
        )
    if u_status != 200:
        raise GitWrappedError(
            "upstream_error", "拉取 GitHub 用户信息失败，请稍后重试。", status=502
        )

    user_json = _decode_json(u_bytes)
    if not isinstance(user_json, dict):
        raise GitWrappedError("upstream_error", "GitHub 用户响应格式异常。", status=502)

    login = str(user_json.get("login") or username)
    followers = int(user_json.get("followers") or 0)

    r_status, r_bytes, _ = _http_request(
        f"{GITHUB_REST_ORIGIN}/users/{urlparse.quote(login)}/repos?type=owner&per_page=100&sort=updated",
        headers=headers,
        timeout=_remaining_timeout(deadline, 6.0),
    )
    if r_status in {401, 403, 429}:
        raise GitWrappedError(
            "upstream_rate_limited",
            "GitHub 公开接口请求频率受限，请稍后再试。",
            status=503,
        )
    if r_status != 200:
        raise GitWrappedError(
            "upstream_error", "拉取 GitHub 公开仓库失败，请稍后重试。", status=502
        )
    repos = _decode_json(r_bytes)
    if not isinstance(repos, list):
        raise GitWrappedError("upstream_error", "GitHub 仓库响应格式异常。", status=502)

    orig_repos = [r for r in repos if isinstance(r, dict) and not r.get("fork")]
    total_stars = sum(int(r.get("stargazers_count") or 0) for r in orig_repos)
    total_forks = sum(int(r.get("forks_count") or 0) for r in orig_repos)
    top_repo_stars = max(
        (int(r.get("stargazers_count") or 0) for r in orig_repos), default=0
    )
    new_repos = sum(
        1 for r in orig_repos if str(r.get("created_at") or "").startswith(f"{year}-")
    )

    def _search_count(kind: str) -> int:
        q = urlparse.quote(
            f"author:{login} type:{kind} created:{year}-01-01..{year}-12-31"
        )
        s_status, s_bytes, _ = _http_request(
            f"{GITHUB_REST_ORIGIN}/search/issues?q={q}&per_page=1",
            headers=headers,
            timeout=_remaining_timeout(deadline, 5.0),
        )
        if s_status in {401, 403, 429}:
            raise GitWrappedError(
                "upstream_rate_limited",
                "GitHub 搜索接口请求频率受限，请稍后再试。",
                status=503,
            )
        if s_status != 200:
            raise GitWrappedError(
                "upstream_error", "拉取 GitHub PR/Issue 统计失败，请稍后重试。", status=502
            )
        s_data = _decode_json(s_bytes)
        if not isinstance(s_data, dict):
            raise GitWrappedError("upstream_error", "GitHub 搜索响应格式异常。", status=502)
        return int(s_data.get("total_count") or 0)

    prs = _search_count("pr")
    issues = _search_count("issue")

    weeks: list[dict[str, Any]] = []
    calendar_degraded = False
    try:
        c_status, c_bytes, _ = _http_request(
            f"https://github.com/users/{urlparse.quote(login)}/contributions?from={year}-01-01&to={year}-12-31",
            timeout=_remaining_timeout(deadline, 3.0),
        )
        if c_status == 200:
            weeks = _parse_contributions_html_calendar(
                c_bytes.decode("utf-8", errors="ignore"), year
            )
    except GitWrappedError:
        weeks = []

    if not weeks:
        calendar_degraded = True
        weeks = _build_empty_year_weeks(year)

    cal_summary = _summarize_calendar(weeks, year)
    total_contributions = max(cal_summary["calendarTotal"], prs + issues)
    commits = max(0, total_contributions - prs - issues)

    rank_grade, top_percent = compute_rank(
        total_contributions=total_contributions,
        commits=commits,
        prs=prs,
        issues=issues,
        reviews=0,
        stars=total_stars,
        followers=followers,
    )

    avatar_data, badges = _fetch_optional_enrichment(
        login, user_json.get("avatar_url"), deadline=deadline
    )

    ttl = CACHE_TTL_DEGRADED if calendar_degraded else CACHE_TTL_SUCCESS
    return (
        {
            "user": {
                "login": login,
                "name": user_json.get("name") or "",
                "avatarDataUrl": avatar_data,
                "followers": followers,
            },
            "year": year,
            "contributions": {
                "total": total_contributions,
                "commits": commits,
                "privateContributions": 0,
                "prs": prs,
                "issues": issues,
                "reviews": 0,
                "newRepos": new_repos,
                "prevYearTotal": 0,
                "yoyRatio": None,
            },
            "calendar": cal_summary,
            "achievements": {
                "totalStars": total_stars,
                "totalForks": total_forks,
                "topRepoStars": top_repo_stars,
                "rankGrade": rank_grade,
                "topPercent": top_percent,
                "badges": badges,
            },
            "source": "public_rest",
        },
        ttl,
    )


def get_git_wrapped_summary(username: str, year: int) -> dict[str, Any]:
    """Fetch and cache a user's annual GitHub summary payload under wall-clock budget."""
    cache_key = f"git_wrapped:{CACHE_VERSION}:{username.lower()}:{year}"
    cached = cache.get(cache_key)
    if cached is not None:
        if cached.get("_not_found"):
            raise GitWrappedError(
                "user_not_found",
                f"未找到 GitHub 用户 @{username}。",
                status=404,
            )
        return cached

    deadline = time.monotonic() + TOTAL_UPSTREAM_BUDGET_SEC
    token = (getattr(settings, "GITHUB_TOKEN", "") or "").strip()
    try:
        data, ttl = (
            _fetch_via_graphql(username, year, token, deadline=deadline)
            if token
            else _fetch_via_public_rest(username, year, deadline=deadline)
        )
    except GitWrappedError as exc:
        if exc.status == 404:
            cache.set(cache_key, {"_not_found": True}, CACHE_TTL_NOT_FOUND)
        raise

    cache.set(cache_key, data, ttl)
    return data
