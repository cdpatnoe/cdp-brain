"""Command-line interface for cdp-brain (Phases 1–4)."""

from __future__ import annotations

import argparse
import sys
from pathlib import Path
from typing import Sequence

from cdp_brain import __version__
from cdp_brain.capture import add_note, open_file, resolve_open_target
from cdp_brain.config import (
    DEFAULT_DB_PATH,
    expand_path,
    get_config_path,
    load_config,
    resolve_config,
)
from cdp_brain.importers import format_import_report, import_enex, import_notion
from cdp_brain.indexer import index_vault, init_vault
from cdp_brain.search import find_documents, format_search_results
from cdp_brain.webui import serve_vault


def _add_common_vault_args(parser: argparse.ArgumentParser) -> None:
    parser.add_argument(
        "--vault",
        type=str,
        default=None,
        help="Override vault_path from config.toml.",
    )
    parser.add_argument(
        "--db",
        type=str,
        default=None,
        help="Override db_path from config.toml.",
    )
    parser.add_argument(
        "--config",
        type=str,
        default=None,
        help="Path to config.toml (default: ~/.config/cdp-brain/config.toml).",
    )


def _build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="cdp-brain",
        description=(
            "cdp-brain — offline-first plain-text (.txt) and PDF personal brain "
            "backed by local SQLite FTS5."
        ),
    )
    parser.add_argument("--version", action="version", version=f"%(prog)s {__version__}")

    subparsers = parser.add_subparsers(dest="command", required=True)

    # Phase 1: init
    init_parser = subparsers.add_parser(
        "init",
        help="Verify/create starter folders, README.txt, _index.md, FTS5 DB, and config.toml.",
    )
    init_parser.add_argument(
        "--vault",
        type=str,
        default=None,
        help="Path to the cdp-brain directory (defaults to configured vault_path or current directory).",
    )
    init_parser.add_argument(
        "--db",
        type=str,
        default=None,
        help=f"Path to the SQLite FTS5 database (default: {DEFAULT_DB_PATH}).",
    )
    init_parser.add_argument(
        "--config",
        type=str,
        default=None,
        help="Path to config.toml (default: ~/.config/cdp-brain/config.toml).",
    )
    init_parser.add_argument(
        "--no-config",
        action="store_true",
        help="Do not write config.toml during initialization.",
    )

    # Phase 1: index
    index_parser = subparsers.add_parser(
        "index",
        help="Incrementally index plain-text notes, PDFs, and legacy .md files and regenerate root _index.md.",
    )
    _add_common_vault_args(index_parser)
    index_parser.add_argument(
        "--force",
        action="store_true",
        help="Re-parse all files and rewrite _index.md regardless of mtime/size.",
    )

    # Phase 2: find
    find_parser = subparsers.add_parser(
        "find",
        help="Search notes, tags, filenames, and extracted PDF text offline via SQLite FTS5.",
    )
    find_parser.add_argument(
        "query",
        nargs="*",
        help="Search query terms (omit to browse by --folder or --tag).",
    )
    find_parser.add_argument("--folder", type=str, default=None, help="Filter by folder name.")
    find_parser.add_argument("--tag", type=str, default=None, help="Filter by tag.")
    find_parser.add_argument(
        "--limit",
        type=int,
        default=20,
        help="Maximum number of results to return (default: 20).",
    )
    find_parser.add_argument(
        "--plain",
        action="store_true",
        help="Screen-reader-friendly plain-text output (default when color is off).",
    )
    find_parser.add_argument(
        "--json",
        dest="as_json",
        action="store_true",
        help="Emit structured JSON output.",
    )
    find_parser.add_argument(
        "--no-color",
        action="store_true",
        help="Disable ANSI styling (also honors NO_COLOR environment variable).",
    )
    find_parser.add_argument(
        "--color",
        action="store_true",
        help="Enable minimal ANSI emphasis (disabled when NO_COLOR or --no-color is set).",
    )
    _add_common_vault_args(find_parser)

    # Phase 2: add
    add_parser = subparsers.add_parser(
        "add",
        help="Create a plain-text .txt note or copy/move an attachment into the vault.",
    )
    add_parser.add_argument("title", type=str, help="Human-readable title for the note or attachment.")
    add_parser.add_argument(
        "--folder",
        type=str,
        default="",
        help="Target folder inside the vault (e.g. Home, Travel, Taxes).",
    )
    add_parser.add_argument(
        "--tags",
        type=str,
        default="",
        help="Comma-separated inline #tags (e.g. home,boiler,maintenance).",
    )
    add_parser.add_argument("--summary", type=str, default="", help="Optional opening line.")
    add_parser.add_argument("--body", type=str, default="", help="Optional plain-text body.")
    add_parser.add_argument(
        "--file",
        dest="file_path",
        type=str,
        default=None,
        help="Optional attachment file (e.g. PDF or image) to copy/move into the vault.",
    )
    add_parser.add_argument(
        "--move",
        action="store_true",
        help="Move --file into the vault instead of copying it.",
    )
    add_parser.add_argument(
        "--overwrite",
        action="store_true",
        help="Overwrite an existing file at the destination path.",
    )
    _add_common_vault_args(add_parser)

    # Phase 2: open
    open_parser = subparsers.add_parser(
        "open",
        help="Open a vault file or top search match using the OS default application.",
    )
    open_parser.add_argument(
        "target",
        nargs="+",
        help="Relative vault path or search query.",
    )
    open_parser.add_argument(
        "--dry-run",
        action="store_true",
        help="Print the resolved file path and launch command without opening it.",
    )
    _add_common_vault_args(open_parser)

    # Phase 3: import
    import_parser = subparsers.add_parser(
        "import",
        help="One-time migration helper for Notion exports or Evernote .enex files (dry-run by default).",
    )
    import_parser.add_argument(
        "source_type",
        choices=("notion", "enex"),
        help="Source export format: 'notion' (folder) or 'enex' (.enex file).",
    )
    import_parser.add_argument(
        "source",
        type=str,
        help="Path to the Notion export directory or Evernote .enex file.",
    )
    import_parser.add_argument(
        "--notebook",
        type=str,
        default=None,
        help="Target folder name for Evernote .enex imports (defaults to .enex filename).",
    )
    import_parser.add_argument(
        "--apply",
        action="store_true",
        help="Write imported files into the vault (omitting --apply runs a safe --dry-run).",
    )
    import_parser.add_argument(
        "--dry-run",
        action="store_true",
        help="Preview planned imports and sensitive-data warnings without writing (default).",
    )
    import_parser.add_argument(
        "--allow-sensitive",
        action="store_true",
        help="Explicitly confirm importing notes flagged for sensitive patterns (NI, UTR, passport, SSN, policy).",
    )
    import_parser.add_argument(
        "--json",
        dest="as_json",
        action="store_true",
        help="Emit structured JSON import report.",
    )
    _add_common_vault_args(import_parser)

    # Phase 4: serve
    serve_parser = subparsers.add_parser(
        "serve",
        help="Start the on-demand local-only (127.0.0.1) accessible Web UI.",
    )
    serve_parser.add_argument(
        "--host",
        type=str,
        default="127.0.0.1",
        help="Loopback bind host (default: 127.0.0.1).",
    )
    serve_parser.add_argument(
        "--port",
        type=int,
        default=8765,
        help="Local TCP port (default: 8765; use 0 for an ephemeral port).",
    )
    serve_parser.add_argument(
        "--open",
        dest="open_browser",
        action="store_true",
        help="Open the local Web UI in your default browser on startup.",
    )
    _add_common_vault_args(serve_parser)

    return parser


def _cmd_init(args: argparse.Namespace) -> int:
    cfg_path = get_config_path(args.config)
    existing = load_config(cfg_path)

    if args.vault is not None:
        vault_path = expand_path(args.vault)
    elif existing is not None:
        vault_path = existing.vault_path
    else:
        vault_path = Path.cwd().resolve()

    if args.db is not None:
        db_path = expand_path(args.db)
    elif existing is not None:
        db_path = existing.db_path
    else:
        db_path = DEFAULT_DB_PATH

    result = init_vault(
        vault_path,
        db_path,
        config_path=cfg_path,
        write_config=not args.no_config,
    )

    print(f"Initialized cdp-brain at: {result.vault_path}")
    if result.created_folders:
        print(f"  Created folders: {', '.join(result.created_folders)}")
    else:
        print("  Starter folders: already present")
    print(f"  README.txt: {'created' if result.created_readme else 'existing'}")
    print(f"  _index.md: {'created' if result.created_index else 'existing'}")
    print(f"  SQLite FTS5 DB: {result.db_path}")
    if result.config_path is not None:
        print(f"  Config saved: {result.config_path}")

    for warning in result.warnings:
        print(f"Warning: {warning}", file=sys.stderr)
    return 0


def _cmd_index(args: argparse.Namespace) -> int:
    config, _ = resolve_config(
        vault_override=args.vault,
        db_override=args.db,
        config_path=args.config,
    )
    stats = index_vault(config.vault_path, config.db_path, force=args.force)

    index_note = "updated" if stats.index_written else "unchanged"
    print(
        f"Indexed {stats.total} files in {stats.elapsed_ms:.1f} ms "
        f"(added={stats.added}, updated={stats.updated}, "
        f"removed={stats.removed}, skipped={stats.skipped}; _index.md {index_note})"
    )
    for warning in stats.warnings:
        print(f"Warning: {warning}", file=sys.stderr)
    return 0


def _cmd_find(args: argparse.Namespace) -> int:
    config, _ = resolve_config(
        vault_override=args.vault,
        db_override=args.db,
        config_path=args.config,
    )
    query_str = " ".join(args.query).strip()
    hits = find_documents(
        config.db_path,
        query_str,
        folder=args.folder,
        tag=args.tag,
        limit=args.limit,
    )
    print(
        format_search_results(
            hits,
            query=query_str,
            plain=args.plain,
            as_json=args.as_json,
            no_color=args.no_color,
            color=args.color,
        )
    )
    return 0


def _cmd_add(args: argparse.Namespace) -> int:
    config, _ = resolve_config(
        vault_override=args.vault,
        db_override=args.db,
        config_path=args.config,
    )
    tags = [part.strip() for part in args.tags.split(",") if part.strip()] if args.tags else []
    src_file = expand_path(args.file_path) if args.file_path else None
    result = add_note(
        config.vault_path,
        config.db_path,
        title=args.title,
        folder=args.folder,
        tags=tags,
        summary=args.summary,
        body=args.body,
        file_path=src_file,
        move_file=args.move,
        overwrite=args.overwrite,
    )
    print(f"Added ({result.action}): {result.rel_path}")
    if result.attachment_path is not None and result.note_path is not None:
        print(f"  Attachment: {result.attachment_path.relative_to(config.vault_path).as_posix()}")
    for warning in result.index_stats.warnings:
        print(f"Warning: {warning}", file=sys.stderr)
    return 0


def _cmd_open(args: argparse.Namespace) -> int:
    config, _ = resolve_config(
        vault_override=args.vault,
        db_override=args.db,
        config_path=args.config,
    )
    query_or_path = " ".join(args.target).strip()
    target = resolve_open_target(config.vault_path, config.db_path, query_or_path)
    cmd = open_file(target, dry_run=args.dry_run)
    rel = target.relative_to(config.vault_path).as_posix()
    if args.dry_run:
        print(f"Resolved: {rel}")
        print(f"Command: {' '.join(cmd)}")
    else:
        print(f"Opened: {rel}")
    return 0


def _cmd_import(args: argparse.Namespace) -> int:
    config, _ = resolve_config(
        vault_override=args.vault,
        db_override=args.db,
        config_path=args.config,
    )
    source_path = expand_path(args.source)
    dry_run = True if args.dry_run or not args.apply else False

    if args.source_type == "notion":
        report = import_notion(
            source_path,
            config.vault_path,
            db_path=config.db_path,
            dry_run=dry_run,
            allow_sensitive=args.allow_sensitive,
        )
    else:
        report = import_enex(
            source_path,
            config.vault_path,
            db_path=config.db_path,
            notebook=args.notebook,
            dry_run=dry_run,
            allow_sensitive=args.allow_sensitive,
        )

    print(format_import_report(report, as_json=args.as_json))
    return 0 if report.error_count == 0 else 1


def _cmd_serve(args: argparse.Namespace) -> int:
    config, _ = resolve_config(
        vault_override=args.vault,
        db_override=args.db,
        config_path=args.config,
    )
    serve_vault(
        config.vault_path,
        config.db_path,
        host=args.host,
        port=args.port,
        open_browser=args.open_browser,
    )
    return 0


def main(argv: Sequence[str] | None = None) -> int:
    """CLI entrypoint for `cdp-brain`."""
    parser = _build_parser()
    args = parser.parse_args(argv)
    try:
        if args.command == "init":
            return _cmd_init(args)
        if args.command == "index":
            return _cmd_index(args)
        if args.command == "find":
            return _cmd_find(args)
        if args.command == "add":
            return _cmd_add(args)
        if args.command == "open":
            return _cmd_open(args)
        if args.command == "import":
            return _cmd_import(args)
        if args.command == "serve":
            return _cmd_serve(args)
        parser.error(f"Unknown command: {args.command}")
    except (ValueError, FileNotFoundError, FileExistsError) as exc:
        print(f"Error: {exc}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
