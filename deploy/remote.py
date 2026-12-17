"""Locked, staged publication of website releases and runtime assets.

Full-site releases and scheduled asset uploads share one lock. Both make every
public file readable by the web server before the switch, and both probe the
origin while still holding the lock. A failed full-site release restores the
previous tree; a failed asset upload restores the files it replaced.
"""

from __future__ import annotations

import argparse
import fcntl
import hashlib
import json
import os
import shutil
import subprocess
import sys
import tarfile
import tempfile
from contextlib import contextmanager
from pathlib import Path, PurePosixPath

from . import assets

DEFAULT_LOCK = Path("/var/lock/wangjinghong-deploy.lock")
DIR_MODE = 0o755
FILE_MODE = 0o644
MISSING_BLOB_EXIT_CODE = 10


class MissingBlobError(assets.AssetError):
    """A SHA-256 blob expected from a donor directory disappeared concurrently."""


def _sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with open(path, "rb") as handle:
        while chunk := handle.read(262144):
            digest.update(chunk)
    return digest.hexdigest()


def _validate_rel_posix(rel: str) -> PurePosixPath:
    pure = PurePosixPath(rel)
    if (
        not rel
        or pure.is_absolute()
        or ".." in pure.parts
        or "\\" in rel
        or pure.parts == (".",)
    ):
        raise assets.AssetError(f"unsafe relative path in manifest/archive: {rel!r}")
    return pure


def build_manifest(root: Path | str) -> dict[str, str]:
    """Return {posix_relative_path: sha256_hex} for every regular file under root."""
    root = Path(root)
    if not root.is_dir():
        return {}
    manifest: dict[str, str] = {}
    for dirpath, dirnames, filenames in os.walk(root, followlinks=False):
        dirnames.sort()
        filenames.sort()
        base = Path(dirpath)
        for dname in dirnames:
            candidate = base / dname
            if candidate.is_symlink():
                raise assets.AssetError(f"symlink directory unsupported in release tree: {candidate}")
        for fname in filenames:
            fpath = base / fname
            if fpath.is_symlink() or not fpath.is_file():
                raise assets.AssetError(f"non-regular file unsupported in release tree: {fpath}")
            rel = fpath.relative_to(root).as_posix()
            _validate_rel_posix(rel)
            manifest[rel] = _sha256_file(fpath)
    return manifest


def collect_donor_hashes(roots: list[Path | str]) -> dict[str, Path]:
    """Index existing regular files by SHA-256 across donor directories (best-effort)."""
    donors: dict[str, Path] = {}
    for raw_root in roots:
        root = Path(raw_root)
        if not root.is_dir():
            continue
        for dirpath, dirnames, filenames in os.walk(root, followlinks=False):
            dirnames[:] = sorted(d for d in dirnames if not (Path(dirpath) / d).is_symlink())
            for fname in sorted(filenames):
                fpath = Path(dirpath) / fname
                try:
                    if fpath.is_symlink() or not fpath.is_file():
                        continue
                    digest = _sha256_file(fpath)
                except OSError:
                    continue
                donors.setdefault(digest, fpath)
    return donors


def pack_delta(
    source: Path | str,
    remote_hashes: set[str],
    manifest_out: Path | str,
    archive_out: Path | str,
) -> tuple[int, int, int]:
    """Write full SHA-256 manifest and a tar.gz containing only blobs missing on remote.

    Returns (total_files, uploaded_files, uploaded_raw_bytes).
    Same-name files whose bytes changed ALWAYS get a new SHA-256 and are packed.
    """
    source = Path(source)
    manifest = build_manifest(source)
    Path(manifest_out).write_text(
        json.dumps(manifest, ensure_ascii=False, sort_keys=True, indent=2) + "\n",
        encoding="utf-8",
    )

    uploaded_files = 0
    uploaded_bytes = 0
    with tarfile.open(archive_out, "w:gz", format=tarfile.PAX_FORMAT) as tar:
        for rel, sha in sorted(manifest.items()):
            if sha in remote_hashes:
                continue
            fpath = source / rel
            st = fpath.stat()
            info = tarfile.TarInfo(name=rel)
            info.size = st.st_size
            info.mtime = int(st.st_mtime)
            info.mode = FILE_MODE
            info.type = tarfile.REGTYPE
            with open(fpath, "rb") as handle:
                tar.addfile(info, handle)
            uploaded_files += 1
            uploaded_bytes += st.st_size
    return len(manifest), uploaded_files, uploaded_bytes


def _safe_extract_tar(archive_path: Path, dest: Path) -> None:
    with tarfile.open(archive_path, "r:gz") as tar:
        for member in tar.getmembers():
            if not member.isfile():
                raise assets.AssetError(f"non-regular tar entry rejected: {member.name!r}")
            pure = _validate_rel_posix(member.name)
            target = dest.joinpath(*pure.parts)
            target.parent.mkdir(parents=True, exist_ok=True)
            extracted = tar.extractfile(member)
            if extracted is None:
                raise assets.AssetError(f"unreadable tar entry: {member.name!r}")
            with extracted, open(target, "wb") as out:
                shutil.copyfileobj(extracted, out)


def materialize_site(
    staging: Path | str,
    manifest_path: Path | str,
    archive_path: Path | str,
    donor_roots: list[Path | str],
) -> tuple[int, int]:
    """Assemble staging from delta tar + verified SHA-256 donor copies (independent inodes).

    Every file in staging is verified by full SHA-256 against manifest before returning.
    """
    staging = Path(staging)
    manifest_raw = json.loads(Path(manifest_path).read_text(encoding="utf-8"))
    if not isinstance(manifest_raw, dict):
        raise assets.AssetError("manifest must be a JSON object mapping path -> sha256")
    manifest: dict[str, str] = {}
    for rel, sha in manifest_raw.items():
        if not isinstance(rel, str) or not isinstance(sha, str) or len(sha) != 64:
            raise assets.AssetError(f"invalid manifest entry: {rel!r}: {sha!r}")
        _validate_rel_posix(rel)
        manifest[rel] = sha.lower()

    if staging.exists():
        shutil.rmtree(staging)
    staging.mkdir(parents=True, exist_ok=True)
    os.chmod(staging, DIR_MODE)

    _safe_extract_tar(Path(archive_path), staging)
    donors = collect_donor_hashes(donor_roots)

    reused_count = 0
    for rel, expected_sha in sorted(manifest.items()):
        pure = _validate_rel_posix(rel)
        target = staging.joinpath(*pure.parts)
        if target.is_file():
            actual = _sha256_file(target)
            if actual != expected_sha:
                raise assets.AssetError(
                    f"delta archive hash mismatch for {rel}: expected {expected_sha}, got {actual}"
                )
            continue

        donor = donors.get(expected_sha)
        if donor is None or not donor.is_file():
            raise MissingBlobError(f"donor blob missing for {rel} ({expected_sha})")
        target.parent.mkdir(parents=True, exist_ok=True)
        # Copy into a brand-new inode (never hardlink) so live and staging cannot alias.
        shutil.copyfile(donor, target)
        actual = _sha256_file(target)
        if actual != expected_sha:
            raise MissingBlobError(
                f"donor blob mutated during copy for {rel}: expected {expected_sha}, got {actual}"
            )
        reused_count += 1

    staged_manifest = build_manifest(staging)
    if staged_manifest != manifest:
        extra = sorted(set(staged_manifest) - set(manifest))
        missing = sorted(set(manifest) - set(staged_manifest))
        mismatched = sorted(
            k for k in (set(manifest) & set(staged_manifest)) if manifest[k] != staged_manifest[k]
        )
        raise assets.AssetError(
            f"staged tree verification failed (extra={extra}, missing={missing}, mismatched={mismatched})"
        )
    return len(manifest), reused_count


@contextmanager
def _locked(lock_path: Path | str):
    lock_path = Path(lock_path)
    lock_path.parent.mkdir(parents=True, exist_ok=True)
    with open(lock_path, "w") as handle:
        fcntl.flock(handle, fcntl.LOCK_EX)
        try:
            yield
        finally:
            fcntl.flock(handle, fcntl.LOCK_UN)


def _public_modes(root: Path | str) -> None:
    root = Path(root)
    for path in sorted(root.rglob("*")):
        os.chmod(path, DIR_MODE if path.is_dir() else FILE_MODE)
    os.chmod(root, DIR_MODE)


def _assert_readable(root: Path | str, reader_user: str | None, names) -> None:
    if not reader_user:
        return
    root = Path(root)
    problems = []
    for name in names:
        probe = subprocess.run(
            ["runuser", "-u", reader_user, "--", "test", "-r", str(root / name)],
            capture_output=True,
            text=True,
        )
        if probe.returncode != 0:
            detail = probe.stderr.strip() or "permission denied"
            problems.append(f"{name}: not readable by {reader_user} ({detail})")
    if problems:
        raise assets.AssetError("\n".join(problems))


def _copy_missing(source: str, target: str) -> str:
    if not Path(target).exists():
        shutil.copy2(source, target)
    return target


def _preserve(source: Path, target: Path) -> None:
    """Keep runtime files that the site build does not produce (old chunks, harness)."""
    if not source.exists():
        return
    if not target.exists():
        shutil.copytree(source, target, copy_function=_copy_missing)
    else:
        shutil.copytree(source, target, dirs_exist_ok=True, copy_function=_copy_missing)


def publish_site(
    staging: Path | str,
    live: Path | str,
    *,
    lock_path: Path | str = DEFAULT_LOCK,
    reader_user: str | None = None,
    origin_check=None,
) -> None:
    staging, live = Path(staging), Path(live)
    previous = live.with_name(live.name + ".old")
    if not (staging / "index.html").is_file():
        raise assets.AssetError(f"index.html missing from {staging}")
    assets.validate(staging / "assets")
    _public_modes(staging)
    with _locked(lock_path):
        _assert_readable(staging, reader_user, ["index.html"])
        _assert_readable(staging / "assets", reader_user, assets.REQUIRED)
        _preserve(live / "static", staging / "static")
        _preserve(live / "harness", staging / "harness")
        if previous.exists():
            shutil.rmtree(previous)
        if live.exists():
            live.rename(previous)
        try:
            staging.rename(live)
            if origin_check:
                origin_check()
        except BaseException:
            if live.exists():
                shutil.rmtree(live)
            if previous.exists():
                previous.rename(live)
            raise


def publish_assets(
    staging: Path | str,
    live: Path | str,
    *,
    lock_path: Path | str = DEFAULT_LOCK,
    reader_user: str | None = None,
    origin_check=None,
) -> None:
    staging, live = Path(staging), Path(live)
    assets.validate(staging, require_all=False)
    _public_modes(staging)
    with _locked(lock_path):
        staged_files = [path.name for path in sorted(staging.iterdir()) if path.is_file()]
        _assert_readable(staging, reader_user, staged_files)
        published = live / "assets"
        published.mkdir(parents=True, exist_ok=True)
        os.chmod(published, DIR_MODE)
        backup = Path(tempfile.mkdtemp(prefix=".assets-backup-", dir=live))
        replaced: dict[str, Path] = {}
        added: list[Path] = []
        temporary: list[Path] = []
        try:
            for name in staged_files:
                source = staging / name
                target = published / name
                if target.exists():
                    saved = backup / name
                    shutil.copy2(target, saved)
                    replaced[name] = saved
                else:
                    added.append(target)
                pending = published / f".{name}.publish"
                temporary.append(pending)
                shutil.copyfile(source, pending)
                os.chmod(pending, FILE_MODE)
                os.replace(pending, target)
            assets.validate(published)
            _assert_readable(
                published,
                reader_user,
                list(dict.fromkeys([*assets.REQUIRED, *staged_files])),
            )
            if origin_check:
                origin_check()
        except BaseException:
            for leftover in temporary:
                if leftover.exists():
                    leftover.unlink()
            for target in added:
                if target.exists():
                    target.unlink()
            for name, saved in replaced.items():
                pending = published / f".{name}.restore"
                shutil.copyfile(saved, pending)
                os.chmod(pending, FILE_MODE)
                os.replace(pending, published / name)
            raise
        finally:
            shutil.rmtree(backup, ignore_errors=True)


def _origin_check(url: str, resolve: str | None):
    def check() -> None:
        assets.smoke(url, resolve=resolve)
        command = [
            "curl",
            "--noproxy",
            "*",
            "-sS",
            "-L",
            "--max-time",
            "20",
            "-o",
            "/dev/null",
            "-w",
            "%{http_code}",
            "-H",
            "Accept: text/html",
        ]
        if resolve:
            command += ["--resolve", resolve]
        command.append(url.rstrip("/") + "/")
        probe = subprocess.run(command, capture_output=True, text=True)
        status = probe.stdout.strip()
        if probe.returncode != 0 or status != "200":
            detail = status or probe.stderr.strip() or f"curl exit {probe.returncode}"
            raise assets.AssetError(f"homepage {url}: HTTP {detail}")

    return check


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    for name, help_text in (("site", "switch a full site release"), ("assets", "replace runtime assets")):
        command = commands.add_parser(name, help=help_text)
        command.add_argument("--staging", required=True, type=Path)
        command.add_argument("--live", required=True, type=Path)
        command.add_argument("--lock", default=DEFAULT_LOCK, type=Path)
        command.add_argument("--reader", help="web-server user that must be able to read files")
        command.add_argument("--origin", help="origin URL to probe before declaring success")
        command.add_argument("--resolve", help="HOST:PORT:ADDRESS used for the origin probe")

    hashes_cmd = commands.add_parser("donor-hashes", help="list SHA-256 digests available on host")
    hashes_cmd.add_argument("roots", nargs="+", type=Path)

    delta_cmd = commands.add_parser("pack-delta", help="build SHA-256 manifest and delta tar.gz")
    delta_cmd.add_argument("--source", required=True, type=Path)
    delta_cmd.add_argument("--remote-hashes", required=True, type=Path)
    delta_cmd.add_argument("--manifest", required=True, type=Path)
    delta_cmd.add_argument("--archive", required=True, type=Path)

    mat_cmd = commands.add_parser("materialize", help="assemble and SHA-256-verify staging directory")
    mat_cmd.add_argument("--staging", required=True, type=Path)
    mat_cmd.add_argument("--manifest", required=True, type=Path)
    mat_cmd.add_argument("--archive", required=True, type=Path)
    mat_cmd.add_argument("--donor", action="append", default=[], type=Path)

    args = parser.parse_args(argv)
    try:
        if args.command == "donor-hashes":
            donors = collect_donor_hashes(args.roots)
            print(json.dumps(sorted(donors.keys())))
            return 0
        if args.command == "pack-delta":
            raw_hashes = json.loads(args.remote_hashes.read_text(encoding="utf-8"))
            remote_set = {str(h).lower() for h in raw_hashes if isinstance(h, str)}
            total, uploaded, raw_bytes = pack_delta(
                args.source, remote_set, args.manifest, args.archive
            )
            archive_bytes = args.archive.stat().st_size
            print(
                f"delta packed: {uploaded}/{total} files changed "
                f"({raw_bytes} B raw -> {archive_bytes} B tar.gz; "
                f"{total - uploaded} unchanged blobs reused by SHA-256)"
            )
            return 0
        if args.command == "materialize":
            total, reused = materialize_site(
                args.staging, args.manifest, args.archive, args.donor
            )
            print(f"staging verified: {total} files SHA-256 checked ({reused} copied from local donor)")
            return 0

        publish = publish_site if args.command == "site" else publish_assets
        if args.origin and args.command == "site":
            check = _origin_check(args.origin, args.resolve)
        elif args.origin:
            check = lambda: assets.smoke(args.origin, resolve=args.resolve)
        else:
            check = None
        publish(
            args.staging,
            args.live,
            lock_path=args.lock,
            reader_user=args.reader,
            origin_check=check,
        )
    except MissingBlobError as error:
        print(f"donor blob missing, fallback required:\n{error}", file=sys.stderr)
        return MISSING_BLOB_EXIT_CODE
    except assets.AssetError as error:
        print(f"publication failed:\n{error}", file=sys.stderr)
        return 1
    print(f"published {args.command} to {args.live}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
