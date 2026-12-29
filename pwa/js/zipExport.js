/**
 * Zero-dependency pure-JS ZIP archive builder (STORE method 0 with standard
 * IEEE 802.3 CRC-32 and UTF-8 filename flag bit 11) and Reference Vault ZIP
 * exporter.
 *
 * Produces standard PKZIP archives compatible with macOS Finder, Android Files,
 * Windows Explorer, and `readZipEntries()` in `notionImport.js`.
 */

import { renderIndexMarkdown } from './notes.js';
import {
  getAllDocuments as defaultGetAllDocuments,
  getBlob as defaultGetBlob,
} from './storage.js';

const textEncoder = new TextEncoder();
const TEXT_EXTS = new Set(['.txt', '.md']);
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

function getExt(path) {
  const name = String(path ?? '').split('/').pop() || '';
  const idx = name.lastIndexOf('.');
  return idx > 0 ? name.slice(idx).toLowerCase() : '';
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

/**
 * Package every document in the vault (plain `.txt`/`.md` notes, binary `.pdf`
 * and image blobs, plus a fresh root `_index.md`) into a portable ZIP archive.
 *
 * @param {object} [options]
 * @param {() => Promise<Array<object>>} [options.getAllDocuments]
 * @param {(relPath: string) => Promise<Blob | Uint8Array | ArrayBuffer | null>} [options.getBlob]
 * @param {boolean} [options.includeIndexMd=true]
 * @returns {Promise<{ bytes: Uint8Array, fileCount: number, filename: string }>}
 */
export async function exportVaultAsZip({
  getAllDocuments = defaultGetAllDocuments,
  getBlob = defaultGetBlob,
  includeIndexMd = true,
} = {}) {
  const docs = (await getAllDocuments()) || [];
  const sortedDocs = [...docs].sort((a, b) =>
    String(a.relPath || '').toLowerCase().localeCompare(String(b.relPath || '').toLowerCase())
  );

  const entries = [];
  let hasIndexMd = false;

  for (const doc of sortedDocs) {
    if (!doc || typeof doc.relPath !== 'string' || !doc.relPath.trim()) {
      continue;
    }
    const relPath = doc.relPath.trim();
    if (relPath === '_index.md') {
      hasIndexMd = true;
    }

    const ext = String(doc.format || getExt(relPath) || '.txt').toLowerCase();
    if (TEXT_EXTS.has(ext)) {
      entries.push({
        path: relPath,
        data: String(doc.body ?? ''),
        mtimeMs: doc.mtimeMs,
      });
    } else {
      const blob = await getBlob(relPath);
      if (!blob) {
        continue;
      }
      let binaryBytes;
      if (blob instanceof Uint8Array) {
        binaryBytes = blob;
      } else if (blob instanceof ArrayBuffer) {
        binaryBytes = new Uint8Array(blob);
      } else if (typeof blob.arrayBuffer === 'function') {
        binaryBytes = new Uint8Array(await blob.arrayBuffer());
      } else {
        continue;
      }
      entries.push({
        path: relPath,
        data: binaryBytes,
        mtimeMs: doc.mtimeMs,
      });
    }
  }

  if (includeIndexMd && !hasIndexMd) {
    entries.push({
      path: '_index.md',
      data: renderIndexMarkdown(sortedDocs),
      mtimeMs: Date.now(),
    });
  }

  const bytes = buildZipArchive(entries);
  const dateStamp = new Date().toISOString().slice(0, 10);
  return {
    bytes,
    fileCount: entries.length,
    filename: `reference-vault-${dateStamp}.zip`,
  };
}
