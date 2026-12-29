# cdp-brain

A lightweight, offline-first personal brain built on **ultra-minimal plain-text (`.txt`) notes** and original `.pdf`/image files synced via Google Drive—with zero Markdown syntax, zero YAML headers, zero background services, and full WCAG 2.2 AA accessibility.

See [PLAN.md](PLAN.md), [ANTIGRAVITY_SPEC.md](ANTIGRAVITY_SPEC.md), and [AGENTS.md](AGENTS.md) for architecture, conventions, and accessibility standards.

## Ultra-Minimal File Format

- **Notes are pure `.txt` files** (zero headers or syntax):
  - **Title** = filename (`Home/Boiler Manual Notes.txt` → `Boiler Manual Notes`)
  - **Folder** = category (`Home/`, `Travel/`, `Taxes/`, `Personal IDs/`)
  - **Updated** = file modification date
  - **Tags** = optional inline `#tags` anywhere in the text (e.g. `#home #boiler`)
- **Zero HTML rendering / zero `innerHTML`:** Both the PWA and local Web UI display plain text via `textContent` (`white-space: pre-wrap`), eliminating XSS surface and making reading/editing effortless on Android, macOS, VoiceOver, and TalkBack.
- **Google Drive friendly:** `.txt` files are never auto-converted into Google Docs by Drive and preview cleanly everywhere. Existing `.md` notes and `.pdf`/image attachments are still indexed and readable seamlessly.

## Offline-First PWA (macOS + Android, No Python Required)

Open **`https://cdpatnoe.github.io/cdp-brain/`** in Chrome/Safari on any Mac or Chrome on Android:

1. **Install to device & Android Quick-Capture:** Use **Add to Home Screen** (Android) or **Install / Add to Dock** (macOS). The Service Worker (`pwa/sw.js`, `CACHE_NAME = "cdp-brain-pwa-v5"`) caches the app shell for instant offline launches, and on Android the installed PWA registers as a **Web Share Target**—tap **Share → cdp-brain** from Android Chrome, Files, or Photos to save text, links, PDFs, or images straight into your vault.
2. **Import from Notion in the browser:** Open **Settings → Import from Notion** and pick your Notion `Markdown & CSV` `.zip` (works on Android & macOS, including nested zips) or unzipped folder—always previews with redacted privacy checks before saving.
3. **Connect Google Drive (one-time per browser):** Click **Settings**, follow the built-in 5-step guide to paste your personal Google OAuth Client ID (Authorized JavaScript Origin: `https://cdpatnoe.github.io`), choose your Drive folder (`cdp-brain` by default, or point it at an existing folder), and click **Connect Google Drive → Sync Now** (or **Force Full Re-Sync** in Settings to refresh every file from scratch). OAuth tokens stay strictly in memory (never written to `localStorage` or IndexedDB), and a built-in privacy scanner warns before saving or uploading notes with sensitive reference patterns (`NI`, `UTR`, `passport`, `SSN`, `policy`).
4. **Organize & clean up anywhere (two-way sync):**
   - **Move / Rename & custom folders:** Use **Move / Rename** on any note, PDF, or image (or create a custom folder right inside **New Note** / **Move / Rename**)—renames and folder moves sync cleanly in place on Google Drive.
   - **Two-way Delete with Drive Trash:** Delete locally with an optional **Also move to Google Drive Trash** checkbox; if you are offline, the deletion is queued automatically and trashed on Drive during your next sync.
5. **Works offline & portable exports:** Browse/edit plain-text notes in IndexedDB, import local `.txt`/`.md`/`.pdf`/image files, export a JSON backup (`cdp-brain-backup-YYYY-MM-DD.json`), or use **Settings → Export Plain Files (`.zip`)** to download a standard archive (`cdp-brain-YYYY-MM-DD.zip`) containing all `.txt` notes, original `.pdf`/image files, and a generated `_index.md`—no sign-in required.

## Quick Start (Python CLI on macOS / Linux / Windows)

Both `cdp-brain` and the short alias `brain` invoke the same CLI:

```bash
# Recommended on multiple Macs:
pipx install git+https://github.com/cdpatnoe/cdp-brain.git

# Or from a local clone:
python3 -m venv .venv && source .venv/bin/activate && pip install -e .

# 1. Initialize vault (creates starter folders, README.txt, _index.md, FTS5 DB outside Drive, and config.toml)
cdp-brain init --vault "~/Library/CloudStorage/GoogleDrive-you@gmail.com/My Drive/cdp-brain"

# 2. Incrementally index notes & PDFs and regenerate _index.md
cdp-brain index

# 3. Search offline across titles, inline #tags, plain-text notes, and extracted PDF text
cdp-brain find "boiler reset" --folder Home
brain find --tag maintenance --json

# 4. Capture a new plain .txt note or attach a PDF
cdp-brain add "Boiler Manual Notes" --folder Home --tags home,boiler --body "Hold reset dial 5 seconds."
cdp-brain add "Boiler Warranty 2026" --folder Home --file ~/Downloads/warranty.pdf

# 5. Open a note or top search match
cdp-brain open "boiler warranty"

# 6. One-time migration from Notion or Evernote .enex (dry-run by default; outputs pure .txt notes)
cdp-brain import notion ~/Downloads/NotionExport
cdp-brain import enex ~/Downloads/Home.enex --notebook Home --apply

# 7. Optional on-demand local Web UI (127.0.0.1 only, Ctrl+C to stop)
cdp-brain serve --open
```

## Verification & Accessibility Audit

```bash
# Run all Python CLI, importer, Web UI, and adversarial robustness tests
PYTHONPATH=src python3 -m unittest discover -s tests -v

# Run all PWA core unit tests (Node 22 built-in runner)
node --test pwa/tests/pwa_core.test.mjs

# Run full Playwright + axe-core + screen-reader handoff audits
PYTHONPATH=src python3 scripts/a11y_audit.py
PYTHONPATH=src python3 scripts/a11y_audit_pwa.py
```
