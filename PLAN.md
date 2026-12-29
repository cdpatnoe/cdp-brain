# Reference Vault — Initial Build Plan

A lightweight, cross-platform Evernote replacement backed by plain files in Google Drive (`Reference Vault/`). Built for instant local search, open file ownership, and minimal energy/compute overhead—with zero databases or always-on cloud servers.

## Goals & Non-Goals

**Goals**

- Store notes as plain Markdown (`.md`) with minimal YAML frontmatter alongside original `.pdf` and image attachments.  
- Use human-readable folder and file names (no opaque UUID sync filenames).  
- Sync cross-platform natively via **Google Drive for Desktop** (macOS) and the **Google Drive** app (mobile).  
- Search notes, tags, filenames, and PDF text in milliseconds locally using **SQLite FTS5** (zero cloud AI calls).  
- Maintain a compact root `_index.md` so Gemini or any assistant can locate files in a single read when needed.

**Non-Goals**

- No relational databases, canvas blocks, or real-time multiplayer editing.  
- No hosted backend, background daemon, or external vector/embedding pipeline.  
- No automatic syncing of highly sensitive secrets (recommend keeping passwords and government IDs in a dedicated password manager unless intentionally encrypted).

## Target Folder Layout

```
Reference Vault/
├── _index.md                 # Auto-generated, single-read lookup table for Gemini & humans
├── README.md                 # Short human guide & naming conventions
├── Personal IDs/             # Non-secret membership/reference numbers (optional)
├── Travel/                   # Itineraries, tickets, loyalty notes, PDFs
├── Home/                     # Manuals, warranties, paint codes, contractor notes
└── Taxes/                    # Tax summaries, reference notes, accountant PDFs
```

*Local search cache (keep outside Google Drive so it doesn't churn sync bandwidth):* `~/.local/share/refvault/index.db` (SQLite FTS5)

### Standard Note Frontmatter (`.md`)

```
---
title: Boiler Manual Notes
tags: [home, boiler, maintenance]
updated: 2026-12-29
summary: Service interval, reset steps, and engineer contact.
---
```

## Phased Build Plan

### Phase 1 — Local Vault & Incremental Indexer (MVP)

- **Tech:** Python 3.11+ using stdlib (`pathlib`, `sqlite3` with FTS5, `argparse`) plus a lightweight PDF text extractor (`pypdf` or `pdftotext` via `poppler` if installed).  
- **Config:** `~/.config/refvault/config.toml` storing `vault_path` (pointing to the local Google Drive for Desktop `Reference Vault` folder) and `db_path`.  
- **Commands:**  
  - `vault init` — verifies/creates starter folders (`Personal IDs`, `Travel`, `Home`, `Taxes`), writes pure `.md` `_index.md` and `README.md`, and initializes the FTS5 database.  
  - `vault index` — scans the vault incrementally (skip unchanged files by `mtime` \+ `size`), parses Markdown frontmatter/body, extracts text from PDFs, updates `~/.local/share/refvault/index.db`, and regenerates a clean `_index.md`.  
- **Check:** Running `vault index` twice in a row skips unchanged files and finishes in \<100 ms on a small vault.

### Phase 2 — Fast CLI Search & Capture

- **Commands:**  
  - `vault find <query> [--tag <tag>] [--folder <name>]` — instant FTS5 search across titles, tags, note bodies, and extracted PDF text, printing matching paths and short snippets.  
  - `vault add "<title>" --folder "<name>" [--tags a,b] [--file /path/to.pdf]` — creates a `.md` file with frontmatter (or copies/moves an attachment into the vault with a clean filename) and updates the index.  
  - `vault open <query-or-path>` — opens the best match directly on macOS via `open`.  
- **Optional shortcut:** Add a shell alias or small Raycast/Spotlight script wrapper for one-keystroke lookups.

### Phase 3 — One-Time Migration Helpers

- **Notion importer:** Parse a Notion Markdown \+ CSV export into clean folders with YAML frontmatter and relative links to PDFs/attachments.  
- **Evernote importer (`.enex`):** Parse XML notes into Markdown, extract embedded PDFs/images beside the note, and preserve notebook names as folders and tags in frontmatter.  
- **Dry-run & privacy flag:** `--dry-run` by default, listing filenames and flagging notes matching sensitive patterns (e.g., `NI`, `UTR`, `passport`, `SSN`, `policy`) for manual review before copying.

### Phase 4 — Optional Minimal Local UI

- Only build if CLI \+ Obsidian/Spotlight isn't enough.  
- Single local-only web server (`127.0.0.1`, started on demand—not always-on) with clean search bar, notebook/tag filters, Markdown reader/editor, and inline PDF viewer.

## Verification & Acceptance Criteria

- All notes are genuine raw `.md` files (not Google Docs wrappers) readable by Obsidian, VS Code, macOS Spotlight, and `ripgrep`.  
- PDFs remain untouched original files right beside notes.  
- `vault index` produces a compact `_index.md` with columns: `Title | Folder | Tags | Format | Updated | Summary`.  
- `vault find` works completely offline with zero network calls.  
- No sensitive IDs are imported automatically without explicit confirmation.

## Starter Prompt for Antigravity

> Read `PLAN.md`. Implement Phase 1 of **Reference Vault** using Python 3 stdlib (`pathlib`, `sqlite3` FTS5, `argparse`) and minimal dependencies for PDF text extraction (`pypdf`). Keep the SQLite index outside Google Drive at `~/.local/share/refvault/index.db`, support incremental indexing by `mtime` \+ `size`, and generate a clean root `_index.md`. Write unit tests using a temporary directory with sample `.md` files and one sample PDF, and keep everything offline-first with zero background services.