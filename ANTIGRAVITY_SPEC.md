# Reference Vault — Antigravity Handoff Spec

## Goal

Build a fast, low-energy, cross-platform personal reference store (classic Evernote feel, no database bloat) backed by plain files in Google Drive (`Reference Vault/`).

## Design Principles

- **Local-first & open formats:** Plain `.md` notes and original `.pdf`/image attachments in human-readable folders (`Personal IDs/`, `Travel/`, `Home/`, `Taxes/`). No opaque UUID sync filenames.  
- **Single-read index:** Maintain `_index.md` (or JSON/SQLite local cache rebuilt on demand) at the vault root so both local search and AI assistants can locate items in one read.  
- **Low compute / energy footprint:** Prefer local full-text search (e.g., `ripgrep` / SQLite FTS5 / macOS Spotlight) over cloud AI or multi-hop MCP calls.  
- **Security:** Exclude or warn on highly sensitive government IDs if syncing unencrypted; optionally support age/GPG encryption or hand off secrets to a password manager.

## Suggested Next Steps in Antigravity

1. **Local watcher / indexer:** Script that scans `Reference Vault/` via Google Drive for Desktop and automatically regenerates `_index.md` (and optional `.index.json` / SQLite FTS5 index) with extracted PDF text snippets.  
2. **Fast CLI / launcher:** Lightweight `vault find <query>` and `vault add` commands (instant local search, opens notes/PDFs directly).  
3. **Optional minimal UI:** Local-first TUI or lightweight web UI (read/write Markdown, PDF preview, notebook/tag filtering) with zero background cloud server.  
4. **One-time migration script:** Import notes/PDFs from Notion/Evernote exports into the folder structure with clean filenames and tags preserved in YAML frontmatter.  
5. **Gemini integration:** Keep `_index.md` concise so Gemini can answer lookups in one single Drive read.

## Conventions

- Filenames: Descriptive title \+ extension (e.g., `Passport Renewal Notes.md`, `Boiler Manual 2025.pdf`).  
- Frontmatter (for `.md` files): `title`, `tags`, `updated`, optional `summary`.  
- Note on Drive auto-conversion: Files created via Drive UI/API as `text/markdown` may convert to Google Docs; for pure local `.md` files compatible with Git/Obsidian/Antigravity, write raw `.md` files directly via Google Drive for Desktop.