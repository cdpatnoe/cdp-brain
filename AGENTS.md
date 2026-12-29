# cdp-brain — Versioning, Accessibility & Release Conventions

Follow Semantic Versioning (`MAJOR.MINOR.PATCH`) tracked in the `pwa/index.html` footer version badge and `README.md`:

- **Minor (2nd dot, e.g. `0.8.0` → `0.9.0`):** New PWA views/controls, search/capture/import/export capabilities, offline sync enhancements, or vault metadata features. Reset patch to `0`.
- **Patch (3rd dot, e.g. `0.8.0` → `0.8.1`):** Bug fixes, sync/merge robustness fixes, security hardening, CSS/contrast/accessibility fixes, or minor polish.
- **Major (1st dot, e.g. `1.x.x` → `2.0.0`):** Breaking IndexedDB/`cdp-brain.json` schema, sync contract, or major redesign changes.

## Accessibility Validation Policy

Always validate any PWA (`pwa/*`) HTML, CSS, JS, manifest, service worker, interaction, or DOM-affecting change with **`axe-core`** and a **screen-reader handoff smoke test** (`python3 scripts/a11y_audit.py`, powered by Playwright + `node_modules/axe-core/axe.min.js`) alongside the Node core unit tests (`node --test tests/core.test.mjs`):

- **Standards & themes:** `axe-core` tags `wcag2a`, `wcag2aa`, `wcag21a`, `wcag21aa`, `wcag22aa`, and `best-practice` in both **light and dark** color schemes (`color_scheme="light"` and `"dark"`).
- **Viewports & touch targets:**
  - Mobile (`390×844`, `has_touch=True`, `pointer: coarse`): every visible interactive control ≥ `48×48px` with **zero overlap** across all visible controls in every state (respecting open `<dialog>` scoping).
  - Desktop (`1280×800`).
- **Key PWA states (8 states):** Initial load (starter vault seeded in IndexedDB), active search query, note reader view, note editor mode, open `#move-note-dialog`, open `#delete-doc-dialog`, open `#new-note-dialog`, and open `#settings-dialog` (including expanded `<details>` OAuth setup guide).
- **Reflow, keyboard & user preferences:**
  - `320px` reflow (WCAG 1.4.10): zero horizontal overflow across all 8 states.
  - Keyboard & focus management: first `Tab` focuses a visible skip link with an explicit focus outline; all 4 modal `<dialog>`s (`#new-note-dialog`, `#settings-dialog`, `#move-note-dialog`, `#delete-doc-dialog`) open via `showModal()` with focus moved inside, close on `Escape`, and return focus to their trigger button.
  - `prefers-reduced-motion: reduce` and `forced-colors: active` (explicit borders/focus outlines preserved without relying on shadows or background fills).
- **Screen-reader handoff & PWA basics:**
  - Playwright `aria_snapshot()` and CDP `Accessibility.getFullAXTree` verifying named landmarks, `h1`, controls, and `modal: true` + accessible name on all 4 open `<dialog>`s.
  - `MutationObserver` on `[aria-live]` confirming polite status announcements fire on search, document open, and Favourites toggles (`#fav-btn` and `#fav-filter-btn` `aria-pressed` state transitions).
  - Valid `manifest.webmanifest` (`name: "cdp-brain"`, `display: standalone`, valid `share_target`, reachable icons) and `sw.js` served with `200 OK` and the expected `CACHE_NAME`.
- **Security & DOM discipline:** Zero `innerHTML` and zero `window.confirm` anywhere in `pwa/`. Render user-authored notes strictly via `textContent` (`white-space: pre-wrap`).
- **Manual checks:** Fix all automated violations to `0`, and note manual assistive-technology checks still recommended after major UI updates (TalkBack on Android Chrome and VoiceOver on macOS Safari/iOS for spoken announcements, Google Drive OAuth flow, and offline install/reload behavior).

## Release Checklist

1. Bump the version in the `pwa/index.html` footer badge and `README.md` according to Semantic Versioning above.
2. Whenever any file under `pwa/` changes, bump `CACHE_NAME` in `pwa/sw.js` (e.g. `cdp-brain-pwa-v6` → `cdp-brain-pwa-v7`) and update `EXPECTED_SW_CACHE_NAME` in `scripts/a11y_audit.py` so returning offline/installed Android and macOS PWA clients immediately refresh to the new build.
3. Run the matching verification suite before committing or pushing to `main` (pushes to `main` run `node --test tests/core.test.mjs` and auto-deploy `./pwa` to GitHub Pages at `https://cdpatnoe.github.io/cdp-brain/` via `.github/workflows/deploy-pages.yml`):
   - **UI / HTML / CSS / interaction / DOM-affecting / manifest / SW changes:**
     ```bash
     node --test tests/core.test.mjs
     python3 scripts/a11y_audit.py
     ```
   - **Pure logic / test / docs / config changes** (no markup, styles, rendered states, labels, or controls altered):
     ```bash
     node --test tests/core.test.mjs
     ```
     (Skip `python3 scripts/a11y_audit.py` unless the change alters rendered DOM states, labels, styles, or controls.)
