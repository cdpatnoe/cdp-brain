"""Unit tests for Reference Vault Phase 3 (privacy scanner, Notion & Evernote importers)."""

from __future__ import annotations

import base64
import hashlib
import json
import tempfile
import unittest
from pathlib import Path

from refvault.db import open_db, search_documents
from refvault.importers import (
    format_import_report,
    import_enex,
    import_notion,
    strip_notion_uuid,
)
from refvault.indexer import INDEX_FILENAME
from refvault.parsers import parse_plain_text
from refvault.privacy import REDACTED_TOKEN, scan_sensitive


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


# Minimal valid 1x1 PNG bytes
_TINY_PNG = base64.b64decode(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="
)


class TestPrivacyScanner(unittest.TestCase):
    def test_detects_and_redacts_all_sensitive_categories(self) -> None:
        raw_secrets = [
            "QQ 12 34 56 C",
            "AB987654D",
            "12345 67890",
            "534829104",
            "123-45-6789",
            "POL-99887766",
            "4532 1234 5678 9010",
            "GB29 NWBK 6016 1331 9268 19",
            "20-45-67",
            "87654321",
            "hunter2_super_secret",
            "sk_live_987654321abcdef",
        ]
        sample = "\n".join(
            [
                "UK NI number: QQ 12 34 56 C",
                "Partner National Insurance AB987654D",
                "Self assessment UTR: 12345 67890",
                "Passport number: 534829104",
                "US SSN: 123-45-6789",
                "Home insurance Policy number: POL-99887766",
                "Card: 4532 1234 5678 9010",
                "IBAN: GB29 NWBK 6016 1331 9268 19",
                "Bank sort code: 20-45-67 account number: 87654321",
                "password: hunter2_super_secret",
                "api_key = sk_live_987654321abcdef",
            ]
        )

        findings = scan_sensitive(sample)
        rules = {f.rule for f in findings}
        for expected_rule in (
            "uk_ni",
            "uk_utr",
            "passport",
            "us_ssn",
            "policy_number",
            "payment_card",
            "iban",
            "uk_bank_account",
            "secret_credential",
        ):
            self.assertIn(expected_rule, rules, f"Expected rule {expected_rule} to trigger")

        # Verify raw secrets NEVER leak into redacted_excerpt
        all_excerpts = "\n".join(f.redacted_excerpt for f in findings)
        self.assertIn(REDACTED_TOKEN, all_excerpts)
        for secret in raw_secrets:
            self.assertNotIn(
                secret,
                all_excerpts,
                f"Raw secret '{secret}' leaked into redacted_excerpt!",
            )

    def test_filename_detection_uses_line_zero(self) -> None:
        findings = scan_sensitive("Just a note body.", filename="Passport Scan 534829104.pdf")
        self.assertTrue(any(f.rule == "passport" and f.line_number == 0 for f in findings))
        self.assertNotIn("534829104", findings[0].redacted_excerpt)

    def test_no_false_positives_on_normal_reference_notes(self) -> None:
        benign_text = (
            "Service interval, reset steps, and engineer contact.\n\n"
            "Keep highly sensitive government IDs and passwords in a dedicated password manager.\n"
            "Privacy policy updates are posted annually.\n"
            "Annual inspection every October. Hold the reset dial for 5 seconds if pressure drops.\n"
            "Engineer phone: 020 7946 0011. Card ID: LIB-4242.\n\n"
            "#home #boiler #maintenance\n"
        )
        findings = scan_sensitive(benign_text, filename="Boiler Manual Notes.txt")
        self.assertEqual(findings, [])


class TestNotionImporter(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.root = Path(self._tmp.name)
        self.export_dir = self.root / "notion_export"
        self.vault_dir = self.root / "Reference Vault"
        self.db_path = self.root / "local_state" / "index.db"

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def _build_sample_notion_export(self) -> None:
        home_folder = self.export_dir / "Home 11112222333344445555666677778888"
        page_att_dir = home_folder / "Home Maintenance 3a4b5c6d7e8f901234567890abcdef12"
        page_att_dir.mkdir(parents=True)

        # Companion CSV database table for the Home folder
        (self.export_dir / "Home 11112222333344445555666677778888.csv").write_text(
            "Name,Tags,Updated,Summary\n"
            'Home Maintenance,"home, boiler, maintenance","December 29, 2026 10:15 AM",Annual boiler service and filter replacement.\n'
            'Paint Codes,"home, decor",2026-11-05,Living room and hallway paint finishes.\n',
            encoding="utf-8",
        )

        # Sample PDF and PNG attachments inside the page's Notion attachment folder
        pdf_bytes = _build_sample_pdf(
            "Vaillant ecoTEC plus boiler manual reference VAI774411.",
            title="Vaillant Boiler Manual",
        )
        (page_att_dir / "Boiler Manual 99998888777766665555444433332222.pdf").write_bytes(pdf_bytes)
        (page_att_dir / "valve_diagram.png").write_bytes(_TINY_PNG)

        # Note 1: Clean note with UUID suffix, links to PDF/PNG and another UUID-suffixed note
        (home_folder / "Home Maintenance 3a4b5c6d7e8f901234567890abcdef12.md").write_text(
            "# Home Maintenance\n\n"
            "Check **boiler pressure** every autumn.\n\n"
            "Manual: [Boiler PDF](Home%20Maintenance%203a4b5c6d7e8f901234567890abcdef12/Boiler%20Manual%2099998888777766665555444433332222.pdf)\n"
            "Diagram: ![Valve](Home%20Maintenance%203a4b5c6d7e8f901234567890abcdef12/valve_diagram.png)\n"
            "Related: [Paint Codes](Paint%20Codes%20aabbccddeeff00112233445566778899.md)\n",
            encoding="utf-8",
        )

        # Note 2: Another clean note
        (home_folder / "Paint Codes aabbccddeeff00112233445566778899.md").write_text(
            "# Paint Codes\n\nHallway: Farrow & Ball School House White.\n",
            encoding="utf-8",
        )

        # Note 3: Sensitive note (UK NI, UTR, policy number)
        taxes_folder = self.export_dir / "Taxes fedcba0987654321fedcba0987654321"
        taxes_folder.mkdir(parents=True)
        (taxes_folder / "Personal Tax IDs 0123456789abcdef0123456789abcdef.md").write_text(
            "# Personal Tax IDs\n\n"
            "NI number: QQ 12 34 56 C\n"
            "UTR: 12345 67890\n"
            "Policy number: POL-99887766\n",
            encoding="utf-8",
        )

    def test_strip_notion_uuid(self) -> None:
        self.assertEqual(
            strip_notion_uuid("Home Maintenance 3a4b5c6d7e8f901234567890abcdef12"),
            "Home Maintenance",
        )
        self.assertEqual(
            strip_notion_uuid("Tasks_aabbccddeeff00112233445566778899_all"),
            "Tasks",
        )
        self.assertEqual(strip_notion_uuid("Plain Note"), "Plain Note")

    def test_notion_dry_run_default_writes_nothing_and_redacts_secrets(self) -> None:
        self._build_sample_notion_export()

        # Call with default dry_run (must default to True)
        report = import_notion(self.export_dir, self.vault_dir, db_path=self.db_path)

        self.assertTrue(report.dry_run)
        self.assertFalse(report.allow_sensitive)
        self.assertFalse(self.vault_dir.exists())
        self.assertFalse(self.db_path.exists())
        self.assertIsNone(report.index_stats)

        self.assertEqual(report.planned_count, 2)
        self.assertEqual(report.skipped_sensitive_count, 1)
        self.assertEqual(report.attachment_count, 2)

        text_report = format_import_report(report)
        self.assertIn("DRY RUN", text_report)
        self.assertIn("Home/Home Maintenance.txt", text_report)
        self.assertIn("Privacy Warnings", text_report)
        self.assertIn("WOULD SKIP", text_report)
        self.assertIn(REDACTED_TOKEN, text_report)

        # Raw secrets must NOT appear in either text or JSON report
        json_report = format_import_report(report, as_json=True)
        parsed_json = json.loads(json_report)
        self.assertEqual(parsed_json["summary"]["planned"], 2)
        self.assertEqual(parsed_json["summary"]["skipped_sensitive"], 1)

        for secret in ("QQ 12 34 56 C", "12345 67890", "POL-99887766"):
            self.assertNotIn(secret, text_report)
            self.assertNotIn(secret, json_report)

    def test_notion_apply_blocks_sensitive_outputs_headerless_txt_and_indexes(self) -> None:
        self._build_sample_notion_export()

        report = import_notion(
            self.export_dir,
            self.vault_dir,
            db_path=self.db_path,
            dry_run=False,
        )

        self.assertFalse(report.dry_run)
        self.assertEqual(report.imported_count, 2)
        self.assertEqual(report.skipped_sensitive_count, 1)
        self.assertIsNotNone(report.index_stats)

        # Clean UUID-stripped destination .txt paths exist
        maint_note = self.vault_dir / "Home" / "Home Maintenance.txt"
        paint_note = self.vault_dir / "Home" / "Paint Codes.txt"
        boiler_pdf = self.vault_dir / "Home" / "Boiler Manual.pdf"
        valve_png = self.vault_dir / "Home" / "valve_diagram.png"
        self.assertTrue(maint_note.is_file())
        self.assertTrue(paint_note.is_file())
        self.assertTrue(boiler_pdf.is_file())
        self.assertTrue(valve_png.is_file())

        # Sensitive note MUST NOT have been copied
        self.assertFalse((self.vault_dir / "Taxes" / "Personal Tax IDs.txt").exists())

        # Pure headerless plain text: zero YAML frontmatter, plain attachment refs, inline #tags
        raw_maint = maint_note.read_text(encoding="utf-8")
        self.assertFalse(raw_maint.startswith("---"))
        self.assertNotIn("**boiler pressure**", raw_maint)
        self.assertIn("Check boiler pressure every autumn.", raw_maint)
        self.assertIn("Boiler PDF (Boiler Manual.pdf)", raw_maint)
        self.assertIn("Valve (valve_diagram.png)", raw_maint)
        self.assertIn("Paint Codes (Paint Codes.txt)", raw_maint)
        self.assertIn("#home #boiler #maintenance", raw_maint)

        parsed = parse_plain_text(maint_note, "2026-12-29")
        self.assertEqual(parsed.title, "Home Maintenance")
        self.assertEqual(parsed.tags, ("home", "boiler", "maintenance"))

        # FTS5 index was updated and finds both note text and extracted PDF text
        self.assertTrue((self.vault_dir / INDEX_FILENAME).is_file())
        conn = open_db(self.db_path)
        try:
            pdf_hits = search_documents(conn, "VAI774411")
            self.assertEqual(len(pdf_hits), 1)
            self.assertEqual(pdf_hits[0].rel_path, "Home/Boiler Manual.pdf")

            note_hits = search_documents(conn, "Farrow", folder="Home", tag="decor")
            self.assertEqual(len(note_hits), 1)
            self.assertEqual(note_hits[0].rel_path, "Home/Paint Codes.txt")
        finally:
            conn.close()

    def test_notion_collision_handling_and_allow_sensitive_override(self) -> None:
        self._build_sample_notion_export()
        # Pre-populate colliding note in destination vault
        (self.vault_dir / "Home").mkdir(parents=True)
        existing_file = self.vault_dir / "Home" / "Paint Codes.txt"
        existing_file.write_text("Existing Paint Codes\nDo not overwrite!\n", encoding="utf-8")

        report = import_notion(
            self.export_dir,
            self.vault_dir,
            dry_run=False,
            allow_sensitive=True,
        )

        self.assertEqual(report.imported_count, 3)
        self.assertEqual(report.skipped_sensitive_count, 0)
        # Existing file untouched; colliding import saved as Paint Codes-2.txt
        self.assertIn("Do not overwrite!", existing_file.read_text(encoding="utf-8"))
        self.assertTrue((self.vault_dir / "Home" / "Paint Codes-2.txt").is_file())
        # Sensitive note imported when explicitly allowed, and still flagged in report
        self.assertTrue((self.vault_dir / "Taxes" / "Personal Tax IDs.txt").is_file())
        self.assertEqual(len(report.sensitive_items), 1)


class TestEvernoteEnexImporter(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.root = Path(self._tmp.name)
        self.vault_dir = self.root / "Reference Vault"
        self.db_path = self.root / "local_state" / "index.db"

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def _write_sample_enex(self, path: Path) -> None:
        pdf_bytes = _build_sample_pdf(
            "Eurostar e-ticket booking reference EUR-558822 London St Pancras to Paris.",
            title="Eurostar Ticket",
        )
        pdf_b64 = base64.b64encode(pdf_bytes).decode("ascii")
        pdf_md5 = hashlib.md5(pdf_bytes).hexdigest()  # noqa: S324

        png_b64 = base64.b64encode(_TINY_PNG).decode("ascii")

        enex_xml = f"""<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE en-export SYSTEM "http://xml.evernote.com/pub/evernote-export3.dtd">
<en-export export-date="20261229T080000Z" application="Evernote">
  <note>
    <title>Paris Trip Checklist</title>
    <content><![CDATA[<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE en-note SYSTEM "http://xml.evernote.com/pub/enml2.dtd">
<en-note>
  <h1>Paris Packing List</h1>
  <p>Train departs from <b>St Pancras</b> at 09:31. See <a href="https://eurostar.com">Eurostar</a>.</p>
  <div><en-todo checked="true"/>Book Eurostar seats</div>
  <div><en-todo checked="false"/>Pack UK-to-EU adapter</div>
  <ul>
    <li><en-todo checked="true"/>Download offline map</li>
    <li>Bring refillable bottle</li>
  </ul>
  <pre>export LANG=en_GB.UTF-8</pre>
  <div><en-media hash="{pdf_md5}" type="application/pdf"/></div>
</en-note>]]></content>
    <created>20261201T090000Z</created>
    <updated>20261228T143000Z</updated>
    <tag>travel</tag>
    <tag>eurostar</tag>
    <resource>
      <data encoding="base64">{pdf_b64}</data>
      <mime>application/pdf</mime>
      <resource-attributes>
        <file-name>../../etc/Eurostar Ticket 2026.pdf</file-name>
      </resource-attributes>
    </resource>
    <resource>
      <data encoding="base64">{png_b64}</data>
      <mime>image/png</mime>
    </resource>
  </note>
  <note>
    <title>US Tax &amp; Passport Backup</title>
    <content><![CDATA[<en-note>
      <div>Passport number: 534829104</div>
      <div>SSN: 123-45-6789</div>
    </en-note>]]></content>
    <created>20261215T100000Z</created>
    <tag>personal</tag>
    <resource>
      <data encoding="base64">{png_b64}</data>
      <mime>image/png</mime>
      <resource-attributes>
        <file-name>secret_scan.png</file-name>
      </resource-attributes>
    </resource>
  </note>
</en-export>
"""
        path.write_text(enex_xml, encoding="utf-8")

    def test_enex_dry_run_default_writes_nothing(self) -> None:
        enex_file = self.root / "Travel.enex"
        self._write_sample_enex(enex_file)

        report = import_enex(enex_file, self.vault_dir, db_path=self.db_path)
        self.assertTrue(report.dry_run)
        self.assertFalse(self.vault_dir.exists())
        self.assertFalse(self.db_path.exists())
        self.assertEqual(report.planned_count, 1)
        self.assertEqual(report.skipped_sensitive_count, 1)

        rendered = format_import_report(report)
        self.assertIn("Evernote (.enex) Import Report - DRY RUN", rendered)
        self.assertIn("Travel/Paris Trip Checklist.txt", rendered)
        self.assertNotIn("534829104", rendered)
        self.assertNotIn("123-45-6789", rendered)
        self.assertIn(REDACTED_TOKEN, rendered)

    def test_enex_apply_converts_enml_to_headerless_txt_extracts_resources_and_indexes(self) -> None:
        enex_file = self.root / "My Trips.enex"
        self._write_sample_enex(enex_file)

        report = import_enex(
            enex_file,
            self.vault_dir,
            db_path=self.db_path,
            notebook="Travel",
            dry_run=False,
        )

        self.assertEqual(report.imported_count, 1)
        self.assertEqual(report.skipped_sensitive_count, 1)
        self.assertIsNotNone(report.index_stats)

        note_path = self.vault_dir / "Travel" / "Paris Trip Checklist.txt"
        pdf_path = self.vault_dir / "Travel" / "Eurostar Ticket 2026.pdf"
        # MIME fallback filename for unnamed PNG resource
        png_path = self.vault_dir / "Travel" / "Paris Trip Checklist-attachment-2.png"

        self.assertTrue(note_path.is_file())
        self.assertTrue(pdf_path.is_file())
        self.assertTrue(png_path.is_file())
        self.assertEqual(png_path.read_bytes(), _TINY_PNG)

        # Path traversal attempt ("../../etc/Eurostar Ticket 2026.pdf") never escaped vault
        self.assertFalse((self.root / "etc" / "Eurostar Ticket 2026.pdf").exists())

        # Sensitive note AND its embedded resource were NOT written
        self.assertFalse((self.vault_dir / "Travel" / "US Tax & Passport Backup.txt").exists())
        self.assertFalse((self.vault_dir / "Travel" / "secret_scan.png").exists())

        # Verify pure headerless plain-text conversion (zero YAML frontmatter, zero Markdown syntax)
        raw_txt = note_path.read_text(encoding="utf-8")
        self.assertFalse(raw_txt.startswith("---"))
        self.assertIn("Paris Packing List", raw_txt)
        self.assertNotIn("# Paris Packing List", raw_txt)
        self.assertIn("St Pancras", raw_txt)
        self.assertNotIn("**St Pancras**", raw_txt)
        self.assertIn("Eurostar (https://eurostar.com)", raw_txt)
        self.assertIn("- [x] Book Eurostar seats", raw_txt)
        self.assertIn("- [ ] Pack UK-to-EU adapter", raw_txt)
        self.assertIn("- [x] Download offline map", raw_txt)
        self.assertIn("- Bring refillable bottle", raw_txt)
        self.assertNotIn("```", raw_txt)
        self.assertIn("export LANG=en_GB.UTF-8", raw_txt)
        self.assertIn("Attachment: Eurostar Ticket 2026.pdf", raw_txt)
        self.assertIn("Attachments:", raw_txt)
        self.assertIn("- Paris Trip Checklist-attachment-2.png", raw_txt)
        self.assertIn("#travel #eurostar", raw_txt)

        parsed = parse_plain_text(note_path, "2026-12-28")
        self.assertEqual(parsed.title, "Paris Trip Checklist")
        self.assertEqual(parsed.tags, ("travel", "eurostar"))

        # Verify FTS5 indexed both note and extracted PDF resource text
        conn = open_db(self.db_path)
        try:
            hits = search_documents(conn, '"EUR-558822"', folder="Travel")
            self.assertEqual(len(hits), 1)
            self.assertEqual(hits[0].rel_path, "Travel/Eurostar Ticket 2026.pdf")

            note_hits = search_documents(conn, "Pancras", folder="Travel", tag="eurostar")
            self.assertEqual(len(note_hits), 1)
            self.assertEqual(note_hits[0].rel_path, "Travel/Paris Trip Checklist.txt")
        finally:
            conn.close()

    def test_enex_allow_sensitive_override_imports_flagged_note_and_attachment(self) -> None:
        enex_file = self.root / "Personal.enex"
        self._write_sample_enex(enex_file)

        report = import_enex(
            enex_file,
            self.vault_dir,
            dry_run=False,
            allow_sensitive=True,
        )

        self.assertEqual(report.imported_count, 2)
        self.assertEqual(report.skipped_sensitive_count, 0)
        # Notebook defaults to enex filename stem ("Personal")
        self.assertTrue((self.vault_dir / "Personal" / "US Tax & Passport Backup.txt").is_file())
        self.assertTrue((self.vault_dir / "Personal" / "secret_scan.png").is_file())
        self.assertEqual(len(report.sensitive_items), 1)

    def test_enex_malformed_xml_raises_clear_error(self) -> None:
        bad_enex = self.root / "broken.enex"
        bad_enex.write_text("<en-export><note><title>Unclosed", encoding="utf-8")

        with self.assertRaises(ValueError) as ctx:
            import_enex(bad_enex, self.vault_dir)
        self.assertIn("Malformed Evernote XML", str(ctx.exception))

    def test_enex_rejects_entity_expansion_and_arbitrary_dtds(self) -> None:
        xxe_enex = self.root / "xxe.enex"
        xxe_enex.write_text(
            '<?xml version="1.0"?>'
            '<!DOCTYPE en-export [ <!ENTITY lol "lololol"> ]>'
            "<en-export><note><title>&lol;</title><content></content></note></en-export>",
            encoding="utf-8",
        )
        with self.assertRaises(ValueError) as ctx:
            import_enex(xxe_enex, self.vault_dir)
        self.assertIn("Unsafe XML", str(ctx.exception))

        external_dtd_enex = self.root / "external_dtd.enex"
        external_dtd_enex.write_text(
            '<?xml version="1.0"?>'
            '<!DOCTYPE foo SYSTEM "file:///etc/passwd">'
            "<en-export></en-export>",
            encoding="utf-8",
        )
        with self.assertRaises(ValueError) as ctx2:
            import_enex(external_dtd_enex, self.vault_dir)
        self.assertIn("Unsafe XML", str(ctx2.exception))

        enml_entity_enex = self.root / "enml_entity.enex"
        enml_entity_enex.write_text(
            "<en-export><note><title>Bad ENML</title>"
            '<content><![CDATA[<!DOCTYPE en-note [<!ENTITY x "boom">]><en-note>&x;</en-note>]]></content>'
            "</note></en-export>",
            encoding="utf-8",
        )
        with self.assertRaises(ValueError) as ctx3:
            import_enex(enml_entity_enex, self.vault_dir)
        self.assertIn("Unsafe XML", str(ctx3.exception))

    def test_enex_neutralizes_javascript_links_and_missing_sources_raise(self) -> None:
        enex_file = self.root / "Links.enex"
        enex_file.write_text(
            "<en-export><note>"
            "<title>Safe Links</title>"
            "<content><![CDATA[<en-note>"
            '<p><a href="javascript:alert(1)">Click me</a> and <a href="https://example.com">Docs</a></p>'
            "</en-note>]]></content>"
            "</note></en-export>",
            encoding="utf-8",
        )

        report = import_enex(enex_file, self.vault_dir, dry_run=False)
        self.assertEqual(report.imported_count, 1)
        body = (self.vault_dir / "Links" / "Safe Links.txt").read_text(encoding="utf-8")
        self.assertNotIn("javascript:", body)
        self.assertIn("Click me", body)
        self.assertIn("Docs (https://example.com)", body)

        with self.assertRaises(FileNotFoundError):
            import_enex(self.root / "does_not_exist.enex", self.vault_dir)

        with self.assertRaises(FileNotFoundError):
            import_notion(self.root / "missing_dir", self.vault_dir)

    def test_report_formatting_accessible_plain_text_and_json(self) -> None:
        enex_file = self.root / "Travel.enex"
        self._write_sample_enex(enex_file)

        report = import_enex(enex_file, self.vault_dir, db_path=self.db_path, dry_run=False)
        plain = format_import_report(report)
        as_json = format_import_report(report, as_json=True)

        # Plain text is screen-reader friendly (no ANSI escape sequences)
        self.assertNotIn("\x1b[", plain)
        self.assertIn("APPLIED", plain)
        self.assertIn("Imported: 1", plain)
        self.assertIn("Skipped (sensitive data): 1", plain)
        self.assertIn("Index updated:", plain)

        data = json.loads(as_json)
        self.assertEqual(data["importer"], "enex")
        self.assertFalse(data["dry_run"])
        self.assertEqual(data["summary"]["imported"], 1)
        self.assertEqual(data["summary"]["skipped_sensitive"], 1)
        self.assertIsNotNone(data["index_stats"])
        self.assertNotIn("123-45-6789", as_json)
        self.assertNotIn("534829104", as_json)


if __name__ == "__main__":
    unittest.main()
