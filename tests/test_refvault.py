"""Unit tests for Reference Vault Phase 1 (init, incremental indexing, FTS5, _index.md)."""

from __future__ import annotations

import io
import os
import tempfile
import unittest
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path
from unittest import mock

from refvault.cli import main
from refvault.config import DEFAULT_DB_PATH, STARTER_FOLDERS, load_config
from refvault.db import list_documents, open_db, search_documents
from refvault.indexer import (
    INDEX_FILENAME,
    LEGACY_README_FILENAME,
    README_FILENAME,
    index_vault,
    init_vault,
)
from refvault.parsers import (
    extract_inline_tags,
    parse_frontmatter,
    parse_markdown,
    parse_plain_text,
)


def _build_sample_pdf(text: str, title: str | None = None) -> bytes:
    """Create a valid minimal single-page PDF 1.4 document with searchable text."""
    escaped_text = text.replace("\\", "\\\\").replace("(", "\\(").replace(")", "\\)")
    stream_body = f"BT /F1 12 Tf 72 720 Td ({escaped_text}) Tj ET\n".encode("latin-1")

    objects: list[bytes] = [
        b"1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n",
        b"2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n",
        (
            b"3 0 obj\n"
            b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] "
            b"/Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>\n"
            b"endobj\n"
        ),
        b"4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n",
        (
            f"5 0 obj\n<< /Length {len(stream_body)} >>\nstream\n".encode("latin-1")
            + stream_body
            + b"endstream\nendobj\n"
        ),
    ]

    info_ref = ""
    if title:
        escaped_title = title.replace("\\", "\\\\").replace("(", "\\(").replace(")", "\\)")
        objects.append(f"6 0 obj\n<< /Title ({escaped_title}) >>\nendobj\n".encode("latin-1"))
        info_ref = " /Info 6 0 R"

    buf = bytearray(b"%PDF-1.4\n")
    offsets: list[int] = [0]
    for obj in objects:
        offsets.append(len(buf))
        buf.extend(obj)

    xref_offset = len(buf)
    buf.extend(f"xref\n0 {len(offsets)}\n".encode("latin-1"))
    buf.extend(b"0000000000 65535 f \n")
    for offset in offsets[1:]:
        buf.extend(f"{offset:010d} 00000 n \n".encode("latin-1"))

    trailer = (
        f"trailer\n<< /Size {len(offsets)} /Root 1 0 R{info_ref} >>\n"
        f"startxref\n{xref_offset}\n%%EOF\n"
    ).encode("latin-1")
    buf.extend(trailer)
    return bytes(buf)


class TestPlainTextAndLegacyParsers(unittest.TestCase):
    def test_extract_inline_tags_rules_and_dedupe(self) -> None:
        text = (
            "#Home boiler notes (#boiler-service) [#UK_2026]\n"
            "Ignore pure numbers #123 and #4567.\n"
            "Ignore URL fragment https://example.com/manual#section-2 and foo#bar.\n"
            "Ignore Markdown # Heading and ##sub.\n"
            "Duplicate #HOME #Boiler-Service #maintenance\n"
        )
        self.assertEqual(
            extract_inline_tags(text),
            ("Home", "boiler-service", "UK_2026", "maintenance"),
        )

    def test_parse_plain_text_strips_bom_control_and_prefers_prose_summary(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            note = Path(tmp) / "Boiler Manual Notes.txt"
            note.write_bytes(
                "\ufeff#home #boiler\n\n\x00Service interval: every October.\x07\nCheck 1.5 bar.\n".encode(
                    "utf-8"
                )
            )
            parsed = parse_plain_text(note, "2026-12-29")
            self.assertEqual(parsed.title, "Boiler Manual Notes")
            self.assertEqual(parsed.tags, ("home", "boiler"))
            self.assertEqual(parsed.updated, "2026-12-29")
            self.assertEqual(parsed.summary, "Service interval: every October.")
            self.assertEqual(parsed.fmt, ".txt")
            self.assertNotIn("\ufeff", parsed.body)
            self.assertNotIn("\x00", parsed.body)

            # Fallback to first non-empty line if file contains only #tags
            tag_only = Path(tmp) / "Tags Only.txt"
            tag_only.write_text("#quick #capture\n", encoding="utf-8")
            parsed_tags = parse_plain_text(tag_only, "2026-12-29")
            self.assertEqual(parsed_tags.tags, ("quick", "capture"))
            self.assertEqual(parsed_tags.summary, "#quick #capture")

    def test_legacy_markdown_frontmatter_and_inline_tag_fallback(self) -> None:
        md = (
            "---\n"
            "title: Boiler Manual Notes\n"
            "tags: [home, boiler, maintenance]\n"
            "updated: 2026-12-29\n"
            "summary: Service interval, reset steps, and engineer contact.\n"
            "---\n"
            "\n"
            "# Boiler\n"
            "Reset button is behind the lower panel.\n"
        )
        meta, body = parse_frontmatter(md)
        self.assertEqual(meta["title"], "Boiler Manual Notes")
        self.assertEqual(meta["tags"], ["home", "boiler", "maintenance"])
        self.assertEqual(meta["updated"], "2026-12-29")
        self.assertIn("Reset button", body)

        with tempfile.TemporaryDirectory() as tmp:
            legacy_no_fm_tags = Path(tmp) / "Legacy Inline.md"
            legacy_no_fm_tags.write_text(
                "# Legacy Note\n\nStill works with #legacy #compat inline tags.\n",
                encoding="utf-8",
            )
            parsed = parse_markdown(legacy_no_fm_tags, "2026-12-29")
            self.assertEqual(parsed.title, "Legacy Note")
            self.assertEqual(parsed.tags, ("legacy", "compat"))

    def test_multiline_list_tags(self) -> None:
        md = (
            "---\n"
            "title: Tax Notes\n"
            "tags:\n"
            "  - taxes\n"
            "  - uk\n"
            "---\n"
            "Self assessment deadline is 31 January.\n"
        )
        meta, body = parse_frontmatter(md)
        self.assertEqual(meta["tags"], ["taxes", "uk"])
        self.assertIn("31 January", body)


class TestReferenceVaultPhase1(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.root = Path(self._tmp.name)
        self.vault_dir = self.root / "Reference Vault"
        self.state_dir = self.root / "local_state"
        self.db_path = self.state_dir / "index.db"
        self.config_path = self.root / "config" / "config.toml"

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def _populate_sample_vault(self) -> None:
        init_vault(self.vault_dir, self.db_path, config_path=self.config_path)

        # Sample .txt #1: headerless plain text with inline #tags
        (self.vault_dir / "Home" / "Boiler Manual Notes.txt").write_text(
            "Service interval, reset steps, and engineer contact.\n\n"
            "Annual inspection every October. Hold the reset dial for 5 seconds if pressure drops.\n\n"
            "#home #boiler #maintenance\n",
            encoding="utf-8",
        )

        # Sample .txt #2: plain text without tags
        (self.vault_dir / "Travel" / "Eurostar Packing Checklist.txt").write_text(
            "Remember UK-to-EU plug adapter, boarding pass, and refillable water bottle.\n",
            encoding="utf-8",
        )

        # Sample legacy .md #3: backward-compatible read/index with pipe escaping
        (self.vault_dir / "Taxes" / "HMRC Deadlines.md").write_text(
            "---\n"
            "title: HMRC | Key Dates\n"
            "tags: [taxes, hmrc]\n"
            "updated: 2026-12-20\n"
            "summary: Paper | Online filing reminders for UK tax year.\n"
            "---\n\n"
            "Keep P60 and dividend vouchers together.\n",
            encoding="utf-8",
        )

        # Sample PDF #1: real single-page PDF with searchable body text
        pdf_bytes = _build_sample_pdf(
            "Worcester Bosch Greenstar 4000 warranty certificate serial WB992814 valid through 2031.",
            title="Worcester Bosch Warranty",
        )
        (self.vault_dir / "Home" / "Boiler Warranty 2026.pdf").write_bytes(pdf_bytes)

        # Hidden file that must be ignored
        (self.vault_dir / ".DS_Store").write_bytes(b"ignored")

    def test_init_creates_structure_readme_txt_db_and_config(self) -> None:
        result = init_vault(self.vault_dir, self.db_path, config_path=self.config_path)

        self.assertEqual(result.created_folders, STARTER_FOLDERS)
        for folder in STARTER_FOLDERS:
            self.assertTrue((self.vault_dir / folder).is_dir())
        readme_path = self.vault_dir / README_FILENAME
        self.assertEqual(README_FILENAME, "README.txt")
        self.assertTrue(readme_path.is_file())
        readme_text = readme_path.read_text(encoding="utf-8")
        self.assertFalse(readme_text.startswith("---"))
        self.assertIn("#guide", readme_text)
        self.assertIn("#setup", readme_text)

        self.assertTrue((self.vault_dir / INDEX_FILENAME).is_file())
        self.assertTrue(self.db_path.is_file())
        self.assertEqual(result.warnings, ())

        # SQLite index lives outside the vault directory
        self.assertFalse(str(self.db_path).startswith(str(self.vault_dir)))

        loaded = load_config(self.config_path)
        self.assertIsNotNone(loaded)
        assert loaded is not None
        self.assertEqual(loaded.vault_path, self.vault_dir.resolve())
        self.assertEqual(loaded.db_path, self.db_path.resolve())

    def test_init_skips_readme_txt_if_legacy_readme_md_exists(self) -> None:
        self.vault_dir.mkdir(parents=True)
        (self.vault_dir / LEGACY_README_FILENAME).write_text("# Legacy README\n", encoding="utf-8")
        result = init_vault(self.vault_dir, self.db_path, write_config=False)
        self.assertFalse(result.created_readme)
        self.assertFalse((self.vault_dir / README_FILENAME).exists())

    def test_default_db_path_location(self) -> None:
        self.assertEqual(
            DEFAULT_DB_PATH,
            Path.home() / ".local" / "share" / "refvault" / "index.db",
        )

    def test_index_txt_legacy_md_and_pdf_with_fts5_search(self) -> None:
        self._populate_sample_vault()

        stats = index_vault(self.vault_dir, self.db_path)
        # README.txt was indexed during init; 2 new .txt + 1 legacy .md + 1 new .pdf added now
        self.assertEqual(stats.added, 4)
        self.assertEqual(stats.updated, 0)
        self.assertEqual(stats.removed, 0)
        self.assertEqual(stats.skipped, 1)
        self.assertEqual(stats.total, 5)
        self.assertTrue(stats.index_written)
        self.assertEqual(stats.warnings, ())

        conn = open_db(self.db_path)
        try:
            # Verify FTS5 hits plain-text .txt body
            txt_hits = search_documents(conn, "pressure")
            self.assertEqual(len(txt_hits), 1)
            self.assertEqual(txt_hits[0].title, "Boiler Manual Notes")
            self.assertEqual(txt_hits[0].folder, "Home")
            self.assertEqual(txt_hits[0].fmt, ".txt")

            # Verify FTS5 hits extracted PDF text
            pdf_hits = search_documents(conn, "WB992814")
            self.assertEqual(len(pdf_hits), 1)
            self.assertEqual(pdf_hits[0].title, "Worcester Bosch Warranty")
            self.assertEqual(pdf_hits[0].fmt, ".pdf")
            self.assertEqual(pdf_hits[0].rel_path, "Home/Boiler Warranty 2026.pdf")

            # Verify inline #tag & folder filtering on .txt note
            tag_hits = search_documents(conn, "boiler", folder="Home", tag="maintenance")
            self.assertEqual(len(tag_hits), 1)
            self.assertEqual(tag_hits[0].rel_path, "Home/Boiler Manual Notes.txt")

            # Verify _index.md itself is never self-indexed
            all_docs = list_documents(conn)
            self.assertNotIn(INDEX_FILENAME, {doc.rel_path for doc in all_docs})
        finally:
            conn.close()

        # Verify generated root _index.md table format and escaping
        index_text = (self.vault_dir / INDEX_FILENAME).read_text(encoding="utf-8")
        self.assertIn("| Title | Folder | Tags | Format | Updated | Summary |", index_text)
        self.assertIn("Boiler Manual Notes", index_text)
        self.assertIn("#home #boiler #maintenance", index_text)
        self.assertIn(".txt", index_text)
        self.assertIn("Worcester Bosch Warranty", index_text)
        self.assertIn(".pdf", index_text)
        self.assertIn("HMRC \\| Key Dates", index_text)
        self.assertIn("Paper \\| Online filing reminders", index_text)

    def test_incremental_indexing_skips_unchanged_and_fast(self) -> None:
        self._populate_sample_vault()
        first = index_vault(self.vault_dir, self.db_path)
        self.assertGreater(first.added, 0)

        index_path = self.vault_dir / INDEX_FILENAME
        index_mtime_before = index_path.stat().st_mtime_ns

        # Second run must skip every unchanged file without invoking parse_file
        with mock.patch("refvault.indexer.parse_file", side_effect=AssertionError("Should not re-parse")):
            second = index_vault(self.vault_dir, self.db_path)

        self.assertEqual(second.added, 0)
        self.assertEqual(second.updated, 0)
        self.assertEqual(second.removed, 0)
        self.assertEqual(second.skipped, 5)
        self.assertFalse(second.index_written)
        self.assertEqual(index_path.stat().st_mtime_ns, index_mtime_before)
        self.assertLess(second.elapsed_ms, 100.0)

    def test_incremental_update_and_delete(self) -> None:
        self._populate_sample_vault()
        index_vault(self.vault_dir, self.db_path)

        # Modify one .txt file (bump size & mtime)
        boiler_note = self.vault_dir / "Home" / "Boiler Manual Notes.txt"
        boiler_note.write_text(
            boiler_note.read_text(encoding="utf-8") + "\nNew engineer phone: 020 7946 0011.\n",
            encoding="utf-8",
        )
        stat = boiler_note.stat()
        os.utime(boiler_note, ns=(stat.st_atime_ns, stat.st_mtime_ns + 5_000_000_000))

        # Delete another .txt file
        travel_note = self.vault_dir / "Travel" / "Eurostar Packing Checklist.txt"
        travel_note.unlink()

        stats = index_vault(self.vault_dir, self.db_path)
        self.assertEqual(stats.added, 0)
        self.assertEqual(stats.updated, 1)
        self.assertEqual(stats.removed, 1)
        self.assertEqual(stats.skipped, 3)
        self.assertTrue(stats.index_written)

        conn = open_db(self.db_path)
        try:
            self.assertEqual(len(search_documents(conn, "7946")), 1)
            self.assertEqual(len(search_documents(conn, "Eurostar")), 0)
        finally:
            conn.close()

        index_text = (self.vault_dir / INDEX_FILENAME).read_text(encoding="utf-8")
        self.assertNotIn("Eurostar Packing Checklist", index_text)

    def test_corrupted_pdf_handled_gracefully(self) -> None:
        init_vault(self.vault_dir, self.db_path, config_path=self.config_path)
        (self.vault_dir / "Taxes" / "Broken Receipt.pdf").write_bytes(b"%PDF-1.4 corrupted data")

        stats = index_vault(self.vault_dir, self.db_path)
        self.assertEqual(stats.added, 1)
        self.assertEqual(len(stats.warnings), 1)
        self.assertIn("Broken Receipt.pdf", stats.warnings[0])

        index_text = (self.vault_dir / INDEX_FILENAME).read_text(encoding="utf-8")
        self.assertIn("Broken Receipt", index_text)

    def test_warns_if_db_placed_inside_vault(self) -> None:
        bad_db = self.vault_dir / "index.db"
        result = init_vault(self.vault_dir, bad_db, write_config=False)
        self.assertTrue(any("inside the vault" in w for w in result.warnings))

    def test_cli_init_and_index_end_to_end(self) -> None:
        stdout = io.StringIO()
        stderr = io.StringIO()
        with redirect_stdout(stdout), redirect_stderr(stderr):
            rc_init = main(
                [
                    "init",
                    "--vault",
                    str(self.vault_dir),
                    "--db",
                    str(self.db_path),
                    "--config",
                    str(self.config_path),
                ]
            )
        self.assertEqual(rc_init, 0)
        self.assertIn("Initialized Reference Vault", stdout.getvalue())

        (self.vault_dir / "Personal IDs" / "Local Library Card.txt").write_text(
            "Card ID: LIB-4242\n#membership\n",
            encoding="utf-8",
        )

        stdout = io.StringIO()
        stderr = io.StringIO()
        with redirect_stdout(stdout), redirect_stderr(stderr):
            rc_index_1 = main(["index", "--config", str(self.config_path)])
        self.assertEqual(rc_index_1, 0)
        self.assertIn("added=1", stdout.getvalue())

        stdout = io.StringIO()
        with redirect_stdout(stdout), redirect_stderr(stderr):
            rc_index_2 = main(["index", "--config", str(self.config_path)])
        self.assertEqual(rc_index_2, 0)
        self.assertIn("added=0", stdout.getvalue())
        self.assertIn("_index.md unchanged", stdout.getvalue())


if __name__ == "__main__":
    unittest.main()
