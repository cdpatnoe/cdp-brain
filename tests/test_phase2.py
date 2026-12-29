"""Unit tests for Reference Vault Phase 2 (accessible search, capture, and open)."""

from __future__ import annotations

import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from refvault.capture import (
    AddResult,
    add_note,
    open_file,
    resolve_open_target,
    sanitize_filename,
)
from refvault.db import open_db, search_documents
from refvault.indexer import INDEX_FILENAME, README_FILENAME, index_vault, init_vault
from refvault.parsers import parse_plain_text
from refvault.search import find_documents, format_search_results, sanitize_fts_query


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


class TestSanitizeFtsQuery(unittest.TestCase):
    def test_ordinary_terms_and_quoted_phrases(self) -> None:
        self.assertEqual(sanitize_fts_query("boiler"), '"boiler"*')
        self.assertEqual(sanitize_fts_query("boiler reset"), '"boiler"* "reset"*')
        self.assertEqual(sanitize_fts_query('"boiler reset"'), '"boiler reset"')
        self.assertEqual(
            sanitize_fts_query('"boiler reset" maintenance'),
            '"boiler reset" "maintenance"*',
        )
        self.assertEqual(sanitize_fts_query("boil*"), '"boil"*')
        self.assertEqual(sanitize_fts_query("UK-to-EU"), '"UK-to-EU"*')

    def test_unmatched_quotes_and_reserved_operators(self) -> None:
        self.assertEqual(sanitize_fts_query('"boiler reset'), '"boiler"* "reset"*')
        self.assertEqual(sanitize_fts_query('boiler "reset'), '"boiler"* "reset"*')
        self.assertEqual(sanitize_fts_query("AND OR NOT NEAR"), '"AND"* "OR"* "NOT"* "NEAR"*')
        self.assertEqual(sanitize_fts_query("foo:bar"), '"foo:bar"*')

    def test_empty_and_punctuation_only_queries(self) -> None:
        for raw in ("", "   ", '""', '"', "---", "???", ":::", "***", "\x00\x01\t\n"):
            self.assertEqual(sanitize_fts_query(raw), "", msg=f"Failed for {raw!r}")


class TestSearchAndFormatting(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.root = Path(self._tmp.name)
        self.vault_dir = self.root / "Reference Vault"
        self.db_path = self.root / "local_state" / "index.db"
        init_vault(self.vault_dir, self.db_path, write_config=False)

        (self.vault_dir / "Home" / "Boiler Manual Notes.txt").write_text(
            "Service interval, reset steps, and engineer contact.\n\n"
            "Hold the boiler reset button for 5 seconds when pressure drops. "
            "NOT an emergency unless leaking.\n\n"
            "#home #boiler #maintenance\n",
            encoding="utf-8",
        )
        (self.vault_dir / "Travel" / "Eurostar Packing Checklist.txt").write_text(
            "Plug adapter and train essentials.\n\n"
            "Remember UK-to-EU plug adapter, Café reservation, and boarding pass.\n\n"
            "#travel #europe\n",
            encoding="utf-8",
        )
        (self.vault_dir / "Home" / "Boiler Warranty 2026.pdf").write_bytes(
            _build_sample_pdf(
                "Worcester Bosch Greenstar 4000 warranty serial WB992814 valid until 2031.",
                title="Worcester Bosch Warranty",
            )
        )
        index_vault(self.vault_dir, self.db_path)

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def test_fts5_adversarial_queries_never_raise_operational_error(self) -> None:
        adversarial = [
            "UK-to-EU",
            "title:boiler",
            "nonexistent_col:value",
            '"boiler reset',
            'boiler "reset',
            '"',
            '"""',
            "AND",
            "OR",
            "NOT",
            "NEAR",
            "NEAR/3",
            "boiler OR",
            "NOT boiler AND",
            "(boiler)",
            "boiler - reset",
            "C++",
            "100%",
            "boil***",
            "*boil",
            "a^b + c",
            "{title}: boiler",
            "???",
            "---",
            "boiler\x00reset",
            "Café",
        ]
        conn = open_db(self.db_path)
        try:
            for raw in adversarial:
                sanitized = sanitize_fts_query(raw)
                if sanitized:
                    # Must never raise sqlite3.OperationalError directly either.
                    search_documents(conn, sanitized)
                # And `find_documents` must always return a list cleanly.
                hits = find_documents(self.db_path, raw)
                self.assertIsInstance(hits, list, msg=f"Failed for {raw!r}")
        finally:
            conn.close()

    def test_find_documents_matches_phrases_hyphens_and_pdfs(self) -> None:
        phrase_hits = find_documents(self.db_path, '"boiler reset"')
        self.assertEqual(len(phrase_hits), 1)
        self.assertEqual(phrase_hits[0].title, "Boiler Manual Notes")

        # Out-of-order exact phrase should not match.
        self.assertEqual(find_documents(self.db_path, '"reset boiler"'), [])

        # Hyphenated term matches without FTS5 NOT-operator error.
        hyphen_hits = find_documents(self.db_path, "UK-to-EU")
        self.assertEqual(len(hyphen_hits), 1)
        self.assertEqual(hyphen_hits[0].rel_path, "Travel/Eurostar Packing Checklist.txt")

        # Reserved FTS5 keyword searched literally.
        not_hits = find_documents(self.db_path, "NOT emergency")
        self.assertEqual(len(not_hits), 1)
        self.assertEqual(not_hits[0].title, "Boiler Manual Notes")

        # PDF extracted text search.
        pdf_hits = find_documents(self.db_path, "WB992814")
        self.assertEqual(len(pdf_hits), 1)
        self.assertEqual(pdf_hits[0].fmt, ".pdf")

        # Diacritic-insensitive Unicode search.
        cafe_hits = find_documents(self.db_path, "cafe")
        self.assertEqual(len(cafe_hits), 1)
        self.assertEqual(cafe_hits[0].folder, "Travel")

    def test_empty_query_browses_by_folder_and_tag(self) -> None:
        all_hits = find_documents(self.db_path, "")
        self.assertEqual(len(all_hits), 4)  # README.txt + 2 .txt + 1 .pdf

        home_hits = find_documents(self.db_path, "   ", folder="Home/")
        self.assertEqual(len(home_hits), 2)
        self.assertTrue(all(h.folder == "Home" for h in home_hits))

        root_hits = find_documents(self.db_path, "", folder="/")
        self.assertEqual(len(root_hits), 1)
        self.assertEqual(root_hits[0].rel_path, README_FILENAME)

        tag_hits = find_documents(self.db_path, "", tag="#Europe")
        self.assertEqual(len(tag_hits), 1)
        self.assertEqual(tag_hits[0].title, "Eurostar Packing Checklist")

        limited = find_documents(self.db_path, "", limit=2)
        self.assertEqual(len(limited), 2)
        self.assertEqual(find_documents(self.db_path, "", limit=0), [])

    def test_format_search_results_accessible_plain_color_and_json(self) -> None:
        hits = find_documents(self.db_path, "boiler", folder="Home")
        self.assertEqual(len(hits), 2)

        # Default output: screen-reader friendly, no ANSI, no ASCII box drawing.
        default_out = format_search_results(hits, query="boiler")
        self.assertTrue(default_out.startswith('Found 2 matches for "boiler":'))
        self.assertNotIn("\x1b[", default_out)
        for box_char in ("─", "│", "┌", "┐", "└", "┘", "├", "┤", "+---"):
            self.assertNotIn(box_char, default_out)
        for label in ("Path:", "Folder:", "Tags:", "Updated:", "Snippet:"):
            self.assertIn(label, default_out)

        # Singular match summary uses "match" instead of "matches".
        single_hit = find_documents(self.db_path, "Eurostar")
        self.assertEqual(len(single_hit), 1)
        single_out = format_search_results(single_hit, query="Eurostar")
        self.assertTrue(single_out.startswith('Found 1 match for "Eurostar":'))

        # Plain output has explicit Title label and no ANSI even if color=True.
        plain_out = format_search_results(hits, query="boiler", plain=True, color=True)
        self.assertIn("1. Title: ", plain_out)
        self.assertNotIn("\x1b[", plain_out)

        # Optional minimal ANSI bold when explicitly enabled and NO_COLOR unset.
        with mock.patch.dict(os.environ, {}, clear=False):
            os.environ.pop("NO_COLOR", None)
            os.environ["TERM"] = "xterm-256color"
            colored_out = format_search_results(hits, query="boiler", color=True)
            self.assertIn("\x1b[1m", colored_out)

            # `no_color=True` disables ANSI.
            no_color_flag_out = format_search_results(
                hits, query="boiler", color=True, no_color=True
            )
            self.assertNotIn("\x1b[", no_color_flag_out)

        # `NO_COLOR` env var disables ANSI.
        with mock.patch.dict(os.environ, {"NO_COLOR": "1", "TERM": "xterm-256color"}):
            env_no_color_out = format_search_results(hits, query="boiler", color=True)
            self.assertNotIn("\x1b[", env_no_color_out)

        # Empty results summary.
        self.assertEqual(format_search_results([], query="missing"), 'No matches found for "missing".')
        self.assertEqual(format_search_results([]), "No matches found.")

        # Structured JSON output.
        json_out = format_search_results(hits, query="boiler", as_json=True)
        parsed = json.loads(json_out)
        self.assertEqual(parsed["query"], "boiler")
        self.assertEqual(parsed["count"], 2)
        self.assertEqual(len(parsed["results"]), 2)
        first = parsed["results"][0]
        for key in ("title", "path", "folder", "tags", "format", "updated", "summary", "snippet", "rank"):
            self.assertIn(key, first)


class TestSanitizeFilename(unittest.TestCase):
    def test_preserves_unicode_and_strips_unsafe_characters(self) -> None:
        self.assertEqual(sanitize_filename("Boiler Manual Notes"), "Boiler Manual Notes.txt")
        self.assertEqual(sanitize_filename("Boiler Manual Notes.txt"), "Boiler Manual Notes.txt")
        self.assertEqual(sanitize_filename("Café Résumé — 2026"), "Café Résumé — 2026.txt")
        self.assertEqual(sanitize_filename("नमस्ते नोट्स"), "नमस्ते नोट्स.txt")
        self.assertEqual(
            sanitize_filename('HMRC: Tax/Return? 2025*2026|<>'),
            "HMRC Tax Return 2025 2026.txt",
        )
        self.assertEqual(sanitize_filename("Boiler Warranty", suffix=".pdf"), "Boiler Warranty.pdf")
        self.assertEqual(
            sanitize_filename("Boiler Warranty.pdf", suffix=".pdf"),
            "Boiler Warranty.pdf",
        )
        self.assertEqual(sanitize_filename("Legacy Note", suffix=".md"), "Legacy Note.md")

    def test_prevents_traversal_dotfiles_empty_and_reserved(self) -> None:
        for dangerous in ("..", "...", "/", "\\", "   ", "\x00\n\t", ".:*?"):
            result = sanitize_filename(dangerous)
            self.assertEqual(result, "Untitled.txt", msg=f"Failed for {dangerous!r}")

        traversal = sanitize_filename("../../etc/passwd")
        self.assertNotIn("..", traversal)
        self.assertNotIn("/", traversal)
        self.assertNotIn("\\", traversal)
        self.assertTrue(traversal.endswith(".txt"))

        hidden = sanitize_filename(".secret notes")
        self.assertFalse(hidden.startswith("."))
        self.assertEqual(hidden, "secret notes.txt")

        self.assertEqual(sanitize_filename("CON"), "CON_note.txt")
        self.assertEqual(sanitize_filename("nul"), "nul_note.txt")


class TestCaptureAndOpen(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.root = Path(self._tmp.name)
        self.vault_dir = self.root / "Reference Vault"
        self.db_path = self.root / "local_state" / "index.db"
        self.inbox_dir = self.root / "inbox"
        self.inbox_dir.mkdir(parents=True, exist_ok=True)
        init_vault(self.vault_dir, self.db_path, write_config=False)

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def test_add_plain_text_note_writes_headerless_txt_with_inline_tags(self) -> None:
        res = add_note(
            self.vault_dir,
            self.db_path,
            title="Paint Codes: Living Room",
            folder="Home/Decor",
            tags=["#home", "paint", "HOME"],
            summary="[Farrow & Ball] Matte emulsion codes.",
            body="Walls: Cornforth White. Trim: All White. #paint",
        )
        self.assertIsInstance(res, AddResult)
        self.assertEqual(res.action, "created")
        self.assertIsNone(res.attachment_path)
        self.assertEqual(res.primary_path, res.note_path)
        self.assertEqual(res.rel_path, "Home/Decor/Paint Codes Living Room.txt")
        self.assertTrue(res.primary_path.is_file())
        self.assertEqual(res.index_stats.added, 1)

        raw = res.primary_path.read_text(encoding="utf-8")
        # Pure headerless plain text: zero YAML frontmatter and no duplicate #paint tag
        self.assertFalse(raw.startswith("---"))
        self.assertEqual(raw.lower().count("#paint"), 1)
        self.assertIn("#home", raw)

        parsed = parse_plain_text(res.primary_path, "2026-12-29")
        self.assertEqual(parsed.title, "Paint Codes Living Room")
        self.assertEqual(set(parsed.tags), {"home", "paint"})
        self.assertEqual(parsed.summary, "[Farrow & Ball] Matte emulsion codes.")
        self.assertIn("Cornforth White", parsed.body)

        hits = find_documents(self.db_path, "Cornforth")
        self.assertEqual(len(hits), 1)
        self.assertEqual(hits[0].rel_path, res.rel_path)

        index_text = (self.vault_dir / INDEX_FILENAME).read_text(encoding="utf-8")
        self.assertIn("Paint Codes Living Room", index_text)

    def test_add_pdf_copy_and_move_and_companion_txt_note(self) -> None:
        src_pdf = self.inbox_dir / "raw_scan_991.pdf"
        src_pdf.write_bytes(
            _build_sample_pdf(
                "Annual gas safety inspection certificate ref GS77410 passed.",
                title="Gas Safety Certificate",
            )
        )

        # Copy attachment only (no body/tags/summary -> no companion .txt).
        copy_res = add_note(
            self.vault_dir,
            self.db_path,
            title="Gas Safety 2026",
            folder="Home",
            file_path=src_pdf,
            move_file=False,
        )
        self.assertEqual(copy_res.action, "copied")
        self.assertIsNone(copy_res.note_path)
        self.assertEqual(copy_res.rel_path, "Home/Gas Safety 2026.pdf")
        self.assertTrue(src_pdf.is_file())  # original kept
        self.assertTrue(copy_res.primary_path.is_file())
        self.assertEqual(len(find_documents(self.db_path, "GS77410")), 1)

        # Move attachment WITH tags/body -> removes source and writes companion .txt.
        move_src = self.inbox_dir / "accountant_summary.pdf"
        move_src.write_bytes(
            _build_sample_pdf(
                "UK self assessment tax calculation SA302 reference TAX8821.",
                title="SA302 Tax Calculation",
            )
        )
        move_res = add_note(
            self.vault_dir,
            self.db_path,
            title="SA302 2025-26",
            folder="Taxes",
            tags=["taxes", "hmrc"],
            summary="Accountant filing confirmation.",
            body="Filed online before 31 January.",
            file_path=move_src,
            move_file=True,
        )
        self.assertEqual(move_res.action, "moved+note")
        self.assertFalse(move_src.exists())  # original moved
        self.assertIsNotNone(move_res.attachment_path)
        self.assertIsNotNone(move_res.note_path)
        assert move_res.attachment_path is not None
        assert move_res.note_path is not None
        self.assertEqual(move_res.note_path.suffix, ".txt")
        self.assertTrue(move_res.attachment_path.is_file())
        self.assertTrue(move_res.note_path.is_file())
        note_content = move_res.note_path.read_text(encoding="utf-8")
        self.assertFalse(note_content.startswith("---"))
        self.assertIn("Attachment: SA302 2025-26.pdf", note_content)
        self.assertIn("Filed online before 31 January.", note_content)
        self.assertIn("#taxes #hmrc", note_content)

        # Both the PDF text and companion note body are searchable.
        self.assertEqual(len(find_documents(self.db_path, "TAX8821")), 1)
        self.assertEqual(len(find_documents(self.db_path, "31 January", tag="hmrc")), 1)

    def test_add_note_overwrite_guard_and_overwrite_true(self) -> None:
        add_note(
            self.vault_dir,
            self.db_path,
            title="WiFi Details",
            folder="Home",
            body="SSID: GuestNet-Alpha",
        )
        with self.assertRaises(FileExistsError):
            add_note(
                self.vault_dir,
                self.db_path,
                title="WiFi Details",
                folder="Home",
                body="SSID: GuestNet-Bravo",
            )

        updated = add_note(
            self.vault_dir,
            self.db_path,
            title="WiFi Details",
            folder="Home",
            body="SSID: GuestNet-Bravo",
            overwrite=True,
        )
        self.assertEqual(updated.index_stats.updated, 1)
        self.assertEqual(len(find_documents(self.db_path, "GuestNet-Bravo")), 1)
        self.assertEqual(len(find_documents(self.db_path, "GuestNet-Alpha")), 0)

    def test_add_note_rejects_path_traversal_and_invalid_inputs(self) -> None:
        for bad_folder in ("../outside", "Home/../../outside", "/etc", ".hidden", "Home/\x00bad"):
            with self.assertRaises(ValueError, msg=f"Should reject folder={bad_folder!r}"):
                add_note(
                    self.vault_dir,
                    self.db_path,
                    title="Test",
                    folder=bad_folder,
                    body="content",
                )

        # Symlink folder escaping vault must be rejected.
        outside_dir = self.root / "outside_target"
        outside_dir.mkdir()
        escape_link = self.vault_dir / "EscapeFolder"
        escape_link.symlink_to(outside_dir, target_is_directory=True)
        with self.assertRaises(ValueError):
            add_note(
                self.vault_dir,
                self.db_path,
                title="Leak",
                folder="EscapeFolder",
                body="should not write outside",
            )

        with self.assertRaises(ValueError):
            add_note(self.vault_dir, self.db_path, title="   ", folder="Home")

        with self.assertRaises(FileNotFoundError):
            add_note(
                self.vault_dir,
                self.db_path,
                title="Missing PDF",
                folder="Home",
                file_path=self.inbox_dir / "does_not_exist.pdf",
            )

    def test_resolve_open_target_exact_fts_and_traversal_guards(self) -> None:
        added = add_note(
            self.vault_dir,
            self.db_path,
            title="Boiler Engineer Contact",
            folder="Home",
            tags=["boiler"],
            body="Emergency engineer phone 020 7946 0099.",
        )

        # Exact relative path inside vault.
        self.assertEqual(
            resolve_open_target(self.vault_dir, self.db_path, "Home/Boiler Engineer Contact.txt"),
            added.primary_path,
        )
        # Exact absolute path inside vault.
        self.assertEqual(
            resolve_open_target(self.vault_dir, self.db_path, str(added.primary_path)),
            added.primary_path,
        )
        # FTS5 fallback resolves top match.
        self.assertEqual(
            resolve_open_target(self.vault_dir, self.db_path, "7946"),
            added.primary_path,
        )

        # Traversal & external path rejections.
        outside_file = self.root / "secret.txt"
        outside_file.write_text("top secret", encoding="utf-8")
        symlink_escape = self.vault_dir / "Home" / "escape.txt"
        symlink_escape.symlink_to(outside_file)

        for bad_target in (
            "../secret.txt",
            "Home/../../secret.txt",
            str(outside_file),
            "Home/escape.txt",
            "   ",
            "bad\x00path",
        ):
            with self.assertRaises(ValueError, msg=f"Should reject target={bad_target!r}"):
                resolve_open_target(self.vault_dir, self.db_path, bad_target)

        with self.assertRaises(FileNotFoundError):
            resolve_open_target(self.vault_dir, self.db_path, "completely_unmatched_xyz_999")

    def test_open_file_cross_platform_dry_run_and_spawn(self) -> None:
        target = self.vault_dir / README_FILENAME

        with mock.patch("refvault.capture.sys.platform", "darwin"):
            cmd = open_file(target, dry_run=True)
            self.assertEqual(cmd, ["open", str(target.resolve())])
            with mock.patch("refvault.capture.subprocess.Popen") as mock_popen:
                open_file(target, dry_run=False)
                mock_popen.assert_called_once_with(["open", str(target.resolve())], shell=False)

        with mock.patch("refvault.capture.sys.platform", "linux"):
            cmd = open_file(target, dry_run=True)
            self.assertEqual(cmd, ["xdg-open", str(target.resolve())])
            with mock.patch("refvault.capture.subprocess.Popen") as mock_popen:
                open_file(target, dry_run=False)
                mock_popen.assert_called_once_with(["xdg-open", str(target.resolve())], shell=False)

        with mock.patch("refvault.capture.sys.platform", "win32"):
            cmd = open_file(target, dry_run=True)
            self.assertEqual(cmd, ["startfile", str(target.resolve())])
            fake_startfile = mock.Mock()
            with mock.patch.object(os, "startfile", fake_startfile, create=True):
                open_file(target, dry_run=False)
                fake_startfile.assert_called_once_with(str(target.resolve()))

        with self.assertRaises(FileNotFoundError):
            open_file(self.vault_dir / "missing.txt", dry_run=True)


if __name__ == "__main__":
    unittest.main()
