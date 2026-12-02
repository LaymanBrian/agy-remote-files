import base64
import os
import shutil
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import Mock, call, patch

from server import pdf_ops


def write_pdf(path):
    """Write a PDF with a normal, a rotated/cropped, and a very tall page."""
    objects = [
        b"<< /Type /Catalog /Pages 2 0 R >>",
        b"<< /Type /Pages /Kids [4 0 R 5 0 R 6 0 R] /Count 3 >>",
        b"<< /Title (Remote Files fixture) >>",
    ]
    page_boxes = [
        b"/MediaBox [0 0 420 630]",
        b"/MediaBox [0 0 600 330] /CropBox [10 30 550 310] /Rotate 90",
        b"/MediaBox [0 0 72 1440]",
    ]
    objects.extend(b"<< /Type /Page /Parent 2 0 R /Contents 7 0 R " + box + b" >>" for box in page_boxes)
    drawing = b"0.1 0.4 0.8 rg 30 40 80 100 re f\n"
    objects.append(b"<< /Length %d >>\nstream\n" % len(drawing) + drawing + b"endstream")
    data = bytearray(b"%PDF-1.4\n")
    offsets = [0]
    for index, obj in enumerate(objects, 1):
        offsets.append(len(data))
        data.extend(b"%d 0 obj\n" % index + obj + b"\nendobj\n")
    xref = len(data)
    data.extend(b"xref\n0 %d\n0000000000 65535 f \n" % len(offsets))
    for offset in offsets[1:]:
        data.extend(b"%010d 00000 n \n" % offset)
    data.extend(b"trailer\n<< /Size %d /Root 1 0 R /Info 3 0 R >>\nstartxref\n%d\n%%%%EOF\n" % (len(offsets), xref))
    path.write_bytes(data)


def jpeg_frame(width, height):
    return b"\xff\xd8\xff\xc2\x00\x0b\x08" + height.to_bytes(2, "big") + width.to_bytes(2, "big") + b"\x01\x01\x11\x00"


class PdfRendererTests(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(TemporaryDirectory()))
        self.path = self.root / "preview 文档.pdf"
        write_pdf(self.path)
        self.renderer = pdf_ops.PdfRenderer(self.root)

    def backend(self):
        try:
            return self.renderer._backend
        except ValueError as exc:
            self.skipTest(str(exc))

    def assertJpeg(self, result, width, height):
        self.assertEqual(result["mime_type"], "image/jpeg")
        self.assertEqual((result["width"], result["height"]), (width, height))
        prefix, data = result["data_url"].split(",", 1)
        self.assertEqual(prefix, "data:image/jpeg;base64")
        data = base64.b64decode(data, validate=True)
        self.assertLessEqual(len(data), pdf_ops.MAX_IMAGE_BYTES)
        self.assertEqual(pdf_ops._jpeg_size(data), (width, height))

    def test_metadata_and_raster_by_page(self):
        self.backend()
        info = self.renderer.info(self.path)
        self.assertEqual(info, {
            "path": str(self.path), "name": self.path.name, "size": self.path.stat().st_size,
            "mtime_ms": self.path.stat().st_mtime_ns // 1_000_000, "page_count": 3,
            "pages": [{"width": 420.0, "height": 630.0}, {"width": 280.0, "height": 540.0},
                      {"width": 72.0, "height": 1440.0}],
            "backend": info["backend"], "title": "Remote Files fixture",
        })
        self.assertIn(info["backend"], {"pymupdf", "poppler"})
        self.assertJpeg(self.renderer.page(self.path, 1), 1000, 1500)
        minimum = self.renderer.page(self.path, 1, width=10)
        self.assertJpeg(minimum, 320, 480)
        self.assertFalse(minimum["cached"])
        self.assertEqual(self.renderer.page(self.path, 1, width=320), {**minimum, "cached": True})
        self.assertJpeg(self.renderer.page(self.path, 1, width=5000), 1800, 2700)
        self.assertJpeg(self.renderer.page(self.path, 3, width=1800), 160, 3200)

    @unittest.skipUnless(shutil.which("pdfinfo") and shutil.which("pdftoppm"), "Poppler required")
    def test_poppler_fallback_handles_cropped_rotation_and_height_limit(self):
        with patch.object(pdf_ops, "import_module", side_effect=ImportError):
            info = self.renderer.info(self.path)
        self.assertEqual(info["backend"], "poppler")
        self.assertEqual(info["pages"][1], {"width": 280.0, "height": 540.0})
        rotated = self.renderer.page(self.path, 2, width=320)
        self.assertEqual(rotated["page_count"], 3)
        self.assertEqual(rotated["page"], 2)
        self.assertJpeg(rotated, 320, 618)
        self.assertJpeg(self.renderer.page(self.path, 3, width=1800), 160, 3200)
        self.assertEqual(list(self.root.iterdir()), [self.path])

    def test_poppler_metadata_defaults_when_page_sizes_are_missing(self):
        info = pdf_ops._parse_pdfinfo("Pages: 2\nPage    2 size: 350 x 500 pts\n")
        self.assertEqual(info.pages, ((612.0, 792.0), (350.0, 500.0)))
        self.assertEqual(info.title, "")

    def test_cache_reuses_metadata_and_renders_once_for_concurrent_requests(self):
        backend = self.backend()
        with patch.object(backend, "inspect", wraps=backend.inspect) as inspect, patch.object(
            backend, "render", wraps=backend.render,
        ) as render, ThreadPoolExecutor(max_workers=8) as executor:
            results = list(executor.map(lambda _: self.renderer.page(self.path, 1, width=320), range(8)))
            self.assertEqual(sum(not result["cached"] for result in results), 1)
            self.assertEqual(len({result["data_url"] for result in results}), 1)
            self.assertEqual(self.renderer.info(self.path)["page_count"], 3)
            self.renderer.page(self.path, 2, width=320)
            self.assertEqual(inspect.call_count, 1)
            self.assertEqual(render.call_count, 2)
            modified = self.path.stat().st_mtime_ns + 10_000_000
            os.utime(self.path, ns=(modified, modified))
            self.assertFalse(self.renderer.page(self.path, 1, width=320)["cached"])
            self.assertEqual(inspect.call_count, 2)
            self.assertEqual(render.call_count, 3)

    def test_cache_evicts_least_recently_used_entries(self):
        backend = Mock()
        backend.inspect.return_value = pdf_ops._Info("pymupdf", "", ((420.0, 630.0),))
        backend.render.return_value = jpeg_frame(320, 480)
        self.renderer._backend = backend
        second, third = self.root / "second.pdf", self.root / "third.pdf"
        second.touch()
        third.touch()
        with patch.object(pdf_ops, "INFO_CACHE_SIZE", 2), patch.object(pdf_ops, "IMAGE_CACHE_BYTES", 100):
            first = self.renderer.page(self.path, 1, width=320)
            self.renderer.info(second)
            self.renderer.info(self.path)
            self.renderer.info(third)
            self.renderer.page(self.path, 1, width=500)
            self.assertEqual(self.renderer.page(self.path, 1, width=320), {**first, "cached": True})
            self.renderer.page(self.path, 1, width=600)
            self.assertTrue(self.renderer.page(self.path, 1, width=320)["cached"])
            self.assertFalse(self.renderer.page(self.path, 1, width=500)["cached"])
            self.renderer.info(second)
            self.assertEqual(backend.inspect.call_count, 4)

    def test_render_retries_smaller_then_reports_payload_limit(self):
        backend = Mock()
        backend.inspect.return_value = pdf_ops._Info("pymupdf", "", ((420.0, 630.0),))
        backend.render.side_effect = [None, jpeg_frame(900, 1350), None, None]
        self.renderer._backend = backend
        result = self.renderer.page(self.path, 1, width=1800)
        self.assertJpeg(result, 900, 1350)
        source = backend.render.call_args.args[0]
        self.assertEqual(backend.render.call_args_list, [
            call(source, 1, (420.0, 630.0), 1800, 3200),
            call(source, 1, (420.0, 630.0), 900, 1600),
        ])
        with self.assertRaisesRegex(ValueError, "size limit"):
            self.renderer.page(self.path, 1, width=1799)

    def test_changed_file_is_not_cached_under_the_old_identity(self):
        backend = Mock()
        backend.inspect.return_value = pdf_ops._Info("pymupdf", "", ((420.0, 630.0),))
        self.renderer._backend = backend

        def change_file(*_):
            self.path.write_bytes(b"replacement data")
            return jpeg_frame(320, 480)

        backend.render.side_effect = change_file
        with self.assertRaisesRegex(ValueError, "PDF changed"):
            self.renderer.page(self.path, 1, width=320)
        backend.render.side_effect = None
        backend.render.return_value = jpeg_frame(320, 480)
        self.assertFalse(self.renderer.page(self.path, 1, width=320)["cached"])
        self.assertEqual(backend.inspect.call_count, 2)

    def test_invalid_paths_and_arguments(self):
        with self.assertRaisesRegex(ValueError, "regular file"):
            self.renderer.info(self.root)
        with self.assertRaises(FileNotFoundError):
            self.renderer.info(self.root / "missing.pdf")
        with self.assertRaisesRegex(ValueError, "page must be a positive integer"):
            self.renderer.page(self.path, 0)
        with self.assertRaisesRegex(ValueError, "width must be a positive integer"):
            self.renderer.page(self.path, 1, width=False)
        self.backend()
        with self.assertRaisesRegex(ValueError, "between 1 and 3"):
            self.renderer.page(self.path, 4)
        self.path.write_bytes(b"invalid PDF data")
        with self.assertRaises(ValueError):
            self.renderer.info(self.path)

    def test_missing_dependencies_have_clear_error(self):
        with patch.object(pdf_ops, "import_module", side_effect=ImportError), patch.object(
            pdf_ops.shutil, "which", return_value=None,
        ), self.assertRaisesRegex(ValueError, r"requires PyMuPDF .* or Poppler"):
            self.renderer.info(self.path)
