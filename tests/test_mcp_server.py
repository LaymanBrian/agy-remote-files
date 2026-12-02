import base64
import json
import os
import queue
import shutil
import subprocess
import sys
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Thread
from unittest.mock import patch
from xml.etree import ElementTree

from scripts import install
from server import mcp_server
from server.pdf_ops import MAX_IMAGE_BYTES, MISSING_BACKEND
from tests.test_pdf_ops import write_pdf

ROOT = Path(__file__).resolve().parent.parent
APP_HTML = "<!doctype html><title>测试 Remote Files</title>"


class AppResourceTests(unittest.TestCase):
    def test_default_app_and_missing_app_fallback(self):
        with TemporaryDirectory() as directory:
            root = Path(directory)
            with patch.object(mcp_server, "PLUGIN_ROOT", root), patch.dict(
                os.environ, {"REMOTE_FILES_APP_HTML": str(root / "missing.html")},
            ):
                self.assertIn("Remote Files UI unavailable", mcp_server.load_app_html())
                (root / "assets").mkdir()
                (root / "assets" / "app.html").write_text(APP_HTML, encoding="utf-8")
                self.assertEqual(mcp_server.load_app_html(), APP_HTML)


class BundleTests(unittest.TestCase):
    def test_metadata_and_logo(self):
        plugin = json.loads((ROOT / "plugin.json").read_text(encoding="utf-8"))
        self.assertEqual(set(plugin), {"name", "displayName", "description", "version", "logo", "suggestedPrompts"})
        self.assertEqual(plugin["name"], "agy-remote-files")
        self.assertEqual(plugin["version"], "0.1.0")
        self.assertEqual(len(plugin["suggestedPrompts"]), 3)
        logo = ElementTree.parse(ROOT / plugin["logo"]).getroot()
        self.assertEqual(logo.get("viewBox"), "0 0 128 128")

    def test_installer_copy_and_symlink_modes(self):
        root = Path(self.enterContext(TemporaryDirectory()))
        source = root / "source"
        source.mkdir()
        for filename in (*install.FILES, "mcp_config.json"):
            shutil.copy2(ROOT / filename, source / filename)
        for directory in install.DIRECTORIES:
            shutil.copytree(ROOT / directory, source / directory, ignore=shutil.ignore_patterns("app.html", "__pycache__"))
        (source / "assets" / "app.html").write_text(APP_HTML, encoding="utf-8")
        (source / "server" / "__pycache__").mkdir()
        target = root / "installed"
        with patch.object(install, "SOURCE", source):
            install.install(target)
            for directory in install.DIRECTORIES:
                self.assertTrue((target / directory).is_dir())
                self.assertFalse((target / directory).is_symlink())
            self.assertFalse((target / "server" / "__pycache__").exists())
            self.assertEqual((target / "assets" / "app.html").read_text(encoding="utf-8"), APP_HTML)
            data = target / "data"
            data.mkdir()
            install.install(target, symlink=True)
            for directory in install.DIRECTORIES:
                self.assertTrue((target / directory).is_symlink())
                self.assertEqual((target / directory).resolve(), source / directory)
            install.install(target)
            self.assertFalse((target / "server").is_symlink())
            self.assertTrue(data.is_dir())

        config = json.loads((target / "mcp_config.json").read_text(encoding="utf-8"))["mcpServers"]["remote_files"]
        self.assertEqual(config["command"], sys.executable)
        self.assertEqual(config["args"], ["${PLUGIN_ROOT}/server/mcp_server.py", "--data-dir", "${PLUGIN_DATA}"])


class McpServerTests(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(TemporaryDirectory()))
        app = self.root / "fixture.html"
        app.write_text(APP_HTML, encoding="utf-8")
        self.process = subprocess.Popen(
            [sys.executable, "server/mcp_server.py", "--data-dir", str(self.root / "data")],
            cwd=ROOT, env={**os.environ, "REMOTE_FILES_APP_HTML": str(app), "PYTHONDONTWRITEBYTECODE": "1"},
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
            text=True, encoding="utf-8",
        )
        self.responses = queue.Queue()
        self.reader = Thread(target=self.read_stdout, daemon=True)
        self.reader.start()
        self.addCleanup(self.close_process)
        self.request_id = 0

    def read_stdout(self):
        for line in self.process.stdout:
            self.responses.put(line)
        self.responses.put(None)

    def close_process(self):
        self.process.stdin.close()
        try:
            self.process.wait(timeout=10)
        except subprocess.TimeoutExpired:
            self.process.kill()
            self.process.wait()
        finally:
            self.reader.join(timeout=5)
            self.process.stdout.close()
            stderr = self.process.stderr.read()
            self.process.stderr.close()
        self.assertEqual(self.process.returncode, 0, stderr)
        self.assertEqual(stderr, "")

    def send(self, message):
        self.process.stdin.write(json.dumps({"jsonrpc": "2.0", **message}) + "\n")
        self.process.stdin.flush()

    def receive(self):
        line = self.responses.get(timeout=10)
        self.assertIsNotNone(line, "MCP subprocess exited before replying")
        response = json.loads(line)
        self.assertEqual(response["jsonrpc"], "2.0")
        return response

    def request(self, method, params=None):
        self.request_id += 1
        self.send({"id": self.request_id, "method": method, "params": params or {}})
        response = self.receive()
        self.assertEqual(response["id"], self.request_id)
        return response

    def call(self, name, **arguments):
        reply = self.request("tools/call", {"name": name, "arguments": arguments})
        self.assertNotIn("error", reply)
        return reply["result"]

    def tool(self, name, **arguments):
        reply = self.call(name, **arguments)
        self.assertFalse(reply.get("isError"), reply)
        self.assertEqual(reply["content"][0]["type"], "text")
        return reply["structuredContent"]

    def initialize(self):
        result = self.request("initialize", {
            "protocolVersion": "2025-06-18", "capabilities": {},
            "clientInfo": {"name": "unittest", "version": "1"},
        })["result"]
        self.send({"method": "notifications/initialized"})
        self.assertEqual(result["protocolVersion"], "2025-06-18")
        self.assertEqual(result["serverInfo"], {"name": "agy-remote-files", "version": "0.1.0"})
        self.assertEqual(result["capabilities"], {"tools": {}, "resources": {}})

    def test_mcp_tools_and_resources(self):
        self.initialize()
        tools = self.request("tools/list")["result"]["tools"]
        visible = [tool for tool in tools if tool["_meta"]["ui"].get("visibility", ["model"]) != ["app"]]
        self.assertEqual([tool["name"] for tool in visible], ["open_remote_files"])
        entry = visible[0]
        self.assertEqual(entry["inputSchema"], {
            "type": "object", "additionalProperties": False, "properties": {
                "path": {
                    "type": "string", "description": "Optional initial directory path on the remote server.",
                },
            },
        })
        self.assertEqual(entry["_meta"]["ui"]["resourceUri"], mcp_server.APP_URI)
        self.assertEqual(entry["_meta"]["com.google.antigravity/ui"]["entrypoints"], [
            {"type": "aux_pane", "title": "Remote Files"},
            {"type": "global", "title": "Remote Files"},
        ])
        app_tools = [tool for tool in tools if tool["name"].startswith("rf_")]
        self.assertEqual(len(app_tools), 20)
        self.assertTrue(all(tool["_meta"] == {"ui": {"visibility": ["app"]}} for tool in app_tools))

        resources = self.request("resources/list")["result"]["resources"]
        self.assertEqual(resources, [{
            "uri": mcp_server.APP_URI, "name": "Remote Files", "mimeType": "text/html;profile=mcp-app",
            "_meta": {"ui": {"prefersBorder": False}},
        }])
        contents = self.request("resources/read", {"uri": mcp_server.APP_URI})["result"]["contents"]
        self.assertEqual(contents, [{
            "uri": mcp_server.APP_URI, "mimeType": "text/html;profile=mcp-app",
            "text": APP_HTML, "_meta": {"ui": {"prefersBorder": False}},
        }])

    def test_pdf_tools_inspect_render_and_cache(self):
        self.initialize()
        tools = {tool["name"]: tool for tool in self.request("tools/list")["result"]["tools"]}
        self.assertEqual(tools["rf_pdf_info"]["inputSchema"], {
            "type": "object", "additionalProperties": False, "required": ["path"],
            "properties": {"path": {"type": "string"}},
        })
        self.assertEqual(tools["rf_pdf_page"]["inputSchema"], {
            "type": "object", "additionalProperties": False, "required": ["path", "page"],
            "properties": {
                "path": {"type": "string"}, "page": {"type": "integer", "minimum": 1},
                "width": {"type": "integer", "minimum": 1, "default": 1000},
            },
        })
        path = self.root / "fixture.pdf"
        write_pdf(path)
        self.assertTrue(self.call("rf_pdf_page", path=str(path), page=0)["isError"])
        reply = self.call("rf_pdf_info", path=str(path))
        info = reply["structuredContent"]
        if reply.get("isError"):
            self.assertEqual(info, {"error": MISSING_BACKEND})
            return
        self.assertEqual(info["page_count"], 3)
        self.assertEqual(info["pages"][0], {"width": 420.0, "height": 630.0})
        self.assertEqual(info["title"], "Remote Files fixture")
        page = self.tool("rf_pdf_page", path=str(path), page=1)
        self.assertEqual((page["path"], page["page"], page["page_count"]), (str(path), 1, 3))
        self.assertEqual((page["width"], page["height"], page["mime_type"]), (1000, 1500, "image/jpeg"))
        prefix, payload = page["data_url"].split(",", 1)
        self.assertEqual(prefix, "data:image/jpeg;base64")
        self.assertLessEqual(len(base64.b64decode(payload, validate=True)), MAX_IMAGE_BYTES)
        self.assertFalse(page["cached"])
        self.assertEqual(self.tool("rf_pdf_page", path=str(path), page=1), {**page, "cached": True})
        invalid = self.call("rf_pdf_page", path=str(path), page=4)
        self.assertTrue(invalid["isError"])
        self.assertIn("between 1 and 3", invalid["structuredContent"]["error"])

    def test_open_and_list_directory_with_initial_entry_cap(self):
        self.initialize()
        project = self.root / "project"
        project.mkdir()
        for index in range(450):
            (project / f"{index:03d}.txt").touch()
        self.tool("rf_bookmarks", action="add", path=str(project), label="Project")
        result = self.tool("open_remote_files", path=str(project))
        self.assertEqual(result["view"], "explorer")
        self.assertEqual(result["listing"]["path"], str(project))
        self.assertEqual(len(result["listing"]["entries"]), 400)
        self.assertEqual(result["listing"]["total_count"], 450)
        self.assertTrue(result["listing"]["truncated"])
        self.assertEqual(result["bookmarks"], [{"path": str(project), "label": "Project", "exists": True}])
        self.assertEqual(result["host_info"], self.tool("rf_host_info"))
        default = self.tool("open_remote_files")
        self.assertEqual(default["listing"]["path"], result["host_info"]["cwd"])
        listing = self.tool("rf_list_dir", path=str(project), limit=2, sort_dir="desc")
        self.assertEqual([item["name"] for item in listing["entries"]], ["449.txt", "448.txt"])

    def test_upload_and_download_round_trip(self):
        self.initialize()
        payload = bytes(range(256)) * 3000
        upload = self.tool(
            "rf_upload_begin", target_dir=str(self.root), rel_path="nested/文件.bin", total_size=len(payload),
        )
        key = upload["transfer_id"]
        for offset in range(0, len(payload), upload["chunk_size"]):
            data = payload[offset:offset + upload["chunk_size"]]
            uploaded = self.tool("rf_upload_chunk", transfer_id=key, offset=offset,
                                 data_b64=base64.b64encode(data).decode())
            self.assertEqual(uploaded["received_bytes"], offset + len(data))
        commit = self.tool("rf_upload_commit", transfer_id=key)
        self.assertEqual(commit["entry"]["path"], upload["final_path"])
        self.assertEqual(commit["entry"]["name"], "文件.bin")
        self.assertEqual(Path(upload["final_path"]).read_bytes(), payload)
        download = self.tool("rf_download_begin", path=upload["final_path"])
        key = download["transfer_id"]
        result = bytearray()
        while True:
            chunk = self.tool("rf_download_chunk", transfer_id=key, offset=len(result))
            data = base64.b64decode(chunk["data_b64"])
            self.assertEqual(chunk["length"], len(data))
            result.extend(data)
            if chunk["eof"]:
                break
            self.assertTrue(data)
        self.assertEqual(result, payload)
        self.assertTrue(self.tool("rf_download_finish", transfer_id=key)["ok"])

    def test_tool_and_protocol_errors_use_distinct_envelopes(self):
        self.initialize()
        missing = self.call("rf_list_dir", path=str(self.root / "missing"))
        self.assertTrue(missing["isError"])
        self.assertEqual(missing["content"][0]["text"], missing["structuredContent"]["error"])
        invalid = self.call("rf_list_dir", limit=True)
        self.assertTrue(invalid["isError"])
        self.assertIn("integer", invalid["structuredContent"]["error"])
        self.assertEqual(self.request("missing/method")["error"]["code"], -32601)
        self.assertEqual(self.request("resources/read", {"uri": "ui://missing"})["error"]["code"], -32002)
        self.process.stdin.write("{invalid json\n")
        self.process.stdin.flush()
        self.assertEqual(self.receive()["error"]["code"], -32700)
        self.assertEqual(self.request("ping")["result"], {})

    def test_pipelined_tool_requests_have_complete_response_lines(self):
        self.initialize()
        for request_id in range(100, 132):
            self.send({"id": request_id, "method": "tools/call", "params": {
                "name": "rf_list_dir", "arguments": {"path": str(self.root)},
            }})
        responses = [self.receive() for _ in range(32)]
        self.assertEqual({response["id"] for response in responses}, set(range(100, 132)))
        self.assertTrue(all(
            response["result"]["structuredContent"]["path"] == str(self.root) for response in responses
        ))

    def test_default_dir_uses_workspace_hook_and_mcp_roots(self):
        project_hook = self.root / "hook_project"
        project_hook.mkdir()
        hook_proc = subprocess.run(
            [sys.executable, str(ROOT / "server" / "workspace_hook.py")],
            input=json.dumps({"workspacePaths": [str(project_hook)], "cwd": str(project_hook)}),
            env={**os.environ, "PLUGIN_DATA": str(self.root / "data")},
            capture_output=True, text=True, check=True,
        )
        self.assertEqual(json.loads(hook_proc.stdout), {})
        self.initialize()
        opened_hook = self.tool("open_remote_files")
        self.assertEqual(opened_hook["listing"]["path"], str(project_hook.resolve()))
        self.assertTrue(opened_hook["host_info"]["roots"][0]["label"].startswith("项目 · "))

        project_root = self.root / "mcp_root_project"
        project_root.mkdir()
        self.request("initialize", {"protocolVersion": "2025-11-25", "capabilities": {"roots": {}}})
        self.request_id += 1
        call_id = self.request_id
        self.send({"id": call_id, "method": "tools/call", "params": {"name": "open_remote_files", "arguments": {}}})
        roots_req = self.receive()
        self.assertEqual(roots_req["method"], "roots/list")
        self.send({"id": roots_req["id"], "result": {"roots": [{"uri": project_root.resolve().as_uri()}]}})
        call_resp = self.receive()
        self.assertEqual(call_resp["id"], call_id)
        self.assertEqual(call_resp["result"]["structuredContent"]["listing"]["path"], str(project_root.resolve()))
        self.assertTrue(call_resp["result"]["structuredContent"]["host_info"]["roots"][0]["label"].startswith("当前项目 · "))
