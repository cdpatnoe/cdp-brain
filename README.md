# Reference Vault (`refvault`)

A lightweight, offline-first personal reference store built on plain Markdown (`.md`) and original `.pdf`/image files synced via Google Drive for Desktop, with an out-of-vault local **SQLite FTS5** search index (`~/.local/share/refvault/index.db`) and zero background services.

See [PLAN.md](PLAN.md), [ANTIGRAVITY_SPEC.md](ANTIGRAVITY_SPEC.md), and [AGENTS.md](AGENTS.md) for architecture, conventions, and accessibility standards.

## Features (Phases 1–4)

- **Phase 1 — Local Vault & Incremental Indexer:** Pure Python 3.11+ stdlib (`pathlib`, `sqlite3` FTS5, `argparse`, `tomllib`) + `pypdf` for PDF text extraction. Tracks `(mtime_ns, size)` fingerprints so unchanged runs finish in a few milliseconds without touching disk, keeps the SQLite DB outside Google Drive at `~/.local/share/refvault/index.db`, and generates a clean root `_index.md` (`Title | Folder | Tags | Format | Updated | Summary`).
- **Phase 2 — Accessible CLI Search & Capture:** `vault find`, `vault add`, and `vault open` with safe FTS5 query sanitization (punctuation, hyphens, unmatched quotes, and reserved operators never crash queries), screen-reader-friendly plain-text output (no ASCII box-drawing tables), `--json`, `NO_COLOR`/`--no-color`, and cross-platform file launching.
- **Phase 3 — One-Time Migration Helpers (`--dry-run` by default):** `vault import notion` (Markdown + CSV, UUID filename cleanup, relative link rewriting) and `vault import enex` (Evernote `.enex` XML/ENML to Markdown + base64 attachment extraction). Includes a privacy scanner that flags sensitive patterns (`NI`, `UTR`, `passport`, `SSN`, `policy`, cards/IBAN, secrets), redacts them in reports, and skips sensitive notes unless `--allow-sensitive` is explicitly passed.
- **Phase 4 — On-Demand Local-Only Web UI (`127.0.0.1`):** `vault serve` launches a zero-daemon loopback-only web reader/editor and inline PDF viewer hardened with Host-header checks, per-session CSRF tokens, strict path containment, CSP, and XSS-safe Markdown rendering. Built to **WCAG 2.2 AA** with light/dark/`forced-colors`/`prefers-reduced-motion` support, `320px` reflow, ≥48×48px touch targets, native `<dialog>` focus management, and `[aria-live]` announcements.
- **Offline-First PWA (`pwa/` — Multi-Mac + Android):** Zero-backend, zero-framework installable web app (`https://cdpatnoe.github.io/reference-vault/`) backed by **IndexedDB** + **Service Worker (`pwa/sw.js`)** + in-browser BM25 full-text search + incremental two-way **Google Drive API** sync (in-memory OAuth tokens only, sensitive-data privacy gate, raw `text/markdown` writes, and Android/macOS PDF reader + extracted searchable text).

## Offline-First PWA (macOS + Android, No Python Required)

Open **`https://cdpatnoe.github.io/reference-vault/`** in Chrome/Safari on any Mac or Chrome on Android:

1. **Install to device:** Use **Add to Home Screen** (Android) or **Install / Add to Dock** (macOS). The Service Worker caches the entire app shell for instant offline launches.
2. **Connect Google Drive (one-time per browser):** Click **Settings**, follow the built-in 5-step guide to paste your personal Google OAuth Client ID (Authorized JavaScript Origin: `https://cdpatnoe.github.io`), and click **Connect Google Drive → Sync Now**.
3. **Works offline immediately:** Even before connecting Google Drive, you can browse/edit local notes in IndexedDB, import local `.md`/`.pdf` files, or export a JSON backup.

## Quick Start (Python CLI on macOS / Linux / Windows)

```bash
# Recommended on multiple Macs:
pipx install git+https://github.com/cdpatnoe/reference-vault.git

# Or from a local clone:
python3 -m venv .venv && source .venv/bin/activate && pip install -e .

# 1. Initialize vault (creates starter folders, README.md, _index.md, FTS5 DB, and config.toml)
vault init --vault "~/Library/CloudStorage/GoogleDrive-you@gmail.com/My Drive/Reference Vault"

# 2. Incrementally index notes & PDFs and regenerate _index.md
vault index

# 3. Search offline across titles, tags, notes, and extracted PDF text
vault find "boiler reset" --folder Home
vault find --tag maintenance --json

# 4. Capture a new note or attachment
vault add "Boiler Manual Notes" --folder Home --tags home,boiler --summary "Reset steps" --body "Hold reset dial 5s."
vault add "Boiler Warranty 2026" --folder Home --file ~/Downloads/warranty.pdf

# 5. Open a note or top search match
vault open "boiler warranty"

# 6. One-time migration (dry-run by default; add --apply to write)
vault import notion ~/Downloads/NotionExport
vault import enex ~/Downloads/Home.enex --notebook Home --apply

# 7. Optional on-demand local Web UI (127.0.0.1 only, Ctrl+C to stop)
vault serve --open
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
