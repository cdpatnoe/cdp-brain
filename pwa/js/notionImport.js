/**
 * Client-only Notion export importer (.zip or unzipped folder) for cdp-brain PWA.
 *
 * Converts Notion Markdown + CSV exports into unified JSON `ItemRecord`s
 * (notes, PDFs, and images), extracts embedded PDF text, strips Notion's
 * trailing 32-hex UUID suffixes, and runs a mandatory dry-run preview +
 * `scanSensitive()` privacy gate before writing anything.
 *
 * Zero external dependencies — uses native `DecompressionStream('deflate-raw')`
 * for standard ZIP files (including Notion's nested zip-inside-zip exports).
 */

import {
  cleanTitle,
  createItem,
  extractInlineTags,
  extractSummary,
  generateId,
  normalizeTags,
  stripControlChars,
  stripUuidFromFileName,
  stripUuidTokens,
} from './model.js';
import { extractPdfTextFromBuffer } from './pdfText.js';
import { scanSensitive } from './privacy.js';

const IMAGE_EXTS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.gif',
  '.heic',
  '.svg',
  '.avif',
  '.bmp',
  '.tif',
  '.tiff',
]);
const PDF_EXTS = new Set(['.pdf']);
const ATTACHMENT_EXTS = new Set([...IMAGE_EXTS, ...PDF_EXTS]);
const NOTE_EXTS = new Set(['.md', '.markdown', '.txt']);

const EXT_TO_MIME = {
  '.pdf': 'application/pdf',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.heic': 'image/heic',
  '.svg': 'image/svg+xml',
  '.avif': 'image/avif',
  '.bmp': 'image/bmp',
  '.tif': 'image/tiff',
  '.tiff': 'image/tiff',
};

const MAX_ZIP_ENTRIES = 2000;
const MAX_TOTAL_BYTES = 150 * 1024 * 1024; // 150 MB safety cap against zip bombs
const MAX_NESTED_ZIP_DEPTH = 2;

const textDecoder = new TextDecoder('utf-8', { fatal: false });

/**
 * Strip Notion's 32-hex UUIDs (including `_all` suffixes) and hyphenated UUIDs
 * from a filename or folder name while preserving file extensions.
 *
 * @param {string} name
 * @returns {string}
 */
export function stripNotionUuid(name) {
  return stripUuidFromFileName(name);
}

function sanitizeSegment(raw) {
  return stripControlChars(String(raw ?? ''))
    .replace(/[\\/:*?"<>|]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^\.+/, '');
}

function sanitizeFilenameWithExt(rawName, forceExt = '') {
  const stripped = stripNotionUuid(rawName);
  const dotIdx = stripped.lastIndexOf('.');
  const rawStem = dotIdx > 0 ? stripped.slice(0, dotIdx) : stripped;
  const origExt = dotIdx > 0 ? stripped.slice(dotIdx).toLowerCase() : '';
  const stem = sanitizeSegment(rawStem) || 'Untitled Note';
  const ext = forceExt || origExt;
  return `${stem}${ext}`;
}

function getExt(path) {
  const name = path.split('/').pop() || '';
  const dotIdx = name.lastIndexOf('.');
  return dotIdx > 0 ? name.slice(dotIdx).toLowerCase() : '';
}

function getTitleFromPath(relPath) {
  const clean = stripControlChars(relPath).replace(/\\/g, '/').trim();
  if (!clean) return 'Untitled';
  const filename = clean.split('/').pop() || '';
  const dotIdx = filename.lastIndexOf('.');
  return (dotIdx > 0 ? filename.slice(0, dotIdx) : filename) || 'Untitled';
}

function normalizePosixPath(rawPath) {
  const parts = String(rawPath ?? '')
    .replace(/\\/g, '/')
    .split('/')
    .map((p) => p.trim())
    .filter(Boolean);

  const safe = [];
  for (const part of parts) {
    if (part === '.' || part === '..') return '';
    if (part === '__MACOSX' || part.startsWith('.')) return '';
    safe.push(part);
  }
  return safe.join('/');
}

/**
 * Strip a single shared wrapper folder when every entry sits inside one root
 * directory (typical of unzipped Notion exports).
 */
function stripCommonTopFolder(entries) {
  if (entries.length === 0) return entries;
  const firstSegments = new Set();
  let allNested = true;
  for (const entry of entries) {
    const slashIdx = entry.path.indexOf('/');
    if (slashIdx === -1) {
      allNested = false;
      break;
    }
    firstSegments.add(entry.path.slice(0, slashIdx));
  }
  if (!allNested || firstSegments.size !== 1) {
    return entries;
  }
  const prefix = `${Array.from(firstSegments)[0]}/`;
  return entries
    .map((entry) => ({
      ...entry,
      path: entry.path.slice(prefix.length),
    }))
    .filter((entry) => entry.path.length > 0);
}

async function inflateRawBytes(compressedBytes) {
  if (typeof globalThis.DecompressionStream !== 'function') {
    throw new Error(
      'This browser does not support built-in ZIP decompression. Unzip the export and use Import Notion Folder instead.'
    );
  }
  const ds = new globalThis.DecompressionStream('deflate-raw');
  const writer = ds.writable.getWriter();
  const writePromise = writer.write(compressedBytes).then(() => writer.close());
  const chunks = [];
  const reader = ds.readable.getReader();
  let total = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_TOTAL_BYTES) {
        throw new Error('ZIP entry exceeds maximum safe size limit.');
      }
      chunks.push(value);
    }
  } finally {
    await writePromise.catch(() => {});
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

/**
 * Parse a standard ZIP archive into normalized `{ path, bytes, mtimeMs }` entries,
 * automatically unwrapping Notion's nested `.zip`-inside-`.zip` structure.
 *
 * @param {ArrayBuffer | Uint8Array} buffer
 * @param {number} [depth=0]
 * @returns {Promise<Array<{ path: string, bytes: Uint8Array, mtimeMs: number }>>}
 */
export async function readZipEntries(buffer, depth = 0) {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

  // Locate End of Central Directory (EOCD) signature 0x06054b50 from tail.
  const minOffset = Math.max(0, bytes.byteLength - 65557);
  let eocdOffset = -1;
  for (let i = bytes.byteLength - 22; i >= minOffset; i -= 1) {
    if (view.getUint32(i, true) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset === -1) {
    throw new Error('File is not a valid ZIP archive.');
  }

  const totalEntries = view.getUint16(eocdOffset + 10, true);
  const centralDirSize = view.getUint32(eocdOffset + 12, true);
  const centralDirOffset = view.getUint32(eocdOffset + 16, true);

  if (totalEntries > MAX_ZIP_ENTRIES) {
    throw new Error(`ZIP archive has too many entries (${totalEntries} > ${MAX_ZIP_ENTRIES}).`);
  }
  if (centralDirOffset + centralDirSize > bytes.byteLength) {
    throw new Error('ZIP central directory is truncated or corrupted.');
  }

  const entries = [];
  let cursor = centralDirOffset;
  let totalUncompressed = 0;

  for (let idx = 0; idx < totalEntries; idx += 1) {
    if (cursor + 46 > bytes.byteLength || view.getUint32(cursor, true) !== 0x02014b50) {
      throw new Error('Invalid ZIP central directory header.');
    }
    const flags = view.getUint16(cursor + 8, true);
    const method = view.getUint16(cursor + 10, true);
    const compressedSize = view.getUint32(cursor + 20, true);
    const uncompressedSize = view.getUint32(cursor + 24, true);
    const nameLen = view.getUint16(cursor + 28, true);
    const extraLen = view.getUint16(cursor + 30, true);
    const commentLen = view.getUint16(cursor + 32, true);
    const localHeaderOffset = view.getUint32(cursor + 42, true);

    const rawNameBytes = bytes.subarray(cursor + 46, cursor + 46 + nameLen);
    const rawName = textDecoder.decode(rawNameBytes);
    cursor += 46 + nameLen + extraLen + commentLen;

    if (rawName.endsWith('/')) continue; // directory entry
    const cleanPath = normalizePosixPath(rawName);
    if (!cleanPath) continue;

    if (flags & 0x1) {
      throw new Error(`Encrypted ZIP entry cannot be imported: ${cleanPath}`);
    }

    totalUncompressed += uncompressedSize;
    if (totalUncompressed > MAX_TOTAL_BYTES) {
      throw new Error('ZIP archive exceeds maximum safe uncompressed size (150 MB).');
    }

    if (
      localHeaderOffset + 30 > bytes.byteLength ||
      view.getUint32(localHeaderOffset, true) !== 0x04034b50
    ) {
      throw new Error(`Corrupted local header for ZIP entry: ${cleanPath}`);
    }
    const localNameLen = view.getUint16(localHeaderOffset + 26, true);
    const localExtraLen = view.getUint16(localHeaderOffset + 28, true);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > bytes.byteLength) {
      throw new Error(`Truncated data for ZIP entry: ${cleanPath}`);
    }

    const compressedSlice = bytes.subarray(dataStart, dataEnd);
    let dataBytes;
    if (method === 0) {
      dataBytes = new Uint8Array(compressedSlice);
    } else if (method === 8) {
      dataBytes = await inflateRawBytes(compressedSlice);
    } else {
      throw new Error(`Unsupported ZIP compression method (${method}) for ${cleanPath}`);
    }

    // Automatically unwrap Notion's nested Export-*.zip inside the outer zip.
    if (cleanPath.toLowerCase().endsWith('.zip') && depth < MAX_NESTED_ZIP_DEPTH) {
      const nested = await readZipEntries(dataBytes, depth + 1);
      entries.push(...nested);
    } else {
      entries.push({ path: cleanPath, bytes: dataBytes, mtimeMs: Date.now() });
    }
  }

  return depth === 0 ? stripCommonTopFolder(entries) : entries;
}

/**
 * Convert a browser `FileList` (from `<input webkitdirectory>`) into normalized
 * `{ path, bytes, mtimeMs }` entries.
 *
 * @param {FileList | Array<File>} fileList
 * @returns {Promise<Array<{ path: string, bytes: Uint8Array, mtimeMs: number }>>}
 */
export async function readFolderEntries(fileList) {
  const entries = [];
  let totalBytes = 0;
  for (const file of Array.from(fileList || [])) {
    const rawRel = file.webkitRelativePath || file.name || '';
    const cleanPath = normalizePosixPath(rawRel);
    if (!cleanPath) continue;
    totalBytes += Number(file.size || 0);
    if (totalBytes > MAX_TOTAL_BYTES) {
      throw new Error('Selected folder exceeds maximum safe import size (150 MB).');
    }
    const ab = await file.arrayBuffer();
    entries.push({
      path: cleanPath,
      bytes: new Uint8Array(ab),
      mtimeMs: Number(file.lastModified) || Date.now(),
    });
  }
  return stripCommonTopFolder(entries);
}

/**
 * Minimal RFC-4180 CSV parser (handles quoted fields, commas inside quotes,
 * and escaped `""` quotes) for Notion database metadata exports.
 *
 * @param {string} csvText
 * @returns {Array<Record<string, string>>}
 */
export function parseCsv(csvText) {
  const text = stripControlChars(String(csvText ?? '')).replace(/\r\n?/g, '\n');
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field);
      field = '';
    } else if (ch === '\n') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else {
      field += ch;
    }
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }

  if (rows.length < 2) return [];
  const headers = rows[0].map((h) => h.trim().toLowerCase());
  const records = [];
  for (let r = 1; r < rows.length; r += 1) {
    const cells = rows[r];
    if (cells.every((c) => !c.trim())) continue;
    const obj = {};
    for (let c = 0; c < headers.length; c += 1) {
      if (headers[c]) {
        obj[headers[c]] = (cells[c] || '').trim();
      }
    }
    records.push(obj);
  }
  return records;
}

function collectCsvTagsByTitle(entries) {
  const map = new Map();
  for (const entry of entries) {
    if (getExt(entry.path) !== '.csv') continue;
    const text = textDecoder.decode(entry.bytes);
    const records = parseCsv(text);
    for (const rec of records) {
      const titleKey = (rec.name || rec.title || rec.page || '').trim().toLowerCase();
      if (!titleKey) continue;
      const rawTags = rec.tags || rec.tag || rec.labels || rec.category || '';
      if (!rawTags) continue;
      const tags = rawTags
        .split(/[,;]/)
        .map((t) =>
          t
            .trim()
            .replace(/^#+/, '')
            .replace(/\s+/g, '-')
            .replace(/[^A-Za-z0-9_-]/g, '')
        )
        .filter((t) => /^[A-Za-z][A-Za-z0-9_-]{0,39}$/.test(t));
      if (tags.length > 0) {
        const existing = map.get(titleKey) || [];
        map.set(titleKey, [...existing, ...tags]);
      }
    }
  }
  return map;
}

/**
 * Convert Notion Markdown text into clean headerless plain text, converting
 * relative attachment links into `Attachment: <filename>` lines.
 *
 * @param {string} mdText
 * @param {Map<string, string>} attachmentNameMap
 * @returns {string}
 */
export function notionMarkdownToPlainText(mdText, attachmentNameMap = new Map()) {
  let text = stripControlChars(String(mdText ?? '')).replace(/\r\n?/g, '\n');

  // Strip optional YAML frontmatter if present.
  if (text.startsWith('---\n')) {
    const closeIdx = text.indexOf('\n---\n', 4);
    if (closeIdx !== -1) {
      text = text.slice(closeIdx + 5);
    }
  }

  // Convert Markdown image/attachment links `![alt](target)` and `[label](target)`.
  text = text.replace(/!?\[([^\]]*)\]\(([^)]+)\)/g, (_match, label, rawTarget) => {
    const target = rawTarget.trim().replace(/^<|>$/g, '');
    if (/^(https?:|mailto:)/i.test(target)) {
      return label && label !== target ? `${label} (${target})` : target;
    }
    let decoded = target;
    try {
      decoded = decodeURIComponent(target);
    } catch {
      decoded = target;
    }
    const base = decoded.split('/').pop() || decoded;
    const mapped =
      attachmentNameMap.get(decoded.toLowerCase()) ||
      attachmentNameMap.get(base.toLowerCase()) ||
      stripNotionUuid(base);
    if (ATTACHMENT_EXTS.has(getExt(mapped))) {
      return `Attachment: ${mapped}`;
    }
    return label || stripNotionUuid(base);
  });

  // Remove ATX heading markers (`# Heading` -> `Heading`) while keeping inline `#tags`.
  text = text.replace(/^[ \t]*#{1,6}[ \t]+/gm, '');
  // Remove code fence delimiters while keeping code contents.
  text = text.replace(/^[ \t]*```[^\n]*\n?/gm, '');
  // Clean blockquote prefixes.
  text = text.replace(/^[ \t]*>[ \t]?/gm, '');
  // Clean bold/italic/strikethrough/inline-code wrappers.
  text = text.replace(/\*\*([^*]+)\*\*/g, '$1');
  text = text.replace(/__([^_]+)__/g, '$1');
  text = text.replace(/(^|[^*])\*([^*\n]+)\*/g, '$1$2');
  text = text.replace(/~~([^~]+)~~/g, '$1');
  text = text.replace(/`([^`\n]+)`/g, '$1');
  // Normalize excessive blank lines.
  text = text.replace(/\n{3,}/g, '\n\n').trim();
  return text;
}

function cleanFolderPath(rawDir) {
  if (!rawDir) return '/';
  const cleaned = rawDir
    .split('/')
    .map((seg) => sanitizeSegment(stripNotionUuid(seg)))
    .filter(Boolean);
  return cleaned.length > 0 ? cleaned.join('/') : '/';
}

function allocateUniquePath(folder, filename, usedPaths) {
  const cleanFolder = !folder || folder === '/' ? '' : folder;
  const dotIdx = filename.lastIndexOf('.');
  const stem = dotIdx > 0 ? filename.slice(0, dotIdx) : filename;
  const ext = dotIdx > 0 ? filename.slice(dotIdx) : '';

  let candidate = cleanFolder ? `${cleanFolder}/${filename}` : filename;
  let n = 2;
  while (usedPaths.has(candidate.toLowerCase())) {
    const numbered = `${stem}-${n}${ext}`;
    candidate = cleanFolder ? `${cleanFolder}/${numbered}` : numbered;
    n += 1;
  }
  usedPaths.add(candidate.toLowerCase());
  return candidate;
}

function extractExistingPaths(existingItemsOrPaths) {
  const used = new Set();
  for (const entry of existingItemsOrPaths || []) {
    if (typeof entry === 'string' && entry.trim()) {
      used.add(entry.trim().toLowerCase());
    } else if (entry && typeof entry === 'object') {
      const folder = entry.folder && entry.folder !== '/' ? `${entry.folder}/` : '';
      if (entry.kind === 'note' && entry.title) {
        used.add(`${folder}${entry.title}.txt`.toLowerCase());
      } else if (entry.attachment?.fileName) {
        used.add(`${folder}${entry.attachment.fileName}`.toLowerCase());
      }
    }
  }
  return used;
}

function resolveRelativePosixPath(baseDir, rawTarget) {
  let target = String(rawTarget ?? '').trim().replace(/^<|>$/g, '');
  if (!target || /^(https?:|mailto:|data:|tel:|#)/i.test(target)) {
    return null;
  }
  // Drop optional Markdown title after whitespace inside `(... "title")` if unencoded.
  const titleMatch = target.match(/^(\S+)\s+["'][^"']*["']$/);
  if (titleMatch) {
    target = titleMatch[1];
  }
  // Strip local `#fragment` or `?query` suffixes.
  target = target.split('#')[0].split('?')[0].trim();
  if (!target) return null;

  // Handle Notion's occasional `attachment:<uuid>:<filename>` URI scheme.
  const notionAttMatch = target.match(/^attachment:[^:]+:(.+)$/i);
  if (notionAttMatch) {
    target = notionAttMatch[1];
  }

  let decoded = target;
  try {
    decoded = decodeURIComponent(target);
  } catch {
    decoded = target;
  }
  decoded = decoded.replace(/\\/g, '/').trim();
  if (!decoded) return null;

  const isAbs = decoded.startsWith('/');
  const combined = isAbs ? decoded : baseDir ? `${baseDir}/${decoded}` : decoded;
  const parts = combined.split('/');
  const stack = [];
  for (const part of parts) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (stack.length > 0) stack.pop();
    } else {
      stack.push(part);
    }
  }
  const resolvedPath = stack.join('/');
  const baseName = stack.length > 0 ? stack[stack.length - 1] : decoded.split('/').pop() || '';
  if (!baseName) return null;

  return {
    decodedPath: decoded.replace(/^\/+/, ''),
    resolvedPath,
    baseName,
    cleanBaseName: sanitizeFilenameWithExt(baseName),
  };
}

function extractLocalAttachmentRefs(rawMarkdown, noteRawDir) {
  const text = stripControlChars(String(rawMarkdown ?? ''));
  const refs = [];
  const seen = new Set();

  const pushTarget = (rawTarget) => {
    const resolved = resolveRelativePosixPath(noteRawDir, rawTarget);
    if (!resolved) return;
    const ext = getExt(resolved.baseName);
    if (!ATTACHMENT_EXTS.has(ext)) return;
    const key = `${resolved.resolvedPath.toLowerCase()}|${resolved.baseName.toLowerCase()}`;
    if (!seen.has(key)) {
      seen.add(key);
      refs.push(resolved);
    }
  };

  // Markdown images `![alt](target)` and links `[label](target)`
  for (const match of text.matchAll(/!?\[[^\]]*\]\(([^)]+)\)/g)) {
    pushTarget(match[1]);
  }
  // HTML `<img src="target">` tags sometimes emitted inside Notion callouts/tables
  for (const match of text.matchAll(/<img\b[^>]*\bsrc\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>]+))/gi)) {
    pushTarget(match[1] || match[2] || match[3] || '');
  }

  return refs;
}

function allocateNoteAttachmentName(rawCleanName, usedNames) {
  const dotIdx = rawCleanName.lastIndexOf('.');
  const stem = dotIdx > 0 ? rawCleanName.slice(0, dotIdx) : rawCleanName;
  const ext = dotIdx > 0 ? rawCleanName.slice(dotIdx) : '';
  let candidate = rawCleanName;
  let n = 2;
  while (usedNames.has(candidate.toLowerCase())) {
    candidate = `${stem}-${n}${ext}`;
    n += 1;
  }
  usedNames.add(candidate.toLowerCase());
  return candidate;
}

/**
 * Build a safe dry-run Notion import plan (writes nothing to IndexedDB).
 *
 * Images and PDFs referenced by a Notion note (via Markdown/HTML links or
 * Notion's sibling page asset folder) are embedded directly into that note's
 * `embeddedAttachments` array so they appear inline inside the note. Any
 * unlinked attachments remain in `attachments` as standalone items.
 *
 * @param {Array<{ path: string, bytes: Uint8Array, mtimeMs?: number }>} entries
 * @param {Iterable<string | object>} [existingPaths=[]]
 * @returns {{
 *   notes: Array<{
 *     sourcePath: string,
 *     destRelPath: string,
 *     folder: string,
 *     title: string,
 *     tags: string[],
 *     plainText: string,
 *     embeddedAttachments: Array<{ sourcePath: string, fileName: string, format: string, mimeType: string, kind: 'pdf' | 'image', bytes: Uint8Array, mtimeMs: number, sensitiveFindings: Array<object> }>,
 *     mtimeMs: number,
 *     sensitiveFindings: Array<object>
 *   }>,
 *   attachments: Array<{ sourcePath: string, destRelPath: string, folder: string, title: string, fileName: string, format: string, mimeType: string, kind: 'pdf' | 'image', bytes: Uint8Array, mtimeMs: number, sensitiveFindings: Array<object> }>,
 *   embeddedAttachmentCount: number,
 *   sensitiveNotes: Array<object>,
 *   skippedFiles: string[],
 *   warnings: string[]
 * }}
 */
export function planNotionImport(entries, existingPaths = []) {
  const usedPaths = extractExistingPaths(existingPaths);
  const csvTagsByTitle = collectCsvTagsByTitle(entries);

  const rawAttachments = [];
  const rawNotes = [];
  const skippedFiles = [];
  const warnings = [];

  for (const entry of entries) {
    const ext = getExt(entry.path);
    if (ext === '.csv') {
      continue;
    }
    if (NOTE_EXTS.has(ext)) {
      rawNotes.push(entry);
    } else if (ATTACHMENT_EXTS.has(ext)) {
      rawAttachments.push(entry);
    } else {
      skippedFiles.push(entry.path);
    }
  }

  // Index all attachments first so notes can match and embed referenced assets.
  const attachmentNameMap = new Map();
  const allAttachmentMeta = [];
  const byNormPath = new Map();
  const byRawDir = new Map();
  const byBaseName = new Map();
  const byCleanBaseName = new Map();

  const pushToMapList = (map, key, val) => {
    const list = map.get(key) || [];
    list.push(val);
    map.set(key, list);
  };

  for (const entry of rawAttachments) {
    const slashIdx = entry.path.lastIndexOf('/');
    const rawDir = slashIdx === -1 ? '' : entry.path.slice(0, slashIdx);
    const rawFile = slashIdx === -1 ? entry.path : entry.path.slice(slashIdx + 1);

    const folder = cleanFolderPath(rawDir);
    const cleanFile = sanitizeFilenameWithExt(rawFile);
    const format = getExt(cleanFile);
    const mimeType = EXT_TO_MIME[format] || 'application/octet-stream';
    const kind = format === '.pdf' ? 'pdf' : 'image';
    const sensitiveFindings = scanSensitive('', cleanFile);

    const meta = {
      sourcePath: entry.path,
      rawDir,
      rawFile,
      folder,
      cleanFile,
      format,
      mimeType,
      kind,
      bytes: entry.bytes,
      mtimeMs: entry.mtimeMs || Date.now(),
      sensitiveFindings,
    };
    allAttachmentMeta.push(meta);

    byNormPath.set(entry.path.toLowerCase(), meta);
    pushToMapList(byRawDir, rawDir.toLowerCase(), meta);
    pushToMapList(byBaseName, rawFile.toLowerCase(), meta);
    pushToMapList(byCleanBaseName, cleanFile.toLowerCase(), meta);

    attachmentNameMap.set(entry.path.toLowerCase(), cleanFile);
    attachmentNameMap.set(rawFile.toLowerCase(), cleanFile);
  }

  const claimedAttachmentPaths = new Set();
  const notes = [];
  const sensitiveNotes = [];
  let embeddedAttachmentCount = 0;

  const findAttachmentForRef = (ref, noteRawDir, rawSiblingDirLower) => {
    // 1. Exact path resolved relative to the note's directory.
    const byResolved = byNormPath.get(ref.resolvedPath.toLowerCase());
    if (byResolved) return byResolved;

    // 2. Exact decoded path as written.
    const byDecoded = byNormPath.get(ref.decodedPath.toLowerCase());
    if (byDecoded) return byDecoded;

    // 3. Match inside the note's sibling asset folder or same directory.
    const baseLower = ref.baseName.toLowerCase();
    const cleanBaseLower = ref.cleanBaseName.toLowerCase();
    const siblingList = byRawDir.get(rawSiblingDirLower) || [];
    const inSibling = siblingList.find(
      (m) => m.rawFile.toLowerCase() === baseLower || m.cleanFile.toLowerCase() === cleanBaseLower
    );
    if (inSibling) return inSibling;

    const sameDirList = byRawDir.get(noteRawDir.toLowerCase()) || [];
    const inSameDir = sameDirList.find(
      (m) => m.rawFile.toLowerCase() === baseLower || m.cleanFile.toLowerCase() === cleanBaseLower
    );
    if (inSameDir) return inSameDir;

    // 4. Fallback to basename match when unambiguous (or endsWith decodedPath).
    const suffixTarget = `/${ref.decodedPath.toLowerCase()}`;
    const bySuffix = allAttachmentMeta.find((m) => m.sourcePath.toLowerCase().endsWith(suffixTarget));
    if (bySuffix) return bySuffix;

    const byBase = byBaseName.get(baseLower) || [];
    if (byBase.length === 1) return byBase[0];

    const byCleanBase = byCleanBaseName.get(cleanBaseLower) || [];
    if (byCleanBase.length === 1) return byCleanBase[0];

    return null;
  };

  for (const entry of rawNotes) {
    const slashIdx = entry.path.lastIndexOf('/');
    const rawDir = slashIdx === -1 ? '' : entry.path.slice(0, slashIdx);
    const rawFile = slashIdx === -1 ? entry.path : entry.path.slice(slashIdx + 1);

    const rawText = textDecoder.decode(entry.bytes);
    const plainText = notionMarkdownToPlainText(rawText, attachmentNameMap);

    const folder = cleanFolderPath(rawDir);
    const rawDotIdx = rawFile.lastIndexOf('.');
    const rawStem = rawDotIdx > 0 ? rawFile.slice(0, rawDotIdx) : rawFile;
    const isUuidOnlyName = !stripUuidTokens(rawStem);
    const effectiveName = isUuidOnlyName ? `${cleanTitle('', plainText)}.txt` : rawFile;
    const cleanFile = sanitizeFilenameWithExt(effectiveName, '.txt');
    const destRelPath = allocateUniquePath(folder, cleanFile, usedPaths);
    const title = cleanTitle(getTitleFromPath(destRelPath), plainText);

    // Match attachments referenced in Markdown/HTML or stored in this note's sibling asset folder.
    const rawSiblingDirLower = (rawDir ? `${rawDir}/${rawStem}` : rawStem).toLowerCase();
    const matchedMeta = [];
    const matchedSourcePaths = new Set();

    for (const ref of extractLocalAttachmentRefs(rawText, rawDir)) {
      const hit = findAttachmentForRef(ref, rawDir, rawSiblingDirLower);
      if (hit && !matchedSourcePaths.has(hit.sourcePath)) {
        matchedSourcePaths.add(hit.sourcePath);
        matchedMeta.push(hit);
      }
    }

    for (const siblingAtt of byRawDir.get(rawSiblingDirLower) || []) {
      if (!matchedSourcePaths.has(siblingAtt.sourcePath)) {
        matchedSourcePaths.add(siblingAtt.sourcePath);
        matchedMeta.push(siblingAtt);
      }
    }

    const usedNoteAttNames = new Set();
    const embeddedAttachments = matchedMeta.map((meta) => {
      claimedAttachmentPaths.add(meta.sourcePath);
      const uniqueName = allocateNoteAttachmentName(meta.cleanFile, usedNoteAttNames);
      return {
        sourcePath: meta.sourcePath,
        fileName: uniqueName,
        format: meta.format,
        mimeType: meta.mimeType,
        kind: meta.kind,
        bytes: meta.bytes,
        mtimeMs: meta.mtimeMs,
        sensitiveFindings: meta.sensitiveFindings,
      };
    });
    embeddedAttachmentCount += embeddedAttachments.length;

    // Combine inline `#tags` and Notion CSV tags into first-class normalized tags.
    const inlineTags = extractInlineTags(plainText);
    const csvTags = csvTagsByTitle.get(title.toLowerCase()) || [];
    const tags = normalizeTags([...inlineTags, ...csvTags]);

    const sensitiveFindings = [
      ...scanSensitive(plainText, destRelPath),
      ...embeddedAttachments.flatMap((att) => att.sensitiveFindings || []),
    ];

    const noteItem = {
      sourcePath: entry.path,
      destRelPath,
      folder,
      title,
      tags,
      plainText,
      embeddedAttachments,
      mtimeMs: entry.mtimeMs || Date.now(),
      sensitiveFindings,
    };
    notes.push(noteItem);
    if (sensitiveFindings.length > 0) {
      sensitiveNotes.push(noteItem);
    }
  }

  // Remaining unlinked attachments become standalone PDF/image items so nothing is lost.
  const attachments = [];
  for (const meta of allAttachmentMeta) {
    if (claimedAttachmentPaths.has(meta.sourcePath)) continue;
    const destRelPath = allocateUniquePath(meta.folder, meta.cleanFile, usedPaths);
    const destFilename = destRelPath.split('/').pop();
    const title = getTitleFromPath(destRelPath);
    const sensitiveFindings = scanSensitive('', destRelPath);
    attachments.push({
      sourcePath: meta.sourcePath,
      destRelPath,
      folder: meta.folder,
      title,
      fileName: destFilename,
      format: meta.format,
      mimeType: meta.mimeType,
      kind: meta.kind,
      bytes: meta.bytes,
      mtimeMs: meta.mtimeMs,
      sensitiveFindings,
    });
  }

  return {
    notes,
    attachments,
    embeddedAttachmentCount,
    sensitiveNotes,
    skippedFiles,
    warnings,
  };
}

/**
 * Apply a previously generated dry-run Notion import plan into JSON item storage.
 *
 * Writes unified JSON `ItemRecord`s via `putItem` and binary blobs keyed by
 * `att.id` (for embedded note attachments) or `item.id` (for standalone
 * attachments) via `putBlob`. Sensitive items are skipped by default unless
 * `allowSensitive === true`.
 *
 * @param {ReturnType<typeof planNotionImport>} plan
 * @param {object} deps
 * @param {boolean} [deps.allowSensitive=false]
 * @param {(item: object) => Promise<object>} deps.putItem
 * @param {(id: string, blob: Blob) => Promise<void>} deps.putBlob
 * @param {(buf: ArrayBuffer) => Promise<string>} [deps.extractPdfText=extractPdfTextFromBuffer]
 * @returns {Promise<{
 *   importedNotes: number,
 *   importedAttachments: number,
 *   importedEmbeddedAttachments: number,
 *   importedStandaloneAttachments: number,
 *   skippedSensitive: number,
 *   warnings: string[]
 * }>}
 */
export async function applyNotionImportPlan(
  plan,
  {
    allowSensitive = false,
    putItem,
    putBlob,
    extractPdfText = extractPdfTextFromBuffer,
  }
) {
  let importedNotes = 0;
  let importedEmbeddedAttachments = 0;
  let importedStandaloneAttachments = 0;
  let skippedSensitive = 0;
  const warnings = [...(plan.warnings || [])];

  for (const item of plan.notes) {
    if (item.sensitiveFindings.length > 0 && !allowSensitive) {
      skippedSensitive += 1;
      continue;
    }

    const noteAttachments = [];
    for (const att of Array.isArray(item.embeddedAttachments) ? item.embeddedAttachments : []) {
      let extractedText = '';
      if (att.format === '.pdf') {
        try {
          const ab = att.bytes.buffer.slice(
            att.bytes.byteOffset,
            att.bytes.byteOffset + att.bytes.byteLength
          );
          extractedText = await extractPdfText(ab);
        } catch (err) {
          warnings.push(`Could not extract text from ${att.fileName}: ${err.message}`);
        }
      }

      const attFindings = extractedText
        ? scanSensitive(extractedText, att.fileName)
        : att.sensitiveFindings || [];
      if (attFindings.length > 0 && !allowSensitive) {
        skippedSensitive += 1;
        warnings.push(
          `Skipped sensitive embedded attachment "${att.fileName}" on "${item.title}".`
        );
        continue;
      }

      const attId = generateId();
      const mimeType = att.mimeType || EXT_TO_MIME[att.format] || 'application/octet-stream';
      const blob = new Blob([att.bytes], { type: mimeType });
      await putBlob(attId, blob);

      noteAttachments.push({
        id: attId,
        fileName: att.fileName || 'attachment',
        mimeType,
        size: att.bytes.byteLength,
        driveFileId: '',
        extractedText,
      });
      importedEmbeddedAttachments += 1;
    }

    const iso = new Date(item.mtimeMs || Date.now()).toISOString();
    const record = createItem({
      kind: 'note',
      title: item.title,
      folder: item.folder,
      tags: item.tags,
      favourite: false,
      body: item.plainText,
      summary: extractSummary(item.plainText),
      attachment: null,
      attachments: noteAttachments,
      createdAt: iso,
      updatedAt: iso,
      dirty: true,
      source: 'local',
    });
    await putItem(record);
    importedNotes += 1;
  }

  for (const att of plan.attachments) {
    let extractedText = '';
    if (att.format === '.pdf') {
      try {
        const ab = att.bytes.buffer.slice(
          att.bytes.byteOffset,
          att.bytes.byteOffset + att.bytes.byteLength
        );
        extractedText = await extractPdfText(ab);
      } catch (err) {
        warnings.push(`Could not extract text from ${att.destRelPath}: ${err.message}`);
      }
    }

    const pdfFindings = extractedText
      ? scanSensitive(extractedText, att.destRelPath)
      : att.sensitiveFindings;
    if (pdfFindings.length > 0 && !allowSensitive) {
      skippedSensitive += 1;
      continue;
    }

    const mimeType = att.mimeType || EXT_TO_MIME[att.format] || 'application/octet-stream';
    const iso = new Date(att.mtimeMs || Date.now()).toISOString();
    const fileName = att.fileName || att.destRelPath.split('/').pop() || 'attachment';
    const summary =
      att.format === '.pdf'
        ? extractSummary(extractedText) || '(no embedded text)'
        : 'Image attachment';

    const record = createItem({
      kind: att.format === '.pdf' ? 'pdf' : 'image',
      title: att.title || getTitleFromPath(att.destRelPath),
      folder: att.folder,
      tags: [],
      favourite: false,
      body: '',
      summary,
      attachment: {
        fileName,
        mimeType,
        size: att.bytes.byteLength,
        driveFileId: '',
        extractedText,
      },
      createdAt: iso,
      updatedAt: iso,
      dirty: true,
      source: 'local',
    });

    const blob = new Blob([att.bytes], { type: mimeType });
    await putBlob(record.id, blob);
    await putItem(record);
    importedStandaloneAttachments += 1;
  }

  return {
    importedNotes,
    importedAttachments: importedEmbeddedAttachments + importedStandaloneAttachments,
    importedEmbeddedAttachments,
    importedStandaloneAttachments,
    skippedSensitive,
    warnings,
  };
}

