"""
Tests for backend/pdf_utils.extract_text_from_upload.

Test-first per the DEJ-First Studio Task 1 brief: this file is written
before backend/pdf_utils.py exists, so the first run fails with
ImportError: pdf_utils.

Run from the repo root:
    python tests/test_pdf_utils.py
"""
import importlib.util
import io
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
BACKEND = ROOT / "backend"
if str(BACKEND) not in sys.path:
    sys.path.insert(0, str(BACKEND))

from fastapi import HTTPException  # noqa: E402
from pdf_utils import MAX_PDF_RAW_BYTES, extract_text_from_upload  # noqa: E402  (ImportError before pdf_utils exists)

HAS_PYPDF = bool(importlib.util.find_spec("pypdf"))


def _make_pdf(texts):
    """Hand-build a minimal valid %PDF-1.4 document; one page per string in `texts`.

    Each page's content stream holds `(text) Tj`, which pypdf can extract
    without needing font resources.
    """

    def pdf_escape(s):
        return s.replace("\\", "\\\\").replace("(", "\\(").replace(")", "\\)")

    # One font resource object so pypdf can resolve /F1 on Tf; without it,
    # pypdf 7 skips Tj text whose font is not in the page's /Resources.
    resources = (
        b"<< /Font << /F1 << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> >> >>"
    )

    objects = []
    objects.append((1, b"<< /Type /Catalog /Pages 2 0 R >>"))
    kids = " ".join(f"{3 + 3 * i} 0 R" for i in range(len(texts)))
    objects.append(
        (2, f"<< /Type /Pages /Kids [{kids}] /Count {len(texts)} >>".encode("ascii"))
    )
    for i, text in enumerate(texts):
        page_num = 3 + 3 * i
        res_num = page_num + 1
        cont_num = page_num + 2
        stream = (
            b"BT\n/F1 12 Tf\n50 700 Td\n("
            + pdf_escape(text).encode("latin-1")
            + b") Tj\nET\n"
        )
        objects.append(
            (
                page_num,
                f"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources {res_num} 0 R /Contents {cont_num} 0 R >>".encode(
                    "ascii"
                ),
            )
        )
        objects.append((res_num, resources))
        objects.append(
            (
                cont_num,
                b"<< /Length " + str(len(stream)).encode() + b" >>\nstream\n" + stream + b"\nendstream",
            )
        )

    out = io.BytesIO()
    out.write(b"%PDF-1.4\n")
    offsets = {}
    for objnum, data in objects:
        offsets[objnum] = out.tell()
        out.write(f"{objnum} 0 obj\n".encode("ascii"))
        out.write(data)
        out.write(b"\nendobj\n")
    xref_offset = out.tell()
    out.write(b"xref\n")
    out.write(f"0 {len(objects) + 1}\n".encode("ascii"))
    out.write(b"0000000000 65535 f \n")
    for objnum in range(1, len(objects) + 1):
        out.write(f"{offsets[objnum]:010d} 00000 n \n".encode("ascii"))
    out.write(b"trailer\n<< /Size " + str(len(objects) + 1).encode("ascii") + b" /Root 1 0 R >>\n")
    out.write(b"startxref\n" + str(xref_offset).encode("ascii") + b"\n%%EOF\n")
    return out.getvalue()


def _make_encrypted_pdf():
    """Build a valid, password-encrypted PDF using pypdf itself."""
    from pypdf import PdfWriter

    writer = PdfWriter()
    writer.add_blank_page(width=612, height=792)
    writer.encrypt(user_password="pass", owner_password="owner")
    buf = io.BytesIO()
    writer.write(buf)
    return buf.getvalue()


class TestExtractTextFromUpload(unittest.TestCase):
    # ---------- .txt / .md ----------
    def test_txt_round_trip(self):
        text, fmt = extract_text_from_upload("notes.txt", b"Hello, world!\nThis is a test.")
        self.assertEqual(fmt, "txt")
        self.assertEqual(text, "Hello, world!\nThis is a test.")

    def test_md_format(self):
        text, fmt = extract_text_from_upload("readme.md", b"# Title\n\nBody text here.")
        self.assertEqual(fmt, "md")
        self.assertIn("# Title", text)

    def test_case_insensitive_extensions(self):
        text1, fmt1 = extract_text_from_upload("NOTES.TXT", b"caps txt")
        text2, fmt2 = extract_text_from_upload("README.MD", b"caps md")
        self.assertEqual((fmt1, fmt2), ("txt", "md"))
        self.assertEqual((text1, text2), ("caps txt", "caps md"))

    def test_txt_strips_null_bytes(self):
        text, fmt = extract_text_from_upload("a.txt", b"He\0llo \0World\0")
        self.assertEqual(fmt, "txt")
        self.assertEqual(text, "Hello World")

    def test_txt_rejects_invalid_utf8(self):
        with self.assertRaises(HTTPException) as ctx:
            extract_text_from_upload("bad.txt", b"\xff\xfe\x00\x80\x81")
        self.assertEqual(ctx.exception.status_code, 400)

    def test_txt_rejects_oversized(self):
        big = b"A" * (500 * 1024 + 1)
        with self.assertRaises(HTTPException) as ctx:
            extract_text_from_upload("big.txt", big)
        self.assertEqual(ctx.exception.status_code, 400)

    def test_txt_at_cap_passes(self):
        exactly = b"A" * (500 * 1024)
        text, fmt = extract_text_from_upload("ok.txt", exactly)
        self.assertEqual(fmt, "txt")
        self.assertEqual(len(text), 500 * 1024)

    def test_txt_rejects_empty(self):
        for data in (b"", b"   ", b"\x00\x00", b"\t\n"):
            with self.assertRaises(HTTPException) as ctx:
                extract_text_from_upload("empty.txt", data)
            self.assertEqual(ctx.exception.status_code, 400)

    def test_unsupported_extension_rejected(self):
        with self.assertRaises(HTTPException) as ctx:
            extract_text_from_upload("script.exe", b"print(1)")
        self.assertEqual(ctx.exception.status_code, 400)

    def test_no_extension_rejected(self):
        with self.assertRaises(HTTPException) as ctx:
            extract_text_from_upload("README", b"hello world")
        self.assertEqual(ctx.exception.status_code, 400)

    # ---------- .pdf ----------
    def test_pdf_round_trip(self):
        raw = _make_pdf(
            [
                "First page content here is long enough to pass the limit.",
                "Second page content also has more than forty chars here.",
            ]
        )
        text, fmt = extract_text_from_upload("doc.pdf", raw)
        self.assertEqual(fmt, "pdf")
        self.assertIn("## Page 1\n\n", text)
        self.assertIn("## Page 2\n\n", text)
        self.assertIn("First page content", text)
        self.assertIn("Second page content", text)

    def test_pdf_rejects_oversized(self):
        raw = b"%PDF-" + b"X" * (5 * 1024 * 1024 + 1)
        with self.assertRaises(HTTPException) as ctx:
            extract_text_from_upload("big.pdf", raw)
        self.assertEqual(ctx.exception.status_code, 400)

    def test_pdf_at_exactly_5mb_raw_passes_size_check(self):
        # Exactly 5 MB raw must pass the size gate (only 1 byte over is rejected).
        exactly_5mb = b"%PDF-" + b"X" * (MAX_PDF_RAW_BYTES - len(b"%PDF-"))
        self.assertEqual(len(exactly_5mb), MAX_PDF_RAW_BYTES)
        try:
            extract_text_from_upload("boundary.pdf", exactly_5mb)
        except HTTPException as exc:
            # It may fail to parse (corrupt body) but must not be rejected as too large.
            self.assertNotEqual(exc.detail, "PDF file too large (max 5 MB)")

    def test_pdf_rejects_corrupt_with_valid_header(self):
        # Valid %PDF- magic but corrupt body exercises PdfReader's try/except path.
        corrupt = b"%PDF-1.4\nnot really a pdf structure at all %%EOF\n"
        with self.assertRaises(HTTPException) as ctx:
            extract_text_from_upload("corrupt.pdf", corrupt)
        self.assertEqual(ctx.exception.status_code, 400)
        self.assertIn("Could not read PDF file", ctx.exception.detail)

    def test_pdf_rejects_wrong_magic(self):
        with self.assertRaises(HTTPException) as ctx:
            extract_text_from_upload("fake.pdf", b"not a pdf at all")
        self.assertEqual(ctx.exception.status_code, 400)

    def test_pdf_rejects_encrypted(self):
        raw = _make_encrypted_pdf()
        with self.assertRaises(HTTPException) as ctx:
            extract_text_from_upload("enc.pdf", raw)
        self.assertEqual(ctx.exception.status_code, 400)

    def test_pdf_rejects_scanned_empty(self):
        raw = _make_pdf(["Hi"])  # only 2 chars < 40-char minimum
        with self.assertRaises(HTTPException) as ctx:
            extract_text_from_upload("scan.pdf", raw)
        self.assertEqual(ctx.exception.status_code, 400)

    def test_pdf_rejects_blank_page(self):
        raw = _make_pdf([""])
        with self.assertRaises(HTTPException) as ctx:
            extract_text_from_upload("blank.pdf", raw)
        self.assertEqual(ctx.exception.status_code, 400)

    @unittest.skipUnless(HAS_PYPDF, "pypdf is required for the encrypted-PDF builder")
    def test_encrypted_pdf_is_detected_encrypted(self):
        from pypdf import PdfReader

        reader = PdfReader(io.BytesIO(_make_encrypted_pdf()))
        self.assertTrue(reader.is_encrypted)

    def test_pdf_caps_pages_at_80(self):
        texts = [
            f"Page {i} content here with sufficient length to pass the forty char minimum."
            for i in range(81)
        ]
        raw = _make_pdf(texts)
        text, fmt = extract_text_from_upload("many.pdf", raw)
        self.assertEqual(fmt, "pdf")
        self.assertIn("## Page 80\n\n", text)
        self.assertNotIn("## Page 81", text)

    def test_pdf_output_cap(self):
        # 60 pages x 9000 chars of extracted text > 500 KB output cap
        # (raw stays well under the 5 MB raw cap and under 80 pages).
        long_text = "x" * 9000
        raw = _make_pdf([long_text] * 60)
        with self.assertRaises(HTTPException) as ctx:
            extract_text_from_upload("huge.pdf", raw)
        self.assertEqual(ctx.exception.status_code, 400)

    def test_pdf_whitespace_collapsed(self):
        raw = _make_pdf(
            ["Line one   \n\n   Line two\tLine three and more words to pass forty chars"]
        )
        text, fmt = extract_text_from_upload("ws.pdf", raw)
        self.assertEqual(fmt, "pdf")
        self.assertIn("Line one Line two Line three and more words to pass forty chars", text)
        self.assertNotIn("   \n\n   ", text)


if __name__ == "__main__":
    unittest.main(verbosity=2)
