"""Filesystem operations shared by the MCP tools and transfer manager."""

from __future__ import annotations

import errno
import getpass
import heapq
import json
import mimetypes
import os
import platform
import shutil
import socket
import stat
import tempfile
import time
from base64 import b64encode
from codecs import getincrementaldecoder
from pathlib import Path
from threading import RLock

MUTATION_LOCK = RLock()
PREVIEW_CAP = 524_288
IMAGE_TYPES = {
    "image/png", "image/jpeg", "image/gif", "image/webp",
    "image/svg+xml", "image/bmp", "image/x-icon",
}
TEXT_TYPES = {
    "application/javascript", "application/json", "application/ld+json",
    "application/toml", "application/xml", "application/x-yaml", "application/yaml",
}
BINARY_TYPES = {"application/pdf", "application/zip", "application/gzip", "application/x-tar"}


def absolute_path(path: str | os.PathLike[str]) -> Path:
    if not os.fspath(path) or "\0" in os.fspath(path):
        raise ValueError("Path must be non-empty and contain no NUL characters")
    return Path(os.path.abspath(os.path.expanduser(path)))


def directory(path: str | os.PathLike[str]) -> Path:
    result = absolute_path(path)
    if not stat.S_ISDIR(result.stat().st_mode):
        raise NotADirectoryError(f"Not a directory: {result}")
    return result


def validate_name(name: str) -> str:
    if (
        not name or name in {".", ".."} or "/" in name or "\\" in name
        or "\0" in name or Path(name).drive
    ):
        raise ValueError("Name must be a single non-empty path component")
    return name


def mime_type(path: Path) -> str:
    mime = mimetypes.guess_type(path.name)[0]
    if mime == "image/vnd.microsoft.icon":
        return "image/x-icon"
    return mime or "application/octet-stream"


def _can_access_mode(info: os.stat_result, is_read: bool) -> bool:
    if os.name == "nt":
        return True
    euid = os.geteuid()
    if euid == 0:
        return True
    mode = info.st_mode
    if info.st_uid == euid:
        bit = stat.S_IRUSR if is_read else stat.S_IWUSR
        return bool(mode & bit)
    try:
        groups = os.getgroups()
    except OSError:
        groups = ()
    if info.st_gid == os.getegid() or info.st_gid in groups:
        bit = stat.S_IRGRP if is_read else stat.S_IWGRP
        return bool(mode & bit)
    bit = stat.S_IROTH if is_read else stat.S_IWOTH
    return bool(mode & bit)


def _file_version(st: os.stat_result) -> str:
    return f"{st.st_dev}:{st.st_ino}:{st.st_ctime_ns}:{st.st_mtime_ns}:{st.st_size}"


def file_entry(path: Path) -> dict:
    info = path.lstat()
    kind = "dir" if stat.S_ISDIR(info.st_mode) else "file"
    target_kind = None
    target_info = info
    if stat.S_ISLNK(info.st_mode):
        kind = "symlink"
        try:
            target_info = path.stat()
            target_kind = "dir" if stat.S_ISDIR(target_info.st_mode) else "file"
        except OSError:
            target_kind = "broken"
    is_dir = kind == "dir" or target_kind == "dir"
    if target_kind == "broken":
        readable = False
        writable = False
    else:
        readable = _can_access_mode(target_info, True)
        writable = _can_access_mode(target_info, False)
    entry = {
        "name": path.name,
        "path": str(path),
        "kind": kind,
        "target_kind": target_kind,
        "size": info.st_size,
        "mtime_ms": info.st_mtime_ns // 1_000_000,
        "mode_str": stat.filemode(info.st_mode),
        "readable": readable,
        "writable": writable,
        "is_hidden": path.name.startswith("."),
        "ext": "" if is_dir else path.suffix.removeprefix(".").lower(),
        "mime_type": "inode/directory" if is_dir else mime_type(path),
    }
    if stat.S_ISREG(info.st_mode):
        entry["version"] = _file_version(info)
    elif kind == "symlink" and target_kind == "file" and stat.S_ISREG(target_info.st_mode):
        entry.update(
            target_size=target_info.st_size,
            target_mtime_ms=target_info.st_mtime_ns // 1_000_000,
            target_version=_file_version(target_info),
        )
    return entry


def host_info(
    preferred_workspaces: list[str] | None = None,
    *,
    live_root: bool = False,
) -> dict:
    home = Path.home()
    workspaces: list[Path] = []
    seen_ws: set[Path] = set()
    for raw in preferred_workspaces or ():
        try:
            candidate = Path(raw).expanduser().resolve(strict=True)
        except (OSError, RuntimeError, ValueError):
            continue
        if candidate.is_dir() and candidate not in seen_ws:
            seen_ws.add(candidate)
            workspaces.append(candidate)

    if workspaces:
        cwd = workspaces[0]
    else:
        try:
            cwd = Path.cwd()
            plugins_dir = (home / ".gemini" / "config" / "plugins").resolve()
            if cwd.resolve().is_relative_to(plugins_dir):
                cwd = home
        except OSError:
            cwd = home

    roots = []
    seen = set()
    root_candidates: list[tuple[str, Path]] = []
    if workspaces:
        for index, ws in enumerate(workspaces):
            name = ws.name or str(ws)
            label = f"当前项目 · {name}" if (live_root and index == 0) else f"项目 · {name}"
            root_candidates.append((label, ws))
    else:
        root_candidates.append(("Current directory", cwd))
    root_candidates.extend((
        ("Home (~)", home),
        (cwd.anchor, Path(cwd.anchor)),
        ("/tmp", Path("/tmp")),
    ))
    for label, path in root_candidates:
        try:
            canonical = path.resolve(strict=True)
            if canonical.is_dir() and canonical not in seen:
                seen.add(canonical)
                roots.append({"label": label, "path": str(path)})
        except (OSError, RuntimeError):
            continue
    return {
        "hostname": socket.gethostname(),
        "username": getpass.getuser(),
        "platform": platform.system(),
        "home": str(home),
        "cwd": str(cwd),
        "roots": roots,
    }


def list_dir(
    path: str | None = None,
    show_hidden: bool = False,
    sort_by: str = "name",
    sort_dir: str = "asc",
    filter: str = "",
    limit: int = 2000,
) -> dict:
    location = directory(path if path is not None else host_info()["cwd"])
    sort_fields = {"name": "name", "size": "size", "mtime": "mtime_ms", "kind": "kind"}
    if sort_by not in sort_fields or sort_dir not in {"asc", "desc"}:
        raise ValueError("Invalid directory sort options")
    if limit < 1:
        raise ValueError("limit must be positive")
    limit = min(limit, 10_000)
    needle = filter.casefold()
    field = sort_fields[sort_by]
    ascending = sort_dir == "asc"
    total = 0

    def matching_entries(children):
        nonlocal total
        for child in children:
            if (not show_hidden and child.name.startswith(".")) or needle not in child.name.casefold():
                continue
            try:
                entry = file_entry(Path(child.path))
            except OSError:
                continue
            total += 1
            yield entry

    def sort_key(entry: dict) -> tuple:
        value = entry.get(f"target_{field}", entry[field]) if field in {"size", "mtime_ms"} else entry[field]
        if isinstance(value, str):
            value = value.casefold()
        is_dir = entry["kind"] == "dir" or entry["target_kind"] == "dir"
        group = not is_dir if ascending else is_dir
        return group, value, entry["name"].casefold(), entry["name"]

    select = heapq.nsmallest if ascending else heapq.nlargest
    with os.scandir(location) as children:
        entries = select(limit, matching_entries(children), key=sort_key)
    ancestors = [*reversed(location.parents), location]
    return {
        "path": str(location),
        "parent": str(location.parent) if location.parent != location else None,
        "breadcrumbs": [{"name": part.name or part.anchor, "path": str(part)} for part in ancestors],
        "entries": entries,
        "total_count": total,
        "truncated": total > limit,
        "can_write": os.access(location, os.W_OK | os.X_OK),
    }


def complete_dirs(input: str, include_hidden: bool = False, limit: int = 40) -> dict:
    """Return remote directories matching a partial path for address-bar completion."""
    if limit < 1:
        raise ValueError("limit must be positive")
    maximum = min(limit, 200)
    raw = input.strip()
    if not raw or "\0" in raw:
        return {"input": input, "parent": None, "prefix": "", "matches": [], "truncated": False}

    if raw == "~":
        expanded = str(Path.home())
        if not expanded.endswith(os.sep):
            expanded += os.sep
    else:
        expanded = os.path.expanduser(raw)

    trailing_sep = expanded.endswith("/") or (os.sep != "/" and expanded.endswith(os.sep))
    if trailing_sep:
        parent_raw, prefix = expanded, ""
    else:
        slash_pos = max(expanded.rfind("/"), expanded.rfind("\\") if os.sep == "\\" else -1)
        if slash_pos < 0:
            return {"input": input, "parent": None, "prefix": expanded, "matches": [], "truncated": False}
        parent_raw = expanded[: slash_pos + 1]
        prefix = expanded[slash_pos + 1 :]

    try:
        parent = directory(parent_raw)
    except (OSError, ValueError):
        return {"input": input, "parent": None, "prefix": prefix, "matches": [], "truncated": False}

    needle = prefix.casefold()
    show_hidden = include_hidden or prefix.startswith(".")
    matched: list[tuple[int, str, str, dict]] = []
    try:
        with os.scandir(parent) as children:
            for child in children:
                if not show_hidden and child.name.startswith("."):
                    continue
                try:
                    if not child.is_dir(follow_symlinks=True):
                        continue
                except OSError:
                    continue
                name_cf = child.name.casefold()
                if not needle:
                    rank, match_kind = 0, "child"
                elif name_cf == needle:
                    rank, match_kind = 0, "exact"
                elif name_cf.startswith(needle):
                    rank, match_kind = 1, "prefix"
                elif needle in name_cf:
                    rank, match_kind = 2, "contains"
                else:
                    continue
                child_path = Path(child.path)
                matched.append((
                    rank,
                    name_cf,
                    child.name,
                    {
                        "name": child.name,
                        "path": str(child_path),
                        "is_hidden": child.name.startswith("."),
                        "readable": os.access(child_path, os.R_OK | os.X_OK),
                        "match_kind": match_kind,
                    },
                ))
    except OSError:
        return {"input": input, "parent": str(parent), "prefix": prefix, "matches": [], "truncated": False}

    matched.sort(key=lambda item: (item[0], item[1], item[2]))
    return {
        "input": input,
        "parent": str(parent),
        "prefix": prefix,
        "matches": [item[3] for item in matched[:maximum]],
        "truncated": len(matched) > maximum,
    }


def search(
    root: str, query: str, max_results: int = 200, show_hidden: bool = False,
    *, time_budget: float = 5.0,
) -> dict:
    location = directory(root)
    if max_results < 1:
        raise ValueError("max_results must be positive")
    maximum = min(max_results, 500)
    needle = query.casefold()
    started = time.monotonic()
    deadline = started + time_budget
    matches = []
    truncated = False
    pending = [location]
    visited = set()
    while pending and not truncated:
        current = pending.pop()
        if time.monotonic() >= deadline:
            truncated = True
            break
        try:
            info = current.stat(follow_symlinks=current == location)
            identity = (info.st_dev, info.st_ino)
            if not stat.S_ISDIR(info.st_mode) or identity in visited:
                continue
            visited.add(identity)
            with os.scandir(current) as children:
                for child in children:
                    if time.monotonic() >= deadline:
                        truncated = True
                        break
                    if not show_hidden and child.name.startswith("."):
                        continue
                    path = Path(child.path)
                    try:
                        if needle in path.relative_to(location).as_posix().casefold():
                            matches.append(file_entry(path))
                            if len(matches) > maximum:
                                truncated = True
                                break
                        if child.is_dir(follow_symlinks=False):
                            pending.append(path)
                    except OSError:
                        continue
        except OSError:
            continue
    return {
        "root": str(location),
        "query": query,
        "matches": matches[:maximum],
        "truncated": truncated,
        "elapsed_ms": int((time.monotonic() - started) * 1000),
    }


def open_regular_file(path: Path):
    if not stat.S_ISREG(path.stat().st_mode):
        raise ValueError(f"Not a regular file: {path}")
    fd = os.open(path, os.O_RDONLY | getattr(os, "O_NONBLOCK", 0) | getattr(os, "O_BINARY", 0))
    try:
        if not stat.S_ISREG(os.fstat(fd).st_mode):
            raise ValueError(f"Not a regular file: {path}")
        return os.fdopen(fd, "rb")
    except BaseException:
        os.close(fd)
        raise


def preview(path: str, max_bytes: int = 262_144) -> dict:
    if max_bytes < 1:
        raise ValueError("max_bytes must be positive")
    limit = min(max_bytes, PREVIEW_CAP)
    location = absolute_path(path)
    mime = mime_type(location)
    with open_regular_file(location) as source:
        if mime == "application/octet-stream" and location.is_symlink():
            mime = mime_type(location.resolve())
        info = os.fstat(source.fileno())
        result = {
            "path": str(location),
            "name": location.name,
            "size": info.st_size,
            "mime_type": mime,
            "mtime_ms": info.st_mtime_ns // 1_000_000,
            "truncated": False,
        }
        if mime in IMAGE_TYPES:
            if info.st_size > PREVIEW_CAP:
                return {**result, "preview_kind": "too_large"}
            data = source.read(PREVIEW_CAP + 1)
            if len(data) > PREVIEW_CAP:
                return {**result, "preview_kind": "too_large"}
            return {
                **result, "preview_kind": "image",
                "data_url": f"data:{mime};base64,{b64encode(data).decode('ascii')}",
            }

        sample = source.read(8_192)
        known_text = mime.startswith("text/") or mime in TEXT_TYPES or mime.endswith(("+json", "+xml"))
        known_binary = mime.startswith(("audio/", "video/", "image/", "font/")) or mime in BINARY_TYPES
        if known_binary or b"\0" in sample or (not known_text and not _looks_like_text(sample)):
            return {**result, "preview_kind": "binary"}
        data = sample[:limit]
        if limit > len(sample):
            data += source.read(limit - len(sample))
        truncated = info.st_size > limit or bool(sample[limit:]) or bool(source.read(1))
    try:
        # An incremental decoder avoids replacing a UTF-8 character cut by the preview limit.
        if truncated:
            decoded = getincrementaldecoder("utf-8")().decode(data, final=False)
        else:
            decoded = data.decode("utf-8")
        encoding = "utf-8"
    except UnicodeDecodeError:
        decoded = data.decode("latin-1")
        encoding = "latin-1"
    return {
        **result, "preview_kind": "text", "text": decoded,
        "truncated": truncated, "line_count": len(decoded.splitlines()), "encoding": encoding,
    }


def _looks_like_text(sample: bytes) -> bool:
    controls = sum(byte < 32 and byte not in (9, 10, 12, 13) for byte in sample)
    return controls * 20 <= len(sample)


def mkdir(parent_dir: str, name: str) -> dict:
    with MUTATION_LOCK:
        path = directory(parent_dir) / validate_name(name)
        path.mkdir()
        return {"ok": True, "entry": file_entry(path)}


def rename(path: str, new_name: str) -> dict:
    source = absolute_path(path)
    if source == source.parent:
        raise ValueError(f"Cannot rename a filesystem root: {source}")
    destination = source.with_name(validate_name(new_name))
    with MUTATION_LOCK:
        if os.path.lexists(destination):
            raise FileExistsError(f"Destination already exists: {destination}")
        source.rename(destination)
        return {"ok": True, "old_path": str(source), "entry": file_entry(destination)}


def numbered_name(name: str, index: int) -> str:
    stem, extension = os.path.splitext(name)
    return f"{stem} ({index}){extension}"


def conflict_path(path: Path, conflict: str, reserved=()) -> Path:
    if conflict not in {"rename", "overwrite", "error"}:
        raise ValueError(f"Invalid conflict policy: {conflict}")
    if path not in reserved and (conflict == "overwrite" or not os.path.lexists(path)):
        return path
    if conflict != "rename":
        raise FileExistsError(f"Destination already exists or is reserved: {path}")
    index = 1
    candidate = path.with_name(numbered_name(path.name, index))
    while candidate in reserved or os.path.lexists(candidate):
        index += 1
        candidate = path.with_name(numbered_name(path.name, index))
    return candidate


def move(sources: list[str], target_dir: str, conflict: str = "rename") -> dict:
    if conflict not in {"rename", "overwrite", "error"}:
        raise ValueError(f"Invalid conflict policy: {conflict}")
    moved = []
    errors = []
    with MUTATION_LOCK:
        target = directory(target_dir)
        target_real = target.resolve(strict=True)
        for path in sources:
            try:
                source = absolute_path(path)
                source_info = source.lstat()
                source_real = source.parent.resolve(strict=True) / source.name
                if source == source.parent or (
                    stat.S_ISDIR(source_info.st_mode) and target_real.is_relative_to(source_real)
                ):
                    raise ValueError(f"Cannot move a directory into itself or a descendant: {source}")
                if source_real == target_real / source.name:
                    moved.append({"from": str(source), "to": str(source)})
                    continue
                destination = conflict_path(target / source.name, conflict)
                if source_real.is_relative_to(target_real / destination.name):
                    raise ValueError(f"Cannot replace an ancestor of the source: {destination}")
                _move_entry(source, destination, source_info.st_mode, overwrite=conflict == "overwrite")
                moved.append({"from": str(source), "to": str(destination)})
            except (OSError, ValueError) as exc:
                errors.append({"path": path, "error": str(exc)})
    return {"ok": True, "moved": moved, "errors": errors}


def _move_entry(source: Path, destination: Path, mode: int, *, overwrite: bool) -> None:
    try:
        _publish_move(source, destination, overwrite=overwrite)
        return
    except OSError as exc:
        if exc.errno != errno.EXDEV:
            raise
    with tempfile.TemporaryDirectory(dir=destination.parent) as staging:
        staged = Path(staging) / destination.name
        if stat.S_ISDIR(mode):
            shutil.copytree(source, staged, symlinks=True)
        elif stat.S_ISLNK(mode):
            staged.symlink_to(os.readlink(source))
        else:
            shutil.copy2(source, staged)
        _publish_move(staged, destination, overwrite=overwrite)
    _remove(source, mode)


def _publish_move(source: Path, destination: Path, *, overwrite: bool) -> None:
    if not overwrite and os.path.lexists(destination):
        raise FileExistsError(f"Destination already exists: {destination}")
    try:
        os.replace(source, destination)
    except OSError as exc:
        if not overwrite or exc.errno not in {errno.EEXIST, errno.ENOTEMPTY, errno.EISDIR, errno.ENOTDIR}:
            raise
        staging = Path(tempfile.mkdtemp(prefix=".agy-move-", dir=destination.parent))
        backup = staging / "original"
        preserve_backup = False
        try:
            os.replace(destination, backup)
            try:
                os.replace(source, destination)
            except OSError:
                try:
                    os.replace(backup, destination)
                except OSError as rollback_error:
                    preserve_backup = True
                    raise OSError(f"Could not restore {destination}; original retained at {backup}") from rollback_error
                raise
        finally:
            if not preserve_backup:
                shutil.rmtree(staging)


def _remove(path: Path, mode: int) -> None:
    if stat.S_ISDIR(mode):
        shutil.rmtree(path)
    else:
        path.unlink()


def delete(paths: list[str]) -> dict:
    deleted = []
    errors = []
    with MUTATION_LOCK:
        home = Path.home().resolve()
        for item in paths:
            try:
                path = absolute_path(item)
                if path == path.parent:
                    raise ValueError(f"Refusing to delete a filesystem root: {path}")
                mode = path.lstat().st_mode
                if stat.S_ISDIR(mode) and path.resolve(strict=True) == home:
                    raise ValueError(f"Refusing to delete the home directory: {path}")
                _remove(path, mode)
                deleted.append(str(path))
            except (OSError, ValueError) as exc:
                errors.append({"path": item, "error": str(exc)})
    return {"ok": True, "deleted": deleted, "errors": errors}


class Bookmarks:
    def __init__(self, data_dir: Path):
        self.path = data_dir / "bookmarks.json"

    def __call__(self, action: str, path: str | None = None, label: str | None = None) -> dict:
        if action not in {"list", "add", "remove"}:
            raise ValueError(f"Invalid bookmark action: {action}")
        with MUTATION_LOCK:
            try:
                bookmarks = json.loads(self.path.read_text(encoding="utf-8"))
            except FileNotFoundError:
                bookmarks = []
            if not isinstance(bookmarks, list) or any(
                not isinstance(item, dict) or not isinstance(item.get("path"), str)
                or not isinstance(item.get("label"), str) for item in bookmarks
            ):
                raise ValueError("Invalid bookmarks.json format")
            if action != "list":
                if path is None:
                    raise ValueError(f"path is required to {action} a bookmark")
                location = absolute_path(path)
                path_key = str(location)
                bookmarks = [item for item in bookmarks if item["path"] != path_key]
                if action == "add":
                    bookmarks.append({"path": path_key, "label": label or location.name or path_key})
                self._save(bookmarks)
            return {
                "bookmarks": [
                    {"path": item["path"], "label": item["label"], "exists": os.path.exists(item["path"])}
                    for item in bookmarks
                ]
            }

    def _save(self, bookmarks: list) -> None:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        fd, name = tempfile.mkstemp(prefix=".bookmarks-", dir=self.path.parent)
        temporary = Path(name)
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as stream:
                json.dump(bookmarks, stream, indent=2)
                stream.write("\n")
                stream.flush()
                os.fsync(stream.fileno())
            os.replace(temporary, self.path)
        finally:
            temporary.unlink(missing_ok=True)
