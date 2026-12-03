"""Offline updater tests with real Git worktrees and adversarial tar fixtures."""

import fcntl
import io
import json
import os
import shlex
import shutil
import subprocess
import sys
import tarfile
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import Mock, patch

from scripts import install
from server import update_ops as update

ROOT = Path(__file__).resolve().parent.parent
REPO = update.DEFAULT_REPO
SHA = "a" * 40
NEXT = "b" * 40


def git(root, *args):
    result = subprocess.run(
        ["git", "-C", str(root), *args],
        env={**os.environ, "GIT_AUTHOR_NAME": "Test", "GIT_AUTHOR_EMAIL": "test@example.invalid",
             "GIT_COMMITTER_NAME": "Test", "GIT_COMMITTER_EMAIL": "test@example.invalid"},
        capture_output=True, text=True, check=True,
    )
    return result.stdout.strip()


def make_bundle(root):
    root.mkdir()
    for name in ("plugin.json", "README.md", "mcp_config.json", "hooks.json"):
        shutil.copy2(ROOT / name, root / name)
    for name in update.DIRECTORIES:
        (root / name).mkdir()
    for name in ("assets/logo.svg", "server/mcp_server.py", "server/workspace_hook.py", "skills/remote-files"):
        if (ROOT / name).is_dir():
            shutil.copytree(ROOT / name, root / name)
        else:
            shutil.copy2(ROOT / name, root / name)
    (root / "assets/app.html").write_text("<html>original</html>", encoding="utf-8")


def archive_bundle(root, *, inject=None):
    output = io.BytesIO()
    with tarfile.open(fileobj=output, mode="w:gz") as tar:
        tar.add(root, arcname="release")
        if inject:
            tar.addfile(inject, io.BytesIO(b"x" * inject.size))
    return output.getvalue()


class TransportTests(unittest.TestCase):
    def test_download_headers_and_compressed_size_limit(self):
        class Response(io.BytesIO):
            def geturl(self):
                return "https://codeload.github.com/owner/repo/tar.gz/commit"

        response = Response(b"12")
        opener = Mock()
        opener.open.return_value = response
        with patch.object(update, "build_opener", return_value=opener):
            with self.assertRaisesRegex(ValueError, "大小限制"):
                update._download(response.geturl(), 60, 1, io.BytesIO())
        request = opener.open.call_args.args[0]
        self.assertEqual(request.get_header("User-agent"), "agy-remote-files")
        self.assertEqual(request.get_header("Accept"), "application/vnd.github+json")
        self.assertEqual(opener.open.call_args.kwargs["timeout"], 60)

    def test_rejects_bad_source_and_redirect_before_opening(self):
        with patch.dict(os.environ, {"REMOTE_FILES_UPDATE_REPO": "owner/repo?next=evil"}):
            with self.assertRaisesRegex(ValueError, "owner/repo"):
                update._source()
        with patch.dict(os.environ, {"REMOTE_FILES_UPDATE_REPO": "owner/repo", "REMOTE_FILES_UPDATE_BRANCH": "../branch"}):
            with self.assertRaisesRegex(ValueError, "分支"):
                update._source()
        redirect = update._GitHubRedirect()
        with self.assertRaisesRegex(ValueError, "HTTPS"):
            redirect.redirect_request(None, None, 302, "", {}, "https://bad.example/bundle")


class UpdateTest(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(TemporaryDirectory()))
        self.data = self.root / "data"
        self.remote_sha = SHA
        self.enterContext(patch.dict(os.environ, {
            "REMOTE_FILES_UPDATE_REPO": REPO, "REMOTE_FILES_UPDATE_BRANCH": "main",
        }))
        self.enterContext(patch.object(update, "_get_json", side_effect=self.github))

    def github(self, url, timeout):
        if url == f"https://api.github.com/repos/{REPO}/commits/main":
            self.assertEqual(timeout, 15)
            return {"sha": self.remote_sha, "commit": {
                "message": "Updated \u202e UI\nextra lines", "committer": {"date": "2026-12-03T00:00:00Z"},
            }}
        self.assertEqual(url, f"https://raw.githubusercontent.com/{REPO}/{self.remote_sha}/plugin.json")
        self.assertEqual(timeout, 10)
        return {"version": "0.1.1"}

    def updater(self, root):
        return update.Updater(str(root / "server/mcp_server.py"), self.data)


class StandaloneTests(UpdateTest):
    def setUp(self):
        super().setUp()
        source = self.root / "source"
        make_bundle(source)
        self.installed = self.root / "installed"
        with patch.object(install, "SOURCE", source):
            install.install(self.installed)
        self.keep = self.installed / "plugin_data"
        self.keep.mkdir()
        (self.keep / "user").write_bytes(b"preserve")
        self.source = source
        self.updater = self.updater(self.installed)
        self.fetch = self.enterContext(patch.object(update, "_download", side_effect=self.download))
        self.archive = None

    def download(self, url, timeout, limit, output):
        self.assertEqual(url, f"https://codeload.github.com/{REPO}/tar.gz/{self.remote_sha}")
        self.assertEqual((timeout, limit), (60, 32 << 20))
        output.write(self.archive if self.archive is not None else archive_bundle(self.source))

    def test_legacy_ui_only_then_backend_and_hook_removal(self):
        check = self.updater.check_update()
        self.assertEqual(check["install_mode"], "standalone")
        self.assertIsNone(check["local_sha"])
        self.assertTrue(check["can_apply"])
        self.assertEqual(check["remote_version"], "0.1.1")
        self.assertEqual(check["commit_message"], "Updated  UI")
        (self.source / "assets/app.html").write_text("<html>next</html>", encoding="utf-8")
        result = self.updater.apply_update(SHA)
        self.assertEqual(result["reload_scope"], "ui_only")
        self.assertEqual(result["changed_files"], ["assets/app.html"])
        states = json.loads((self.data / "update_state.json").read_text())["installs"]
        state = states[str(self.installed)]
        self.assertEqual((state["commit_sha"], state["repo"]), (SHA, REPO))
        self.assertEqual(self.updater.check_update()["status"], "up_to_date")
        self.assertEqual((self.keep / "user").read_bytes(), b"preserve")

        self.remote_sha = NEXT
        (self.source / "server/mcp_server.py").write_text("# next backend", encoding="utf-8")
        config_path = self.source / "mcp_config.json"
        config = json.loads(config_path.read_text())
        config["mcpServers"]["remote_files"]["env"]["EXAMPLE"] = "test"
        config_path.write_text(json.dumps(config))
        hook_path = self.source / "hooks.json"
        hooks = json.loads(hook_path.read_text())
        hooks["agy-remote-files-workspace"]["SessionStart"][0]["timeout"] = 4
        hook_path.write_text(json.dumps(hooks))
        self.updater.check_update()
        result = self.updater.apply_update(NEXT)
        self.assertEqual(result["reload_scope"], "restart_required")
        rendered = json.loads((self.installed / "mcp_config.json").read_text())["mcpServers"]["remote_files"]
        self.assertEqual(rendered["command"], os.path.abspath(sys.executable))
        rendered_hooks = json.loads((self.installed / "hooks.json").read_text())
        self.assertEqual(rendered_hooks["agy-remote-files-workspace"]["SessionStart"][0]["command"],
                         f"{shlex.quote(os.path.abspath(sys.executable))} server/workspace_hook.py")

        self.remote_sha = "c" * 40
        hook_path.unlink()
        self.updater.check_update()
        self.assertIn("hooks.json", self.updater.apply_update(self.remote_sha)["changed_files"])
        self.assertFalse((self.installed / "hooks.json").exists())

    def test_update_state_is_scoped_to_install(self):
        self.updater.check_update()
        self.updater.apply_update(SHA)
        second = self.root / "second"
        shutil.copytree(self.installed, second)
        second_updater = update.Updater(str(second / "server/mcp_server.py"), self.data)
        self.remote_sha = NEXT
        self.assertIsNone(second_updater.check_update()["local_sha"])
        second_updater.apply_update(NEXT)
        self.assertEqual(self.updater.check_update()["local_sha"], SHA)
        self.assertEqual(second_updater.check_update()["local_sha"], NEXT)

    def test_no_changed_files_and_local_drift(self):
        self.updater.check_update()
        self.assertEqual(self.updater.apply_update(SHA)["reload_scope"], "none")
        (self.installed / "assets/app.html").write_text("edited locally")
        check = self.updater.check_update()
        self.assertEqual(check["status"], "unsupported")
        self.assertFalse(check["can_apply"])

    def test_invalid_archive_entries(self):
        self.updater.check_update()
        for name, kind in (
            ("release/../../escape", tarfile.REGTYPE), ("/absolute", tarfile.REGTYPE),
            ("release/assets/link", tarfile.SYMTYPE), ("release/assets/hard", tarfile.LNKTYPE),
            ("release/assets/pipe", tarfile.FIFOTYPE), ("release/assets/app.html", tarfile.REGTYPE),
            ("release/assets/app.html/nested", tarfile.REGTYPE),
        ):
            with self.subTest(name=name):
                member = tarfile.TarInfo(name)
                member.type = kind
                self.archive = archive_bundle(self.source, inject=member)
                with self.assertRaises(ValueError):
                    self.updater.apply_update(SHA)
        self.assertFalse((self.data / "update_state.json").exists())
        self.assertEqual((self.installed / "assets/app.html").read_text(), "<html>original</html>")

    def test_bad_bundle_and_limits(self):
        self.updater.check_update()
        for limit in (patch.object(update, "ENTRY_LIMIT", 2), patch.object(update, "EXPANDED_LIMIT", 32)):
            with limit, self.assertRaisesRegex(ValueError, "限制"):
                self.updater.apply_update(SHA)
        (self.source / "assets/app.html").unlink()
        with self.assertRaisesRegex(ValueError, "app.html"):
            self.updater.apply_update(SHA)
        (self.source / "assets/app.html").write_text("<html>next</html>")
        manifest = self.source / "plugin.json"
        plugin = json.loads(manifest.read_text())
        manifest.write_text(json.dumps({**plugin, "name": "wrong"}))
        with self.assertRaisesRegex(ValueError, "名称"):
            self.updater.apply_update(SHA)

    def test_review_and_branch_movement(self):
        with self.assertRaisesRegex(ValueError, "40"):
            self.updater.apply_update("bad")
        with self.assertRaisesRegex(ValueError, "重新检查"):
            self.updater.apply_update(SHA)
        self.updater.check_update()
        with self.assertRaisesRegex(ValueError, "重新检查"):
            self.updater.apply_update(NEXT)
        self.remote_sha = NEXT
        with self.assertRaisesRegex(ValueError, "分支已更新"):
            self.updater.apply_update(SHA)
        self.fetch.assert_not_called()

    def test_recover_interrupted_publish_leaves_backend_loadable(self):
        self.updater.check_update()
        (self.source / "server/mcp_server.py").write_text("# new backend")
        original_publish = update._publish_path

        def interrupt(path, destination):
            original_publish(path, destination)
            raise KeyboardInterrupt

        # Simulate the worker dying immediately after swapping its backend.
        with patch.object(update, "_publish_path", interrupt), patch.object(self.updater, "_recover"):
            with self.assertRaises(KeyboardInterrupt):
                self.updater.apply_update(SHA)
        self.assertEqual((self.installed / "server/mcp_server.py").read_text(), "# new backend")
        self.assertTrue(self.updater.work.exists())
        restarted = update.Updater(str(self.installed / "server/mcp_server.py"), self.data)
        self.assertEqual(restarted.check_update()["status"], "update_available")
        self.assertEqual((self.installed / "server/mcp_server.py").read_bytes(), (ROOT / "server/mcp_server.py").read_bytes())
        self.assertFalse(restarted.work.exists())

    def test_unknown_staging_path_is_preserved(self):
        self.updater.work.mkdir()
        file = self.updater.work / "user"
        file.write_text("user data")
        with self.assertRaisesRegex(ValueError, "归属未知"):
            self.updater.check_update()
        self.assertEqual(file.read_text(), "user data")

    def test_rollback_and_exclusive_lock(self):
        self.updater.check_update()
        (self.source / "assets/app.html").write_text("<html>next</html>")
        (self.source / "README.md").write_text("new readme")
        original_publish = update._publish_path

        def publish(path, destination):
            if path == self.updater.work / "new/assets":
                raise OSError("simulated swap failure")
            return original_publish(path, destination)

        with patch.object(update, "_publish_path", publish), self.assertRaisesRegex(OSError, "simulated"):
            self.updater.apply_update(SHA)
        self.assertEqual((self.installed / "assets/app.html").read_text(), "<html>original</html>")
        self.assertEqual((self.installed / "README.md").read_bytes(), (ROOT / "README.md").read_bytes())
        self.assertFalse((self.data / "update_state.json").exists())
        self.assertFalse(self.updater.work.exists())
        with (self.data / "update.lock").open("r+") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            with self.assertRaisesRegex(ValueError, "正在运行"):
                self.updater.apply_update(SHA)


@unittest.skipUnless(shutil.which("git"), "requires git")
class GitTests(UpdateTest):
    def setUp(self):
        super().setUp()
        self.source = self.root / "source"
        self.origin = self.root / "origin.git"
        make_bundle(self.source)
        git(self.root, "init", "--bare", str(self.origin))
        git(self.origin, "symbolic-ref", "HEAD", "refs/heads/main")
        git(self.source, "init")
        git(self.source, "symbolic-ref", "HEAD", "refs/heads/main")
        git(self.source, "add", ".")
        git(self.source, "commit", "-m", "original")
        self.initial = git(self.source, "rev-parse", "HEAD")
        git(self.source, "remote", "add", "origin", str(self.origin))
        git(self.source, "push", "-u", "origin", "main")
        self.checkout = self.root / "checkout"
        git(self.root, "clone", str(self.origin), str(self.checkout))
        git(self.checkout, "remote", "set-url", "origin", f"git@github.com:{REPO}.git")
        self.remote_sha = self.advance()

        def fetch(root, repo, branch):
            self.assertEqual((repo, branch), (REPO, "main"))
            git(root, "fetch", str(self.origin), f"refs/heads/{branch}")
            return git(root, "rev-parse", "FETCH_HEAD")

        self.enterContext(patch.object(update, "_fetch_branch", side_effect=fetch))

    def advance(self, *, manifest=False):
        (self.source / "assets/app.html").write_text(f"<html>{os.urandom(4).hex()}</html>")
        if manifest:
            path = self.source / "plugin.json"
            path.write_text(json.dumps({**json.loads(path.read_text()), "version": "0.1.1"}))
            (self.source / "hooks.json").unlink()
            (self.source / "README.md").write_text("updated")
        git(self.source, "add", "-A")
        git(self.source, "commit", "-m", "remote advance")
        git(self.source, "push", "origin", "main")
        return git(self.source, "rev-parse", "HEAD")

    def test_rejects_wrong_origin_and_unsupported_symlink_layout(self):
        git(self.checkout, "remote", "set-url", "origin", "https://github.com/unrelated/checkout.git")
        self.assertEqual(self.updater(self.checkout).check_update()["status"], "unsupported")
        target = self.root / "installed"
        with patch.object(install, "SOURCE", self.checkout):
            install.install(target, symlink=True)
        (target / "assets").unlink()
        self.assertEqual(self.updater(target).check_update()["install_mode"], "unsupported")

    def test_direct_fast_forward(self):
        updater = self.updater(self.checkout)
        check = updater.check_update()
        self.assertEqual((check["install_mode"], check["local_sha"], check["status"]),
                         ("git_direct", self.initial, "update_available"))
        result = updater.apply_update(self.remote_sha)
        self.assertEqual(result["reload_scope"], "ui_only")
        self.assertEqual(git(self.checkout, "rev-parse", "HEAD"), self.remote_sha)
        self.assertEqual(updater.check_update()["status"], "up_to_date")

    def test_symlink_refresh_and_repair(self):
        target = self.root / "installed"
        with patch.object(install, "SOURCE", self.checkout):
            install.install(target, symlink=True)
        config_path = self.source / "mcp_config.json"
        config = json.loads(config_path.read_text())
        config["mcpServers"]["remote_files"]["env"]["EXAMPLE"] = "test"
        config_path.write_text(json.dumps(config))
        self.remote_sha = self.advance(manifest=True)
        updater = self.updater(target)
        check = updater.check_update()
        self.assertEqual(check["install_mode"], "git_symlink")
        self.assertEqual(check["local_version"], "0.1.0")
        result = updater.apply_update(self.remote_sha)
        self.assertEqual(result["reload_scope"], "restart_required")
        self.assertFalse((target / "hooks.json").exists())
        self.assertTrue((target / "server").is_symlink())
        config = json.loads((target / "mcp_config.json").read_text())["mcpServers"]["remote_files"]
        self.assertEqual(config["command"], os.path.abspath(sys.executable))
        self.assertEqual(config["env"]["EXAMPLE"], "test")
        self.assertEqual((target / "README.md").read_text(), "updated")
        (target / "README.md").write_text("stale")
        self.assertEqual(updater.check_update()["status"], "update_available")
        self.assertEqual(updater.apply_update(self.remote_sha)["changed_files"], ["README.md"])

    def test_dirty_then_detached(self):
        updater = self.updater(self.checkout)
        updater.check_update()
        untracked = self.checkout / "untracked"
        untracked.touch()
        self.assertEqual(updater.check_update()["status"], "dirty")
        untracked.unlink()
        updater.check_update()
        untracked.touch()
        with self.assertRaisesRegex(ValueError, "未提交"):
            updater.apply_update(self.remote_sha)
        untracked.unlink()
        git(self.checkout, "checkout", "--detach")
        self.assertEqual(updater.check_update()["status"], "detached")

    def test_diverged_and_ahead(self):
        git(self.checkout, "fetch", str(self.origin), "main")
        git(self.checkout, "commit", "--allow-empty", "-m", "local advance")
        updater = self.updater(self.checkout)
        self.assertEqual(updater.check_update()["status"], "diverged")
        self.remote_sha = self.initial
        self.assertEqual(updater.check_update()["status"], "ahead")

    def test_exact_sha_and_moving_branch(self):
        updater = self.updater(self.checkout)
        updater.check_update()
        with self.assertRaisesRegex(ValueError, "重新检查"):
            updater.apply_update(NEXT)
        old = self.remote_sha
        self.remote_sha = self.advance()
        with self.assertRaisesRegex(ValueError, "分支已更新"):
            updater.apply_update(old)
        self.assertEqual(git(self.checkout, "rev-parse", "HEAD"), self.initial)
