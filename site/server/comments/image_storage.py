"""Zero-trust Pillow image sanitization, descriptor-anchored O_NOFOLLOW storage, and backup reference inspection."""

from __future__ import annotations

import contextlib
from dataclasses import dataclass
import fcntl
import io
import logging
import os
from pathlib import Path
import re
import secrets
import sqlite3
import stat
from typing import Iterator
import urllib.parse

from django.conf import settings
from PIL import Image, ImageOps, UnidentifiedImageError

logger = logging.getLogger(__name__)

MAX_IMAGES_PER_COMMENT = 4
MAX_COMMENT_IMAGE_BYTES = 5 * 1024 * 1024
MAX_IMAGE_UPLOAD_REQUEST_BYTES = 6 * 1024 * 1024
MAX_INPUT_IMAGE_DIMENSION = 8192
MAX_INPUT_IMAGE_PIXELS = 25_000_000
MAX_STORED_IMAGE_DIMENSION = 2048
STAGED_IMAGE_TTL_SECONDS = 7200
MAX_PENDING_IMAGES_PER_MEMBER = 12
WEBP_ENCODE_QUALITY = 82
WEBP_ENCODE_METHOD = 4

ALLOWED_PILLOW_FORMATS = ["JPEG", "PNG", "WEBP"]
SAFE_STORAGE_KEY_RE = re.compile(r"^[0-9a-f]{32}\.webp$")
SAFE_IMAGE_TOKEN_RE = re.compile(r"^[0-9a-f]{32}$")
UPLOAD_LOCK_FILENAME = ".upload.lock"

# Bound Pillow's internal pixel ceiling to match our explicit gate.
Image.MAX_IMAGE_PIXELS = MAX_INPUT_IMAGE_PIXELS


class CommentImageValidationError(Exception):
    """Structured error raised when an uploaded image fails validation."""

    def __init__(self, message: str, *, code: str = "invalid_image", status: int = 400) -> None:
        super().__init__(message)
        self.message = message
        self.code = code
        self.status = status


@dataclass(frozen=True)
class StoredImageMeta:
    public_id: str
    storage_key: str
    width: int
    height: int
    size_bytes: int


def _resolve_root_dir(root_dir: Path | None) -> Path:
    return Path(root_dir if root_dir is not None else settings.COMMENT_IMAGES_ROOT)


def _open_root_dir_fd(root_dir: Path, *, create: bool = False) -> int:
    if root_dir.is_symlink():
        raise FileNotFoundError(f"Refusing symlink comment image root: {root_dir}")
    if create:
        root_dir.mkdir(mode=0o750, parents=True, exist_ok=True)
    dir_flags = os.O_RDONLY | os.O_NOFOLLOW | getattr(os, "O_DIRECTORY", 0)
    fd = os.open(str(root_dir), dir_flags)
    try:
        st = os.fstat(fd)
        if not stat.S_ISDIR(st.st_mode):
            raise FileNotFoundError(f"Expected directory at {root_dir}")
        return fd
    except BaseException:
        with contextlib.suppress(OSError):
            os.close(fd)
        raise


@contextlib.contextmanager
def _acquire_upload_lock(lock_mode: int, *, root_dir: Path | None = None) -> Iterator[None]:
    target_root = _resolve_root_dir(root_dir)
    dir_fd = _open_root_dir_fd(target_root, create=True)
    lock_fd: int | None = None
    try:
        lock_fd = os.open(
            UPLOAD_LOCK_FILENAME,
            os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW,
            0o600,
            dir_fd=dir_fd,
        )
        st = os.fstat(lock_fd)
        if not stat.S_ISREG(st.st_mode):
            raise OSError("Upload lock entry is not a regular file.")
        fcntl.flock(lock_fd, lock_mode)
        yield
    finally:
        if lock_fd is not None:
            with contextlib.suppress(OSError):
                fcntl.flock(lock_fd, fcntl.LOCK_UN)
            with contextlib.suppress(OSError):
                os.close(lock_fd)
        with contextlib.suppress(OSError):
            os.close(dir_fd)


@contextlib.contextmanager
def comment_image_upload_shared_lock(*, root_dir: Path | None = None) -> Iterator[None]:
    """Hold shared lock across disk write -> DB insert so disk reconcile cannot delete in-flight files."""
    with _acquire_upload_lock(fcntl.LOCK_SH, root_dir=root_dir):
        yield


@contextlib.contextmanager
def comment_image_reconcile_exclusive_lock(*, root_dir: Path | None = None) -> Iterator[None]:
    """Hold exclusive lock during disk-to-DB orphan scan so all in-flight uploads finish committing first."""
    with _acquire_upload_lock(fcntl.LOCK_EX, root_dir=root_dir):
        yield


def _validate_dimensions(width: int, height: int) -> None:
    if (
        width < 1
        or height < 1
        or width > MAX_INPUT_IMAGE_DIMENSION
        or height > MAX_INPUT_IMAGE_DIMENSION
        or (width * height) > MAX_INPUT_IMAGE_PIXELS
    ):
        raise CommentImageValidationError(
            "图片尺寸超出限制（单边不超过 8192 像素，总像素不超过 2500 万）。",
            code="invalid_image",
            status=400,
        )


def _has_alpha_channel(img: Image.Image) -> bool:
    if img.mode in ("RGBA", "LA", "PA"):
        return True
    if img.mode == "P" and "transparency" in img.info:
        return True
    return False


def sanitize_and_store_comment_image(
    raw_bytes: bytes, *, root_dir: Path | None = None
) -> StoredImageMeta:
    """Decode JPEG/PNG/WEBP, strip all EXIF/ICC/XMP metadata, resize <=2048px, and atomically write WebP."""
    if not raw_bytes:
        raise CommentImageValidationError(
            "图片文件不能为空。", code="invalid_image", status=400
        )
    if len(raw_bytes) > MAX_COMMENT_IMAGE_BYTES:
        raise CommentImageValidationError(
            "单张图片不能超过 5 MB。", code="image_too_large", status=413
        )

    try:
        src_img = Image.open(io.BytesIO(raw_bytes), formats=ALLOWED_PILLOW_FORMATS)
    except Image.DecompressionBombError as exc:
        raise CommentImageValidationError(
            "图片像素过大，请缩小尺寸后重试。",
            code="invalid_image",
            status=400,
        ) from exc
    except (UnidentifiedImageError, OSError, ValueError, SyntaxError) as exc:
        raise CommentImageValidationError(
            "仅支持有效的 JPG、PNG 或 WebP 静态图片。",
            code="invalid_image",
            status=400,
        ) from exc

    with src_img:
        if (
            bool(getattr(src_img, "is_animated", False))
            or int(getattr(src_img, "n_frames", 1) or 1) > 1
        ):
            raise CommentImageValidationError(
                "暂不支持动图，请上传 JPG、PNG 或 WebP 静态图片。",
                code="invalid_image",
                status=400,
            )

        _validate_dimensions(*src_img.size)
        try:
            src_img.load()
            transposed = ImageOps.exif_transpose(src_img)
        except Image.DecompressionBombError as exc:
            raise CommentImageValidationError(
                "图片像素过大，请缩小尺寸后重试。",
                code="invalid_image",
                status=400,
            ) from exc
        except (OSError, ValueError, SyntaxError) as exc:
            raise CommentImageValidationError(
                "图片文件已损坏或无法解析。",
                code="invalid_image",
                status=400,
            ) from exc

        _validate_dimensions(*transposed.size)
        target_mode = "RGBA" if _has_alpha_channel(transposed) else "RGB"
        converted = transposed.convert(target_mode)
        # Copy pure pixel data onto a fresh canvas so zero EXIF/GPS/XMP/ICC/ancillary chunks survive.
        clean_img = Image.new(target_mode, converted.size)
        clean_img.paste(converted)

    width, height = clean_img.size
    longest = max(width, height)
    if longest > MAX_STORED_IMAGE_DIMENSION:
        scale = MAX_STORED_IMAGE_DIMENSION / float(longest)
        width = max(1, round(width * scale))
        height = max(1, round(height * scale))
        clean_img = clean_img.resize((width, height), Image.Resampling.LANCZOS)

    out_buf = io.BytesIO()
    clean_img.save(
        out_buf,
        format="WEBP",
        quality=WEBP_ENCODE_QUALITY,
        method=WEBP_ENCODE_METHOD,
    )
    webp_bytes = out_buf.getvalue()

    public_id = secrets.token_hex(16)
    storage_key = f"{public_id}.webp"
    target_root = _resolve_root_dir(root_dir)
    dir_fd = _open_root_dir_fd(target_root, create=True)
    tmp_name = f".tmp.{os.getpid()}.{secrets.token_hex(8)}"
    tmp_created = False
    try:
        file_fd = os.open(
            tmp_name,
            os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW,
            0o640,
            dir_fd=dir_fd,
        )
        tmp_created = True
        try:
            view = memoryview(webp_bytes)
            written = 0
            total = len(webp_bytes)
            while written < total:
                written += os.write(file_fd, view[written:])
            os.fchmod(file_fd, 0o640)
        finally:
            os.close(file_fd)
        os.replace(tmp_name, storage_key, src_dir_fd=dir_fd, dst_dir_fd=dir_fd)
        tmp_created = False
    finally:
        if tmp_created:
            with contextlib.suppress(OSError):
                os.unlink(tmp_name, dir_fd=dir_fd)
        with contextlib.suppress(OSError):
            os.close(dir_fd)

    return StoredImageMeta(
        public_id=public_id,
        storage_key=storage_key,
        width=width,
        height=height,
        size_bytes=len(webp_bytes),
    )


def open_comment_image_fd(
    storage_key: str, *, root_dir: Path | None = None
) -> tuple[int, os.stat_result]:
    """Open a regular non-symlink WebP file inside `COMMENT_IMAGES_ROOT` via `O_NOFOLLOW`."""
    if not isinstance(storage_key, str) or not SAFE_STORAGE_KEY_RE.fullmatch(storage_key):
        raise FileNotFoundError(f"Invalid comment image storage key: {storage_key!r}")
    target_root = _resolve_root_dir(root_dir)
    try:
        dir_fd = _open_root_dir_fd(target_root, create=False)
    except OSError as exc:
        raise FileNotFoundError(str(exc)) from exc

    try:
        try:
            file_fd = os.open(
                storage_key, os.O_RDONLY | os.O_NOFOLLOW, dir_fd=dir_fd
            )
        except OSError as exc:
            raise FileNotFoundError(str(exc)) from exc
        try:
            st = os.fstat(file_fd)
            if not stat.S_ISREG(st.st_mode) or st.st_nlink != 1:
                raise FileNotFoundError(
                    f"Refusing non-regular or hardlinked comment image: {storage_key}"
                )
            return file_fd, st
        except BaseException:
            with contextlib.suppress(OSError):
                os.close(file_fd)
            raise
    finally:
        with contextlib.suppress(OSError):
            os.close(dir_fd)


def comment_image_file_exists(
    storage_key: str, *, root_dir: Path | None = None
) -> bool:
    """Return True iff `storage_key` resolves to an existing regular non-symlink file."""
    try:
        fd, _ = open_comment_image_fd(storage_key, root_dir=root_dir)
    except FileNotFoundError:
        return False
    with contextlib.suppress(OSError):
        os.close(fd)
    return True


def delete_comment_image_file(
    storage_key: str, *, root_dir: Path | None = None
) -> bool:
    """Safely unlink `storage_key` via `dir_fd` + `O_NOFOLLOW` without raising on I/O failure."""
    if not isinstance(storage_key, str) or not SAFE_STORAGE_KEY_RE.fullmatch(storage_key):
        return False
    target_root = _resolve_root_dir(root_dir)
    try:
        dir_fd = _open_root_dir_fd(target_root, create=False)
    except OSError:
        return False

    try:
        try:
            st = os.stat(storage_key, dir_fd=dir_fd, follow_symlinks=False)
        except FileNotFoundError:
            return False
        except OSError as exc:
            logger.warning("Failed to stat comment image %s: %s", storage_key, exc)
            return False

        if not stat.S_ISREG(st.st_mode):
            logger.warning(
                "Refusing to unlink non-regular comment image entry %s (mode=%o)",
                storage_key,
                st.st_mode,
            )
            return False

        try:
            os.unlink(storage_key, dir_fd=dir_fd)
            return True
        except FileNotFoundError:
            return False
        except OSError as exc:
            logger.warning("Failed to unlink comment image %s: %s", storage_key, exc)
            return False
    finally:
        with contextlib.suppress(OSError):
            os.close(dir_fd)


def collect_backup_referenced_storage_keys(
    backups_dir: Path | None = None,
) -> set[str]:
    """Collect `storage_key` values still referenced in retained `*.sqlite3` snapshots."""
    target_backups = Path(
        backups_dir
        if backups_dir is not None
        else getattr(settings, "SQLITE_BACKUPS_ROOT", "")
    )
    referenced: set[str] = set()
    if not target_backups or target_backups.is_symlink() or not target_backups.is_dir():
        return referenced

    try:
        entries = list(os.scandir(target_backups))
    except OSError:
        return referenced

    for entry in entries:
        if (
            not entry.name.endswith(".sqlite3")
            or entry.name.startswith(".")
            or entry.is_symlink()
        ):
            continue
        try:
            if not entry.is_file(follow_symlinks=False):
                continue
            ro_uri = f"file:{urllib.parse.quote(str(Path(entry.path).resolve()))}?mode=ro"
            with contextlib.closing(
                sqlite3.connect(ro_uri, uri=True, timeout=2.0)
            ) as conn:
                has_tbl = conn.execute(
                    "SELECT 1 FROM sqlite_master WHERE type='table' AND name='comments_commentimage'"
                ).fetchone()
                if not has_tbl:
                    continue
                for (key,) in conn.execute(
                    "SELECT storage_key FROM comments_commentimage WHERE storage_key IS NOT NULL"
                ):
                    if isinstance(key, str) and SAFE_STORAGE_KEY_RE.fullmatch(key):
                        referenced.add(key)
        except (OSError, sqlite3.Error) as exc:
            logger.warning(
                "Skipping unreadable SQLite backup %s during image reference check: %s",
                entry.name,
                exc,
            )
    return referenced
