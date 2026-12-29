# cdp-brain — Versioning, Accessibility & Release Conventions

Follow Semantic Versioning (`MAJOR.MINOR.PATCH`) for `pyproject.toml` (keeping `src/cdp_brain/__init__.py` `__version__` and the `pwa/index.html` footer version badge in sync):

- **Minor (2nd dot, e.g. `0.6.0` → `0.7.0`):** New CLI commands, importers, search/capture capabilities, Web UI or PWA views/controls, offline sync enhancements, or vault metadata features. Reset patch to `0`.
- **Patch (3rd dot, e.g. `0.7.0` → `0.7.1`):** Bug fixes, parser/indexer robustness fixes, security hardening, CSS/contrast/accessibility fixes, or minor polish.
- **Major (1st dot, e.g. `1.x.x` → `2.0.0`):** Breaking CLI, config, frontmatter/folder convention, IndexedDB/SQLite schema, or sync contract changes.

## Accessibility Validation Policy

### Python Local Web UI Validation (`scripts/a11y_audit.py`)

Always validate any Python Web UI (`src/cdp_brain/webui.py`, `src/cdp_brain/static/*`) HTML, CSS, interaction, or DOM-affecting change with **`axe-core`** and a **screen-reader handoff smoke test** (`PYTHONPATH=src python3 scripts/a11y_audit.py`, using Playwright + `node_modules/axe-core/axe.min.js`) across:

- **Standards & themes:** `axe-core` tags `wcag2a`, `wcag2aa`, `wcag21a`, `wcag21aa`, `wcag22aa`, and `best-practice` in both **light and dark** color schemes (`color_scheme="light"` and `"dark"`).
- **Viewports & touch targets:**
  - Mobile (`390×844`, `has_touch=True`, `pointer: coarse`): every visible interactive control ≥ `48×48px` with **zero overlap** between visible interactive controls.
  - Desktop (`1280×800`).
- **Key UI states:** Initial load, active search query, Markdown reader view, Markdown editor mode, PDF viewer view, and open **"New Note"** `<dialog>` modal.
- **Reflow, keyboard & user preferences:**
  - `320px` reflow (WCAG 1.4.10): zero horizontal overflow across all views.
  - Keyboard & focus management: first `Tab` focuses a visible skip link (`Skip to main content`); activating **"New Note"** opens `<dialog>` via `showModal()` with focus moved inside, and `Escape` closes it and returns focus to its trigger.
  - `prefers-reduced-motion: reduce` and `forced-colors: active` (explicit borders/focus outlines preserved without relying on shadows or background fills).
- **Screen-reader handoff smoke test:**
  - Playwright `aria_snapshot()` verifying landmarks, headings, and interactive controls.
  - CDP `Accessibility.getFullAXTree` verifying computed roles, accessible names, and `modal: true` on open `<dialog>` elements.
  - `MutationObserver` on `[aria-live]` confirming polite status announcements fire on search/filter and document-open actions.
- **Manual checks:** Fix all automated violations to `0`, and note manual assistive-technology checks still recommended after major UI updates (TalkBack/VoiceOver spoken announcements, virtual-cursor interaction with embedded PDF `<iframe>` previews).

### Offline-First PWA Validation (`scripts/a11y_audit_pwa.py`)

Always validate any Offline-First PWA (`pwa/*`) HTML, CSS, JS, manifest, service worker, interaction, or DOM-affecting change with **`axe-core`** and a **screen-reader handoff smoke test** (`python3 scripts/a11y_audit_pwa.py`, using Playwright + `node_modules/axe-core/axe.min.js`) alongside the Node PWA core unit tests (`node --test pwa/tests/pwa_core.test.mjs`):

- **Standards & themes:** `axe-core` tags `wcag2a`, `wcag2aa`, `wcag21a`, `wcag21aa`, `wcag22aa`, and `best-practice` in both **light and dark** color schemes (`color_scheme="light"` and `"dark"`).
- **Viewports & touch targets:**
  - Mobile (`390×844`, `has_touch=True`, `pointer: coarse`): every visible interactive control ≥ `48×48px` with **zero overlap** across all visible controls in every state (respecting open `<dialog>` scoping).
  - Desktop (`1280×800`).
- **Key PWA states:** Initial load (starter vault seeded in IndexedDB), active search query, Markdown reader view, Markdown editor mode, open `#new-note-dialog`, and open `#settings-dialog` (including expanded `<details>` OAuth setup guide).
- **Reflow, keyboard & user preferences:**
  - `320px` reflow (WCAG 1.4.10): zero horizontal overflow across all states.
  - Keyboard & focus management: first `Tab` focuses a visible skip link with focus outline; BOTH `#new-note-dialog` and `#settings-dialog` open via `showModal()` with focus moved inside, and `Escape` closes each dialog and returns focus to its trigger button.
  - `prefers-reduced-motion: reduce` and `forced-colors: active` (explicit borders/focus outlines preserved).
- **Screen-reader handoff & PWA basics:**
  - Playwright `aria_snapshot()` and CDP `Accessibility.getFullAXTree` verifying named landmarks, `h1`, controls, and `modal: true` on both open `<dialog>`s.
  - `MutationObserver` on `[aria-live]` confirming polite status announcements fire on search and document open.
  - Valid `manifest.webmanifest` (`name: "cdp-brain"`, `display: standalone`, reachable icons) and `sw.js` served with `200 OK` and `CACHE_NAME` (`cdp-brain-pwa-v5`).
- **Manual checks:** Fix all automated violations to `0`, and note manual assistive-technology checks still recommended after major PWA updates (TalkBack on Android Chrome and VoiceOver on macOS Safari/iOS for spoken announcements, Google Drive OAuth flow, and offline install/reload behavior).

### CLI Screen-Reader Ergonomics

All `cdp-brain` (alias `brain`) CLI output must stay clean and predictable for VoiceOver, NVDA, Orca, and terminal braille displays:

- **Color handling:** Honor the `NO_COLOR` environment variable (and `--no-color` / plain flags); never convey status, warnings, or errors by color alone.
- **Plain & structured output:** Provide clean plain-text output by default and structured `--json` output where supported.
- **No ASCII-art tables:** Never draw box-drawing or pipe-grid ASCII tables in CLI output (they read out verbose punctuation in screen readers). Lead with a concise count summary (e.g., `Found 2 matches for "boiler":`), followed by cleanly labeled lines.

## Release Checklist

1. Bump `version` in `pyproject.toml`, `__version__` in `src/cdp_brain/__init__.py`, and (whenever `pwa/` changes ship) the footer version badge in `pwa/index.html` according to Semantic Versioning above.
2. Whenever any file under `pwa/` changes, bump `CACHE_NAME` in `pwa/sw.js` (currently `cdp-brain-pwa-v5`; bump e.g. `cdp-brain-pwa-v5` → `cdp-brain-pwa-v6`) so returning offline/installed Android and macOS PWA clients immediately refresh to the new build.
3. Run the matching verification suite before committing or pushing to `main` (pushes to `main` auto-deploy `./pwa` to GitHub Pages at `https://cdpatnoe.github.io/cdp-brain/` via `.github/workflows/deploy-pages.yml`):
   - **Python Web UI / HTML / CSS / interaction / DOM-affecting changes:**
     ```bash
     PYTHONPATH=src python3 -m unittest discover -s tests -v
     PYTHONPATH=src python3 -m unittest tests/test_robustness.py -v
     PYTHONPATH=src python3 scripts/a11y_audit.py
     ```
   - **Offline-First PWA (`pwa/`) UI / HTML / CSS / JS / manifest / SW changes:**
     ```bash
     node --test pwa/tests/pwa_core.test.mjs
     python3 scripts/a11y_audit_pwa.py
     ```
   - **Pure logic / CLI / importer / test / docs / config changes** (no Web UI or PWA markup, styles, rendered states, labels, or controls altered):
     ```bash
     PYTHONPATH=src python3 -m unittest discover -s tests -v
     PYTHONPATH=src python3 -m unittest tests/test_robustness.py -v
     node --test pwa/tests/pwa_core.test.mjs
     ```
     (Skip `scripts/a11y_audit.py` and `scripts/a11y_audit_pwa.py` unless the change alters rendered DOM states, labels, styles, or controls.)
