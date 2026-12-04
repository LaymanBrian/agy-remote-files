"""Chunked uploads, downloads, and ZIP archives."""

from __future__ import annotations

import binascii
import errno
import ntpath
import os
import re
import shutil
import stat
import tempfile
import time
import uuid
import zipfile
from base64 import b64decode, b64encode
from contextlib import closing, contextmanager
from dataclasses import dataclass, field
from pathlib import Path, PureWindowsPath
from threading import Event, Lock, Thread
from typing import BinaryIO

from .fs_ops import (
    MUTATION_LOCK, _file_version, absolute_path, conflict_path, directory, file_entry, mime_type,
    numbered_name, open_regular_file, validate_name,
)

CHUNK_SIZE = 393_216
MAX_UPLOAD_CHUNK = 786_432
MAX_DOWNLOAD_CHUNK = 524_288
TRANSFER_TTL = 7_200
ARCHIVE_MAX_BYTES = 512 * 1024 * 1024
ARCHIVE_MAX_FILES = 20_000
FILE_CHANGED_DURING_READ = "文件在读取期间发生修改，请重试。"


@dataclass(kw_only=True)
class _Session:
    size: int
    temporary: Path | None = None
    touched: float = field(default_factory=time.monotonic)
    lock: Lock = field(default_factory=Lock)
    closed: bool = False


@dataclass(kw_only=True)
class Upload(_Session):
    root: Path
    root_identity: tuple[int, int]
    destination: Path
    conflict: str
    mtime_ms: int | None
    received: int = 0


@dataclass(kw_only=True)
class Download(_Session):
    stream: BinaryIO
    version: str


def _identity(info: os.stat_result) -> tuple[int, int]:
    return info.st_dev, info.st_ino


def _upload_parts(rel_path: str) -> list[str]:
    parts = rel_path.split("/")
    if PureWindowsPath(rel_path).drive:
        raise ValueError("rel_path must be a POSIX relative path")
    try:
        return [validate_name(part) for part in parts]
    except ValueError as exc:
        raise ValueError(f"Invalid relative upload path: {rel_path!r}") from exc


def _upload_parent(root: Path, parts: list[str]) -> Path:
    try:
        parent = root.joinpath(*parts).resolve()
    except RuntimeError as exc:
        raise ValueError("Symlink loop in upload parent path") from exc
    if not parent.is_relative_to(root):
        raise ValueError("Upload destination escapes the target directory")
    return parent


@contextmanager
def _destination_dir(upload: Upload):
    parent = upload.destination.parent
    parts = parent.relative_to(upload.root).parts
    # Use directory descriptors where available so a swapped symlink cannot redirect a write.
    if os.open in os.supports_dir_fd and hasattr(os, "O_NOFOLLOW"):
        flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
        fd = os.open(upload.root, flags)
        try:
            if _identity(os.fstat(fd)) != upload.root_identity:
                raise ValueError("Upload target directory changed")
            for part in parts:
                try:
                    os.mkdir(part, dir_fd=fd)
                except FileExistsError:
                    pass
                next_fd = os.open(part, flags, dir_fd=fd)
                os.close(fd)
                fd = next_fd
            yield fd
        finally:
            os.close(fd)
    else:
        if _identity(upload.root.stat()) != upload.root_identity or _upload_parent(upload.root, list(parts)) != parent:
            raise ValueError("Upload target directory changed")
        parent.mkdir(parents=True, exist_ok=True)
        yield None


def _publish_upload(upload: Upload, directory_fd: int | None) -> None:
    staging = upload.temporary
    destination = upload.destination.name if directory_fd is not None else upload.destination

    def publish(source, source_fd=None):
        args = {"src_dir_fd": source_fd, "dst_dir_fd": directory_fd} if directory_fd is not None else {}
        if upload.conflict == "overwrite":
            os.replace(source, destination, **args)
            return
        try:
            os.link(source, destination, **args)
        except OSError as exc:
            if exc.errno not in {errno.EOPNOTSUPP, getattr(errno, "ENOTSUP", errno.EOPNOTSUPP), errno.EPERM, errno.ENOSYS}:
                raise
            # Fallback for filesystems (e.g. FUSE/exFAT/restricted NFS) without hard-link support.
            try:
                if directory_fd is not None:
                    os.lstat(destination, dir_fd=directory_fd)
                else:
                    os.lstat(destination)
            except FileNotFoundError:
                os.replace(source, destination, **args)
            else:
                raise FileExistsError(f"Destination already exists: {upload.destination}") from exc

    if upload.mtime_ms is not None:
        try:
            timestamp = upload.mtime_ms * 1_000_000
            os.utime(staging, ns=(timestamp, timestamp))
        except (OSError, OverflowError, ValueError):
            pass

    try:
        publish(staging)
    except OSError as exc:
        if exc.errno != errno.EXDEV:
            raise
        # Stage on the destination filesystem, then publish atomically there.
        name = f".agy-upload-{uuid.uuid4().hex}"
        temporary = name if directory_fd is not None else upload.destination.parent / name
        fd = os.open(temporary, os.O_CREAT | os.O_EXCL | os.O_WRONLY | getattr(os, "O_BINARY", 0),
                     0o600, dir_fd=directory_fd)
        try:
            with os.fdopen(fd, "wb") as target, staging.open("rb") as source:
                shutil.copyfileobj(source, target, CHUNK_SIZE)
            info = staging.stat()
            try:
                os.utime(temporary, ns=(info.st_atime_ns, info.st_mtime_ns), dir_fd=directory_fd)
            except OSError:
                pass
            publish(temporary, directory_fd)
        finally:
            try:
                os.unlink(temporary, dir_fd=directory_fd)
            except FileNotFoundError:
                pass


class TransferManager:
    def __init__(
        self, data_dir: Path, *, ttl: float = TRANSFER_TTL,
        archive_max_bytes: int = ARCHIVE_MAX_BYTES, archive_max_files: int = ARCHIVE_MAX_FILES,
    ):
        if ttl <= 0 or archive_max_bytes < 0 or archive_max_files < 1:
            raise ValueError("Invalid transfer limits")
        self.directory = data_dir / "transfers"
        self.directory.mkdir(parents=True, exist_ok=True, mode=0o700)
        self.ttl = ttl
        self.archive_max_bytes = archive_max_bytes
        self.archive_max_files = archive_max_files
        self._sessions: dict[str, _Session] = {}
        self._building: set[Path] = set()
        self._lock = Lock()
        self._stop = Event()
        self.cleanup()
        self._reaper = Thread(target=self._reap, name="remote-files-reaper", daemon=True)
        self._reaper.start()

    def __enter__(self):
        return self

    def __exit__(self, *_):
        self.close()

    def close(self) -> None:
        self._stop.set()
        self._reaper.join()
        with self._lock:
            sessions = list(self._sessions.items())
        for transfer_id, session in sessions:
            with session.lock:
                if not session.closed:
                    self._discard(transfer_id, session)

    def _register(self, session: _Session) -> str:
        transfer_id = uuid.uuid4().hex
        self._sessions[transfer_id] = session
        return transfer_id

    @contextmanager
    def _session(self, transfer_id: str, session_type: type):
        with self._lock:
            session = self._sessions.get(transfer_id)
        if not isinstance(session, session_type):
            raise ValueError(f"Unknown or expired transfer: {transfer_id}")
        with session.lock:
            if session.closed:
                raise ValueError(f"Unknown or expired transfer: {transfer_id}")
            session.touched = time.monotonic()
            try:
                yield session
            finally:
                session.touched = time.monotonic()

    def _discard(self, transfer_id: str, session: _Session) -> None:
        session.closed = True
        with self._lock:
            self._sessions.pop(transfer_id, None)
        try:
            if isinstance(session, Download):
                session.stream.close()
        finally:
            if session.temporary is not None:
                session.temporary.unlink(missing_ok=True)

    def _reap(self) -> None:
        while not self._stop.wait(min(60, self.ttl)):
            self.cleanup()

    def cleanup(self) -> None:
        """Remove expired sessions and stale staging files left after a process exits."""
        expired = time.monotonic() - self.ttl
        with self._lock:
            sessions = list(self._sessions.items())
        for transfer_id, session in sessions:
            if not session.lock.acquire(blocking=False):
                continue
            try:
                if not session.closed and session.touched < expired:
                    self._discard(transfer_id, session)
            except OSError:
                pass  # The subsequent orphan sweep can retry removing the staging file.
            finally:
                session.lock.release()

        deadline = time.time() - self.ttl
        with self._lock:
            active = self._building | {session.temporary for session in self._sessions.values()}
            try:
                with os.scandir(self.directory) as entries:
                    for entry in entries:
                        try:
                            path = Path(entry.path)
                            info = entry.stat(follow_symlinks=False)
                            if path not in active and not stat.S_ISDIR(info.st_mode) and info.st_mtime < deadline:
                                path.unlink()
                        except OSError:
                            continue
            except OSError:
                pass

    def upload_begin(
        self, target_dir: str, rel_path: str, total_size: int,
        conflict: str = "rename", mtime_ms: int | None = None,
    ) -> dict:
        if total_size < 0:
            raise ValueError("total_size must be non-negative")
        parts = _upload_parts(rel_path)
        with MUTATION_LOCK, self._lock:
            root = directory(target_dir).resolve(strict=True)
            if not os.access(root, os.W_OK | os.X_OK):
                raise PermissionError(f"Upload target directory is not writable: {root}")
            parent = _upload_parent(root, parts[:-1])
            for ancestor in (parent, *parent.parents):
                if ancestor == root:
                    break
                if os.path.lexists(ancestor) and not ancestor.is_dir():
                    raise NotADirectoryError(f"Not a directory: {ancestor}")
            reserved = {session.destination for session in self._sessions.values() if isinstance(session, Upload)}
            destination = conflict_path(parent / parts[-1], conflict, reserved)
            if conflict == "overwrite" and not destination.is_symlink() and destination.is_dir():
                raise IsADirectoryError(f"Cannot overwrite a directory with a file: {destination}")
            root_identity = _identity(root.stat())
            fd, staging = tempfile.mkstemp(prefix="upload-", suffix=".part", dir=self.directory)
            os.close(fd)
            transfer_id = self._register(Upload(
                temporary=Path(staging), size=total_size, root=root, root_identity=root_identity,
                destination=destination, conflict=conflict, mtime_ms=mtime_ms,
            ))
        return {
            "transfer_id": transfer_id, "final_path": str(destination), "final_name": destination.name,
            "chunk_size": CHUNK_SIZE, "total_size": total_size,
        }

    def upload_chunk(self, transfer_id: str, offset: int, data_b64: str) -> dict:
        if len(data_b64) > 4 * ((MAX_UPLOAD_CHUNK + 2) // 3):
            raise ValueError(f"Upload chunk exceeds {MAX_UPLOAD_CHUNK} bytes")
        try:
            data = b64decode(data_b64, validate=True)
        except (ValueError, binascii.Error) as exc:
            raise ValueError("Invalid base64 upload data") from exc
        if len(data) > MAX_UPLOAD_CHUNK:
            raise ValueError(f"Upload chunk exceeds {MAX_UPLOAD_CHUNK} bytes")
        with self._session(transfer_id, Upload) as upload:
            if offset != upload.received:
                raise ValueError(f"Expected upload offset {upload.received}, got {offset}")
            if offset + len(data) > upload.size:
                raise ValueError("Upload exceeds the declared total_size")
            with upload.temporary.open("r+b", buffering=0) as destination:
                destination.seek(offset)
                try:
                    if destination.write(data) != len(data):
                        raise OSError("Short write to upload staging file")
                except OSError:
                    destination.truncate(offset)
                    raise
            upload.received += len(data)
            return {"transfer_id": transfer_id, "received_bytes": upload.received, "total_size": upload.size}

    def upload_commit(self, transfer_id: str) -> dict:
        with self._session(transfer_id, Upload) as upload, MUTATION_LOCK:
            if upload.received != upload.size:
                raise ValueError(f"Upload incomplete: received {upload.received} of {upload.size} bytes")
            with _destination_dir(upload) as fd:
                _publish_upload(upload, fd)
            self._discard(transfer_id, upload)
            return {"ok": True, "entry": file_entry(upload.destination)}

    def upload_abort(self, transfer_id: str) -> dict:
        with self._session(transfer_id, Upload) as upload:
            self._discard(transfer_id, upload)
        return {"ok": True, "transfer_id": transfer_id}

    def download_begin(self, path: str, inline_max_bytes: int = 0, if_version: str | None = None) -> dict:
        """Check the opened file's version, return inline bytes, or start a chunked session."""
        location = absolute_path(path)
        source = open_regular_file(location)
        try:
            st = os.fstat(source.fileno())
            size = st.st_size
            version = _file_version(st)
            not_modified = if_version is not None and if_version == version
            mime = mime_type(location)
            if mime == "application/octet-stream" and location.is_symlink():
                mime = mime_type(location.resolve())
            info = {
                "name": location.name, "path": str(location), "size": size,
                "mime_type": mime, "chunk_size": CHUNK_SIZE, "is_archive": False,
                "version": version, "mtime_ms": int(st.st_mtime * 1000), "not_modified": not_modified,
            }
            if not_modified:
                source.close()
                return {**info, "transfer_id": "", "eof": True}
            if inline_max_bytes > 0 and 0 <= size <= min(inline_max_bytes, CHUNK_SIZE):
                with source:
                    data = source.read(size)
                    if _file_version(os.fstat(source.fileno())) != version:
                        raise OSError(FILE_CHANGED_DURING_READ)
                    if len(data) != size:
                        raise OSError("File shrank during download")
                return {**info, "transfer_id": "", "data_b64": b64encode(data).decode("ascii"), "eof": True}
            with self._lock:
                transfer_id = self._register(Download(size=size, stream=source, version=version))
        except BaseException:
            source.close()
            raise
        return {**info, "transfer_id": transfer_id}

    def download_archive_begin(self, paths: list[str], archive_name: str | None = None) -> dict:
        if not paths:
            raise ValueError("Select at least one file or directory for the archive")
        locations = list(dict.fromkeys(absolute_path(path) for path in paths))
        if archive_name is None:
            archive_name = _zip_component(locations[0].name or "remote-files") if len(locations) == 1 else "remote-files"
        name = validate_name(archive_name)
        if not name.lower().endswith(".zip"):
            name += ".zip"
        with self._lock:
            fd, filename = tempfile.mkstemp(prefix="archive-", suffix=".zip", dir=self.directory)
            os.close(fd)
            staging = Path(filename)
            self._building.add(staging)

        try:
            with zipfile.ZipFile(staging, "w", compression=zipfile.ZIP_DEFLATED) as archive:
                staging_identity = _identity(staging.stat())
                with closing(_archive_entries(locations, staging_identity)) as entries:
                    count = self._write_archive(archive, entries, staging_identity)
            stream = staging.open("rb")
            try:
                st = os.fstat(stream.fileno())
                size = st.st_size
                with self._lock:
                    transfer_id = self._register(Download(
                        size=size, stream=stream, temporary=staging, version=_file_version(st),
                    ))
            except BaseException:
                stream.close()
                raise
        except BaseException:
            staging.unlink(missing_ok=True)
            raise
        finally:
            with self._lock:
                self._building.discard(staging)
        return {
            "transfer_id": transfer_id, "name": name, "size": size, "mime_type": "application/zip",
            "chunk_size": CHUNK_SIZE, "is_archive": True, "file_count": count,
        }

    def _write_archive(
        self, archive: zipfile.ZipFile, entries, staging_identity: tuple[int, int],
    ) -> int:
        file_count = dir_count = total = 0
        for path, name, info in entries:
            if stat.S_ISDIR(info.st_mode):
                dir_count += 1
                if dir_count > self.archive_max_files:
                    raise ValueError(f"Archive exceeds the limit of {self.archive_max_files} directories")
                archive.mkdir(name)
                continue
            if file_count >= self.archive_max_files:
                raise ValueError(f"Archive exceeds the limit of {self.archive_max_files} files")
            if info.st_size > self.archive_max_bytes - total:
                raise ValueError(f"Archive exceeds the limit of {self.archive_max_bytes} uncompressed bytes")
            with open_regular_file(path) as source:
                opened = os.fstat(source.fileno())
                if _identity(opened) == staging_identity:
                    continue
                member = zipfile.ZipInfo(name)
                member.compress_type = zipfile.ZIP_DEFLATED
                member.external_attr = (stat.S_IFREG | 0o644) << 16
                with archive.open(member, "w", force_zip64=True) as destination:
                    while data := source.read(min(CHUNK_SIZE, self.archive_max_bytes - total + 1)):
                        total += len(data)
                        if total > self.archive_max_bytes:
                            raise ValueError(
                                f"Archive exceeds the limit of {self.archive_max_bytes} uncompressed bytes"
                            )
                        destination.write(data)
                if _file_version(os.fstat(source.fileno())) != _file_version(opened):
                    raise OSError(FILE_CHANGED_DURING_READ)
            file_count += 1
        return file_count

    def download_chunk(self, transfer_id: str, offset: int, length: int = CHUNK_SIZE) -> dict:
        if offset < 0 or length < 1:
            raise ValueError("offset must be non-negative and length must be positive")
        length = min(length, MAX_DOWNLOAD_CHUNK)
        with self._session(transfer_id, Download) as download:
            if offset > download.size:
                raise ValueError(f"Download offset exceeds file size: {download.size}")
            download.stream.seek(offset)
            expected = min(length, download.size - offset)
            data = download.stream.read(expected)
            if _file_version(os.fstat(download.stream.fileno())) != download.version:
                self._discard(transfer_id, download)
                raise OSError(FILE_CHANGED_DURING_READ)
            if len(data) != expected:
                raise OSError("File shrank during download")
            return {
                "transfer_id": transfer_id, "offset": offset, "length": len(data),
                "total_size": download.size, "data_b64": b64encode(data).decode("ascii"),
                "eof": offset + len(data) == download.size,
            }

    def download_finish(self, transfer_id: str) -> dict:
        with self._session(transfer_id, Download) as download:
            self._discard(transfer_id, download)
        return {"ok": True, "transfer_id": transfer_id}


def _zip_component(name: str) -> str:
    # Keep members relative on POSIX and Windows, including for undecodable filesystem names.
    clean = name.encode("utf-8", "replace").decode("utf-8")
    clean = re.sub(r'[\\:*?"<>|\x00-\x1f]', "_", clean).rstrip(" .")
    reserved = ntpath.isreserved(clean) if hasattr(ntpath, "isreserved") else PureWindowsPath(clean).is_reserved()
    if reserved:
        clean = "_" + clean
    return clean or "_"


def _archive_entries(locations: list[Path], staging_identity: tuple[int, int]):
    excluded = {staging_identity}

    def entries(paths, prefix):
        used = {}
        for path in paths:
            try:
                info = path.stat()
            except (FileNotFoundError, NotADirectoryError):
                if path.is_symlink():
                    continue
                raise
            except OSError as exc:
                if exc.errno == errno.ELOOP:
                    continue
                raise
            identity = _identity(info)
            is_dir = stat.S_ISDIR(info.st_mode)
            if (
                identity in excluded
                or not (is_dir or stat.S_ISREG(info.st_mode))
            ):
                continue
            base = _zip_component(path.name or "remote-files")
            component = base
            index = used.get(base.casefold(), 1)
            while component.casefold() in used:
                component = numbered_name(base, index)
                index += 1
            used[base.casefold()] = index
            used.setdefault(component.casefold(), 1)
            yield path, prefix + component, info

    stack = [(entries(locations, ""), None, None)]
    try:
        while stack:
            siblings, scan, directory_identity = stack[-1]
            entry = next(siblings, None)
            if entry is None:
                stack.pop()
                if scan is not None:
                    scan.close()
                    excluded.remove(directory_identity)
                continue
            yield entry
            path, name, info = entry
            if stat.S_ISDIR(info.st_mode):
                children = os.scandir(path)
                identity = _identity(info)
                excluded.add(identity)
                stack.append((entries((Path(child.path) for child in children), name + "/"), children, identity))
    finally:
        for _, scan, _ in stack:
            if scan is not None:
                scan.close()
