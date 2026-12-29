"""Vault initialization, incremental indexing, and `_index.md` generation."""

from __future__ import annotations

import os
import time
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path

from refvault.config import STARTER_FOLDERS, VaultConfig, is_path_inside, save_config
from refvault.db import (
    DocumentRow,
    delete_documents,
    get_fingerprints,
    list_documents,
    open_db,
    upsert_document,
)
from refvault.parsers import SUPPORTED_EXTENSIONS, parse_file

INDEX_FILENAME = "_index.md"
README_FILENAME = "README.md"

_IGNORED_FILENAMES = frozenset({INDEX_FILENAME, "desktop.ini", "Thumbs.db", "Icon\r"})

STARTER_README_CONTENT = """---
title: Reference Vault Guide
tags: [guide, setup]
updated: {today}
summary: Folder conventions and quick-start guide for Reference Vault.
---

# Reference Vault

A lightweight, cross-platform Evernote replacement built on plain files in Google Drive—fast to search, zero database bloat, and minimal energy overhead.

## Structure

- **Personal IDs/** — Non-secret reference numbers, memberships, cards (keep highly sensitive government IDs and passwords in a dedicated password manager instead).
- **Travel/** — Loyalty numbers, itineraries, tickets, travel notes.
- **Home/** — Appliance manuals, paint codes, contractor notes, warranties.
- **Taxes/** — Yearly tax summaries, reference notes, accountant PDFs.

## Conventions

1. **Human-readable filenames:** Use clear titles like `Boiler Manual Notes.md` or `Boiler Manual 2025.pdf`—never opaque UUIDs.
2. **Single-read index:** Run `vault index` after adding or editing files to update the local SQLite FTS5 index and regenerate `_index.md`.
3. **Open formats:** Plain Markdown (`.md`) for notes and original `.pdf` files for documents—readable directly in Obsidian, VS Code, macOS Spotlight, and `ripgrep`.
"""


@dataclass(frozen=True)
class InitResult:
    """Summary of what `init_vault` created or verified."""

    vault_path: Path
    db_path: Path
    config_path: Path | None
    created_folders: tuple[str, ...]
    created_readme: bool
    created_index: bool
    warnings: tuple[str, ...]


@dataclass(frozen=True)
class IndexStats:
    """Summary returned by `index_vault`."""

    added: int
    updated: int
    removed: int
    skipped: int
    total: int
    index_written: bool
    elapsed_ms: float
    warnings: tuple[str, ...]


def _escape_md_cell(text: str) -> str:
    sanitized = "".join(ch for ch in text if ch >= " " and ch != "\x7f" or ch in "\r\n\t")
    cleaned = " ".join(sanitized.splitlines()).strip()
    return cleaned.replace("|", "\\|")


def _format_tags_cell(tags: tuple[str, ...]) -> str:
    if not tags:
        return "—"
    return " ".join(f"#{_escape_md_cell(tag)}" for tag in tags)


def render_index_markdown(rows: list[DocumentRow]) -> str:
    """Render a compact, deterministic root `_index.md` lookup table."""
    lines = [
        "# Reference Vault — Index",
        "",
        "Read this single file first for instant, low-overhead lookups before opening individual notes or PDFs.",
        "",
        "| Title | Folder | Tags | Format | Updated | Summary |",
        "| :--- | :--- | :--- | :--- | :--- | :--- |",
    ]
    for row in rows:
        title_cell = _escape_md_cell(row.title)
        folder_cell = _escape_md_cell(row.folder)
        tags_cell = _format_tags_cell(row.tags)
        fmt_cell = _escape_md_cell(row.fmt)
        updated_cell = _escape_md_cell(row.updated)
        summary_cell = _escape_md_cell(row.summary) if row.summary else "—"
        lines.append(
            f"| {title_cell} | {folder_cell} | {tags_cell} | {fmt_cell} | {updated_cell} | {summary_cell} |"
        )
    lines.append("")
    return "\n".join(lines)


def _write_index_if_changed(vault_path: Path, content: str, *, force: bool = False) -> bool:
    index_path = vault_path / INDEX_FILENAME
    if not force and index_path.is_file():
        existing = index_path.read_text(encoding="utf-8", errors="replace")
        if existing == content:
            return False
    index_path.write_text(content, encoding="utf-8")
    return True


def _discover_vault_files(vault_path: Path) -> list[tuple[str, str, Path]]:
    """Walk *vault_path* and return (rel_posix_path, folder_label, abs_path) entries."""
    discovered: list[tuple[str, str, Path]] = []
    for root_str, dirnames, filenames in os.walk(vault_path):
        # Prune hidden directories (.git, .obsidian, .Trash, etc.) in place.
        dirnames[:] = sorted(d for d in dirnames if not d.startswith("."))
        root = Path(root_str)
        rel_dir = root.relative_to(vault_path)
        folder_label = "/" if rel_dir == Path(".") else rel_dir.as_posix()

        for filename in sorted(filenames):
            if filename.startswith(".") or filename in _IGNORED_FILENAMES:
                continue
            if filename.endswith(".tmp") or ".tmp." in filename:
                continue
            abs_path = root / filename
            if abs_path.suffix.lower() not in SUPPORTED_EXTENSIONS:
                continue
            rel_posix = abs_path.relative_to(vault_path).as_posix()
            discovered.append((rel_posix, folder_label, abs_path))
    return discovered


def init_vault(
    vault_path: Path,
    db_path: Path,
    *,
    config_path: Path | None = None,
    write_config: bool = True,
) -> InitResult:
    """Initialize starter folders, raw `.md` README/_index, FTS5 DB, and config.toml."""
    vault_path = vault_path.expanduser().resolve()
    db_path = db_path.expanduser().resolve()
    warnings: list[str] = []

    if is_path_inside(db_path, vault_path):
        warnings.append(
            f"SQLite index ({db_path}) is inside the vault ({vault_path}); "
            "keep it outside Google Drive (e.g. ~/.local/share/refvault/index.db) "
            "to avoid sync churn."
        )

    vault_path.mkdir(parents=True, exist_ok=True)
    created_folders: list[str] = []
    for folder_name in STARTER_FOLDERS:
        folder_dir = vault_path / folder_name
        if not folder_dir.exists():
            folder_dir.mkdir(parents=True, exist_ok=True)
            created_folders.append(folder_name)

    readme_path = vault_path / README_FILENAME
    created_readme = False
    if not readme_path.exists():
        today = datetime.now(timezone.utc).strftime("%Y-%m-%d")
        readme_path.write_text(STARTER_README_CONTENT.format(today=today), encoding="utf-8")
        created_readme = True

    conn = open_db(db_path)
    conn.close()

    index_path = vault_path / INDEX_FILENAME
    created_index = False
    if not index_path.exists():
        stats = index_vault(vault_path, db_path)
        created_index = stats.index_written
        warnings.extend(stats.warnings)

    saved_config_path: Path | None = None
    if write_config and config_path is not None:
        saved_config_path = save_config(
            VaultConfig(vault_path=vault_path, db_path=db_path), config_path
        )

    return InitResult(
        vault_path=vault_path,
        db_path=db_path,
        config_path=saved_config_path,
        created_folders=tuple(created_folders),
        created_readme=created_readme,
        created_index=created_index,
        warnings=tuple(warnings),
    )


def index_vault(vault_path: Path, db_path: Path, *, force: bool = False) -> IndexStats:
    """Incrementally index Markdown notes, PDFs, and attachments into SQLite FTS5.

    Files whose ``(st_mtime_ns, st_size)`` fingerprint matches the existing DB row
    are skipped without re-reading or re-extracting PDF text unless ``force=True``.
    """
    started = time.perf_counter()
    vault_path = vault_path.expanduser().resolve()
    db_path = db_path.expanduser().resolve()
    if not vault_path.is_dir():
        raise FileNotFoundError(f"Vault directory does not exist: {vault_path}")

    warnings: list[str] = []
    if is_path_inside(db_path, vault_path):
        warnings.append(
            f"SQLite index ({db_path}) is inside the vault ({vault_path}); "
            "move it outside Google Drive to avoid sync churn."
        )

    added = 0
    updated = 0
    removed = 0
    skipped = 0

    conn = open_db(db_path)
    try:
        existing = get_fingerprints(conn)
        discovered = _discover_vault_files(vault_path)
        seen_paths: set[str] = set()

        with conn:
            for rel_posix, folder_label, abs_path in discovered:
                seen_paths.add(rel_posix)
                try:
                    stat = abs_path.stat()
                except OSError as exc:
                    warnings.append(f"Could not stat {rel_posix}: {exc}")
                    continue

                mtime_ns = stat.st_mtime_ns
                size = stat.st_size
                prev = existing.get(rel_posix)

                if not force and prev is not None and prev[1] == mtime_ns and prev[2] == size:
                    skipped += 1
                    continue

                mtime_date = datetime.fromtimestamp(stat.st_mtime, tz=timezone.utc).strftime(
                    "%Y-%m-%d"
                )
                parsed = parse_file(abs_path, mtime_date)
                if parsed.warning:
                    warnings.append(parsed.warning)

                upsert_document(
                    conn,
                    rel_path=rel_posix,
                    folder=folder_label,
                    title=parsed.title,
                    tags=parsed.tags,
                    fmt=parsed.fmt,
                    updated=parsed.updated,
                    summary=parsed.summary,
                    body=parsed.body,
                    mtime_ns=mtime_ns,
                    size=size,
                    existing_id=prev[0] if prev is not None else None,
                )
                if prev is None:
                    added += 1
                else:
                    updated += 1

            stale_ids = [
                doc_id for rel_path, (doc_id, _, _) in existing.items() if rel_path not in seen_paths
            ]
            if stale_ids:
                removed = delete_documents(conn, stale_ids)

        changed = (added + updated + removed) > 0
        index_path = vault_path / INDEX_FILENAME
        index_written = False
        if changed or force or not index_path.is_file():
            rows = list_documents(conn)
            rendered = render_index_markdown(rows)
            index_written = _write_index_if_changed(vault_path, rendered, force=force)
            total = len(rows)
        else:
            total = skipped
    finally:
        conn.close()

    elapsed_ms = (time.perf_counter() - started) * 1000.0
    return IndexStats(
        added=added,
        updated=updated,
        removed=removed,
        skipped=skipped,
        total=total,
        index_written=index_written,
        elapsed_ms=elapsed_ms,
        warnings=tuple(warnings),
    )
