"""One-time migration helpers for Notion Markdown+CSV and Evernote .enex exports.

Pure Python standard library only. All importers default to ``dry_run=True`` and
block notes flagged by :func:`cdp_brain.privacy.scan_sensitive` unless
``allow_sensitive=True`` is explicitly passed.
"""

from __future__ import annotations

import base64
import csv
import hashlib
import html
import json
import mimetypes
import os
import re
import shutil
import urllib.parse
import xml.etree.ElementTree as ET
import xml.parsers.expat as expat
from dataclasses import dataclass
from datetime import datetime, timezone
from html.parser import HTMLParser
from pathlib import Path

from cdp_brain.indexer import INDEX_FILENAME, IndexStats, index_vault
from cdp_brain.parsers import (
    SUPPORTED_IMAGE_EXTENSIONS,
    SUPPORTED_PDF_EXTENSIONS,
    extract_inline_tags,
    parse_frontmatter,
)
from cdp_brain.privacy import SensitiveFinding, scan_sensitive

_ATTACHMENT_EXTENSIONS = SUPPORTED_PDF_EXTENSIONS | SUPPORTED_IMAGE_EXTENSIONS
_IGNORED_FILENAMES = frozenset({INDEX_FILENAME, "desktop.ini", "Thumbs.db", "Icon\r"})

_NOTION_UUID_SUFFIX_RE = re.compile(r"[\s_-]+[0-9a-fA-F]{32}(?:_all)?$")
_FORBIDDEN_FILENAME_CHARS_RE = re.compile(r'[<>:"/\\|?*\x00-\x1f]')
_WHITESPACE_RE = re.compile(r"\s+")
_INLINE_TAG_CLEAN_RE = re.compile(r"[^A-Za-z0-9_-]+")
_MD_LINK_RE = re.compile(r"(!?)\[([^\]]*)\]\(([^)\r\n]+)\)")
_HEADING_RE = re.compile(r"^#\s+(.+?)\s*$")
_MD_ANY_HEADING_RE = re.compile(r"^\s*#{1,6}\s+(.*?)\s*#*\s*$")
_MD_BQ_RE = re.compile(r"^\s*>\s?")
_MD_HR_RE = re.compile(r"^\s*([-*_])(?:\s*\1){2,}\s*$")
_MD_INLINE_CODE_RE = re.compile(r"`([^`]+)`")
_MD_BOLD_AST_RE = re.compile(r"\*\*(.+?)\*\*")
_MD_BOLD_UND_RE = re.compile(r"(?<!\w)__(.+?)__(?!\w)")
_MD_ITALIC_AST_RE = re.compile(r"(?<!\*)\*(?!\s)(.+?)(?<!\s)\*(?!\*)")
_MD_ITALIC_UND_RE = re.compile(r"(?<!\w)_(?!\s)(.+?)(?<!\s)_(?!\w)")
_MD_STRIKE_RE = re.compile(r"~~(.+?)~~")
_MD_DECOR_RE = re.compile(r"[`*_~]+")
_ISO_DATE_RE = re.compile(r"\b(\d{4})[-/](\d{2})[-/](\d{2})\b")
_ENEX_TS_RE = re.compile(r"^(\d{4})(\d{2})(\d{2})T\d{6}Z?$")

_BENIGN_ENEX_DOCTYPE_RE = re.compile(
    r"<!DOCTYPE\s+en-export\s+SYSTEM\s+[\"']https?://xml\.evernote\.com/pub/evernote-export\d*\.dtd[\"']\s*>",
    re.IGNORECASE,
)
_BENIGN_ENML_DOCTYPE_RE = re.compile(
    r"<!DOCTYPE\s+en-note\s+SYSTEM\s+[\"']https?://xml\.evernote\.com/pub/enml\d*\.dtd[\"']\s*>",
    re.IGNORECASE,
)
_XML_DECL_RE = re.compile(r"<\?xml\b[^>]*\?>", re.IGNORECASE)
_ANY_DOCTYPE_RE = re.compile(r"<!DOCTYPE\b", re.IGNORECASE)
_ANY_ENTITY_RE = re.compile(r"<!ENTITY\b", re.IGNORECASE)

_MIME_EXTENSION_MAP: dict[str, str] = {
    "application/pdf": ".pdf",
    "image/jpeg": ".jpg",
    "image/jpg": ".jpg",
    "image/png": ".png",
    "image/gif": ".gif",
    "image/webp": ".webp",
    "image/heic": ".heic",
    "image/heif": ".heic",
    "text/plain": ".txt",
    "text/markdown": ".md",
}


@dataclass(frozen=True)
class ImportedAttachment:
    """Attachment file planned or written alongside an imported note."""

    source_name: str
    dest_rel_path: str
    written: bool

    def to_dict(self) -> dict[str, object]:
        return {
            "source_name": self.source_name,
            "dest_rel_path": self.dest_rel_path,
            "written": self.written,
        }


@dataclass(frozen=True)
class ImportedItem:
    """Record of one note or standalone attachment processed by an importer."""

    source: str
    dest_rel_path: str
    title: str
    folder: str
    tags: tuple[str, ...]
    updated: str
    attachments: tuple[ImportedAttachment, ...] = ()
    sensitive_findings: tuple[SensitiveFinding, ...] = ()
    status: str = "planned"  # "planned" | "imported" | "skipped_sensitive" | "error"
    note: str = ""

    def to_dict(self) -> dict[str, object]:
        return {
            "source": self.source,
            "dest_rel_path": self.dest_rel_path,
            "title": self.title,
            "folder": self.folder,
            "tags": list(self.tags),
            "updated": self.updated,
            "status": self.status,
            "note": self.note,
            "attachments": [att.to_dict() for att in self.attachments],
            "sensitive_findings": [f.to_dict() for f in self.sensitive_findings],
        }


@dataclass(frozen=True)
class ImportReport:
    """Structured report returned by :func:`import_notion` and :func:`import_enex`."""

    importer: str
    source: Path
    vault_path: Path
    dry_run: bool
    allow_sensitive: bool
    items: tuple[ImportedItem, ...]
    warnings: tuple[str, ...] = ()
    errors: tuple[str, ...] = ()
    index_stats: IndexStats | None = None

    @property
    def planned_count(self) -> int:
        return sum(1 for item in self.items if item.status == "planned")

    @property
    def imported_count(self) -> int:
        return sum(1 for item in self.items if item.status == "imported")

    @property
    def skipped_sensitive_count(self) -> int:
        return sum(1 for item in self.items if item.status == "skipped_sensitive")

    @property
    def error_count(self) -> int:
        return sum(1 for item in self.items if item.status == "error") + len(self.errors)

    @property
    def sensitive_items(self) -> tuple[ImportedItem, ...]:
        return tuple(item for item in self.items if item.sensitive_findings)

    @property
    def attachment_count(self) -> int:
        return sum(
            len(item.attachments)
            for item in self.items
            if item.status in ("planned", "imported")
        )

    def to_dict(self) -> dict[str, object]:
        index_dict: dict[str, object] | None = None
        if self.index_stats is not None:
            index_dict = {
                "added": self.index_stats.added,
                "updated": self.index_stats.updated,
                "removed": self.index_stats.removed,
                "skipped": self.index_stats.skipped,
                "total": self.index_stats.total,
                "index_written": self.index_stats.index_written,
                "elapsed_ms": round(self.index_stats.elapsed_ms, 2),
            }
        return {
            "importer": self.importer,
            "source": str(self.source),
            "vault_path": str(self.vault_path),
            "dry_run": self.dry_run,
            "allow_sensitive": self.allow_sensitive,
            "summary": {
                "total": len(self.items),
                "planned": self.planned_count,
                "imported": self.imported_count,
                "skipped_sensitive": self.skipped_sensitive_count,
                "sensitive_flagged": len(self.sensitive_items),
                "attachments": self.attachment_count,
                "warnings": len(self.warnings),
                "errors": self.error_count,
            },
            "items": [item.to_dict() for item in self.items],
            "warnings": list(self.warnings),
            "errors": list(self.errors),
            "index_stats": index_dict,
        }


# ---------------------------------------------------------------------------
# Shared naming, path-safety, plain-text rendering, and date helpers
# ---------------------------------------------------------------------------


def strip_notion_uuid(name: str) -> str:
    """Remove Notion's trailing 32-hex-character UUID suffix from a name stem."""
    cleaned = _NOTION_UUID_SUFFIX_RE.sub("", name).strip()
    return cleaned if cleaned else name.strip()


def _sanitize_component(raw: str, *, fallback: str = "Untitled") -> str:
    """Sanitize a single folder or filename component against traversal & invalid chars."""
    # Extract basename across both POSIX and Windows separators so traversal paths
    # like "../../etc/passwd" or "C:\\evil\\file.pdf" are stripped to their leaf name.
    leaf = raw.replace("\\", "/").rsplit("/", 1)[-1]
    leaf = leaf.replace("\x00", "")
    leaf = _FORBIDDEN_FILENAME_CHARS_RE.sub(" ", leaf)
    leaf = _WHITESPACE_RE.sub(" ", leaf).strip()
    leaf = leaf.lstrip(".")
    while ".." in leaf:
        leaf = leaf.replace("..", ".")
    leaf = leaf.strip(" .")
    if not leaf or leaf in (".", ".."):
        return fallback
    return leaf


def _sanitize_filename(raw: str, *, fallback: str = "Untitled", default_ext: str = "") -> str:
    """Sanitize a filename (preserving a safe extension) against path traversal."""
    cleaned = _sanitize_component(raw, fallback=fallback)
    if default_ext and not Path(cleaned).suffix:
        cleaned = f"{cleaned}{default_ext}"
    if cleaned.lower() == INDEX_FILENAME.lower():
        cleaned = "imported-index.txt"
    return cleaned


def _ensure_within_vault(target: Path, vault_root: Path) -> Path:
    """Verify *target* resolves strictly inside *vault_root*."""
    resolved_root = vault_root.resolve()
    resolved_target = target.resolve()
    try:
        resolved_target.relative_to(resolved_root)
    except ValueError as exc:
        raise ValueError(
            f"Refusing to write outside vault root ({resolved_root}): {target}"
        ) from exc
    return resolved_target


def _collision_key(path: Path) -> tuple[Path, str]:
    return (path.parent.resolve(), path.name.lower())


def _allocate_dest_path(
    dest_dir: Path,
    filename: str,
    reserved: set[tuple[Path, str]],
    *,
    vault_root: Path,
    commit: bool = True,
) -> Path:
    """Choose a deterministic non-colliding path inside *dest_dir* (``-2``, ``-3``, ...)."""
    safe_name = _sanitize_filename(filename)
    stem = Path(safe_name).stem or "Untitled"
    suffix = Path(safe_name).suffix

    counter = 1
    while True:
        candidate_name = safe_name if counter == 1 else f"{stem}-{counter}{suffix}"
        candidate = _ensure_within_vault(dest_dir / candidate_name, vault_root)
        key = _collision_key(candidate)
        if key not in reserved and not candidate.exists():
            if commit:
                reserved.add(key)
            return candidate
        counter += 1


def _to_inline_tag(raw: str) -> str:
    cleaned = raw.strip().strip("'\"").lstrip("#").strip()
    cleaned = cleaned.replace(",", " ").replace("[", "").replace("]", "").strip()
    cleaned = _WHITESPACE_RE.sub("-", cleaned)
    cleaned = _INLINE_TAG_CLEAN_RE.sub("", cleaned).strip("-_")
    if not cleaned or not cleaned[0].isalpha():
        return ""
    return cleaned[:40]


def _normalize_tags(raw_tags: list[str] | tuple[str, ...]) -> tuple[str, ...]:
    seen: set[str] = set()
    result: list[str] = []
    for raw in raw_tags:
        tag = _to_inline_tag(raw)
        if not tag:
            continue
        key = tag.lower()
        if key not in seen:
            seen.add(key)
            result.append(tag)
    return tuple(result)


def _split_tag_string(raw: str) -> list[str]:
    if not raw.strip():
        return []
    if "," in raw or ";" in raw:
        return [part.strip() for part in re.split(r"[,;]", raw) if part.strip()]
    return [raw.strip()]


def _parse_date_string(raw: str | None, fallback: str) -> str:
    """Normalize common Notion/Evernote date strings to ``YYYY-MM-DD``."""
    if not raw or not raw.strip():
        return fallback
    value = raw.strip()

    enex_match = _ENEX_TS_RE.match(value)
    if enex_match:
        return f"{enex_match.group(1)}-{enex_match.group(2)}-{enex_match.group(3)}"

    iso_match = _ISO_DATE_RE.search(value)
    if iso_match:
        return f"{iso_match.group(1)}-{iso_match.group(2)}-{iso_match.group(3)}"

    # Common Notion human-readable formats (e.g., "December 29, 2026 10:15 AM")
    cleaned = re.sub(r"\s+\d{1,2}:\d{2}(?::\d{2})?(?:\s*[AP]M)?(?:\s*[A-Z]{2,5})?$", "", value, flags=re.IGNORECASE).strip()
    for fmt in ("%B %d, %Y", "%b %d, %Y", "%d %B %Y", "%d %b %Y", "%m/%d/%Y"):
        try:
            return datetime.strptime(cleaned, fmt).strftime("%Y-%m-%d")
        except ValueError:
            continue

    return fallback


def _today_utc() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%d")


def _extract_first_heading(body: str) -> str | None:
    in_code = False
    for line in body.splitlines():
        stripped = line.strip()
        if stripped.startswith("```"):
            in_code = not in_code
            continue
        if in_code:
            continue
        match = _HEADING_RE.match(stripped)
        if match:
            return match.group(1).strip()
    return None


def _clean_summary(text: str, max_len: int = 120) -> str:
    text = re.sub(r"[\x00-\x1f\x7f]+", " ", text)
    text = re.sub(r"!?\[([^\]]*)\]\([^)]+\)", r"\1", text)
    text = _MD_DECOR_RE.sub("", text)
    text = _WHITESPACE_RE.sub(" ", text).strip()
    if len(text) <= max_len:
        return text
    return text[: max_len - 1].rstrip() + "…"


def _extract_summary(body: str) -> str:
    in_code = False
    for line in body.splitlines():
        stripped = line.strip()
        if stripped.startswith("```"):
            in_code = not in_code
            continue
        if in_code or not stripped:
            continue
        if stripped.startswith("#") or stripped.startswith("|") or set(stripped) <= {"-", "=", "*"}:
            continue
        cleaned = re.sub(r"^[-*>•]+\s*(?:\[[ xX]\]\s*)?", "", stripped).strip()
        if cleaned:
            return _clean_summary(cleaned)
    return ""


def _strip_inline_markdown(line: str) -> str:
    text = _MD_INLINE_CODE_RE.sub(r"\1", line)
    text = _MD_BOLD_AST_RE.sub(r"\1", text)
    text = _MD_BOLD_UND_RE.sub(r"\1", text)
    text = _MD_ITALIC_AST_RE.sub(r"\1", text)
    text = _MD_ITALIC_UND_RE.sub(r"\1", text)
    text = _MD_STRIKE_RE.sub(r"\1", text)
    return text


def _markdown_to_plain_text(md_text: str, *, drop_leading_title: str | None = None) -> str:
    """Convert Markdown body text into clean, readable plain text."""
    lines = md_text.replace("\r\n", "\n").replace("\r", "\n").splitlines()
    out: list[str] = []
    in_code = False
    dropped_title = False
    norm_title = drop_leading_title.strip().lower() if drop_leading_title else None

    for raw_line in lines:
        stripped = raw_line.strip()
        if stripped.startswith("```"):
            in_code = not in_code
            continue
        if in_code:
            out.append(raw_line.rstrip())
            continue
        if _MD_HR_RE.match(raw_line):
            out.append("")
            continue

        h_match = _MD_ANY_HEADING_RE.match(raw_line)
        if h_match:
            heading_text = _strip_inline_markdown(h_match.group(1)).strip()
            if (
                not dropped_title
                and norm_title
                and not any(line.strip() for line in out)
                and heading_text.lower() == norm_title
            ):
                dropped_title = True
                continue
            out.append(heading_text)
            continue

        cleaned = _MD_BQ_RE.sub("", raw_line)
        cleaned = _strip_inline_markdown(cleaned)
        out.append(cleaned.rstrip())

    collapsed = "\n".join(out)
    collapsed = re.sub(r"\n{3,}", "\n\n", collapsed)
    return collapsed.strip()


def _render_plain_text_document(
    *,
    body: str,
    tags: tuple[str, ...],
) -> str:
    """Render a pure headerless plain-text note with optional trailing inline ``#tags``."""
    sections: list[str] = []
    clean_body = body.strip()
    if clean_body:
        sections.append(clean_body)

    existing_tags = {t.lower() for t in extract_inline_tags(clean_body)}
    missing_tags = [tag for tag in tags if tag.lower() not in existing_tags]
    if missing_tags:
        sections.append(" ".join(f"#{tag}" for tag in missing_tags))

    if not sections:
        return ""
    return "\n\n".join(sections) + "\n"


def _merge_findings(
    *finding_lists: list[SensitiveFinding],
) -> tuple[SensitiveFinding, ...]:
    seen: set[tuple[str, int, str]] = set()
    merged: list[SensitiveFinding] = []
    for flist in finding_lists:
        for finding in flist:
            key = (finding.rule, finding.line_number, finding.redacted_excerpt)
            if key not in seen:
                seen.add(key)
                merged.append(finding)
    return tuple(merged)


# ---------------------------------------------------------------------------
# Notion Markdown + CSV importer
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class _NotionCsvMeta:
    title: str
    tags: tuple[str, ...]
    updated: str | None
    summary: str | None


def _parse_notion_csv(csv_path: Path) -> list[_NotionCsvMeta]:
    """Extract note title, tags, updated date, and summary rows from a Notion CSV."""
    records: list[_NotionCsvMeta] = []
    with csv_path.open("r", encoding="utf-8-sig", errors="replace", newline="") as fh:
        reader = csv.DictReader(fh)
        if not reader.fieldnames:
            return records

        field_map = {name.strip().lower(): name for name in reader.fieldnames if name}
        title_col = next(
            (field_map[k] for k in ("name", "title", "page", "note") if k in field_map),
            reader.fieldnames[0],
        )
        tag_cols = [
            field_map[k]
            for k in ("tags", "tag", "category", "categories", "labels", "label")
            if k in field_map
        ]
        updated_col = next(
            (
                field_map[k]
                for k in (
                    "updated",
                    "last edited",
                    "last edited time",
                    "modified",
                    "date",
                    "created",
                    "created time",
                )
                if k in field_map
            ),
            None,
        )
        summary_col = next(
            (
                field_map[k]
                for k in ("summary", "description", "excerpt", "notes")
                if k in field_map
            ),
            None,
        )

        for row in reader:
            raw_title = (row.get(title_col) or "").strip()
            if not raw_title:
                continue
            raw_tags: list[str] = []
            for col in tag_cols:
                cell = row.get(col) or ""
                raw_tags.extend(_split_tag_string(cell))
            raw_updated = (row.get(updated_col) or "").strip() if updated_col else ""
            raw_summary = (row.get(summary_col) or "").strip() if summary_col else ""
            records.append(
                _NotionCsvMeta(
                    title=raw_title,
                    tags=_normalize_tags(raw_tags),
                    updated=raw_updated or None,
                    summary=raw_summary or None,
                )
            )
    return records


def _clean_notion_rel_folder(rel_parent: Path) -> tuple[str, ...]:
    if rel_parent == Path("."):
        return ()
    parts: list[str] = []
    for part in rel_parent.parts:
        stripped = strip_notion_uuid(part)
        parts.append(_sanitize_component(stripped, fallback="Imported"))
    return tuple(parts)


def _split_md_link_target(raw_target: str) -> tuple[str, str]:
    """Split a Markdown link destination into ``(url_part, optional_title_part)``."""
    stripped = raw_target.strip()
    if stripped.startswith("<") and ">" in stripped:
        end = stripped.index(">")
        return stripped[1:end], stripped[end + 1 :]
    match = re.match(r'^(\S+)(\s+(?:"[^"]*"|\'[^\']*\'))$', stripped)
    if match:
        return match.group(1), match.group(2)
    return stripped, ""


def _resolve_notion_source_target(src_md: Path, decoded_path: str, source_root: Path) -> Path | None:
    """Resolve a relative Markdown link inside *source_root*, returning None if outside."""
    try:
        candidate = (src_md.parent / decoded_path).resolve()
        candidate.relative_to(source_root.resolve())
    except (ValueError, OSError):
        return None
    if candidate.is_file():
        return candidate
    return None


def import_notion(
    source_dir: Path,
    vault_path: Path,
    *,
    db_path: Path | None = None,
    dry_run: bool = True,
    allow_sensitive: bool = False,
) -> ImportReport:
    """Import a Notion Markdown + CSV export into *vault_path*.

    Defaults to ``dry_run=True`` (writes nothing). Any note flagged by
    :func:`cdp_brain.privacy.scan_sensitive` is skipped unless
    ``allow_sensitive=True``.
    """
    source_root = Path(source_dir).expanduser().resolve()
    vault_root = Path(vault_path).expanduser().resolve()
    resolved_db = Path(db_path).expanduser().resolve() if db_path is not None else None

    if not source_root.is_dir():
        raise FileNotFoundError(f"Notion export directory does not exist: {source_root}")

    csv_files: list[Path] = []
    md_files: list[Path] = []
    attachment_files: list[Path] = []
    warnings: list[str] = []

    for root_str, dirnames, filenames in os.walk(source_root):
        dirnames[:] = sorted(d for d in dirnames if not d.startswith("."))
        root = Path(root_str)
        for filename in sorted(filenames):
            if filename.startswith(".") or filename in _IGNORED_FILENAMES:
                continue
            abs_path = root / filename
            suffix = abs_path.suffix.lower()
            if suffix == ".csv":
                csv_files.append(abs_path)
            elif suffix == ".md":
                md_files.append(abs_path)
            elif suffix in _ATTACHMENT_EXTENSIONS:
                attachment_files.append(abs_path)

    # Index companion CSV metadata by (scope_dir, normalized_title) and globally by title.
    csv_scoped: dict[tuple[Path, str], _NotionCsvMeta] = {}
    csv_global: dict[str, _NotionCsvMeta] = {}
    for csv_path in csv_files:
        try:
            rows = _parse_notion_csv(csv_path)
        except OSError as exc:
            warnings.append(f"Could not read CSV {csv_path.name}: {exc}")
            continue
        csv_clean_stem = strip_notion_uuid(csv_path.stem).lower()
        # Match notes either in the same directory as the CSV or in a sibling folder
        # sharing the CSV's cleaned name (standard Notion database export layout).
        companion_dirs = [csv_path.parent]
        for sibling in sorted(csv_path.parent.iterdir()):
            if sibling.is_dir() and strip_notion_uuid(sibling.name).lower() == csv_clean_stem:
                companion_dirs.append(sibling)
        for rec in rows:
            key_title = rec.title.strip().lower()
            for scope_dir in companion_dirs:
                csv_scoped[(scope_dir.resolve(), key_title)] = rec
            csv_global.setdefault(key_title, rec)

    # Identify per-page attachment companion folders (same parent & stem as a .md note,
    # containing no nested .md files).
    md_dir_set = {p.parent.resolve() for p in md_files}
    companion_attachments_by_md: dict[Path, list[Path]] = {}
    claimed_attachments: set[Path] = set()
    for src_md in md_files:
        raw_stem = src_md.stem
        clean_stem = strip_notion_uuid(raw_stem)
        page_attachments: list[Path] = []
        for candidate_name in (raw_stem, clean_stem):
            comp_dir = src_md.parent / candidate_name
            if comp_dir.is_dir():
                comp_resolved = comp_dir.resolve()
                has_nested_md = any(
                    d == comp_resolved or comp_resolved in d.parents for d in md_dir_set
                )
                if not has_nested_md:
                    for att in sorted(comp_dir.rglob("*")):
                        if (
                            att.is_file()
                            and not att.name.startswith(".")
                            and att.suffix.lower() in _ATTACHMENT_EXTENSIONS
                        ):
                            att_resolved = att.resolve()
                            if att_resolved not in claimed_attachments:
                                page_attachments.append(att_resolved)
                                claimed_attachments.add(att_resolved)
        if page_attachments:
            companion_attachments_by_md[src_md.resolve()] = page_attachments

    reserved: set[tuple[Path, str]] = set()

    # Pass 1: Read notes, compute metadata, run privacy scan, and plan destination paths.
    @dataclass
    class _PreparedNotionNote:
        src_md: Path
        rel_src: str
        dest_txt: Path
        folder_label: str
        title: str
        tags: tuple[str, ...]
        updated: str
        summary: str
        body: str
        findings: tuple[SensitiveFinding, ...]
        blocked: bool

    prepared_notes: list[_PreparedNotionNote] = []
    dest_txt_by_src: dict[Path, Path] = {}

    for src_md in md_files:
        rel_src = src_md.relative_to(source_root).as_posix()
        raw_text = src_md.read_text(encoding="utf-8-sig", errors="replace")
        fm, body = parse_frontmatter(raw_text)

        clean_stem = _sanitize_component(strip_notion_uuid(src_md.stem), fallback="Untitled")
        rel_parent = src_md.parent.relative_to(source_root)
        clean_folder_parts = _clean_notion_rel_folder(rel_parent)
        dest_dir = (
            _ensure_within_vault(vault_root.joinpath(*clean_folder_parts), vault_root)
            if clean_folder_parts
            else vault_root
        )
        folder_label = "/".join(clean_folder_parts) if clean_folder_parts else "/"

        # Match companion CSV metadata by frontmatter title, heading, or cleaned filename stem.
        fm_title = fm.get("title") if isinstance(fm.get("title"), str) else None
        heading_title = _extract_first_heading(body)
        lookup_candidates = [
            c.strip().lower()
            for c in (fm_title, heading_title, clean_stem)
            if c and c.strip()
        ]
        csv_meta: _NotionCsvMeta | None = None
        for cand in lookup_candidates:
            csv_meta = csv_scoped.get((src_md.parent.resolve(), cand)) or csv_global.get(cand)
            if csv_meta is not None:
                break

        title = (
            (fm_title.strip() if fm_title and fm_title.strip() else None)
            or (csv_meta.title if csv_meta else None)
            or heading_title
            or clean_stem
        )

        fm_tags_raw = fm.get("tags")
        fm_tags: list[str] = []
        if isinstance(fm_tags_raw, list):
            fm_tags = fm_tags_raw
        elif isinstance(fm_tags_raw, str):
            fm_tags = _split_tag_string(fm_tags_raw)
        combined_tags = _normalize_tags(
            [*fm_tags, *(csv_meta.tags if csv_meta else ())]
        )

        mtime_date = datetime.fromtimestamp(
            src_md.stat().st_mtime, tz=timezone.utc
        ).strftime("%Y-%m-%d")
        fm_updated = fm.get("updated") if isinstance(fm.get("updated"), str) else None
        updated = _parse_date_string(
            fm_updated or (csv_meta.updated if csv_meta else None),
            fallback=mtime_date,
        )

        fm_summary = fm.get("summary") if isinstance(fm.get("summary"), str) else None
        summary = (
            _clean_summary(fm_summary)
            if fm_summary and fm_summary.strip()
            else (
                _clean_summary(csv_meta.summary)
                if csv_meta and csv_meta.summary
                else _extract_summary(body)
            )
        )

        # Scan raw text + title/tags + cleaned filename + companion attachment names.
        scan_lists: list[list[SensitiveFinding]] = [
            scan_sensitive(raw_text, filename=f"{clean_stem}.txt"),
            scan_sensitive(f"{title}\n{' '.join(combined_tags)}\n{summary}"),
        ]
        for comp_att in companion_attachments_by_md.get(src_md.resolve(), ()):
            clean_att_name = _sanitize_filename(
                strip_notion_uuid(comp_att.stem) + comp_att.suffix.lower()
            )
            scan_lists.append(scan_sensitive("", filename=clean_att_name))
        findings = _merge_findings(*scan_lists)
        blocked = bool(findings) and not allow_sensitive

        dest_txt = _allocate_dest_path(
            dest_dir,
            f"{clean_stem}.txt",
            reserved,
            vault_root=vault_root,
            commit=not blocked,
        )
        if not blocked:
            dest_txt_by_src[src_md.resolve()] = dest_txt

        prepared_notes.append(
            _PreparedNotionNote(
                src_md=src_md,
                rel_src=rel_src,
                dest_txt=dest_txt,
                folder_label=folder_label,
                title=title,
                tags=combined_tags,
                updated=updated,
                summary=summary,
                body=body,
                findings=findings,
                blocked=blocked,
            )
        )

    # Pass 2: Convert Markdown & links to plain text, attach linked/companion assets, and write if not dry_run.
    items: list[ImportedItem] = []
    handled_attachments: set[Path] = set()

    for note in prepared_notes:
        note_attachments: list[tuple[Path, Path]] = []  # (src_att, dest_att)
        note_att_map: dict[Path, Path] = {}
        linked_attachments: set[Path] = set()

        def _attach_file(src_att: Path) -> Path:
            resolved_att = src_att.resolve()
            if resolved_att in note_att_map:
                return note_att_map[resolved_att]
            cleaned_stem = strip_notion_uuid(src_att.stem)
            cleaned_att_name = _sanitize_filename(
                f"{cleaned_stem}{src_att.suffix.lower()}",
                fallback="attachment",
                default_ext=src_att.suffix.lower(),
            )
            dest_att = _allocate_dest_path(
                note.dest_txt.parent,
                cleaned_att_name,
                reserved,
                vault_root=vault_root,
                commit=not note.blocked,
            )
            note_att_map[resolved_att] = dest_att
            note_attachments.append((resolved_att, dest_att))
            handled_attachments.add(resolved_att)
            return dest_att

        def _rewrite_link(match: re.Match[str]) -> str:
            label = match.group(2).strip()
            raw_target = match.group(3)
            url_part, _ = _split_md_link_target(raw_target)
            lower_url = url_part.lower()

            if lower_url.startswith(("javascript:", "vbscript:", "data:")):
                return label

            if (
                not url_part
                or url_part.startswith("#")
                or url_part.startswith("/")
                or lower_url.startswith(("http://", "https://", "mailto:", "tel:"))
            ):
                if label and url_part and label != url_part:
                    return f"{label} ({url_part})"
                return label or url_part

            path_part, _, _ = url_part.partition("#")
            path_part, _, _ = path_part.partition("?")
            decoded_path = urllib.parse.unquote(path_part)
            resolved_target = _resolve_notion_source_target(note.src_md, decoded_path, source_root)
            if resolved_target is None:
                return label or url_part

            target_suffix = resolved_target.suffix.lower()
            if target_suffix in _ATTACHMENT_EXTENSIONS:
                dest_att = _attach_file(resolved_target)
                linked_attachments.add(resolved_target.resolve())
                rel_new = Path(os.path.relpath(dest_att, note.dest_txt.parent)).as_posix()
                if label and label.lower() != rel_new.lower():
                    return f"{label} ({rel_new})"
                return rel_new

            if target_suffix == ".md" and resolved_target in dest_txt_by_src:
                dest_other = dest_txt_by_src[resolved_target]
                rel_new = Path(os.path.relpath(dest_other, note.dest_txt.parent)).as_posix()
                if label and label.lower() != rel_new.lower():
                    return f"{label} ({rel_new})"
                return rel_new

            return label or url_part

        rewritten_body = _MD_LINK_RE.sub(_rewrite_link, note.body)
        plain_body = _markdown_to_plain_text(rewritten_body, drop_leading_title=note.title)

        # Also include any unlinked companion attachments from the page's companion folder.
        unlinked_companion_dests: list[Path] = []
        for comp_att in companion_attachments_by_md.get(note.src_md.resolve(), ()):
            if comp_att not in note_att_map:
                dest_att = _attach_file(comp_att)
                unlinked_companion_dests.append(dest_att)
            elif comp_att not in linked_attachments:
                unlinked_companion_dests.append(note_att_map[comp_att])

        if unlinked_companion_dests:
            att_lines = ["Attachments:"]
            for dest_att in unlinked_companion_dests:
                rel_new = Path(os.path.relpath(dest_att, note.dest_txt.parent)).as_posix()
                att_lines.append(f"- {rel_new}")
            att_block = "\n".join(att_lines)
            plain_body = f"{plain_body}\n\n{att_block}" if plain_body else att_block

        # Check linked attachment filenames for sensitive hints too.
        extra_findings: list[list[SensitiveFinding]] = []
        for src_att, dest_att in note_attachments:
            extra_findings.append(scan_sensitive("", filename=dest_att.name))
        all_findings = _merge_findings(list(note.findings), *extra_findings)
        blocked = bool(all_findings) and not allow_sensitive
        if blocked and not note.blocked:
            reserved.discard(_collision_key(note.dest_txt))
            for _, dest_att in note_attachments:
                reserved.discard(_collision_key(dest_att))

        rendered_txt = _render_plain_text_document(
            body=plain_body,
            tags=note.tags,
        )

        written_attachments: list[ImportedAttachment] = []
        if blocked:
            status = "skipped_sensitive"
            for src_att, dest_att in note_attachments:
                written_attachments.append(
                    ImportedAttachment(
                        source_name=src_att.name,
                        dest_rel_path=dest_att.relative_to(vault_root).as_posix(),
                        written=False,
                    )
                )
        elif dry_run:
            status = "planned"
            for src_att, dest_att in note_attachments:
                written_attachments.append(
                    ImportedAttachment(
                        source_name=src_att.name,
                        dest_rel_path=dest_att.relative_to(vault_root).as_posix(),
                        written=False,
                    )
                )
        else:
            note.dest_txt.parent.mkdir(parents=True, exist_ok=True)
            note.dest_txt.write_text(rendered_txt, encoding="utf-8")
            for src_att, dest_att in note_attachments:
                dest_att.parent.mkdir(parents=True, exist_ok=True)
                shutil.copy2(src_att, dest_att)
                written_attachments.append(
                    ImportedAttachment(
                        source_name=src_att.name,
                        dest_rel_path=dest_att.relative_to(vault_root).as_posix(),
                        written=True,
                    )
                )
            status = "imported"

        items.append(
            ImportedItem(
                source=note.rel_src,
                dest_rel_path=note.dest_txt.relative_to(vault_root).as_posix(),
                title=note.title,
                folder=note.folder_label,
                tags=note.tags,
                updated=note.updated,
                attachments=tuple(written_attachments),
                sensitive_findings=all_findings,
                status=status,
            )
        )

    # Pass 3: Preserve any standalone unlinked attachments in the export directory.
    for att in attachment_files:
        att_resolved = att.resolve()
        if att_resolved in handled_attachments:
            continue
        rel_src = att.relative_to(source_root).as_posix()
        clean_folder_parts = _clean_notion_rel_folder(att.parent.relative_to(source_root))
        dest_dir = (
            _ensure_within_vault(vault_root.joinpath(*clean_folder_parts), vault_root)
            if clean_folder_parts
            else vault_root
        )
        folder_label = "/".join(clean_folder_parts) if clean_folder_parts else "/"
        cleaned_stem = strip_notion_uuid(att.stem)
        cleaned_name = _sanitize_filename(
            f"{cleaned_stem}{att.suffix.lower()}",
            fallback="attachment",
            default_ext=att.suffix.lower(),
        )
        findings = tuple(scan_sensitive("", filename=cleaned_name))
        blocked = bool(findings) and not allow_sensitive

        dest_att = _allocate_dest_path(
            dest_dir,
            cleaned_name,
            reserved,
            vault_root=vault_root,
            commit=not blocked,
        )
        mtime_date = datetime.fromtimestamp(att.stat().st_mtime, tz=timezone.utc).strftime(
            "%Y-%m-%d"
        )

        if blocked:
            status = "skipped_sensitive"
        elif dry_run:
            status = "planned"
        else:
            dest_att.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(att, dest_att)
            status = "imported"

        items.append(
            ImportedItem(
                source=rel_src,
                dest_rel_path=dest_att.relative_to(vault_root).as_posix(),
                title=Path(cleaned_name).stem,
                folder=folder_label,
                tags=(),
                updated=mtime_date,
                attachments=(),
                sensitive_findings=findings,
                status=status,
                note="Standalone attachment",
            )
        )

    index_stats: IndexStats | None = None
    if not dry_run and resolved_db is not None:
        vault_root.mkdir(parents=True, exist_ok=True)
        index_stats = index_vault(vault_root, resolved_db)

    return ImportReport(
        importer="notion",
        source=source_root,
        vault_path=vault_root,
        dry_run=dry_run,
        allow_sensitive=allow_sensitive,
        items=tuple(items),
        warnings=tuple(warnings),
        errors=(),
        index_stats=index_stats,
    )


# ---------------------------------------------------------------------------
# Evernote .enex importer (safe XML + ENML -> Markdown + base64 resources)
# ---------------------------------------------------------------------------


def _safe_parse_enex_xml(raw_bytes: bytes, *, source_name: str) -> ET.Element:
    """Safely parse Evernote ``.enex`` XML while rejecting DTD/entity expansion attacks.

    Permits only the benign external Evernote ``en-export`` DOCTYPE (without any
    internal subset or entity declarations) and rejects all other DTDs,
    ``<!ENTITY`` declarations, external entity references, and malformed XML
    with a descriptive :class:`ValueError`.
    """
    parser = expat.ParserCreate()

    def _reject_entity(*_args: object) -> None:
        raise ValueError(
            f"Unsafe XML in {source_name}: XML entity declarations and expansion are not allowed."
        )

    def _reject_notation(*_args: object) -> None:
        raise ValueError(
            f"Unsafe XML in {source_name}: XML notation declarations are not allowed."
        )

    def _reject_external_ref(*_args: object) -> int:
        raise ValueError(
            f"Unsafe XML in {source_name}: external XML entity references are not allowed."
        )

    def _check_doctype(
        doctype_name: str,
        system_id: str | None,
        public_id: str | None,
        has_internal_subset: int,
    ) -> None:
        if has_internal_subset:
            raise ValueError(
                f"Unsafe XML in {source_name}: XML DTD internal subsets are not allowed."
            )
        if (
            doctype_name == "en-export"
            and public_id is None
            and system_id is not None
            and re.match(
                r"^https?://xml\.evernote\.com/pub/evernote-export\d*\.dtd$",
                system_id,
                re.IGNORECASE,
            )
        ):
            return
        raise ValueError(
            f"Unsafe XML in {source_name}: XML DTD declarations are not allowed."
        )

    parser.StartDoctypeDeclHandler = _check_doctype
    parser.EntityDeclHandler = _reject_entity
    parser.UnparsedEntityDeclHandler = _reject_entity
    parser.NotationDeclHandler = _reject_notation
    parser.ExternalEntityRefHandler = _reject_external_ref

    try:
        parser.Parse(raw_bytes, True)
    except expat.ExpatError as exc:
        raise ValueError(f"Malformed Evernote XML in {source_name}: {exc}") from exc

    # Strip benign Evernote DOCTYPE before feeding into ElementTree so ElementTree
    # never processes any DOCTYPE at all.
    try:
        text = raw_bytes.decode("utf-8")
    except UnicodeDecodeError:
        text = raw_bytes.decode("utf-8", errors="replace")
    sanitized_text = _BENIGN_ENEX_DOCTYPE_RE.sub("", text, count=1)

    try:
        root = ET.fromstring(sanitized_text)
    except ET.ParseError as exc:
        raise ValueError(f"Malformed Evernote XML in {source_name}: {exc}") from exc

    if root.tag != "en-export":
        raise ValueError(
            f"Invalid Evernote export {source_name}: expected <en-export> root element, "
            f"found <{root.tag}>."
        )
    return root


@dataclass(frozen=True)
class _EnexResource:
    source_name: str
    sanitized_filename: str
    mime: str
    md5_hex: str
    data: bytes


def _guess_extension_for_mime(mime: str) -> str:
    clean_mime = mime.split(";", 1)[0].strip().lower()
    if clean_mime in _MIME_EXTENSION_MAP:
        return _MIME_EXTENSION_MAP[clean_mime]
    guessed = mimetypes.guess_extension(clean_mime) or ""
    if guessed == ".jpe":
        return ".jpg"
    return guessed


class _ENMLToPlainTextParser(HTMLParser):
    """Convert Evernote ENML (XHTML subset) into clean, readable plain text."""

    def __init__(self, media_by_hash: dict[str, tuple[str, str]]) -> None:
        super().__init__(convert_charrefs=True)
        # media_by_hash[md5_hex] = (dest_filename, mime)
        self._media_by_hash = media_by_hash
        self.referenced_hashes: set[str] = set()
        self._parts: list[str] = []
        self._skip_depth = 0
        self._in_pre = False
        self._codeblock_div_depth = 0
        self._list_stack: list[tuple[str, int]] = []  # ("ul"|"ol", counter)
        self._in_li = False
        self._li_started_content = False
        self._link_stack: list[tuple[str, list[str]]] = []
        self._table_rows: list[list[str]] = []
        self._current_row: list[str] | None = None
        self._current_cell: list[str] | None = None

    def _emit(self, text: str) -> None:
        if self._skip_depth > 0:
            return
        if self._current_cell is not None:
            self._current_cell.append(text)
            return
        if self._link_stack:
            self._link_stack[-1][1].append(text)
            return
        self._parts.append(text)

    def _ensure_blank_line(self) -> None:
        if not self._parts:
            return
        joined_tail = "".join(self._parts[-3:])
        if joined_tail.endswith("\n\n"):
            return
        if joined_tail.endswith("\n"):
            self._emit("\n")
        else:
            self._emit("\n\n")

    def _ensure_newline(self) -> None:
        if not self._parts:
            return
        if not self._parts[-1].endswith("\n"):
            self._emit("\n")

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        tag = tag.lower()
        attr_map = {k.lower(): (v or "") for k, v in attrs}

        if tag in ("script", "style", "head"):
            self._skip_depth += 1
            return
        if self._skip_depth > 0:
            return

        if tag in ("h1", "h2", "h3", "h4", "h5", "h6", "p", "blockquote"):
            self._ensure_blank_line()
            return

        if tag == "div":
            style = attr_map.get("style", "").lower()
            if "en-codeblock:true" in style.replace(" ", ""):
                self._ensure_blank_line()
                self._codeblock_div_depth += 1
                self._in_pre = True
                return
            self._ensure_newline()
            return

        if tag == "br":
            self._emit("\n")
            return

        if tag == "hr":
            self._ensure_blank_line()
            return

        if tag == "pre":
            self._ensure_blank_line()
            self._in_pre = True
            return

        if tag in ("ul", "ol"):
            if not self._list_stack:
                self._ensure_blank_line()
            else:
                self._ensure_newline()
            self._list_stack.append((tag, 0))
            return

        if tag == "li":
            self._ensure_newline()
            indent = "  " * max(0, len(self._list_stack) - 1)
            if self._list_stack:
                list_type, count = self._list_stack[-1]
                count += 1
                self._list_stack[-1] = (list_type, count)
                marker = f"{count}. " if list_type == "ol" else "- "
            else:
                marker = "- "
            self._emit(f"{indent}{marker}")
            self._in_li = True
            self._li_started_content = False
            return

        if tag == "en-todo":
            checked = attr_map.get("checked", "").strip().lower() == "true"
            box = "[x] " if checked else "[ ] "
            if self._in_li and not self._li_started_content:
                self._emit(box)
            else:
                self._ensure_newline()
                self._emit(f"- {box}")
            self._li_started_content = True
            return

        if tag == "a":
            href = attr_map.get("href", "").strip()
            self._link_stack.append((href, []))
            return

        if tag == "en-media":
            media_hash = attr_map.get("hash", "").strip().lower()
            if media_hash in self._media_by_hash:
                filename, _ = self._media_by_hash[media_hash]
                self.referenced_hashes.add(media_hash)
                self._ensure_newline()
                self._emit(f"Attachment: {filename}\n")
            return

        if tag == "table":
            self._ensure_blank_line()
            self._table_rows = []
            return

        if tag == "tr":
            self._current_row = []
            return

        if tag in ("td", "th"):
            self._current_cell = []
            return

    def handle_endtag(self, tag: str) -> None:
        tag = tag.lower()

        if tag in ("script", "style", "head"):
            self._skip_depth = max(0, self._skip_depth - 1)
            return
        if self._skip_depth > 0:
            return

        if tag in ("h1", "h2", "h3", "h4", "h5", "h6", "p", "blockquote"):
            self._ensure_blank_line()
            return

        if tag == "div":
            if self._codeblock_div_depth > 0:
                self._ensure_blank_line()
                self._codeblock_div_depth -= 1
                self._in_pre = self._codeblock_div_depth > 0
                return
            self._ensure_newline()
            return

        if tag == "pre":
            self._ensure_blank_line()
            self._in_pre = False
            return

        if tag in ("ul", "ol"):
            if self._list_stack:
                self._list_stack.pop()
            if not self._list_stack:
                self._ensure_blank_line()
            return

        if tag == "li":
            self._in_li = False
            self._li_started_content = False
            self._ensure_newline()
            return

        if tag == "a":
            if self._link_stack:
                href, text_parts = self._link_stack.pop()
                label = _WHITESPACE_RE.sub(" ", "".join(text_parts)).strip()
                safe_href = href
                lower_href = href.lower()
                if lower_href.startswith(("javascript:", "vbscript:", "data:")):
                    safe_href = ""
                if safe_href:
                    if label and label != safe_href:
                        self._emit(f"{label} ({safe_href})")
                    else:
                        self._emit(safe_href)
                elif label:
                    self._emit(label)
            return

        if tag in ("td", "th"):
            if self._current_cell is not None and self._current_row is not None:
                cell_text = _WHITESPACE_RE.sub(" ", "".join(self._current_cell)).strip()
                self._current_row.append(cell_text)
                self._current_cell = None
            return

        if tag == "tr":
            if self._current_row is not None:
                if any(self._current_row):
                    self._table_rows.append(self._current_row)
                self._current_row = None
            return

        if tag == "table":
            if self._table_rows:
                lines = [" | ".join(row) for row in self._table_rows]
                self._emit("\n".join(lines) + "\n\n")
                self._table_rows = []
            return

    def handle_data(self, data: str) -> None:
        if self._skip_depth > 0:
            return
        text = data.replace("\xa0", " ")
        if self._in_pre:
            self._emit(text)
            return
        # Collapse runs of pure formatting whitespace between tags.
        if not text.strip():
            if self._parts and not self._parts[-1].endswith((" ", "\n", "(", "[")):
                self._emit(" ")
            return
        normalized = _WHITESPACE_RE.sub(" ", text)
        if self._parts and self._parts[-1].endswith("\n"):
            normalized = normalized.lstrip(" ")
        if self._in_li and normalized.strip():
            self._li_started_content = True
        self._emit(normalized)

    def get_plain_text(self) -> str:
        raw = "".join(self._parts)
        lines = [line.rstrip() for line in raw.splitlines()]
        collapsed = "\n".join(lines)
        collapsed = re.sub(r"\n{3,}", "\n\n", collapsed)
        return collapsed.strip()


def _convert_enml_to_plain_text(
    enml_text: str,
    media_by_hash: dict[str, tuple[str, str]],
    *,
    source_name: str,
) -> tuple[str, set[str]]:
    """Validate and convert an Evernote ENML ``<content>`` string to plain text."""
    if not enml_text or not enml_text.strip():
        return "", set()

    if _ANY_ENTITY_RE.search(enml_text):
        raise ValueError(
            f"Unsafe XML in {source_name}: XML entity declarations inside ENML are not allowed."
        )

    cleaned = _XML_DECL_RE.sub("", enml_text)
    cleaned = _BENIGN_ENML_DOCTYPE_RE.sub("", cleaned)
    if _ANY_DOCTYPE_RE.search(cleaned):
        raise ValueError(
            f"Unsafe XML in {source_name}: disallowed DOCTYPE declaration inside ENML."
        )

    parser = _ENMLToPlainTextParser(media_by_hash)
    parser.feed(cleaned)
    parser.close()
    return parser.get_plain_text(), parser.referenced_hashes


def import_enex(
    enex_path: Path,
    vault_path: Path,
    *,
    db_path: Path | None = None,
    notebook: str | None = None,
    dry_run: bool = True,
    allow_sensitive: bool = False,
) -> ImportReport:
    """Import an Evernote ``.enex`` XML export into *vault_path* as plain-text ``.txt`` notes.

    Defaults to ``dry_run=True`` (writes nothing). Any note flagged by
    :func:`cdp_brain.privacy.scan_sensitive` is skipped unless
    ``allow_sensitive=True``.
    """
    source_file = Path(enex_path).expanduser().resolve()
    vault_root = Path(vault_path).expanduser().resolve()
    resolved_db = Path(db_path).expanduser().resolve() if db_path is not None else None

    if not source_file.is_file():
        raise FileNotFoundError(f"Evernote export file does not exist: {source_file}")

    raw_bytes = source_file.read_bytes()
    root = _safe_parse_enex_xml(raw_bytes, source_name=source_file.name)

    folder_raw = notebook.strip() if notebook and notebook.strip() else source_file.stem
    folder_name = _sanitize_component(folder_raw, fallback="Evernote Import")
    dest_dir = _ensure_within_vault(vault_root / folder_name, vault_root)

    reserved: set[tuple[Path, str]] = set()
    items: list[ImportedItem] = []
    warnings: list[str] = []
    today = _today_utc()

    for note_idx, note_el in enumerate(root.findall("note"), start=1):
        raw_title = (note_el.findtext("title") or "").strip()
        title = html.unescape(raw_title) if raw_title else f"Untitled Note {note_idx}"
        note_stem = _sanitize_component(title, fallback=f"Untitled Note {note_idx}")

        raw_tags = [
            (tag_el.text or "").strip()
            for tag_el in note_el.findall("tag")
            if tag_el.text and tag_el.text.strip()
        ]
        tags = _normalize_tags(raw_tags)

        raw_updated = (note_el.findtext("updated") or note_el.findtext("created") or "").strip()
        updated = _parse_date_string(raw_updated, fallback=today)

        # Decode base64 <resource> elements.
        resources: list[_EnexResource] = []
        for res_idx, res_el in enumerate(note_el.findall("resource"), start=1):
            data_el = res_el.find("data")
            if data_el is None or not (data_el.text and data_el.text.strip()):
                warnings.append(f"Note '{title}': skipped empty resource #{res_idx}.")
                continue
            encoding = (data_el.attrib.get("encoding") or "base64").strip().lower()
            if encoding != "base64":
                warnings.append(
                    f"Note '{title}': unsupported resource encoding '{encoding}' for resource #{res_idx}."
                )
                continue
            try:
                decoded = base64.b64decode(data_el.text.strip(), validate=False)
            except (ValueError, base64.binascii.Error) as exc:
                warnings.append(
                    f"Note '{title}': could not decode base64 resource #{res_idx}: {exc}"
                )
                continue

            mime = (res_el.findtext("mime") or "application/octet-stream").strip().lower()
            ext = _guess_extension_for_mime(mime)

            raw_res_name = ""
            res_attrs = res_el.find("resource-attributes")
            if res_attrs is not None:
                raw_res_name = (res_attrs.findtext("file-name") or "").strip()

            if raw_res_name:
                sanitized_res_name = _sanitize_filename(
                    raw_res_name,
                    fallback=f"{note_stem}-attachment-{res_idx}",
                    default_ext=ext,
                )
            else:
                sanitized_res_name = _sanitize_filename(
                    f"{note_stem}-attachment-{res_idx}{ext}",
                    fallback=f"attachment-{res_idx}{ext}",
                )

            md5_hex = hashlib.md5(decoded).hexdigest().lower()  # noqa: S324 — ENML uses MD5 hashes
            resources.append(
                _EnexResource(
                    source_name=raw_res_name or sanitized_res_name,
                    sanitized_filename=sanitized_res_name,
                    mime=mime,
                    md5_hex=md5_hex,
                    data=decoded,
                )
            )

        # Tentatively preview destination filenames for note and resources so ENML
        # <en-media> references point to the exact collision-resolved attachment names.
        preview_reserved = set(reserved)
        _allocate_dest_path(
            dest_dir,
            f"{note_stem}.txt",
            preview_reserved,
            vault_root=vault_root,
            commit=True,
        )
        planned_res_paths: list[tuple[_EnexResource, Path]] = []
        media_by_hash: dict[str, tuple[str, str]] = {}
        for res in resources:
            res_dest = _allocate_dest_path(
                dest_dir,
                res.sanitized_filename,
                preview_reserved,
                vault_root=vault_root,
                commit=True,
            )
            planned_res_paths.append((res, res_dest))
            media_by_hash[res.md5_hex] = (res_dest.name, res.mime)

        enml_raw = note_el.findtext("content") or ""
        body_plain, referenced_hashes = _convert_enml_to_plain_text(
            enml_raw,
            media_by_hash,
            source_name=source_file.name,
        )

        # Append unreferenced resources so no extracted attachment is orphaned.
        unreferenced = [
            (res, dest) for res, dest in planned_res_paths if res.md5_hex not in referenced_hashes
        ]
        if unreferenced:
            att_lines = ["Attachments:"]
            for _, dest in unreferenced:
                att_lines.append(f"- {dest.name}")
            att_block = "\n".join(att_lines)
            body_plain = f"{body_plain}\n\n{att_block}" if body_plain else att_block

        rendered_txt = _render_plain_text_document(
            body=body_plain,
            tags=tags,
        )

        # Privacy scan on full rendered plain text, title/filename, and attachment names.
        scan_lists: list[list[SensitiveFinding]] = [
            scan_sensitive(rendered_txt, filename=f"{note_stem}.txt"),
            scan_sensitive(title),
        ]
        for _, dest in planned_res_paths:
            scan_lists.append(scan_sensitive("", filename=dest.name))
        findings = _merge_findings(*scan_lists)
        blocked = bool(findings) and not allow_sensitive

        dest_txt = _allocate_dest_path(
            dest_dir,
            f"{note_stem}.txt",
            reserved,
            vault_root=vault_root,
            commit=not blocked,
        )

        # Commit resource reservations only when note is not blocked.
        final_res_paths: list[tuple[_EnexResource, Path]] = []
        if blocked:
            final_res_paths = planned_res_paths
        else:
            for res, _ in planned_res_paths:
                final_dest = _allocate_dest_path(
                    dest_dir,
                    res.sanitized_filename,
                    reserved,
                    vault_root=vault_root,
                    commit=True,
                )
                final_res_paths.append((res, final_dest))

        attachment_records: list[ImportedAttachment] = []
        if blocked:
            status = "skipped_sensitive"
            for res, dest in final_res_paths:
                attachment_records.append(
                    ImportedAttachment(
                        source_name=res.source_name,
                        dest_rel_path=dest.relative_to(vault_root).as_posix(),
                        written=False,
                    )
                )
        elif dry_run:
            status = "planned"
            for res, dest in final_res_paths:
                attachment_records.append(
                    ImportedAttachment(
                        source_name=res.source_name,
                        dest_rel_path=dest.relative_to(vault_root).as_posix(),
                        written=False,
                    )
                )
        else:
            dest_txt.parent.mkdir(parents=True, exist_ok=True)
            dest_txt.write_text(rendered_txt, encoding="utf-8")
            for res, dest in final_res_paths:
                dest.parent.mkdir(parents=True, exist_ok=True)
                dest.write_bytes(res.data)
                attachment_records.append(
                    ImportedAttachment(
                        source_name=res.source_name,
                        dest_rel_path=dest.relative_to(vault_root).as_posix(),
                        written=True,
                    )
                )
            status = "imported"

        items.append(
            ImportedItem(
                source=f"{source_file.name}#note-{note_idx}",
                dest_rel_path=dest_txt.relative_to(vault_root).as_posix(),
                title=title,
                folder=folder_name,
                tags=tags,
                updated=updated,
                attachments=tuple(attachment_records),
                sensitive_findings=findings,
                status=status,
            )
        )

    index_stats: IndexStats | None = None
    if not dry_run and resolved_db is not None:
        vault_root.mkdir(parents=True, exist_ok=True)
        index_stats = index_vault(vault_root, resolved_db)

    return ImportReport(
        importer="enex",
        source=source_file,
        vault_path=vault_root,
        dry_run=dry_run,
        allow_sensitive=allow_sensitive,
        items=tuple(items),
        warnings=tuple(warnings),
        errors=(),
        index_stats=index_stats,
    )


# ---------------------------------------------------------------------------
# Accessible plain-text & JSON report formatter
# ---------------------------------------------------------------------------


def format_import_report(report: ImportReport, *, as_json: bool = False) -> str:
    """Format an :class:`ImportReport` as screen-reader-friendly plain text or JSON.

    All privacy warnings display redacted excerpts only; raw secrets are never
    included in either plain-text or JSON output.
    """
    if as_json:
        return json.dumps(report.to_dict(), indent=2, ensure_ascii=False)

    importer_label = "Notion" if report.importer == "notion" else "Evernote (.enex)"
    mode_label = "DRY RUN (no files written)" if report.dry_run else "APPLIED"

    lines: list[str] = [
        f"{importer_label} Import Report - {mode_label}",
        f"Source: {report.source}",
        f"Vault: {report.vault_path}",
        "",
        "Summary:",
        f"  Total items: {len(report.items)}",
    ]

    if report.dry_run:
        lines.append(f"  Planned to import: {report.planned_count}")
    else:
        lines.append(f"  Imported: {report.imported_count}")

    lines.append(f"  Skipped (sensitive data): {report.skipped_sensitive_count}")
    lines.append(f"  Attachments: {report.attachment_count}")

    if report.warnings:
        lines.append(f"  Warnings: {len(report.warnings)}")
    if report.errors:
        lines.append(f"  Errors: {len(report.errors)}")

    sensitive_items = report.sensitive_items
    if sensitive_items:
        lines.append("")
        lines.append("Privacy Warnings (review before unencrypted cloud sync):")
        for item in sensitive_items:
            if item.status == "skipped_sensitive":
                action_label = "WOULD SKIP" if report.dry_run else "SKIPPED"
            else:
                action_label = (
                    "WOULD IMPORT (allow_sensitive)"
                    if report.dry_run
                    else "IMPORTED (allow_sensitive)"
                )
            lines.append(
                f"  - [{action_label}] {item.title} ({item.dest_rel_path})"
            )
            for finding in item.sensitive_findings:
                loc = f"line {finding.line_number}" if finding.line_number > 0 else "filename"
                lines.append(
                    f"      * {finding.label} ({loc}): {finding.redacted_excerpt}"
                )
        if report.skipped_sensitive_count > 0:
            lines.append(
                "  Action: Sensitive notes are blocked by default. Keep government IDs and "
                "passwords in a password manager, or pass --allow-sensitive to override."
            )

    if report.items:
        lines.append("")
        lines.append("Items:")
        for item in report.items:
            status_map = {
                "planned": "PLAN",
                "imported": "IMPORTED",
                "skipped_sensitive": "SKIPPED (SENSITIVE)",
                "error": "ERROR",
            }
            badge = status_map.get(item.status, item.status.upper())
            tags_part = f" | tags: {', '.join(item.tags)}" if item.tags else ""
            lines.append(f"  - [{badge}] {item.dest_rel_path} ({item.title}{tags_part})")
            for att in item.attachments:
                att_state = "copied" if att.written else "planned"
                if item.status == "skipped_sensitive":
                    att_state = "skipped"
                lines.append(f"      attachment ({att_state}): {att.dest_rel_path}")

    if report.warnings:
        lines.append("")
        lines.append("Warnings:")
        for warning in report.warnings:
            lines.append(f"  - {warning}")

    if report.errors:
        lines.append("")
        lines.append("Errors:")
        for err in report.errors:
            lines.append(f"  - {err}")

    if report.index_stats is not None:
        lines.append("")
        lines.append(
            f"Index updated: {report.index_stats.total} files "
            f"(added={report.index_stats.added}, updated={report.index_stats.updated}, "
            f"skipped={report.index_stats.skipped}) in {report.index_stats.elapsed_ms:.1f} ms."
        )

    if report.dry_run:
        lines.append("")
        lines.append(
            "Dry run complete. No files were created or modified. Re-run with --apply to write files."
        )

    return "\n".join(lines) + "\n"
