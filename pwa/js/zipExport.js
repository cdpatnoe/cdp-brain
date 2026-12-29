/**
 * Zero-dependency pure-JS ZIP archive builder (STORE method 0 with standard
 * IEEE 802.3 CRC-32 and UTF-8 filename flag bit 11) and portable plain-file
 * ZIP exporter for cdp-brain JSON vaults.
 *
 * Produces standard PKZIP archives compatible with macOS Finder, Android Files,
 * Windows Explorer, and `readZipEntries()` in `notionImport.js`.
 */

import {
  extractInlineTags,
  renderIndexMarkdown,
  stripControlChars,
} from './model.js';
import {
  getAllItems as defaultGetAllItems,
  getBlob as defaultGetBlob,
} from './storage.js';

const textEncoder = new TextEncoder();
const UTF8_FLAG = 0x0800;

// Precompute standard IEEE 802.3 / PKZIP CRC-32 lookup table.
const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let bit = 0; bit < 8; bit += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

/**
 * Compute standard unsigned 32-bit CRC-32 checksum over a byte buffer.
 *
 * @param {Uint8Array} bytes
 * @returns {number}
 */
export function computeCrc32(bytes) {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.byteLength; i += 1) {
    crc = CRC32_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function encodeDosDateTime(mtimeMs) {
  const ts = Number.isFinite(Number(mtimeMs)) ? Number(mtimeMs) : Date.now();
  const d = new Date(ts);
  const year = Math.min(2107, Math.max(1980, d.getFullYear()));
  const month = d.getMonth() + 1;
  const day = d.getDate();
  const hours = d.getHours();
  const minutes = d.getMinutes();
  const seconds = d.getSeconds();

  const dosTime = ((hours & 0x1f) << 11) | ((minutes & 0x3f) << 5) | ((seconds >> 1) & 0x1f);
  const dosDate = (((year - 1980) & 0x7f) << 9) | ((month & 0x0f) << 5) | (day & 0x1f);
  return { dosTime, dosDate };
}

function sanitizeZipEntryPath(rawPath) {
  const parts = String(rawPath ?? '')
    .replace(/\\/g, '/')
    .split('/')
    .map((p) => p.trim())
    .filter(Boolean);

  const safe = [];
  for (const part of parts) {
    if (part === '.' || part === '..') {
      throw new Error(`Invalid ZIP entry path: ${rawPath}`);
    }
    safe.push(part);
  }
  if (safe.length === 0) {
    throw new Error('ZIP entry path must be non-empty.');
  }
  return safe.join('/');
}

function sanitizeFilenameSegment(raw, fallback = 'Untitled') {
  const cleaned = stripControlChars(String(raw ?? ''))
    .replace(/[\\/:*?"<>|]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^\.+/, '');
  return cleaned || fallback;
}

function allocateUniqueZipPath(folder, filename, usedPaths) {
  const cleanFolder = !folder || folder === '/' ? '' : folder;
  const dotIdx = filename.lastIndexOf('.');
  const stem = dotIdx > 0 ? filename.slice(0, dotIdx) : filename;
  const ext = dotIdx > 0 ? filename.slice(dotIdx) : '';

  let candidate = cleanFolder ? `${cleanFolder}/${filename}` : filename;
  let counter = 2;
  while (usedPaths.has(candidate.toLowerCase())) {
    const numbered = `${stem}-${counter}${ext}`;
    candidate = cleanFolder ? `${cleanFolder}/${numbered}` : numbered;
    counter += 1;
  }
  usedPaths.add(candidate.toLowerCase());
  return candidate;
}

function formatNotePlainText(item) {
  let body = String(item?.body ?? '');
  const checklist = Array.isArray(item?.checklist) ? item.checklist : [];
  const checklistLines = checklist
    .filter((entry) => entry && typeof entry.text === 'string' && entry.text.trim())
    .map((entry) => `${entry.done ? '[x]' : '[ ]'} ${entry.text.trim()}`);

  if (checklistLines.length > 0) {
    const trimmedBody = body.trimEnd();
    const block = checklistLines.join('\n');
    body = trimmedBody ? `${trimmedBody}\n\n${block}\n` : `${block}\n`;
  }

  const existingInline = new Set(extractInlineTags(body).map((t) => t.toLowerCase()));
  const missingTags = (Array.isArray(item?.tags) ? item.tags : [])
    .map((t) => String(t ?? '').replace(/^#+/, '').trim())
    .filter((t) => t && !existingInline.has(t.toLowerCase()))
    .map((t) => `#${t}`);

  if (missingTags.length > 0) {
    const trimmed = body.trimEnd();
    body = trimmed ? `${trimmed}\n\n${missingTags.join(' ')}\n` : `${missingTags.join(' ')}\n`;
  }
  return body;
}

function toUint8Array(data) {
  if (data instanceof Uint8Array) {
    return data;
  }
  if (data instanceof ArrayBuffer) {
    return new Uint8Array(data);
  }
  if (ArrayBuffer.isView(data)) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  }
  return textEncoder.encode(String(data ?? ''));
}

function compareItemsForExport(a, b) {
  const folderA = a?.folder || '/';
  const folderB = b?.folder || '/';
  const rootA = folderA === '/' ? 0 : 1;
  const rootB = folderB === '/' ? 0 : 1;
  if (rootA !== rootB) return rootA - rootB;

  const folderCmp = folderA.toLowerCase().localeCompare(folderB.toLowerCase());
  if (folderCmp !== 0) return folderCmp;

  const titleCmp = String(a?.title || '')
    .toLowerCase()
    .localeCompare(String(b?.title || '').toLowerCase());
  if (titleCmp !== 0) return titleCmp;

  return String(a?.id || '').localeCompare(String(b?.id || ''));
}

/**
 * Build a standards-compliant uncompressed (STORE method 0) ZIP archive from
 * an array of `{ path, data, mtimeMs? }` entries.
 *
 * @param {Array<{ path: string, data: Uint8Array | ArrayBuffer | string, mtimeMs?: number }>} entries
 * @returns {Uint8Array}
 */
export function buildZipArchive(entries = []) {
  const list = Array.isArray(entries) ? entries : [];
  if (list.length > 0xffff) {
    throw new Error(`ZIP archive supports at most 65535 entries (got ${list.length}).`);
  }

  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const entry of list) {
    const cleanPath = sanitizeZipEntryPath(entry?.path);
    const nameBytes = textEncoder.encode(cleanPath);
    const dataBytes = toUint8Array(entry?.data);
    const crc = computeCrc32(dataBytes);
    const size = dataBytes.byteLength;
    const { dosTime, dosDate } = encodeDosDateTime(entry?.mtimeMs);

    // Local File Header (30 bytes + UTF-8 filename)
    const localHeader = new Uint8Array(30 + nameBytes.byteLength);
    const lv = new DataView(localHeader.buffer);
    lv.setUint32(0, 0x04034b50, true); // Local file header signature
    lv.setUint16(4, 20, true); // Version needed to extract (2.0)
    lv.setUint16(6, UTF8_FLAG, true); // General purpose bit flag (bit 11 = UTF-8)
    lv.setUint16(8, 0, true); // Compression method (0 = STORE)
    lv.setUint16(10, dosTime, true); // Last mod file time
    lv.setUint16(12, dosDate, true); // Last mod file date
    lv.setUint32(14, crc, true); // CRC-32
    lv.setUint32(18, size, true); // Compressed size
    lv.setUint32(22, size, true); // Uncompressed size
    lv.setUint16(26, nameBytes.byteLength, true); // Filename length
    lv.setUint16(28, 0, true); // Extra field length
    localHeader.set(nameBytes, 30);

    localParts.push(localHeader, dataBytes);

    // Central Directory File Header (46 bytes + UTF-8 filename)
    const centralHeader = new Uint8Array(46 + nameBytes.byteLength);
    const cv = new DataView(centralHeader.buffer);
    cv.setUint32(0, 0x02014b50, true); // Central file header signature
    cv.setUint16(4, 20, true); // Version made by (2.0 / MS-DOS)
    cv.setUint16(6, 20, true); // Version needed to extract (2.0)
    cv.setUint16(8, UTF8_FLAG, true); // General purpose bit flag (bit 11 = UTF-8)
    cv.setUint16(10, 0, true); // Compression method (0 = STORE)
    cv.setUint16(12, dosTime, true); // Last mod file time
    cv.setUint16(14, dosDate, true); // Last mod file date
    cv.setUint32(16, crc, true); // CRC-32
    cv.setUint32(20, size, true); // Compressed size
    cv.setUint32(24, size, true); // Uncompressed size
    cv.setUint16(28, nameBytes.byteLength, true); // Filename length
    cv.setUint16(30, 0, true); // Extra field length
    cv.setUint16(32, 0, true); // File comment length
    cv.setUint16(34, 0, true); // Disk number start
    cv.setUint16(36, 0, true); // Internal file attributes
    cv.setUint32(38, 0, true); // External file attributes
    cv.setUint32(42, offset, true); // Relative offset of local header
    centralHeader.set(nameBytes, 46);

    centralParts.push(centralHeader);
    offset += localHeader.byteLength + dataBytes.byteLength;
  }

  let centralSize = 0;
  for (const part of centralParts) {
    centralSize += part.byteLength;
  }

  // End of Central Directory Record (22 bytes)
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true); // EOCD signature
  ev.setUint16(4, 0, true); // Number of this disk
  ev.setUint16(6, 0, true); // Disk where central directory starts
  ev.setUint16(8, list.length, true); // Entries on this disk
  ev.setUint16(10, list.length, true); // Total entries
  ev.setUint32(12, centralSize, true); // Size of central directory
  ev.setUint32(16, offset, true); // Offset of start of central directory
  ev.setUint16(20, 0, true); // ZIP file comment length

  const totalSize = offset + centralSize + eocd.byteLength;
  const output = new Uint8Array(totalSize);
  let pos = 0;
  for (const part of localParts) {
    output.set(part, pos);
    pos += part.byteLength;
  }
  for (const part of centralParts) {
    output.set(part, pos);
    pos += part.byteLength;
  }
  output.set(eocd, pos);

  return output;
}

async function blobToUint8Array(blob) {
  if (!blob) return null;
  if (blob instanceof Uint8Array) {
    return blob;
  }
  if (blob instanceof ArrayBuffer) {
    return new Uint8Array(blob);
  }
  if (typeof blob.arrayBuffer === 'function') {
    return new Uint8Array(await blob.arrayBuffer());
  }
  return null;
}

/**
 * Package every JSON vault item into a portable plain-file ZIP archive:
 * - Each `note` becomes `<Folder>/<SafeTitle>.txt` (with `[x]`/`[ ]` checklist
 *   lines and inline `#tags` appended when not already present in the body so
 *   zero metadata is lost), plus any embedded `item.attachments[]` blobs in the
 *   same folder.
 * - Each `pdf` / `image` blob becomes `<Folder>/<fileName>`.
 * - Includes a fresh root `_index.md` lookup table when `includeIndexMd === true`.
 *
 * @param {object} [options]
 * @param {() => Promise<Array<object>>} [options.getAllItems]
 * @param {(id: string) => Promise<Blob | Uint8Array | ArrayBuffer | null>} [options.getBlob]
 * @param {boolean} [options.includeIndexMd=true]
 * @returns {Promise<{ bytes: Uint8Array, fileCount: number, filename: string }>}
 */
export async function exportVaultAsZip({
  getAllItems = defaultGetAllItems,
  getBlob = defaultGetBlob,
  includeIndexMd = true,
} = {}) {
  const items = (await getAllItems()) || [];
  const sortedItems = [...items].sort(compareItemsForExport);

  const entries = [];
  const usedPaths = new Set();

  for (const item of sortedItems) {
    if (!item || typeof item !== 'object') continue;
    const folder = item.folder && item.folder !== '/' ? item.folder : '';
    const mtimeMs = Date.parse(item.updatedAt || item.createdAt || '') || Date.now();

    if (item.kind === 'pdf' || item.kind === 'image') {
      const binaryBytes = await blobToUint8Array(await getBlob(item.id));
      if (!binaryBytes) continue;

      const fallbackExt = item.kind === 'pdf' ? '.pdf' : '';
      const rawFileName =
        item.attachment?.fileName || `${sanitizeFilenameSegment(item.title)}${fallbackExt}`;
      const safeFileName = sanitizeFilenameSegment(rawFileName, `attachment${fallbackExt}`);
      const targetPath = allocateUniqueZipPath(folder, safeFileName, usedPaths);

      entries.push({
        path: targetPath,
        data: binaryBytes,
        mtimeMs,
      });
    } else {
      const safeTitle = sanitizeFilenameSegment(item.title, 'Untitled');
      const targetPath = allocateUniqueZipPath(folder, `${safeTitle}.txt`, usedPaths);
      entries.push({
        path: targetPath,
        data: formatNotePlainText(item),
        mtimeMs,
      });

      for (const att of Array.isArray(item.attachments) ? item.attachments : []) {
        if (!att?.id) continue;
        const binaryBytes = await blobToUint8Array(await getBlob(att.id));
        if (!binaryBytes) continue;

        const safeFileName = sanitizeFilenameSegment(att.fileName || att.id, 'attachment');
        const attPath = allocateUniqueZipPath(folder, safeFileName, usedPaths);
        entries.push({
          path: attPath,
          data: binaryBytes,
          mtimeMs,
        });
      }
    }
  }

  if (includeIndexMd && !usedPaths.has('_index.md')) {
    entries.push({
      path: '_index.md',
      data: renderIndexMarkdown(sortedItems),
      mtimeMs: Date.now(),
    });
  }

  const bytes = buildZipArchive(entries);
  const dateStamp = new Date().toISOString().slice(0, 10);
  return {
    bytes,
    fileCount: entries.length,
    filename: `cdp-brain-${dateStamp}.zip`,
  };
}
