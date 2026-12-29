# cdp-brain (`v0.9.0`)

A lightweight, offline-first personal brain delivered as a single installable Progressive Web App (**`https://cdpatnoe.github.io/cdp-brain/`**) for macOS and Android—featuring a modern search-first minimalist layout, interactive checklists, embedded PDF/photo attachments, fast 1-file Google Drive sync, zero backend, and full WCAG 2.2 AA accessibility.

See [AGENTS.md](AGENTS.md) for versioning, accessibility, and release conventions.

## Why cdp-brain?

- **Single offline-first PWA (macOS + Android):** Open `https://cdpatnoe.github.io/cdp-brain/` in Chrome or Safari on macOS, or Chrome on Android, and install it to your Dock or Home Screen. Everything runs locally in IndexedDB with a Service Worker (`pwa/sw.js`, `CACHE_NAME = "cdp-brain-pwa-v7"`) for instant offline launches.
- **Search-first minimalist layout & Favourites quick-access strip:** Jump straight into search across titles, tags, notes, checklist items, and extracted PDF text. Starred items appear in a one-tap **Favourites** quick-access strip right at the top of the workspace, stay pinned first in results, and can be isolated with **Favourites only**.
- **Interactive checklists & embedded attachments inside notes:** Add, check off, and remove live checklist items directly inside any note (with completion progress and screen-reader announcements), and attach PDFs or photos right inside a note with inline previews, searchable extracted PDF text, and Drive sync.
- **Modern flat high-contrast light/dark design & Android sticky bottom bar:** Crisp flat surfaces with WCAG AA+ light, dark, and `forced-colors` palettes, plus an Android one-thumb sticky bottom bar (`All`, `Favourites`, `New Note`, `Sync`) on mobile viewports (`< 900px`).
- **Fast 1-file Google Drive sync (`cdp-brain.json` + `attachments/`):** All notes, checklists, tags, favourites, folders, and metadata sync in a single structured `cdp-brain.json` file with per-item merge (conflict-safe across devices, zero CLI or background daemon needed). Original PDF and image binaries (both standalone and note-embedded) sync on demand into `cdp-brain/attachments/`.
- **Zero lock-in, zero `innerHTML`:** Notes render strictly as plain text via `textContent` (`white-space: pre-wrap`) with zero XSS surface, and **Export Plain Files (`.zip`)** exports every note as clean `.txt` (including `[x]`/`[ ]` checklist lines), every original PDF/image attachment, and a generated `_index.md` in one click.

## Key Features

1. **Installable Offline App, Mobile Bottom Bar & Android Share Target:**
   - Install via **Add to Home Screen** (Android) or **Install / Add to Dock** (macOS).
   - On mobile (`< 900px`), a sticky one-thumb bottom bar keeps **All**, **Favourites**, **New Note**, and **Sync** within easy reach without cluttering the top header.
   - On Android, the installed PWA registers as a **Web Share Target**—tap **Share → cdp-brain** from Chrome, Files, or Photos to capture text, links, PDFs, or images straight into your vault.
2. **Interactive Checklists & Embedded Note Attachments:**
   - **Checklists inside notes:** Every note includes an interactive checklist section—toggle native accessible checkboxes with live completion counts, add new items inline, or remove finished items, all synced seamlessly via `cdp-brain.json`.
   - **PDFs & photos inside notes:** Attach PDFs or photos directly inside a note (in addition to standalone PDF/image items), preview thumbnails and extracted PDF text inline, open/download originals, and search across attached filenames and PDF text.
3. **Fast Google Drive Sync (One-Time Per Browser):**
   - Open **Settings**, follow the built-in OAuth setup guide to paste your personal Google OAuth Client ID (Authorized JavaScript Origin: `https://cdpatnoe.github.io`), choose your Drive folder (`cdp-brain` by default), and click **Connect Google Drive → Sync Now**.
   - Use **Force Full Re-Sync** in Settings whenever you want to pull and reconcile everything cleanly from Drive.
   - OAuth access tokens stay strictly in memory (never written to `localStorage` or IndexedDB), and a built-in privacy scanner checks notes, checklists, and extracted attachment text before saving or uploading sensitive patterns (`NI`, `UTR`, `passport`, `SSN`, `policy`).
4. **Organize, Favourite & Clean Up Anywhere:**
   - **Favourites quick-access strip & filter:** Star any note, PDF, or image for one-tap access in the top Favourites strip or switch on **Favourites only**.
   - **Move / Rename & Custom Folders:** Rename, re-tag, or move notes, PDFs, and images across default or custom folders—changes sync cleanly via `cdp-brain.json`.
   - **Two-way Drive Trash:** Delete locally with an optional **Also remove from Google Drive** checkbox; offline deletions record tombstones and reconcile automatically on your next sync.
5. **Import & Zero-Lock-In Export:**
   - **Notion Import:** Open **Settings → Import from Notion** and pick a Notion `Markdown & CSV` `.zip` (works on Android & macOS, including nested zips) or unzipped folder—always previews with redacted privacy checks before saving.
   - **Local Files & Backups:** Attach local `.txt`, `.md`, `.pdf`, or image files directly, export/import a full JSON backup (including embedded attachment blobs), or click **Settings → Export Plain Files (`.zip`)** for a portable archive of `.txt` notes, checklist items, original attachments, and `_index.md`.

## Local Development & Verification

Serve `pwa/` with any static HTTP server (for example `python3 -m http.server --directory pwa 8080`) or run the automated test and accessibility suites:

```bash
# Run core PWA unit tests (Node 22 built-in test runner)
node --test tests/core.test.mjs

# Run full Playwright + axe-core WCAG 2.2 AA + screen-reader handoff audit
python3 scripts/a11y_audit.py
```

Pushes to `main` automatically run `node --test tests/core.test.mjs` and deploy `./pwa` to GitHub Pages via `.github/workflows/deploy-pages.yml`.
