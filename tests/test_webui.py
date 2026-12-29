"""Unit tests for Reference Vault Phase 4 (local-only accessible plain-text Web UI server)."""

from __future__ import annotations

import http.client
import json
import os
import tempfile
import threading
import unittest
from pathlib import Path
from typing import Any
from urllib.parse import quote

from refvault.indexer import INDEX_FILENAME, README_FILENAME, index_vault, init_vault
from refvault.webui import (
    CSP_HEADER,
    STATIC_DIR,
    _is_valid_loopback_host_header,
    _safe_vault_path,
    create_server,
    sanitize_fts_query,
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


class TestWebUIHelpers(unittest.TestCase):
    def test_host_header_validation(self) -> None:
        self.assertTrue(_is_valid_loopback_host_header("127.0.0.1"))
        self.assertTrue(_is_valid_loopback_host_header("127.0.0.1:8765"))
        self.assertTrue(_is_valid_loopback_host_header("localhost:8765"))
        self.assertTrue(_is_valid_loopback_host_header("[::1]:8765"))
        self.assertTrue(_is_valid_loopback_host_header("[::1]"))

        self.assertFalse(_is_valid_loopback_host_header(""))
        self.assertFalse(_is_valid_loopback_host_header(None))
        self.assertFalse(_is_valid_loopback_host_header("evil.com"))
        self.assertFalse(_is_valid_loopback_host_header("evil.com:8765"))
        self.assertFalse(_is_valid_loopback_host_header("127.0.0.1.evil.com"))
        self.assertFalse(_is_valid_loopback_host_header("127.0.0.1@evil.com"))
        self.assertFalse(_is_valid_loopback_host_header("0.0.0.0:8765"))

    def test_static_app_js_has_zero_innerhtml_sinks(self) -> None:
        app_js = (STATIC_DIR / "app.js").read_text(encoding="utf-8")
        self.assertNotIn("innerHTML", app_js)
        self.assertNotIn("outerHTML", app_js)
        self.assertNotIn("document.write", app_js)

    def test_sanitize_fts_query_handles_punctuation_and_reserved_words(self) -> None:
        self.assertEqual(sanitize_fts_query(""), "")
        self.assertEqual(sanitize_fts_query("??? --- ***"), "")
        self.assertIn('"UK-to-EU"', sanitize_fts_query("UK-to-EU"))
        self.assertIn('"boiler reset"', sanitize_fts_query('"boiler reset"'))
        self.assertNotIn('"""', sanitize_fts_query('"unclosed quote'))
        self.assertIn('"AND"*', sanitize_fts_query("AND OR NOT"))


class TestWebUIServer(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.root = Path(self._tmp.name)
        self.vault_dir = self.root / "Reference Vault"
        self.db_path = self.root / "state" / "index.db"
        self.outside_file = self.root / "outside-secret.txt"
        self.outside_file.write_text("TOP SECRET OUTSIDE VAULT", encoding="utf-8")

        init_vault(self.vault_dir, self.db_path, write_config=False)

        # Pure headerless .txt note with inline #tags and literal script-like text
        (self.vault_dir / "Home" / "Boiler Manual Notes.txt").write_text(
            "Service interval and reset steps.\n\n"
            "Press the reset button for 3 seconds. Adapter: UK-to-EU.\n"
            "<script>window.__pwned = true;</script>\n\n"
            "#home #boiler #maintenance\n",
            encoding="utf-8",
        )

        # Legacy .md note to verify backward-compatible read & edit support
        (self.vault_dir / "Taxes" / "Legacy Tax Note.md").write_text(
            "---\n"
            "title: Legacy Tax Note\n"
            "tags: [taxes, legacy]\n"
            "updated: 2026-12-20\n"
            "summary: Legacy Markdown filing note.\n"
            "---\n\n"
            "Keep P60 records for 5 years.\n",
            encoding="utf-8",
        )

        self.pdf_bytes = _build_sample_pdf(
            "Worcester Bosch Greenstar Boiler Warranty Certificate 2026",
            title="Boiler Warranty PDF",
        )
        (self.vault_dir / "Home" / "Boiler Warranty.pdf").write_bytes(self.pdf_bytes)

        # Hidden file that must never be served
        (self.vault_dir / ".secret.txt").write_text("hidden secret", encoding="utf-8")

        # Symlink escaping vault that must be blocked
        os.symlink(self.outside_file, self.vault_dir / "Home" / "escape-link.txt")

        index_vault(self.vault_dir, self.db_path)

        self.server = create_server(self.vault_dir, self.db_path, host="127.0.0.1", port=0)
        self.port = self.server.server_address[1]
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

    def tearDown(self) -> None:
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(timeout=2)
        self._tmp.cleanup()

    def _request(
        self,
        method: str,
        path: str,
        *,
        headers: dict[str, str] | None = None,
        body: bytes | dict[str, Any] | None = None,
    ) -> tuple[int, dict[str, str], bytes]:
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=5)
        req_headers = dict(headers or {})
        raw_body: bytes | None
        if isinstance(body, dict):
            raw_body = json.dumps(body).encode("utf-8")
            req_headers.setdefault("Content-Type", "application/json")
        else:
            raw_body = body

        try:
            conn.request(method, path, body=raw_body, headers=req_headers)
            resp = conn.getresponse()
            data = resp.read()
            resp_headers = {k.lower(): v for k, v in resp.getheaders()}
            return resp.status, resp_headers, data
        finally:
            conn.close()

    def _get_csrf_token(self) -> str:
        status, _, data = self._request("GET", "/api/meta")
        self.assertEqual(status, 200)
        return json.loads(data)["csrf_token"]

    def test_loopback_only_binding_enforcement(self) -> None:
        for forbidden_host in ("0.0.0.0", "192.168.1.10", "example.com", ""):
            with self.subTest(host=forbidden_host):
                with self.assertRaises(ValueError):
                    create_server(self.vault_dir, self.db_path, host=forbidden_host, port=0)

    def test_host_header_rebinding_protection(self) -> None:
        status, headers, data = self._request(
            "GET",
            "/api/meta",
            headers={"Host": f"evil.attacker:{self.port}"},
        )
        self.assertEqual(status, 403)
        self.assertEqual(headers.get("x-content-type-options"), "nosniff")
        self.assertIn("Host", json.loads(data)["error"])

        ok_status, _, _ = self._request(
            "GET",
            "/api/meta",
            headers={"Host": f"localhost:{self.port}"},
        )
        self.assertEqual(ok_status, 200)

    def test_static_pages_and_security_headers(self) -> None:
        for url, expected_ct in (
            ("/", "text/html"),
            ("/static/styles.css", "text/css"),
            ("/static/app.js", "application/javascript"),
        ):
            with self.subTest(url=url):
                status, headers, body = self._request("GET", url)
                self.assertEqual(status, 200)
                self.assertIn(expected_ct, headers.get("content-type", ""))
                self.assertEqual(headers.get("x-content-type-options"), "nosniff")
                self.assertEqual(headers.get("x-frame-options"), "SAMEORIGIN")
                self.assertEqual(headers.get("referrer-policy"), "no-referrer")
                self.assertEqual(headers.get("content-security-policy"), CSP_HEADER)
                self.assertGreater(len(body), 50)

    def test_path_traversal_and_symlink_escape_blocked(self) -> None:
        with self.assertRaises(ValueError):
            _safe_vault_path(self.vault_dir, "../outside-secret.txt")
        with self.assertRaises(ValueError):
            _safe_vault_path(self.vault_dir, "/etc/passwd")
        with self.assertRaises(ValueError):
            _safe_vault_path(self.vault_dir, ".secret.txt")
        with self.assertRaises(ValueError):
            _safe_vault_path(self.vault_dir, "Home/escape-link.txt")

        for bad_path in (
            "../outside-secret.txt",
            "Home/../../outside-secret.txt",
            "/etc/passwd",
            ".secret.txt",
            "Home/escape-link.txt",
        ):
            with self.subTest(bad_path=bad_path):
                status, _, _ = self._request("GET", f"/api/doc?path={quote(bad_path)}")
                self.assertEqual(status, 400)
                f_status, _, _ = self._request("GET", f"/api/file?path={quote(bad_path)}")
                self.assertEqual(f_status, 400)

        static_status, _, _ = self._request("GET", "/static/../webui.py")
        self.assertEqual(static_status, 400)

    def test_api_meta(self) -> None:
        status, headers, data = self._request("GET", "/api/meta")
        self.assertEqual(status, 200)
        self.assertEqual(headers.get("cache-control"), "no-store")
        payload = json.loads(data)
        self.assertEqual(payload["vault_name"], "Reference Vault")
        self.assertIn("Home", payload["folders"])
        self.assertIn("boiler", payload["tags"])
        self.assertIn("legacy", payload["tags"])
        self.assertGreaterEqual(payload["total_documents"], 4)
        self.assertEqual(len(payload["csrf_token"]), 48)

    def test_api_search_normal_empty_and_punctuation_queries(self) -> None:
        # Empty query lists documents; folder and tag filters work
        status, _, data = self._request("GET", "/api/search?folder=Home&tag=boiler")
        self.assertEqual(status, 200)
        res = json.loads(data)
        self.assertEqual(res["count"], 1)
        self.assertEqual(res["results"][0]["rel_path"], "Home/Boiler Manual Notes.txt")

        # Root folder filter (`/`) works
        status, _, data = self._request("GET", "/api/search?folder=/")
        self.assertEqual(status, 200)
        root_paths = [r["rel_path"] for r in json.loads(data)["results"]]
        self.assertIn(README_FILENAME, root_paths)

        # Standard FTS5 query matches both .txt and PDF text
        status, _, data = self._request("GET", "/api/search?q=Boiler")
        self.assertEqual(status, 200)
        paths = [r["rel_path"] for r in json.loads(data)["results"]]
        self.assertIn("Home/Boiler Manual Notes.txt", paths)
        self.assertIn("Home/Boiler Warranty.pdf", paths)

        # Adversarial punctuation / FTS5 syntax queries must NEVER 500
        for tricky in (
            "UK-to-EU",
            '"unclosed quote',
            "foo:bar",
            "AND OR NOT NEAR",
            "*** ??? ---",
            "(boiler) + [reset]",
        ):
            with self.subTest(q=tricky):
                st, _, body = self._request("GET", f"/api/search?q={quote(tricky)}")
                self.assertEqual(st, 200)
                parsed = json.loads(body)
                self.assertIn("results", parsed)

        # Hyphenated query actually finds the note
        st, _, body = self._request("GET", f"/api/search?q={quote('UK-to-EU')}")
        self.assertEqual(st, 200)
        self.assertEqual(json.loads(body)["results"][0]["rel_path"], "Home/Boiler Manual Notes.txt")

    def test_api_doc_returns_raw_plain_text_no_html_and_supports_legacy_md_and_pdf(self) -> None:
        status, _, data = self._request(
            "GET",
            f"/api/doc?path={quote('Home/Boiler Manual Notes.txt')}",
        )
        self.assertEqual(status, 200)
        doc = json.loads(data)
        self.assertEqual(doc["kind"], "text")
        self.assertTrue(doc["editable"])
        self.assertEqual(doc["title"], "Boiler Manual Notes")
        self.assertNotIn("html", doc)
        self.assertIn("Press the reset button for 3 seconds.", doc["content"])
        self.assertIn("#home #boiler #maintenance", doc["content"])

        # Legacy .md file is also returned as plain text and editable
        md_status, _, md_data = self._request(
            "GET",
            f"/api/doc?path={quote('Taxes/Legacy Tax Note.md')}",
        )
        self.assertEqual(md_status, 200)
        md_doc = json.loads(md_data)
        self.assertEqual(md_doc["kind"], "text")
        self.assertTrue(md_doc["editable"])
        self.assertNotIn("html", md_doc)
        self.assertIn("Keep P60 records for 5 years.", md_doc["content"])

        pdf_status, _, pdf_data = self._request(
            "GET",
            f"/api/doc?path={quote('Home/Boiler Warranty.pdf')}",
        )
        self.assertEqual(pdf_status, 200)
        pdf_doc = json.loads(pdf_data)
        self.assertEqual(pdf_doc["kind"], "pdf")
        self.assertFalse(pdf_doc["editable"])
        self.assertTrue(pdf_doc["file_url"].startswith("/api/file?path="))

    def test_api_file_streams_pdf_inline(self) -> None:
        status, headers, data = self._request(
            "GET",
            f"/api/file?path={quote('Home/Boiler Warranty.pdf')}",
        )
        self.assertEqual(status, 200)
        self.assertEqual(headers.get("content-type"), "application/pdf")
        self.assertIn("inline", headers.get("content-disposition", ""))
        self.assertEqual(headers.get("x-content-type-options"), "nosniff")
        self.assertEqual(data, self.pdf_bytes)

        # Reject plain text via /api/file
        txt_status, _, _ = self._request(
            "GET",
            f"/api/file?path={quote('Home/Boiler Manual Notes.txt')}",
        )
        self.assertEqual(txt_status, 400)

    def test_csrf_enforcement_on_post_endpoints(self) -> None:
        for endpoint in ("/api/save", "/api/reindex"):
            with self.subTest(endpoint=endpoint):
                # Missing token
                st, _, _ = self._request("POST", endpoint, body={})
                self.assertEqual(st, 403)
                # Wrong token
                st2, _, _ = self._request(
                    "POST",
                    endpoint,
                    headers={"X-RefVault-Token": "wrong-token"},
                    body={},
                )
                self.assertEqual(st2, 403)

    def test_api_save_txt_legacy_md_and_reindex(self) -> None:
        token = self._get_csrf_token()
        csrf_headers = {"X-RefVault-Token": token}

        # Reject non-text files, brand-new .md files, and _index.md
        st_html, _, _ = self._request(
            "POST",
            "/api/save",
            headers=csrf_headers,
            body={"path": "Home/evil.html", "content": "<script>alert(1)</script>"},
        )
        self.assertEqual(st_html, 400)

        st_new_md, _, _ = self._request(
            "POST",
            "/api/save",
            headers=csrf_headers,
            body={"path": "Home/Brand New.md", "content": "should use txt"},
        )
        self.assertEqual(st_new_md, 400)

        st_idx, _, _ = self._request(
            "POST",
            "/api/save",
            headers=csrf_headers,
            body={"path": INDEX_FILENAME, "content": "# overwrite"},
        )
        self.assertEqual(st_idx, 400)

        # Update an existing .txt note
        updated_txt = (
            "Updated summary with annual flush.\n\n"
            "New unique phrase: magnetic_filter_cleaned.\n\n"
            "#home #boiler #service2026\n"
        )
        st_save, _, save_data = self._request(
            "POST",
            "/api/save",
            headers=csrf_headers,
            body={"path": "Home/Boiler Manual Notes.txt", "content": updated_txt},
        )
        self.assertEqual(st_save, 200)
        save_json = json.loads(save_data)
        self.assertTrue(save_json["ok"])
        self.assertEqual(save_json["rel_path"], "Home/Boiler Manual Notes.txt")

        # Immediately searchable via FTS5
        st_find, _, find_data = self._request("GET", "/api/search?q=magnetic_filter_cleaned")
        self.assertEqual(st_find, 200)
        self.assertEqual(json.loads(find_data)["count"], 1)

        # Editing an EXISTING legacy .md file is still allowed
        st_legacy, _, legacy_data = self._request(
            "POST",
            "/api/save",
            headers=csrf_headers,
            body={
                "path": "Taxes/Legacy Tax Note.md",
                "content": "Updated legacy markdown content.\n#taxes #legacy\n",
            },
        )
        self.assertEqual(st_legacy, 200)
        self.assertEqual(json.loads(legacy_data)["rel_path"], "Taxes/Legacy Tax Note.md")

        # Create a brand-new pure .txt note via simplified dialog fields (title, folder, body)
        st_new, _, new_data = self._request(
            "POST",
            "/api/save",
            headers=csrf_headers,
            body={
                "title": "Travel Packing List",
                "folder": "Travel",
                "body": "Core carry-on essentials.\n- Universal charger\n#travel #checklist",
                "create_only": True,
            },
        )
        self.assertEqual(st_new, 200)
        new_json = json.loads(new_data)
        self.assertEqual(new_json["rel_path"], "Travel/Travel Packing List.txt")
        created_path = self.vault_dir / "Travel" / "Travel Packing List.txt"
        self.assertTrue(created_path.is_file())
        created_text = created_path.read_text(encoding="utf-8")
        self.assertFalse(created_text.startswith("---"))
        self.assertIn("#travel #checklist", created_text)

        # Duplicate with create_only=True returns 409 Conflict
        st_dup, _, _ = self._request(
            "POST",
            "/api/save",
            headers=csrf_headers,
            body={
                "title": "Travel Packing List",
                "folder": "Travel",
                "create_only": True,
            },
        )
        self.assertEqual(st_dup, 409)

        # Explicit reindex endpoint succeeds
        st_re, _, re_data = self._request(
            "POST",
            "/api/reindex",
            headers=csrf_headers,
            body={"force": True},
        )
        self.assertEqual(st_re, 200)
        re_json = json.loads(re_data)
        self.assertTrue(re_json["ok"])
        self.assertGreaterEqual(re_json["total"], 5)


if __name__ == "__main__":
    unittest.main()
