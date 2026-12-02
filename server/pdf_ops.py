"""Inspect PDFs and rasterize individual pages for the Remote Files app."""

from __future__ import annotations

import json
import math
import os
import re
import shutil
import subprocess
from base64 import b64encode
from collections import OrderedDict
from contextlib import contextmanager
from dataclasses import dataclass
from functools import cached_property
from importlib import import_module
from importlib.util import find_spec
from inspect import signature
from pathlib import Path
from tempfile import TemporaryDirectory, mkstemp
from threading import Lock

from server import fs_ops

DEFAULT_WIDTH = 1000
MIN_WIDTH = 320
MAX_WIDTH = 1800
MAX_HEIGHT = 3200
MAX_IMAGE_BYTES = 480_000
IMAGE_CACHE_BYTES = 32 * 1024 * 1024
INFO_CACHE_SIZE = 32
JPEG_QUALITIES = (82, 70, 58)
MISSING_BACKEND = "PDF preview requires PyMuPDF (pymupdf) or Poppler (pdftoppm/pdfinfo) on the remote host."

_MUPDF_LOCK = Lock()
_DEFAULT_PAGE_SIZE = (612.0, 792.0)
_PAGE_FIELD = re.compile(r"Page(?:\s+(\d+))?\s+(size|rot)\Z")
_PAGE_SIZE = re.compile(r"(\S+)\s+x\s+(\S+)\s+pts\b")

FileKey = tuple[int, int, int, int]
ImageKey = tuple[int, int, int, int, int, int]
PageSize = tuple[float, float]


def _file_key(info: os.stat_result) -> FileKey:
    return info.st_dev, info.st_ino, info.st_mtime_ns, info.st_size


@dataclass(frozen=True)
class _Source:
    path: Path
    info: os.stat_result
    filename: str
    fd: int

    def verify(self) -> None:
        key = _file_key(self.info)
        if _file_key(os.fstat(self.fd)) != key or (
            self.filename == str(self.path) and _file_key(self.path.stat()) != key
        ):
            raise ValueError("PDF changed while it was being read. Try again.")


@contextmanager
def _open_source(path: str):
    location = fs_ops.absolute_path(path)
    with fs_ops.open_regular_file(location) as stream:
        fd = stream.fileno()
        # Keep Linux backends on the validated file if its pathname is replaced.
        fd_path = f"/proc/self/fd/{fd}"
        filename = fd_path if os.path.exists(fd_path) else str(location)
        yield _Source(location, os.fstat(fd), filename, fd)


@dataclass(frozen=True)
class _Info:
    backend: str
    title: str
    pages: tuple[PageSize, ...]


@dataclass(frozen=True)
class _Image:
    page_count: int
    width: int
    height: int
    data_url: str


def _valid_size(width: float, height: float) -> bool:
    return math.isfinite(width) and width > 0 and math.isfinite(height) and height > 0


def _jpeg_size(data: bytes) -> tuple[int, int]:
    if data.startswith(b"\xff\xd8"):
        offset = 2
        while offset < len(data) and data[offset] == 0xFF:
            while offset < len(data) and data[offset] == 0xFF:
                offset += 1
            if offset + 3 > len(data):
                break
            marker = data[offset]
            offset += 1
            length = int.from_bytes(data[offset:offset + 2], "big")
            if marker in (0xDA, 0xD9) or length < 2 or offset + length > len(data):
                break
            if 0xC0 <= marker <= 0xCF and marker not in (0xC4, 0xC8, 0xCC) and length >= 8:
                height = int.from_bytes(data[offset + 3:offset + 5], "big")
                width = int.from_bytes(data[offset + 5:offset + 7], "big")
                if width and height:
                    return width, height
                break
            offset += length
    raise ValueError("PDF renderer did not produce a valid JPEG image.")


class _PyMuPDF:
    def __init__(self, module, native_jpeg: bool):
        self.module = module
        self.native_jpeg = native_jpeg

    @contextmanager
    def _document(self, source: _Source):
        # MuPDF is shared across the MCP thread pool, including for separate documents.
        with _MUPDF_LOCK:
            tools = self.module.TOOLS
            show_errors = tools.mupdf_display_errors()
            show_warnings = tools.mupdf_display_warnings()
            tools.mupdf_display_errors(False)
            tools.mupdf_display_warnings(False)
            try:
                with self.module.open(filename=source.filename, filetype="pdf") as doc:
                    if doc.needs_pass:
                        raise ValueError("Password-protected PDFs cannot be previewed.")
                    if not doc.is_pdf or doc.page_count < 1:
                        raise ValueError("PDF has no pages or is invalid.")
                    yield doc
            except RuntimeError as exc:
                raise ValueError(f"Could not read or render PDF: {exc}") from exc
            finally:
                tools.mupdf_display_errors(show_errors)
                tools.mupdf_display_warnings(show_warnings)

    def inspect(self, source: _Source) -> _Info:
        with self._document(source) as doc:
            title = (doc.metadata or {}).get("title") or ""
            pages = []
            for page in doc:
                rect = page.rect
                if not _valid_size(rect.width, rect.height):
                    raise ValueError("PDF has an invalid page size.")
                pages.append((float(rect.width), float(rect.height)))
        return _Info("pymupdf", title, tuple(pages))

    def render(self, source: _Source, page: int, _size: PageSize, width: int, max_height: int) -> bytes | None:
        with self._document(source) as doc:
            pdf_page = doc.load_page(page - 1)
            rect = pdf_page.rect
            if not _valid_size(rect.width, rect.height):
                raise ValueError("PDF has an invalid page size.")
            scale = min(width / rect.width, max_height / rect.height)
            # Preserve at least one pixel on each axis for very narrow or short pages.
            matrix = self.module.Matrix(max(scale, 1 / rect.width), max(scale, 1 / rect.height))
            pixmap = pdf_page.get_pixmap(matrix=matrix, alpha=False)
            for quality in JPEG_QUALITIES:
                if self.native_jpeg:
                    data = pixmap.tobytes("jpeg", jpg_quality=quality)
                else:
                    data = pixmap.pil_tobytes(format="JPEG", quality=quality)
                if len(data) <= MAX_IMAGE_BYTES:
                    return data
        return None


def _parse_pdfinfo(output: str) -> _Info:
    fields = {}
    sizes = {}
    rotations = {}
    for line in output.splitlines():
        field, separator, value = line.partition(":")
        if not separator:
            continue
        value = value.strip()
        match = _PAGE_FIELD.fullmatch(field)
        if match:
            number = int(match[1]) if match[1] else 0
            if match[2] == "rot":
                rotations[number] = int(value)
            elif size := _PAGE_SIZE.match(value):
                dimensions = float(size[1]), float(size[2])
                if _valid_size(*dimensions):
                    sizes[number] = dimensions
        else:
            fields[field] = value

    count = int(fields.get("Pages", "0"))
    if count < 1:
        raise ValueError("PDF has no pages or is invalid.")
    pages = []
    for number in range(1, count + 1):
        width, height = sizes.get(number, sizes.get(0, _DEFAULT_PAGE_SIZE))
        if rotations.get(number, rotations.get(0, 0)) % 180 == 90:
            width, height = height, width
        pages.append((width, height))
    return _Info("poppler", fields.get("Title", ""), tuple(pages))


class _Poppler:
    def __init__(self, pdfinfo: str, pdftoppm: str, data_dir: Path | None):
        self.pdfinfo = pdfinfo
        self.pdftoppm = pdftoppm
        self.data_dir = data_dir

    def _run(self, source: _Source, command: list[str]) -> str:
        inherited = (source.fd,) if source.filename != str(source.path) else ()
        try:
            result = subprocess.run(
                command, capture_output=True, encoding="utf-8", errors="replace",
                env={**os.environ, "LC_ALL": "C"}, pass_fds=inherited, timeout=30,
            )
        except subprocess.TimeoutExpired as exc:
            raise ValueError(f"Poppler PDF operation timed out ({Path(command[0]).name}).") from exc
        if result.returncode:
            detail = result.stderr.strip()
            raise ValueError(f"Poppler could not read or render PDF: {detail[:300] or 'Unknown error'}")
        return result.stdout

    def inspect(self, source: _Source) -> _Info:
        # pdfinfo bounds the last page to the document length, so one call lists all page sizes.
        output = self._run(source, [self.pdfinfo, "-enc", "UTF-8", "-f", "1", "-l", "2147483647", source.filename])
        return _parse_pdfinfo(output)

    def render(self, source: _Source, page: int, size: PageSize, width: int, max_height: int) -> bytes | None:
        page_width, page_height = size
        scale_x, scale_y = str(width), "-1"
        if width / page_width > max_height / page_height:
            scale_x, scale_y = "-1", str(max_height)
        with TemporaryDirectory(prefix="pdf-", dir=self.data_dir) as directory:
            prefix = Path(directory) / "page"
            output = prefix.with_suffix(".jpg")
            for quality in JPEG_QUALITIES:
                self._run(source, [
                    self.pdftoppm, "-jpeg", "-jpegopt", f"quality={quality}", "-singlefile", "-cropbox",
                    "-f", str(page), "-l", str(page), "-scale-dimension-before-rotation",
                    "-scale-to-x", scale_x, "-scale-to-y", scale_y,
                    "-W", str(width), "-H", str(max_height), source.filename, str(prefix),
                ])
                with output.open("rb") as image:
                    data = image.read(MAX_IMAGE_BYTES + 1)
                if len(data) <= MAX_IMAGE_BYTES:
                    return data
        return None


class PdfRenderer:
    def __init__(self, data_dir: Path | None = None):
        self._data_dir = data_dir
        self._cache_lock = Lock()
        # Coordinate misses for the same PDF without holding the cache lock during I/O.
        self._work_locks = tuple(Lock() for _ in range(16))
        self._infos: OrderedDict[FileKey, _Info] = OrderedDict()
        self._images: OrderedDict[ImageKey, _Image] = OrderedDict()
        self._image_bytes = 0

    @cached_property
    def _backend(self) -> _PyMuPDF | _Poppler:
        for name in ("pymupdf", "fitz"):
            try:
                module = import_module(name)
            except (ImportError, OSError, RuntimeError):
                continue
            if hasattr(module, "TOOLS") and hasattr(module, "Pixmap") and hasattr(module, "open"):
                native_jpeg = "jpg_quality" in signature(module.Pixmap.tobytes).parameters
                if native_jpeg or find_spec("PIL") is not None:
                    return _PyMuPDF(module, native_jpeg)
        pdfinfo, pdftoppm = shutil.which("pdfinfo"), shutil.which("pdftoppm")
        if pdfinfo and pdftoppm:
            return _Poppler(pdfinfo, pdftoppm, self._data_dir)
        raise ValueError(MISSING_BACKEND)

    def _cached_info(self, key: FileKey) -> _Info | None:
        with self._cache_lock:
            info = self._infos.get(key)
            if info is not None:
                self._infos.move_to_end(key)
            return info

    def _load_info(self, source: _Source, key: FileKey) -> _Info:
        info = self._cached_info(key)
        if info is None:
            info = self._backend.inspect(source)
            source.verify()
            with self._cache_lock:
                self._infos[key] = info
                if len(self._infos) > INFO_CACHE_SIZE:
                    self._infos.popitem(last=False)
        return info

    def _cached_image(self, key: ImageKey) -> _Image | None:
        with self._cache_lock:
            image = self._images.get(key)
            if image is not None:
                self._images.move_to_end(key)
            return image

    def _store_image(self, key: ImageKey, image: _Image) -> None:
        with self._cache_lock:
            self._images[key] = image
            self._image_bytes += len(image.data_url)
            while self._image_bytes > IMAGE_CACHE_BYTES:
                _, evicted = self._images.popitem(last=False)
                self._image_bytes -= len(evicted.data_url)

    def _recent_path(self) -> Path | None:
        return self._data_dir / "recent_pdfs.json" if self._data_dir is not None else None

    def record_recent(self, path: Path) -> None:
        store = self._recent_path()
        if store is None:
            return
        key = str(path)
        with fs_ops.MUTATION_LOCK:
            items = self._read_recent(store)
            items = [item for item in items if item["path"] != key]
            items.insert(0, {"path": key, "name": path.name})
            items = items[:12]
            store.parent.mkdir(parents=True, exist_ok=True)
            fd, tmp_name = mkstemp(prefix=".recent-pdfs-", dir=store.parent)
            temporary = Path(tmp_name)
            try:
                with os.fdopen(fd, "w", encoding="utf-8") as stream:
                    json.dump(items, stream, indent=2)
                    stream.write("\n")
                    stream.flush()
                os.replace(temporary, store)
            finally:
                temporary.unlink(missing_ok=True)

    @staticmethod
    def _read_recent(store: Path) -> list[dict]:
        try:
            raw = json.loads(store.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return []
        if not isinstance(raw, list):
            return []
        return [
            {"path": item["path"], "name": item["name"]}
            for item in raw
            if isinstance(item, dict) and isinstance(item.get("path"), str) and isinstance(item.get("name"), str)
        ]

    def recent_pdfs(self) -> list[dict]:
        store = self._recent_path()
        if store is None:
            return []
        with fs_ops.MUTATION_LOCK:
            items = self._read_recent(store)
        return [
            {"path": item["path"], "name": item["name"], "exists": os.path.isfile(item["path"])}
            for item in items
        ]

    def info(self, path: str) -> dict:
        with _open_source(path) as source:
            key = _file_key(source.info)
            info = self._cached_info(key)
            if info is None:
                with self._work_locks[hash(key) % len(self._work_locks)]:
                    info = self._load_info(source, key)
            return {
                "path": str(source.path), "name": source.path.name,
                "size": source.info.st_size, "mtime_ms": source.info.st_mtime_ns // 1_000_000,
                "page_count": len(info.pages), "pages": [{"width": w, "height": h} for w, h in info.pages],
                "backend": info.backend, "title": info.title,
            }

    def page(self, path: str, page: int, width: int = DEFAULT_WIDTH) -> dict:
        if type(page) is not int or page < 1:
            raise ValueError("page must be a positive integer")
        if type(width) is not int or width < 1:
            raise ValueError("width must be a positive integer")
        width = min(MAX_WIDTH, max(MIN_WIDTH, width))
        with _open_source(path) as source:
            key = _file_key(source.info)
            image_key = (*key, page, width)
            image = self._cached_image(image_key)
            cached = image is not None
            if image is None:
                with self._work_locks[hash(key) % len(self._work_locks)]:
                    image = self._cached_image(image_key)
                    cached = image is not None
                    if image is None:
                        info = self._load_info(source, key)
                        if page > len(info.pages):
                            raise ValueError(f"page must be between 1 and {len(info.pages)}")
                        image = self._render(source, page, info, width)
                        self._store_image(image_key, image)
            return {
                "path": str(source.path), "page": page, "page_count": image.page_count,
                "width": image.width, "height": image.height, "mime_type": "image/jpeg",
                "data_url": image.data_url, "cached": cached,
            }

    def _render(self, source: _Source, page: int, info: _Info, width: int) -> _Image:
        size = info.pages[page - 1]
        for divisor in (1, 2):
            source.verify()
            data = self._backend.render(source, page, size, width // divisor, MAX_HEIGHT // divisor)
            if data is not None:
                actual_width, actual_height = _jpeg_size(data)
                if actual_width > MAX_WIDTH or actual_height > MAX_HEIGHT:
                    raise ValueError("Rendered PDF page exceeds the pixel limits.")
                source.verify()
                data_url = f"data:image/jpeg;base64,{b64encode(data).decode('ascii')}"
                return _Image(len(info.pages), actual_width, actual_height, data_url)
        raise ValueError("Rendered PDF page exceeds the preview size limit.")
