"""Remote Files MCP App server using newline-delimited JSON-RPC on stdio."""

from __future__ import annotations

import argparse
import json
import logging
import os
import sys
from concurrent.futures import Future, ThreadPoolExecutor
from pathlib import Path
from threading import Lock
from urllib.parse import unquote, urlparse

PLUGIN_ROOT = Path(__file__).resolve().parent.parent
if not __package__:
    sys.path.insert(0, str(PLUGIN_ROOT))

from server import fs_ops
from server.pdf_ops import DEFAULT_WIDTH, PdfRenderer
from server.transfer import ARCHIVE_MAX_BYTES, ARCHIVE_MAX_FILES, TransferManager

APP_URI = "ui://agy-remote-files/app.html"
APP_MIME = "text/html;profile=mcp-app"
APP_META = {"ui": {"prefersBorder": False}}
APP_TOOL_META = {"ui": {"visibility": ["app"]}}
PROTOCOL_VERSION = "2025-11-25"
SUPPORTED_PROTOCOLS = {PROTOCOL_VERSION, "2025-06-18", "2025-03-26", "2024-11-05"}
INITIAL_LISTING_BYTES = 256 * 1024
_APP_HTML_CACHE: tuple[Path, int, int, str] | None = None
_APP_HTML_LOCK = Lock()

RESOURCE = {
    "uri": APP_URI, "name": "Remote Files", "mimeType": APP_MIME, "_meta": APP_META,
}


def load_app_html() -> str:
    global _APP_HTML_CACHE
    default = PLUGIN_ROOT / "assets" / "app.html"
    override = os.environ.get("REMOTE_FILES_APP_HTML")
    for path in (Path(override).expanduser(), default) if override else (default,):
        try:
            stat_info = path.stat()
        except OSError:
            continue
        with _APP_HTML_LOCK:
            cached = _APP_HTML_CACHE
            if (
                cached is not None
                and cached[0] == path
                and cached[1] == stat_info.st_mtime_ns
                and cached[2] == stat_info.st_size
            ):
                return cached[3]
        try:
            content = path.read_text(encoding="utf-8")
        except (OSError, UnicodeError):
            continue
        with _APP_HTML_LOCK:
            _APP_HTML_CACHE = (path, stat_info.st_mtime_ns, stat_info.st_size, content)
        return content
    return (
        '<!doctype html><html lang="en"><meta charset="utf-8"><title>Remote Files</title>'
        '<h1>Remote Files UI unavailable</h1>'
        '<p>Install the bundled assets/app.html or set REMOTE_FILES_APP_HTML to a built UI file.</p>'
        '</html>'
    )


def _schema(kind: str, **keywords) -> dict:
    return {"type": kind, **keywords}


STRING = _schema("string")
BOOL = _schema("boolean")
INTEGER = _schema("integer")
NONNEGATIVE = _schema("integer", minimum=0)
POSITIVE = _schema("integer", minimum=1)
STRINGS = _schema("array", items=STRING)
CONFLICT = _schema("string", enum=["rename", "overwrite", "error"])


def _tool(name: str, description: str, properties: dict, required=(), *, model=False, title: str = "Remote Files") -> dict:
    schema = {"type": "object", "additionalProperties": False, "properties": properties}
    if required:
        schema["required"] = list(required)
    meta = APP_TOOL_META
    if model:
        meta = {
            "ui": {"resourceUri": APP_URI},
            "com.google.antigravity/ui": {
                "entrypoints": [
                    {"type": "aux_pane", "title": title},
                    {"type": "global", "title": title},
                ],
            },
        }
    return {"name": name, "description": description, "inputSchema": schema, "_meta": meta}


TOOLS = {
    tool["name"]: tool for tool in [
        _tool(
            "open_remote_files", "Open the interactive Remote Files panel in Antigravity.",
            {"path": _schema("string", description="Optional initial directory path on the remote server.")},
            model=True, title="Remote Files",
        ),
        _tool("rf_host_info", "Get remote host information and filesystem roots.", {}),
        _tool("rf_list_dir", "List files and directories.", {
            "path": STRING, "show_hidden": BOOL, "filter": STRING, "limit": POSITIVE,
            "sort_by": _schema("string", enum=["name", "size", "mtime", "kind"]),
            "sort_dir": _schema("string", enum=["asc", "desc"]),
        }),
        _tool("rf_complete_dirs", "List remote directories matching a partial path.", {
            "input": STRING, "include_hidden": BOOL, "limit": POSITIVE,
        }, ("input",)),
        _tool("rf_search", "Search filenames and relative paths.", {
            "root": STRING, "query": STRING, "max_results": POSITIVE, "show_hidden": BOOL,
        }, ("root", "query")),
        _tool("rf_preview", "Preview a remote file.", {
            "path": STRING, "max_bytes": POSITIVE,
        }, ("path",)),
        _tool("rf_pdf_info", "Get PDF metadata and per-page dimensions.", {"path": STRING}, ("path",)),
        _tool("rf_pdf_page", "Render one page of a PDF as a JPEG.", {
            "path": STRING, "page": POSITIVE, "width": {**POSITIVE, "default": DEFAULT_WIDTH},
        }, ("path", "page")),
        _tool("rf_mkdir", "Create a directory.", {
            "parent_dir": STRING, "name": STRING,
        }, ("parent_dir", "name")),
        _tool("rf_rename", "Rename a file or directory.", {
            "path": STRING, "new_name": STRING,
        }, ("path", "new_name")),
        _tool("rf_move", "Move remote files or directories into a directory.", {
            "sources": STRINGS, "target_dir": STRING, "conflict": CONFLICT,
        }, ("sources", "target_dir")),
        _tool("rf_delete", "Delete remote files, directories, or symlinks.", {
            "paths": STRINGS,
        }, ("paths",)),
        _tool("rf_bookmarks", "List, add, or remove saved remote locations.", {
            "action": _schema("string", enum=["list", "add", "remove"]), "path": STRING, "label": STRING,
        }, ("action",)),
        _tool("rf_upload_begin", "Reserve a destination for a chunked upload.", {
            "target_dir": STRING, "rel_path": STRING, "total_size": NONNEGATIVE,
            "conflict": CONFLICT, "mtime_ms": INTEGER,
        }, ("target_dir", "rel_path", "total_size")),
        _tool("rf_upload_chunk", "Append a base64-encoded chunk to an upload.", {
            "transfer_id": STRING, "offset": NONNEGATIVE, "data_b64": STRING,
        }, ("transfer_id", "offset", "data_b64")),
        _tool("rf_upload_commit", "Publish a completed upload.", {
            "transfer_id": STRING,
        }, ("transfer_id",)),
        _tool("rf_upload_abort", "Discard an upload and its staged data.", {
            "transfer_id": STRING,
        }, ("transfer_id",)),
        _tool("rf_download_begin", "Start a chunked download of a remote file.", {
            "path": STRING,
        }, ("path",)),
        _tool("rf_download_archive_begin", "Create a downloadable ZIP of selected paths.", {
            "paths": STRINGS, "archive_name": STRING,
        }, ("paths",)),
        _tool("rf_download_chunk", "Read a base64-encoded chunk of a download.", {
            "transfer_id": STRING, "offset": NONNEGATIVE, "length": POSITIVE,
        }, ("transfer_id", "offset")),
        _tool("rf_download_finish", "Close a download and remove any temporary archive.", {
            "transfer_id": STRING,
        }, ("transfer_id",)),
    ]
}


class RpcError(Exception):
    def __init__(self, code: int, message: str):
        super().__init__(message)
        self.code = code


def _check_value(name: str, value, schema: dict) -> None:
    types = {"string": str, "integer": int, "boolean": bool, "array": list}
    if type(value) is not types[schema["type"]]:
        raise ValueError(f"{name} must be of type {schema['type']}")
    if "enum" in schema and value not in schema["enum"]:
        raise ValueError(f"{name} must be one of {', '.join(schema['enum'])}")
    if "minimum" in schema and value < schema["minimum"]:
        raise ValueError(f"{name} must be at least {schema['minimum']}")
    if "items" in schema:
        for index, item in enumerate(value):
            _check_value(f"{name}[{index}]", item, schema["items"])


def _check_arguments(arguments: dict, schema: dict) -> None:
    properties = schema["properties"]
    for name in schema.get("required", ()):
        if name not in arguments:
            raise ValueError(f"Missing argument: {name}")
    for name, value in arguments.items():
        if name not in properties:
            raise ValueError(f"Unexpected argument: {name}")
        _check_value(name, value, properties[name])


def _json(value) -> str:
    return json.dumps(value, separators=(",", ":"), allow_nan=False)


def _tool_result(payload: dict, text: str, *, is_error: bool = False) -> dict:
    result = {"content": [{"type": "text", "text": text}], "structuredContent": payload}
    if is_error:
        result["isError"] = True
    return result


class Server:
    def __init__(self, transfers: TransferManager, bookmarks: fs_ops.Bookmarks):
        self.transfers = transfers
        self.bookmarks = bookmarks
        self.data_dir = transfers.directory.parent
        self.pdf_renderer = PdfRenderer(self.data_dir)
        self.write_lock = Lock()
        self._client_lock = Lock()
        self._roots_query_lock = Lock()
        self._client_supports_roots = False
        self._roots_loaded = False
        self._mcp_roots: list[str] = []
        self._pending_seq = 0
        self._pending_responses: dict[str, Future] = {}
        self.handlers = {
            "open_remote_files": self.open_remote_files,
            "rf_host_info": self._host_info,
            "rf_list_dir": self._list_dir,
            "rf_complete_dirs": fs_ops.complete_dirs,
            "rf_search": fs_ops.search,
            "rf_preview": fs_ops.preview,
            "rf_pdf_info": self._pdf_info,
            "rf_pdf_page": self.pdf_renderer.page,
            "rf_mkdir": fs_ops.mkdir,
            "rf_rename": fs_ops.rename,
            "rf_move": fs_ops.move,
            "rf_delete": fs_ops.delete,
            "rf_bookmarks": self.bookmarks,
            "rf_upload_begin": transfers.upload_begin,
            "rf_upload_chunk": transfers.upload_chunk,
            "rf_upload_commit": transfers.upload_commit,
            "rf_upload_abort": transfers.upload_abort,
            "rf_download_begin": transfers.download_begin,
            "rf_download_archive_begin": transfers.download_archive_begin,
            "rf_download_chunk": transfers.download_chunk,
            "rf_download_finish": transfers.download_finish,
        }

    @staticmethod
    def _file_uri_to_path(uri: str) -> str | None:
        if not isinstance(uri, str) or not uri.startswith("file://"):
            return None
        parsed = urlparse(uri)
        if parsed.scheme != "file":
            return None
        path = unquote(parsed.path)
        if os.name == "nt" and len(path) >= 3 and path[0] == "/" and path[2] == ":":
            path = path[1:]
        return path or None

    def _query_mcp_roots(self) -> list[str]:
        with self._client_lock:
            if not self._client_supports_roots:
                return []
            if self._roots_loaded:
                return list(self._mcp_roots)
        with self._roots_query_lock:
            with self._client_lock:
                if not self._client_supports_roots:
                    return []
                if self._roots_loaded:
                    return list(self._mcp_roots)
                self._pending_seq += 1
                request_id = f"rf-roots-{self._pending_seq}"
                future: Future = Future()
                self._pending_responses[request_id] = future
            try:
                self.write({"id": request_id, "method": "roots/list"})
                response = future.result(timeout=0.3)
            except Exception:
                with self._client_lock:
                    self._pending_responses.pop(request_id, None)
                    self._roots_loaded = True
                return []
            roots: list[str] = []
            raw_roots = response.get("roots") if isinstance(response, dict) else None
            if isinstance(raw_roots, list):
                for item in raw_roots:
                    uri = item.get("uri") if isinstance(item, dict) else None
                    converted = self._file_uri_to_path(uri) if isinstance(uri, str) else None
                    if converted:
                        roots.append(converted)
            with self._client_lock:
                self._mcp_roots = roots
                self._roots_loaded = True
            return list(roots)

    def _hook_workspaces(self) -> list[str]:
        store = self.data_dir / "active_workspace.json"
        try:
            raw = json.loads(store.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return []
        if not isinstance(raw, dict):
            return []
        result: list[str] = []
        for key in ("workspaces", "recent_workspaces"):
            items = raw.get(key)
            if isinstance(items, list):
                for item in items:
                    if isinstance(item, str) and item.strip() and item not in result:
                        result.append(item)
        primary = raw.get("workspace")
        if isinstance(primary, str) and primary.strip() and primary not in result:
            result.insert(0, primary)
        return result

    def _active_workspaces(self) -> tuple[list[str], bool]:
        mcp_roots = self._query_mcp_roots()
        combined: list[str] = []
        for path in (*mcp_roots, *self._hook_workspaces()):
            if path not in combined:
                combined.append(path)
        return combined, bool(mcp_roots)

    def _host_info(self) -> dict:
        workspaces, live_root = self._active_workspaces()
        return fs_ops.host_info(workspaces, live_root=live_root)

    def _list_dir(self, path: str | None = None, **kwargs) -> dict:
        target = path if path is not None else self._host_info()["cwd"]
        return fs_ops.list_dir(target, **kwargs)

    def _record_active_workspace(self, path: str) -> None:
        try:
            resolved = Path(path).expanduser().resolve(strict=True)
        except (OSError, RuntimeError, ValueError):
            return
        if not resolved.is_dir():
            return
        try:
            plugins_dir = (Path.home() / ".gemini" / "config" / "plugins").resolve()
            if resolved.is_relative_to(plugins_dir):
                return
        except OSError:
            pass
        store = self.data_dir / "active_workspace.json"
        existing = self._hook_workspaces()
        merged: list[str] = []
        seen: set[str] = set()
        for item in (str(resolved), *existing):
            if item not in seen and os.path.isdir(item):
                seen.add(item)
                merged.append(item)
            if len(merged) >= 8:
                break
        try:
            store.parent.mkdir(parents=True, exist_ok=True)
            import tempfile
            fd, tmp = tempfile.mkstemp(prefix=".workspace-", dir=store.parent)
            temporary = Path(tmp)
            try:
                with os.fdopen(fd, "w", encoding="utf-8") as stream:
                    json.dump({
                        "workspace": str(resolved),
                        "workspaces": [str(resolved)],
                        "recent_workspaces": merged,
                    }, stream, indent=2)
                    stream.write("\n")
                    stream.flush()
                os.replace(temporary, store)
            finally:
                temporary.unlink(missing_ok=True)
        except OSError:
            pass

    def open_remote_files(self, path: str | None = None) -> dict:
        if path is not None:
            self._record_active_workspace(path)
        host = self._host_info()
        listing = fs_ops.list_dir(path if path is not None else host["cwd"], limit=400)
        result = {
            "view": "explorer", "host_info": host, "listing": listing,
            "bookmarks": self.bookmarks("list")["bookmarks"],
        }
        entries, listing["entries"] = listing["entries"], []
        remaining = INITIAL_LISTING_BYTES - len(_json(result))
        for entry in entries:
            remaining -= len(_json(entry)) + 1
            if remaining < 0:
                listing["truncated"] = True
                break
            listing["entries"].append(entry)
        return result

    def _pdf_info(self, path: str) -> dict:
        result = self.pdf_renderer.info(path)
        try:
            self.pdf_renderer.record_recent(Path(result["path"]))
        except OSError:
            pass
        return result

    def call_tool(self, params: dict) -> dict:
        name = params.get("name")
        arguments = params.get("arguments", {})
        if not isinstance(name, str) or name not in TOOLS:
            raise RpcError(-32602, "Unknown or missing tool name")
        if not isinstance(arguments, dict):
            raise RpcError(-32602, "Tool arguments must be an object")
        try:
            _check_arguments(arguments, TOOLS[name]["inputSchema"])
            result = self.handlers[name](**arguments)
        except (OSError, ValueError) as exc:
            message = str(exc)
            return _tool_result({"error": message}, message, is_error=True)
        message = "Opened the Remote Files panel." if name == "open_remote_files" else "Remote Files operation completed."
        return _tool_result(result, message)

    def dispatch(self, method: str, params: dict) -> dict:
        if method == "initialize":
            requested = params.get("protocolVersion", PROTOCOL_VERSION)
            if not isinstance(requested, str):
                raise RpcError(-32602, "protocolVersion must be a string")
            capabilities = params.get("capabilities")
            with self._client_lock:
                self._client_supports_roots = isinstance(capabilities, dict) and "roots" in capabilities
                self._roots_loaded = False
                self._mcp_roots = []
            return {
                "protocolVersion": requested if requested in SUPPORTED_PROTOCOLS else PROTOCOL_VERSION,
                "capabilities": {"tools": {}, "resources": {}},
                "serverInfo": {"name": "agy-remote-files", "version": "0.1.0"},
            }
        if method == "ping":
            return {}
        if method == "tools/list":
            return {"tools": list(TOOLS.values())}
        if method == "tools/call":
            return self.call_tool(params)
        if method == "resources/list":
            return {"resources": [RESOURCE]}
        if method == "resources/templates/list":
            return {"resourceTemplates": []}
        if method == "resources/read":
            uri = params.get("uri")
            if not isinstance(uri, str):
                raise RpcError(-32602, "Resource URI must be a string")
            if uri != APP_URI:
                raise RpcError(-32002, f"Resource not found: {uri}")
            return {"contents": [{"uri": APP_URI, "mimeType": APP_MIME, "text": load_app_html(), "_meta": APP_META}]}
        raise RpcError(-32601, f"Method not found: {method}")

    def write(self, message: dict) -> None:
        line = _json({"jsonrpc": "2.0", **message})
        with self.write_lock:
            sys.stdout.write(line + "\n")
            sys.stdout.flush()

    def error(self, request_id, code: int, message: str) -> None:
        self.write({"id": request_id, "error": {"code": code, "message": message}})

    def answer(self, request_id, method: str, params: dict) -> None:
        try:
            result = self.dispatch(method, params)
        except RpcError as exc:
            self.error(request_id, exc.code, str(exc))
        except Exception:
            logging.exception("Unexpected error handling %s", method)
            self.error(request_id, -32603, "Internal error")
        else:
            self.write({"id": request_id, "result": result})

    def serve(self) -> None:
        try:
            with ThreadPoolExecutor(max_workers=16) as executor:
                for line in sys.stdin:
                    if not line.strip():
                        continue
                    try:
                        request = json.loads(line, parse_constant=_reject_constant)
                    except (ValueError, RecursionError):
                        self.error(None, -32700, "Parse error")
                        continue
                    if not isinstance(request, dict) or request.get("jsonrpc") != "2.0":
                        self.error(None, -32600, "Invalid Request")
                        continue
                    if "method" not in request and "id" in request and ("result" in request or "error" in request):
                        resp_id = request["id"]
                        with self._client_lock:
                            pending = self._pending_responses.pop(resp_id, None)
                        if pending is not None and not pending.done():
                            if "result" in request:
                                pending.set_result(request["result"])
                            else:
                                pending.set_exception(RuntimeError(str(request.get("error"))))
                        continue
                    if (
                        not isinstance(request.get("method"), str)
                        or type(request.get("id")) not in {str, int, type(None)}
                    ):
                        self.error(None, -32600, "Invalid Request")
                        continue
                    if "id" not in request:
                        if request["method"] == "notifications/roots/list_changed":
                            with self._client_lock:
                                self._roots_loaded = False
                        continue
                    request_id = request["id"]
                    method = request["method"]
                    params = request.get("params", {})
                    if not isinstance(params, dict):
                        self.error(request_id, -32602, "Invalid params")
                        continue
                    if method == "initialize":
                        self.answer(request_id, method, params)
                    else:
                        executor.submit(self.answer, request_id, method, params)
        finally:
            with self._client_lock:
                for pending in self._pending_responses.values():
                    if not pending.done():
                        pending.set_exception(EOFError("stdin closed"))
                self._pending_responses.clear()


def _reject_constant(value: str) -> None:
    raise ValueError(f"Invalid JSON constant: {value}")


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--data-dir", required=True, type=Path, help="Plugin data directory")
    parser.add_argument("--archive-max-bytes", type=int, default=ARCHIVE_MAX_BYTES)
    parser.add_argument("--archive-max-files", type=int, default=ARCHIVE_MAX_FILES)
    args = parser.parse_args()
    sys.stdin.reconfigure(encoding="utf-8", errors="surrogateescape")
    sys.stdout.reconfigure(encoding="utf-8")
    sys.stderr.reconfigure(encoding="utf-8", errors="backslashreplace")
    data_dir = args.data_dir.expanduser().resolve()
    with TransferManager(
        data_dir, archive_max_bytes=args.archive_max_bytes, archive_max_files=args.archive_max_files,
    ) as transfers:
        Server(transfers, fs_ops.Bookmarks(data_dir)).serve()


if __name__ == "__main__":
    main()
