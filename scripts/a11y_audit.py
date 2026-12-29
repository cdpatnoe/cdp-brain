#!/usr/bin/env python3
"""Automated accessibility & screen-reader handoff audit for Reference Vault Web UI.

Spins up `refvault.webui.create_server` on an ephemeral `127.0.0.1:0` port against
a temporary populated vault (Markdown notes across folders + generated sample PDF
+ tags) and validates:
  - axe-core WCAG 2.0 / 2.1 / 2.2 Level A, AA, and best-practice tags
  - Mobile (390x844, has_touch=True) and Desktop (1280x800) in Light & Dark modes
  - Key UI states: initial load, active search, Markdown reader, Markdown editor,
    PDF viewer, and open "New Note" <dialog> modal
  - Mobile touch target size (>=48x48px) and zero overlap between visible controls
  - 320px reflow (WCAG 1.4.10) with zero horizontal overflow across views
  - Keyboard Tab -> visible skip link, and <dialog> focus-in / Escape / focus-return
  - prefers-reduced-motion: reduce and forced-colors: active behavior
  - Screen-reader handoff: Playwright aria_snapshot(), CDP Accessibility.getFullAXTree
    (roles, names, modal: true on open <dialog>), and [aria-live] MutationObserver
"""

from __future__ import annotations

import json
import re
import sys
import tempfile
import threading
from pathlib import Path

from playwright.sync_api import Page, sync_playwright

REPO_ROOT = Path(__file__).resolve().parent.parent
SRC_DIR = REPO_ROOT / "src"
if str(SRC_DIR) not in sys.path:
    sys.path.insert(0, str(SRC_DIR))

AXE_JS_PATH = REPO_ROOT / "node_modules" / "axe-core" / "axe.min.js"
TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa", "best-practice"]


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


def _create_populated_temp_vault(root: Path) -> tuple[Path, Path]:
    """Create and index a sample vault with Markdown notes, folders, tags, and a PDF."""
    from refvault.indexer import index_vault, init_vault

    vault_dir = root / "Reference Vault"
    db_path = root / "state" / "index.db"
    init_vault(vault_dir, db_path, write_config=False)

    (vault_dir / "Home" / "Boiler Manual Notes.md").write_text(
        "---\n"
        "title: Boiler Manual Notes\n"
        "tags: [home, boiler, maintenance]\n"
        "updated: 2026-12-29\n"
        "summary: Service interval, reset steps, and engineer contact.\n"
        "---\n\n"
        "# Boiler Manual Notes\n\n"
        "Annual inspection every October. Hold the **reset dial** for 5 seconds if pressure drops.\n\n"
        "- Target pressure: `1.5 bar`\n"
        "- Emergency contact: Local Heating Co.\n",
        encoding="utf-8",
    )

    (vault_dir / "Travel" / "Eurostar Packing Checklist.md").write_text(
        "---\n"
        "title: Eurostar Packing Checklist\n"
        "tags: [travel, rail]\n"
        "updated: 2026-12-28\n"
        "summary: Essentials for St Pancras to Paris trips.\n"
        "---\n\n"
        "# Eurostar Packing Checklist\n\n"
        "Remember UK-to-EU plug adapter, boarding pass, and refillable water bottle.\n",
        encoding="utf-8",
    )

    (vault_dir / "Taxes" / "HMRC Key Dates.md").write_text(
        "---\n"
        "title: HMRC Key Dates\n"
        "tags: [taxes, hmrc]\n"
        "updated: 2026-12-20\n"
        "summary: Filing reminders for UK self assessment.\n"
        "---\n\n"
        "# HMRC Key Dates\n\n"
        "Keep P60 and dividend vouchers together before 31 January.\n",
        encoding="utf-8",
    )

    (vault_dir / "Personal IDs" / "Library Card.md").write_text(
        "---\n"
        "title: Local Library Card\n"
        "tags: [membership]\n"
        "updated: 2026-12-15\n"
        "summary: Borough library card renewal notes.\n"
        "---\n\n"
        "# Local Library Card\n\n"
        "Online catalog login uses email and PIN.\n",
        encoding="utf-8",
    )

    pdf_bytes = _build_sample_pdf(
        "Worcester Bosch Greenstar 4000 warranty certificate serial WB992814 valid through 2031.",
        title="Worcester Bosch Warranty",
    )
    (vault_dir / "Home" / "Boiler Warranty 2026.pdf").write_bytes(pdf_bytes)

    index_vault(vault_dir, db_path)
    return vault_dir, db_path


def _start_webui_server(vault_dir: Path, db_path: Path):
    """Start `refvault.webui.create_server` on an ephemeral loopback port."""
    from refvault.webui import create_server

    server = create_server(vault_dir, db_path, host="127.0.0.1", port=0)
    port = server.server_address[1]
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    return server, f"http://127.0.0.1:{port}/"


def _ensure_axe(page: Page, axe_source: str) -> None:
    has_axe = page.evaluate("() => typeof window.axe !== 'undefined'")
    if not has_axe:
        page.add_script_tag(content=axe_source)


def run_axe(page: Page, axe_source: str, label: str, violations_out: list, incomplete_out: list) -> None:
    _ensure_axe(page, axe_source)
    res = page.evaluate(
        """async (tags) => {
            return await axe.run(document, {
              runOnly: { type: 'tag', values: tags }
            });
        }""",
        TAGS,
    )
    for v in res["violations"]:
        violations_out.append(
            {
                "state": label,
                "id": v["id"],
                "impact": v["impact"],
                "help": v["help"],
                "tags": v["tags"],
                "nodes": [
                    {
                        "target": n["target"],
                        "html": n["html"][:160],
                        "summary": (n.get("failureSummary") or "")[:220],
                    }
                    for n in v["nodes"][:5]
                ],
                "node_count": len(v["nodes"]),
            }
        )
    for inc in res["incomplete"]:
        if inc["id"] in ("color-contrast",):
            incomplete_out.append(
                {
                    "state": label,
                    "id": inc["id"],
                    "node_count": len(inc["nodes"]),
                    "sample": inc["nodes"][0]["target"] if inc["nodes"] else [],
                }
            )


TARGET_AND_OVERLAP_JS = """() => {
  const sel = 'button, select, textarea, input:not([type="checkbox"]):not([type="radio"]):not([type="hidden"]), summary, nav a[href], header a[href], footer a[href], a.btn, a.button, a[target="_blank"]';
  const els = Array.from(document.querySelectorAll(sel));
  const rects = [];
  const sizeIssues = [];
  const overlaps = [];

  const openDlg = document.querySelector('dialog[open]');

  for (const el of els) {
    const s = getComputedStyle(el);
    if (s.display === 'none' || s.visibility === 'hidden' || s.opacity === '0') continue;
    if (el.disabled) continue;
    if (
      el.classList.contains('visually-hidden') ||
      el.classList.contains('sr-only') ||
      el.classList.contains('skip-link') ||
      el.closest('.visually-hidden, .sr-only, [hidden]')
    ) continue;

    const dlg = el.closest('dialog');
    if (dlg && !dlg.open) continue;
    if (openDlg && !openDlg.contains(el)) continue;

    const r = el.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) continue;
    const label = (
      el.getAttribute('aria-label') ||
      el.textContent ||
      el.getAttribute('placeholder') ||
      el.id ||
      el.tagName
    ).trim().replace(/\\s+/g, ' ').slice(0, 40);

    rects.push({
      label,
      tag: el.tagName,
      left: r.left,
      top: r.top,
      right: r.right,
      bottom: r.bottom,
      w: r.width,
      h: r.height,
    });

    if (r.width < 47.5 || r.height < 47.5) {
      sizeIssues.push({ label, tag: el.tagName, w: Math.round(r.width), h: Math.round(r.height) });
    }
  }

  for (let i = 0; i < rects.length; i++) {
    for (let j = i + 1; j < rects.length; j++) {
      const a = rects[i], b = rects[j];
      const ox = Math.min(a.right, b.right) - Math.max(a.left, b.left);
      const oy = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
      if (ox > 1 && oy > 1) {
        overlaps.push({ a: a.label, b: b.label, ox: Math.round(ox), oy: Math.round(oy) });
      }
    }
  }

  const overflow = document.documentElement.scrollWidth > window.innerWidth + 1;
  return {
    total: rects.length,
    sizeIssues,
    overlaps,
    overflow,
    scrollW: document.documentElement.scrollWidth,
    innerW: window.innerWidth,
  };
}"""


def _locate_search_input(page: Page):
    for locator in (
        page.locator("#search-input"),
        page.get_by_role("searchbox"),
        page.locator('form[role="search"] input'),
    ):
        if locator.count() > 0:
            return locator.first
    return None


def _run_search(page: Page, query: str) -> bool:
    inp = _locate_search_input(page)
    if inp is None:
        return False
    inp.fill(query)
    inp.press("Enter")
    page.wait_for_timeout(250)
    return True


def _open_doc(page: Page, title_text: str) -> bool:
    """Click a document item in the vault document list matching *title_text*."""
    candidates = [
        page.get_by_role("button", name=re.compile(re.escape(title_text), re.I)),
        page.locator(f'ul button:has-text("{title_text}")'),
        page.locator(f'li button:has-text("{title_text}")'),
        page.locator(f'a:has-text("{title_text}")'),
    ]
    for loc in candidates:
        if loc.count() > 0:
            loc.first.click()
            page.wait_for_timeout(250)
            return True
    return False


def _enter_edit_mode(page: Page) -> bool:
    btn = page.get_by_role("button", name=re.compile(r"^edit(\s+note|\s+markdown)?$", re.I))
    if btn.count() == 0:
        btn = page.locator('button:has-text("Edit")')
    if btn.count() == 0:
        return False
    btn.first.click()
    page.wait_for_timeout(200)
    return page.locator("textarea:visible").count() > 0


def _exit_edit_mode(page: Page) -> None:
    btn = page.get_by_role("button", name=re.compile(r"^cancel(\s+edit)?$", re.I))
    if btn.count() == 0:
        btn = page.locator('button:has-text("Cancel")')
    if btn.count() > 0 and btn.first.is_visible():
        btn.first.click()
        page.wait_for_timeout(150)


def _locate_new_note_button(page: Page):
    for loc in (
        page.get_by_role("button", name=re.compile(r"new note", re.I)),
        page.locator('button:has-text("New Note")'),
    ):
        if loc.count() > 0:
            return loc.first
    return None


def _open_new_note_dialog(page: Page, *, via_keyboard: bool = False) -> bool:
    trigger = _locate_new_note_button(page)
    if trigger is None:
        return False
    if via_keyboard:
        trigger.focus()
        page.keyboard.press("Enter")
    else:
        trigger.click()
    page.wait_for_timeout(200)
    return bool(page.evaluate("() => Boolean(document.querySelector('dialog[open]'))"))


def _close_open_dialog(page: Page) -> bool:
    page.keyboard.press("Escape")
    page.wait_for_timeout(150)
    return bool(page.evaluate("() => !document.querySelector('dialog[open]')"))


def _audit_all_states(
    page: Page,
    axe_source: str,
    prefix: str,
    violations: list,
    incomplete: list,
    extra_issues: list,
    *,
    check_touch_targets: bool = False,
) -> None:
    """Run axe-core (and optional mobile target/overlap checks) across all 6 key UI states."""

    def _maybe_check_targets(state_name: str) -> None:
        if not check_touch_targets:
            return
        t = page.evaluate(TARGET_AND_OVERLAP_JS)
        if t["sizeIssues"] or t["overlaps"] or t["overflow"]:
            extra_issues.append((f"{prefix}:{state_name}:targets-overlap", t))

    # State 1: Initial load
    run_axe(page, axe_source, f"{prefix}:initial-load", violations, incomplete)
    _maybe_check_targets("initial-load")

    # State 2: Active search query
    if _run_search(page, "boiler"):
        run_axe(page, axe_source, f"{prefix}:search-active", violations, incomplete)
        _maybe_check_targets("search-active")
    else:
        extra_issues.append((f"{prefix}:search-active", "Could not find search input"))

    # State 3: Markdown reader view
    if _open_doc(page, "Boiler Manual Notes"):
        run_axe(page, axe_source, f"{prefix}:markdown-reader", violations, incomplete)
        _maybe_check_targets("markdown-reader")
    else:
        extra_issues.append((f"{prefix}:markdown-reader", "Could not open 'Boiler Manual Notes'"))

    # State 4: Markdown editor mode
    if _enter_edit_mode(page):
        run_axe(page, axe_source, f"{prefix}:markdown-editor", violations, incomplete)
        _maybe_check_targets("markdown-editor")
        _exit_edit_mode(page)
    else:
        extra_issues.append((f"{prefix}:markdown-editor", "Could not enter Markdown editor mode"))

    # State 5: PDF viewer view
    _run_search(page, "")
    if _open_doc(page, "Worcester Bosch Warranty") or _open_doc(page, "Boiler Warranty"):
        has_pdf_viewer = page.locator("iframe[title], object[type='application/pdf'], embed[type='application/pdf']").count() > 0
        if not has_pdf_viewer:
            extra_issues.append((f"{prefix}:pdf-viewer", "Expected titled <iframe> or embedded PDF viewer"))
        run_axe(page, axe_source, f"{prefix}:pdf-viewer", violations, incomplete)
        _maybe_check_targets("pdf-viewer")
    else:
        extra_issues.append((f"{prefix}:pdf-viewer", "Could not open sample PDF document"))

    # State 6: Open "New Note" <dialog> modal
    if _open_new_note_dialog(page):
        run_axe(page, axe_source, f"{prefix}:new-note-dialog", violations, incomplete)
        _maybe_check_targets("new-note-dialog")
        _close_open_dialog(page)
    else:
        extra_issues.append((f"{prefix}:new-note-dialog", "Could not open 'New Note' <dialog>"))


def main() -> None:
    if not AXE_JS_PATH.is_file():
        print(
            f"axe-core not found at {AXE_JS_PATH}; install axe-core in node_modules first.",
            file=sys.stderr,
        )
        sys.exit(2)

    axe_source = AXE_JS_PATH.read_text(encoding="utf-8")

    violations: list[dict] = []
    incomplete: list[dict] = []
    extra_issues: list[tuple[str, object]] = []

    with tempfile.TemporaryDirectory(prefix="refvault_a11y_") as tmp_str:
        vault_dir, db_path = _create_populated_temp_vault(Path(tmp_str))
        server, base_url = _start_webui_server(vault_dir, db_path)

        try:
            with sync_playwright() as p:
                browser = p.chromium.launch()

                audited_states: list[str] = []

                # 1. Mobile touch audit (390x844, has_touch=True) in LIGHT and DARK schemes
                # bypass_csp=True allows injecting axe.min.js without relaxing the server's strict CSP.
                for scheme in ("light", "dark"):
                    ctx = browser.new_context(
                        viewport={"width": 390, "height": 844},
                        has_touch=True,
                        is_mobile=True,
                        color_scheme=scheme,
                        bypass_csp=True,
                    )
                    page = ctx.new_page()
                    page.goto(base_url, wait_until="networkidle")
                    page.wait_for_timeout(250)
                    _audit_all_states(
                        page,
                        axe_source,
                        f"mobile-{scheme}",
                        violations,
                        incomplete,
                        extra_issues,
                        check_touch_targets=(scheme == "light"),
                    )
                    audited_states.append(f"mobile-{scheme} (6 states)")
                    ctx.close()

                # 2. Desktop audit (1280x800) in LIGHT and DARK schemes + Keyboard / Focus checks
                for scheme in ("light", "dark"):
                    ctx = browser.new_context(
                        viewport={"width": 1280, "height": 800},
                        color_scheme=scheme,
                        bypass_csp=True,
                    )
                    page = ctx.new_page()
                    page.goto(base_url, wait_until="networkidle")
                    page.wait_for_timeout(250)
                    _audit_all_states(
                        page,
                        axe_source,
                        f"desktop-{scheme}",
                        violations,
                        incomplete,
                        extra_issues,
                        check_touch_targets=False,
                    )
                    audited_states.append(f"desktop-{scheme} (6 states)")

                    if scheme == "light":
                        # 2a. First Tab must focus a visible skip link
                        page.goto(base_url, wait_until="networkidle")
                        page.wait_for_timeout(200)
                        page.keyboard.press("Tab")
                        first_focus = page.evaluate(
                            """() => {
                              const el = document.activeElement;
                              if (!el) return { tag: '', text: '', visible: false };
                              const r = el.getBoundingClientRect();
                              const s = getComputedStyle(el);
                              return {
                                tag: el.tagName,
                                href: el.getAttribute('href') || '',
                                text: (el.textContent || '').trim(),
                                visible: r.width > 10 && r.height > 10 && r.bottom > 0 && r.right > 0,
                                outlineWidth: s.outlineWidth,
                                outlineStyle: s.outlineStyle,
                              };
                            }"""
                        )
                        print("SKIP_LINK_CHECK:", json.dumps(first_focus))
                        if not (
                            first_focus.get("tag") == "A"
                            and "skip" in first_focus.get("text", "").lower()
                            and first_focus.get("visible")
                        ):
                            extra_issues.append(("keyboard:skip-link", first_focus))

                        # 2b. Activating "New Note" opens <dialog>, moves focus inside,
                        #     Escape closes it and returns focus to trigger button.
                        dialog_opened = _open_new_note_dialog(page, via_keyboard=True)
                        inside_dialog = page.evaluate(
                            "() => Boolean(document.activeElement && document.activeElement.closest('dialog[open]'))"
                        )
                        dialog_closed = _close_open_dialog(page)
                        returned_focus = page.evaluate(
                            """() => {
                              const el = document.activeElement;
                              if (!el) return { tag: '', label: '' };
                              return {
                                tag: el.tagName,
                                label: (el.getAttribute('aria-label') || el.textContent || '').trim(),
                              };
                            }"""
                        )
                        focus_returned_to_trigger = (
                            returned_focus.get("tag") == "BUTTON"
                            and "new note" in returned_focus.get("label", "").lower()
                        )
                        dialog_report = {
                            "dialogOpened": dialog_opened,
                            "insideDialog": inside_dialog,
                            "dialogClosed": dialog_closed,
                            "returnedFocus": returned_focus,
                            "focusReturnedToTrigger": focus_returned_to_trigger,
                        }
                        print("DIALOG_FOCUS_CHECK:", json.dumps(dialog_report))
                        if not (
                            dialog_opened
                            and inside_dialog
                            and dialog_closed
                            and focus_returned_to_trigger
                        ):
                            extra_issues.append(("keyboard:dialog-focus", dialog_report))

                    ctx.close()

                # 3. 320px Reflow check (WCAG 1.4.10 — 400% zoom on 1280px desktop)
                ctx = browser.new_context(viewport={"width": 320, "height": 640}, has_touch=True)
                page = ctx.new_page()
                page.goto(base_url, wait_until="networkidle")
                page.wait_for_timeout(200)

                def _check_reflow(state_name: str) -> None:
                    sw = page.evaluate(
                        "() => ({ scrollW: document.documentElement.scrollWidth, innerW: window.innerWidth })"
                    )
                    if sw["scrollW"] > sw["innerW"] + 1:
                        extra_issues.append((f"reflow-320:{state_name}", sw))

                _check_reflow("initial-load")
                if _run_search(page, "boiler"):
                    _check_reflow("search-active")
                if _open_doc(page, "Boiler Manual Notes"):
                    _check_reflow("markdown-reader")
                if _enter_edit_mode(page):
                    _check_reflow("markdown-editor")
                    _exit_edit_mode(page)
                _run_search(page, "")
                if _open_doc(page, "Worcester Bosch Warranty") or _open_doc(page, "Boiler Warranty"):
                    _check_reflow("pdf-viewer")
                if _open_new_note_dialog(page):
                    _check_reflow("new-note-dialog")
                    _close_open_dialog(page)
                ctx.close()

                # 4. prefers-reduced-motion: reduce & forced-colors: active checks
                ctx = browser.new_context(
                    viewport={"width": 390, "height": 844},
                    reduced_motion="reduce",
                    forced_colors="active",
                )
                page = ctx.new_page()
                page.goto(base_url, wait_until="networkidle")
                page.wait_for_timeout(200)
                motion_fc = page.evaluate(
                    """() => {
                      const btn = document.querySelector('button');
                      const inp = document.querySelector('input');
                      const bcs = btn ? getComputedStyle(btn) : null;
                      const ics = inp ? getComputedStyle(inp) : null;
                      const maxDurationMs = (str) => {
                        if (!str) return 0;
                        return Math.max(
                          ...str.split(',').map((part) => {
                            const p = part.trim();
                            if (p.endsWith('ms')) return parseFloat(p) || 0;
                            if (p.endsWith('s')) return (parseFloat(p) || 0) * 1000;
                            return 0;
                          })
                        );
                      };
                      return {
                        reducedMotionMatches: matchMedia('(prefers-reduced-motion: reduce)').matches,
                        forcedColorsMatches: matchMedia('(forced-colors: active)').matches,
                        buttonTransitionMs: bcs ? maxDurationMs(bcs.transitionDuration) : null,
                        buttonBorderStyle: bcs ? bcs.borderTopStyle : null,
                        inputBorderStyle: ics ? ics.borderTopStyle : null,
                      };
                    }"""
                )
                print("REDUCED_MOTION_FORCED_COLORS:", json.dumps(motion_fc))
                if not motion_fc.get("reducedMotionMatches") or not motion_fc.get("forcedColorsMatches"):
                    extra_issues.append(("prefs:media-queries", motion_fc))
                if (motion_fc.get("buttonTransitionMs") or 0) > 20:
                    extra_issues.append(("prefs:reduced-motion-duration", motion_fc))
                if motion_fc.get("buttonBorderStyle") == "none" or motion_fc.get("inputBorderStyle") == "none":
                    extra_issues.append(("prefs:forced-colors-borders", motion_fc))
                ctx.close()

                # 5. Screen-reader handoff smoke test (aria_snapshot + CDP AXTree + aria-live)
                ctx = browser.new_context(
                    viewport={"width": 390, "height": 844},
                    has_touch=True,
                    is_mobile=True,
                    color_scheme="light",
                )
                page = ctx.new_page()
                cdp = ctx.new_cdp_session(page)
                cdp.send("Accessibility.enable")
                page.goto(base_url, wait_until="networkidle")
                page.wait_for_timeout(250)

                # Attach MutationObserver to [aria-live] regions outside <dialog>
                live_setup = page.evaluate(
                    """() => {
                      window.__srAnnouncements = [];
                      const regions = Array.from(document.querySelectorAll('[aria-live]')).filter(
                        (el) => !el.closest('dialog')
                      );
                      if (regions.length === 0) return { found: 0 };
                      for (const region of regions) {
                        const record = () => {
                          const txt = (region.textContent || '').trim();
                          if (txt && window.__srAnnouncements[window.__srAnnouncements.length - 1] !== txt) {
                            window.__srAnnouncements.push(txt);
                          }
                        };
                        const obs = new MutationObserver(record);
                        obs.observe(region, { childList: true, characterData: true, subtree: true });
                      }
                      return {
                        found: regions.length,
                        politeness: regions.map((r) => r.getAttribute('aria-live')),
                      };
                    }"""
                )

                sr_checks: dict[str, object] = {"liveRegionSetup": live_setup}
                if live_setup.get("found", 0) == 0:
                    extra_issues.append(("sr:aria-live-missing", "No [aria-live] region found outside <dialog>"))

                # 5a. Playwright aria_snapshot on <body>
                body_snapshot = page.locator("body").aria_snapshot()
                snapshot_checks = {
                    "hasNavigation": "navigation" in body_snapshot,
                    "hasMain": "main" in body_snapshot,
                    "hasHeading": "heading" in body_snapshot,
                    "hasSearchOrTextbox": ("searchbox" in body_snapshot or "textbox" in body_snapshot or "search" in body_snapshot),
                    "hasNewNoteButton": "New Note" in body_snapshot,
                }
                sr_checks["bodyAriaSnapshot"] = snapshot_checks
                if not all(snapshot_checks.values()):
                    extra_issues.append(
                        (
                            "sr:body-aria-snapshot",
                            {"checks": snapshot_checks, "excerpt": body_snapshot[:500]},
                        )
                    )

                # 5b. CDP Accessibility.getFullAXTree — verify roles & accessible names
                full_ax_initial = cdp.send("Accessibility.getFullAXTree")
                ax_nodes = full_ax_initial.get("nodes", [])

                def _role(node: dict) -> str:
                    return str((node.get("role") or {}).get("value") or "")

                def _name(node: dict) -> str:
                    return str((node.get("name") or {}).get("value") or "").strip()

                h1_nodes = [
                    n for n in ax_nodes
                    if _role(n) == "heading"
                    and any(
                        prop.get("name") == "level" and (prop.get("value") or {}).get("value") == 1
                        for prop in n.get("properties", [])
                    )
                ]
                search_nodes = [
                    n for n in ax_nodes if _role(n) in ("searchbox", "textbox") and _name(n)
                ]
                new_note_nodes = [
                    n for n in ax_nodes
                    if _role(n) == "button" and "new note" in _name(n).lower()
                ]
                nav_nodes = [n for n in ax_nodes if _role(n) == "navigation"]
                main_nodes = [n for n in ax_nodes if _role(n) == "main"]

                ax_initial_summary = {
                    "hasH1WithName": any(bool(_name(n)) for n in h1_nodes),
                    "hasNamedSearchInput": len(search_nodes) > 0,
                    "hasNewNoteButton": len(new_note_nodes) > 0,
                    "hasNavigationLandmark": len(nav_nodes) > 0,
                    "hasMainLandmark": len(main_nodes) > 0,
                }
                sr_checks["axTreeInitial"] = ax_initial_summary
                if not all(ax_initial_summary.values()):
                    extra_issues.append(("sr:ax-tree-initial", ax_initial_summary))

                # 5c. Trigger search and document open -> verify [aria-live] polite announcements
                _run_search(page, "boiler")
                announcements_after_search = list(page.evaluate("() => window.__srAnnouncements"))
                sr_checks["announcementsAfterSearch"] = announcements_after_search
                if not announcements_after_search:
                    extra_issues.append(("sr:aria-live-search", "No polite announcement recorded after search"))

                _open_doc(page, "Boiler Manual Notes")
                announcements_after_open = list(page.evaluate("() => window.__srAnnouncements"))
                sr_checks["announcementsAfterOpen"] = announcements_after_open
                if len(announcements_after_open) <= len(announcements_after_search):
                    extra_issues.append(
                        (
                            "sr:aria-live-open-doc",
                            {
                                "before": announcements_after_search,
                                "after": announcements_after_open,
                            },
                        )
                    )

                # 5d. Open "New Note" <dialog> -> verify CDP AXTree role="dialog", accessible name, modal=true
                if _open_new_note_dialog(page):
                    full_ax_modal = cdp.send("Accessibility.getFullAXTree")
                    dialog_nodes = [
                        n for n in full_ax_modal.get("nodes", []) if _role(n) == "dialog"
                    ]
                    modal_true = any(
                        any(
                            prop.get("name") == "modal"
                            and (prop.get("value") or {}).get("value") is True
                            for prop in n.get("properties", [])
                        )
                        for n in dialog_nodes
                    )
                    dialog_named = any(bool(_name(n)) for n in dialog_nodes)
                    dialog_snapshot = page.locator("dialog[open]").aria_snapshot()
                    sr_checks["newNoteDialogAX"] = {
                        "dialogFound": len(dialog_nodes) > 0,
                        "dialogNamed": dialog_named,
                        "modalTrue": modal_true,
                        "snapshotHasHeadingAndControls": (
                            "heading" in dialog_snapshot and "button" in dialog_snapshot
                        ),
                    }
                    if not all(sr_checks["newNoteDialogAX"].values()):
                        extra_issues.append(("sr:new-note-dialog-ax", sr_checks["newNoteDialogAX"]))
                    _close_open_dialog(page)
                else:
                    extra_issues.append(("sr:new-note-dialog-open", "Could not open 'New Note' <dialog>"))

                print("SR_HANDOFF_SMOKE_TEST:", json.dumps(sr_checks, ensure_ascii=False))
                print("AUDITED_PROFILES:", json.dumps(audited_states))
                ctx.close()
                browser.close()
        finally:
            server.shutdown()
            server.server_close()

    print(f"\nAXE VIOLATIONS: {len(violations)}")
    for v in violations:
        print(f"  [{v['impact']}] {v['state']} -> {v['id']}: {v['help']} ({v['node_count']} nodes)")
        for n in v["nodes"][:2]:
            print(f"      target={n['target']} html={n['html']}")

    if incomplete:
        print(f"\nAXE INCOMPLETE (color-contrast needs manual review): {len(incomplete)}")
        for inc in incomplete[:10]:
            print(" ", inc)

    if extra_issues:
        print(f"\nEXTRA A11Y ISSUES: {len(extra_issues)}")
        for item in extra_issues:
            print(" ", item)

    if violations or extra_issues:
        sys.exit(1)
    print(
        "\nPASS: Zero axe-core violations and zero extra accessibility issues across "
        "all states, themes, viewports, and screen-reader handoff checks!"
    )


if __name__ == "__main__":
    main()
