import base64
import errno
import io
import os
import time
import unittest
import zipfile
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

from server.transfer import CHUNK_SIZE, MAX_UPLOAD_CHUNK, TransferManager


class TransferTests(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(TemporaryDirectory()))
        self.target = self.root / "target"
        self.target.mkdir()
        self.manager = self.enterContext(TransferManager(self.root / "data"))

    def upload(self, name, data, **options):
        begin = self.manager.upload_begin(self.target, name, len(data), **options)
        transfer_id = begin["transfer_id"]
        self.assertEqual(begin["chunk_size"], CHUNK_SIZE)
        for offset in range(0, len(data), CHUNK_SIZE):
            chunk = data[offset:offset + CHUNK_SIZE]
            reply = self.manager.upload_chunk(transfer_id, offset, base64.b64encode(chunk).decode())
            self.assertEqual(reply["received_bytes"], offset + len(chunk))
        commit = self.manager.upload_commit(transfer_id)
        self.assertTrue(commit["ok"])
        final = Path(begin["final_path"])
        self.assertEqual(commit["entry"]["path"], str(final))
        return final

    def receive(self, transfer_id, size):
        collected = bytearray()
        while True:
            offset = len(collected)
            reply = self.manager.download_chunk(transfer_id, offset, length=31_337)
            self.assertEqual(reply["offset"], offset)
            self.assertEqual(reply["total_size"], size)
            chunk = base64.b64decode(reply["data_b64"])
            self.assertEqual(reply["length"], len(chunk))
            collected.extend(chunk)
            if reply["eof"]:
                break
            self.assertTrue(chunk)
        self.assertEqual(len(collected), size)
        return bytes(collected)

    def test_empty_and_nested_multichunk_upload_with_mtime(self):
        empty = self.upload("empty.txt", b"")
        self.assertEqual(empty.read_bytes(), b"")
        payload = bytes(range(256)) * 4000
        timestamp = 1_700_000_000_123
        nested = self.upload("folder/sub/a.bin", payload, mtime_ms=timestamp)
        self.assertEqual(nested.read_bytes(), payload)
        self.assertEqual(nested.stat().st_mtime_ns // 1_000_000, timestamp)
        self.assertEqual(list(self.manager.directory.iterdir()), [])

    def test_rejects_traversal_and_symlink_escape(self):
        for rel in ("../escape", "/abs", "nested/../escape", "nested/./file", "a//b", "a/",
                    "a\\b", "C:/file", "file\0name", ""):
            with self.subTest(rel=rel), self.assertRaises(ValueError):
                self.manager.upload_begin(self.target, rel, 0)
        (self.target / "escape").symlink_to(self.root, target_is_directory=True)
        with self.assertRaisesRegex(ValueError, "escapes"):
            self.manager.upload_begin(self.target, "escape/file", 0)
        self.assertEqual(list(self.manager.directory.iterdir()), [])

    def test_commit_rejects_parent_swapped_with_symlink(self):
        parent = self.target / "child"
        parent.mkdir()
        outside = self.root / "outside"
        outside.mkdir()
        upload = self.manager.upload_begin(self.target, "child/escape.txt", 0)
        parent.rmdir()
        parent.symlink_to(outside, target_is_directory=True)
        with self.assertRaises((OSError, ValueError)):
            self.manager.upload_commit(upload["transfer_id"])
        self.assertFalse((outside / "escape.txt").exists())
        self.manager.upload_abort(upload["transfer_id"])

    def test_conflict_policies_and_concurrent_destination_reservation(self):
        original = self.upload("report.txt", b"first")
        renamed = self.upload("report.txt", b"second")
        self.assertEqual(renamed.name, "report (1).txt")
        self.assertEqual(original.read_bytes(), b"first")
        with self.assertRaises(FileExistsError):
            self.manager.upload_begin(self.target, "report.txt", 0, conflict="error")
        self.assertEqual(self.upload("report.txt", b"third", conflict="overwrite"), original)
        self.assertEqual(original.read_bytes(), b"third")
        first = self.manager.upload_begin(self.target, "pending.txt", 0)
        second = self.manager.upload_begin(self.target, "pending.txt", 0)
        self.assertEqual(first["final_name"], "pending.txt")
        self.assertEqual(second["final_name"], "pending (1).txt")
        path = self.target / first["final_name"]
        path.write_bytes(b"external")
        with self.assertRaises(FileExistsError):
            self.manager.upload_commit(first["transfer_id"])
        self.assertEqual(path.read_bytes(), b"external")

    def test_overwrite_replaces_final_symlink_without_following_it(self):
        outside = self.root / "outside"
        outside.write_bytes(b"untouched")
        final = self.target / "alias"
        final.symlink_to(outside)
        self.upload("alias", b"replace", conflict="overwrite")
        self.assertFalse(final.is_symlink())
        self.assertEqual(final.read_bytes(), b"replace")
        self.assertEqual(outside.read_bytes(), b"untouched")

    def test_bad_chunks_incomplete_commit_and_abort_cleanup(self):
        upload = self.manager.upload_begin(self.target, "partial", 2)
        key = upload["transfer_id"]
        with self.assertRaisesRegex(ValueError, "incomplete"):
            self.manager.upload_commit(key)
        with self.assertRaisesRegex(ValueError, "offset"):
            self.manager.upload_chunk(key, 1, "YQ==")
        with self.assertRaisesRegex(ValueError, "base64"):
            self.manager.upload_chunk(key, 0, "*")
        oversized = base64.b64encode(b"x" * (MAX_UPLOAD_CHUNK + 1)).decode()
        with self.assertRaisesRegex(ValueError, "chunk exceeds"):
            self.manager.upload_chunk(key, 0, oversized)
        with self.assertRaisesRegex(ValueError, "total_size"):
            self.manager.upload_chunk(key, 0, "YWJj")
        self.assertEqual(self.manager.upload_chunk(key, 0, "YQ==")["received_bytes"], 1)
        self.assertEqual(self.manager.upload_abort(key), {"ok": True, "transfer_id": key})
        self.assertEqual(list(self.manager.directory.iterdir()), [])
        self.assertFalse((self.target / "partial").exists())
        with self.assertRaisesRegex(ValueError, "expired"):
            self.manager.upload_commit(key)

    def test_cross_device_commit_for_rename_and_overwrite(self):
        for conflict, operation in (("rename", "link"), ("overwrite", "replace")):
            with self.subTest(conflict=conflict):
                original = getattr(os, operation)
                fail_count = 0

                def cross_device(source, destination, **options):
                    nonlocal fail_count
                    if Path(source).parent == self.manager.directory:
                        fail_count += 1
                        raise OSError(errno.EXDEV, "different filesystem")
                    return original(source, destination, **options)

                with patch(f"server.transfer.os.{operation}", side_effect=cross_device):
                    uploaded = self.upload(f"{conflict}.txt", b"data", conflict=conflict)
                self.assertEqual(fail_count, 1)
                self.assertEqual(uploaded.read_bytes(), b"data")
        self.assertEqual(list(self.manager.directory.iterdir()), [])
        self.assertEqual(sorted(child.name for child in self.target.iterdir()), ["overwrite.txt", "rename.txt"])

    def test_chunked_download_of_regular_file_and_symlink(self):
        data = bytes(range(256)) * 3500
        source = self.target / "download.bin"
        source.write_bytes(data)
        link = self.target / "download-link"
        link.symlink_to(source)
        begin = self.manager.download_begin(link)
        key = begin["transfer_id"]
        self.assertEqual(begin["name"], link.name)
        self.assertFalse(begin["is_archive"])
        self.assertEqual(begin["size"], len(data))
        self.assertEqual(self.receive(key, begin["size"]), data)
        self.assertEqual(self.manager.download_chunk(key, begin["size"])["length"], 0)
        self.assertEqual(self.manager.download_finish(key), {"ok": True, "transfer_id": key})
        self.assertTrue(source.exists())

    def test_conditional_download_closes_the_file_without_registering_a_session(self):
        path = self.target / "version.txt"
        path.write_bytes(b"original")
        initial = self.manager.download_begin(path, inline_max_bytes=CHUNK_SIZE)
        opened = path.open("rb")
        with opened, patch("server.transfer.open_regular_file", return_value=opened):
            result = self.manager.download_begin(path, if_version=initial["version"])
            self.assertTrue(opened.closed)
        self.assertTrue(result["not_modified"])
        self.assertTrue(result["eof"])
        self.assertEqual(result["transfer_id"], "")
        self.assertEqual(result["version"], initial["version"])
        self.assertNotIn("data_b64", result)
        self.assertEqual(self.manager._sessions, {})

    def test_same_size_modification_during_read_aborts_download(self):
        path = self.target / "changing.bin"
        stamp = 1_700_000_000_000_000_000
        for mode in ("inline", "chunked", "archive"):
            with self.subTest(mode=mode):
                path.write_bytes(b"original")
                os.utime(path, ns=(stamp, stamp))
                with path.open("rb") as opened:
                    read = opened.read

                    def modify_during_read(size):
                        data = read(size)
                        path.write_bytes(b"modified")
                        os.utime(path, ns=(stamp, stamp + 900_000))
                        return data

                    with patch("server.transfer.open_regular_file", return_value=opened):
                        if mode == "chunked":
                            session = self.manager.download_begin(path)["transfer_id"]
                            self.assertEqual(self.manager.download_chunk(session, 0, length=4)["length"], 4)
                        with patch.object(opened, "read", side_effect=modify_during_read):
                            with self.assertRaisesRegex(OSError, "文件在读取期间发生修改，请重试。"):
                                if mode == "inline":
                                    self.manager.download_begin(path, inline_max_bytes=CHUNK_SIZE)
                                elif mode == "archive":
                                    self.manager.download_archive_begin([path])
                                else:
                                    self.manager.download_chunk(session, 4, length=4)
                        self.assertTrue(opened.closed)
                self.assertEqual(self.manager._sessions, {})
                self.assertEqual(list(self.manager.directory.iterdir()), [])

    def test_folder_archive_includes_empty_directories_and_skips_cycles(self):
        folder = self.target / "folder"
        (folder / "empty").mkdir(parents=True)
        (folder / "one.txt").write_text("one", encoding="utf-8")
        (folder / "cycle").symlink_to(folder, target_is_directory=True)
        (folder / "missing").symlink_to(folder / "does-not-exist")
        begin = self.manager.download_archive_begin([folder])
        key = begin["transfer_id"]
        self.assertEqual(begin["name"], "folder.zip")
        self.assertEqual(begin["file_count"], 1)
        self.assertTrue(begin["is_archive"])
        with zipfile.ZipFile(io.BytesIO(self.receive(key, begin["size"]))) as archive:
            self.assertEqual(set(archive.namelist()), {"folder/", "folder/one.txt", "folder/empty/"})
            self.assertEqual(archive.read("folder/one.txt"), b"one")
            self.assertEqual(archive.getinfo("folder/one.txt").compress_type, zipfile.ZIP_DEFLATED)
        self.manager.download_finish(key)
        self.assertEqual(list(self.manager.directory.iterdir()), [])

    def test_multi_selection_archive_preserves_duplicate_basenames(self):
        first = self.target / "report.txt"
        first.write_bytes(b"first")
        subdir = self.target / "sub"
        subdir.mkdir()
        same = subdir / "report.txt"
        same.write_bytes(b"second")
        begin = self.manager.download_archive_begin([first, same, subdir], archive_name="selection")
        key = begin["transfer_id"]
        self.assertEqual(begin["name"], "selection.zip")
        self.assertEqual(begin["file_count"], 3)
        with zipfile.ZipFile(io.BytesIO(self.receive(key, begin["size"]))) as archive:
            self.assertEqual(archive.read("report.txt"), b"first")
            self.assertEqual(archive.read("report (1).txt"), b"second")
            self.assertEqual(archive.read("sub/report.txt"), b"second")
        self.manager.download_finish(key)
        self.assertEqual(list(self.manager.directory.iterdir()), [])

    def test_archive_limits_and_cleanup(self):
        folder = self.target / "folder"
        folder.mkdir()
        leaf = folder / "data"
        leaf.write_bytes(b"large")
        with TransferManager(self.root / "limited", archive_max_bytes=3) as manager:
            with self.assertRaisesRegex(ValueError, "uncompressed"):
                manager.download_archive_begin([leaf])
            self.assertEqual(list(manager.directory.iterdir()), [])
        (folder / "other").touch()
        with TransferManager(self.root / "limited", archive_max_files=1) as manager:
            with self.assertRaisesRegex(ValueError, "limit of 1 files"):
                manager.download_archive_begin([folder])
            self.assertEqual(list(manager.directory.iterdir()), [])

    def test_archive_does_not_include_its_own_staging_file(self):
        selected = self.manager.directory
        keep = selected / "include.txt"
        keep.write_bytes(b"include")
        begin = self.manager.download_archive_begin([selected])
        key = begin["transfer_id"]
        self.assertEqual(begin["file_count"], 1)
        with zipfile.ZipFile(io.BytesIO(self.receive(key, begin["size"]))) as archive:
            self.assertEqual(archive.namelist(), ["transfers/", "transfers/include.txt"])
        self.manager.download_finish(key)
        self.assertEqual(list(selected.iterdir()), [keep])

    def test_cleanup_removes_stale_sessions_and_orphans(self):
        key = self.manager.upload_begin(self.target, "stale", 0)["transfer_id"]
        fresh = self.manager.upload_begin(self.target, "fresh", 0)["transfer_id"]
        stale = self.manager._sessions[key]
        stale.touched -= self.manager.ttl + 1
        orphan = self.manager.directory / "orphan.part"
        orphan.write_bytes(b"orphan")
        past = time.time() - self.manager.ttl - 1
        os.utime(orphan, (past, past))
        self.manager.cleanup()
        self.assertFalse(stale.temporary.exists())
        self.assertFalse(orphan.exists())
        with self.assertRaisesRegex(ValueError, "expired"):
            self.manager.upload_commit(key)
        self.assertTrue(self.manager.upload_commit(fresh)["ok"])

    def test_non_hardlink_filesystem_fallback(self):
        def unsupported(*_args, **_kwargs):
            raise OSError(errno.EOPNOTSUPP, "Operation not supported")

        with patch("server.transfer.os.link", side_effect=unsupported):
            uploaded = self.upload("fuse.txt", b"hello-fuse", conflict="error")
            self.assertEqual(uploaded.read_bytes(), b"hello-fuse")
            begin = self.manager.upload_begin(self.target, "race.txt", 3, conflict="error")
            self.manager.upload_chunk(begin["transfer_id"], 0, base64.b64encode(b"new").decode("ascii"))
            (self.target / "race.txt").write_bytes(b"existing")
            with self.assertRaises(FileExistsError):
                self.manager.upload_commit(begin["transfer_id"])
            self.assertEqual((self.target / "race.txt").read_bytes(), b"existing")
            self.manager.upload_abort(begin["transfer_id"])
