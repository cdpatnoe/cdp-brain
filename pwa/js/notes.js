/**
 * Ultra-minimal plain-text note parser, inline `#tag` extractor, summary
 * extractor, and deterministic `_index.md` generator for Reference Vault PWA.
 *
 * Option 2 convention:
 * - Filename (without extension) = title
 * - Folder = category (or `/` for vault root)
 * - File modified time (`mtimeMs`) = updated date (`YYYY-MM-DD`)
 * - Optional inline `#tags` anywhere in the text
 * - Zero YAML frontmatter, zero Markdown-to-HTML rendering, zero dependencies.
 */

const CONTROL_CHAR_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g;
const WHITESPACE_RE = /\s+/g;
const INLINE_TAG_RE = /(?:^|[\s(\[])#([A-Za-z][A-Za-z0-9_-]{0,39})/g;
const TAG_ONLY_LINE_RE =
  /^(?:#[A-Za-z][A-Za-z0-9_-]{0,39})(?:[\s,;]+#[A-Za-z][A-Za-z0-9_-]{0,39})*$/;

const textEncoder = new TextEncoder();

/**
 * Strip a leading UTF-8 BOM (`\ufeff`) and NUL / C0 / DEL control characters
 * while preserving tabs (`\t`) and newlines (`\r`, `\n`).
 *
 * @param {string} text
 * @returns {string}
 */
export function stripControlChars(text) {
  let str = String(text ?? '');
  if (str.startsWith('\ufeff')) {
    str = str.slice(1);
  }
  return str.replace(CONTROL_CHAR_RE, '');
}

/**
 * Extract optional inline `#tags` anywhere in plain text.
 *
 * Matches `(?:^|[\s(\[])#([A-Za-z][A-Za-z0-9_-]{0,39})`, deduplicates
 * case-insensitively while preserving first-seen casing and order, and ignores
 * pure numbers (`#123`) and URL fragments (`https://x.com#sec`).
 *
 * @param {string} text
 * @returns {string[]}
 */
export function extractInlineTags(text) {
  const clean = stripControlChars(text);
  const seen = new Set();
  const tags = [];

  for (const match of clean.matchAll(INLINE_TAG_RE)) {
    const tag = match[1];
    const key = tag.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      tags.push(tag);
    }
  }

  return tags;
}

function truncateClean(str, maxLen = 120) {
  const limit = Math.max(1, Number(maxLen) || 120);
  if (str.length <= limit) return str;
  if (limit === 1) return '…';
  return str.slice(0, limit - 1).trimEnd() + '…';
}

/**
 * Extract a clean single-line summary from plain text.
 *
 * Picks the first non-empty line that isn't solely `#tags`, strips control
 * characters, normalizes whitespace, and truncates cleanly with `…`.
 * Falls back to the first non-empty line if all non-empty lines are solely tags.
 *
 * @param {string} text
 * @param {number} [maxLen=120]
 * @returns {string}
 */
export function extractSummary(text, maxLen = 120) {
  const clean = stripControlChars(text)
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n');
  const lines = clean.split('\n');
  let firstNonEmpty = '';

  for (const rawLine of lines) {
    const normalized = rawLine.replace(WHITESPACE_RE, ' ').trim();
    if (!normalized) continue;
    if (!firstNonEmpty) {
      firstNonEmpty = normalized;
    }
    if (TAG_ONLY_LINE_RE.test(normalized)) {
      continue;
    }
    return truncateClean(normalized, maxLen);
  }

  return firstNonEmpty ? truncateClean(firstNonEmpty, maxLen) : '';
}

/**
 * Derive a note's title from its vault-relative path by taking the filename
 * stem without its extension (e.g. `Home/Boiler Manual Notes.txt` -> `Boiler Manual Notes`).
 *
 * @param {string} relPath
 * @returns {string}
 */
export function getTitleFromRelPath(relPath) {
  const clean = stripControlChars(relPath).replace(/\\/g, '/').trim();
  if (!clean) return '';
  const filename = clean.split('/').pop() || '';
  const dotIdx = filename.lastIndexOf('.');
  return dotIdx > 0 ? filename.slice(0, dotIdx) : filename;
}

function getFolderFromRelPath(relPath) {
  const clean = stripControlChars(relPath).replace(/\\/g, '/').trim();
  const idx = clean.lastIndexOf('/');
  return idx <= 0 ? '/' : clean.slice(0, idx);
}

function getFormatFromRelPath(relPath) {
  const clean = stripControlChars(relPath).replace(/\\/g, '/').trim();
  const filename = clean.split('/').pop() || '';
  const dotIdx = filename.lastIndexOf('.');
  return dotIdx > 0 ? filename.slice(dotIdx).toLowerCase() : '.txt';
}

/**
 * Parse a headerless plain-text note into a `DocRecord`.
 *
 * - `title`: filename stem without extension
 * - `folder`: parent directory or `'/'`
 * - `format`: lowercase file extension (defaults to `'.txt'`)
 * - `updated`: `YYYY-MM-DD` derived from `mtimeMs`
 * - `tags`: inline `#tags` extracted from the clean text
 * - `summary`: first non-tag prose line (or first non-empty line)
 * - `body`: clean plain text (zero headers stripped or required)
 *
 * @param {string} relPath
 * @param {string} rawText
 * @param {number} [mtimeMs=Date.now()]
 * @param {object} [extra={}]
 * @returns {object}
 */
export function parsePlainNote(relPath, rawText, mtimeMs = Date.now(), extra = {}) {
  const safeRelPath = stripControlChars(relPath).trim();
  const cleanText = stripControlChars(rawText)
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n');

  const parsedMtime = Number(mtimeMs);
  const safeMtimeMs = Number.isFinite(parsedMtime) ? parsedMtime : Date.now();
  const updated = new Date(safeMtimeMs).toISOString().slice(0, 10);
  const byteSize = textEncoder.encode(cleanText).byteLength;

  const record = {
    relPath: safeRelPath,
    folder: getFolderFromRelPath(safeRelPath),
    title: getTitleFromRelPath(safeRelPath),
    tags: extractInlineTags(cleanText),
    format: getFormatFromRelPath(safeRelPath),
    updated,
    summary: extractSummary(cleanText),
    body: cleanText,
    pdfText: '',
    size: byteSize,
    mtimeMs: safeMtimeMs,
    driveFileId: '',
    driveModifiedTime: '',
    dirty: false,
    source: 'local',
  };

  if (extra && typeof extra === 'object') {
    for (const [key, value] of Object.entries(extra)) {
      if (value !== undefined) {
        record[key] = value;
      }
    }
  }

  return record;
}

function escapeMdCell(text) {
  const sanitized = stripControlChars(String(text ?? ''));
  const cleaned = sanitized
    .split(/\r\n|\r|\n/)
    .join(' ')
    .replace(WHITESPACE_RE, ' ')
    .trim();
  return cleaned.replace(/\|/g, '\\|');
}

function formatTagsCell(tags) {
  if (!Array.isArray(tags) || tags.length === 0) {
    return '—';
  }
  const formatted = tags
    .map((tag) => escapeMdCell(String(tag ?? '').replace(/^#+/, '').trim()))
    .filter(Boolean)
    .map((tag) => `#${tag}`);
  return formatted.length ? formatted.join(' ') : '—';
}

function compareDocsForIndex(a, b) {
  const folderA = a.folder || '/';
  const folderB = b.folder || '/';
  const rootA = folderA === '/' ? 0 : 1;
  const rootB = folderB === '/' ? 0 : 1;
  if (rootA !== rootB) return rootA - rootB;

  const folderCmp = folderA.toLowerCase().localeCompare(folderB.toLowerCase());
  if (folderCmp !== 0) return folderCmp;

  const titleA = String(a.title || '');
  const titleB = String(b.title || '');
  const titleCmp = titleA.toLowerCase().localeCompare(titleB.toLowerCase());
  if (titleCmp !== 0) return titleCmp;

  return String(a.relPath || '')
    .toLowerCase()
    .localeCompare(String(b.relPath || '').toLowerCase());
}

/**
 * Render a deterministic, single-read `_index.md` lookup table matching the
 * Reference Vault indexer format.
 *
 * @param {Array<{ title?: string, folder?: string, tags?: string[], format?: string, fmt?: string, updated?: string, summary?: string, relPath?: string }>} docs
 * @returns {string}
 */
export function renderIndexMarkdown(docs = []) {
  const sorted = [...(Array.isArray(docs) ? docs : [])].sort(compareDocsForIndex);
  const lines = [
    '# Reference Vault — Index',
    '',
    'Read this single file first for instant, low-overhead lookups before opening individual notes or PDFs.',
    '',
    '| Title | Folder | Tags | Format | Updated | Summary |',
    '| :--- | :--- | :--- | :--- | :--- | :--- |',
  ];

  for (const doc of sorted) {
    const titleCell = escapeMdCell(doc.title || '');
    const folderCell = escapeMdCell(doc.folder || '/');
    const tagsCell = formatTagsCell(doc.tags);
    const fmtCell = escapeMdCell(doc.format ?? doc.fmt ?? '');
    const updatedCell = escapeMdCell(doc.updated || '');
    const summaryCell = doc.summary ? escapeMdCell(doc.summary) : '—';
    lines.push(
      `| ${titleCell} | ${folderCell} | ${tagsCell} | ${fmtCell} | ${updatedCell} | ${summaryCell} |`
    );
  }

  lines.push('');
  return lines.join('\n');
}
