"""Adversarial robustness test suite for Reference Vault Phase 1 core.

Probes `refvault.indexer`, `refvault.db`, `refvault.parsers`, and `refvault.config`
for real-world filesystem, encoding, symlink, sync-noise, incremental-fingerprint,
and query edge cases.
"""

from __future__ import annotations

import io
import os
import re
import tempfile
import unittest
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path
from unittest import mock

from refvault.cli import main
from refvault.config import VaultConfig, load_config, save_config
from refvault.db import list_documents, open_db, search_documents
from refvault.indexer import INDEX_FILENAME, index_vault, init_vault
from refvault.parsers import parse_frontmatter, parse_markdown


def _count_unescaped_pipes(line: str) -> int:
    """Count Markdown table pipe delimiters that are not escaped with a backslash."""
    return len(re.findall(r"(?<!\\)\|", line))


class TestRobustnessCore(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.root = Path(self._tmp.name)
        self.vault_dir = self.root / "Reference Vault"
        self.db_path = self.root / "state" / "index.db"
        self.config_path = self.root / "config" / "config.toml"
        init_vault(self.vault_dir, self.db_path, config_path=self.config_path)

    def tearDown(self) -> None:
        self._tmp.cleanup()

    # ------------------------------------------------------------------
    # 1. Unicode / non-Latin / punctuation filenames, content & config
    # ------------------------------------------------------------------
    def test_unicode_non_latin_emoji_quotes_and_pipes(self) -> None:
        # Devanagari filename & content
        devanagari_note = self.vault_dir / "Personal IDs" / "नमस्ते.md"
        devanagari_note.write_text(
            "---\n"
            "title: नमस्ते नोट\n"
            "tags: [हिन्दी, परिचय]\n"
            "updated: 2026-12-29\n"
            "summary: देवनागरी परीक्षण सारांश।\n"
            "---\n\n"
            "यह एक हिंदी संदर्भ दस्तावेज़ है जिसमें नमस्ते लिखा है।\n",
            encoding="utf-8",
        )

        # Accented Latin filename & content
        accented_note = self.vault_dir / "Travel" / "Café Résumé.md"
        accented_note.write_text(
            "---\n"
            "title: Café Résumé\n"
            "tags: [café, voyage]\n"
            "updated: 2026-12-29\n"
            "summary: Crème brûlée spots near Montmartre.\n"
            "---\n\n"
            "Favorite café serves espresso and naïve pastries.\n",
            encoding="utf-8",
        )

        # Emoji, spaces, single & double quotes in filename
        quoted_note = self.vault_dir / "Home" / 'O\'Brien "Master" 🚀 Notes.md'
        quoted_note.write_text(
            "# O'Brien \"Master\" 🚀 Notes\n\n"
            "Launch checklist with emoji 🔑 and quotes.\n",
            encoding="utf-8",
        )

        # Pipes in BOTH folder name and filename
        pipe_folder = self.vault_dir / "Work | Personal"
        pipe_folder.mkdir(parents=True, exist_ok=True)
        pipe_note = pipe_folder / "Plan A | Plan B.md"
        pipe_note.write_text(
            "---\n"
            "title: Plan A | Plan B\n"
            "tags: [ops|home]\n"
            "updated: 2026-12-29\n"
            "summary: Option 1 | Option 2 comparison.\n"
            "---\n\n"
            "Compare fallback routes.\n",
            encoding="utf-8",
        )

        stats = index_vault(self.vault_dir, self.db_path)
        self.assertEqual(stats.added, 4)
        self.assertEqual(stats.warnings, ())

        conn = open_db(self.db_path)
        try:
            # Devanagari FTS5 search
            hi_hits = search_documents(conn, "नमस्ते")
            self.assertEqual(len(hi_hits), 1)
            self.assertEqual(hi_hits[0].rel_path, "Personal IDs/नमस्ते.md")

            # Accented & diacritic-folded FTS5 search (unicode61 remove_diacritics 2)
            cafe_ascii = search_documents(conn, "cafe")
            self.assertEqual(len(cafe_ascii), 1)
            self.assertEqual(cafe_ascii[0].rel_path, "Travel/Café Résumé.md")

            cafe_accented = search_documents(conn, "Café")
            self.assertEqual(len(cafe_accented), 1)

            # Emoji & quotes note searchable
            emoji_hits = search_documents(conn, "Launch")
            self.assertEqual(len(emoji_hits), 1)
            self.assertEqual(emoji_hits[0].rel_path, 'Home/O\'Brien "Master" 🚀 Notes.md')

            # Pipe folder & filename indexed cleanly
            pipe_hits = search_documents(conn, "fallback")
            self.assertEqual(len(pipe_hits), 1)
            self.assertEqual(pipe_hits[0].folder, "Work | Personal")
            self.assertEqual(pipe_hits[0].rel_path, "Work | Personal/Plan A | Plan B.md")
        finally:
            conn.close()

        # Every data row in _index.md must have exactly 7 unescaped pipe delimiters (6 columns)
        index_text = (self.vault_dir / INDEX_FILENAME).read_text(encoding="utf-8")
        table_lines = [line for line in index_text.splitlines() if line.startswith("|")]
        self.assertGreaterEqual(len(table_lines), 6)  # header + separator + >=4 rows
        for row_line in table_lines:
            self.assertEqual(
                _count_unescaped_pipes(row_line),
                7,
                f"Broken Markdown table row (unescaped pipe): {row_line!r}",
            )
        self.assertIn(r"Work \| Personal", index_text)
        self.assertIn(r"Plan A \| Plan B", index_text)

    def test_config_round_trip_with_unicode_spaces_and_quotes(self) -> None:
        tricky_vault = self.root / 'Café "Vault" नमस्ते'
        tricky_vault.mkdir(parents=True, exist_ok=True)
        cfg_file = self.root / "tricky_config.toml"
        save_config(VaultConfig(vault_path=tricky_vault, db_path=self.db_path), cfg_file)
        loaded = load_config(cfg_file)
        self.assertIsNotNone(loaded)
        assert loaded is not None
        self.assertEqual(loaded.vault_path, tricky_vault.resolve())
        self.assertEqual(loaded.db_path, self.db_path.resolve())

    # ------------------------------------------------------------------
    # 2. Symlink loops & broken symlinks
    # ------------------------------------------------------------------
    def test_symlink_loop_and_broken_symlinks_do_not_hang_or_crash(self) -> None:
        dir_a = self.vault_dir / "Home" / "dir_a"
        dir_a.mkdir(parents=True, exist_ok=True)
        good_note = dir_a / "Real Note.md"
        good_note.write_text("# Real Note\n\nValid content inside dir_a.\n", encoding="utf-8")

        # Directory symlink loops (direct self-loop and nested parent-loop)
        os.symlink(dir_a, dir_a / "loop")
        sub = dir_a / "sub"
        sub.mkdir()
        os.symlink(dir_a, sub / "up_loop")

        # Broken symlinks pointing to nonexistent targets
        os.symlink(self.root / "does_not_exist.md", dir_a / "broken_note.md")
        os.symlink(self.root / "does_not_exist.pdf", dir_a / "broken_doc.pdf")

        # Self-referential file symlink loop (ELOOP on stat)
        self_loop = dir_a / "self_loop.md"
        os.symlink(self_loop, self_loop)

        stats = index_vault(self.vault_dir, self.db_path)

        # Must finish cleanly, index Real Note, and report warnings for unstat-able symlinks
        self.assertEqual(stats.added, 1)
        self.assertGreaterEqual(len(stats.warnings), 3)
        self.assertTrue(any("broken_note.md" in w for w in stats.warnings))
        self.assertTrue(any("broken_doc.pdf" in w for w in stats.warnings))
        self.assertTrue(any("self_loop.md" in w for w in stats.warnings))

        conn = open_db(self.db_path)
        try:
            hits = search_documents(conn, "Valid")
            self.assertEqual(len(hits), 1)
            self.assertEqual(hits[0].rel_path, "Home/dir_a/Real Note.md")
        finally:
            conn.close()

    # ------------------------------------------------------------------
    # 3. Google Drive & OS sync noise files
    # ------------------------------------------------------------------
    def test_google_drive_and_os_noise_files_ignored(self) -> None:
        # Root and nested noise files
        (self.vault_dir / ".tmp.drivedownload").write_text("partial", encoding="utf-8")
        (self.vault_dir / "Home" / "foo.tmp").write_text("temp", encoding="utf-8")
        (self.vault_dir / "Home" / "Draft.tmp.md").write_text("# Temp MD", encoding="utf-8")
        (self.vault_dir / "Home" / "Scan.tmp.pdf").write_bytes(b"%PDF-1.4")
        (self.vault_dir / "Icon\r").write_bytes(b"macos icon")
        (self.vault_dir / ".DS_Store").write_bytes(b"dsstore")
        (self.vault_dir / "desktop.ini").write_text("[.ShellClassInfo]", encoding="utf-8")
        (self.vault_dir / "Thumbs.db").write_bytes(b"thumbs")

        # Hidden Google Drive download folder containing a supported extension
        drive_tmp_dir = self.vault_dir / "Travel" / ".tmp.drivedownload"
        drive_tmp_dir.mkdir(parents=True, exist_ok=True)
        (drive_tmp_dir / "InProgress.md").write_text("# Should be ignored", encoding="utf-8")

        # Hidden .obsidian folder
        obsidian_dir = self.vault_dir / ".obsidian"
        obsidian_dir.mkdir(parents=True, exist_ok=True)
        (obsidian_dir / "workspace.json").write_text('{"main": {}}', encoding="utf-8")
        (obsidian_dir / "template.md").write_text("# Obsidian Internal", encoding="utf-8")

        # One real note to verify normal indexing still runs
        (self.vault_dir / "Home" / "Keep Me.txt").write_text("Real note.\n#keep\n", encoding="utf-8")

        stats = index_vault(self.vault_dir, self.db_path)
        self.assertEqual(stats.added, 1)
        self.assertEqual(stats.warnings, ())

        conn = open_db(self.db_path)
        try:
            paths = {doc.rel_path for doc in list_documents(conn)}
            self.assertEqual(paths, {"README.txt", "Home/Keep Me.txt"})
        finally:
            conn.close()

    # ------------------------------------------------------------------
    # 4. Zero-byte, binary garbage, BOM, unclosed frontmatter, colons
    # ------------------------------------------------------------------
    def test_zero_byte_txt_md_and_pdf(self) -> None:
        (self.vault_dir / "Home" / "Empty Text.txt").write_bytes(b"")
        (self.vault_dir / "Home" / "Empty Note.md").write_bytes(b"")
        (self.vault_dir / "Taxes" / "Empty Receipt.pdf").write_bytes(b"")

        stats = index_vault(self.vault_dir, self.db_path)
        self.assertEqual(stats.added, 3)
        self.assertEqual(len(stats.warnings), 1)
        self.assertIn("Empty Receipt.pdf", stats.warnings[0])

        conn = open_db(self.db_path)
        try:
            docs = {d.rel_path: d for d in list_documents(conn)}
            self.assertIn("Home/Empty Text.txt", docs)
            self.assertEqual(docs["Home/Empty Text.txt"].title, "Empty Text")
            self.assertEqual(docs["Home/Empty Text.txt"].summary, "")

            self.assertIn("Home/Empty Note.md", docs)
            self.assertEqual(docs["Home/Empty Note.md"].title, "Empty Note")
            self.assertEqual(docs["Home/Empty Note.md"].summary, "")

            self.assertIn("Taxes/Empty Receipt.pdf", docs)
            self.assertEqual(docs["Taxes/Empty Receipt.pdf"].title, "Empty Receipt")
            self.assertEqual(docs["Taxes/Empty Receipt.pdf"].summary, "(PDF could not be read)")
        finally:
            conn.close()

    def test_binary_garbage_in_text_and_markdown_files(self) -> None:
        garbage_txt = self.vault_dir / "Home" / "Corrupt Text.txt"
        garbage_txt.write_bytes(b"\x00\xff\xfe\x80\x81\x01\x02not valid utf8\x00\x99\xaa")
        garbage_md = self.vault_dir / "Home" / "Corrupt Note.md"
        garbage_md.write_bytes(b"\x00\xff\xfe\x80\x81\x01\x02not valid utf8\x00\x99\xaa")

        stats = index_vault(self.vault_dir, self.db_path)
        self.assertEqual(stats.added, 2)

        conn = open_db(self.db_path)
        try:
            docs = {d.rel_path: d for d in list_documents(conn)}
            self.assertIn("Home/Corrupt Text.txt", docs)
            self.assertEqual(docs["Home/Corrupt Text.txt"].title, "Corrupt Text")
            self.assertIn("Home/Corrupt Note.md", docs)
            self.assertEqual(docs["Home/Corrupt Note.md"].title, "Corrupt Note")
        finally:
            conn.close()

        # _index.md must remain valid UTF-8 text without embedded NUL bytes
        index_text = (self.vault_dir / INDEX_FILENAME).read_text(encoding="utf-8")
        self.assertIn("Corrupt Text", index_text)
        self.assertIn("Corrupt Note", index_text)
        self.assertNotIn(
            "\x00",
            index_text,
            "BUG: Raw NUL bytes from binary garbage leaked into _index.md",
        )

    def test_utf8_bom_with_and_without_frontmatter(self) -> None:
        bom_fm = self.vault_dir / "Home" / "BOM Frontmatter.md"
        bom_fm.write_bytes(
            (
                "\ufeff---\n"
                "title: BOM Title\n"
                "tags: [bom, utf8]\n"
                "updated: 2026-12-29\n"
                "summary: File saved by Windows Notepad with BOM.\n"
                "---\n\n"
                "Body after BOM frontmatter.\n"
            ).encode("utf-8")
        )

        bom_heading = self.vault_dir / "Home" / "BOM Heading.md"
        bom_heading.write_bytes("\ufeff# Heading After BOM\n\nBody text.\n".encode("utf-8"))

        parsed_fm = parse_markdown(bom_fm, "2026-12-29")
        self.assertEqual(parsed_fm.title, "BOM Title")
        self.assertEqual(parsed_fm.tags, ("bom", "utf8"))
        self.assertFalse(parsed_fm.body.startswith("\ufeff"))

        parsed_heading = parse_markdown(bom_heading, "2026-12-29")
        self.assertEqual(parsed_heading.title, "Heading After BOM")
        self.assertFalse(parsed_heading.title.startswith("\ufeff"))

    def test_unclosed_yaml_frontmatter(self) -> None:
        unclosed = self.vault_dir / "Home" / "Unclosed.md"
        unclosed.write_text(
            "---\n"
            "title: Missing Closing Fence\n"
            "tags: [broken]\n\n"
            "# Fallback Heading\n"
            "Important body line that must remain searchable.\n",
            encoding="utf-8",
        )

        meta, body = parse_frontmatter(unclosed.read_text(encoding="utf-8"))
        self.assertEqual(meta, {})
        self.assertIn("Important body line", body)

        stats = index_vault(self.vault_dir, self.db_path)
        self.assertEqual(stats.added, 1)

        conn = open_db(self.db_path)
        try:
            hits = search_documents(conn, "searchable")
            self.assertEqual(len(hits), 1)
            self.assertEqual(hits[0].title, "Fallback Heading")
        finally:
            conn.close()

    def test_colons_inside_frontmatter_titles_and_summaries(self) -> None:
        note = self.vault_dir / "Home" / "Colons.md"
        note.write_text(
            "---\n"
            "title: Boiler: Reset & Service: 2026\n"
            "tags: [home, boiler]\n"
            "updated: 2026-12-29\n"
            'summary: "Portal: https://example.com:8443/docs — step 1: check gauge"\n'
            "---\n\n"
            "Details inside note.\n",
            encoding="utf-8",
        )

        parsed = parse_markdown(note, "2026-12-29")
        self.assertEqual(parsed.title, "Boiler: Reset & Service: 2026")
        self.assertEqual(
            parsed.summary,
            "Portal: https://example.com:8443/docs — step 1: check gauge",
        )

    # ------------------------------------------------------------------
    # 5. Incremental fingerprint precision & --force
    # ------------------------------------------------------------------
    def test_fingerprint_same_size_changed_mtime_reindexes(self) -> None:
        note = self.vault_dir / "Home" / "Fingerprint.md"
        note.write_text("# Fingerprint\n\nToken: ALPHA111\n", encoding="utf-8")
        index_vault(self.vault_dir, self.db_path)

        orig_stat = note.stat()
        # Write exact same byte length with different token and bumped mtime
        note.write_text("# Fingerprint\n\nToken: BRAVO222\n", encoding="utf-8")
        self.assertEqual(note.stat().st_size, orig_stat.st_size)
        os.utime(note, ns=(orig_stat.st_atime_ns, orig_stat.st_mtime_ns + 2_000_000_000))

        stats = index_vault(self.vault_dir, self.db_path)
        self.assertEqual(stats.updated, 1)
        self.assertEqual(stats.added, 0)

        conn = open_db(self.db_path)
        try:
            self.assertEqual(len(search_documents(conn, "BRAVO222")), 1)
            self.assertEqual(len(search_documents(conn, "ALPHA111")), 0)
        finally:
            conn.close()

    def test_fingerprint_same_mtime_changed_size_reindexes(self) -> None:
        note = self.vault_dir / "Home" / "SameMtime.md"
        note.write_text("# SameMtime\n\nShort token SHORT1.\n", encoding="utf-8")
        index_vault(self.vault_dir, self.db_path)

        orig_stat = note.stat()
        # Change size while restoring exact original mtime_ns
        note.write_text(
            "# SameMtime\n\nLonger content with token EXPANDED999 added.\n",
            encoding="utf-8",
        )
        os.utime(note, ns=(orig_stat.st_atime_ns, orig_stat.st_mtime_ns))
        self.assertEqual(note.stat().st_mtime_ns, orig_stat.st_mtime_ns)
        self.assertNotEqual(note.stat().st_size, orig_stat.st_size)

        stats = index_vault(self.vault_dir, self.db_path)
        self.assertEqual(stats.updated, 1)
        self.assertEqual(stats.added, 0)

        conn = open_db(self.db_path)
        try:
            self.assertEqual(len(search_documents(conn, "EXPANDED999")), 1)
            self.assertEqual(len(search_documents(conn, "SHORT1")), 0)
        finally:
            conn.close()

    def test_force_reindexes_even_when_unchanged(self) -> None:
        note = self.vault_dir / "Home" / "Steady.md"
        note.write_text("# Steady\n\nUnchanged content.\n", encoding="utf-8")
        index_vault(self.vault_dir, self.db_path)

        # Verify API force=True re-parses and rewrites _index.md
        stats = index_vault(self.vault_dir, self.db_path, force=True)
        self.assertEqual(stats.skipped, 0)
        self.assertEqual(stats.updated, 2)  # README.md + Steady.md
        self.assertTrue(stats.index_written)

        # Verify CLI --force flag works end-to-end
        out = io.StringIO()
        err = io.StringIO()
        with redirect_stdout(out), redirect_stderr(err):
            rc = main(["index", "--force", "--config", str(self.config_path)])
        self.assertEqual(rc, 0)
        self.assertIn("updated=2", out.getvalue())
        self.assertIn("skipped=0", out.getvalue())
        self.assertIn("_index.md updated", out.getvalue())

    # ------------------------------------------------------------------
    # 6. Deleting _index.md manually triggers regeneration
    # ------------------------------------------------------------------
    def test_manual_deletion_of_index_md_regenerates_without_note_changes(self) -> None:
        note = self.vault_dir / "Home" / "Regenerate.md"
        note.write_text("# Regenerate\n\nKeep me in the index.\n", encoding="utf-8")
        index_vault(self.vault_dir, self.db_path)

        index_path = self.vault_dir / INDEX_FILENAME
        self.assertTrue(index_path.is_file())
        index_path.unlink()
        self.assertFalse(index_path.exists())

        with mock.patch("refvault.indexer.parse_file", side_effect=AssertionError("Should not re-parse")):
            stats = index_vault(self.vault_dir, self.db_path)

        self.assertEqual(stats.added, 0)
        self.assertEqual(stats.updated, 0)
        self.assertEqual(stats.removed, 0)
        self.assertEqual(stats.skipped, 2)
        self.assertTrue(stats.index_written)
        self.assertTrue(index_path.is_file())
        self.assertIn("Regenerate", index_path.read_text(encoding="utf-8"))

    # ------------------------------------------------------------------
    # 7. Nested folder relative path normalization & folder filtering
    # ------------------------------------------------------------------
    def test_nested_folder_relative_path_normalization(self) -> None:
        nested_dir = self.vault_dir / "Home" / "Appliances"
        nested_dir.mkdir(parents=True, exist_ok=True)
        boiler = nested_dir / "Boiler.md"
        boiler.write_text(
            "---\n"
            "title: Combi Boiler Guide\n"
            "tags: [home, appliances]\n"
            "updated: 2026-12-29\n"
            "summary: Nested appliance manual.\n"
            "---\n\n"
            "Bleed radiators before winter.\n",
            encoding="utf-8",
        )

        stats = index_vault(self.vault_dir, self.db_path)
        self.assertEqual(stats.added, 1)

        conn = open_db(self.db_path)
        try:
            docs = {d.rel_path: d for d in list_documents(conn)}
            self.assertIn("Home/Appliances/Boiler.md", docs)
            self.assertEqual(docs["Home/Appliances/Boiler.md"].folder, "Home/Appliances")

            # Nested folder search (with and without leading/trailing slashes)
            hits = search_documents(conn, "radiators", folder="Home/Appliances")
            self.assertEqual(len(hits), 1)
            self.assertEqual(hits[0].rel_path, "Home/Appliances/Boiler.md")

            hits_slashed = search_documents(conn, "radiators", folder="/Home/Appliances/")
            self.assertEqual(len(hits_slashed), 1)
        finally:
            conn.close()

        index_text = (self.vault_dir / INDEX_FILENAME).read_text(encoding="utf-8")
        self.assertIn("| Combi Boiler Guide | Home/Appliances |", index_text)

    def test_search_root_folder_slash_matches_root_documents(self) -> None:
        """Exposes db.py bug: folder='/' stripped to '' fails to match root docs."""
        conn = open_db(self.db_path)
        try:
            root_hits = search_documents(conn, "Reference", folder="/")
            self.assertGreaterEqual(
                len(root_hits),
                1,
                "BUG in src/refvault/db.py: search_documents(..., folder='/') fails "
                "because folder.strip('/') produces '' instead of '/'",
            )
            self.assertTrue(all(h.folder == "/" for h in root_hits))
        finally:
            conn.close()


if __name__ == "__main__":
    unittest.main()
