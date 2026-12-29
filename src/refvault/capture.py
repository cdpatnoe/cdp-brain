"""Fast note/attachment capture and cross-platform file launching for Reference Vault."""

from __future__ import annotations

import os
import re
import shutil
import subprocess
import sys
from collections.abc import Sequence
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import quote

from refvault.config import is_path_inside
from refvault.indexer import IndexStats, index_vault
from refvault.search import find_documents

_UNSAFE_FILENAME_RE = re.compile(r'[\x00-\x1f\x7f/\\:*?"<>|]+')
_WHITESPACE_RE = re.compile(r"\s+")
_WINDOWS_RESERVED_STEMS = frozenset(
    {
        "CON",
        "PRN",
        "AUX",
        "NUL",
        *(f"COM{i}" for i in range(1, 10)),
        *(f"LPT{i}" for i in range(1, 10)),
    }
)
_MAX_STEM_UTF8_BYTES = 180


@dataclass(frozen=True)
class AddResult:
    """Summary of a note and/or attachment added to the vault."""

    primary_path: Path
    rel_path: str
    note_path: Path | None
    attachment_path: Path | None
    action: str
    index_stats: IndexStats


def _truncate_utf8(text: str, max_bytes: int) -> str:
    encoded = text.encode("utf-8")
    if len(encoded) <= max_bytes:
        return text
    trimmed = encoded[:max_bytes].decode("utf-8", errors="ignore").rstrip(" .")
    return trimmed


def _clean_suffix(suffix: str) -> str:
    if not suffix:
        return ""
    cleaned = _UNSAFE_FILENAME_RE.sub("", suffix).strip().rstrip(".")
    cleaned = cleaned.lstrip(".")
    if not cleaned:
        return ""
    return f".{cleaned}"


def sanitize_filename(title: str, suffix: str = ".md") -> str:
    """Build a clean, human-readable, cross-platform safe filename.

    - Strips path separators, control characters, and Windows/Google Drive unsafe
      punctuation (``: * ? " < > |``).
    - Preserves Unicode letters, digits, spaces, and hyphens.
    - Prevents hidden dotfiles, ``..`` traversal components, reserved Windows
      device names, and empty filenames (falling back to ``Untitled``).
    """
    clean_ext = _clean_suffix(suffix)

    raw = _UNSAFE_FILENAME_RE.sub(" ", title)
    # Collapse any parent-directory dot runs ("..", "...") to spaces.
    raw = re.sub(r"\.{2,}", " ", raw)
    stem = _WHITESPACE_RE.sub(" ", raw).strip(" .")

    # Avoid duplicating extension when the title already ends with it.
    if clean_ext and stem.lower().endswith(clean_ext.lower()):
        stem = stem[: -len(clean_ext)].strip(" .")

    if not stem or stem in (".", ".."):
        stem = "Untitled"

    if stem.upper() in _WINDOWS_RESERVED_STEMS:
        stem = f"{stem}_note"

    stem = _truncate_utf8(stem, _MAX_STEM_UTF8_BYTES)
    if not stem:
        stem = "Untitled"

    return f"{stem}{clean_ext}"


def _normalize_tags(tags: Sequence[str]) -> tuple[str, ...]:
    items: list[str] = []
    if isinstance(tags, str):
        raw_items: Sequence[str] = [tags]
    else:
        raw_items = tags

    for entry in raw_items:
        for part in str(entry).split(","):
            cleaned = part.strip().strip("'\"").lstrip("#").strip()
            cleaned = _WHITESPACE_RE.sub(" ", cleaned)
            if cleaned:
                items.append(cleaned)

    seen: set[str] = set()
    unique: list[str] = []
    for tag in items:
        key = tag.lower()
        if key not in seen:
            seen.add(key)
            unique.append(tag)
    return tuple(unique)


def _resolve_folder_in_vault(vault_root: Path, folder: str) -> Path:
    if "\x00" in folder:
        raise ValueError("Invalid folder path: contains NUL byte.")

    stripped = folder.strip()
    if not stripped or stripped == "/":
        return vault_root

    normalized = stripped.replace("\\", "/")
    if normalized.startswith("/") or re.match(r"^[A-Za-z]:", normalized):
        raise ValueError(f"Folder must be a relative path inside the vault: {folder!r}")

    parts = [part.strip() for part in normalized.split("/") if part.strip()]
    for part in parts:
        if part in (".", ".."):
            raise ValueError(f"Folder path cannot traverse directories: {folder!r}")
        if part.startswith("."):
            raise ValueError(f"Hidden folder names are not allowed: {folder!r}")

    target_dir = (vault_root / Path(*parts)).resolve()
    if not is_path_inside(target_dir, vault_root):
        raise ValueError(f"Folder escapes vault root: {folder!r}")
    return target_dir


def _single_line(text: str) -> str:
    return _WHITESPACE_RE.sub(" ", text).strip()


def _yaml_scalar(value: str) -> str:
    clean = _single_line(value)
    if not clean:
        return '""'
    if clean.startswith("[") and clean.endswith("]"):
        return f'"{clean}"'
    return clean


def _format_frontmatter(
    *,
    title: str,
    tags: tuple[str, ...],
    updated: str,
    summary: str,
) -> str:
    tags_yaml = ", ".join(tags)
    lines = [
        "---",
        f"title: {_yaml_scalar(title)}",
        f"tags: [{tags_yaml}]",
        f"updated: {updated}",
        f"summary: {_yaml_scalar(summary)}",
        "---",
    ]
    return "\n".join(lines)


def _bump_mtime_if_unchanged(path: Path, prev_stat: tuple[int, int] | None) -> None:
    if prev_stat is None:
        return
    try:
        st = path.stat()
        if (st.st_mtime_ns, st.st_size) == prev_stat:
            os.utime(path, ns=(st.st_atime_ns, st.st_mtime_ns + 1_000_000))
    except OSError:
        pass


def _render_markdown_note(
    *,
    title: str,
    tags: tuple[str, ...],
    updated: str,
    summary: str,
    body: str,
    attachment_name: str | None = None,
) -> str:
    frontmatter = _format_frontmatter(
        title=title,
        tags=tags,
        updated=updated,
        summary=summary,
    )
    sections: list[str] = [frontmatter]

    body_clean = body.strip()
    if attachment_name is not None:
        encoded_name = quote(attachment_name)
        link_line = f"Attachment: [{attachment_name}]({encoded_name})"
        if body_clean:
            sections.append(f"{link_line}\n\n{body_clean}")
        else:
            sections.append(link_line)
    elif body_clean:
        sections.append(body_clean)

    return "\n\n".join(sections) + "\n"


def add_note(
    vault_path: Path,
    db_path: Path,
    *,
    title: str,
    folder: str = "",
    tags: Sequence[str] = (),
    summary: str = "",
    body: str = "",
    file_path: Path | None = None,
    move_file: bool = False,
    overwrite: bool = False,
) -> AddResult:
    """Create a Markdown note and/or store an attachment inside the vault, then re-index.

    - Validates that ``folder`` resolves inside ``vault_path`` (preventing path traversal).
    - When ``file_path`` is provided: copies (or moves when ``move_file=True``) the
      attachment into the target folder with a sanitized filename preserving its
      extension. If ``body``, ``tags``, or ``summary`` is also provided (and the
      attachment is not itself a ``.md`` file), writes a companion ``.md`` note
      with YAML frontmatter and a relative link to the attachment.
    - When ``file_path`` is ``None``: writes a UTF-8 ``.md`` file with standard YAML
      frontmatter (``title``, ``tags``, ``updated``, ``summary``) and body.
    - Raises :class:`FileExistsError` rather than silently overwriting existing files
      unless ``overwrite=True``.
    - Runs :func:`refvault.indexer.index_vault` so SQLite FTS5 and ``_index.md``
      immediately reflect the new item.
    """
    clean_title = _single_line(title)
    if not clean_title:
        raise ValueError("Title must not be empty.")

    vault_root = Path(vault_path).expanduser().resolve()
    if not vault_root.is_dir():
        raise FileNotFoundError(f"Vault directory does not exist: {vault_root}")

    target_dir = _resolve_folder_in_vault(vault_root, folder)
    clean_tags = _normalize_tags(tags)
    today = datetime.now(timezone.utc).strftime("%Y-%m-%d")

    note_path: Path | None = None
    attachment_path: Path | None = None

    if file_path is not None:
        src_path = Path(file_path).expanduser().resolve()
        if not src_path.is_file():
            raise FileNotFoundError(f"Source attachment not found: {src_path}")

        ext = src_path.suffix
        attachment_name = sanitize_filename(clean_title, suffix=ext)
        dest_attachment = (target_dir / attachment_name).resolve()
        if not is_path_inside(dest_attachment, vault_root):
            raise ValueError(f"Destination attachment escapes vault root: {dest_attachment}")

        wants_companion = ext.lower() != ".md" and bool(
            body.strip() or clean_tags or summary.strip()
        )
        dest_note: Path | None = None
        if wants_companion:
            companion_name = sanitize_filename(clean_title, suffix=".md")
            dest_note = (target_dir / companion_name).resolve()
            if not is_path_inside(dest_note, vault_root):
                raise ValueError(f"Companion note escapes vault root: {dest_note}")

        # Validate overwrite guards BEFORE creating directories or mutating files.
        if dest_attachment.exists() and not overwrite:
            raise FileExistsError(f"Attachment already exists: {dest_attachment}")
        if dest_note is not None and dest_note.exists() and not overwrite:
            raise FileExistsError(f"Companion note already exists: {dest_note}")

        prev_att_stat = (
            (dest_attachment.stat().st_mtime_ns, dest_attachment.stat().st_size)
            if dest_attachment.exists()
            else None
        )
        prev_note_stat = (
            (dest_note.stat().st_mtime_ns, dest_note.stat().st_size)
            if dest_note is not None and dest_note.exists()
            else None
        )

        target_dir.mkdir(parents=True, exist_ok=True)
        if src_path != dest_attachment:
            if move_file:
                shutil.move(str(src_path), str(dest_attachment))
            else:
                shutil.copy2(str(src_path), str(dest_attachment))
            _bump_mtime_if_unchanged(dest_attachment, prev_att_stat)
        attachment_path = dest_attachment

        if dest_note is not None:
            note_text = _render_markdown_note(
                title=clean_title,
                tags=clean_tags,
                updated=today,
                summary=summary,
                body=body,
                attachment_name=attachment_name,
            )
            dest_note.write_text(note_text, encoding="utf-8")
            _bump_mtime_if_unchanged(dest_note, prev_note_stat)
            note_path = dest_note
            primary_path = dest_note
            action = "moved+note" if move_file else "copied+note"
        else:
            primary_path = dest_attachment
            action = "moved" if move_file else "copied"
    else:
        note_name = sanitize_filename(clean_title, suffix=".md")
        dest_note = (target_dir / note_name).resolve()
        if not is_path_inside(dest_note, vault_root):
            raise ValueError(f"Destination note escapes vault root: {dest_note}")
        if dest_note.exists() and not overwrite:
            raise FileExistsError(f"Note already exists: {dest_note}")

        prev_note_stat = (
            (dest_note.stat().st_mtime_ns, dest_note.stat().st_size)
            if dest_note.exists()
            else None
        )

        target_dir.mkdir(parents=True, exist_ok=True)
        note_text = _render_markdown_note(
            title=clean_title,
            tags=clean_tags,
            updated=today,
            summary=summary,
            body=body,
        )
        dest_note.write_text(note_text, encoding="utf-8")
        _bump_mtime_if_unchanged(dest_note, prev_note_stat)
        note_path = dest_note
        primary_path = dest_note
        action = "created"

    stats = index_vault(vault_root, Path(db_path))
    rel_posix = primary_path.relative_to(vault_root).as_posix()

    return AddResult(
        primary_path=primary_path,
        rel_path=rel_posix,
        note_path=note_path,
        attachment_path=attachment_path,
        action=action,
        index_stats=stats,
    )


def resolve_open_target(vault_path: Path, db_path: Path, query_or_path: str) -> Path:
    """Resolve an exact/relative vault path or the top FTS5 search hit.

    Rejects path traversal and symlinks that resolve outside ``vault_path``.
    """
    raw = query_or_path.strip()
    if not raw:
        raise ValueError("Target query or path must not be empty.")
    if "\x00" in raw:
        raise ValueError("Invalid target path: contains NUL byte.")

    vault_root = Path(vault_path).expanduser().resolve()
    if not vault_root.is_dir():
        raise FileNotFoundError(f"Vault directory does not exist: {vault_root}")

    normalized = raw.replace("\\", "/")
    raw_path = Path(raw).expanduser()

    # 1. Explicit absolute path (must stay inside vault_root).
    if raw_path.is_absolute() or re.match(r"^[A-Za-z]:/", normalized):
        resolved = raw_path.resolve()
        if not is_path_inside(resolved, vault_root):
            raise ValueError(f"Path is outside the vault: {query_or_path!r}")
        if not resolved.is_file():
            raise FileNotFoundError(f"File not found inside vault: {query_or_path}")
        return resolved

    # 2. Explicit parent traversal components (reject any escape outside vault_root).
    path_parts = Path(normalized).parts
    if ".." in path_parts:
        candidate = (vault_root / normalized).resolve()
        if not is_path_inside(candidate, vault_root):
            raise ValueError(f"Path escapes the vault: {query_or_path!r}")
        if candidate.is_file():
            return candidate
        raise FileNotFoundError(f"File not found inside vault: {query_or_path}")

    # 3. Direct relative path inside vault_root (guarding against symlink escapes).
    direct_unres = vault_root / normalized
    if direct_unres.exists() or direct_unres.is_symlink():
        resolved = direct_unres.resolve()
        if not is_path_inside(resolved, vault_root):
            raise ValueError(f"Path escapes the vault: {query_or_path!r}")
        if resolved.is_file():
            return resolved

    # 4. Fall back to top FTS5 search match.
    hits = find_documents(Path(db_path), raw, limit=1)
    if not hits:
        raise FileNotFoundError(f"No matching document found for {query_or_path!r}.")

    top_target = (vault_root / hits[0].rel_path).resolve()
    if not is_path_inside(top_target, vault_root):
        raise ValueError(f"Indexed document path escapes vault: {hits[0].rel_path!r}")
    if not top_target.is_file():
        raise FileNotFoundError(
            f"Indexed file no longer exists on disk: {hits[0].rel_path} (run `vault index`)"
        )
    return top_target


def open_file(path: Path, *, dry_run: bool = False) -> list[str]:
    """Open *path* with the OS default application without using ``shell=True``.

    Returns the launcher command list (``["open", path]`` on macOS,
    ``["xdg-open", path]`` on Linux, ``["startfile", path]`` on Windows). When
    ``dry_run=True``, returns the command without spawning any process.
    """
    target = Path(path).expanduser().resolve()
    if not target.exists():
        raise FileNotFoundError(f"Cannot open missing file: {target}")

    if sys.platform == "darwin":
        cmd = ["open", str(target)]
        if not dry_run:
            subprocess.Popen(cmd, shell=False)
        return cmd

    if sys.platform.startswith("win") or os.name == "nt":
        cmd = ["startfile", str(target)]
        if not dry_run:
            startfile = getattr(os, "startfile", None)
            if startfile is None:
                raise OSError("os.startfile is not available on this platform.")
            startfile(str(target))
        return cmd

    cmd = ["xdg-open", str(target)]
    if not dry_run:
        subprocess.Popen(cmd, shell=False)
    return cmd
