#!/usr/bin/env python3
"""Automated accessibility & screen-reader handoff audit for cdp-brain Offline-First PWA.

Serves `pwa/` on an ephemeral `127.0.0.1:0` static HTTP server (with proper MIME types
for `.webmanifest`, `.js`, and `.mjs`) and validates:
  - PWA basics: `manifest.webmanifest` (valid JSON, `name == "cdp-brain"`,
    `display: standalone`, valid `share_target` with `action`/`method`/`params`,
    reachable icons) and `sw.js` (`200 OK` with `CACHE_NAME = cdp-brain-pwa-v10`)
  - axe-core WCAG 2.0 / 2.1 / 2.2 Level A, AA, and best-practice tags (`bypass_csp=True`)
  - Mobile (390x844, has_touch=True) and Desktop (1280x800) in Light & Dark modes
  - Key PWA states (9 states): initial load (starter vault seeded in IndexedDB; mobile
    starts in list view with reader hidden), expanded collapsible `#filters-drawer`
    (`#folder-filter` & `#tag-filter`), live pill search active, plain-text/Markdown
    reader (mobile detail view with `#back-to-list-btn`), plain-text/Markdown editor,
    open `#move-note-dialog`, open `#delete-doc-dialog`, open `#new-note-dialog`, and
    open `#settings-dialog` (with expanded `<details>` OAuth setup guide)
  - Mobile touch target size (>=48x48px across all visible controls including
    `#mobile-bottom-bar`, `#fav-strip`, `#filters-drawer` controls, checklist
    labels/checkboxes, and attachment controls) and zero overlap between visible
    controls (allowing the fixed `#mobile-bottom-bar` to overlay scrolled-underneath
    body items while strictly enforcing 0 overlaps inside `#mobile-bottom-bar` and 0
    overlaps between normal page controls, plus open `<dialog>` scoping)
  - Sticky `#mobile-bottom-bar` responsive check: visible at 390x844 (4 >=48x48px
    buttons, 0 internal overlaps, and `#mob-new-btn` dialog focus return) and hidden
    at 1280x800
  - 320px reflow (WCAG 1.4.10) with zero horizontal overflow across all states
  - Keyboard first-Tab skip link visibility + focus outline, ALL 4 `<dialog>`s
    (`#new-note-dialog`, `#settings-dialog`, `#move-note-dialog`, `#delete-doc-dialog`)
    focus-inside, Escape dismissal, and focus return to their trigger buttons, plus
    desktop `#filters-drawer` `#fav-filter-btn` toggle check
  - `prefers-reduced-motion: reduce` and `forced-colors: active` behavior
  - Screen-reader handoff: Playwright `aria_snapshot()`, CDP `Accessibility.getFullAXTree`
    (named landmarks, h1, controls, and `modal: true` + named dialog role on all 4 open
    `<dialog>`s), `[aria-live]` `MutationObserver` announcements on search and
    document open, Favourites toggle checks (`#fav-btn` and `#mob-fav-btn` /
    `#fav-filter-btn`), and interactive Checklist checks (`"Eurostar Packing Checklist"`
    `#doc-checklist-section` checkbox toggle + `[aria-live="polite"]` announcement +
    `#add-checklist-input`)
"""

from __future__ import annotations

import functools
import http.server
import json
import re
import sys
import threading
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

from playwright.sync_api import Locator, Page, sync_playwright

REPO_ROOT = Path(__file__).resolve().parent.parent
PWA_DIR = REPO_ROOT / "pwa"
AXE_JS_PATH = REPO_ROOT / "node_modules" / "axe-core" / "axe.min.js"
EXPECTED_MANIFEST_NAME = "cdp-brain"
EXPECTED_SW_CACHE_NAME = "cdp-brain-pwa-v10"
TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa", "best-practice"]


class _PWAStaticHandler(http.server.SimpleHTTPRequestHandler):
    """Static handler with explicit MIME types for PWA assets and quiet logging."""

    extensions_map = {
        **http.server.SimpleHTTPRequestHandler.extensions_map,
        ".webmanifest": "application/manifest+json; charset=utf-8",
        ".js": "text/javascript; charset=utf-8",
        ".mjs": "text/javascript; charset=utf-8",
        ".css": "text/css; charset=utf-8",
        ".html": "text/html; charset=utf-8",
        ".svg": "image/svg+xml",
        ".png": "image/png",
        ".json": "application/json; charset=utf-8",
    }

    def log_message(self, format: str, *args: object) -> None:  # noqa: A002
        return


def _start_pwa_server(pwa_dir: Path) -> tuple[http.server.ThreadingHTTPServer, str]:
    """Start a ThreadingHTTPServer serving *pwa_dir* on `127.0.0.1:0`."""
    handler_cls = functools.partial(_PWAStaticHandler, directory=str(pwa_dir))
    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), handler_cls)
    port = server.server_address[1]
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    return server, f"http://127.0.0.1:{port}/"


def _fetch_url(url: str) -> tuple[int, str, bytes]:
    with urllib.request.urlopen(url, timeout=5) as resp:
        status = getattr(resp, "status", resp.getcode())
        content_type = resp.headers.get("Content-Type", "")
        body = resp.read()
        return int(status), content_type, body


def _check_pwa_basics(base_url: str, extra_issues: list[tuple[str, object]]) -> None:
    """Validate `manifest.webmanifest`, referenced icons, and `sw.js`."""
    report: dict[str, object] = {}

    manifest_url = urllib.parse.urljoin(base_url, "manifest.webmanifest")
    try:
        status, ctype, raw = _fetch_url(manifest_url)
        manifest = json.loads(raw.decode("utf-8"))
        icons = manifest.get("icons") if isinstance(manifest, dict) else None
        icon_results: list[dict[str, object]] = []
        all_icons_ok = isinstance(icons, list) and len(icons) > 0
        if isinstance(icons, list):
            for icon in icons:
                src = icon.get("src", "") if isinstance(icon, dict) else ""
                if not src:
                    all_icons_ok = False
                    icon_results.append({"src": src, "ok": False, "error": "missing src"})
                    continue
                icon_url = urllib.parse.urljoin(manifest_url, src)
                try:
                    istatus, ictype, ibody = _fetch_url(icon_url)
                    ok = istatus == 200 and len(ibody) > 0
                    if not ok:
                        all_icons_ok = False
                    icon_results.append(
                        {"src": src, "status": istatus, "contentType": ictype, "bytes": len(ibody), "ok": ok}
                    )
                except Exception as exc:  # noqa: BLE001
                    all_icons_ok = False
                    icon_results.append({"src": src, "ok": False, "error": str(exc)})

        share_target = manifest.get("share_target") if isinstance(manifest, dict) else None
        share_target_params = (
            share_target.get("params") if isinstance(share_target, dict) else None
        )
        share_target_action = (
            share_target.get("action") if isinstance(share_target, dict) else None
        )
        share_target_method = (
            share_target.get("method") if isinstance(share_target, dict) else None
        )
        share_target_ok = (
            isinstance(share_target, dict)
            and isinstance(share_target_action, str)
            and bool(share_target_action.strip())
            and isinstance(share_target_method, str)
            and share_target_method.strip().upper() in ("GET", "POST")
            and isinstance(share_target_params, dict)
            and any(k in share_target_params for k in ("title", "text", "url", "files"))
        )

        manifest_ok = (
            status == 200
            and ("manifest+json" in ctype.lower() or "json" in ctype.lower())
            and isinstance(manifest, dict)
            and manifest.get("name") == EXPECTED_MANIFEST_NAME
            and manifest.get("display") == "standalone"
            and all_icons_ok
            and share_target_ok
        )
        report["manifest"] = {
            "status": status,
            "contentType": ctype,
            "name": manifest.get("name") if isinstance(manifest, dict) else None,
            "expectedName": EXPECTED_MANIFEST_NAME,
            "display": manifest.get("display") if isinstance(manifest, dict) else None,
            "shareTarget": {
                "action": share_target_action,
                "method": share_target_method,
                "paramKeys": sorted(share_target_params.keys())
                if isinstance(share_target_params, dict)
                else [],
                "ok": share_target_ok,
            },
            "icons": icon_results,
            "ok": manifest_ok,
        }
        if not manifest_ok:
            extra_issues.append(("pwa:manifest", report["manifest"]))
    except Exception as exc:  # noqa: BLE001
        report["manifest"] = {"ok": False, "error": str(exc)}
        extra_issues.append(("pwa:manifest", report["manifest"]))

    sw_url = urllib.parse.urljoin(base_url, "sw.js")
    try:
        status, ctype, raw = _fetch_url(sw_url)
        sw_text = raw.decode("utf-8", errors="replace")
        cache_match = re.search(r"\bCACHE_NAME\s*=\s*['\"]([^'\"]+)['\"]", sw_text)
        cache_name = cache_match.group(1) if cache_match else None
        sw_ok = (
            status == 200
            and "javascript" in ctype.lower()
            and cache_name == EXPECTED_SW_CACHE_NAME
        )
        report["serviceWorker"] = {
            "status": status,
            "contentType": ctype,
            "cacheName": cache_name,
            "expectedCacheName": EXPECTED_SW_CACHE_NAME,
            "ok": sw_ok,
        }
        if not sw_ok:
            extra_issues.append(("pwa:sw", report["serviceWorker"]))
    except Exception as exc:  # noqa: BLE001
        report["serviceWorker"] = {"ok": False, "error": str(exc)}
        extra_issues.append(("pwa:sw", report["serviceWorker"]))

    print("PWA_BASICS_CHECK:", json.dumps(report, ensure_ascii=False))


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
  const isHiddenEl = (el) => {
    const s = getComputedStyle(el);
    if (s.display === 'none' || s.visibility === 'hidden' || s.opacity === '0') return true;
    if (s.clip === 'rect(0px, 0px, 0px, 0px)' || s.clipPath === 'inset(50%)') return true;
    if (
      el.classList.contains('visually-hidden') ||
      el.classList.contains('sr-only') ||
      el.classList.contains('skip-link') ||
      el.closest('.visually-hidden, .sr-only, [hidden]')
    ) return true;
    const r = el.getBoundingClientRect();
    return r.width <= 1 && r.height <= 1;
  };

  const sel = 'button, select, textarea, input:not([type="hidden"]), summary, nav a[href], header a[href], footer a[href], #fav-strip a[href], #doc-attachments-section a[href], a.btn, a.button, a[target="_blank"], a[download], label';
  const els = Array.from(document.querySelectorAll(sel));
  const rects = [];
  const sizeIssues = [];
  const overlaps = [];

  const openDlg = document.querySelector('dialog[open]');

  for (const el of els) {
    if (el.tagName === 'INPUT' && (el.type === 'checkbox' || el.type === 'radio')) {
      // When a visible associated <label> acts as the accessible touch target for a
      // checkbox/radio (e.g., checklist rows and confirmation checkboxes), audit the
      // <label> hit box instead of the inner native indicator. Still audit standalone
      // checkboxes/radios that lack a visible <label>.
      const assocLabels = el.labels ? Array.from(el.labels).filter((l) => !isHiddenEl(l)) : [];
      if (assocLabels.length > 0) continue;
    }

    if (el.tagName === 'LABEL') {
      // Treat <label> as a touch target when it proxies a visually hidden file input,
      // activates a checkbox/radio (including interactive checklist items), or carries
      // button styling.
      const ctrl = el.control;
      const isFileProxy = Boolean(ctrl && ctrl.type === 'file' && isHiddenEl(ctrl));
      const isCheckProxy = Boolean(
        ctrl && (ctrl.type === 'checkbox' || ctrl.type === 'radio') && !ctrl.disabled
      );
      const isStyledBtn =
        el.classList.contains('btn') ||
        el.classList.contains('button') ||
        el.classList.contains('file-label') ||
        el.classList.contains('file-upload-label');
      if (!isFileProxy && !isCheckProxy && !isStyledBtn) continue;
      if (ctrl && ctrl.type === 'file' && !isHiddenEl(ctrl)) continue;
    }

    if (el.disabled) continue;
    if (isHiddenEl(el)) continue;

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

    const inBottomBar = Boolean(el.closest('#mobile-bottom-bar'));

    rects.push({
      el,
      label,
      tag: el.tagName,
      inBottomBar,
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
      if (a.el.contains(b.el) || b.el.contains(a.el)) continue;
      // Allow ignoring fixed #mobile-bottom-bar overlap with scrolled-underneath body items,
      // while still strictly enforcing zero overlaps within #mobile-bottom-bar and zero
      // overlaps between normal page controls.
      if (a.inBottomBar !== b.inBottomBar) continue;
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


MOBILE_BOTTOM_BAR_CHECK_JS = """() => {
  const bar = document.querySelector('#mobile-bottom-bar');
  if (!bar) {
    return {
      found: false,
      visible: false,
      position: '',
      buttonCount: 0,
      buttons: [],
      sizeIssues: [],
      overlaps: [],
    };
  }
  const s = getComputedStyle(bar);
  const br = bar.getBoundingClientRect();
  const visible = (
    s.display !== 'none' &&
    s.visibility !== 'hidden' &&
    s.opacity !== '0' &&
    !bar.hidden &&
    br.width > 0 &&
    br.height > 0
  );
  const btns = Array.from(bar.querySelectorAll('button')).filter((btn) => {
    const bs = getComputedStyle(btn);
    const r = btn.getBoundingClientRect();
    return (
      bs.display !== 'none' &&
      bs.visibility !== 'hidden' &&
      !btn.hidden &&
      r.width > 0 &&
      r.height > 0
    );
  });
  const rects = [];
  const sizeIssues = [];
  const overlaps = [];
  for (const btn of btns) {
    const r = btn.getBoundingClientRect();
    const label = (btn.getAttribute('aria-label') || btn.textContent || btn.id || 'BUTTON')
      .trim()
      .replace(/\\s+/g, ' ');
    rects.push({
      id: btn.id || '',
      label,
      left: r.left,
      top: r.top,
      right: r.right,
      bottom: r.bottom,
      w: Math.round(r.width),
      h: Math.round(r.height),
    });
    if (r.width < 47.5 || r.height < 47.5) {
      sizeIssues.push({ id: btn.id || '', label, w: Math.round(r.width), h: Math.round(r.height) });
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
  return {
    found: true,
    visible,
    position: s.position,
    buttonCount: rects.length,
    buttons: rects.map(({ id, label, w, h }) => ({ id, label, w, h })),
    sizeIssues,
    overlaps,
  };
}"""


def _check_mobile_bottom_bar(
    page: Page,
    *,
    expect_visible: bool,
    label: str,
    extra_issues: list[tuple[str, object]],
) -> dict[str, object]:
    """Verify `#mobile-bottom-bar` visibility, 4 >=48x48px buttons, and 0 internal overlaps."""
    res = page.evaluate(MOBILE_BOTTOM_BAR_CHECK_JS)
    if expect_visible:
        ok = (
            bool(res.get("found"))
            and bool(res.get("visible"))
            and res.get("buttonCount") == 4
            and len(res.get("sizeIssues", [])) == 0
            and len(res.get("overlaps", [])) == 0
        )
    else:
        ok = bool(res.get("found")) and not bool(res.get("visible"))
    res["expectedVisible"] = expect_visible
    res["ok"] = ok
    if not ok:
        extra_issues.append((f"mobile-bottom-bar:{label}", res))
    return res


def _scroll_center_if_needed(loc: Locator) -> None:
    """Scroll normal-flow controls to viewport center so fixed bottom bar cannot intercept clicks."""
    try:
        loc.evaluate(
            """(el) => {
              if (!el.closest('#mobile-bottom-bar') && !el.closest('dialog[open]')) {
                el.scrollIntoView({ block: 'center', inline: 'nearest' });
              }
            }"""
        )
    except Exception:  # noqa: BLE001
        pass


def _wait_for_vault_ready(page: Page) -> None:
    """Wait until the PWA finishes seeding IndexedDB and renders starter documents."""
    try:
        page.locator('button:has-text("Boiler Manual Notes")').first.wait_for(
            state="visible", timeout=5000
        )
    except Exception:  # noqa: BLE001
        pass
    page.wait_for_timeout(200)


def _attach_pageerror_collector(page: Page, label: str, extra_issues: list[tuple[str, object]]) -> None:
    page.on("pageerror", lambda err: extra_issues.append((f"{label}:pageerror", str(err))))


def _is_mobile_viewport(page: Page) -> bool:
    vp = page.viewport_size
    return bool(vp and vp.get("width", 1280) < 900)


def _return_to_list_if_needed(page: Page) -> bool:
    """On mobile detail view (< 900px), tap `#back-to-list-btn` to return to the list view."""
    back_btn = page.locator("#back-to-list-btn")
    if back_btn.count() > 0 and back_btn.first.is_visible():
        _scroll_center_if_needed(back_btn.first)
        back_btn.first.click()
        try:
            back_btn.first.wait_for(state="hidden", timeout=3000)
        except Exception:  # noqa: BLE001
            pass
        page.wait_for_timeout(200)
        return True
    return False


def _set_filters_drawer_open(page: Page, desired_open: bool) -> bool:
    """Expand or collapse `#filters-drawer` via `#filters-toggle-btn` and verify `aria-expanded`."""
    _return_to_list_if_needed(page)
    toggle = page.locator("#filters-toggle-btn")
    if toggle.count() == 0 or not toggle.first.is_visible():
        return False
    currently_expanded = toggle.first.get_attribute("aria-expanded") == "true"
    if currently_expanded != desired_open:
        _scroll_center_if_needed(toggle.first)
        toggle.first.click()
        page.wait_for_timeout(200)
    final_expanded = toggle.first.get_attribute("aria-expanded") == "true"
    drawer = page.locator("#filters-drawer")
    if desired_open:
        drawer_visible = drawer.count() > 0 and drawer.first.is_visible()
        folder = page.locator("#folder-filter")
        tag = page.locator("#tag-filter")
        folder_visible = folder.count() > 0 and folder.first.is_visible()
        tag_visible = tag.count() > 0 and tag.first.is_visible()
        return final_expanded and drawer_visible and folder_visible and tag_visible
    drawer_hidden = drawer.count() == 0 or not drawer.first.is_visible()
    return (not final_expanded) and drawer_hidden


def _locate_fav_filter_button(page: Page) -> tuple[Locator | None, bool]:
    """Return the active Favourites filter toggle (`#mob-fav-btn` on mobile, `#fav-filter-btn` on desktop).

    When `#fav-filter-btn` lives inside the collapsible `#filters-drawer` on desktop,
    automatically expands `#filters-toggle-btn` so the button is visible and returns
    `expanded_drawer=True` so callers can collapse it cleanly afterward.
    """
    mob_fav = page.locator("#mob-fav-btn")
    if mob_fav.count() > 0 and mob_fav.first.is_visible():
        return mob_fav.first, False

    fav_filter = page.locator("#fav-filter-btn")
    if fav_filter.count() > 0 and fav_filter.first.is_visible():
        return fav_filter.first, False

    if _set_filters_drawer_open(page, True):
        if fav_filter.count() > 0 and fav_filter.first.is_visible():
            return fav_filter.first, True
        _set_filters_drawer_open(page, False)

    return None, False


def _locate_search_input(page: Page) -> Locator | None:
    for locator in (
        page.locator("#search-input"),
        page.get_by_role("searchbox"),
        page.locator('form[role="search"] input'),
    ):
        if locator.count() > 0:
            return locator.first
    return None


def _run_search(page: Page, query: str) -> bool:
    """Return to mobile list view if needed, fill `#search-input`, press Enter, and wait for debounce."""
    _return_to_list_if_needed(page)
    inp = _locate_search_input(page)
    if inp is None or not inp.is_visible():
        return False
    _scroll_center_if_needed(inp)
    inp.fill(query)
    inp.press("Enter")
    page.wait_for_timeout(300)
    return True


def _open_doc(page: Page, title_text: str) -> bool:
    """Click a visible document item in the vault document list matching *title_text*.

    Returns to mobile list view first if currently in detail view, then taps the note
    card and waits for `#reader-heading` (plus `#back-to-list-btn` on mobile) to become
    visible.
    """
    _return_to_list_if_needed(page)
    candidates = [
        page.locator(f'#doc-list button:has-text("{title_text}")'),
        page.locator(f'ul button:has-text("{title_text}")'),
        page.locator(f'li button:has-text("{title_text}")'),
        page.get_by_role("button", name=re.compile(re.escape(title_text), re.I)),
        page.locator(f'a:has-text("{title_text}")'),
    ]
    for loc in candidates:
        for i in range(loc.count()):
            candidate = loc.nth(i)
            if candidate.is_visible():
                _scroll_center_if_needed(candidate)
                candidate.click()
                try:
                    page.locator("#reader-heading").first.wait_for(state="visible", timeout=3000)
                except Exception:  # noqa: BLE001
                    return False
                if _is_mobile_viewport(page):
                    try:
                        page.locator("#back-to-list-btn").first.wait_for(state="visible", timeout=3000)
                    except Exception:  # noqa: BLE001
                        return False
                page.wait_for_timeout(200)
                return True
    return False


def _enter_edit_mode(page: Page) -> bool:
    for btn in (
        page.locator("#edit-btn"),
        page.get_by_role("button", name=re.compile(r"^edit(\s+note|\s+markdown)?$", re.I)),
        page.locator('button:has-text("Edit")'),
    ):
        if btn.count() > 0 and btn.first.is_visible():
            _scroll_center_if_needed(btn.first)
            btn.first.click()
            page.wait_for_timeout(200)
            return page.locator("textarea:visible").count() > 0
    return False


def _exit_edit_mode(page: Page) -> None:
    for btn in (
        page.locator("#cancel-edit-btn"),
        page.get_by_role("button", name=re.compile(r"^cancel(\s+edit)?$", re.I)),
        page.locator('button:has-text("Cancel")'),
    ):
        if btn.count() > 0 and btn.first.is_visible():
            _scroll_center_if_needed(btn.first)
            btn.first.click()
            page.wait_for_timeout(150)
            return


def _locate_new_note_button(page: Page) -> Locator | None:
    """Return whichever 'New Note' trigger button is visible on the active viewport.

    On mobile (< 900px) `#mob-new-btn` inside `#mobile-bottom-bar` is visible while
    `#new-note-btn` in the desktop header is hidden; on desktop (>= 900px) the
    reverse holds. Checking visibility ensures dialog audits and focus-return checks
    target the active trigger seamlessly across viewports.
    """
    for loc in (
        page.locator("#mob-new-btn"),
        page.locator("#new-note-btn"),
        page.get_by_role("button", name=re.compile(r"new(\s+note)?", re.I)),
        page.locator('button:has-text("New Note")'),
    ):
        for i in range(loc.count()):
            candidate = loc.nth(i)
            if candidate.is_visible():
                return candidate
    return None


def _locate_settings_button(page: Page) -> Locator | None:
    for loc in (
        page.locator("#settings-btn"),
        page.locator("#open-settings-btn"),
        page.locator('button[aria-controls="settings-dialog"]'),
        page.get_by_role("button", name=re.compile(r"^(settings|connect drive|drive settings)$", re.I)),
        page.get_by_role("button", name=re.compile(r"settings|connect drive", re.I)),
        page.locator('button:has-text("Settings")'),
        page.locator('button:has-text("Connect Drive")'),
    ):
        for i in range(loc.count()):
            candidate = loc.nth(i)
            if candidate.is_visible():
                return candidate
    return None


def _locate_rename_move_button(page: Page) -> Locator | None:
    for loc in (
        page.locator("#rename-move-btn"),
        page.get_by_role("button", name=re.compile(r"^move(\s*/\s*rename)?$|rename\s*/\s*move", re.I)),
        page.locator('button:has-text("Move / Rename")'),
        page.locator('button:has-text("Move")'),
    ):
        if loc.count() > 0 and loc.first.is_visible():
            return loc.first
    return None


def _locate_delete_doc_button(page: Page) -> Locator | None:
    for loc in (
        page.locator("#delete-doc-btn"),
        page.get_by_role("button", name=re.compile(r"^delete(\s+note|\s+doc|\s+document)?$", re.I)),
        page.locator('button:has-text("Delete")'),
    ):
        if loc.count() > 0 and loc.first.is_visible():
            return loc.first
    return None


def _open_dialog_via_trigger(
    page: Page,
    trigger: Locator | None,
    dialog_selector: str,
    *,
    via_keyboard: bool = False,
) -> bool:
    if trigger is None:
        return False
    _scroll_center_if_needed(trigger)
    if via_keyboard:
        trigger.focus()
        page.keyboard.press("Enter")
    else:
        trigger.click()
    page.wait_for_timeout(200)
    return bool(
        page.evaluate(
            "(sel) => Boolean(document.querySelector(sel + '[open]'))",
            dialog_selector,
        )
    )


def _expand_settings_oauth_details(page: Page) -> bool:
    """Expand the `<details>` OAuth setup guide inside the open `#settings-dialog`."""
    details = page.locator("#settings-dialog[open] details, dialog[open] details")
    if details.count() == 0:
        return False
    is_open = bool(
        page.evaluate("() => Boolean(document.querySelector('dialog[open] details[open]'))")
    )
    if not is_open:
        summary = page.locator("#settings-dialog[open] details > summary, dialog[open] details > summary")
        if summary.count() == 0:
            return False
        summary.first.click()
        page.wait_for_timeout(150)
    return bool(
        page.evaluate("() => Boolean(document.querySelector('dialog[open] details[open]'))")
    )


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
    extra_issues: list[tuple[str, object]],
    *,
    check_touch_targets: bool = False,
) -> None:
    """Run axe-core (and optional mobile target/overlap checks) across all 9 key PWA states."""

    def _maybe_check_targets(state_name: str) -> None:
        if not check_touch_targets:
            return
        t = page.evaluate(TARGET_AND_OVERLAP_JS)
        if t["sizeIssues"] or t["overlaps"] or t["overflow"]:
            extra_issues.append((f"{prefix}:{state_name}:targets-overlap", t))

    # State 1: Initial load (starter vault seeded in IndexedDB; mobile starts in list view)
    if _is_mobile_viewport(page):
        list_visible = page.locator("#doc-list").count() > 0 and page.locator("#doc-list").first.is_visible()
        reader_visible = (
            page.locator("#reader-heading").count() > 0
            and page.locator("#reader-heading").first.is_visible()
        )
        if not list_visible or reader_visible:
            extra_issues.append(
                (
                    f"{prefix}:initial-load:mobile-list-view",
                    {"listVisible": list_visible, "readerVisible": reader_visible},
                )
            )
    run_axe(page, axe_source, f"{prefix}:initial-load", violations, incomplete)
    _maybe_check_targets("initial-load")

    # State 2: Collapsible `#filters-drawer` expanded (`#folder-filter` & `#tag-filter` audited), then collapsed
    filters_toggle = page.locator("#filters-toggle-btn")
    initial_filters_expanded = (
        filters_toggle.count() > 0 and filters_toggle.first.get_attribute("aria-expanded") == "true"
    )
    if initial_filters_expanded:
        extra_issues.append(
            (f"{prefix}:filters-drawer:initial", "#filters-toggle-btn should start with aria-expanded='false'")
        )
    if _set_filters_drawer_open(page, True):
        run_axe(page, axe_source, f"{prefix}:filters-drawer", violations, incomplete)
        _maybe_check_targets("filters-drawer")
        if not _set_filters_drawer_open(page, False):
            extra_issues.append(
                (f"{prefix}:filters-drawer:collapse", "Could not collapse '#filters-drawer' cleanly")
            )
    else:
        extra_issues.append(
            (f"{prefix}:filters-drawer:expand", "Could not expand '#filters-drawer' via '#filters-toggle-btn'")
        )

    # State 3: Active live pill search query
    if _run_search(page, "boiler"):
        run_axe(page, axe_source, f"{prefix}:search-active", violations, incomplete)
        _maybe_check_targets("search-active")
    else:
        extra_issues.append((f"{prefix}:search-active", "Could not find search input"))

    # State 4: Plain-text / Markdown reader view (opens detail view on mobile)
    if _open_doc(page, "Boiler Manual Notes"):
        run_axe(page, axe_source, f"{prefix}:markdown-reader", violations, incomplete)
        _maybe_check_targets("markdown-reader")
    else:
        extra_issues.append((f"{prefix}:markdown-reader", "Could not open 'Boiler Manual Notes'"))

    # State 5: Plain-text / Markdown editor mode
    if _enter_edit_mode(page):
        run_axe(page, axe_source, f"{prefix}:markdown-editor", violations, incomplete)
        _maybe_check_targets("markdown-editor")
        _exit_edit_mode(page)
    else:
        extra_issues.append((f"{prefix}:markdown-editor", "Could not enter Markdown editor mode"))

    # State 6: Open `#move-note-dialog` modal (close via Escape without renaming)
    if _open_dialog_via_trigger(page, _locate_rename_move_button(page), "#move-note-dialog"):
        run_axe(page, axe_source, f"{prefix}:move-note-dialog", violations, incomplete)
        _maybe_check_targets("move-note-dialog")
        _close_open_dialog(page)
    else:
        extra_issues.append((f"{prefix}:move-note-dialog", "Could not open '#move-note-dialog'"))

    # State 7: Open `#delete-doc-dialog` modal (close via Escape without deleting)
    if _open_dialog_via_trigger(page, _locate_delete_doc_button(page), "#delete-doc-dialog"):
        run_axe(page, axe_source, f"{prefix}:delete-doc-dialog", violations, incomplete)
        _maybe_check_targets("delete-doc-dialog")
        _close_open_dialog(page)
    else:
        extra_issues.append((f"{prefix}:delete-doc-dialog", "Could not open '#delete-doc-dialog'"))

    # On mobile, click `#back-to-list-btn` before returning to list/search states
    _return_to_list_if_needed(page)

    # Clear active search filter before global modal audits
    _run_search(page, "")

    # State 8: Open `#new-note-dialog` modal
    if _open_dialog_via_trigger(page, _locate_new_note_button(page), "#new-note-dialog"):
        run_axe(page, axe_source, f"{prefix}:new-note-dialog", violations, incomplete)
        _maybe_check_targets("new-note-dialog")
        _close_open_dialog(page)
    else:
        extra_issues.append((f"{prefix}:new-note-dialog", "Could not open '#new-note-dialog'"))

    # State 9: Open `#settings-dialog` modal with expanded `<details>` OAuth setup guide
    if _open_dialog_via_trigger(page, _locate_settings_button(page), "#settings-dialog"):
        details_expanded = _expand_settings_oauth_details(page)
        if not details_expanded:
            extra_issues.append(
                (f"{prefix}:settings-dialog:details", "Could not expand OAuth <details> guide inside #settings-dialog")
            )
        run_axe(page, axe_source, f"{prefix}:settings-dialog", violations, incomplete)
        _maybe_check_targets("settings-dialog")
        _close_open_dialog(page)
    else:
        extra_issues.append((f"{prefix}:settings-dialog", "Could not open '#settings-dialog'"))


def _check_dialog_keyboard_cycle(
    page: Page,
    trigger: Locator | None,
    dialog_selector: str,
    label: str,
    extra_issues: list[tuple[str, object]],
) -> dict[str, object]:
    """Verify keyboard open -> focus inside `<dialog>` -> Escape close -> focus return to trigger."""
    dialog_opened = _open_dialog_via_trigger(page, trigger, dialog_selector, via_keyboard=True)
    inside_dialog = bool(
        page.evaluate(
            "(sel) => Boolean(document.activeElement && document.activeElement.closest(sel + '[open]'))",
            dialog_selector,
        )
    )
    dialog_closed = _close_open_dialog(page)
    returned_focus = page.evaluate(
        """() => {
          const el = document.activeElement;
          if (!el) return { tag: '', id: '', label: '' };
          return {
            tag: el.tagName,
            id: el.id || '',
            label: (el.getAttribute('aria-label') || el.textContent || '').trim(),
          };
        }"""
    )
    focus_returned_to_trigger = bool(
        trigger is not None and trigger.evaluate("(el) => el === document.activeElement")
    )
    report = {
        "dialog": dialog_selector,
        "dialogOpened": dialog_opened,
        "insideDialog": inside_dialog,
        "dialogClosed": dialog_closed,
        "returnedFocus": returned_focus,
        "focusReturnedToTrigger": focus_returned_to_trigger,
    }
    if not (dialog_opened and inside_dialog and dialog_closed and focus_returned_to_trigger):
        extra_issues.append((f"keyboard:{label}", report))
    return report


def main() -> None:
    if not PWA_DIR.is_dir() or not (PWA_DIR / "index.html").is_file():
        print(
            f"PWA directory or index.html not found at {PWA_DIR}.",
            file=sys.stderr,
        )
        sys.exit(2)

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

    server, base_url = _start_pwa_server(PWA_DIR)

    try:
        # 0. Verify PWA static assets: manifest.webmanifest + icons + sw.js
        _check_pwa_basics(base_url, extra_issues)

        with sync_playwright() as p:
            browser = p.chromium.launch()
            audited_states: list[str] = []
            mobile_bar_report: dict[str, object] = {}

            # 1. Mobile touch audit (390x844, has_touch=True) in LIGHT and DARK schemes
            for scheme in ("light", "dark"):
                ctx = browser.new_context(
                    viewport={"width": 390, "height": 844},
                    has_touch=True,
                    is_mobile=True,
                    color_scheme=scheme,
                    bypass_csp=True,
                )
                page = ctx.new_page()
                _attach_pageerror_collector(page, f"mobile-{scheme}", extra_issues)
                page.goto(base_url, wait_until="networkidle")
                _wait_for_vault_ready(page)
                if scheme == "light":
                    mobile_bar_report["mobile390"] = _check_mobile_bottom_bar(
                        page,
                        expect_visible=True,
                        label="mobile-390x844",
                        extra_issues=extra_issues,
                    )
                    mobile_bar_report["mobileNewNoteDialogFocus"] = _check_dialog_keyboard_cycle(
                        page,
                        _locate_new_note_button(page),
                        "#new-note-dialog",
                        "mobile-new-note-dialog-focus",
                        extra_issues,
                    )
                _audit_all_states(
                    page,
                    axe_source,
                    f"mobile-{scheme}",
                    violations,
                    incomplete,
                    extra_issues,
                    check_touch_targets=True,
                )
                audited_states.append(f"mobile-{scheme} (9 states)")
                ctx.close()

            # 2. Desktop audit (1280x800) in LIGHT and DARK schemes + Keyboard / Focus checks
            for scheme in ("light", "dark"):
                ctx = browser.new_context(
                    viewport={"width": 1280, "height": 800},
                    color_scheme=scheme,
                    bypass_csp=True,
                )
                page = ctx.new_page()
                _attach_pageerror_collector(page, f"desktop-{scheme}", extra_issues)
                page.goto(base_url, wait_until="networkidle")
                _wait_for_vault_ready(page)
                if scheme == "light":
                    mobile_bar_report["desktop1280"] = _check_mobile_bottom_bar(
                        page,
                        expect_visible=False,
                        label="desktop-1280x800",
                        extra_issues=extra_issues,
                    )
                    print("MOBILE_BOTTOM_BAR_CHECK:", json.dumps(mobile_bar_report))
                _audit_all_states(
                    page,
                    axe_source,
                    f"desktop-{scheme}",
                    violations,
                    incomplete,
                    extra_issues,
                    check_touch_targets=False,
                )
                audited_states.append(f"desktop-{scheme} (9 states)")

                if scheme == "light":
                    # 2a. First Tab must focus a visible skip link with an explicit focus outline
                    page.goto(base_url, wait_until="networkidle")
                    _wait_for_vault_ready(page)
                    page.keyboard.press("Tab")
                    first_focus = page.evaluate(
                        """() => {
                          const el = document.activeElement;
                          if (!el) return { tag: '', text: '', visible: false, hasOutline: false };
                          const r = el.getBoundingClientRect();
                          const s = getComputedStyle(el);
                          const outlinePx = parseFloat(s.outlineWidth) || 0;
                          return {
                            tag: el.tagName,
                            href: el.getAttribute('href') || '',
                            text: (el.textContent || '').trim(),
                            visible: r.width > 10 && r.height > 10 && r.bottom > 0 && r.right > 0,
                            outlineWidth: s.outlineWidth,
                            outlineStyle: s.outlineStyle,
                            hasOutline: s.outlineStyle !== 'none' && outlinePx > 0,
                          };
                        }"""
                    )
                    print("SKIP_LINK_CHECK:", json.dumps(first_focus))
                    if not (
                        first_focus.get("tag") == "A"
                        and "skip" in first_focus.get("text", "").lower()
                        and first_focus.get("visible")
                        and first_focus.get("hasOutline")
                    ):
                        extra_issues.append(("keyboard:skip-link", first_focus))

                    # 2b. Verify ALL 4 `<dialog>` keyboard focus cycles (open -> focus inside -> Escape -> return)
                    new_note_report = _check_dialog_keyboard_cycle(
                        page,
                        _locate_new_note_button(page),
                        "#new-note-dialog",
                        "new-note-dialog-focus",
                        extra_issues,
                    )
                    settings_report = _check_dialog_keyboard_cycle(
                        page,
                        _locate_settings_button(page),
                        "#settings-dialog",
                        "settings-dialog-focus",
                        extra_issues,
                    )
                    move_note_report: dict[str, object]
                    delete_doc_report: dict[str, object]
                    if _open_doc(page, "Boiler Manual Notes"):
                        move_note_report = _check_dialog_keyboard_cycle(
                            page,
                            _locate_rename_move_button(page),
                            "#move-note-dialog",
                            "move-note-dialog-focus",
                            extra_issues,
                        )
                        delete_doc_report = _check_dialog_keyboard_cycle(
                            page,
                            _locate_delete_doc_button(page),
                            "#delete-doc-dialog",
                            "delete-doc-dialog-focus",
                            extra_issues,
                        )
                    else:
                        move_note_report = {"dialog": "#move-note-dialog", "error": "Could not open note"}
                        delete_doc_report = {"dialog": "#delete-doc-dialog", "error": "Could not open note"}
                        extra_issues.append(
                            ("keyboard:open-note-for-dialogs", "Could not open 'Boiler Manual Notes'")
                        )
                    print(
                        "DIALOG_FOCUS_CHECK:",
                        json.dumps(
                            {
                                "newNote": new_note_report,
                                "settings": settings_report,
                                "moveNote": move_note_report,
                                "deleteDoc": delete_doc_report,
                            }
                        ),
                    )

                    # 2c. Desktop collapsible `#filters-drawer` -> `#fav-filter-btn` toggle + polite live announcement
                    desktop_fav_btn, desktop_expanded = _locate_fav_filter_button(page)
                    desktop_polite = page.evaluate(
                        """() => {
                          window.__desktopFavPoliteAnnouncements = [];
                          const regions = Array.from(document.querySelectorAll('[aria-live="polite"]')).filter(
                            (el) => !el.closest('dialog')
                          );
                          for (const region of regions) {
                            let lastRaw = (region.textContent || '').trim();
                            const obs = new MutationObserver(() => {
                              const txt = (region.textContent || '').trim();
                              if (txt && txt !== lastRaw) {
                                window.__desktopFavPoliteAnnouncements.push(txt);
                              }
                              lastRaw = txt;
                            });
                            obs.observe(region, { childList: true, characterData: true, subtree: true });
                          }
                          return { politeRegions: regions.length };
                        }"""
                    )
                    desktop_fav_report: dict[str, object] = {
                        "expandedDrawer": desktop_expanded,
                        "buttonFound": desktop_fav_btn is not None,
                        "buttonId": desktop_fav_btn.get_attribute("id") if desktop_fav_btn is not None else "",
                        "politeRegions": desktop_polite.get("politeRegions", 0),
                    }
                    if desktop_fav_btn is not None and desktop_polite.get("politeRegions", 0) > 0:
                        d_init = desktop_fav_btn.get_attribute("aria-pressed")
                        _scroll_center_if_needed(desktop_fav_btn)
                        desktop_fav_btn.click()
                        page.wait_for_timeout(200)
                        d_on = desktop_fav_btn.get_attribute("aria-pressed")
                        d_ann_on = list(page.evaluate("() => window.__desktopFavPoliteAnnouncements"))

                        desktop_fav_btn.click()
                        page.wait_for_timeout(200)
                        d_off = desktop_fav_btn.get_attribute("aria-pressed")
                        d_ann_off = list(page.evaluate("() => window.__desktopFavPoliteAnnouncements"))

                        toggles_ok = d_init == "false" and d_on == "true" and d_off == "false"
                        announced_ok = len(d_ann_on) > 0 and len(d_ann_off) > len(d_ann_on)
                        collapsed_ok = (not desktop_expanded) or _set_filters_drawer_open(page, False)
                        desktop_fav_report.update(
                            {
                                "states": [d_init, d_on, d_off],
                                "togglesOk": toggles_ok,
                                "announcedOk": announced_ok,
                                "collapsedOk": collapsed_ok,
                                "announcements": d_ann_off,
                            }
                        )
                        if not (toggles_ok and announced_ok and collapsed_ok):
                            extra_issues.append(("desktop:fav-filter-toggle", desktop_fav_report))
                    else:
                        if desktop_expanded:
                            _set_filters_drawer_open(page, False)
                        extra_issues.append(("desktop:fav-filter-toggle", desktop_fav_report))
                    print("DESKTOP_FAV_FILTER_CHECK:", json.dumps(desktop_fav_report, ensure_ascii=False))

                ctx.close()

            # 3. 320px Reflow check (WCAG 1.4.10 — 400% zoom on 1280px desktop)
            ctx = browser.new_context(viewport={"width": 320, "height": 640}, has_touch=True)
            page = ctx.new_page()
            _attach_pageerror_collector(page, "reflow-320", extra_issues)
            page.goto(base_url, wait_until="networkidle")
            _wait_for_vault_ready(page)

            def _check_reflow(state_name: str) -> None:
                sw = page.evaluate(
                    "() => ({ scrollW: document.documentElement.scrollWidth, innerW: window.innerWidth })"
                )
                if sw["scrollW"] > sw["innerW"] + 1:
                    extra_issues.append((f"reflow-320:{state_name}", sw))

            _check_reflow("initial-load")
            if _set_filters_drawer_open(page, True):
                _check_reflow("filters-drawer")
                _set_filters_drawer_open(page, False)
            else:
                extra_issues.append(("reflow-320:filters-drawer", "Could not expand '#filters-drawer'"))
            if _run_search(page, "boiler"):
                _check_reflow("search-active")
            if _open_doc(page, "Boiler Manual Notes"):
                _check_reflow("markdown-reader")
            if _enter_edit_mode(page):
                _check_reflow("markdown-editor")
                _exit_edit_mode(page)
            if _open_dialog_via_trigger(page, _locate_rename_move_button(page), "#move-note-dialog"):
                _check_reflow("move-note-dialog")
                _close_open_dialog(page)
            else:
                extra_issues.append(("reflow-320:move-note-dialog", "Could not open '#move-note-dialog'"))
            if _open_dialog_via_trigger(page, _locate_delete_doc_button(page), "#delete-doc-dialog"):
                _check_reflow("delete-doc-dialog")
                _close_open_dialog(page)
            else:
                extra_issues.append(("reflow-320:delete-doc-dialog", "Could not open '#delete-doc-dialog'"))
            _return_to_list_if_needed(page)
            _run_search(page, "")
            if _open_doc(page, "Eurostar Packing Checklist"):
                _check_reflow("checklist-reader")
            _return_to_list_if_needed(page)
            if _open_dialog_via_trigger(page, _locate_new_note_button(page), "#new-note-dialog"):
                _check_reflow("new-note-dialog")
                _close_open_dialog(page)
            else:
                extra_issues.append(("reflow-320:new-note-dialog", "Could not open '#new-note-dialog'"))
            if _open_dialog_via_trigger(page, _locate_settings_button(page), "#settings-dialog"):
                _expand_settings_oauth_details(page)
                _check_reflow("settings-dialog")
                _close_open_dialog(page)
            else:
                extra_issues.append(("reflow-320:settings-dialog", "Could not open '#settings-dialog'"))
            ctx.close()

            # 4. prefers-reduced-motion: reduce & forced-colors: active checks
            ctx = browser.new_context(
                viewport={"width": 390, "height": 844},
                reduced_motion="reduce",
                forced_colors="active",
            )
            page = ctx.new_page()
            _attach_pageerror_collector(page, "prefs", extra_issues)
            page.goto(base_url, wait_until="networkidle")
            _wait_for_vault_ready(page)
            motion_fc = page.evaluate(
                """() => {
                  const isVisible = (el) => {
                    if (!el || el.hidden || el.closest('[hidden]') || el.closest('dialog:not([open])')) return false;
                    const cs = getComputedStyle(el);
                    return cs.display !== 'none' && cs.visibility !== 'hidden';
                  };
                  const btn =
                    Array.from(document.querySelectorAll('button')).find(isVisible) ||
                    document.querySelector('button:not([hidden])') ||
                    document.querySelector('button');
                  const inp =
                    Array.from(document.querySelectorAll('input:not([type="hidden"])')).find(isVisible) ||
                    document.querySelector('input:not([hidden]):not([type="hidden"])') ||
                    document.querySelector('input');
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
            _attach_pageerror_collector(page, "sr-handoff", extra_issues)
            cdp = ctx.new_cdp_session(page)
            cdp.send("Accessibility.enable")
            page.goto(base_url, wait_until="networkidle")
            _wait_for_vault_ready(page)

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
                "hasSearchOrTextbox": (
                    "searchbox" in body_snapshot
                    or "textbox" in body_snapshot
                    or "search" in body_snapshot
                ),
                "hasNewNoteButton": "New Note" in body_snapshot,
                "hasSettingsOrConnectButton": (
                    "Settings" in body_snapshot or "Connect Drive" in body_snapshot
                ),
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
            settings_nodes = [
                n for n in ax_nodes
                if _role(n) == "button"
                and ("settings" in _name(n).lower() or "connect drive" in _name(n).lower())
            ]
            nav_nodes = [n for n in ax_nodes if _role(n) == "navigation"]
            main_nodes = [n for n in ax_nodes if _role(n) == "main"]

            ax_initial_summary = {
                "hasH1WithName": any(bool(_name(n)) for n in h1_nodes),
                "hasNamedSearchInput": len(search_nodes) > 0,
                "hasNewNoteButton": len(new_note_nodes) > 0,
                "hasSettingsOrConnectButton": len(settings_nodes) > 0,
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

            # 5d. Verify CDP AXTree role="dialog", accessible name, modal=true on ALL 4 dialogs
            def _check_dialog_ax(trigger: Locator | None, selector: str, key: str) -> None:
                if _open_dialog_via_trigger(page, trigger, selector):
                    full_ax_modal = cdp.send("Accessibility.getFullAXTree")
                    dialog_nodes = [
                        n
                        for n in full_ax_modal.get("nodes", [])
                        if _role(n) == "dialog" and not n.get("ignored")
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
                    dialog_snapshot = page.locator(f"{selector}[open]").aria_snapshot()
                    summary = {
                        "dialogFound": len(dialog_nodes) > 0,
                        "dialogNamed": dialog_named,
                        "modalTrue": modal_true,
                        "snapshotHasHeadingAndControls": (
                            "heading" in dialog_snapshot and "button" in dialog_snapshot
                        ),
                    }
                    sr_checks[key] = summary
                    if not all(summary.values()):
                        extra_issues.append((f"sr:{key}", summary))
                    _close_open_dialog(page)
                else:
                    extra_issues.append((f"sr:{key}-open", f"Could not open '{selector}'"))

            _check_dialog_ax(_locate_new_note_button(page), "#new-note-dialog", "newNoteDialogAX")
            _check_dialog_ax(_locate_settings_button(page), "#settings-dialog", "settingsDialogAX")
            _check_dialog_ax(_locate_rename_move_button(page), "#move-note-dialog", "moveNoteDialogAX")
            _check_dialog_ax(_locate_delete_doc_button(page), "#delete-doc-dialog", "deleteDocDialogAX")

            # 5e. Favourites interaction check: #fav-btn & active Favourites filter toggle
            #     (`#mob-fav-btn` on mobile or `#fav-filter-btn` inside `#filters-drawer` on desktop)
            _run_search(page, "")
            fav_btn = page.locator("#fav-btn")
            if fav_btn.count() == 0 or not fav_btn.first.is_visible():
                _open_doc(page, "Boiler Manual Notes")

            polite_setup = page.evaluate(
                """() => {
                  window.__srFavPoliteAnnouncements = [];
                  const regions = Array.from(document.querySelectorAll('[aria-live="polite"]')).filter(
                    (el) => !el.closest('dialog')
                  );
                  for (const region of regions) {
                    let lastRaw = (region.textContent || '').trim();
                    const obs = new MutationObserver(() => {
                      const txt = (region.textContent || '').trim();
                      if (txt && txt !== lastRaw) {
                        window.__srFavPoliteAnnouncements.push(txt);
                      }
                      lastRaw = txt;
                    });
                    obs.observe(region, { childList: true, characterData: true, subtree: true });
                  }
                  return { politeRegions: regions.length };
                }"""
            )

            fav_found = fav_btn.count() > 0 and fav_btn.first.is_visible()
            fav_check: dict[str, object] = {
                "politeRegions": polite_setup.get("politeRegions", 0),
                "favBtnVisible": fav_found,
                "favFilterBtnVisible": False,
                "favFilterTriggerId": "",
            }

            if fav_found and polite_setup.get("politeRegions", 0) > 0:
                # Toggle `#fav-btn` twice while in reader detail view so mobile list transition
                # triggered by `#mob-fav-btn` (or expanding `#filters-drawer`) never hides `#fav-btn`.
                fav_initial = fav_btn.first.get_attribute("aria-pressed")
                _scroll_center_if_needed(fav_btn.first)
                fav_btn.first.click()
                page.wait_for_timeout(200)
                fav_after_on = fav_btn.first.get_attribute("aria-pressed")
                ann_after_fav_on = list(page.evaluate("() => window.__srFavPoliteAnnouncements"))

                _scroll_center_if_needed(fav_btn.first)
                fav_btn.first.click()
                page.wait_for_timeout(200)
                fav_after_off = fav_btn.first.get_attribute("aria-pressed")
                ann_after_fav_off = list(page.evaluate("() => window.__srFavPoliteAnnouncements"))

                fav_filter_btn, fav_expanded_drawer = _locate_fav_filter_button(page)
                filter_found = fav_filter_btn is not None and fav_filter_btn.is_visible()
                filter_trigger_id = (
                    fav_filter_btn.get_attribute("id") if fav_filter_btn is not None else ""
                )
                fav_check["favFilterBtnVisible"] = filter_found
                fav_check["favFilterTriggerId"] = filter_trigger_id

                if filter_found and fav_filter_btn is not None:
                    ann_before_filter_count = len(
                        page.evaluate("() => window.__srFavPoliteAnnouncements")
                    )
                    filter_initial = fav_filter_btn.get_attribute("aria-pressed")
                    _scroll_center_if_needed(fav_filter_btn)
                    fav_filter_btn.click()
                    page.wait_for_timeout(200)
                    filter_after_on = fav_filter_btn.get_attribute("aria-pressed")
                    ann_after_filter_on = list(
                        page.evaluate("() => window.__srFavPoliteAnnouncements")
                    )

                    _scroll_center_if_needed(fav_filter_btn)
                    fav_filter_btn.click()
                    page.wait_for_timeout(200)
                    filter_after_off = fav_filter_btn.get_attribute("aria-pressed")
                    ann_after_filter_off = list(
                        page.evaluate("() => window.__srFavPoliteAnnouncements")
                    )

                    if fav_expanded_drawer:
                        _set_filters_drawer_open(page, False)

                    fav_toggles_ok = (
                        fav_initial in ("true", "false")
                        and fav_after_on in ("true", "false")
                        and fav_after_on != fav_initial
                        and fav_after_off == fav_initial
                    )
                    filter_toggles_ok = (
                        filter_initial == "false"
                        and filter_after_on == "true"
                        and filter_after_off == "false"
                    )
                    fav_announced = (
                        len(ann_after_fav_on) > 0
                        and len(ann_after_fav_off) > len(ann_after_fav_on)
                    )
                    filter_announced = (
                        len(ann_after_filter_on) > ann_before_filter_count
                        and len(ann_after_filter_off) > len(ann_after_filter_on)
                    )
                    fav_check.update(
                        {
                            "favStates": [fav_initial, fav_after_on, fav_after_off],
                            "filterStates": [filter_initial, filter_after_on, filter_after_off],
                            "favTogglesOk": fav_toggles_ok,
                            "filterTogglesOk": filter_toggles_ok,
                            "favAnnounced": fav_announced,
                            "filterAnnounced": filter_announced,
                            "announcements": ann_after_filter_off,
                        }
                    )
                    if not (
                        fav_toggles_ok
                        and filter_toggles_ok
                        and fav_announced
                        and filter_announced
                    ):
                        extra_issues.append(("sr:favourites-interaction", fav_check))
                else:
                    if fav_expanded_drawer:
                        _set_filters_drawer_open(page, False)
                    extra_issues.append(("sr:favourites-interaction", fav_check))
            else:
                extra_issues.append(("sr:favourites-interaction", fav_check))

            sr_checks["favouritesInteraction"] = fav_check

            # 5f. Checklist interaction check: open "Eurostar Packing Checklist" (clicking
            #     `#back-to-list-btn` first if needed), toggle checkbox + verify `[aria-live="polite"]`
            #     announcement, and add a new item via `#add-checklist-input`
            _return_to_list_if_needed(page)
            _run_search(page, "")
            opened_checklist_doc = _open_doc(page, "Eurostar Packing Checklist")
            checklist_section = page.locator("#doc-checklist-section")
            checklist_visible = (
                opened_checklist_doc
                and checklist_section.count() > 0
                and checklist_section.first.is_visible()
            )
            checklist_polite_setup = page.evaluate(
                """() => {
                  window.__srChecklistPoliteAnnouncements = [];
                  const regions = Array.from(document.querySelectorAll('[aria-live="polite"]')).filter(
                    (el) => !el.closest('dialog')
                  );
                  for (const region of regions) {
                    let lastRaw = (region.textContent || '').trim();
                    const obs = new MutationObserver(() => {
                      const txt = (region.textContent || '').trim();
                      if (txt && txt !== lastRaw) {
                        window.__srChecklistPoliteAnnouncements.push(txt);
                      }
                      lastRaw = txt;
                    });
                    obs.observe(region, { childList: true, characterData: true, subtree: true });
                  }
                  return { politeRegions: regions.length };
                }"""
            )
            checkboxes = page.locator('#doc-checklist-section input[type="checkbox"]')
            initial_checkbox_count = checkboxes.count() if checklist_visible else 0
            add_input = page.locator("#add-checklist-input")
            add_input_visible = (
                checklist_visible and add_input.count() > 0 and add_input.first.is_visible()
            )

            checklist_check: dict[str, object] = {
                "openedDoc": opened_checklist_doc,
                "sectionVisible": checklist_visible,
                "politeRegions": checklist_polite_setup.get("politeRegions", 0),
                "initialCheckboxCount": initial_checkbox_count,
                "addInputVisible": add_input_visible,
            }

            if (
                checklist_visible
                and initial_checkbox_count > 0
                and add_input_visible
                and checklist_polite_setup.get("politeRegions", 0) > 0
            ):
                initial_checked = checkboxes.first.is_checked()
                _scroll_center_if_needed(checkboxes.first)
                checkboxes.first.click()
                page.wait_for_timeout(250)
                after_toggle_checked = checkboxes.first.is_checked()
                ann_after_toggle = list(
                    page.evaluate("() => window.__srChecklistPoliteAnnouncements")
                )

                new_item_text = "Pack reusable travel mug"
                _scroll_center_if_needed(add_input.first)
                add_input.first.fill(new_item_text)
                add_submit_btn = page.locator('#add-checklist-form button[type="submit"]')
                if add_submit_btn.count() > 0 and add_submit_btn.first.is_visible():
                    _scroll_center_if_needed(add_submit_btn.first)
                    add_submit_btn.first.click()
                else:
                    add_input.first.press("Enter")
                page.wait_for_timeout(250)

                after_add_count = checkboxes.count()
                section_text = checklist_section.first.inner_text()
                ann_after_add = list(
                    page.evaluate("() => window.__srChecklistPoliteAnnouncements")
                )
                checklist_targets = page.evaluate(TARGET_AND_OVERLAP_JS)

                toggle_flipped = after_toggle_checked != initial_checked
                toggle_announced = len(ann_after_toggle) > 0
                item_added = (
                    after_add_count == initial_checkbox_count + 1
                    and new_item_text in section_text
                )
                add_announced = len(ann_after_add) > len(ann_after_toggle)
                targets_ok = (
                    not checklist_targets.get("sizeIssues")
                    and not checklist_targets.get("overlaps")
                    and not checklist_targets.get("overflow")
                )

                checklist_check.update(
                    {
                        "initialChecked": initial_checked,
                        "afterToggleChecked": after_toggle_checked,
                        "toggleFlipped": toggle_flipped,
                        "toggleAnnounced": toggle_announced,
                        "afterAddCount": after_add_count,
                        "itemAdded": item_added,
                        "addAnnounced": add_announced,
                        "targetsOk": targets_ok,
                        "announcements": ann_after_add,
                    }
                )
                if not targets_ok:
                    checklist_check["targetsReport"] = checklist_targets
                if not (
                    toggle_flipped
                    and toggle_announced
                    and item_added
                    and add_announced
                    and targets_ok
                ):
                    extra_issues.append(("sr:checklist-interaction", checklist_check))
            else:
                extra_issues.append(("sr:checklist-interaction", checklist_check))

            sr_checks["checklistInteraction"] = checklist_check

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
        "all PWA states, themes, viewports, manifest/SW checks, and screen-reader handoff checks!"
    )


if __name__ == "__main__":
    main()
