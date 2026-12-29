"""Lightweight plain-text, legacy Markdown frontmatter, and PDF parsers."""

from __future__ import annotations

import logging
import re
from dataclasses import dataclass
from pathlib import Path

from pypdf import PdfReader

logging.getLogger("pypdf").setLevel(logging.ERROR)

SUPPORTED_IMAGE_EXTENSIONS = frozenset({".png", ".jpg", ".jpeg", ".webp", ".gif", ".heic"})
SUPPORTED_TEXT_EXTENSIONS = frozenset({".txt", ".md"})
SUPPORTED_PDF_EXTENSIONS = frozenset({".pdf"})
SUPPORTED_EXTENSIONS = (
    SUPPORTED_TEXT_EXTENSIONS | SUPPORTED_PDF_EXTENSIONS | SUPPORTED_IMAGE_EXTENSIONS
)

_HEADING_RE = re.compile(r"^#\s+(.+?)\s*$")
_MD_LINK_RE = re.compile(r"\[([^\]]+)\]\([^)]+\)")
_MD_DECOR_RE = re.compile(r"[`*_~]+")
_WHITESPACE_RE = re.compile(r"\s+")
_INLINE_TAG_RE = re.compile(r"(?:^|[\s(\[])#([A-Za-z][A-Za-z0-9_-]{0,39})", re.MULTILINE)


@dataclass(frozen=True)
class ParsedDocument:
    """Extracted metadata and searchable text for a single vault file."""

    title: str
    tags: tuple[str, ...]
    updated: str
    summary: str
    body: str
    fmt: str
    warning: str | None = None


def _strip_quotes(value: str) -> str:
    value = value.strip()
    if len(value) >= 2 and value[0] == value[-1] and value[0] in ("'", '"'):
        return value[1:-1].strip()
    return value


def _normalize_tags(raw_tags: list[str]) -> tuple[str, ...]:
    seen: set[str] = set()
    cleaned: list[str] = []
    for item in raw_tags:
        tag = _strip_quotes(item).lstrip("#").strip()
        if not tag:
            continue
        key = tag.lower()
        if key not in seen:
            seen.add(key)
            cleaned.append(tag)
    return tuple(cleaned)


def extract_inline_tags(text: str) -> tuple[str, ...]:
    """Extract optional inline ``#tags`` from plain text or Markdown.

    Matches ``#tag`` tokens preceded by start-of-line/string, whitespace, ``(``,
    or ``[`` whose body starts with an ASCII letter followed by up to 39 letters,
    digits, underscores, or hyphens. Pure numbers (``#123``) and URL fragments
    (``https://example.com#section``) are ignored. Deduplicates case-insensitively
    while preserving first-seen order.
    """
    seen: set[str] = set()
    tags: list[str] = []
    for match in _INLINE_TAG_RE.finditer(text):
        tag = match.group(1)
        key = tag.lower()
        if key not in seen:
            seen.add(key)
            tags.append(tag)
    return tuple(tags)


def parse_frontmatter(text: str) -> tuple[dict[str, str | list[str]], str]:
    """Parse minimal YAML frontmatter from the start of a legacy Markdown document.

    Supports scalar ``key: value`` pairs, inline lists ``tags: [a, b]``,
    comma-separated tag strings, and multiline ``- item`` lists without external
    dependencies.
    """
    if text.startswith("\ufeff"):
        text = text[1:]
    lines = text.splitlines()
    if not lines or lines[0].strip() != "---":
        return {}, text

    end_idx: int | None = None
    for idx in range(1, len(lines)):
        if lines[idx].strip() in ("---", "..."):
            end_idx = idx
            break

    if end_idx is None:
        return {}, text

    meta: dict[str, str | list[str]] = {}
    current_list_key: str | None = None

    for raw_line in lines[1:end_idx]:
        stripped = raw_line.strip()
        if not stripped or stripped.startswith("#"):
            continue

        if current_list_key is not None and stripped.startswith("- "):
            item = _strip_quotes(stripped[2:])
            existing = meta.setdefault(current_list_key, [])
            if isinstance(existing, list) and item:
                existing.append(item)
            continue

        current_list_key = None
        if ":" not in raw_line:
            continue

        key_part, val_part = raw_line.split(":", 1)
        key = key_part.strip().lower()
        val = val_part.strip()
        if not key:
            continue

        if not val:
            meta[key] = []
            current_list_key = key
        elif val.startswith("[") and val.endswith("]"):
            inner = val[1:-1].strip()
            items = [_strip_quotes(part) for part in inner.split(",") if part.strip()]
            meta[key] = items
        else:
            meta[key] = _strip_quotes(val)

    body = "\n".join(lines[end_idx + 1 :]).lstrip("\n")
    return meta, body


def _extract_tags(meta: dict[str, str | list[str]]) -> tuple[str, ...]:
    raw = meta.get("tags")
    if raw is None:
        return ()
    if isinstance(raw, list):
        return _normalize_tags(raw)
    if "," in raw:
        return _normalize_tags(raw.split(","))
    return _normalize_tags(raw.split())


def _extract_first_heading(body: str) -> str | None:
    in_code_block = False
    for line in body.splitlines():
        stripped = line.strip()
        if stripped.startswith("```"):
            in_code_block = not in_code_block
            continue
        if in_code_block:
            continue
        match = _HEADING_RE.match(stripped)
        if match:
            return match.group(1).strip()
    return None


_CONTROL_CHAR_RE = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]")


def _strip_control_chars(text: str) -> str:
    return _CONTROL_CHAR_RE.sub("", text)


def _clean_plain_snippet(text: str, max_len: int = 120) -> str:
    text = _strip_control_chars(text)
    text = _WHITESPACE_RE.sub(" ", text).strip()
    if len(text) <= max_len:
        return text
    return text[: max_len - 1].rstrip() + "…"


def _clean_snippet(text: str, max_len: int = 120) -> str:
    text = _strip_control_chars(text)
    text = _MD_LINK_RE.sub(r"\1", text)
    text = _MD_DECOR_RE.sub("", text)
    text = _WHITESPACE_RE.sub(" ", text).strip()
    if len(text) <= max_len:
        return text
    return text[: max_len - 1].rstrip() + "…"


def _is_tag_only_line(line: str) -> bool:
    stripped = line.strip()
    if not stripped:
        return False
    remainder = _INLINE_TAG_RE.sub("", stripped)
    return not remainder.strip(" \t,;|()[]")


def _extract_plain_text_summary(body: str) -> str:
    first_non_empty: str | None = None
    for line in body.splitlines():
        stripped = line.strip()
        if not stripped:
            continue
        if first_non_empty is None:
            first_non_empty = stripped
        if not _is_tag_only_line(stripped):
            return _clean_plain_snippet(stripped)
    return _clean_plain_snippet(first_non_empty) if first_non_empty else ""


def _extract_markdown_summary(body: str) -> str:
    in_code_block = False
    for line in body.splitlines():
        stripped = line.strip()
        if stripped.startswith("```"):
            in_code_block = not in_code_block
            continue
        if in_code_block or not stripped:
            continue
        if stripped.startswith("#") or stripped.startswith("|") or set(stripped) <= {"-", "=", "*"}:
            continue
        cleaned = stripped.lstrip("-*>• ").strip()
        if cleaned:
            return _clean_snippet(cleaned)
    return ""


def parse_markdown(path: Path, mtime_date: str) -> ParsedDocument:
    """Parse a legacy Markdown file's frontmatter, title, tags, summary, and body."""
    raw_text = path.read_text(encoding="utf-8", errors="replace")
    meta, body = parse_frontmatter(raw_text)

    raw_title = meta.get("title")
    title = raw_title if isinstance(raw_title, str) and raw_title else None
    if not title:
        title = _extract_first_heading(body) or path.stem

    raw_updated = meta.get("updated")
    updated = raw_updated if isinstance(raw_updated, str) and raw_updated else mtime_date

    raw_summary = meta.get("summary")
    summary = (
        _clean_snippet(raw_summary)
        if isinstance(raw_summary, str) and raw_summary
        else _extract_markdown_summary(body)
    )

    fm_tags = _extract_tags(meta)
    tags = fm_tags if fm_tags else extract_inline_tags(body)

    return ParsedDocument(
        title=title,
        tags=tags,
        updated=updated,
        summary=summary,
        body=body.strip(),
        fmt=path.suffix.lower(),
    )


def parse_plain_text(path: Path, mtime_date: str) -> ParsedDocument:
    """Parse a headerless plain text (.txt) note for full-text and tag indexing."""
    raw_text = path.read_text(encoding="utf-8", errors="replace")
    if raw_text.startswith("\ufeff"):
        raw_text = raw_text[1:]
    clean_text = _strip_control_chars(raw_text).replace("\r\n", "\n").replace("\r", "\n")
    body = clean_text.strip()
    return ParsedDocument(
        title=path.stem,
        tags=extract_inline_tags(body),
        updated=mtime_date,
        summary=_extract_plain_text_summary(body),
        body=body,
        fmt=path.suffix.lower(),
    )


def parse_pdf(path: Path, mtime_date: str) -> ParsedDocument:
    """Extract searchable text and metadata from a PDF using pypdf.

    Corrupted, encrypted, or image-only PDFs never abort the indexing run; they
    are indexed by filename/metadata with a diagnostic warning.
    """
    try:
        reader = PdfReader(str(path))
    except Exception as exc:  # noqa: BLE001 — PDF files can fail with diverse errors
        return ParsedDocument(
            title=path.stem,
            tags=(),
            updated=mtime_date,
            summary="(PDF could not be read)",
            body="",
            fmt=".pdf",
            warning=f"Could not read PDF {path.name}: {exc}",
        )

    if reader.is_encrypted:
        try:
            decrypted = reader.decrypt("")
        except Exception:  # noqa: BLE001
            decrypted = 0
        if not decrypted:
            return ParsedDocument(
                title=path.stem,
                tags=(),
                updated=mtime_date,
                summary="(encrypted PDF — text not indexed)",
                body="",
                fmt=".pdf",
                warning=f"Encrypted PDF skipped for text extraction: {path.name}",
            )

    title = path.stem
    try:
        meta_title = reader.metadata.title if reader.metadata else None
        if isinstance(meta_title, str) and meta_title.strip():
            title = meta_title.strip()
    except Exception:  # noqa: BLE001
        pass

    pages_text: list[str] = []
    warnings: list[str] = []
    for page_num, page in enumerate(reader.pages, start=1):
        try:
            extracted = page.extract_text() or ""
            if extracted.strip():
                pages_text.append(extracted.strip())
        except Exception as exc:  # noqa: BLE001
            warnings.append(f"page {page_num}: {exc}")

    body = "\n\n".join(pages_text)
    if body:
        summary = _clean_snippet(body)
    else:
        summary = "(no embedded text)"

    warning_msg = (
        f"Partial PDF extraction for {path.name} ({'; '.join(warnings)})" if warnings else None
    )
    return ParsedDocument(
        title=title,
        tags=(),
        updated=mtime_date,
        summary=summary,
        body=body,
        fmt=".pdf",
        warning=warning_msg,
    )


def parse_file(path: Path, mtime_date: str) -> ParsedDocument:
    """Dispatch parsing based on file extension."""
    suffix = path.suffix.lower()
    if suffix == ".md":
        return parse_markdown(path, mtime_date)
    if suffix == ".txt":
        return parse_plain_text(path, mtime_date)
    if suffix == ".pdf":
        return parse_pdf(path, mtime_date)
    if suffix in SUPPORTED_IMAGE_EXTENSIONS:
        return ParsedDocument(
            title=path.stem,
            tags=(),
            updated=mtime_date,
            summary="Image attachment",
            body="",
            fmt=suffix,
        )
    raise ValueError(f"Unsupported file extension: {suffix}")
