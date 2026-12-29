"""Fast, safe SQLite FTS5 search and screen-reader-friendly result formatting."""

from __future__ import annotations

import json
import os
import re
import sqlite3
from pathlib import Path

from cdp_brain.db import SearchHit, list_documents, open_db, search_documents

_CONTROL_CHAR_RE = re.compile(r"[\x00-\x1f\x7f]+")
_WHITESPACE_RE = re.compile(r"\s+")

_ANSI_BOLD = "\x1b[1m"
_ANSI_RESET = "\x1b[0m"


def _has_searchable_char(text: str) -> bool:
    return any(ch.isalnum() for ch in text)


def _quote_fts_term(term: str, *, prefix: bool) -> str:
    escaped = term.replace('"', '""')
    return f'"{escaped}"*' if prefix else f'"{escaped}"'


def sanitize_fts_query(raw_query: str) -> str:
    """Convert arbitrary user search input into safe SQLite FTS5 ``MATCH`` syntax.

    - Preserves balanced double-quoted phrases (e.g. ``"boiler reset"``) as exact
      FTS5 phrase queries.
    - Converts ordinary terms into quoted prefix tokens (e.g. ``"boiler"*``,
      ``"UK-to-EU"*``) so hyphens, colons, punctuation, unmatched quotes, and
      reserved FTS5 operators (``AND``, ``OR``, ``NOT``, ``NEAR``) never raise
      ``sqlite3.OperationalError``.
    - Returns an empty string when no searchable terms remain.
    """
    if not raw_query:
        return ""

    # Remove NUL bytes and normalize control characters before parsing.
    cleaned = _CONTROL_CHAR_RE.sub(" ", raw_query).strip()
    if not cleaned:
        return ""

    tokens: list[str] = []
    idx = 0
    length = len(cleaned)

    while idx < length:
        ch = cleaned[idx]
        if ch.isspace():
            idx += 1
            continue

        if ch == '"':
            close_idx = cleaned.find('"', idx + 1)
            if close_idx != -1:
                phrase = _WHITESPACE_RE.sub(" ", cleaned[idx + 1 : close_idx]).strip()
                if phrase and _has_searchable_char(phrase):
                    tokens.append(_quote_fts_term(phrase, prefix=False))
                idx = close_idx + 1
                continue
            # Unmatched quote: skip it and tokenize the remaining text safely.
            idx += 1
            continue

        start = idx
        while idx < length and not cleaned[idx].isspace() and cleaned[idx] != '"':
            idx += 1
        word = cleaned[start:idx]
        # Strip trailing wildcards so user-typed `boil*` becomes `"boil"*`.
        trimmed = word.rstrip("*")
        if trimmed and _has_searchable_char(trimmed):
            tokens.append(_quote_fts_term(trimmed, prefix=True))

    return " ".join(tokens)


def _normalize_folder_filter(folder: str | None) -> str | None:
    if folder is None:
        return None
    stripped = folder.strip()
    if not stripped:
        return None
    if stripped == "/":
        return "/"
    return stripped.strip("/")


def _normalize_tag_filter(tag: str | None) -> str | None:
    if tag is None:
        return None
    cleaned = tag.lstrip("#").strip().lower()
    return cleaned or None


def find_documents(
    db_path: Path,
    query: str = "",
    *,
    folder: str | None = None,
    tag: str | None = None,
    limit: int = 20,
) -> list[SearchHit]:
    """Search indexed vault documents via FTS5 or browse by folder/tag.

    When ``query.strip()`` is non-empty, executes a sanitized SQLite FTS5 query
    using :func:`cdp_brain.db.search_documents`. When ``query`` is empty or
    whitespace-only, lists indexed documents filtered by ``folder`` and/or
    ``tag`` in deterministic order.
    """
    if limit <= 0:
        return []

    norm_folder = _normalize_folder_filter(folder)
    norm_tag = _normalize_tag_filter(tag)

    conn = open_db(Path(db_path))
    try:
        if not query.strip():
            rows = list_documents(conn)
            hits: list[SearchHit] = []
            for row in rows:
                if norm_folder is not None and row.folder.lower() != norm_folder.lower():
                    continue
                if norm_tag is not None and not any(t.lower() == norm_tag for t in row.tags):
                    continue
                hits.append(
                    SearchHit(
                        rel_path=row.rel_path,
                        folder=row.folder,
                        title=row.title,
                        tags=row.tags,
                        fmt=row.fmt,
                        updated=row.updated,
                        summary=row.summary,
                        snippet=row.summary,
                        rank=0.0,
                    )
                )
                if len(hits) >= limit:
                    break
            return hits

        sanitized = sanitize_fts_query(query)
        if not sanitized:
            return []

        try:
            return search_documents(
                conn,
                sanitized,
                folder=norm_folder,
                tag=norm_tag,
                limit=limit,
            )
        except sqlite3.OperationalError:
            return []
    finally:
        conn.close()


def _should_use_color(*, plain: bool, no_color: bool, color: bool) -> bool:
    if plain or no_color or not color:
        return False
    if os.environ.get("NO_COLOR"):
        return False
    if os.environ.get("TERM", "").lower() == "dumb":
        return False
    return True


def _clean_single_line(text: str) -> str:
    return _WHITESPACE_RE.sub(" ", text).strip()


def format_search_results(
    hits: list[SearchHit],
    *,
    query: str = "",
    plain: bool = False,
    as_json: bool = False,
    no_color: bool = False,
    color: bool = False,
) -> str:
    """Format search hits in screen-reader-friendly plain text or structured JSON.

    Avoids ASCII box-drawing tables that confuse screen readers (VoiceOver, NVDA,
    Orca). Defaults to clean plain output without ANSI escape codes; minimal ANSI
    bold is only emitted when ``color=True`` and neither ``plain``, ``no_color``,
    nor the ``NO_COLOR`` environment variable is set.
    """
    clean_query = _clean_single_line(query)

    if as_json:
        payload = {
            "query": clean_query,
            "count": len(hits),
            "results": [
                {
                    "title": hit.title,
                    "path": hit.rel_path,
                    "folder": hit.folder,
                    "tags": list(hit.tags),
                    "format": hit.fmt,
                    "updated": hit.updated,
                    "summary": hit.summary,
                    "snippet": _clean_single_line(hit.snippet or hit.summary),
                    "rank": hit.rank,
                }
                for hit in hits
            ],
        }
        return json.dumps(payload, indent=2, ensure_ascii=False)

    use_ansi = _should_use_color(plain=plain, no_color=no_color, color=color)

    def _bold(text: str) -> str:
        return f"{_ANSI_BOLD}{text}{_ANSI_RESET}" if use_ansi else text

    if not hits:
        if clean_query:
            return f'No matches found for "{clean_query}".'
        return "No matches found."

    noun = "match" if len(hits) == 1 else "matches"
    if clean_query:
        header = f'Found {len(hits)} {noun} for "{clean_query}":'
    else:
        header = f"Found {len(hits)} {noun}:"

    lines: list[str] = [_bold(header)]

    for idx, hit in enumerate(hits, start=1):
        tags_text = ", ".join(hit.tags) if hit.tags else "none"
        snippet_text = _clean_single_line(hit.snippet or hit.summary) or "none"

        if plain:
            lines.append(f"{idx}. Title: {hit.title}")
            lines.append(f"Path: {hit.rel_path}")
            lines.append(f"Folder: {hit.folder}")
            lines.append(f"Tags: {tags_text}")
            lines.append(f"Updated: {hit.updated}")
            lines.append(f"Snippet: {snippet_text}")
        else:
            lines.append("")
            lines.append(f"{idx}. {_bold(hit.title)}")
            lines.append(f"  Path: {hit.rel_path}")
            lines.append(f"  Folder: {hit.folder}")
            lines.append(f"  Tags: {tags_text}")
            lines.append(f"  Updated: {hit.updated}")
            lines.append(f"  Snippet: {snippet_text}")

    return "\n".join(lines)
