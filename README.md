# cdp-brain (`v0.8.0`)

A lightweight, offline-first personal brain delivered as a single installable Progressive Web App (**`https://cdpatnoe.github.io/cdp-brain/`**) for macOS and Android—built for plain-text notes, PDFs, and images with fast 1-file Google Drive sync, zero backend, zero CLI setup, and full WCAG 2.2 AA accessibility.

See [AGENTS.md](AGENTS.md) for versioning, accessibility, and release conventions.

## Why cdp-brain?

- **Single offline-first PWA (macOS + Android):** Open `https://cdpatnoe.github.io/cdp-brain/` in Chrome or Safari on macOS, or Chrome on Android, and install it to your Dock or Home Screen. Everything runs locally in IndexedDB with a Service Worker (`pwa/sw.js`, `CACHE_NAME = "cdp-brain-pwa-v6"`) for instant offline launches.
- **Fast 1-file Google Drive sync (`cdp-brain.json` + `attachments/`):** All notes, tags, favourites, folders, and metadata sync in a single structured `cdp-brain.json` file with per-item merge (conflict-safe across devices, zero CLI or background daemon needed). Original `.pdf` and image binaries sync on demand into `cdp-brain/attachments/`.
- **Favourites everywhere:** Star any note, PDF, or image with accessible `aria-pressed` controls, keep favourites pinned at the top while browsing, and filter with **Favourites only**.
- **Zero lock-in, zero `innerHTML`:** Notes render strictly as plain text via `textContent` (`white-space: pre-wrap`) with zero XSS surface, and **Export Plain Files (`.zip`)** exports every note as clean `.txt`, every original PDF/image, and a generated `_index.md` in one click.

## Key Features

1. **Installable Offline App & Android Share Target:**
   - Install via **Add to Home Screen** (Android) or **Install / Add to Dock** (macOS).
   - On Android, the installed PWA registers as a **Web Share Target**—tap **Share → cdp-brain** from Chrome, Files, or Photos to capture text, links, PDFs, or images straight into your vault.
2. **Fast Google Drive Sync (One-Time Per Browser):**
   - Open **Settings**, follow the built-in OAuth setup guide to paste your personal Google OAuth Client ID (Authorized JavaScript Origin: `https://cdpatnoe.github.io`), choose your Drive folder (`cdp-brain` by default), and click **Connect Google Drive → Sync Now**.
   - Use **Force Full Re-Sync** in Settings whenever you want to pull and reconcile everything cleanly from Drive.
   - OAuth access tokens stay strictly in memory (never written to `localStorage` or IndexedDB), and a built-in privacy scanner warns before saving or uploading sensitive patterns (`NI`, `UTR`, `passport`, `SSN`, `policy`).
3. **Organize, Favourite & Clean Up Anywhere:**
   - **Favourites:** Toggle **Favourite** on any note, PDF, or image, or switch on **Favourites only** in the vault filter bar.
   - **Move / Rename & Custom Folders:** Rename, re-tag, or move notes, PDFs, and images across default or custom folders—changes sync cleanly via `cdp-brain.json`.
   - **Two-way Drive Trash:** Delete locally with an optional **Also move to Google Drive Trash** checkbox; offline deletions record tombstones and reconcile automatically on your next sync.
4. **Import & Zero-Lock-In Export:**
   - **Notion Import:** Open **Settings → Import from Notion** and pick a Notion `Markdown & CSV` `.zip` (works on Android & macOS, including nested zips) or unzipped folder—always previews with redacted privacy checks before saving.
   - **Local Files & Backups:** Attach local `.txt`, `.md`, `.pdf`, or image files directly, export/import a full JSON backup, or click **Settings → Export Plain Files (`.zip`)** for a portable archive of `.txt` notes, original attachments, and `_index.md`.

## Local Development & Verification

Serve `pwa/` with any static HTTP server (for example `python3 -m http.server --directory pwa 8080`) or run the automated test and accessibility suites:

```bash
# Run core PWA unit tests (Node 22 built-in test runner)
node --test tests/core.test.mjs

# Run full Playwright + axe-core WCAG 2.2 AA + screen-reader handoff audit
python3 scripts/a11y_audit.py
```

Pushes to `main` automatically run `node --test tests/core.test.mjs` and deploy `./pwa` to GitHub Pages via `.github/workflows/deploy-pages.yml`.
