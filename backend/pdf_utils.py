"""
In-memory text extraction for uploaded files (.txt, .md, .pdf).

Everything is decoded/parsed in memory — zero disk writes.

Public interface:
    extract_text_from_upload(filename, raw_bytes) -> (clean_markdown_text, source_format)

source_format is one of "pdf", "txt", "md".
Raises HTTPException(400, ...) for invalid / encrypted / oversized / scanned / empty input.
"""

import io
import re
from typing import Tuple

from fastapi import HTTPException
from pypdf import PdfReader

MAX_TEXT_BYTES = 500 * 1024          # 500 KB cap for .txt/.md input and extracted output
MAX_PDF_RAW_BYTES = 5 * 1024 * 1024  # 5 MB raw cap for .pdf uploads
MAX_PDF_PAGES = 80                   # process at most 80 pages per PDF
MIN_PDF_CHARS = 40                   # reject empty / scanned PDFs (< 40 chars extracted)
PDF_MAGIC = b"%PDF-"

_WHITESPACE_RE = re.compile(r"\s+")


def _collapse(text: str) -> str:
    """Collapse runs of whitespace to a single space and strip ends."""
    return _WHITESPACE_RE.sub(" ", text).strip()


def extract_text_from_upload(filename: str, raw_bytes: bytes) -> Tuple[str, str]:
    """Extract text from an uploaded file entirely in memory.

    Returns (clean_markdown_text, source_format) where source_format is
    "pdf", "txt", or "md". Raises HTTPException(400, ...) on any invalid
    input: unsupported type, invalid UTF-8, oversized files, bad or
    magic-less PDFs, encrypted/corrupt/empty/scanned PDFs.
    Never writes to disk.
    """
    lower = (filename or "").lower()

    if lower.endswith(".pdf"):
        return _extract_pdf(raw_bytes)
    if lower.endswith(".txt") or lower.endswith(".md"):
        return _extract_plain(raw_bytes, lower)

    raise HTTPException(
        status_code=400,
        detail="Unsupported file type; only .txt, .md, and .pdf are allowed",
    )


def _extract_plain(raw_bytes: bytes, lower: str) -> Tuple[str, str]:
    if len(raw_bytes) > MAX_TEXT_BYTES:
        raise HTTPException(status_code=400, detail="Text file too large (max 500 KB)")
    try:
        text = raw_bytes.decode("utf-8")
    except UnicodeDecodeError:
        raise HTTPException(status_code=400, detail="Uploaded file must be valid UTF-8 text")
    # Remove NUL bytes, then trim surrounding whitespace; an all-whitespace
    # file counts as empty.
    text = text.replace("\x00", "").strip()
    if not text:
        raise HTTPException(status_code=400, detail="Text file is empty")
    source_format = "md" if lower.endswith(".md") else "txt"
    return text, source_format


def _extract_pdf(raw_bytes: bytes) -> Tuple[str, str]:
    if len(raw_bytes) > MAX_PDF_RAW_BYTES:
        raise HTTPException(status_code=400, detail="PDF file too large (max 5 MB)")
    if not raw_bytes.startswith(PDF_MAGIC):
        raise HTTPException(
            status_code=400, detail="Not a valid PDF file (missing %PDF- header)"
        )
    try:
        reader = PdfReader(io.BytesIO(raw_bytes))
    except Exception as exc:
        raise HTTPException(
            status_code=400, detail=f"Could not read PDF file: {exc}"
        ) from exc

    if getattr(reader, "is_encrypted", False):
        raise HTTPException(status_code=400, detail="Encrypted PDFs are not supported")

    # 80-page cap: silently process only the first MAX_PDF_PAGES pages;
    # remaining pages are not iterated or included in the output.
    parts = []
    extracted_chars = 0
    for index, page in enumerate(reader.pages[:MAX_PDF_PAGES], start=1):
        try:
            page_text = page.extract_text() or ""
        except Exception:
            page_text = ""
        extracted_chars += len(page_text)
        parts.append(f"## Page {index}\n\n{_collapse(page_text)}")

    result = "\n\n".join(parts)

    # Measure the 40-char minimum over extracted page text only, excluding the
    # "## Page N" headers, so a blank/scanned PDF cannot pass on headers alone.
    if extracted_chars < MIN_PDF_CHARS:
        raise HTTPException(
            status_code=400, detail="PDF appears empty or scanned (no extractable text)"
        )
    if len(result.encode("utf-8")) > MAX_TEXT_BYTES:
        raise HTTPException(status_code=400, detail="Extracted PDF text too large (max 500 KB)")

    return result, "pdf"
