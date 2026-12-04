import base64
import os
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

from server import fs_ops as fs


class FileOperationsTests(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(TemporaryDirectory()))

    def file(self, name, contents=b"content"):
        path = self.root / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(contents)
        return path

    def test_listing_groups_directories_and_sorts_each_group(self):
        (self.root / "dir").mkdir()
        (self.root / "dir-link").symlink_to("dir", target_is_directory=True)
        (self.root / "broken").symlink_to("missing")
        self.file("a.TXT", b"1")
        self.file("Z.txt", b"12345")
        listing = fs.list_dir(self.root, sort_dir="desc")
        self.assertEqual(
            [entry["name"] for entry in listing["entries"]], ["dir-link", "dir", "Z.txt", "broken", "a.TXT"],
        )
        self.assertEqual(listing["entries"][0]["target_kind"], "dir")
        self.assertEqual(listing["entries"][3]["target_kind"], "broken")
        self.assertEqual(listing["entries"][4]["ext"], "txt")
        self.assertEqual(listing["entries"][4]["mime_type"], "text/plain")
        self.assertTrue(listing["entries"][0]["mode_str"].startswith("l"))
        self.assertEqual(listing["parent"], str(self.root.parent))
        self.assertEqual(listing["breadcrumbs"][-1], {"name": self.root.name, "path": str(self.root)})
        self.assertTrue(listing["can_write"])

    def test_regular_file_version_detects_same_millisecond_rewrite_and_replacement(self):
        path = self.file("version.txt", b"first")
        stamp = 1_700_000_000_000_000_000
        os.utime(path, ns=(stamp, stamp))
        before = fs.file_entry(path)
        info = path.stat()
        self.assertEqual(before["version"], f"{info.st_dev}:{info.st_ino}:{info.st_ctime_ns}:{info.st_mtime_ns}:{info.st_size}")

        path.write_bytes(b"after")
        os.utime(path, ns=(stamp, stamp + 900_000))
        rewritten = fs.file_entry(path)
        replacement = self.file("replacement.txt", b"newer")
        os.utime(replacement, ns=(stamp, stamp + 900_000))
        replacement.replace(path)
        replaced = fs.file_entry(path)
        for entry in (rewritten, replaced):
            self.assertEqual(entry["size"], before["size"])
            self.assertEqual(entry["mtime_ms"], before["mtime_ms"])
        self.assertEqual(len({entry["version"] for entry in (before, rewritten, replaced)}), 3)

    def test_listing_filters_limits_and_sorts_size_and_mtime(self):
        small = self.file("C.txt", b"x")
        large = self.file("a.txt", b"abc")
        self.file(".hidden.txt", b"abcd")
        self.file("other.py")
        os.utime(small, (2_000, 2_000))
        os.utime(large, (1_000, 1_000))
        sized = fs.list_dir(self.root, filter=".TXT", sort_by="size", sort_dir="desc", limit=1)
        self.assertEqual(sized["total_count"], 2)
        self.assertTrue(sized["truncated"])
        self.assertEqual(sized["entries"][0]["size"], 3)
        dated = fs.list_dir(self.root, filter="txt", sort_by="mtime")
        self.assertEqual([entry["name"] for entry in dated["entries"]], ["a.txt", "C.txt"])
        shown = fs.list_dir(self.root, show_hidden=True, filter="HIDDEN")
        self.assertTrue(shown["entries"][0]["is_hidden"])

    def test_listing_sorts_symlinks_by_target_size_and_mtime(self):
        small = self.file("small.txt", b"x" * 16)
        large = self.file("target.bin", b"x" * 32)
        os.utime(small, (2_000, 2_000))
        os.utime(large, (1_000, 1_000))
        link = self.root / "link.txt"
        link.symlink_to(large.name)
        for field, direction in (("size", "desc"), ("mtime", "asc")):
            with self.subTest(field=field):
                listing = fs.list_dir(self.root, sort_by=field, sort_dir=direction, filter=".txt", limit=1)
                self.assertEqual([entry["name"] for entry in listing["entries"]], [link.name])

    def test_listing_skips_a_denied_entry(self):
        allowed = self.file("a.txt")
        self.file("denied.txt")
        original = fs.file_entry

        def entry(path):
            if path.name == "denied.txt":
                raise PermissionError(path)
            return original(path)

        with patch.object(fs, "file_entry", side_effect=entry):
            listing = fs.list_dir(self.root)
        self.assertEqual([item["path"] for item in listing["entries"]], [str(allowed)])

    def test_search_relative_path_hidden_files_limits_and_cycles(self):
        folder = self.root / "project"
        found = self.file("project/Result.TXT")
        hidden = self.file("project/.result")
        (folder / "loop").symlink_to(self.root, target_is_directory=True)
        self.file(".private/Result.TXT")
        self.assertEqual(
            [item["path"] for item in fs.search(self.root, "PROJECT/RES")["matches"]], [str(found)],
        )
        results = fs.search(self.root, "result", show_hidden=True, max_results=2)
        self.assertEqual(len(results["matches"]), 2)
        self.assertTrue(results["truncated"])
        all_results = fs.search(self.root, "result", show_hidden=True)
        self.assertIn(str(hidden), {entry["path"] for entry in all_results["matches"]})
        self.assertEqual(len(all_results["matches"]), 3)
        self.assertTrue(fs.search(self.root, "result", time_budget=0)["truncated"])

    def test_text_preview_with_utf8_boundary_and_latin1_fallback(self):
        text = self.file("readme.md", "one\n二\nthree".encode())
        result = fs.preview(text)
        self.assertEqual(result["text"], "one\n二\nthree")
        self.assertEqual(result["line_count"], 3)
        self.assertEqual(result["encoding"], "utf-8")
        self.assertFalse(result["truncated"])
        result = fs.preview(text, max_bytes=5)
        self.assertEqual(result["text"], "one\n")
        self.assertTrue(result["truncated"])
        legacy = self.file("legacy", b"caf\xe9")
        self.assertEqual(fs.preview(legacy)["text"], "café")
        self.assertEqual(fs.preview(legacy)["encoding"], "latin-1")

    def test_image_preview_and_binary_detection(self):
        content = b"\x89PNG\r\n\x1a\n"
        png = self.file("preview.png", content)
        data = fs.preview(png, max_bytes=1)
        self.assertEqual(data["preview_kind"], "image")
        self.assertEqual(data["data_url"], "data:image/png;base64," + base64.b64encode(content).decode())
        oversized = self.file("oversized.svg", b"a" * (fs.PREVIEW_CAP + 1))
        self.assertEqual(fs.preview(oversized)["preview_kind"], "too_large")
        binary = self.file("data.bin", b"abc\0def")
        self.assertEqual(fs.preview(binary)["preview_kind"], "binary")
        with self.assertRaises(ValueError):
            fs.preview(self.root)

    def test_mkdir_rename_and_name_validation(self):
        made = fs.mkdir(self.root, "new")["entry"]
        self.assertEqual(made["kind"], "dir")
        renamed = fs.rename(made["path"], "renamed")
        self.assertEqual(renamed["old_path"], made["path"])
        self.assertTrue((self.root / "renamed").is_dir())
        self.file("existing")
        with self.assertRaises(FileExistsError):
            fs.rename(renamed["entry"]["path"], "existing")
        for name in ("", ".", "..", "a/b", "a\\b", "a\0b"):
            with self.subTest(name=name), self.assertRaises(ValueError):
                fs.mkdir(self.root, name)
        with self.assertRaises(ValueError):
            fs.rename(renamed["entry"]["path"], "../escape")

    def test_move_rejects_descendant_and_renames_conflicts(self):
        source = self.file("source/child/report.txt", b"new")
        existing = self.file("target/report.txt", b"old")
        alias = self.root / "descendant"
        alias.symlink_to(source.parent, target_is_directory=True)
        bad = fs.move([str(source.parent.parent)], alias)
        self.assertFalse(bad["moved"])
        self.assertIn("descendant", bad["errors"][0]["error"])
        result = fs.move([str(source), str(self.root / "missing")], existing.parent)
        renamed = existing.parent / "report (1).txt"
        self.assertEqual(result["moved"], [{"from": str(source), "to": str(renamed)}])
        self.assertEqual(len(result["errors"]), 1)
        self.assertEqual(renamed.read_bytes(), b"new")
        self.assertEqual(existing.read_bytes(), b"old")
        self.assertFalse(source.exists())
        replacement = self.file("source/report.txt", b"replace")
        self.assertFalse(fs.move([str(replacement)], existing.parent, "error")["moved"])
        self.assertFalse(fs.move([str(replacement)], existing.parent, "overwrite")["errors"])
        self.assertEqual(existing.read_bytes(), b"replace")

    def test_move_overwrite_replaces_a_nonempty_destination_directory(self):
        source = self.file("one/shared/new.txt")
        previous = self.file("two/shared/old.txt")
        result = fs.move([str(source.parent)], previous.parent.parent, "overwrite")
        self.assertFalse(result["errors"])
        self.assertFalse(source.parent.exists())
        self.assertFalse(previous.exists())
        self.assertEqual((previous.parent / source.name).read_bytes(), b"content")

    def test_delete_does_not_follow_symlink_and_guards_root_and_home(self):
        kept = self.file("home/kept")
        link = self.root / "link"
        link.symlink_to(kept.parent, target_is_directory=True)
        removed = self.file("tree/child")
        result = fs.delete([str(link), str(removed.parent)])
        self.assertEqual(result["deleted"], [str(link), str(removed.parent)])
        self.assertTrue(kept.exists())
        self.assertFalse(link.is_symlink())
        with patch.object(Path, "home", return_value=kept.parent), patch.object(fs, "_remove") as remove:
            guarded = fs.delete([self.root.anchor, str(kept.parent)])
        remove.assert_not_called()
        self.assertFalse(guarded["deleted"])
        self.assertEqual(len(guarded["errors"]), 2)

    def test_bookmarks_are_persistent_and_report_missing_locations(self):
        data_dir = self.root / "settings"
        location = self.root / "project"
        location.mkdir()
        marks = fs.Bookmarks(data_dir)
        self.assertEqual(marks("list"), {"bookmarks": []})
        expected = {"path": str(location), "label": "项目", "exists": True}
        self.assertEqual(marks("add", location, "项目"), {"bookmarks": [expected]})
        self.assertEqual(fs.Bookmarks(data_dir)("list"), {"bookmarks": [expected]})
        location.rmdir()
        self.assertFalse(marks("list")["bookmarks"][0]["exists"])
        marks("add", location)
        self.assertEqual(marks("list")["bookmarks"][0]["label"], "project")
        self.assertEqual(marks("remove", location), {"bookmarks": []})
        self.assertEqual([child.name for child in data_dir.iterdir()], ["bookmarks.json"])

    def test_complete_dirs_matches_prefix_contains_hidden_and_tilde(self):
        for rel in ("alpha", "alpine", "my_alp_dir", ".hidden_dir", "beta"):
            (self.root / rel).mkdir()
        self.file("alpha_file.txt", b"not a dir")

        trailing = fs.complete_dirs(f"{self.root}/")
        self.assertEqual([m["name"] for m in trailing["matches"]], ["alpha", "alpine", "beta", "my_alp_dir"])

        prefixed = fs.complete_dirs(f"{self.root}/alp")
        self.assertEqual(
            [(m["name"], m["match_kind"]) for m in prefixed["matches"]],
            [("alpha", "prefix"), ("alpine", "prefix"), ("my_alp_dir", "contains")],
        )

        hidden = fs.complete_dirs(f"{self.root}/.hid")
        self.assertEqual([m["name"] for m in hidden["matches"]], [".hidden_dir"])

        with patch.object(Path, "home", return_value=self.root):
            tilde = fs.complete_dirs("~")
            self.assertEqual(tilde["parent"], str(self.root))
            self.assertIn("alpha", [m["name"] for m in tilde["matches"]])

        missing = fs.complete_dirs(f"{self.root}/nonexistent/sub")
        self.assertEqual(missing["matches"], [])
        self.assertIsNone(missing["parent"])
