#!/usr/bin/env python3
"""Offline CLI for tokenSig 71-group icon catalog sync, transactional Nginx cutover, and Feishu upload."""

from __future__ import annotations

import argparse
import concurrent.futures
import hashlib
import http.client
import ipaddress
import json
import os
import re
import secrets
import shlex
import shutil
import socket
import ssl
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from collections.abc import Callable, Mapping, Sequence
from pathlib import Path
from typing import Any, TypeVar

T = TypeVar("T")
R = TypeVar("R")

DEFAULT_TOKENSIG_MAP_LOCK_PATH = "/opt/wangjinghong/shared/.tokensig-icon-map.lock"

ICON_KEY_RE = re.compile(r"^img_[A-Za-z0-9_-]{8,100}$")
PUBLIC_ICON_FILENAME_RE = re.compile(r"^(img_[A-Za-z0-9_-]{8,100})\.(png|gif)$")
CJK_SPACED_RE = re.compile(r"(?<=[\u4e00-\u9fff])\s+(?=[\u4e00-\u9fff])")
PURE_RANK_RE = re.compile(r"^(?:TOP\s*\d+|No\.?\s*\d+|\d+)$", re.IGNORECASE)

DEFAULT_PRESETS_URL = "https://l.garyyang.work/api/presets-data"
DEFAULT_IMAGE_URLS = (
    "https://feishu-image-proxy-cdn.garyyang.work/api/lark-image?k={key}",
    "https://open.feishu.cn/open-apis/block-kit/image/{key}",
)
FEISHU_AUTH_URL = "https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal"
FEISHU_UPLOAD_URL = "https://open.feishu.cn/open-apis/im/v1/images"

NGINX_MARKER_BEGIN = "# BEGIN tokensig-icons"
NGINX_MARKER_END = "# END tokensig-icons"
NGINX_TOKENSIG_BLOCK = f"""{NGINX_MARKER_BEGIN}
location = /tokensig-icons/catalog.json {{
    alias /var/www/wangjinghong-icons/catalog.json;
    default_type application/json;
    add_header Cache-Control "public, max-age=300";
    add_header X-Content-Type-Options "nosniff" always;
    access_log off;
}}

location ^~ /tokensig-icons/ {{
    alias /var/www/wangjinghong-icons/;
    add_header Cache-Control "public, max-age=31536000, immutable";
    add_header X-Content-Type-Options "nosniff" always;
    add_header Content-Security-Policy "default-src 'none'; sandbox" always;
    access_log off;
}}
{NGINX_MARKER_END}"""

RATE_LIMIT_CODES = frozenset({99991400, 99991429})
TOKEN_EXPIRED_CODES = frozenset({99991661, 99991663, 99991664, 99991668})


class InvalidImageFormatError(ValueError):
    """Raised when downloaded icon bytes are neither PNG nor GIF."""


def validate_icon_key(key: str) -> str:
    cleaned = (key or "").strip()
    if not ICON_KEY_RE.fullmatch(cleaned):
        raise ValueError(f"Invalid Feishu icon key: {key!r}")
    return cleaned


def detect_image_ext(data: bytes) -> str:
    if len(data) >= 8 and data[:8] == b"\x89PNG\r\n\x1a\n":
        return "png"
    if len(data) >= 6 and data[:6] in (b"GIF87a", b"GIF89a"):
        return "gif"
    raise InvalidImageFormatError(
        f"Unsupported or corrupt image magic header ({len(data)} bytes): {data[:16]!r}"
    )


def normalize_group_name(raw_name: str) -> str:
    collapsed = " ".join((raw_name or "").strip().split())
    return CJK_SPACED_RE.sub("", collapsed)


def atomic_write_bytes(path: Path, payload: bytes, mode: int = 0o644) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_str = tempfile.mkstemp(prefix=f".{path.name}.", suffix=".tmp", dir=str(path.parent))
    tmp_path = Path(tmp_str)
    try:
        with os.fdopen(fd, "wb") as fh:
            fh.write(payload)
            fh.flush()
            os.fsync(fh.fileno())
        os.chmod(tmp_path, mode)
        os.replace(tmp_path, path)
    except BaseException:
        tmp_path.unlink(missing_ok=True)
        raise


def atomic_write_json(path: Path, obj: Any, mode: int = 0o644) -> None:
    text = json.dumps(obj, ensure_ascii=False, indent=2) + "\n"
    atomic_write_bytes(path, text.encode("utf-8"), mode=mode)


def _make_unique_nonce() -> str:
    return f"{time.strftime('%Y%m%d%H%M%S', time.gmtime())}-{os.getpid()}-{secrets.token_hex(6)}"


def _run_bounded_fail_fast_pool(
    items: Sequence[T],
    worker_fn: Callable[[T], R],
    *,
    max_workers: int,
) -> list[R]:
    """Execute `worker_fn` across `items` with a bounded in-flight window (`<= max_workers`).

    On the first raised exception, immediately cancels unstarted futures without waiting for
    hundreds of queued items or blocking on `shutdown(wait=True)`.
    """
    if not items:
        return []
    workers = max(1, min(max_workers, len(items)))
    if workers == 1 or len(items) == 1:
        return [worker_fn(item) for item in items]

    pool = concurrent.futures.ThreadPoolExecutor(max_workers=workers)
    results: list[R] = []
    it = iter(items)
    in_flight: set[concurrent.futures.Future[R]] = set()
    try:
        for _ in range(workers):
            nxt = next(it, None)
            if nxt is None:
                break
            in_flight.add(pool.submit(worker_fn, nxt))

        while in_flight:
            done, in_flight = concurrent.futures.wait(
                in_flight, return_when=concurrent.futures.FIRST_COMPLETED
            )
            for fut in done:
                exc = fut.exception()
                if exc is not None:
                    pool.shutdown(wait=False, cancel_futures=True)
                    raise exc
                results.append(fut.result())
                nxt = next(it, None)
                if nxt is not None:
                    in_flight.add(pool.submit(worker_fn, nxt))
    except BaseException:
        pool.shutdown(wait=False, cancel_futures=True)
        raise
    pool.shutdown(wait=True)
    return results


def _validate_origin_https_target(base_url: str, origin_ip: str) -> str:
    clean_ip = (origin_ip or "").strip()
    if not clean_ip:
        raise ValueError("Non-empty valid origin_ip (--origin-ip) is required")
    try:
        ipaddress.ip_address(clean_ip)
    except ValueError as exc:
        raise ValueError(f"Invalid origin_ip {origin_ip!r}; expected IPv4 or IPv6 literal") from exc
    parsed = urllib.parse.urlsplit(base_url)
    if parsed.scheme != "https" or not parsed.hostname or parsed.username or parsed.password:
        raise ValueError(
            f"Origin-pinned probe requires an https:// base_url with valid hostname and no credentials, got {base_url!r}"
        )
    return clean_ip


def _build_ssl_context() -> ssl.SSLContext:
    verify_paths = ssl.get_default_verify_paths()
    if verify_paths.cafile is None and Path("/etc/ssl/cert.pem").is_file():
        return ssl.create_default_context(cafile="/etc/ssl/cert.pem")
    return ssl.create_default_context()


def _build_direct_opener(use_env_proxy: bool = False) -> urllib.request.OpenerDirector:
    https_handler = urllib.request.HTTPSHandler(context=_build_ssl_context())
    if use_env_proxy:
        return urllib.request.build_opener(https_handler)
    return urllib.request.build_opener(urllib.request.ProxyHandler({}), https_handler)


def _http_get_bytes(url: str, *, timeout: float = 20.0, use_env_proxy: bool = False) -> bytes:
    opener = _build_direct_opener(use_env_proxy)
    req = urllib.request.Request(url, headers={"User-Agent": "wangjinghong-tokensig-sync/1.0"})
    with opener.open(req, timeout=timeout) as resp:
        if resp.status != 200:
            raise RuntimeError(f"GET {url} returned HTTP {resp.status}")
        return resp.read()


def default_download_icon(
    key: str,
    *,
    url_templates: tuple[str, ...] = DEFAULT_IMAGE_URLS,
    use_env_proxy: bool = False,
) -> bytes:
    validate_icon_key(key)
    last_err: Exception | None = None
    for tpl in url_templates:
        url = tpl.format(key=urllib.parse.quote(key, safe=""))
        for attempt in range(3):
            try:
                raw = _http_get_bytes(url, timeout=25.0, use_env_proxy=use_env_proxy)
                detect_image_ext(raw)
                return raw
            except Exception as exc:  # noqa: BLE001
                last_err = exc
                if attempt < 2:
                    time.sleep(0.5 * (2**attempt))
    raise RuntimeError(f"Failed to download valid PNG/GIF for {key}: {last_err}")


def export_legacy_manifest(seed_dir: Path, out_file: Path | None = None) -> list[dict[str, str]]:
    if not seed_dir.is_dir():
        raise FileNotFoundError(f"Seed directory does not exist: {seed_dir}")
    entries: list[dict[str, str]] = []
    seen: set[str] = set()
    for p in sorted(seed_dir.iterdir()):
        if p.is_symlink():
            if PUBLIC_ICON_FILENAME_RE.fullmatch(p.name):
                raise ValueError(f"Refusing symlink icon file in seed_dir: {p}")
            continue
        if not p.is_file():
            continue
        m = PUBLIC_ICON_FILENAME_RE.fullmatch(p.name)
        if not m:
            continue
        key, declared_ext = m.group(1), m.group(2)
        actual_ext = detect_image_ext(p.read_bytes())
        if actual_ext != declared_ext:
            raise ValueError(f"Seed file {p.name} magic is {actual_ext}, expected {declared_ext}")
        if key in seen:
            raise ValueError(f"Duplicate seed icon key: {key}")
        seen.add(key)
        entries.append({"k": key, "e": actual_ext})
    if out_file is not None:
        atomic_write_json(out_file, entries)
    return entries


def _find_cached_icon_file(out_dir: Path, key: str) -> tuple[Path, str] | None:
    for ext in ("png", "gif"):
        candidate = out_dir / f"{key}.{ext}"
        if candidate.is_symlink():
            raise ValueError(f"Refusing symlink icon file in cache directory: {candidate}")
        if candidate.is_file():
            actual_ext = detect_image_ext(candidate.read_bytes())
            if actual_ext != ext:
                raise InvalidImageFormatError(
                    f"Cached file {candidate} has {actual_ext} magic bytes, mismatched .{ext}"
                )
            return candidate, actual_ext
    return None


def build_catalog(
    *,
    out_dir: Path,
    catalog_out_file: Path | None = None,
    presets_url: str = DEFAULT_PRESETS_URL,
    presets_file: Path | None = None,
    write_presets_file: Path | None = None,
    seed_dir: Path | None = None,
    legacy_manifest_file: Path | None = None,
    preset_keys_file: Path | None = None,
    write_preset_keys: bool = False,
    lock_file: Path | None = None,
    write_lock_file: bool = False,
    icon_map_file: Path | None = None,
    primary_app_id: str = "",
    allow_missing_primary_app: bool = False,
    min_groups: int = 71,
    min_unique: int = 1397,
    download_workers: int = 8,
    use_env_proxy: bool = False,
    downloader: Callable[[str], bytes] | None = None,
) -> dict[str, Any]:
    out_dir.mkdir(parents=True, exist_ok=True)

    # 1) Load presets payload strictly (never fall back to network when presets_file is specified)
    if presets_file is not None:
        if not presets_file.is_file():
            raise FileNotFoundError(
                f"Frozen presets file not found (network fallback forbidden): {presets_file}"
            )
        raw_presets_bytes = presets_file.read_bytes()
    else:
        raw_presets_bytes = _http_get_bytes(presets_url, timeout=30.0, use_env_proxy=use_env_proxy)

    presets_sha256 = hashlib.sha256(raw_presets_bytes).hexdigest()
    presets_data = json.loads(raw_presets_bytes.decode("utf-8"))
    raw_groups = presets_data.get("result")
    if not isinstance(raw_groups, list):
        raise ValueError("Invalid presets payload: missing `result` list")

    # 2) Seed existing files into out_dir without overwriting
    if seed_dir is not None and seed_dir.is_dir():
        for p in sorted(seed_dir.iterdir()):
            if p.is_symlink():
                if PUBLIC_ICON_FILENAME_RE.fullmatch(p.name):
                    raise ValueError(f"Refusing symlink icon file in seed_dir: {p}")
                continue
            if not p.is_file() or not PUBLIC_ICON_FILENAME_RE.fullmatch(p.name):
                continue
            ext = detect_image_ext(p.read_bytes())
            dest = out_dir / f"{p.stem}.{ext}"
            if dest.is_symlink():
                raise ValueError(f"Refusing symlink destination in out_dir: {dest}")
            if not dest.exists():
                atomic_write_bytes(dest, p.read_bytes())

    # 3) Normalize groups (merging any upstream groups that normalize to the same name)
    #    and collect cross-group semantic descriptions
    normalized_raw_groups: list[tuple[str, list[tuple[str, str]]]] = []
    group_index_by_name: dict[str, int] = {}
    semantic_by_key: dict[str, list[str]] = {}
    unique_keys: set[str] = set()
    total_items = 0

    for g in raw_groups:
        if not isinstance(g, dict):
            continue
        images = g.get("images")
        if not isinstance(images, list) or not images:
            continue
        g_name = normalize_group_name(str(g.get("name") or ""))
        if not g_name:
            continue
        parsed_imgs: list[tuple[str, str]] = []
        for item in images:
            if not isinstance(item, dict):
                continue
            k = validate_icon_key(str(item.get("key") or ""))
            desc = " ".join(str(item.get("description") or "").strip().split())
            parsed_imgs.append((k, desc))
            unique_keys.add(k)
            total_items += 1
            if g_name != "本月热门":
                label = f"{g_name} {desc}".strip() if desc and not PURE_RANK_RE.fullmatch(desc) else g_name
                bucket = semantic_by_key.setdefault(k, [])
                if label not in bucket:
                    bucket.append(label)
        if parsed_imgs:
            existing_idx = group_index_by_name.get(g_name)
            if existing_idx is not None:
                normalized_raw_groups[existing_idx][1].extend(parsed_imgs)
            else:
                group_index_by_name[g_name] = len(normalized_raw_groups)
                normalized_raw_groups.append((g_name, parsed_imgs))

    if len(normalized_raw_groups) < min_groups:
        raise ValueError(
            f"Catalog group count {len(normalized_raw_groups)} below minimum {min_groups}"
        )
    if len(unique_keys) < min_unique:
        raise ValueError(
            f"Catalog unique icon count {len(unique_keys)} below minimum {min_unique}"
        )

    # 4) Verify lock_file invariants before/after build
    sorted_unique_keys = sorted(unique_keys)
    lock_payload = {
        "presetsSha256": presets_sha256,
        "totalGroups": len(normalized_raw_groups),
        "totalItems": total_items,
        "uniqueIcons": len(sorted_unique_keys),
    }
    if lock_file is not None and not write_lock_file:
        if not lock_file.is_file():
            raise FileNotFoundError(f"Lock file not found: {lock_file}")
        expected_lock = json.loads(lock_file.read_text(encoding="utf-8"))
        if expected_lock.get("presetsSha256") != presets_sha256:
            raise ValueError(
                f"Presets SHA-256 mismatch: got {presets_sha256}, expected {expected_lock.get('presetsSha256')}"
            )
        if expected_lock.get("uniqueIcons") != len(sorted_unique_keys):
            raise ValueError(
                f"Unique icons mismatch vs lock file: got {len(sorted_unique_keys)}, expected {expected_lock.get('uniqueIcons')}"
            )

    if preset_keys_file is not None and not write_preset_keys:
        if not preset_keys_file.is_file():
            raise FileNotFoundError(f"Preset keys file not found: {preset_keys_file}")
        existing_presets = set(json.loads(preset_keys_file.read_text(encoding="utf-8")))
        uncovered = unique_keys - existing_presets
        if uncovered:
            raise ValueError(
                f"Catalog contains {len(uncovered)} keys absent from frozen {preset_keys_file}: {sorted(uncovered)[:5]}"
            )

    # 5) Download any missing icons and determine verified magic extensions
    ext_by_key: dict[str, str] = {}
    missing_keys: list[str] = []
    for k in sorted_unique_keys:
        cached = _find_cached_icon_file(out_dir, k)
        if cached is not None:
            ext_by_key[k] = cached[1]
        else:
            missing_keys.append(k)

    fetch_fn = downloader or (lambda icon_k: default_download_icon(icon_k, use_env_proxy=use_env_proxy))
    if missing_keys:
        def _download_one(icon_k: str) -> tuple[str, str]:
            data = fetch_fn(icon_k)
            ext = detect_image_ext(data)
            atomic_write_bytes(out_dir / f"{icon_k}.{ext}", data)
            return icon_k, ext

        for icon_k, ext in _run_bounded_fail_fast_pool(
            missing_keys,
            _download_one,
            max_workers=max(1, download_workers),
        ):
            ext_by_key[icon_k] = ext

    # 6) Validate 100% legacy manifest coverage & extension identity
    if legacy_manifest_file is not None:
        if not legacy_manifest_file.is_file():
            raise FileNotFoundError(f"Legacy manifest not found: {legacy_manifest_file}")
        legacy_items = json.loads(legacy_manifest_file.read_text(encoding="utf-8"))
        for entry in legacy_items:
            lk = entry["k"]
            le = entry["e"]
            if lk not in ext_by_key:
                raise ValueError(f"Legacy icon {lk} missing from built catalog!")
            if ext_by_key[lk] != le:
                raise ValueError(
                    f"Legacy icon {lk} extension changed from .{le} to .{ext_by_key[lk]}!"
                )

    # 7) Resolve optional primary Feishu app mapped keys (explicit app_id required!)
    clean_primary_app = primary_app_id.strip()
    mapped_preset_keys: list[str] | None = None
    primary_map_sha256: str | None = None
    if icon_map_file is not None:
        if not clean_primary_app:
            raise ValueError("--primary-app-id is required whenever --icon-map-file is provided")
        raw_map_bytes = icon_map_file.read_bytes()
        primary_map_sha256 = hashlib.sha256(raw_map_bytes).hexdigest()
        norm_map = _normalize_icon_map_structure(json.loads(raw_map_bytes.decode("utf-8")))
        if clean_primary_app not in norm_map:
            if not allow_missing_primary_app:
                raise KeyError(
                    f"Primary Feishu app_id {clean_primary_app!r} not found in {icon_map_file}"
                )
            mapped_preset_keys = []
        else:
            app_dict = norm_map[clean_primary_app]
            if not isinstance(app_dict, dict):
                raise ValueError(f"Invalid mapping object for {clean_primary_app!r}")
            mapped_preset_keys = sorted(
                k.strip()
                for k, v in app_dict.items()
                if isinstance(k, str)
                and k.strip() in unique_keys
                and isinstance(v, str)
                and ICON_KEY_RE.fullmatch(v.strip())
            )

    # 8) Build final enriched catalog groups
    catalog_groups: list[dict[str, Any]] = []
    for g_name, imgs in normalized_raw_groups:
        out_imgs: list[dict[str, str]] = []
        for idx, (k, raw_desc) in enumerate(imgs, start=1):
            desc = raw_desc
            if g_name == "本月热门":
                aliases = semantic_by_key.get(k, [])
                if aliases:
                    suffix = " / ".join(aliases[:2])
                    desc = f"{desc} · {suffix}" if desc else f"本月热门 #{idx} · {suffix}"
                elif not desc or PURE_RANK_RE.fullmatch(desc):
                    desc = f"本月热门 {desc}".strip() if desc else f"本月热门 #{idx}"
            elif not desc:
                desc = f"{g_name} #{idx}"
            out_imgs.append({"k": k, "d": desc, "e": ext_by_key[k]})
        catalog_groups.append({"name": g_name, "images": out_imgs})

    catalog: dict[str, Any] = {
        "version": 1,
        "totalGroups": len(catalog_groups),
        "totalItems": total_items,
        "uniqueIcons": len(sorted_unique_keys),
    }
    if mapped_preset_keys is not None:
        catalog["primaryAppId"] = clean_primary_app
        catalog["primaryAppMappedKeys"] = mapped_preset_keys
        if primary_map_sha256 is not None:
            catalog["primaryAppMapSha256"] = primary_map_sha256
    catalog["groups"] = catalog_groups

    if presets_file is None and write_presets_file is not None:
        atomic_write_bytes(write_presets_file, raw_presets_bytes)
    target_catalog_path = catalog_out_file if catalog_out_file is not None else (out_dir / "catalog.json")
    atomic_write_json(target_catalog_path, catalog)
    if write_preset_keys and preset_keys_file is not None:
        atomic_write_json(preset_keys_file, sorted_unique_keys)
    if write_lock_file and lock_file is not None:
        atomic_write_json(lock_file, lock_payload)

    return catalog


def validate_catalog_data(
    catalog: Any,
    *,
    min_groups: int = 1,
    min_unique: int = 1,
    expect_primary_mapped_count: int | None = None,
    expect_primary_app_id: str | None = None,
    require_map_sha_when_mapped: bool = False,
) -> dict[str, str]:
    """Validate public `catalog.json` structure, counts, icon keys, extension consistency, and mapping invariants."""
    if not isinstance(catalog, dict):
        raise ValueError("catalog.json root must be a JSON object")
    groups = catalog.get("groups")
    eff_min_groups = max(1, min_groups)
    eff_min_unique = max(1, min_unique)
    if not isinstance(groups, list) or len(groups) < eff_min_groups:
        raise ValueError(
            f"catalog.json groups count {len(groups) if isinstance(groups, list) else 'invalid'} < {eff_min_groups}"
        )
    unique_in_catalog: dict[str, str] = {}
    seen_group_names: set[str] = set()
    total_items = 0
    for g in groups:
        if not isinstance(g, dict) or not isinstance(g.get("name"), str) or not g["name"].strip():
            raise ValueError("Malformed group entry in catalog.json")
        g_name = g["name"].strip()
        if g_name in seen_group_names:
            raise ValueError(f"Duplicate group name in catalog.json: {g_name!r}")
        seen_group_names.add(g_name)
        imgs = g.get("images")
        if not isinstance(imgs, list) or not imgs:
            raise ValueError(f"Empty or malformed images list in group {g.get('name')!r}")
        for item in imgs:
            if not isinstance(item, dict) or not isinstance(item.get("k"), str):
                raise ValueError("Malformed image entry in catalog.json")
            k = item["k"]
            if k != k.strip() or not ICON_KEY_RE.fullmatch(k):
                raise ValueError(f"Invalid icon key in catalog.json: {k!r}")
            raw_ext = item.get("e", "png")
            if not isinstance(raw_ext, str) or raw_ext not in ("png", "gif"):
                raise ValueError(f"Invalid icon extension for {k} in catalog.json: {raw_ext!r}")
            if k in unique_in_catalog and unique_in_catalog[k] != raw_ext:
                raise ValueError(
                    f"Conflicting extensions for {k} in catalog.json: {unique_in_catalog[k]} vs {raw_ext}"
                )
            unique_in_catalog[k] = raw_ext
            total_items += 1

    if len(unique_in_catalog) < eff_min_unique:
        raise ValueError(f"catalog.json unique icons {len(unique_in_catalog)} < {eff_min_unique}")
    if "totalGroups" in catalog and catalog["totalGroups"] != len(groups):
        raise ValueError(
            f"catalog.json totalGroups {catalog['totalGroups']!r} != actual {len(groups)}"
        )
    if "totalItems" in catalog and catalog["totalItems"] != total_items:
        raise ValueError(
            f"catalog.json totalItems {catalog['totalItems']!r} != actual {total_items}"
        )
    if "uniqueIcons" in catalog and catalog["uniqueIcons"] != len(unique_in_catalog):
        raise ValueError(
            f"catalog.json uniqueIcons {catalog['uniqueIcons']!r} != actual {len(unique_in_catalog)}"
        )

    clean_expect_app = (expect_primary_app_id or "").strip()
    has_primary_meta = any(
        k in catalog for k in ("primaryAppMappedKeys", "primaryAppId", "primaryAppMapSha256")
    )
    if has_primary_meta or expect_primary_mapped_count is not None or bool(clean_expect_app):
        primary_app_id = catalog.get("primaryAppId")
        if not isinstance(primary_app_id, str) or not primary_app_id.strip():
            raise ValueError("catalog.json missing non-empty primaryAppId")
        if clean_expect_app and primary_app_id.strip() != clean_expect_app:
            raise ValueError(
                f"catalog.json primaryAppId {primary_app_id!r} != expected {clean_expect_app!r}"
            )
        mapped = catalog.get("primaryAppMappedKeys")
        if not isinstance(mapped, list):
            raise ValueError("catalog.json primaryAppMappedKeys must be a list")
        seen_mapped: set[str] = set()
        for mk in mapped:
            if not isinstance(mk, str) or mk != mk.strip() or not ICON_KEY_RE.fullmatch(mk):
                raise ValueError(f"catalog.json primaryAppMappedKeys contains invalid key: {mk!r}")
            if mk in seen_mapped:
                raise ValueError(f"catalog.json primaryAppMappedKeys contains duplicate key: {mk!r}")
            if mk not in unique_in_catalog:
                raise ValueError(f"catalog.json primaryAppMappedKeys contains key outside catalog: {mk!r}")
            seen_mapped.add(mk)
        has_sha_field = "primaryAppMapSha256" in catalog and catalog["primaryAppMapSha256"] is not None
        if has_sha_field or require_map_sha_when_mapped:
            raw_sha = catalog.get("primaryAppMapSha256")
            embedded_sha = raw_sha.strip() if isinstance(raw_sha, str) else ""
            if not re.fullmatch(r"[0-9a-f]{64}", embedded_sha):
                raise ValueError(
                    "Catalog contains invalid or missing 64-hex primaryAppMapSha256; rebuild catalog with build-catalog"
                )
        if expect_primary_mapped_count is not None and len(mapped) != expect_primary_mapped_count:
            raise ValueError(
                f"catalog.json primaryAppMappedKeys count {len(mapped)} != expected {expect_primary_mapped_count}"
            )
    return unique_in_catalog


def collect_whitelisted_public_files(
    out_dir: Path,
    *,
    catalog_file: Path | None = None,
    catalog_data: dict[str, Any] | None = None,
    min_groups: int = 1,
    min_unique: int = 1,
) -> list[Path]:
    if catalog_data is not None:
        catalog = catalog_data
    else:
        catalog_path = catalog_file if catalog_file is not None else (out_dir / "catalog.json")
        if not catalog_path.is_file():
            raise FileNotFoundError(f"Missing catalog.json at {catalog_path}")
        catalog = json.loads(catalog_path.read_text(encoding="utf-8"))
    referenced = validate_catalog_data(catalog, min_groups=min_groups, min_unique=min_unique)
    files: list[Path] = []
    for k in sorted(referenced):
        ext = referenced[k]
        p = out_dir / f"{k}.{ext}"
        if p.is_symlink():
            raise ValueError(f"Refusing symlink in public icon whitelist: {p}")
        if not p.is_file():
            raise FileNotFoundError(f"Catalog references missing icon file: {p}")
        actual = detect_image_ext(p.read_bytes())
        if actual != ext:
            raise InvalidImageFormatError(f"Icon {p} magic {actual} != catalog ext {ext}")
        files.append(p)
    return files


def _attach_primary_app_mapping_to_catalog(
    base_catalog: dict[str, Any],
    *,
    icon_map_bytes: bytes,
    primary_app_id: str,
    allow_missing_primary_app: bool = False,
) -> dict[str, Any]:
    """Attach `primaryAppId`, `primaryAppMappedKeys`, and `primaryAppMapSha256` to an immutable preflight catalog."""
    clean_primary_app = primary_app_id.strip()
    if not clean_primary_app:
        raise ValueError("primary_app_id must not be empty")
    unique_in_catalog = validate_catalog_data(base_catalog)
    unique_keys = set(unique_in_catalog)
    primary_map_sha256 = hashlib.sha256(icon_map_bytes).hexdigest()
    norm_map = _normalize_icon_map_structure(json.loads(icon_map_bytes.decode("utf-8")))
    if clean_primary_app not in norm_map:
        if not allow_missing_primary_app:
            raise KeyError(f"Primary Feishu app_id {clean_primary_app!r} not found in icon map")
        mapped_preset_keys: list[str] = []
    else:
        app_dict = norm_map[clean_primary_app]
        if not isinstance(app_dict, dict):
            raise ValueError(f"Invalid mapping object for {clean_primary_app!r}")
        mapped_preset_keys = sorted(
            k.strip()
            for k, v in app_dict.items()
            if isinstance(k, str)
            and k.strip() in unique_keys
            and isinstance(v, str)
            and ICON_KEY_RE.fullmatch(v.strip())
        )
    enriched: dict[str, Any] = {
        "version": base_catalog.get("version", 1),
        "totalGroups": base_catalog["totalGroups"],
        "totalItems": base_catalog["totalItems"],
        "uniqueIcons": base_catalog["uniqueIcons"],
        "primaryAppId": clean_primary_app,
        "primaryAppMappedKeys": mapped_preset_keys,
        "primaryAppMapSha256": primary_map_sha256,
        "groups": json.loads(json.dumps(base_catalog["groups"], ensure_ascii=False)),
    }
    validate_catalog_data(enriched, require_map_sha_when_mapped=True)
    return enriched


def _default_ssh_runner(remote_host: str, ssh_key: str | None, remote_cmd: str) -> str:
    argv = ["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=15"]
    if ssh_key:
        argv.extend(["-i", ssh_key])
    argv.extend([remote_host, remote_cmd])
    res = subprocess.run(argv, check=True, capture_output=True, text=True)
    return res.stdout.strip()


def _default_scp_writer(local_path: Path, remote_host: str, ssh_key: str | None, remote_path: str) -> None:
    argv = ["scp", "-q", "-o", "BatchMode=yes", "-o", "ConnectTimeout=15"]
    if ssh_key:
        argv.extend(["-i", ssh_key])
    argv.extend([str(local_path), f"{remote_host}:{remote_path}"])
    subprocess.run(argv, check=True)


def _build_catalog_publish_inner_bash(
    *,
    remote_dir: str,
    remote_tmp: str,
    remote_final: str,
    catalog_sha256: str,
    reader_user: str = "www-data",
    is_mapped_catalog: bool = False,
    expected_remote_map_path: str | None = None,
    expected_remote_map_sha256: str | None = None,
    expected_primary_app_id: str | None = None,
    allow_replace_primary_app: bool = False,
    chown_cmd: str | None = None,
    owner_check_cmd: str | None = None,
    reader_check_cmd: str | None = None,
) -> str:
    clean_map_path = (expected_remote_map_path or "").strip()
    clean_map_sha = (expected_remote_map_sha256 or "").strip()
    clean_primary_app = (expected_primary_app_id or "").strip()
    eff_is_mapped = is_mapped_catalog or bool(clean_map_sha)
    check_lines = [
        "import hashlib, json, pathlib, sys",
        f"rdir = pathlib.Path({remote_dir!r})",
        "if rdir.is_symlink() or (rdir.is_dir() and any(e.is_symlink() for e in rdir.iterdir())):",
        "    sys.exit(45)",
        f"cand = pathlib.Path({remote_tmp!r})",
        f"exp_cat_sha = {catalog_sha256!r}",
        "if cand.is_symlink() or not cand.is_file() or hashlib.sha256(cand.read_bytes()).hexdigest() != exp_cat_sha:",
        "    sys.exit(43)",
    ]
    if eff_is_mapped:
        if not clean_map_path or not re.fullmatch(r"[0-9a-f]{64}", clean_map_sha):
            raise ValueError(
                "Mapped catalog publish requires non-empty remote map path and 64-hex expected_remote_map_sha256"
            )
        check_lines.extend(
            [
                f"mp = pathlib.Path({clean_map_path!r})",
                f"exp_map_sha = {clean_map_sha!r}",
                "if not mp.is_file() or hashlib.sha256(mp.read_bytes()).hexdigest() != exp_map_sha:",
                "    sys.exit(42)",
            ]
        )
        if clean_primary_app and not allow_replace_primary_app:
            check_lines.extend(
                [
                    f"cur_cat = pathlib.Path({remote_final!r})",
                    "if cur_cat.is_file():",
                    "    try:",
                    "        cur_obj = json.loads(cur_cat.read_text(encoding='utf-8'))",
                    "    except Exception:",
                    "        cur_obj = None",
                    "    cur_app = str(cur_obj.get('primaryAppId') or '').strip() if isinstance(cur_obj, dict) else ''",
                    f"    if cur_app and cur_app != {clean_primary_app!r}:",
                    "        sys.exit(48)",
                ]
            )
    else:
        check_lines.extend(
            [
                f"cur_cat = pathlib.Path({remote_final!r})",
                "if cur_cat.is_file():",
                "    try:",
                "        cur_obj = json.loads(cur_cat.read_text(encoding='utf-8'))",
                "    except Exception:",
                "        sys.exit(46)",
                "    if not isinstance(cur_obj, dict) or any(k in cur_obj for k in ('primaryAppMappedKeys', 'primaryAppId', 'primaryAppMapSha256')):",
                "        sys.exit(46)",
            ]
        )
        if clean_map_path:
            marker_str = _icon_map_populated_marker_for(clean_map_path)
            check_lines.extend(
                [
                    f"mp = pathlib.Path({clean_map_path!r})",
                    f"mp_marker = pathlib.Path({marker_str!r})",
                    "if mp_marker.exists() or mp_marker.is_symlink() or (mp.parent.is_dir() and any(mp.parent.glob(mp.name + '.bak-*'))):",
                    "    sys.exit(46)",
                    "if mp.is_file():",
                    "    try:",
                    "        mp_obj = json.loads(mp.read_text(encoding='utf-8'))",
                    "    except Exception:",
                    "        sys.exit(46)",
                    "    if not isinstance(mp_obj, dict) or bool(mp_obj.get('_preset_keys')) or any(not str(k).strip().startswith('_') and bool(v) for k, v in mp_obj.items()):",
                    "        sys.exit(46)",
                ]
            )
    check_lines.append("sys.exit(0)")
    check_py = "\n".join(check_lines)

    eff_chown = chown_cmd if chown_cmd is not None else f"chown -R root:root {shlex.quote(remote_dir)}"
    if owner_check_cmd is not None:
        owner_guard_lines = [
            f"if ! ( {owner_check_cmd} ); then",
            '  echo "OWNER_CHECK_FAILED" >&2',
            "  exit 45",
            "fi",
        ]
    else:
        owner_guard_lines = [
            f"if find {shlex.quote(remote_dir)} \\( ! -user root -o ! -group root \\) -print -quit | grep -q .; then",
            '  echo "OWNER_CHECK_FAILED" >&2',
            "  exit 45",
            "fi",
        ]
    eff_reader = (
        reader_check_cmd
        if reader_check_cmd is not None
        else f"runuser -u {shlex.quote(reader_user)} -- test -r {shlex.quote(remote_final)}"
    )
    return "\n".join(
        [
            "set -e",
            "rc=0",
            f"python3 -c {shlex.quote(check_py)} || rc=$?",
            'if [ "$rc" -ne 0 ]; then',
            f"  rm -f {shlex.quote(remote_tmp)}",
            '  echo "CATALOG_PUBLISH_CAS_OR_CAND_MISMATCH:$rc" >&2',
            '  exit "$rc"',
            "fi",
            eff_chown,
            f"chmod 0755 {shlex.quote(remote_dir)}",
            f"chmod 0644 {shlex.quote(remote_tmp)}",
            f"mv -f {shlex.quote(remote_tmp)} {shlex.quote(remote_final)}",
            *owner_guard_lines,
            eff_reader,
        ]
    )


def rsync_to_ecs(
    *,
    out_dir: Path,
    preset_keys_file: Path,
    remote_host: str,
    ssh_key: str | None,
    remote_dir: str = "/var/www/wangjinghong-icons",
    remote_preset_path: str = "/opt/wangjinghong/current/server/tokensig/preset_icon_keys.json",
    remote_map_path: str = "/opt/wangjinghong/shared/tokensig-icon-map.json",
    reader_user: str = "www-data",
    min_groups: int = 1,
    min_unique: int = 1,
    catalog_file_override: Path | None = None,
    expected_remote_map_path: str | None = None,
    expected_remote_map_sha256: str | None = None,
    allow_replace_primary_app: bool = False,
    lock_path: str | None = None,
    ssh_runner: Callable[[str, str | None, str], str] = _default_ssh_runner,
    cmd_runner: Callable[..., Any] = subprocess.run,
) -> None:
    if not remote_host:
        raise ValueError("remote_host is required")
    if not preset_keys_file.is_file():
        raise FileNotFoundError(f"Missing preset_keys_file: {preset_keys_file}")

    # Read catalog_bytes ONCE so whitelist, preset check, map SHA binding, and upload all use one immutable snapshot!
    catalog_src = catalog_file_override if catalog_file_override is not None else (out_dir / "catalog.json")
    catalog_bytes = catalog_src.read_bytes()
    catalog_sha256 = hashlib.sha256(catalog_bytes).hexdigest()
    catalog_obj = json.loads(catalog_bytes.decode("utf-8"))
    validate_catalog_data(
        catalog_obj,
        min_groups=min_groups,
        min_unique=min_unique,
        require_map_sha_when_mapped=True,
    )

    clean_remote_map_path = (remote_map_path or "").strip()
    clean_expected_map_path = (
        expected_remote_map_path.strip()
        if expected_remote_map_path is not None
        else None
    )
    eff_expected_map_path = (
        clean_expected_map_path
        if clean_expected_map_path is not None
        else clean_remote_map_path
    )
    if not eff_expected_map_path:
        raise ValueError("Non-empty remote_map_path (--remote-map) is required")

    has_mapping_meta = any(
        k in catalog_obj
        for k in ("primaryAppMappedKeys", "primaryAppId", "primaryAppMapSha256")
    )
    eff_expected_map_sha: str | None = None
    eff_primary_app_id: str | None = None
    if has_mapping_meta:
        eff_primary_app_id = str(catalog_obj["primaryAppId"]).strip()
        embedded_sha = str(catalog_obj.get("primaryAppMapSha256") or "").strip()
        if expected_remote_map_sha256 is not None:
            clean_exp_sha = expected_remote_map_sha256.strip()
            if not clean_exp_sha or clean_exp_sha != embedded_sha:
                raise ValueError(
                    f"Catalog primaryAppMapSha256 ({embedded_sha}) != expected_remote_map_sha256 ({expected_remote_map_sha256})"
                )
        eff_expected_map_sha = embedded_sha
    elif expected_remote_map_sha256 is not None and expected_remote_map_sha256.strip():
        raise ValueError(
            "Unmapped base catalog must not specify expected_remote_map_sha256"
        )

    icon_files = collect_whitelisted_public_files(
        out_dir,
        catalog_data=catalog_obj,
        min_groups=min_groups,
        min_unique=min_unique,
    )
    catalog_keys = {p.stem for p in icon_files}
    preset_bytes = preset_keys_file.read_bytes()
    preset_set = set(json.loads(preset_bytes.decode("utf-8")))
    if not catalog_keys.issubset(preset_set):
        diff = sorted(catalog_keys - preset_set)[:5]
        raise ValueError(f"Catalog keys not covered by local preset_icon_keys.json: {diff}")

    local_sha = hashlib.sha256(preset_bytes).hexdigest()
    remote_sha_out = ssh_runner(
        remote_host,
        ssh_key,
        f"sha256sum {shlex.quote(remote_preset_path)} | awk '{{print $1}}'",
    ).strip()
    if remote_sha_out != local_sha:
        raise ValueError(
            f"Remote deployed preset_icon_keys.json SHA-256 ({remote_sha_out}) != local ({local_sha}); deploy backend first!"
        )

    ssh_runner(
        remote_host,
        ssh_key,
        f"install -d -m 0755 -o root -g root {shlex.quote(remote_dir)}",
    )

    # Stage whitelisted files list via --files-from AND stage catalog bytes in a private temp file
    with (
        tempfile.NamedTemporaryFile("w", encoding="utf-8", suffix=".lst", delete=False) as tf,
        tempfile.NamedTemporaryFile("wb", suffix=".catalog.json", delete=False) as ctf,
    ):
        list_file = Path(tf.name)
        for p in icon_files:
            tf.write(p.name + "\n")
        private_catalog_tmp = Path(ctf.name)
        ctf.write(catalog_bytes)
    try:
        rsh = "ssh -o BatchMode=yes"
        if ssh_key:
            rsh += f" -i {shlex.quote(ssh_key)}"
        cmd_runner(
            [
                "rsync",
                "-rptz",
                "--chmod=Du=rwx,Dgo=rx,Fu=rw,Fgo=r",
                f"--files-from={list_file}",
                "-e",
                rsh,
                f"{out_dir}/",
                f"{remote_host}:{remote_dir.rstrip('/')}/",
            ],
            check=True,
        )
        # Upload catalog.json atomically last with unique temp suffix and lock-protected CAS check
        nonce = _make_unique_nonce()
        remote_tmp = f"{remote_dir.rstrip('/')}/.catalog.json.tmp-{nonce}"
        remote_final = f"{remote_dir.rstrip('/')}/catalog.json"
        cmd_runner(
            [
                "rsync",
                "-rptz",
                "--chmod=Fu=rw,Fgo=r",
                "-e",
                rsh,
                str(private_catalog_tmp),
                f"{remote_host}:{remote_tmp}",
            ],
            check=True,
        )
        publish_inner = _build_catalog_publish_inner_bash(
            remote_dir=remote_dir,
            remote_tmp=remote_tmp,
            remote_final=remote_final,
            catalog_sha256=catalog_sha256,
            reader_user=reader_user,
            is_mapped_catalog=has_mapping_meta,
            expected_remote_map_path=eff_expected_map_path,
            expected_remote_map_sha256=eff_expected_map_sha,
            expected_primary_app_id=eff_primary_app_id,
            allow_replace_primary_app=allow_replace_primary_app,
        )
        eff_lock_path = lock_path or _icon_map_lock_for(eff_expected_map_path)
        ssh_runner(
            remote_host,
            ssh_key,
            f"flock -w 30 {shlex.quote(eff_lock_path)} bash -c {shlex.quote(publish_inner)}",
        )
    finally:
        list_file.unlink(missing_ok=True)
        private_catalog_tmp.unlink(missing_ok=True)


def patch_nginx_snippet_text(original_text: str) -> str:
    pattern = re.compile(
        rf"{re.escape(NGINX_MARKER_BEGIN)}[\s\S]*?{re.escape(NGINX_MARKER_END)}\n?",
        re.MULTILINE,
    )
    if pattern.search(original_text):
        return pattern.sub(NGINX_TOKENSIG_BLOCK + "\n", original_text, count=1)

    return original_text.rstrip() + "\n\n" + NGINX_TOKENSIG_BLOCK + "\n"


def _wait_for_origin_catalog_ready(
    *,
    base_url: str,
    origin_ip: str,
    timeout_sec: float = 10.0,
    poll_interval_sec: float = 0.5,
    sleep_fn: Callable[[float], None] = time.sleep,
    prober: Callable[[], bool] | None = None,
) -> None:
    """Poll origin catalog.json briefly after `systemctl reload nginx` so old workers draining HUP don't false-fail."""
    def _default_check() -> bool:
        try:
            st, hdrs, raw = _probe_url(base_url, "/tokensig-icons/catalog.json", origin_ip=origin_ip, timeout=5.0)
            if st != 200 or "max-age=300" not in hdrs.get("cache-control", ""):
                return False
            parsed = json.loads(raw.decode("utf-8"))
            return isinstance(parsed, dict) and isinstance(parsed.get("groups"), list)
        except Exception:
            return False

    check_fn = prober or _default_check
    deadline = time.monotonic() + max(0.0, timeout_sec)
    while True:
        if check_fn():
            return
        if time.monotonic() >= deadline:
            return
        sleep_fn(poll_interval_sec)


def _fetch_remote_nginx_snippet_snapshot(
    remote_host: str,
    ssh_key: str | None,
    snippet_path: str,
    ssh_runner: Callable[[str, str | None, str], str],
) -> tuple[str, str]:
    probe_py = "\n".join(
        [
            "import hashlib, json, pathlib",
            f"p = pathlib.Path({snippet_path!r})",
            "raw = p.read_bytes()",
            "print(json.dumps({'sha256': hashlib.sha256(raw).hexdigest(), 'text': raw.decode('utf-8')}))",
        ]
    )
    raw_out = ssh_runner(remote_host, ssh_key, f"python3 -c {shlex.quote(probe_py)}").strip()
    payload = json.loads(raw_out)
    return str(payload["sha256"]), str(payload["text"])


def _build_nginx_apply_inner_bash(
    *,
    snippet_path: str,
    remote_tmp: str,
    backup_path: str,
    rollback_tmp: str,
    orig_sha256: str,
    patched_sha256: str,
    nginx_reload_cmd: str = "nginx -t && systemctl reload nginx",
    tx_id: str = "",
    tx_state_path: str = "",
    tx_ttl_sec: float = 120.0,
) -> str:
    use_tx = bool(tx_id and tx_state_path)
    tx_prev_tmp = f"{tx_state_path}.prev-{tx_id}" if use_tx else ""
    tx_write_tmp = f"{tx_state_path}.tmp-{tx_id}" if use_tx else ""
    cas_lines = [
        "import hashlib, json, pathlib, sys, time",
        f"p = pathlib.Path({snippet_path!r})",
        f"cand = pathlib.Path({remote_tmp!r})",
        f"exp_orig = {orig_sha256!r}",
        f"exp_cand = {patched_sha256!r}",
        "if not cand.is_file() or hashlib.sha256(cand.read_bytes()).hexdigest() != exp_cand:",
        "    sys.exit(43)",
        "if not p.is_file() or hashlib.sha256(p.read_bytes()).hexdigest() != exp_orig:",
        "    sys.exit(42)",
    ]
    if use_tx:
        cas_lines.extend(
            [
                f"txp = pathlib.Path({tx_state_path!r})",
                "if txp.exists():",
                "    if not txp.is_file():",
                "        sys.exit(48)",
                "    try:",
                "        tx_obj = json.loads(txp.read_text(encoding='utf-8'))",
                "    except Exception:",
                "        sys.exit(48)",
                "    if not isinstance(tx_obj, dict):",
                "        sys.exit(48)",
                "    if tx_obj.get('state') == 'verifying':",
                "        if float(tx_obj.get('expires_at') or 0.0) > time.time():",
                "            sys.exit(47)",
                "        if str(tx_obj.get('patched_sha256') or '') == exp_orig:",
                "            base_bak = pathlib.Path(str(tx_obj.get('baseline_backup_path') or ''))",
                "            base_sha = str(tx_obj.get('baseline_sha256') or '')",
                "            if not base_bak.is_file() or hashlib.sha256(base_bak.read_bytes()).hexdigest() != base_sha:",
                "                sys.exit(44)",
            ]
        )
    cas_lines.append("sys.exit(0)")
    cas_py = "\n".join(cas_lines)

    prep_lines = [
        "import hashlib, json, os, pathlib, shutil, sys, time",
        f"snip = pathlib.Path({snippet_path!r})",
        f"cand = pathlib.Path({remote_tmp!r})",
        f"bak = pathlib.Path({backup_path!r})",
        f"baseline_src = snip",
        f"baseline_sha = {orig_sha256!r}",
    ]
    if use_tx:
        prep_lines.extend(
            [
                f"txp = pathlib.Path({tx_state_path!r})",
                f"tx_prev = pathlib.Path({tx_prev_tmp!r})",
                f"tx_tmp = pathlib.Path({tx_write_tmp!r})",
                "tx_prev.unlink(missing_ok=True)",
                "if txp.is_file():",
                "    shutil.copy2(txp, tx_prev)",
                "    prev_obj = json.loads(tx_prev.read_text(encoding='utf-8'))",
                f"    if isinstance(prev_obj, dict) and prev_obj.get('state') == 'verifying' and str(prev_obj.get('patched_sha256') or '') == {orig_sha256!r}:",
                "        baseline_src = pathlib.Path(str(prev_obj['baseline_backup_path']))",
                "        baseline_sha = str(prev_obj['baseline_sha256'])",
            ]
        )
    prep_lines.extend(
        [
            "shutil.copy2(baseline_src, bak)",
            "if not bak.is_file() or hashlib.sha256(bak.read_bytes()).hexdigest() != baseline_sha:",
            "    sys.exit(44)",
            "os.chmod(cand, 0o644)",
        ]
    )
    if use_tx:
        prep_lines.extend(
            [
                "payload = {",
                f"    'tx_id': {tx_id!r},",
                "    'state': 'verifying',",
                f"    'expires_at': time.time() + {float(tx_ttl_sec)!r},",
                f"    'patched_sha256': {patched_sha256!r},",
                f"    'baseline_backup_path': {backup_path!r},",
                "    'baseline_sha256': baseline_sha,",
                "}",
                "tx_tmp.write_text(json.dumps(payload) + '\\n', encoding='utf-8')",
                "os.replace(tx_tmp, txp)",
            ]
        )
    prep_py = "\n".join(prep_lines)

    restore_tx_lines = (
        [
            f"  if [ -f {shlex.quote(tx_prev_tmp)} ]; then mv -f {shlex.quote(tx_prev_tmp)} {shlex.quote(tx_state_path)}; else rm -f {shlex.quote(tx_state_path)}; fi",
        ]
        if use_tx
        else []
    )
    clean_prep_temps = (
        f"rm -f {shlex.quote(remote_tmp)} {shlex.quote(backup_path)} {shlex.quote(tx_write_tmp)} {shlex.quote(tx_prev_tmp)}"
        if use_tx
        else f"rm -f {shlex.quote(remote_tmp)} {shlex.quote(backup_path)}"
    )
    finish_tx_cleanup = [f"rm -f {shlex.quote(tx_prev_tmp)}"] if use_tx else []
    return "\n".join(
        [
            "set -e",
            "rc=0",
            f"python3 -c {shlex.quote(cas_py)} || rc=$?",
            'if [ "$rc" -ne 0 ]; then',
            f"  rm -f {shlex.quote(remote_tmp)}",
            '  echo "NGINX_SNIPPET_CAS_OR_CAND_MISMATCH:$rc" >&2',
            '  exit "$rc"',
            "fi",
            f"if ! python3 -c {shlex.quote(prep_py)}; then",
            *restore_tx_lines,
            f"  {clean_prep_temps}",
            "  exit 1",
            "fi",
            f"if ! mv -f {shlex.quote(remote_tmp)} {shlex.quote(snippet_path)}; then",
            *restore_tx_lines,
            f"  {clean_prep_temps}",
            "  exit 1",
            "fi",
            f"if ! ( {nginx_reload_cmd} ); then",
            f"  cp -p {shlex.quote(backup_path)} {shlex.quote(rollback_tmp)} && mv -f {shlex.quote(rollback_tmp)} {shlex.quote(snippet_path)}",
            *restore_tx_lines,
            "  exit 1",
            "fi",
            *finish_tx_cleanup,
        ]
    )


def _build_nginx_commit_inner_bash(
    *,
    tx_id: str,
    tx_state_path: str,
    snippet_path: str = "",
    patched_sha256: str = "",
) -> str:
    commit_lines = [
        "import hashlib, json, os, pathlib, sys",
        f"txp = pathlib.Path({tx_state_path!r})",
        f"tmp = pathlib.Path({(tx_state_path + '.commit-' + tx_id)!r})",
        "if not txp.is_file():",
        "    sys.exit(49)",
        "try:",
        "    obj = json.loads(txp.read_text(encoding='utf-8'))",
        "except Exception:",
        "    sys.exit(49)",
        f"if not isinstance(obj, dict) or obj.get('tx_id') != {tx_id!r} or obj.get('state') != 'verifying':",
        "    sys.exit(49)",
    ]
    if snippet_path and patched_sha256:
        commit_lines.extend(
            [
                f"snip = pathlib.Path({snippet_path!r})",
                f"if not snip.is_file() or hashlib.sha256(snip.read_bytes()).hexdigest() != {patched_sha256!r}:",
                "    sys.exit(49)",
            ]
        )
    commit_lines.extend(
        [
            "obj['state'] = 'committed'",
            "tmp.write_text(json.dumps(obj) + '\\n', encoding='utf-8')",
            "os.replace(tmp, txp)",
        ]
    )
    commit_py = "\n".join(commit_lines)
    return f"set -e\npython3 -c {shlex.quote(commit_py)}"


def _build_nginx_rollback_inner_bash(
    *,
    snippet_path: str,
    remote_tmp: str,
    backup_path: str,
    rollback_tmp: str,
    orig_sha256: str,
    patched_sha256: str,
    nginx_reload_cmd: str = "nginx -t && systemctl reload nginx",
    tx_id: str = "",
    tx_state_path: str = "",
) -> str:
    rb_lines = [
        "import hashlib, json, pathlib, sys",
        f"p = pathlib.Path({snippet_path!r})",
        f"bak = pathlib.Path({backup_path!r})",
        f"exp_patched = {patched_sha256!r}",
        f"exp_orig = {orig_sha256!r}",
    ]
    if tx_id and tx_state_path:
        rb_lines.extend(
            [
                f"txp = pathlib.Path({tx_state_path!r})",
                "if not txp.is_file():",
                "    sys.exit(42)",
                "try:",
                "    tx_obj = json.loads(txp.read_text(encoding='utf-8'))",
                "except Exception:",
                "    sys.exit(42)",
                f"if not isinstance(tx_obj, dict) or tx_obj.get('tx_id') != {tx_id!r} or tx_obj.get('state') != 'verifying':",
                "    sys.exit(42)",
                "exp_orig = str(tx_obj.get('baseline_sha256') or exp_orig)",
            ]
        )
    rb_lines.extend(
        [
            "if not p.is_file() or hashlib.sha256(p.read_bytes()).hexdigest() != exp_patched:",
            "    sys.exit(42)",
            "if not bak.is_file() or hashlib.sha256(bak.read_bytes()).hexdigest() != exp_orig:",
            "    sys.exit(44)",
            "sys.exit(0)",
        ]
    )
    rb_check_py = "\n".join(rb_lines)
    cleanup_tx = [f"rm -f {shlex.quote(tx_state_path)}"] if (tx_id and tx_state_path) else []
    return "\n".join(
        [
            "set -e",
            f"rm -f {shlex.quote(remote_tmp)}",
            "rc=0",
            f"python3 -c {shlex.quote(rb_check_py)} || rc=$?",
            'if [ "$rc" -ne 0 ]; then',
            '  echo "NGINX_ROLLBACK_SKIPPED_CONCURRENT_EDIT_OR_BAD_BACKUP:$rc" >&2',
            '  exit "$rc"',
            "fi",
            f"cp -p {shlex.quote(backup_path)} {shlex.quote(rollback_tmp)}",
            f"mv -f {shlex.quote(rollback_tmp)} {shlex.quote(snippet_path)}",
            *cleanup_tx,
            nginx_reload_cmd,
        ]
    )


def transactional_patch_nginx_snippet(
    *,
    remote_host: str,
    ssh_key: str | None,
    origin_ip: str,
    legacy_manifest: list[dict[str, str]],
    snippet_path: str = "/etc/nginx/snippets/wangjinghong-api.conf",
    backup_dir: str = "/opt/wangjinghong/shared",
    icons_dir: str = "/var/www/wangjinghong-icons",
    lock_path: str = "/var/lock/wangjinghong-nginx-snippet.lock",
    base_url: str = "https://www.wangjinghong.com",
    reader_user: str = "www-data",
    min_groups: int = 71,
    min_unique: int = 1397,
    reload_wait_timeout_sec: float = 10.0,
    reload_poll_interval_sec: float = 0.5,
    sleep_fn: Callable[[float], None] = time.sleep,
    readiness_prober: Callable[[], bool] | None = None,
    ssh_runner: Callable[[str, str | None, str], str] = _default_ssh_runner,
    scp_writer: Callable[[Path, str, str | None, str], None] = _default_scp_writer,
    verifier: Callable[..., dict[str, Any]] | None = None,
) -> dict[str, Any]:
    if not remote_host or not remote_host.strip():
        raise ValueError("remote_host is required")
    clean_origin_ip = _validate_origin_https_target(base_url, origin_ip)

    # 1) Pre-check www-data readability on remote static directory before touching Nginx
    ssh_runner(
        remote_host,
        ssh_key,
        f"runuser -u {shlex.quote(reader_user)} -- test -r {shlex.quote(icons_dir.rstrip('/') + '/catalog.json')}",
    )

    # 2) Read live snippet + SHA-256 and construct unique candidate/backup/tx paths
    nonce = _make_unique_nonce()
    backup_path = f"{backup_dir.rstrip('/')}/wangjinghong-api.conf.bak-{nonce}"
    tx_state_path = f"{backup_dir.rstrip('/')}/.wangjinghong-api.conf.tx.json"
    remote_tmp = f"{snippet_path}.tmp-{nonce}"
    rollback_tmp = f"{snippet_path}.rollback-{nonce}"
    orig_sha256, live_text = _fetch_remote_nginx_snippet_snapshot(
        remote_host, ssh_key, snippet_path, ssh_runner
    )

    patched_text = patch_nginx_snippet_text(live_text)
    patched_bytes = patched_text.encode("utf-8")
    patched_sha256 = hashlib.sha256(patched_bytes).hexdigest()
    with tempfile.NamedTemporaryFile("wb", suffix=".conf", delete=False) as tf:
        local_tmp = Path(tf.name)
        tf.write(patched_bytes)

    verify_fn = verifier or verify_public_catalog
    applied_to_remote = False
    try:
        scp_writer(local_tmp, remote_host, ssh_key, remote_tmp)
        apply_inner = _build_nginx_apply_inner_bash(
            snippet_path=snippet_path,
            remote_tmp=remote_tmp,
            backup_path=backup_path,
            rollback_tmp=rollback_tmp,
            orig_sha256=orig_sha256,
            patched_sha256=patched_sha256,
            tx_id=nonce,
            tx_state_path=tx_state_path,
        )
        ssh_runner(
            remote_host,
            ssh_key,
            f"flock -w 30 {shlex.quote(lock_path)} bash -c {shlex.quote(apply_inner)}",
        )
        applied_to_remote = True
        try:
            if verifier is None or readiness_prober is not None:
                _wait_for_origin_catalog_ready(
                    base_url=base_url,
                    origin_ip=clean_origin_ip,
                    timeout_sec=reload_wait_timeout_sec,
                    poll_interval_sec=reload_poll_interval_sec,
                    sleep_fn=sleep_fn,
                    prober=readiness_prober,
                )
            summary = verify_fn(
                base_url=base_url,
                origin_ip=clean_origin_ip,
                legacy_items=legacy_manifest,
                strict_headers=True,
                check_all_icons=True,
                check_api_health=True,
                min_groups=min_groups,
                min_unique=min_unique,
            )
        except BaseException as exc:
            if applied_to_remote:
                rb_inner = _build_nginx_rollback_inner_bash(
                    snippet_path=snippet_path,
                    remote_tmp=remote_tmp,
                    backup_path=backup_path,
                    rollback_tmp=rollback_tmp,
                    orig_sha256=orig_sha256,
                    patched_sha256=patched_sha256,
                    tx_id=nonce,
                    tx_state_path=tx_state_path,
                )
                ssh_runner(
                    remote_host,
                    ssh_key,
                    f"flock -w 30 {shlex.quote(lock_path)} bash -c {shlex.quote(rb_inner)}",
                )
            raise RuntimeError(
                f"Nginx cutover or post-reload origin verification failed; rolled back from {backup_path}: {exc}"
            ) from exc
        commit_inner = _build_nginx_commit_inner_bash(
            tx_id=nonce,
            tx_state_path=tx_state_path,
            snippet_path=snippet_path,
            patched_sha256=patched_sha256,
        )
        try:
            ssh_runner(
                remote_host,
                ssh_key,
                f"flock -w 30 {shlex.quote(lock_path)} bash -c {shlex.quote(commit_inner)}",
            )
        except BaseException as commit_exc:
            raise RuntimeError(
                f"Nginx cutover passed verification but lost transaction ownership before commit ({nonce}); "
                f"not rolling back concurrent state: {commit_exc}"
            ) from commit_exc
        return summary
    finally:
        local_tmp.unlink(missing_ok=True)


class _OriginPinnedHTTPSConnection(http.client.HTTPSConnection):
    """Connects TCP directly to `origin_ip:port` while sending TLS SNI for `sni_host`."""

    def __init__(self, origin_ip: str, sni_host: str, port: int = 443, timeout: float = 20.0) -> None:
        super().__init__(sni_host, port=port, timeout=timeout, context=_build_ssl_context())
        self._origin_ip = origin_ip
        self._sni_host = sni_host

    def connect(self) -> None:
        raw_sock = socket.create_connection((self._origin_ip, self.port), self.timeout)
        self.sock = self._context.wrap_socket(raw_sock, server_hostname=self._sni_host)


def _probe_url(
    base_url: str,
    path_and_query: str,
    *,
    origin_ip: str | None = None,
    timeout: float = 20.0,
) -> tuple[int, dict[str, str], bytes]:
    parsed = urllib.parse.urlsplit(base_url)
    host_header = parsed.netloc
    hostname = parsed.hostname or ""
    port = parsed.port or (443 if parsed.scheme == "https" else 80)

    if origin_ip is not None:
        clean_origin_ip = _validate_origin_https_target(base_url, origin_ip)
        conn = _OriginPinnedHTTPSConnection(clean_origin_ip, hostname, port=port, timeout=timeout)
        try:
            conn.request(
                "GET",
                path_and_query,
                headers={"Host": host_header, "User-Agent": "wangjinghong-tokensig-verify/1.0"},
            )
            resp = conn.getresponse()
            headers = {k.lower(): v for k, v in resp.getheaders()}
            return resp.status, headers, resp.read()
        finally:
            conn.close()

    opener = _build_direct_opener(use_env_proxy=False)
    req = urllib.request.Request(
        f"{base_url.rstrip('/')}{path_and_query}",
        headers={"User-Agent": "wangjinghong-tokensig-verify/1.0"},
    )
    try:
        with opener.open(req, timeout=timeout) as resp:
            headers = {k.lower(): v for k, v in resp.headers.items()}
            return resp.status, headers, resp.read()
    except urllib.error.HTTPError as err:
        headers = {k.lower(): v for k, v in err.headers.items()}
        body = err.read() if err.fp else b""
        return err.code, headers, body


def verify_public_catalog(
    *,
    base_url: str = "https://www.wangjinghong.com",
    origin_ip: str | None = None,
    legacy_items: list[dict[str, str]] | None = None,
    strict_headers: bool = False,
    sample_per_group: int = 1,
    check_all_icons: bool = False,
    check_api_health: bool = False,
    verify_workers: int = 16,
    min_groups: int = 71,
    min_unique: int = 1397,
    expect_primary_mapped_count: int | None = None,
    expect_primary_app_id: str | None = None,
) -> dict[str, Any]:
    warnings: list[str] = []
    warn_lock = threading.Lock()
    status, headers, body = _probe_url(base_url, "/tokensig-icons/catalog.json", origin_ip=origin_ip)
    if status != 200:
        raise ValueError(f"GET /tokensig-icons/catalog.json returned HTTP {status}")
    cc = headers.get("cache-control", "")
    if "max-age=300" not in cc:
        if strict_headers or origin_ip:
            raise ValueError(f"catalog.json missing max-age=300 Cache-Control: {cc!r}")
        warnings.append(f"CDN catalog.json Cache-Control transitional value: {cc!r}")

    catalog = json.loads(body.decode("utf-8"))
    unique_in_catalog = validate_catalog_data(
        catalog,
        min_groups=min_groups,
        min_unique=min_unique,
        expect_primary_mapped_count=expect_primary_mapped_count,
        expect_primary_app_id=expect_primary_app_id,
    )
    groups = catalog["groups"]

    def _check_icon(k: str, expected_ext: str) -> None:
        st, hdrs, raw = _probe_url(base_url, f"/tokensig-icons/{k}.{expected_ext}", origin_ip=origin_ip)
        if st != 200:
            raise ValueError(f"Icon /tokensig-icons/{k}.{expected_ext} returned HTTP {st}")
        actual_ext = detect_image_ext(raw)
        if actual_ext != expected_ext:
            raise ValueError(f"Icon {k}.{expected_ext} magic mismatch: {actual_ext}")
        icc = hdrs.get("cache-control", "")
        if "immutable" not in icc or "31536000" not in icc:
            if strict_headers or origin_ip:
                raise ValueError(f"Icon {k}.{expected_ext} missing immutable Cache-Control: {icc!r}")
            with warn_lock:
                warnings.append(f"CDN icon {k}.{expected_ext} Cache-Control transitional: {icc!r}")

    checked_keys: set[str] = set()
    legacy_pairs: list[tuple[str, str]] = []
    legacy_gif_checked = 0
    for item in legacy_items or []:
        lk = item["k"]
        le = item["e"]
        if lk not in unique_in_catalog:
            raise ValueError(f"Legacy icon {lk} missing from public catalog.json")
        if unique_in_catalog[lk] != le:
            raise ValueError(
                f"Legacy icon {lk} extension mismatch vs public catalog.json: legacy={le!r} vs catalog={unique_in_catalog[lk]!r}"
            )
        legacy_pairs.append((lk, le))
        checked_keys.add(lk)
        if le == "gif":
            legacy_gif_checked += 1

    extra_pairs: list[tuple[str, str]] = []
    if check_all_icons:
        for k, ext in sorted(unique_in_catalog.items()):
            if k not in checked_keys:
                extra_pairs.append((k, ext))
                checked_keys.add(k)
    elif sample_per_group > 0:
        for g in groups:
            for item in g.get("images", [])[:sample_per_group]:
                k = item["k"]
                ext = str(item.get("e") or "png")
                if k not in checked_keys:
                    extra_pairs.append((k, ext))
                    checked_keys.add(k)

    all_to_probe = legacy_pairs + extra_pairs
    _run_bounded_fail_fast_pool(
        all_to_probe,
        lambda pair: _check_icon(pair[0], pair[1]),
        max_workers=max(1, verify_workers),
    )

    # Verify 404 response does NOT carry immutable / 1-year Cache-Control
    st_404, hdrs_404, _ = _probe_url(
        base_url,
        "/tokensig-icons/img_v3_nonexistent_404_cache_probe.png",
        origin_ip=origin_ip,
    )
    if st_404 != 404:
        raise ValueError(f"Expected 404 for nonexistent icon probe, got HTTP {st_404}")
    cc_404 = hdrs_404.get("cache-control", "")
    if "immutable" in cc_404 or "31536000" in cc_404:
        raise ValueError(f"404 response must NOT carry immutable long Cache-Control: {cc_404!r}")

    if check_api_health:
        st_api, _, raw_api = _probe_url(base_url, "/api/me/", origin_ip=origin_ip)
        if st_api != 200:
            raise ValueError(f"Expected 200 from /api/me/ health check, got HTTP {st_api}")
        parsed_api = json.loads(raw_api.decode("utf-8"))
        if not isinstance(parsed_api, dict):
            raise ValueError("Invalid non-object JSON from /api/me/")

    return {
        "groups": len(groups),
        "unique_icons": len(unique_in_catalog),
        "legacy_checked": len(legacy_pairs),
        "legacy_gif_checked": legacy_gif_checked,
        "sampled": len(extra_pairs),
        "total_icons_checked": len(all_to_probe),
        "all_icons_checked": check_all_icons,
        "not_found_cache_clean": True,
        "warnings": warnings,
    }


def _default_feishu_token_fetcher(app_id: str, app_secret: str) -> str:
    opener = _build_direct_opener(use_env_proxy=False)
    body = json.dumps({"app_id": app_id, "app_secret": app_secret}).encode("utf-8")
    req = urllib.request.Request(
        FEISHU_AUTH_URL,
        data=body,
        method="POST",
        headers={"Content-Type": "application/json; charset=utf-8"},
    )
    with opener.open(req, timeout=20.0) as resp:
        payload = json.loads(resp.read().decode("utf-8"))
    if payload.get("code") != 0 or not payload.get("tenant_access_token"):
        raise RuntimeError(f"Feishu tenant_access_token error: code={payload.get('code')} msg={payload.get('msg')}")
    return str(payload["tenant_access_token"])


def _default_feishu_image_uploader(token: str, icon_key: str, file_path: Path) -> tuple[int, dict[str, Any]]:
    boundary = f"----wjhTokensigBoundary{int(time.time() * 1000)}"
    ext = file_path.suffix.lstrip(".").lower()
    mime = "image/gif" if ext == "gif" else "image/png"
    file_bytes = file_path.read_bytes()
    parts = [
        f"--{boundary}\r\nContent-Disposition: form-data; name=\"image_type\"\r\n\r\nmessage\r\n".encode("utf-8"),
        (
            f"--{boundary}\r\n"
            f"Content-Disposition: form-data; name=\"image\"; filename=\"{icon_key}.{ext}\"\r\n"
            f"Content-Type: {mime}\r\n\r\n"
        ).encode("utf-8")
        + file_bytes
        + f"\r\n--{boundary}--\r\n".encode("utf-8"),
    ]
    body = b"".join(parts)
    opener = _build_direct_opener(use_env_proxy=False)
    req = urllib.request.Request(
        FEISHU_UPLOAD_URL,
        data=body,
        method="POST",
        headers={
            "Authorization": f"Bearer {token}",
            "Content-Type": f"multipart/form-data; boundary={boundary}",
        },
    )
    try:
        with opener.open(req, timeout=30.0) as resp:
            return resp.status, json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as err:
        raw = err.read().decode("utf-8", errors="replace") if err.fp else "{}"
        try:
            parsed = json.loads(raw)
        except ValueError:
            parsed = {"code": err.code, "msg": raw[:200]}
        return err.code, parsed


def _map_dict_has_populated_entries(raw_map: Mapping[str, Any]) -> bool:
    for raw_k, raw_v in raw_map.items():
        if not isinstance(raw_k, str):
            continue
        k = raw_k.strip()
        if not k or k.startswith("_") or not isinstance(raw_v, dict):
            continue
        for ek, ev in raw_v.items():
            if (
                isinstance(ek, str)
                and ek.strip()
                and isinstance(ev, str)
                and ICON_KEY_RE.fullmatch(ev.strip())
            ):
                return True
    return False


def _icon_map_populated_marker_for(remote_map_path: str) -> str:
    mp = Path(remote_map_path)
    marker_name = (
        ".tokensig-icon-map.populated"
        if mp.name == "tokensig-icon-map.json"
        else f".{mp.name}.populated"
    )
    return str(mp.parent / marker_name)


def _icon_map_lock_for(remote_map_path: str) -> str:
    mp = Path(remote_map_path)
    lock_name = (
        ".tokensig-icon-map.lock"
        if mp.name == "tokensig-icon-map.json"
        else f".{mp.name}.lock"
    )
    return str(mp.parent / lock_name)


def _fetch_remote_icon_map_snapshot(
    remote_host: str,
    ssh_key: str | None,
    remote_map_path: str,
    ssh_runner: Callable[[str, str | None, str], str],
) -> tuple[bool, str, dict[str, Any]]:
    marker_str = _icon_map_populated_marker_for(remote_map_path)
    probe_py = "\n".join(
        [
            "import hashlib, json, pathlib",
            f"p = pathlib.Path({remote_map_path!r})",
            f"marker = pathlib.Path({marker_str!r})",
            "exists = p.is_file()",
            "raw = p.read_bytes() if exists else b''",
            "parsed = json.loads(raw.decode('utf-8')) if exists else {}",
            "assert isinstance(parsed, dict), 'remote icon map must be a JSON object'",
            "has_baks = p.parent.is_dir() and any(p.parent.glob(p.name + '.bak-*'))",
            "pop_hist = bool(marker.exists() or marker.is_symlink() or has_baks)",
            "print(json.dumps({'exists': exists, 'sha256': hashlib.sha256(raw).hexdigest() if exists else '', 'map': parsed, 'populated_history': pop_hist}))",
        ]
    )
    raw_out = ssh_runner(remote_host, ssh_key, f"python3 -c {shlex.quote(probe_py)}").strip()
    try:
        payload = json.loads(raw_out)
    except ValueError as exc:
        raise RuntimeError(f"Failed to parse remote icon map snapshot from {remote_map_path}: {raw_out[:200]!r}") from exc
    if not isinstance(payload, dict) or not isinstance(payload.get("map"), dict):
        raise RuntimeError(f"Malformed remote icon map snapshot payload from {remote_map_path}")
    exists = bool(payload.get("exists"))
    sha256 = str(payload.get("sha256") or "")
    map_obj = dict(payload["map"])
    populated_history = bool(payload.get("populated_history", False))
    if populated_history and (not exists or not _map_dict_has_populated_entries(map_obj)):
        raise RuntimeError(
            f"Remote icon map {remote_map_path} is missing or empty despite prior populated history "
            f"({marker_str} or .bak-*); restore from backup before running upload-feishu"
        )
    return exists, sha256, map_obj


def _normalize_icon_map_structure(raw_map: Any) -> dict[str, Any]:
    """Validate and normalize top-level icon map keys (with collision detection), preserving app entry values verbatim."""
    if not isinstance(raw_map, dict):
        raise ValueError("Authoritative icon map root must be a JSON object")
    normalized: dict[str, Any] = {}
    seen_top_keys: set[str] = set()
    for raw_k, raw_v in raw_map.items():
        if not isinstance(raw_k, str) or not raw_k.strip():
            raise ValueError("Empty or non-string top-level key in authoritative icon map")
        k = raw_k.strip()
        if k in seen_top_keys:
            raise ValueError(f"Colliding top-level key after whitespace normalization in icon map: {raw_k!r}")
        seen_top_keys.add(k)
        if k == "_preset_keys":
            if not isinstance(raw_v, list):
                raise ValueError("Malformed non-list _preset_keys in authoritative icon map")
            normalized["_preset_keys"] = list(raw_v)
            continue
        if k.startswith("_"):
            normalized[k] = raw_v
            continue
        if not isinstance(raw_v, dict):
            raise ValueError(f"Malformed non-dict app mapping for {k!r} in authoritative icon map")
        seen_entries: set[str] = set()
        for ek in raw_v:
            if not isinstance(ek, str) or not ek.strip():
                raise ValueError(f"Empty or non-string entry key under app {k!r}")
            cek = ek.strip()
            if cek in seen_entries:
                raise ValueError(f"Colliding icon key after whitespace normalization under app {k!r}: {ek!r}")
            seen_entries.add(cek)
        normalized[k] = dict(raw_v)
    return normalized


def _build_authoritative_icon_map(
    authoritative_base: dict[str, Any],
    *,
    target_app_id: str,
    pending_uploaded: dict[str, str],
) -> dict[str, Any]:
    """Build icon map strictly from `authoritative_base`, adding/repairing `pending_uploaded` keys on `target_app_id`."""
    clean_target = target_app_id.strip()
    if not clean_target:
        raise ValueError("target_app_id must not be empty")
    result = _normalize_icon_map_structure(authoritative_base)
    raw_target = result.get(clean_target) or {}
    target_dict: dict[str, Any] = {
        ek.strip(): (ev.strip() if isinstance(ev, str) else ev)
        for ek, ev in raw_target.items()
    }
    for ik, iv in pending_uploaded.items():
        if (
            isinstance(ik, str)
            and ik.strip()
            and isinstance(iv, str)
            and ICON_KEY_RE.fullmatch(iv.strip())
        ):
            cik = ik.strip()
            civ = iv.strip()
            cur_val = target_dict.get(cik)
            cur_valid = isinstance(cur_val, str) and bool(ICON_KEY_RE.fullmatch(cur_val.strip()))
            if not cur_valid:
                target_dict[cik] = civ
    result[clean_target] = dict(sorted(target_dict.items()))
    return result


def _build_remote_map_cas_py(
    *,
    remote_map_path: str,
    remote_tmp: str,
    latest_exists: bool,
    latest_sha: str,
    candidate_sha256: str,
) -> str:
    marker_str = _icon_map_populated_marker_for(remote_map_path)
    return "\n".join(
        [
            "import hashlib, json, pathlib, re, sys",
            "_KEY_RE = re.compile(r'^img_[A-Za-z0-9_-]{8,100}$')",
            f"p = pathlib.Path({remote_map_path!r})",
            f"marker = pathlib.Path({marker_str!r})",
            f"cand = pathlib.Path({remote_tmp!r})",
            f"exp_exists = {latest_exists!r}",
            f"exp_sha = {latest_sha!r}",
            f"exp_cand_sha = {candidate_sha256!r}",
            "if not cand.is_file() or hashlib.sha256(cand.read_bytes()).hexdigest() != exp_cand_sha:",
            "    sys.exit(43)",
            "cur_exists = p.is_file()",
            "cur_bytes = p.read_bytes() if cur_exists else b''",
            "cur_sha = hashlib.sha256(cur_bytes).hexdigest() if cur_exists else ''",
            "if cur_exists != exp_exists or cur_sha != exp_sha:",
            "    sys.exit(42)",
            "has_baks = p.parent.is_dir() and any(p.parent.glob(p.name + '.bak-*'))",
            "if marker.exists() or marker.is_symlink() or has_baks:",
            "    if not cur_exists:",
            "        sys.exit(49)",
            "    cur_obj = json.loads(cur_bytes.decode('utf-8'))",
            "    has_entries = isinstance(cur_obj, dict) and any(",
            "        isinstance(k, str) and k.strip() and not k.strip().startswith('_') and isinstance(v, dict)",
            "        and any(isinstance(ek, str) and ek.strip() and isinstance(ev, str) and _KEY_RE.fullmatch(ev.strip()) for ek, ev in v.items())",
            "        for k, v in cur_obj.items()",
            "    )",
            "    if not has_entries:",
            "        sys.exit(49)",
            "sys.exit(0)",
        ]
    )


def _build_remote_map_swap_inner_bash(
    *,
    remote_map_path: str,
    remote_tmp: str,
    remote_bak: str,
    clean_app: str,
    latest_exists: bool,
    latest_sha: str,
    candidate_sha256: str,
    verify_cmd: str,
    chown_cmd: str | None = None,
    reader_check_cmd: str | None = None,
    cp_cmd: str = "cp -p",
) -> str:
    cas_py = _build_remote_map_cas_py(
        remote_map_path=remote_map_path,
        remote_tmp=remote_tmp,
        latest_exists=latest_exists,
        latest_sha=latest_sha,
        candidate_sha256=candidate_sha256,
    )
    bak_verify_py = "\n".join(
        [
            "import hashlib, pathlib, sys",
            f"bak = pathlib.Path({remote_bak!r})",
            f"exp_sha = {latest_sha!r}",
            "if not bak.is_file() or hashlib.sha256(bak.read_bytes()).hexdigest() != exp_sha:",
            "    sys.exit(44)",
            "sys.exit(0)",
        ]
    )
    eff_chown = chown_cmd if chown_cmd is not None else f"chown root:root {shlex.quote(remote_tmp)}"
    read_py = "\n".join(
        [
            "import json, pathlib",
            f"d = json.loads(pathlib.Path({remote_tmp!r}).read_text(encoding='utf-8'))",
            f"assert isinstance(d.get({clean_app!r}), dict)",
        ]
    )
    eff_reader = (
        reader_check_cmd
        if reader_check_cmd is not None
        else f"runuser -u www-data -- python3 -c {shlex.quote(read_py)}"
    )
    lines = [
        "set -e",
        "rc=0",
        f"python3 -c {shlex.quote(cas_py)} || rc=$?",
        'if [ "$rc" -ne 0 ]; then',
        f"  rm -f {shlex.quote(remote_tmp)}",
        '  echo "CAS_OR_CANDIDATE_MISMATCH:$rc" >&2',
        '  exit "$rc"',
        "fi",
        f"if ! ( {eff_chown} && chmod 0644 {shlex.quote(remote_tmp)} && {eff_reader} ); then",
        f"  rm -f {shlex.quote(remote_tmp)}",
        "  exit 1",
        "fi",
    ]
    if latest_exists:
        lines.extend(
            [
                f"if ! ( {cp_cmd} {shlex.quote(remote_map_path)} {shlex.quote(remote_bak)} && python3 -c {shlex.quote(bak_verify_py)} ); then",
                f"  rm -f {shlex.quote(remote_tmp)} {shlex.quote(remote_bak)}",
                '  echo "BACKUP_COPY_FAILED" >&2',
                "  exit 1",
                "fi",
            ]
        )
    marker_str = _icon_map_populated_marker_for(remote_map_path)
    post_verify_backup_py = "\n".join(
        [
            "import hashlib, json, os, pathlib, re, shutil, sys",
            "_KEY_RE = re.compile(r'^img_[A-Za-z0-9_-]{8,100}$')",
            f"p = pathlib.Path({remote_map_path!r})",
            f"pre_bak = pathlib.Path({remote_bak!r})",
            f"exp_cand = {candidate_sha256!r}",
            "raw = p.read_bytes()",
            "if hashlib.sha256(raw).hexdigest() != exp_cand:",
            "    sys.exit(43)",
            "if pre_bak.is_file():",
            "    try:",
            "        pre_obj = json.loads(pre_bak.read_text(encoding='utf-8'))",
            "        pre_has = isinstance(pre_obj, dict) and any(",
            "            isinstance(k, str) and k.strip() and not k.strip().startswith('_') and isinstance(v, dict)",
            "            and any(isinstance(ek, str) and ek.strip() and isinstance(ev, str) and _KEY_RE.fullmatch(ev.strip()) for ek, ev in v.items())",
            "            for k, v in pre_obj.items()",
            "        )",
            "    except Exception:",
            "        pre_has = False",
            "    if not pre_has:",
            "        pre_bak.unlink(missing_ok=True)",
            "ver_bak = pathlib.Path(str(pre_bak) + '-verified') if str(pre_bak).startswith(str(p) + '.bak-') else p.parent / (p.name + '.bak-verified')",
            "ver_tmp = ver_bak.parent / ('.' + ver_bak.name + '.tmp')",
            "shutil.copyfile(p, ver_tmp)",
            "os.chmod(ver_tmp, 0o644)",
            "os.replace(ver_tmp, ver_bak)",
            "if p.parent.is_dir():",
            "    baks = sorted(p.parent.glob(p.name + '.bak-*'), key=lambda b: b.stat().st_mtime_ns, reverse=True)",
            "    for old_b in baks[3:]:",
            "        old_b.unlink(missing_ok=True)",
        ]
    )
    lines.extend(
        [
            f"if ! mv -f {shlex.quote(remote_tmp)} {shlex.quote(remote_map_path)}; then",
            f"  rm -f {shlex.quote(remote_tmp)} {shlex.quote(remote_bak)}",
            "  exit 1",
            "fi",
            f"if ! ( {verify_cmd} ); then",
            (
                f"  mv -f {shlex.quote(remote_bak)} {shlex.quote(remote_map_path)}"
                if latest_exists
                else f"  rm -f {shlex.quote(remote_map_path)}"
            ),
            "  exit 1",
            "fi",
            f"python3 -c {shlex.quote(post_verify_backup_py)}",
            f"marker={shlex.quote(marker_str)}",
            'printf \'1\\n\' > "$marker.tmp.$$" && chmod 0644 "$marker.tmp.$$" && mv -f "$marker.tmp.$$" "$marker"',
        ]
    )
    return "\n".join(lines)


def _load_pending_checkpoint(
    ckpt_path: Path,
    *,
    expected_app_id: str | None = None,
    expected_catalog_keys_sha256: str | None = None,
    allowed_keys: set[str] | frozenset[str] | None = None,
) -> dict[str, str]:
    if not ckpt_path.is_file():
        return {}
    raw = json.loads(ckpt_path.read_text(encoding="utf-8"))
    if isinstance(raw, dict) and "pending_uploaded" in raw:
        ckpt_app = raw.get("app_id")
        if expected_app_id and ckpt_app is not None:
            if not isinstance(ckpt_app, str) or ckpt_app.strip() != expected_app_id.strip():
                raise ValueError(
                    f"Checkpoint {ckpt_path} app_id {ckpt_app!r} != target app_id {expected_app_id!r}"
                )
        ckpt_cat_sha = raw.get("catalog_keys_sha256")
        if (
            expected_catalog_keys_sha256
            and ckpt_cat_sha is not None
            and (not isinstance(ckpt_cat_sha, str) or not re.fullmatch(r"[0-9a-f]{64}", ckpt_cat_sha.strip()))
        ):
            raise ValueError(f"Checkpoint {ckpt_path} has malformed catalog_keys_sha256: {ckpt_cat_sha!r}")
        source = raw.get("pending_uploaded")
    else:
        source = raw
    out: dict[str, str] = {}
    if isinstance(source, dict):
        for k, v in source.items():
            if isinstance(k, str) and k.strip() and isinstance(v, str) and ICON_KEY_RE.fullmatch(v.strip()):
                ck = k.strip()
                if allowed_keys is not None and ck not in allowed_keys:
                    continue
                out[ck] = v.strip()
    return out


def _build_systemd_run_django_verify_cmd(
    *,
    verify_py: str,
    service_user: str = "www-data",
    service_group: str = "www-data",
    app_root: str = "/opt/wangjinghong",
    var_dir: str = "/var/lib/wangjinghong",
    env_file: str = "/etc/wangjinghong/server.env",
) -> str:
    """Build shell-safe `systemd-run` command matching `wangjinghong-api.service` without shell-sourcing `server.env`."""
    argv = [
        "systemd-run",
        "--wait",
        "--pipe",
        "--collect",
        "--description=wangjinghong-tokensig-map-verify",
        f"--property=User={service_user}",
        f"--property=Group={service_group}",
        f"--property=WorkingDirectory={app_root.rstrip('/')}/current/server",
        "--property=Environment=DJANGO_DOTENV_PATH=/dev/null",
        "--property=Environment=DJANGO_DEBUG=false",
        f"--property=Environment=WANGJINGHONG_MAINTENANCE_FILE={app_root.rstrip('/')}/shared/.maintenance",
        f"--property=Environment=SQLITE_PATH={var_dir.rstrip('/')}/db.sqlite3",
        f"--property=Environment=DJANGO_CACHE_PATH={var_dir.rstrip('/')}/cache",
        f"--property=Environment=EMAIL_FILE_PATH={var_dir.rstrip('/')}/mail",
        f"--property=EnvironmentFile={env_file}",
        "--property=UMask=0027",
        "--property=NoNewPrivileges=true",
        "--property=PrivateTmp=true",
        "--",
        f"{app_root.rstrip('/')}/shared/venv/bin/python",
        "-c",
        verify_py,
    ]
    return " ".join(shlex.quote(arg) for arg in argv)


def upload_missing_icons_to_feishu(
    *,
    out_dir: Path,
    checkpoint_dir: Path,
    map_file: Path,
    app_id: str,
    app_secret: str,
    concurrency: int = 2,
    interval_sec: float = 0.25,
    checkpoint_every: int = 20,
    max_attempts: int = 5,
    sleep_fn: Callable[[float], None] = time.sleep,
    token_fetcher: Callable[[str, str], str] = _default_feishu_token_fetcher,
    image_uploader: Callable[[str, str, Path], tuple[int, dict[str, Any]]] = _default_feishu_image_uploader,
    remote_host: str | None = None,
    ssh_key: str | None = None,
    remote_map_path: str | None = None,
    reader_user: str = "www-data",
    refresh_catalog_presets_file: Path | None = None,
    refresh_catalog_lock_file: Path | None = None,
    refresh_catalog_preset_keys_file: Path | None = None,
    refresh_catalog_legacy_manifest: Path | None = None,
    refresh_min_groups: int = 71,
    refresh_min_unique: int = 1397,
    remote_icons_dir: str = "/var/www/wangjinghong-icons",
    allow_replace_primary_app: bool = False,
    map_lock_path: str | None = None,
    ssh_runner: Callable[[str, str | None, str], str] = _default_ssh_runner,
    scp_writer: Callable[[Path, str, str | None, str], None] = _default_scp_writer,
    cmd_runner: Callable[..., Any] = subprocess.run,
) -> dict[str, Any]:
    clean_app = app_id.strip()
    if not clean_app or not app_secret.strip():
        raise ValueError("Both FEISHU_APP_ID and FEISHU_APP_SECRET are required")
    if refresh_catalog_presets_file is not None and remote_host and not (remote_map_path and remote_map_path.strip()):
        raise ValueError(
            "Refreshing remote catalog requires remote_map_path (--remote-map) so remote Django icon map is updated first"
        )

    is_remote_mode = bool(remote_host and remote_map_path)
    preset_keys_path = (
        refresh_catalog_preset_keys_file
        or Path(__file__).resolve().parent.parent / "server" / "tokensig" / "preset_icon_keys.json"
    )
    preflight_catalog_tmp: Path | None = None
    preflight_catalog_obj: dict[str, Any] | None = None
    try:
        if refresh_catalog_presets_file is not None:
            if is_remote_mode and not allow_replace_primary_app:
                assert remote_host is not None
                remote_cat_path = f"{remote_icons_dir.rstrip('/')}/catalog.json"
                probe_cat_py = "\n".join(
                    [
                        "import json, pathlib",
                        f"p = pathlib.Path({remote_cat_path!r})",
                        "if p.is_file():",
                        "    try:",
                        "        d = json.loads(p.read_text(encoding='utf-8'))",
                        "    except Exception:",
                        "        d = None",
                        "    app = str(d.get('primaryAppId') or '').strip() if isinstance(d, dict) else ''",
                        "    if app:",
                        "        print('PRIMARY_APP:' + app)",
                    ]
                )
                probe_cat_out = ssh_runner(
                    remote_host, ssh_key, f"python3 -c {shlex.quote(probe_cat_py)}"
                ).strip()
                if probe_cat_out.startswith("PRIMARY_APP:"):
                    existing_primary = probe_cat_out.split("PRIMARY_APP:", 1)[1].strip()
                    if existing_primary and existing_primary != clean_app:
                        raise ValueError(
                            f"Remote catalog.json is bound to primaryAppId {existing_primary!r}; "
                            f"refusing to overwrite with {clean_app!r} without --replace-primary-app"
                        )
            with tempfile.NamedTemporaryFile("wb", suffix=".preflight.catalog.json", delete=False) as ptf:
                preflight_catalog_tmp = Path(ptf.name)
            preflight_catalog_obj = build_catalog(
                out_dir=out_dir,
                catalog_out_file=preflight_catalog_tmp,
                presets_file=refresh_catalog_presets_file,
                lock_file=refresh_catalog_lock_file,
                preset_keys_file=preset_keys_path,
                legacy_manifest_file=refresh_catalog_legacy_manifest,
                min_groups=refresh_min_groups,
                min_unique=refresh_min_unique,
            )
            icon_files = collect_whitelisted_public_files(
                out_dir,
                catalog_data=preflight_catalog_obj,
                min_groups=refresh_min_groups,
                min_unique=refresh_min_unique,
            )
        else:
            icon_files = collect_whitelisted_public_files(out_dir)
    finally:
        if preflight_catalog_tmp is not None:
            preflight_catalog_tmp.unlink(missing_ok=True)

    file_by_key = {p.stem: p for p in icon_files}
    allowed_catalog_keys = frozenset(file_by_key)
    catalog_keys_sha256 = hashlib.sha256(
        "\n".join(sorted(allowed_catalog_keys)).encode("utf-8")
    ).hexdigest()

    local_initial_map: dict[str, Any] = {}
    if not is_remote_mode and map_file.is_file():
        local_initial_map = _normalize_icon_map_structure(
            json.loads(map_file.read_text(encoding="utf-8"))
        )

    remote_initial_exists = False
    remote_initial_map: dict[str, Any] = {}
    if is_remote_mode:
        assert remote_host is not None and remote_map_path is not None
        remote_initial_exists, _, raw_remote_initial = _fetch_remote_icon_map_snapshot(
            remote_host, ssh_key, remote_map_path, ssh_runner
        )
        remote_initial_map = _normalize_icon_map_structure(raw_remote_initial)

    checkpoint_dir.mkdir(parents=True, exist_ok=True)
    ckpt_path = checkpoint_dir / f"feishu-upload-{clean_app}.checkpoint.json"
    pending_uploaded: dict[str, str] = _load_pending_checkpoint(
        ckpt_path,
        expected_app_id=clean_app,
        expected_catalog_keys_sha256=catalog_keys_sha256,
        allowed_keys=allowed_catalog_keys,
    )

    # In remote mode, use live remote_initial_map (NOT stale local_initial_map!) as authoritative base
    base_for_diff = remote_initial_map if is_remote_mode else local_initial_map
    known_app_keys: dict[str, str] = {}
    raw_base_app = base_for_diff.get(clean_app)
    if isinstance(raw_base_app, dict):
        for k, v in raw_base_app.items():
            if isinstance(k, str) and k.strip() and isinstance(v, str) and ICON_KEY_RE.fullmatch(v.strip()):
                known_app_keys[k.strip()] = v.strip()
    # Prune any checkpoint entries already present in authoritative base so concurrent remote deletions are never resurrected
    for k in list(pending_uploaded):
        if k in known_app_keys:
            del pending_uploaded[k]
    for k, v in pending_uploaded.items():
        known_app_keys[k] = v

    todo_keys = [k for k in sorted(file_by_key) if k not in known_app_keys]

    token_lock = threading.Lock()
    state = {"token": token_fetcher(clean_app, app_secret) if todo_keys else ""}
    rate_lock = threading.Lock()
    next_slot = {"t": 0.0}
    stop_event = threading.Event()

    def _throttle() -> None:
        if interval_sec <= 0:
            return
        with rate_lock:
            now = time.monotonic()
            wait = max(0.0, next_slot["t"] - now)
            next_slot["t"] = max(now, next_slot["t"]) + interval_sec
        if wait > 0:
            sleep_fn(wait)

    def _refresh_token(failed_tok: str) -> str:
        with token_lock:
            if state["token"] == failed_tok:
                state["token"] = token_fetcher(clean_app, app_secret)
            return state["token"]

    def _upload_one(icon_k: str) -> tuple[str, str]:
        fpath = file_by_key[icon_k]
        for attempt in range(max_attempts):
            if stop_event.is_set():
                raise RuntimeError("Upload stopped due to earlier failure")
            _throttle()
            if stop_event.is_set():
                raise RuntimeError("Upload stopped due to earlier failure")
            tok = state["token"]
            status, payload = image_uploader(tok, icon_k, fpath)
            code = payload.get("code")
            if status == 200 and code == 0:
                new_key = str((payload.get("data") or {}).get("image_key") or "").strip()
                validate_icon_key(new_key)
                return icon_k, new_key
            if code in TOKEN_EXPIRED_CODES:
                _refresh_token(tok)
                continue
            if status == 429 or code in RATE_LIMIT_CODES or status >= 500:
                if stop_event.is_set():
                    raise RuntimeError("Upload stopped due to earlier failure")
                sleep_fn(min(30.0, 1.0 * (2**attempt)))
                continue
            raise RuntimeError(
                f"Feishu image upload rejected for {icon_k}: HTTP {status} code={code} msg={payload.get('msg')}"
            )
        raise RuntimeError(f"Exhausted {max_attempts} upload attempts for {icon_k}")

    def _flush_progress() -> dict[str, Any]:
        atomic_write_json(
            ckpt_path,
            {
                "app_id": clean_app,
                "catalog_keys_sha256": catalog_keys_sha256,
                "pending_uploaded": dict(sorted(pending_uploaded.items())),
            },
        )
        merged = _build_authoritative_icon_map(
            base_for_diff,
            target_app_id=clean_app,
            pending_uploaded=pending_uploaded,
        )
        if not is_remote_mode:
            atomic_write_json(map_file, merged)
        return merged

    if todo_keys:
        max_workers = max(1, concurrency)
        todo_iter = iter(todo_keys)
        completed_since_flush = 0
        with concurrent.futures.ThreadPoolExecutor(max_workers=max_workers) as pool:
            in_flight: dict[concurrent.futures.Future[tuple[str, str]], str] = {}
            for _ in range(max_workers):
                nxt = next(todo_iter, None)
                if nxt is None:
                    break
                in_flight[pool.submit(_upload_one, nxt)] = nxt

            while in_flight:
                done, _ = concurrent.futures.wait(
                    in_flight.keys(), return_when=concurrent.futures.FIRST_COMPLETED
                )
                first_exc: BaseException | None = None
                for fut in done:
                    in_flight.pop(fut, None)
                    exc = fut.exception()
                    if exc is None:
                        icon_k, owned_key = fut.result()
                        pending_uploaded[icon_k] = owned_key
                        completed_since_flush += 1
                    elif first_exc is None:
                        first_exc = exc
                        stop_event.set()

                if first_exc is not None:
                    if in_flight:
                        rem_done, _ = concurrent.futures.wait(in_flight.keys())
                        for rfut in rem_done:
                            if rfut.exception() is None:
                                rk, rown = rfut.result()
                                pending_uploaded[rk] = rown
                        in_flight.clear()
                    _flush_progress()
                    raise first_exc

                if completed_since_flush >= max(1, checkpoint_every):
                    _flush_progress()
                    completed_since_flush = 0

                while len(in_flight) < max_workers:
                    nxt = next(todo_iter, None)
                    if nxt is None:
                        break
                    in_flight[pool.submit(_upload_one, nxt)] = nxt

    full_map = _flush_progress()
    candidate_bytes: bytes | None = None

    if is_remote_mode:
        assert remote_host is not None and remote_map_path is not None
        # Re-read live remote map immediately before swap: latest_remote_map is the SOLE baseline
        # for non-target apps, _preset_keys, and administrative deletions!
        latest_exists, latest_sha, raw_latest_remote = _fetch_remote_icon_map_snapshot(
            remote_host, ssh_key, remote_map_path, ssh_runner
        )
        latest_remote_map = _normalize_icon_map_structure(raw_latest_remote)
        if remote_initial_exists and not latest_exists:
            raise RuntimeError(
                f"Remote icon map {remote_map_path} disappeared during upload; aborting publish to prevent data loss"
            )
        if clean_app in remote_initial_map and clean_app not in latest_remote_map:
            raise RuntimeError(
                f"Target app {clean_app!r} was concurrently removed from remote {remote_map_path}; aborting publish"
            )
        if _map_dict_has_populated_entries(remote_initial_map) and not _map_dict_has_populated_entries(
            latest_remote_map
        ):
            raise RuntimeError(
                f"Remote icon map {remote_map_path} became empty during upload despite prior populated entries; aborting publish"
            )
        full_map = _build_authoritative_icon_map(
            latest_remote_map,
            target_app_id=clean_app,
            pending_uploaded=pending_uploaded,
        )
        # Verify locally before serialization that every newly uploaded entry is present & valid in full_map[clean_app],
        # keeping remote SSH/Python argv O(1) fixed-size (<< Linux 131 KiB MAX_ARG_STRLEN even for 1,397+ icons!).
        final_target_entries = full_map.get(clean_app) or {}
        for pk, pv in pending_uploaded.items():
            actual_pv = final_target_entries.get(pk)
            if not isinstance(actual_pv, str) or not ICON_KEY_RE.fullmatch(actual_pv.strip()):
                raise RuntimeError(f"Candidate map missing valid value for newly uploaded key {pk}: {actual_pv!r}")
        expected_valid_count = sum(
            1 for v in final_target_entries.values() if isinstance(v, str) and ICON_KEY_RE.fullmatch(v.strip())
        )

        # Serialize immutable candidate bytes ONCE in memory and upload from a private temp file
        # so concurrent processes sharing `map_file` can never tamper with the SCP payload or SHA!
        candidate_bytes = (json.dumps(full_map, ensure_ascii=False, indent=2) + "\n").encode("utf-8")
        candidate_sha256 = hashlib.sha256(candidate_bytes).hexdigest()

        nonce = _make_unique_nonce()
        remote_tmp = f"{remote_map_path}.tmp-{nonce}"
        remote_bak = f"{remote_map_path}.bak-{nonce}"

        with tempfile.NamedTemporaryFile("wb", suffix=".iconmap.json", delete=False) as tf:
            cand_local_tmp = Path(tf.name)
            tf.write(candidate_bytes)
        cand_catalog_tmp: Path | None = None
        try:
            scp_writer(cand_local_tmp, remote_host, ssh_key, remote_tmp)

            verify_py = "\n".join(
                [
                    "import hashlib, json, os, pathlib, re, django",
                    "os.environ.setdefault('DJANGO_SETTINGS_MODULE', 'config.settings')",
                    "django.setup()",
                    "from tokensig.services import ICON_KEY_RE, resolve_feishu_image_key",
                    f"raw_bytes = pathlib.Path({remote_map_path!r}).read_bytes()",
                    f"assert hashlib.sha256(raw_bytes).hexdigest() == {candidate_sha256!r}, 'Swapped map SHA-256 mismatch'",
                    "disk = json.loads(raw_bytes.decode('utf-8'))",
                    f"app_entries = disk.get({clean_app!r})",
                    "assert isinstance(app_entries, dict), 'Missing target app dict after swap'",
                    "valid_items = [(k, v.strip()) for k, v in app_entries.items() if isinstance(v, str) and ICON_KEY_RE.fullmatch(v.strip())]",
                    f"assert len(valid_items) == {expected_valid_count}, f'Valid item count mismatch: {{len(valid_items)}} != {expected_valid_count}'",
                    f"bad = [k for k, v in valid_items if resolve_feishu_image_key(k, app_id={clean_app!r}) != v]",
                    "assert not bad, f'Unresolved or mismatched keys after swap: {bad[:5]}'",
                ]
            )
            systemd_verify_cmd = _build_systemd_run_django_verify_cmd(
                verify_py=verify_py,
                service_user=reader_user,
                service_group=reader_user,
            )
            read_py = "\n".join(
                [
                    "import json, pathlib",
                    f"d = json.loads(pathlib.Path({remote_tmp!r}).read_text(encoding='utf-8'))",
                    f"assert isinstance(d.get({clean_app!r}), dict)",
                ]
            )
            locked_inner = _build_remote_map_swap_inner_bash(
                remote_map_path=remote_map_path,
                remote_tmp=remote_tmp,
                remote_bak=remote_bak,
                clean_app=clean_app,
                latest_exists=latest_exists,
                latest_sha=latest_sha,
                candidate_sha256=candidate_sha256,
                verify_cmd=systemd_verify_cmd,
                reader_check_cmd=f"runuser -u {shlex.quote(reader_user)} -- python3 -c {shlex.quote(read_py)}",
            )
            eff_map_lock_path = map_lock_path or _icon_map_lock_for(remote_map_path)
            remote_script = (
                f"flock -w 30 {shlex.quote(eff_map_lock_path)} bash -c {shlex.quote(locked_inner)}"
            )
            ssh_runner(remote_host, ssh_key, remote_script)
            # Clear pending checkpoint once published to remote and refresh local snapshot file!
            ckpt_path.unlink(missing_ok=True)
            atomic_write_bytes(map_file, candidate_bytes)

            if refresh_catalog_presets_file is not None:
                assert preflight_catalog_obj is not None
                enriched_catalog = _attach_primary_app_mapping_to_catalog(
                    preflight_catalog_obj,
                    icon_map_bytes=candidate_bytes,
                    primary_app_id=clean_app,
                )
                with tempfile.NamedTemporaryFile("wb", suffix=".catalog.json", delete=False) as ctf:
                    cand_catalog_tmp = Path(ctf.name)
                atomic_write_json(cand_catalog_tmp, enriched_catalog)
                atomic_write_json(out_dir / "catalog.json", enriched_catalog)
                rsync_to_ecs(
                    out_dir=out_dir,
                    preset_keys_file=preset_keys_path,
                    remote_host=remote_host,
                    ssh_key=ssh_key,
                    remote_dir=remote_icons_dir,
                    reader_user=reader_user,
                    min_groups=refresh_min_groups,
                    min_unique=refresh_min_unique,
                    catalog_file_override=cand_catalog_tmp,
                    expected_remote_map_path=remote_map_path,
                    expected_remote_map_sha256=candidate_sha256,
                    allow_replace_primary_app=allow_replace_primary_app,
                    lock_path=eff_map_lock_path,
                    ssh_runner=ssh_runner,
                    cmd_runner=cmd_runner,
                )
        finally:
            cand_local_tmp.unlink(missing_ok=True)
            if cand_catalog_tmp is not None:
                cand_catalog_tmp.unlink(missing_ok=True)
    else:
        if refresh_catalog_presets_file is not None:
            assert preflight_catalog_obj is not None
            enriched_local_catalog = _attach_primary_app_mapping_to_catalog(
                preflight_catalog_obj,
                icon_map_bytes=map_file.read_bytes(),
                primary_app_id=clean_app,
            )
            atomic_write_json(out_dir / "catalog.json", enriched_local_catalog)
        # Clear pending checkpoint once local map_file (and optional local catalog) is committed!
        ckpt_path.unlink(missing_ok=True)

    return full_map


def _build_arg_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(description="tokenSig icon catalog & Feishu mapping sync tool")
    sub = p.add_subparsers(dest="cmd", required=True)

    p_exp = sub.add_parser("export-legacy-manifest")
    p_exp.add_argument("--seed-dir", type=Path, required=True)
    p_exp.add_argument("--out-file", type=Path, required=True)

    p_cat = sub.add_parser("build-catalog")
    p_cat.add_argument("--out-dir", type=Path, required=True)
    p_cat.add_argument("--presets-url", default=DEFAULT_PRESETS_URL)
    p_cat.add_argument("--presets-file", type=Path)
    p_cat.add_argument("--write-presets-file", type=Path)
    p_cat.add_argument("--seed-dir", type=Path)
    p_cat.add_argument("--legacy-manifest", type=Path)
    p_cat.add_argument("--preset-keys-file", type=Path)
    p_cat.add_argument("--write-preset-keys", action="store_true")
    p_cat.add_argument("--lock-file", type=Path)
    p_cat.add_argument("--write-lock-file", action="store_true")
    p_cat.add_argument("--icon-map-file", type=Path)
    p_cat.add_argument("--primary-app-id", default="")
    p_cat.add_argument("--allow-missing-primary-app", action="store_true")
    p_cat.add_argument("--min-groups", type=int, default=71)
    p_cat.add_argument("--min-unique", type=int, default=1397)
    p_cat.add_argument("--download-workers", type=int, default=8)
    p_cat.add_argument("--use-env-proxy", action="store_true")

    p_rs = sub.add_parser("rsync-ecs")
    p_rs.add_argument("--out-dir", type=Path, required=True)
    p_rs.add_argument(
        "--preset-keys-file",
        type=Path,
        default=Path(__file__).resolve().parent.parent / "server" / "tokensig" / "preset_icon_keys.json",
    )
    p_rs.add_argument("--remote-host", default="")
    p_rs.add_argument("--ssh-key", default=os.environ.get("DEPLOY_KEY", ""))
    p_rs.add_argument("--remote-dir", default="/var/www/wangjinghong-icons")
    p_rs.add_argument("--remote-map", default="/opt/wangjinghong/shared/tokensig-icon-map.json")
    p_rs.add_argument("--min-groups", type=int, default=71)
    p_rs.add_argument("--min-unique", type=int, default=1397)
    p_rs.add_argument("--replace-primary-app", action="store_true")

    p_ng = sub.add_parser("patch-nginx-snippet")
    p_ng.add_argument("--remote-host", default="")
    p_ng.add_argument("--ssh-key", default=os.environ.get("DEPLOY_KEY", ""))
    p_ng.add_argument("--origin-ip", required=True)
    p_ng.add_argument("--legacy-manifest", type=Path, required=True)
    p_ng.add_argument("--snippet-path", default="/etc/nginx/snippets/wangjinghong-api.conf")
    p_ng.add_argument("--backup-dir", default="/opt/wangjinghong/shared")
    p_ng.add_argument("--base-url", default="https://www.wangjinghong.com")

    p_vp = sub.add_parser("verify-public")
    p_vp.add_argument("--base-url", default="https://www.wangjinghong.com")
    p_vp.add_argument("--origin-ip", default=None)
    p_vp.add_argument("--legacy-manifest", type=Path)
    p_vp.add_argument("--sample-per-group", type=int, default=1)
    p_vp.add_argument("--all-icons", action="store_true")
    p_vp.add_argument("--check-api-health", action="store_true")
    p_vp.add_argument("--min-groups", type=int, default=71)
    p_vp.add_argument("--min-unique", type=int, default=1397)
    p_vp.add_argument("--expect-primary-mapped-count", type=int)
    p_vp.add_argument("--expect-primary-app-id", default="")

    p_up = sub.add_parser("upload-feishu")
    p_up.add_argument("--out-dir", type=Path, required=True)
    p_up.add_argument("--checkpoint-dir", type=Path, required=True)
    p_up.add_argument("--map-file", type=Path, required=True)
    p_up.add_argument("--concurrency", type=int, default=2)
    p_up.add_argument("--interval-sec", type=float, default=0.25)
    p_up.add_argument("--checkpoint-every", type=int, default=20)
    p_up.add_argument("--remote-host", default="")
    p_up.add_argument("--ssh-key", default=os.environ.get("DEPLOY_KEY", ""))
    p_up.add_argument("--remote-map", default="")
    p_up.add_argument("--refresh-remote-catalog", action="store_true")
    p_up.add_argument("--replace-primary-app", action="store_true")
    p_up.add_argument(
        "--presets-file",
        type=Path,
        default=Path.home() / ".cache" / "wangjinghong-tokensig-meta" / "presets-raw.json",
    )
    p_up.add_argument(
        "--lock-file",
        type=Path,
        default=Path(__file__).resolve().parent / "tokensig_catalog_lock.json",
    )
    p_up.add_argument(
        "--preset-keys-file",
        type=Path,
        default=Path(__file__).resolve().parent.parent / "server" / "tokensig" / "preset_icon_keys.json",
    )
    p_up.add_argument(
        "--legacy-manifest",
        type=Path,
        default=Path(__file__).resolve().parent / "tokensig_legacy_icons.json",
    )
    p_up.add_argument("--remote-icons-dir", default="/var/www/wangjinghong-icons")

    return p


def _resolve_remote_host(arg_host: str) -> str:
    if arg_host.strip():
        return arg_host.strip()
    env_host = os.environ.get("DEPLOY_HOST", "").strip()
    env_user = os.environ.get("DEPLOY_USER", "root").strip() or "root"
    if not env_host:
        raise ValueError("Specify --remote-host or set DEPLOY_HOST environment variable")
    return f"{env_user}@{env_host}"


def main(argv: list[str] | None = None) -> int:
    args = _build_arg_parser().parse_args(argv)
    if args.cmd == "export-legacy-manifest":
        items = export_legacy_manifest(args.seed_dir, args.out_file)
        print(json.dumps({"exported": len(items), "out_file": str(args.out_file)}))
        return 0

    if args.cmd == "build-catalog":
        cat = build_catalog(
            out_dir=args.out_dir,
            presets_url=args.presets_url,
            presets_file=args.presets_file,
            write_presets_file=args.write_presets_file,
            seed_dir=args.seed_dir,
            legacy_manifest_file=args.legacy_manifest,
            preset_keys_file=args.preset_keys_file,
            write_preset_keys=args.write_preset_keys,
            lock_file=args.lock_file,
            write_lock_file=args.write_lock_file,
            icon_map_file=args.icon_map_file,
            primary_app_id=args.primary_app_id,
            allow_missing_primary_app=args.allow_missing_primary_app,
            min_groups=args.min_groups,
            min_unique=args.min_unique,
            download_workers=args.download_workers,
            use_env_proxy=args.use_env_proxy,
        )
        print(
            json.dumps(
                {
                    "totalGroups": cat["totalGroups"],
                    "totalItems": cat["totalItems"],
                    "uniqueIcons": cat["uniqueIcons"],
                    "primaryAppMappedCount": len(cat.get("primaryAppMappedKeys", []))
                    if "primaryAppMappedKeys" in cat
                    else None,
                }
            )
        )
        return 0

    if args.cmd == "rsync-ecs":
        rsync_to_ecs(
            out_dir=args.out_dir,
            preset_keys_file=args.preset_keys_file,
            remote_host=_resolve_remote_host(args.remote_host),
            ssh_key=args.ssh_key or None,
            remote_dir=args.remote_dir,
            remote_map_path=args.remote_map,
            min_groups=args.min_groups,
            min_unique=args.min_unique,
            allow_replace_primary_app=args.replace_primary_app,
        )
        print(json.dumps({"synced": True, "remote_dir": args.remote_dir}))
        return 0

    if args.cmd == "patch-nginx-snippet":
        legacy = json.loads(args.legacy_manifest.read_text(encoding="utf-8"))
        summary = transactional_patch_nginx_snippet(
            remote_host=_resolve_remote_host(args.remote_host),
            ssh_key=args.ssh_key or None,
            origin_ip=args.origin_ip,
            legacy_manifest=legacy,
            snippet_path=args.snippet_path,
            backup_dir=args.backup_dir,
            base_url=args.base_url,
        )
        print(json.dumps(summary, ensure_ascii=False))
        return 0

    if args.cmd == "verify-public":
        legacy_items = (
            json.loads(args.legacy_manifest.read_text(encoding="utf-8"))
            if args.legacy_manifest
            else None
        )
        origin_ip = (
            _validate_origin_https_target(args.base_url, args.origin_ip)
            if args.origin_ip is not None
            else None
        )
        summary = verify_public_catalog(
            base_url=args.base_url,
            origin_ip=origin_ip,
            legacy_items=legacy_items,
            strict_headers=origin_ip is not None,
            sample_per_group=args.sample_per_group,
            check_all_icons=args.all_icons,
            check_api_health=args.check_api_health,
            min_groups=args.min_groups,
            min_unique=args.min_unique,
            expect_primary_mapped_count=args.expect_primary_mapped_count,
            expect_primary_app_id=args.expect_primary_app_id.strip() or None,
        )
        print(json.dumps(summary, ensure_ascii=False))
        return 0

    if args.cmd == "upload-feishu":
        if args.refresh_remote_catalog and not args.remote_map.strip():
            raise ValueError("--refresh-remote-catalog requires --remote-map")
        app_id = os.environ.get("FEISHU_APP_ID", "").strip()
        app_secret = os.environ.get("FEISHU_APP_SECRET", "").strip()
        remote_host = _resolve_remote_host(args.remote_host) if args.remote_map.strip() else None
        res_map = upload_missing_icons_to_feishu(
            out_dir=args.out_dir,
            checkpoint_dir=args.checkpoint_dir,
            map_file=args.map_file,
            app_id=app_id,
            app_secret=app_secret,
            concurrency=args.concurrency,
            interval_sec=args.interval_sec,
            checkpoint_every=args.checkpoint_every,
            remote_host=remote_host,
            ssh_key=args.ssh_key or None,
            remote_map_path=args.remote_map or None,
            refresh_catalog_presets_file=args.presets_file if args.refresh_remote_catalog else None,
            refresh_catalog_lock_file=args.lock_file if args.refresh_remote_catalog else None,
            refresh_catalog_preset_keys_file=args.preset_keys_file if args.refresh_remote_catalog else None,
            refresh_catalog_legacy_manifest=args.legacy_manifest if args.refresh_remote_catalog else None,
            remote_icons_dir=args.remote_icons_dir,
            allow_replace_primary_app=args.replace_primary_app,
        )
        print(json.dumps({"app_id": app_id, "mapped_count": len(res_map.get(app_id, {}))}))
        return 0

    return 2


if __name__ == "__main__":
    sys.exit(main())
