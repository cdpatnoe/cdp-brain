"""SQLite FTS5 index storage kept outside Google Drive."""

from __future__ import annotations

import sqlite3
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path


SCHEMA_VERSION = 1


@dataclass(frozen=True)
class DocumentRow:
    """Row stored in the `documents` table."""

    id: int
    rel_path: str
    folder: str
    title: str
    tags: tuple[str, ...]
    fmt: str
    updated: str
    summary: str
    mtime_ns: int
    size: int


@dataclass(frozen=True)
class SearchHit:
    """Result returned from an FTS5 search query."""

    rel_path: str
    folder: str
    title: str
    tags: tuple[str, ...]
    fmt: str
    updated: str
    summary: str
    snippet: str
    rank: float


def _encode_tags(tags: tuple[str, ...]) -> str:
    return ",".join(tags)


def _decode_tags(raw: str) -> tuple[str, ...]:
    if not raw:
        return ()
    return tuple(part for part in raw.split(",") if part)


def open_db(db_path: Path) -> sqlite3.Connection:
    """Open (and initialize if needed) the local SQLite FTS5 database."""
    db_path.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(str(db_path))
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys = ON;")
    conn.execute("PRAGMA synchronous = NORMAL;")
    _ensure_schema(conn)
    return conn


def _ensure_schema(conn: sqlite3.Connection) -> None:
    current_version = conn.execute("PRAGMA user_version").fetchone()[0]
    if current_version == SCHEMA_VERSION:
        return
    with conn:
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS documents (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                rel_path TEXT UNIQUE NOT NULL,
                folder TEXT NOT NULL,
                title TEXT NOT NULL,
                tags TEXT NOT NULL,
                format TEXT NOT NULL,
                updated TEXT NOT NULL,
                summary TEXT NOT NULL,
                mtime_ns INTEGER NOT NULL,
                size INTEGER NOT NULL,
                indexed_at TEXT NOT NULL
            )
            """
        )
        conn.execute(
            """
            CREATE VIRTUAL TABLE IF NOT EXISTS documents_fts USING fts5(
                title,
                tags,
                folder,
                rel_path,
                summary,
                body,
                tokenize = 'unicode61 remove_diacritics 2'
            )
            """
        )
        conn.execute(f"PRAGMA user_version = {SCHEMA_VERSION};")


def get_fingerprints(conn: sqlite3.Connection) -> dict[str, tuple[int, int, int]]:
    """Return mapping of rel_path -> (id, mtime_ns, size) for incremental indexing."""
    rows = conn.execute("SELECT id, rel_path, mtime_ns, size FROM documents").fetchall()
    return {row["rel_path"]: (row["id"], row["mtime_ns"], row["size"]) for row in rows}


def upsert_document(
    conn: sqlite3.Connection,
    *,
    rel_path: str,
    folder: str,
    title: str,
    tags: tuple[str, ...],
    fmt: str,
    updated: str,
    summary: str,
    body: str,
    mtime_ns: int,
    size: int,
    existing_id: int | None = None,
) -> int:
    """Insert or update a document and keep its FTS5 entry synchronized."""
    indexed_at = datetime.now(timezone.utc).isoformat(timespec="seconds")
    encoded_tags = _encode_tags(tags)
    fts_tags = " ".join(tags)

    if existing_id is not None:
        conn.execute(
            """
            UPDATE documents
            SET folder = ?, title = ?, tags = ?, format = ?, updated = ?,
                summary = ?, mtime_ns = ?, size = ?, indexed_at = ?
            WHERE id = ?
            """,
            (
                folder,
                title,
                encoded_tags,
                fmt,
                updated,
                summary,
                mtime_ns,
                size,
                indexed_at,
                existing_id,
            ),
        )
        conn.execute("DELETE FROM documents_fts WHERE rowid = ?", (existing_id,))
        doc_id = existing_id
    else:
        cursor = conn.execute(
            """
            INSERT INTO documents (
                rel_path, folder, title, tags, format, updated,
                summary, mtime_ns, size, indexed_at
            )
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                rel_path,
                folder,
                title,
                encoded_tags,
                fmt,
                updated,
                summary,
                mtime_ns,
                size,
                indexed_at,
            ),
        )
        assert cursor.lastrowid is not None
        doc_id = int(cursor.lastrowid)

    conn.execute(
        """
        INSERT INTO documents_fts (rowid, title, tags, folder, rel_path, summary, body)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        """,
        (doc_id, title, fts_tags, folder, rel_path, summary, body),
    )
    return doc_id


def delete_documents(conn: sqlite3.Connection, doc_ids: list[int]) -> int:
    """Remove deleted files from both `documents_fts` and `documents`."""
    if not doc_ids:
        return 0
    placeholders = ",".join("?" for _ in doc_ids)
    conn.execute(f"DELETE FROM documents_fts WHERE rowid IN ({placeholders})", doc_ids)
    cursor = conn.execute(f"DELETE FROM documents WHERE id IN ({placeholders})", doc_ids)
    return cursor.rowcount


def list_documents(conn: sqlite3.Connection) -> list[DocumentRow]:
    """Return all indexed documents sorted deterministically for `_index.md`."""
    rows = conn.execute(
        """
        SELECT id, rel_path, folder, title, tags, format, updated, summary, mtime_ns, size
        FROM documents
        ORDER BY
            CASE WHEN folder = '/' THEN 0 ELSE 1 END,
            LOWER(folder),
            LOWER(title),
            LOWER(rel_path)
        """
    ).fetchall()
    return [
        DocumentRow(
            id=row["id"],
            rel_path=row["rel_path"],
            folder=row["folder"],
            title=row["title"],
            tags=_decode_tags(row["tags"]),
            fmt=row["format"],
            updated=row["updated"],
            summary=row["summary"],
            mtime_ns=row["mtime_ns"],
            size=row["size"],
        )
        for row in rows
    ]


def search_documents(
    conn: sqlite3.Connection,
    query: str,
    *,
    folder: str | None = None,
    tag: str | None = None,
    limit: int = 20,
) -> list[SearchHit]:
    """Run an offline SQLite FTS5 query across titles, tags, notes, and PDF text."""
    sql = """
        SELECT
            d.rel_path,
            d.folder,
            d.title,
            d.tags,
            d.format,
            d.updated,
            d.summary,
            snippet(documents_fts, 5, '[', ']', '…', 16) AS snippet,
            bm25(documents_fts, 6.0, 4.0, 2.0, 2.0, 3.0, 1.0) AS rank
        FROM documents_fts
        JOIN documents d ON d.id = documents_fts.rowid
        WHERE documents_fts MATCH ?
    """
    params: list[object] = [query]

    if folder:
        clean_folder = "/" if folder.strip() == "/" else folder.strip().strip("/")
        sql += " AND LOWER(d.folder) = LOWER(?)"
        params.append(clean_folder)

    if tag:
        clean_tag = tag.lstrip("#").strip().lower()
        sql += " AND (',' || LOWER(d.tags) || ',') LIKE ?"
        params.append(f"%,{clean_tag},%")

    sql += " ORDER BY rank ASC LIMIT ?"
    params.append(limit)

    rows = conn.execute(sql, params).fetchall()
    return [
        SearchHit(
            rel_path=row["rel_path"],
            folder=row["folder"],
            title=row["title"],
            tags=_decode_tags(row["tags"]),
            fmt=row["format"],
            updated=row["updated"],
            summary=row["summary"],
            snippet=row["snippet"] or row["summary"],
            rank=float(row["rank"]),
        )
        for row in rows
    ]
