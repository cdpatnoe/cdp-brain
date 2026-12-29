"""On-demand, local-only accessible web UI server for Reference Vault.

Uses Python standard library ``http.server`` only (zero external web frameworks,
zero background daemons) and binds strictly to loopback addresses.
"""

from __future__ import annotations

import html
import json
import mimetypes
import os
import re
import secrets
import socket
import sqlite3
import threading
import webbrowser
from datetime import datetime, timezone
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path, PurePosixPath
from typing import Any
from urllib.parse import parse_qs, quote, unquote, urlsplit

from refvault.db import DocumentRow, SearchHit, list_documents, open_db, search_documents
from refvault.indexer import INDEX_FILENAME, index_vault
from refvault.parsers import (
    SUPPORTED_EXTENSIONS,
    SUPPORTED_IMAGE_EXTENSIONS,
    SUPPORTED_PDF_EXTENSIONS,
    SUPPORTED_TEXT_EXTENSIONS,
    parse_file,
    parse_frontmatter,
)

STATIC_DIR = Path(__file__).resolve().parent / "static"
ALLOWED_LOOPBACK_HOSTS = frozenset({"127.0.0.1", "localhost", "::1"})
MAX_REQUEST_BODY_BYTES = 5 * 1024 * 1024  # 5 MiB guard for JSON POST payloads

CSP_HEADER = (
    "default-src 'self'; "
    "frame-ancestors 'self'; "
    "object-src 'self'; "
    "base-uri 'none'"
)

_IMAGE_MIME_OVERRIDES: dict[str, str] = {
    ".pdf": "application/pdf",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
    ".gif": "image/gif",
    ".heic": "image/heic",
}

_STATIC_MIME_TYPES: dict[str, str] = {
    ".html": "text/html; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".js": "application/javascript; charset=utf-8",
    ".svg": "image/svg+xml",
    ".json": "application/json; charset=utf-8",
}

_DRIVE_PREFIX_RE = re.compile(r"^[A-Za-z]:")
_FILENAME_UNSAFE_RE = re.compile(r'[<>:"/\\|?*\x00-\x1f]')
_WHITESPACE_RE = re.compile(r"\s+")
_FTS_TOKEN_RE = re.compile(r'"([^"]*)"|(\S+)')
_HEADING_RE = re.compile(r"^(#{1,6})\s+(.+?)\s*#*\s*$")
_HR_RE = re.compile(r"^\s*([-*_])(?:\s*\1){2,}\s*$")
_UL_RE = re.compile(r"^\s*[-*+]\s+(.*)$")
_OL_RE = re.compile(r"^\s*\d+\.\s+(.*)$")
_BQ_RE = re.compile(r"^\s*>\s?(.*)$")
_TABLE_SEP_RE = re.compile(r"^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)+\|?\s*$")
_INLINE_CODE_RE = re.compile(r"`([^`]+)`")
_MD_LINK_RE = re.compile(r"\[([^\]]+)\]\(([^)]+)\)")
_BOLD_AST_RE = re.compile(r"\*\*(.+?)\*\*")
_BOLD_UND_RE = re.compile(r"(?<!\w)__(.+?)__(?!\w)")
_ITALIC_AST_RE = re.compile(r"(?<!\*)\*(?!\s)(.+?)(?<!\s)\*(?!\*)")
_ITALIC_UND_RE = re.compile(r"(?<!\w)_(?!\s)(.+?)(?<!\s)_(?!\w)")
_CTRL_AND_SPACE_RE = re.compile(r"[\x00-\x20]+")


def _normalize_bind_host(host: str) -> str:
    """Validate and normalize *host* so the server only binds to loopback."""
    cleaned = host.strip().lower()
    if cleaned == "[::1]":
        cleaned = "::1"
    if cleaned not in ALLOWED_LOOPBACK_HOSTS:
        raise ValueError(
            f"Refusing to bind Reference Vault Web UI to non-loopback host {host!r}. "
            "Only 127.0.0.1, ::1, or localhost are allowed."
        )
    return cleaned


def _is_valid_loopback_host_header(raw_host: str | None) -> bool:
    """Return True iff the HTTP ``Host`` header names a loopback host."""
    if not raw_host:
        return False
    value = raw_host.strip()
    if not value or any(ch.isspace() or ch in "/\\@" for ch in value):
        return False

    if value.startswith("["):
        end_bracket = value.find("]")
        if end_bracket == -1:
            return False
        host_part = value[1:end_bracket].lower()
        rest = value[end_bracket + 1 :]
        if rest:
            if not rest.startswith(":") or not rest[1:].isdigit():
                return False
        return host_part == "::1"

    parts = value.split(":")
    if len(parts) > 2:
        return False
    host_part = parts[0].lower()
    if len(parts) == 2 and not parts[1].isdigit():
        return False
    return host_part in ("127.0.0.1", "localhost")


def _safe_vault_path(
    vault_root: Path,
    rel_path: str,
    *,
    allow_nonexistent: bool = False,
) -> Path:
    """Resolve *rel_path* strictly inside *vault_root*.

    Rejects empty paths, absolute paths, ``..`` segments, hidden files or
    directories (leading ``.``), backslashes/control characters, and symlinks
    pointing outside *vault_root* or to hidden paths.
    """
    if not rel_path or not isinstance(rel_path, str):
        raise ValueError("Path must be a non-empty relative path.")
    if "\x00" in rel_path or "\\" in rel_path:
        raise ValueError("Path contains forbidden characters.")
    if any(ord(ch) < 32 for ch in rel_path):
        raise ValueError("Path contains control characters.")
    if rel_path.startswith("/") or _DRIVE_PREFIX_RE.match(rel_path):
        raise ValueError("Absolute paths are not allowed.")

    posix = PurePosixPath(rel_path)
    parts = posix.parts
    if not parts:
        raise ValueError("Path must not be empty.")
    for part in parts:
        if part in ("", ".", "..", "/") or part.startswith("."):
            raise ValueError(f"Forbidden path segment: {part!r}")

    vault_resolved = vault_root.resolve()
    candidate = vault_resolved.joinpath(*parts)

    # Check symlink components and final resolved location.
    resolved = candidate.resolve(strict=False)
    try:
        resolved_rel = resolved.relative_to(vault_resolved)
    except ValueError as exc:
        raise ValueError("Path escapes vault directory.") from exc

    if resolved == vault_resolved or not resolved_rel.parts:
        raise ValueError("Path must refer to a file inside the vault.")
    for part in resolved_rel.parts:
        if part.startswith("."):
            raise ValueError("Hidden files and directories are not accessible.")

    if not allow_nonexistent:
        if not candidate.exists():
            raise FileNotFoundError(f"Document not found: {rel_path}")
        if not resolved.is_file():
            raise FileNotFoundError(f"Not a regular file: {rel_path}")

    return resolved


def _safe_folder_rel(folder: str) -> str:
    """Validate an optional folder path relative to the vault root."""
    cleaned = folder.strip().strip("/")
    if not cleaned:
        return ""
    if "\x00" in cleaned or "\\" in cleaned or _DRIVE_PREFIX_RE.match(cleaned):
        raise ValueError("Invalid folder name.")
    if any(ord(ch) < 32 for ch in cleaned):
        raise ValueError("Folder name contains control characters.")
    parts = PurePosixPath(cleaned).parts
    for part in parts:
        if part in ("", ".", "..", "/") or part.startswith("."):
            raise ValueError(f"Forbidden folder segment: {part!r}")
    return "/".join(parts)


def _sanitize_note_filename(title: str) -> str:
    """Turn a note title into a clean, human-readable ``.md`` filename."""
    cleaned = _FILENAME_UNSAFE_RE.sub("", title)
    cleaned = _WHITESPACE_RE.sub(" ", cleaned).strip().strip(".")
    if not cleaned:
        cleaned = "Untitled Note"
    if not cleaned.lower().endswith(".md"):
        cleaned = f"{cleaned}.md"
    if cleaned.lower() == INDEX_FILENAME.lower():
        cleaned = "Index Note.md"
    return cleaned


def sanitize_fts_query(raw_query: str) -> str:
    """Convert arbitrary user search text into a safe SQLite FTS5 MATCH query.

    Preserves quoted phrases and prevents ``sqlite3.OperationalError`` on
    hyphens, colons, unmatched quotes, punctuation, or FTS5 reserved keywords.
    """
    text = raw_query.strip()
    if not text:
        return ""

    # If quotes are unbalanced, drop quotes so tokenization never breaks.
    if text.count('"') % 2 != 0:
        text = text.replace('"', " ")

    terms: list[str] = []
    for match in _FTS_TOKEN_RE.finditer(text):
        phrase, word = match.group(1), match.group(2)
        if phrase is not None:
            cleaned_phrase = _WHITESPACE_RE.sub(" ", phrase).strip()
            if cleaned_phrase and any(ch.isalnum() for ch in cleaned_phrase):
                escaped = cleaned_phrase.replace('"', '""')
                terms.append(f'"{escaped}"')
        elif word is not None:
            # Keep only tokens with at least one alphanumeric character.
            if not any(ch.isalnum() for ch in word):
                continue
            escaped = word.replace('"', '""')
            # Use prefix wildcard for simple alphanumeric tokens of length >= 2.
            if len(word) >= 2 and word.isalnum():
                terms.append(f'"{escaped}"*')
            else:
                terms.append(f'"{escaped}"')

    return " ".join(terms)


def _is_safe_link_url(raw_url: str) -> tuple[bool, bool, str]:
    """Validate a Markdown link target.

    Returns ``(is_safe, is_external, cleaned_url)``.
    Allows ``http://``, ``https://``, fragment ``#...``, and relative vault
    links. Rejects ``javascript:``, ``data:``, ``vbscript:``, protocol-relative
    ``//...``, and control-character obfuscated schemes.
    """
    url = raw_url.strip()
    if url.startswith("<") and url.endswith(">"):
        url = url[1:-1].strip()
    if not url:
        return False, False, ""

    collapsed = _CTRL_AND_SPACE_RE.sub("", url)
    if not collapsed:
        return False, False, ""
    if collapsed.startswith("//"):
        return False, False, ""

    parsed = urlsplit(collapsed)
    scheme = parsed.scheme.lower()
    if scheme:
        if scheme in ("http", "https"):
            return True, True, url
        return False, False, ""

    # Relative or fragment link with no scheme.
    return True, False, url


def _render_inline_safe(text: str) -> str:
    """HTML-escape *text* first, then apply safe inline Markdown formatting."""
    # Extract inline code spans first so Markdown markers inside them stay literal.
    code_placeholders: list[str] = []

    def _replace_code(match: re.Match[str]) -> str:
        idx = len(code_placeholders)
        code_placeholders.append(f"<code>{html.escape(match.group(1), quote=True)}</code>")
        return f"\x00CODE{idx}\x00"

    working = _INLINE_CODE_RE.sub(_replace_code, text)

    # Extract Markdown links before escaping so we can inspect raw URLs safely.
    link_placeholders: list[str] = []

    def _replace_link(match: re.Match[str]) -> str:
        label_raw = match.group(1)
        url_raw = match.group(2)
        idx = len(link_placeholders)
        safe_label = html.escape(label_raw, quote=True)
        is_safe, is_external, cleaned_url = _is_safe_link_url(url_raw)
        if not is_safe:
            link_placeholders.append(safe_label)
        elif is_external:
            escaped_url = html.escape(cleaned_url, quote=True)
            link_placeholders.append(
                f'<a href="{escaped_url}" target="_blank" rel="noopener noreferrer">{safe_label}</a>'
            )
        elif cleaned_url.startswith("#"):
            escaped_url = html.escape(cleaned_url, quote=True)
            link_placeholders.append(f'<a href="{escaped_url}">{safe_label}</a>')
        else:
            escaped_url = html.escape(cleaned_url, quote=True)
            link_placeholders.append(
                f'<a href="#{escaped_url}" data-vault-link="{escaped_url}">{safe_label}</a>'
            )
        return f"\x00LINK{idx}\x00"

    working = _MD_LINK_RE.sub(_replace_link, working)

    # Escape ALL remaining untrusted HTML before applying emphasis tags.
    escaped = html.escape(working, quote=True)
    escaped = _BOLD_AST_RE.sub(r"<strong>\1</strong>", escaped)
    escaped = _BOLD_UND_RE.sub(r"<strong>\1</strong>", escaped)
    escaped = _ITALIC_AST_RE.sub(r"<em>\1</em>", escaped)
    escaped = _ITALIC_UND_RE.sub(r"<em>\1</em>", escaped)

    # Restore links and code spans (both already strictly escaped).
    for idx, link_html in enumerate(link_placeholders):
        escaped = escaped.replace(f"\x00LINK{idx}\x00", link_html)
    for idx, code_html in enumerate(code_placeholders):
        escaped = escaped.replace(f"\x00CODE{idx}\x00", code_html)

    return escaped


def _split_table_row(line: str) -> list[str]:
    stripped = line.strip()
    if stripped.startswith("|"):
        stripped = stripped[1:]
    if stripped.endswith("|"):
        stripped = stripped[:-1]
    return [cell.strip() for cell in stripped.split("|")]


def _format_list_item(raw_item: str) -> str:
    """Format a list item, handling GFM task list prefixes accessibly."""
    lowered = raw_item.lstrip()
    if lowered.startswith("[x] ") or lowered.startswith("[X] "):
        content = _render_inline_safe(lowered[4:])
        return (
            '<span class="task-marker" aria-hidden="true">[x]</span> '
            '<span class="visually-hidden">Completed: </span>'
            f"{content}"
        )
    if lowered.startswith("[ ] "):
        content = _render_inline_safe(lowered[4:])
        return (
            '<span class="task-marker" aria-hidden="true">[ ]</span> '
            '<span class="visually-hidden">Not completed: </span>'
            f"{content}"
        )
    return _render_inline_safe(raw_item)


def render_markdown_safe(
    md_text: str,
    *,
    heading_base_level: int = 1,
) -> str:
    """Render Markdown to clean, XSS-safe HTML using Python stdlib only.

    All untrusted raw HTML is escaped via ``html.escape`` before formatting.
    When *heading_base_level* > 1 (e.g. ``3`` inside a document reader pane
    under an ``<h2>`` document title), Markdown heading levels are shifted and
    clamped so there are no duplicate ``<h1>`` elements or skipped levels.
    """
    lines = md_text.replace("\r\n", "\n").replace("\r", "\n").split("\n")

    # Determine minimum heading level in the document so shifting never skips levels.
    min_md_heading = 6
    in_fence_scan = False
    for line in lines:
        if line.strip().startswith("```"):
            in_fence_scan = not in_fence_scan
            continue
        if in_fence_scan:
            continue
        m = _HEADING_RE.match(line)
        if m:
            min_md_heading = min(min_md_heading, len(m.group(1)))

    out: list[str] = []
    i = 0
    n = len(lines)
    base_level = max(1, min(6, heading_base_level))

    while i < n:
        line = lines[i]
        stripped = line.strip()

        if not stripped:
            i += 1
            continue

        # Fenced code block
        if stripped.startswith("```"):
            fence_lang = stripped[3:].strip()
            code_lines: list[str] = []
            i += 1
            while i < n and not lines[i].strip().startswith("```"):
                code_lines.append(lines[i])
                i += 1
            if i < n and lines[i].strip().startswith("```"):
                i += 1
            escaped_code = html.escape("\n".join(code_lines), quote=True)
            label = (
                f"Code block ({html.escape(fence_lang, quote=True)})"
                if fence_lang
                else "Code block"
            )
            out.append(
                f'<pre class="code-block" role="region" aria-label="{label}" tabindex="0">'
                f"<code>{escaped_code}</code></pre>"
            )
            continue

        # Horizontal rule
        if _HR_RE.match(line):
            out.append("<hr>")
            i += 1
            continue

        # Heading
        h_match = _HEADING_RE.match(line)
        if h_match:
            raw_level = len(h_match.group(1))
            if base_level > 1:
                level = min(6, base_level + (raw_level - min_md_heading))
            else:
                level = min(6, raw_level)
            out.append(f"<h{level}>{_render_inline_safe(h_match.group(2))}</h{level}>")
            i += 1
            continue

        # Table (header row + separator row)
        if (
            "|" in line
            and i + 1 < n
            and _TABLE_SEP_RE.match(lines[i + 1])
        ):
            headers = _split_table_row(line)
            i += 2
            body_rows: list[list[str]] = []
            while i < n and lines[i].strip() and "|" in lines[i]:
                body_rows.append(_split_table_row(lines[i]))
                i += 1
            thead_cells = "".join(
                f'<th scope="col">{_render_inline_safe(cell)}</th>' for cell in headers
            )
            tbody_html_rows: list[str] = []
            for row in body_rows:
                padded = row + [""] * max(0, len(headers) - len(row))
                tds = "".join(
                    f"<td>{_render_inline_safe(cell)}</td>" for cell in padded[: len(headers)]
                )
                tbody_html_rows.append(f"<tr>{tds}</tr>")
            out.append(
                '<div class="table-wrap" role="region" aria-label="Data table" tabindex="0">'
                f"<table><thead><tr>{thead_cells}</tr></thead>"
                f"<tbody>{''.join(tbody_html_rows)}</tbody></table></div>"
            )
            continue

        # Blockquote
        if _BQ_RE.match(line):
            bq_lines: list[str] = []
            while i < n:
                bq_m = _BQ_RE.match(lines[i])
                if not bq_m:
                    break
                bq_lines.append(bq_m.group(1))
                i += 1
            inner_html = render_markdown_safe("\n".join(bq_lines), heading_base_level=base_level)
            out.append(f"<blockquote>{inner_html}</blockquote>")
            continue

        # Unordered list
        if _UL_RE.match(line):
            items: list[str] = []
            while i < n:
                ul_m = _UL_RE.match(lines[i])
                if not ul_m:
                    break
                items.append(f"<li>{_format_list_item(ul_m.group(1))}</li>")
                i += 1
            out.append(f"<ul>{''.join(items)}</ul>")
            continue

        # Ordered list
        if _OL_RE.match(line):
            items = []
            while i < n:
                ol_m = _OL_RE.match(lines[i])
                if not ol_m:
                    break
                items.append(f"<li>{_format_list_item(ol_m.group(1))}</li>")
                i += 1
            out.append(f"<ol>{''.join(items)}</ol>")
            continue

        # Paragraph
        para_lines: list[str] = []
        while i < n:
            cur = lines[i]
            cur_stripped = cur.strip()
            if (
                not cur_stripped
                or cur_stripped.startswith("```")
                or _HR_RE.match(cur)
                or _HEADING_RE.match(cur)
                or _BQ_RE.match(cur)
                or _UL_RE.match(cur)
                or _OL_RE.match(cur)
                or ("|" in cur and i + 1 < n and _TABLE_SEP_RE.match(lines[i + 1]))
            ):
                break
            para_lines.append(_render_inline_safe(cur_stripped))
            i += 1
        if para_lines:
            out.append(f"<p>{'<br>'.join(para_lines)}</p>")

    return "\n".join(out)


def _discover_vault_folders(vault_path: Path, docs: list[DocumentRow]) -> list[str]:
    """Return sorted folder labels combining indexed docs and vault directories."""
    folders: set[str] = set()
    for doc in docs:
        folders.add(doc.folder)
    for root_str, dirnames, _ in os.walk(vault_path):
        dirnames[:] = sorted(d for d in dirnames if not d.startswith("."))
        rel = Path(root_str).relative_to(vault_path)
        label = "/" if rel == Path(".") else rel.as_posix()
        folders.add(label)

    def _sort_key(folder_name: str) -> tuple[int, str]:
        return (0 if folder_name == "/" else 1, folder_name.lower())

    return sorted(folders, key=_sort_key)


def _doc_row_to_dict(row: DocumentRow, *, snippet: str | None = None) -> dict[str, Any]:
    return {
        "rel_path": row.rel_path,
        "folder": row.folder,
        "title": row.title,
        "tags": list(row.tags),
        "fmt": row.fmt,
        "updated": row.updated,
        "summary": row.summary,
        "snippet": snippet if snippet is not None else row.summary,
    }


def _hit_to_dict(hit: SearchHit) -> dict[str, Any]:
    return {
        "rel_path": hit.rel_path,
        "folder": hit.folder,
        "title": hit.title,
        "tags": list(hit.tags),
        "fmt": hit.fmt,
        "updated": hit.updated,
        "summary": hit.summary,
        "snippet": hit.snippet or hit.summary,
    }


def _doc_kind_for_suffix(suffix: str) -> str:
    ext = suffix.lower()
    if ext == ".md":
        return "markdown"
    if ext in SUPPORTED_TEXT_EXTENSIONS:
        return "text"
    if ext in SUPPORTED_PDF_EXTENSIONS:
        return "pdf"
    if ext in SUPPORTED_IMAGE_EXTENSIONS:
        return "image"
    return "other"


def _sanitize_disposition_filename(name: str) -> str:
    cleaned = re.sub(r'["\\\r\n;]', "_", name)
    ascii_safe = cleaned.encode("ascii", errors="replace").decode("ascii")
    return ascii_safe or "file"


def _build_new_note_markdown(
    *,
    title: str,
    tags: list[str],
    summary: str,
    body: str,
) -> str:
    today = datetime.now(timezone.utc).strftime("%Y-%m-%d")
    clean_tags = [t.lstrip("#").strip() for t in tags if t.lstrip("#").strip()]
    tags_yaml = ", ".join(clean_tags)
    clean_title = title.replace("\n", " ").strip() or "Untitled Note"
    clean_summary = summary.replace("\n", " ").strip()

    lines = [
        "---",
        f"title: {clean_title}",
        f"tags: [{tags_yaml}]",
        f"updated: {today}",
    ]
    if clean_summary:
        lines.append(f"summary: {clean_summary}")
    lines.append("---")
    lines.append("")
    if body.strip():
        lines.append(body.rstrip())
    else:
        lines.append(f"# {clean_title}")
        lines.append("")
    lines.append("")
    return "\n".join(lines)


class VaultHTTPServer(ThreadingHTTPServer):
    """Loopback-only HTTP server carrying vault state and CSRF token."""

    allow_reuse_address = True
    daemon_threads = True

    def __init__(
        self,
        server_address: tuple[str, int],
        handler_cls: type[BaseHTTPRequestHandler],
        *,
        vault_path: Path,
        db_path: Path,
        bind_host: str,
    ) -> None:
        self.address_family = socket.AF_INET6 if bind_host == "::1" else socket.AF_INET
        super().__init__(server_address, handler_cls)
        self.vault_path = vault_path
        self.db_path = db_path
        self.bind_host = bind_host
        self.csrf_token = secrets.token_hex(24)
        self.write_lock = threading.Lock()

    @property
    def base_url(self) -> str:
        port = self.server_address[1]
        host_display = "[::1]" if self.bind_host == "::1" else self.bind_host
        return f"http://{host_display}:{port}"


class VaultRequestHandler(BaseHTTPRequestHandler):
    """HTTP handler for the local Reference Vault web UI and JSON API."""

    server: VaultHTTPServer
    protocol_version = "HTTP/1.1"

    def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
        # Keep stdout/stderr quiet during normal operation and tests.
        return

    def _add_security_headers(self, *, is_api: bool = False) -> None:
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("Content-Security-Policy", CSP_HEADER)
        if is_api:
            self.send_header("Cache-Control", "no-store")

    def _send_json(self, status: HTTPStatus, payload: dict[str, Any]) -> None:
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(int(status))
        self._add_security_headers(is_api=True)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _send_bytes(
        self,
        status: HTTPStatus,
        body: bytes,
        *,
        content_type: str,
        disposition: str | None = None,
        is_api: bool = False,
    ) -> None:
        self.send_response(int(status))
        self._add_security_headers(is_api=is_api)
        self.send_header("Content-Type", content_type)
        if disposition is not None:
            self.send_header("Content-Disposition", disposition)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _check_host_header(self) -> bool:
        raw_host = self.headers.get("Host")
        if not _is_valid_loopback_host_header(raw_host):
            self._send_json(
                HTTPStatus.FORBIDDEN,
                {"error": "Forbidden: invalid or non-loopback Host header."},
            )
            return False
        return True

    def _check_csrf_token(self) -> bool:
        provided = self.headers.get("X-RefVault-Token", "")
        if not provided or not secrets.compare_digest(provided, self.server.csrf_token):
            self._send_json(
                HTTPStatus.FORBIDDEN,
                {"error": "Forbidden: missing or invalid X-RefVault-Token header."},
            )
            return False
        return True

    def _read_json_body(self) -> dict[str, Any] | None:
        raw_len = self.headers.get("Content-Length")
        if raw_len is None:
            return {}
        try:
            length = int(raw_len)
        except ValueError:
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": "Invalid Content-Length header."})
            return None
        if length < 0 or length > MAX_REQUEST_BODY_BYTES:
            self._send_json(
                HTTPStatus.REQUEST_ENTITY_TOO_LARGE,
                {"error": "Request body exceeds maximum allowed size."},
            )
            return None
        if length == 0:
            return {}
        raw = self.rfile.read(length)
        try:
            parsed = json.loads(raw.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError):
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": "Request body must be valid JSON."})
            return None
        if not isinstance(parsed, dict):
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": "JSON body must be an object."})
            return None
        return parsed

    def do_GET(self) -> None:  # noqa: N802
        if not self._check_host_header():
            return

        parsed = urlsplit(self.path)
        route = parsed.path
        params = parse_qs(parsed.query, keep_blank_values=True)

        if route in ("/", "/index.html"):
            self._serve_static("index.html")
            return
        if route.startswith("/static/"):
            rel_asset = unquote(route[len("/static/") :])
            self._serve_static(rel_asset)
            return
        if route == "/api/meta":
            self._handle_api_meta()
            return
        if route == "/api/search":
            self._handle_api_search(params)
            return
        if route == "/api/doc":
            self._handle_api_doc(params)
            return
        if route == "/api/file":
            self._handle_api_file(params)
            return

        self._send_json(HTTPStatus.NOT_FOUND, {"error": "Not found."})

    def do_POST(self) -> None:  # noqa: N802
        if not self._check_host_header():
            return
        if not self._check_csrf_token():
            return

        parsed = urlsplit(self.path)
        route = parsed.path

        if route == "/api/save":
            self._handle_api_save()
            return
        if route == "/api/reindex":
            self._handle_api_reindex()
            return

        self._send_json(HTTPStatus.NOT_FOUND, {"error": "Not found."})

    def _serve_static(self, rel_asset: str) -> None:
        try:
            asset_path = _safe_vault_path(STATIC_DIR, rel_asset)
        except ValueError:
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": "Invalid static asset path."})
            return
        except FileNotFoundError:
            self._send_json(HTTPStatus.NOT_FOUND, {"error": "Static asset not found."})
            return

        content_type = _STATIC_MIME_TYPES.get(
            asset_path.suffix.lower(),
            mimetypes.guess_type(asset_path.name)[0] or "application/octet-stream",
        )
        data = asset_path.read_bytes()
        self._send_bytes(HTTPStatus.OK, data, content_type=content_type, is_api=False)

    def _handle_api_meta(self) -> None:
        conn = open_db(self.server.db_path)
        try:
            docs = list_documents(conn)
        finally:
            conn.close()

        folders = _discover_vault_folders(self.server.vault_path, docs)
        tags_map: dict[str, str] = {}
        for doc in docs:
            for tag in doc.tags:
                key = tag.lower()
                if key not in tags_map:
                    tags_map[key] = tag
        tags = sorted(tags_map.values(), key=str.lower)

        self._send_json(
            HTTPStatus.OK,
            {
                "vault_name": self.server.vault_path.name,
                "folders": folders,
                "tags": tags,
                "total_documents": len(docs),
                "csrf_token": self.server.csrf_token,
            },
        )

    def _handle_api_search(self, params: dict[str, list[str]]) -> None:
        raw_q = params.get("q", [""])[0]
        folder = params.get("folder", [""])[0].strip()
        tag = params.get("tag", [""])[0].strip()
        raw_limit = params.get("limit", ["100"])[0]
        try:
            limit = max(1, min(500, int(raw_limit)))
        except ValueError:
            limit = 100

        conn = open_db(self.server.db_path)
        try:
            if raw_q.strip():
                sanitized = sanitize_fts_query(raw_q)
                if not sanitized:
                    results: list[dict[str, Any]] = []
                else:
                    # `db.search_documents` strips `/` from folder, so filter root `/` in Python.
                    db_folder = None if folder in ("", "/") else folder
                    fetch_limit = 500 if folder == "/" else limit
                    try:
                        hits = search_documents(
                            conn,
                            sanitized,
                            folder=db_folder,
                            tag=tag or None,
                            limit=fetch_limit,
                        )
                    except sqlite3.OperationalError:
                        hits = []
                    if folder == "/":
                        hits = [h for h in hits if h.folder == "/"][:limit]
                    results = [_hit_to_dict(hit) for hit in hits]
            else:
                docs = list_documents(conn)
                filtered: list[DocumentRow] = []
                norm_folder = folder.lower()
                norm_tag = tag.lstrip("#").strip().lower()
                for doc in docs:
                    if norm_folder:
                        if norm_folder == "/":
                            if doc.folder != "/":
                                continue
                        elif doc.folder.lower() != norm_folder.strip("/"):
                            continue
                    if norm_tag:
                        if not any(t.lower() == norm_tag for t in doc.tags):
                            continue
                    filtered.append(doc)
                results = [_doc_row_to_dict(doc) for doc in filtered[:limit]]
        finally:
            conn.close()

        self._send_json(
            HTTPStatus.OK,
            {
                "query": raw_q,
                "folder": folder,
                "tag": tag,
                "count": len(results),
                "results": results,
            },
        )

    def _build_doc_payload(self, target: Path) -> dict[str, Any]:
        rel_posix = target.relative_to(self.server.vault_path).as_posix()
        rel_parent = target.parent.relative_to(self.server.vault_path)
        folder = "/" if rel_parent == Path(".") else rel_parent.as_posix()

        # Look up indexed metadata if available; fall back to parsing on the fly.
        row_meta: dict[str, Any] | None = None
        conn = open_db(self.server.db_path)
        try:
            row = conn.execute(
                "SELECT title, tags, format, updated, summary FROM documents WHERE rel_path = ?",
                (rel_posix,),
            ).fetchone()
            if row is not None:
                raw_tags = row["tags"] or ""
                row_meta = {
                    "title": row["title"],
                    "tags": [t for t in raw_tags.split(",") if t],
                    "fmt": row["format"],
                    "updated": row["updated"],
                    "summary": row["summary"],
                }
        finally:
            conn.close()

        if row_meta is None:
            stat = target.stat()
            mtime_date = datetime.fromtimestamp(stat.st_mtime, tz=timezone.utc).strftime("%Y-%m-%d")
            parsed = parse_file(target, mtime_date)
            row_meta = {
                "title": parsed.title,
                "tags": list(parsed.tags),
                "fmt": parsed.fmt,
                "updated": parsed.updated,
                "summary": parsed.summary,
            }

        suffix = target.suffix.lower()
        kind = _doc_kind_for_suffix(suffix)
        content: str | None = None
        rendered_html = ""
        file_url: str | None = None
        editable = False

        if kind == "markdown":
            content = target.read_text(encoding="utf-8", errors="replace")
            _, body = parse_frontmatter(content)
            rendered_html = render_markdown_safe(body, heading_base_level=3)
            editable = rel_posix.lower() != INDEX_FILENAME.lower()
        elif kind == "text":
            content = target.read_text(encoding="utf-8", errors="replace")
            rendered_html = (
                '<pre class="plain-text-view" role="region" aria-label="Plain text document" '
                f'tabindex="0">{html.escape(content, quote=True)}</pre>'
            )
        elif kind in ("pdf", "image"):
            file_url = f"/api/file?path={quote(rel_posix, safe='/')}"

        return {
            "rel_path": rel_posix,
            "folder": folder,
            "title": row_meta["title"],
            "tags": row_meta["tags"],
            "fmt": row_meta["fmt"],
            "kind": kind,
            "updated": row_meta["updated"],
            "summary": row_meta["summary"],
            "editable": editable,
            "content": content,
            "html": rendered_html,
            "file_url": file_url,
        }

    def _handle_api_doc(self, params: dict[str, list[str]]) -> None:
        rel_path = params.get("path", [""])[0]
        try:
            target = _safe_vault_path(self.server.vault_path, rel_path)
        except ValueError as exc:
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": str(exc)})
            return
        except FileNotFoundError as exc:
            self._send_json(HTTPStatus.NOT_FOUND, {"error": str(exc)})
            return

        if target.suffix.lower() not in SUPPORTED_EXTENSIONS:
            self._send_json(
                HTTPStatus.BAD_REQUEST,
                {"error": f"Unsupported document format: {target.suffix or '(none)'}"},
            )
            return

        payload = self._build_doc_payload(target)
        self._send_json(HTTPStatus.OK, payload)

    def _handle_api_file(self, params: dict[str, list[str]]) -> None:
        rel_path = params.get("path", [""])[0]
        try:
            target = _safe_vault_path(self.server.vault_path, rel_path)
        except ValueError as exc:
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": str(exc)})
            return
        except FileNotFoundError as exc:
            self._send_json(HTTPStatus.NOT_FOUND, {"error": str(exc)})
            return

        suffix = target.suffix.lower()
        if suffix not in (SUPPORTED_PDF_EXTENSIONS | SUPPORTED_IMAGE_EXTENSIONS):
            self._send_json(
                HTTPStatus.BAD_REQUEST,
                {"error": "Only PDF and supported image files can be streamed via /api/file."},
            )
            return

        content_type = _IMAGE_MIME_OVERRIDES.get(
            suffix,
            mimetypes.guess_type(target.name)[0] or "application/octet-stream",
        )
        safe_name = _sanitize_disposition_filename(target.name)
        data = target.read_bytes()
        self._send_bytes(
            HTTPStatus.OK,
            data,
            content_type=content_type,
            disposition=f'inline; filename="{safe_name}"',
            is_api=True,
        )

    def _handle_api_save(self) -> None:
        payload = self._read_json_body()
        if payload is None:
            return

        raw_path = payload.get("path")
        raw_content = payload.get("content")
        create_only = bool(payload.get("create_only", False))

        if raw_path is None:
            # Support creating a new note from structured dialog fields.
            title = str(payload.get("title", "")).strip()
            if not title:
                self._send_json(
                    HTTPStatus.BAD_REQUEST,
                    {"error": "Provide either 'path' or a non-empty 'title'."},
                )
                return
            try:
                folder_rel = _safe_folder_rel(str(payload.get("folder", "")))
            except ValueError as exc:
                self._send_json(HTTPStatus.BAD_REQUEST, {"error": str(exc)})
                return
            filename = _sanitize_note_filename(title)
            rel_path = f"{folder_rel}/{filename}" if folder_rel else filename
            raw_tags = payload.get("tags", [])
            if isinstance(raw_tags, str):
                tags_list = [part.strip() for part in raw_tags.split(",") if part.strip()]
            elif isinstance(raw_tags, list):
                tags_list = [str(part).strip() for part in raw_tags if str(part).strip()]
            else:
                tags_list = []
            summary = str(payload.get("summary", ""))
            body_text = str(payload.get("body", ""))
            content_str = (
                raw_content
                if isinstance(raw_content, str)
                else _build_new_note_markdown(
                    title=title,
                    tags=tags_list,
                    summary=summary,
                    body=body_text,
                )
            )
        else:
            if not isinstance(raw_path, str):
                self._send_json(HTTPStatus.BAD_REQUEST, {"error": "'path' must be a string."})
                return
            if not isinstance(raw_content, str):
                self._send_json(HTTPStatus.BAD_REQUEST, {"error": "'content' must be a string."})
                return
            rel_path = raw_path
            content_str = raw_content

        try:
            target = _safe_vault_path(self.server.vault_path, rel_path, allow_nonexistent=True)
        except ValueError as exc:
            self._send_json(HTTPStatus.BAD_REQUEST, {"error": str(exc)})
            return

        if target.suffix.lower() != ".md":
            self._send_json(
                HTTPStatus.BAD_REQUEST,
                {"error": "Only Markdown (.md) files can be saved."},
            )
            return

        if target.name.lower() == INDEX_FILENAME.lower():
            self._send_json(
                HTTPStatus.BAD_REQUEST,
                {"error": f"Cannot overwrite auto-generated {INDEX_FILENAME}."},
            )
            return

        with self.server.write_lock:
            if create_only and target.exists():
                self._send_json(
                    HTTPStatus.CONFLICT,
                    {"error": f"A note already exists at {target.relative_to(self.server.vault_path).as_posix()}."},
                )
                return

            target.parent.mkdir(parents=True, exist_ok=True)
            # Re-verify after parent creation that resolved target stays inside vault.
            try:
                target.resolve().relative_to(self.server.vault_path.resolve())
            except ValueError:
                self._send_json(HTTPStatus.BAD_REQUEST, {"error": "Path escapes vault directory."})
                return

            target.write_text(content_str, encoding="utf-8")
            stats = index_vault(self.server.vault_path, self.server.db_path)

        doc_payload = self._build_doc_payload(target)
        self._send_json(
            HTTPStatus.OK,
            {
                "ok": True,
                "rel_path": doc_payload["rel_path"],
                "document": doc_payload,
                "stats": {
                    "added": stats.added,
                    "updated": stats.updated,
                    "removed": stats.removed,
                    "skipped": stats.skipped,
                    "total": stats.total,
                    "index_written": stats.index_written,
                    "elapsed_ms": round(stats.elapsed_ms, 2),
                },
            },
        )

    def _handle_api_reindex(self) -> None:
        payload = self._read_json_body()
        if payload is None:
            return
        force = bool(payload.get("force", False))

        with self.server.write_lock:
            stats = index_vault(self.server.vault_path, self.server.db_path, force=force)

        self._send_json(
            HTTPStatus.OK,
            {
                "ok": True,
                "added": stats.added,
                "updated": stats.updated,
                "removed": stats.removed,
                "skipped": stats.skipped,
                "total": stats.total,
                "index_written": stats.index_written,
                "elapsed_ms": round(stats.elapsed_ms, 2),
                "warnings": list(stats.warnings),
            },
        )


def create_server(
    vault_path: Path,
    db_path: Path,
    *,
    host: str = "127.0.0.1",
    port: int = 8765,
) -> VaultHTTPServer:
    """Create a loopback-only ``ThreadingHTTPServer`` for Reference Vault."""
    bind_host = _normalize_bind_host(host)
    if not isinstance(port, int) or port < 0 or port > 65535:
        raise ValueError(f"Port must be an integer between 0 and 65535, got {port!r}.")

    resolved_vault = Path(vault_path).expanduser().resolve()
    resolved_db = Path(db_path).expanduser().resolve()
    if not resolved_vault.is_dir():
        raise FileNotFoundError(f"Vault directory does not exist: {resolved_vault}")

    if not resolved_db.is_file():
        index_vault(resolved_vault, resolved_db)
    else:
        conn = open_db(resolved_db)
        conn.close()

    return VaultHTTPServer(
        (bind_host, port),
        VaultRequestHandler,
        vault_path=resolved_vault,
        db_path=resolved_db,
        bind_host=bind_host,
    )


def serve_vault(
    vault_path: Path,
    db_path: Path,
    *,
    host: str = "127.0.0.1",
    port: int = 8765,
    open_browser: bool = False,
) -> None:
    """Start the local-only Reference Vault web UI until interrupted (Ctrl+C)."""
    server = create_server(vault_path, db_path, host=host, port=port)
    url = server.base_url
    print(f"Reference Vault Web UI running at {url} (local-only, press Ctrl+C to stop)")
    if open_browser:
        webbrowser.open(url)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()
