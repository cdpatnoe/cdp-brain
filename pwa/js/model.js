/**
 * Unified JSON vault data model (`cdp-brain.json` + `attachments/`),
 * deterministic two-device per-item LWW merge, tag/summary helpers, and
 * portable `_index.md` generator for cdp-brain PWA.
 *
 * Zero external dependencies.
 */

export const VAULT_SCHEMA_VERSION = 1;

export const DEFAULT_FOLDERS = Object.freeze([
  'Home',
  'Personal IDs',
  'Taxes',
  'Travel',
]);

const CONTROL_CHAR_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g;
const WHITESPACE_RE = /\s+/g;
const INLINE_TAG_RE = /(?:^|[\s(\[])#([A-Za-z][A-Za-z0-9_-]{0,39})/g;
const TAG_ONLY_LINE_RE =
  /^(?:#[A-Za-z][A-Za-z0-9_-]{0,39})(?:[\s,;]+#[A-Za-z][A-Za-z0-9_-]{0,39})*$/;
const UUID_WRAPPED_RE =
  /\(\s*(?:[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}|[0-9a-fA-F]{32})(?:_all)?\s*\)|\[\s*(?:[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}|[0-9a-fA-F]{32})(?:_all)?\s*\]/g;
const UUID_BARE_RE =
  /(?<![0-9A-Za-z])(?:[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}|[0-9a-fA-F]{32})(?:_all(?![0-9A-Za-z])|\s+all$)?(?![0-9A-Za-z])/g;

const VALID_KINDS = new Set(['note', 'pdf', 'image']);
const VALID_SOURCES = new Set(['local', 'drive', 'starter']);
const TOMBSTONE_MAX_AGE_MS = 90 * 24 * 60 * 60 * 1000;

/**
 * Generate a collision-resistant UUID string using `crypto.randomUUID()` with
 * a safe fallback for older runtimes.
 *
 * @returns {string}
 */
export function generateId() {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return globalThis.crypto.randomUUID();
  }
  if (typeof globalThis.crypto?.getRandomValues === 'function') {
    const bytes = new Uint8Array(16);
    globalThis.crypto.getRandomValues(bytes);
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  }
  const ts = Date.now().toString(16).padStart(12, '0');
  const rand = () => Math.floor(Math.random() * 0x10000).toString(16).padStart(4, '0');
  return `${ts.slice(0, 8)}-${ts.slice(8, 12)}-4${rand().slice(1)}-8${rand().slice(1)}-${rand()}${rand()}${rand()}`;
}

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
 * Strip Notion 32-hex IDs (e.g. `2997733075bc8088bb46c75511b3ed58`, with
 * optional `_all` suffix) and standard hyphenated UUIDs (`8-4-4-4-12`) from a
 * title, filename stem, or folder segment while preserving normal words, dates,
 * and serial numbers.
 *
 * @param {string} raw
 * @returns {string}
 */
export function stripUuidTokens(raw) {
  const input = stripControlChars(String(raw ?? '')).trim();
  if (!input) return '';

  let matched = false;
  let cleaned = input.replace(UUID_WRAPPED_RE, () => {
    matched = true;
    return ' ';
  });
  cleaned = cleaned.replace(UUID_BARE_RE, () => {
    matched = true;
    return ' ';
  });

  if (!matched) {
    return input;
  }

  return cleaned
    .replace(/_\s+_/g, '_')
    .replace(/[ \t]*[-–—][ \t]+[-–—][ \t]*/g, ' - ')
    .replace(/\s+/g, ' ')
    .replace(/\s+([,;:.)\]])/g, '$1')
    .replace(/^[\s_\-–—,:;]+/, '')
    .replace(/[\s_\-–—,:;]+$/, '')
    .trim();
}

/**
 * Trim Notion/UUID tokens from a filename while preserving its file extension.
 * If the filename stem consists solely of a UUID, returns `Untitled<ext>` when
 * an extension is present, or `''` otherwise.
 *
 * @param {string} fileName
 * @returns {string}
 */
export function stripUuidFromFileName(fileName) {
  const raw = stripControlChars(String(fileName ?? '')).trim();
  if (!raw) return '';
  const dotIdx = raw.lastIndexOf('.');
  if (dotIdx > 0) {
    const stem = raw.slice(0, dotIdx);
    const ext = raw.slice(dotIdx);
    const cleanedStem = stripUuidTokens(stem);
    return cleanedStem ? `${cleanedStem}${ext}` : `Untitled${ext}`;
  }
  return stripUuidTokens(raw);
}

/**
 * Normalize a folder path into either `'/'` (vault root) or clean slash-joined
 * segments without leading/trailing slashes, forbidden dot segments, or
 * Notion/UUID suffixes.
 *
 * @param {string} rawFolder
 * @returns {string}
 */
export function normalizeFolder(rawFolder) {
  const cleaned = stripControlChars(String(rawFolder ?? ''))
    .replace(/\\/g, '/')
    .trim();
  if (!cleaned || cleaned === '/') {
    return '/';
  }
  const segments = cleaned
    .split('/')
    .map((seg) => stripUuidTokens(seg))
    .filter((seg) => seg && seg !== '.' && seg !== '..' && !seg.startsWith('.'));
  return segments.length > 0 ? segments.join('/') : '/';
}

/**
 * Normalize tags from either an array or a comma/space/semicolon-delimited
 * string. Trims whitespace, strips leading `#`, and deduplicates
 * case-insensitively while preserving first-seen order and casing.
 *
 * @param {string | string[] | null | undefined} rawTags
 * @returns {string[]}
 */
export function normalizeTags(rawTags) {
  let tokens = [];
  if (Array.isArray(rawTags)) {
    for (const entry of rawTags) {
      if (entry == null) continue;
      const parts = stripControlChars(String(entry))
        .split(/[\s,;]+/)
        .filter(Boolean);
      tokens.push(...parts);
    }
  } else if (typeof rawTags === 'string') {
    tokens = stripControlChars(rawTags)
      .split(/[\s,;]+/)
      .filter(Boolean);
  }

  const seen = new Set();
  const result = [];
  for (const token of tokens) {
    const cleaned = token.trim().replace(/^#+/, '').trim();
    if (!cleaned) continue;
    const key = cleaned.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      result.push(cleaned);
    }
  }
  return result;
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
 * Trim Notion/UUID tokens from a human-readable item title.
 * If stripping leaves an empty string (for example, an untitled Notion page
 * named solely with a 32-hex ID), falls back to the first meaningful line of
 * `fallbackText` or `'Untitled'`.
 *
 * @param {string} rawTitle
 * @param {string} [fallbackText='']
 * @returns {string}
 */
export function cleanTitle(rawTitle, fallbackText = '') {
  const cleaned = stripUuidTokens(rawTitle);
  if (cleaned) return cleaned;

  const fallbackSummary = extractSummary(fallbackText, 60);
  if (fallbackSummary) {
    const cleanedFallback = stripUuidTokens(fallbackSummary);
    if (cleanedFallback) return cleanedFallback;
  }

  return 'Untitled';
}

function parseIsoTimestamp(raw, fallbackIso) {
  if (typeof raw === 'string' && raw.trim()) {
    const parsed = Date.parse(raw.trim());
    if (Number.isFinite(parsed)) {
      return new Date(parsed).toISOString();
    }
  }
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return new Date(raw).toISOString();
  }
  return fallbackIso;
}

function stemFromFileName(fileName) {
  const clean = stripControlChars(String(fileName ?? '')).trim();
  if (!clean) return '';
  const base = clean.split('/').pop() || '';
  const dotIdx = base.lastIndexOf('.');
  return dotIdx > 0 ? base.slice(0, dotIdx) : base;
}

function normalizeAttachment(rawAttachment) {
  if (!rawAttachment || typeof rawAttachment !== 'object') {
    return null;
  }
  const fileName = stripControlChars(String(rawAttachment.fileName ?? '')).trim();
  const mimeType =
    typeof rawAttachment.mimeType === 'string' && rawAttachment.mimeType.trim()
      ? rawAttachment.mimeType.trim()
      : 'application/octet-stream';
  const parsedSize = Number(rawAttachment.size);
  const size = Number.isFinite(parsedSize) && parsedSize >= 0 ? parsedSize : 0;
  const driveFileId =
    typeof rawAttachment.driveFileId === 'string' ? rawAttachment.driveFileId.trim() : '';
  const extractedText = stripControlChars(String(rawAttachment.extractedText ?? ''))
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n');

  return {
    fileName,
    mimeType,
    size,
    driveFileId,
    extractedText,
  };
}

function normalizeChecklist(rawChecklist) {
  if (!Array.isArray(rawChecklist)) {
    return [];
  }
  const result = [];
  for (const entry of rawChecklist) {
    if (!entry || typeof entry !== 'object') continue;
    const text = stripControlChars(String(entry.text ?? ''))
      .replace(/\r\n|\r|\n/g, ' ')
      .trim();
    if (!text) continue;
    const id =
      typeof entry.id === 'string' && entry.id.trim()
        ? stripControlChars(entry.id).trim()
        : generateId();
    result.push({
      id,
      text,
      done: Boolean(entry.done),
    });
  }
  return result;
}

function normalizeNoteAttachments(rawAttachments) {
  if (!Array.isArray(rawAttachments)) {
    return [];
  }
  const result = [];
  for (const rawAtt of rawAttachments) {
    const base = normalizeAttachment(rawAtt);
    if (!base) continue;
    const id =
      typeof rawAtt.id === 'string' && rawAtt.id.trim()
        ? stripControlChars(rawAtt.id).trim()
        : generateId();
    result.push({
      id,
      ...base,
    });
  }
  return result;
}

function summarizeChecklist(checklist, maxLen = 120) {
  if (!Array.isArray(checklist) || checklist.length === 0) {
    return '';
  }
  const total = checklist.length;
  const doneCount = checklist.filter((entry) => Boolean(entry.done)).length;
  const preview = checklist
    .map((entry) => entry.text)
    .filter(Boolean)
    .join(', ');
  if (!preview) {
    return `Checklist (${doneCount}/${total} done)`;
  }
  return truncateClean(`Checklist (${doneCount}/${total} done): ${preview}`, maxLen);
}

/**
 * Create a normalized `ItemRecord` from a partial object.
 *
 * @param {object} [partial={}]
 * @returns {{
 *   id: string,
 *   kind: 'note' | 'pdf' | 'image',
 *   title: string,
 *   folder: string,
 *   tags: string[],
 *   favourite: boolean,
 *   body: string,
 *   summary: string,
 *   checklist: Array<{ id: string, text: string, done: boolean }>,
 *   attachment: null | { fileName: string, mimeType: string, size: number, driveFileId: string, extractedText: string },
 *   attachments: Array<{ id: string, fileName: string, mimeType: string, size: number, driveFileId: string, extractedText: string }>,
 *   createdAt: string,
 *   updatedAt: string,
 *   dirty: boolean,
 *   source: 'local' | 'drive' | 'starter',
 * }}
 */
export function createItem(partial = {}) {
  const input = partial && typeof partial === 'object' ? partial : {};
  const nowIso = new Date().toISOString();

  const id =
    typeof input.id === 'string' && input.id.trim()
      ? stripControlChars(input.id).trim()
      : generateId();
  const kind = VALID_KINDS.has(input.kind) ? input.kind : 'note';
  const attachment = normalizeAttachment(input.attachment);
  const checklist = normalizeChecklist(input.checklist);
  const attachments = normalizeNoteAttachments(input.attachments);
  const body = stripControlChars(String(input.body ?? ''))
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n');

  const rawTitle = stripControlChars(String(input.title ?? '')).trim();
  const candidateTitle = rawTitle || stemFromFileName(attachment?.fileName);
  const title = cleanTitle(candidateTitle, body || attachment?.extractedText || '');
  const folder = normalizeFolder(input.folder);
  const tags = normalizeTags(input.tags);
  const favourite = Boolean(input.favourite);

  let summary = '';
  if (typeof input.summary === 'string' && input.summary.trim()) {
    summary = extractSummary(input.summary);
  } else if (kind === 'note') {
    summary = extractSummary(body) || summarizeChecklist(checklist);
  } else if (kind === 'pdf') {
    summary = extractSummary(attachment?.extractedText || body) || '(no embedded text)';
  } else if (kind === 'image') {
    summary = extractSummary(body) || 'Image attachment';
  }

  const createdAt = parseIsoTimestamp(input.createdAt, nowIso);
  const updatedAt = parseIsoTimestamp(input.updatedAt, createdAt);
  const dirty = Boolean(input.dirty);
  const source = VALID_SOURCES.has(input.source) ? input.source : 'local';

  return {
    id,
    kind,
    title,
    folder,
    tags,
    favourite,
    body,
    summary,
    checklist,
    attachment,
    attachments,
    createdAt,
    updatedAt,
    dirty,
    source,
  };
}

function normalizeTombstoneInput(rawTombstones) {
  const map = new Map();
  if (!rawTombstones) return map;

  if (Array.isArray(rawTombstones)) {
    for (const entry of rawTombstones) {
      if (!entry || typeof entry !== 'object') continue;
      const id = typeof entry.id === 'string' ? entry.id.trim() : '';
      const deletedAt = typeof entry.deletedAt === 'string' ? entry.deletedAt.trim() : '';
      if (!id || !deletedAt || !Number.isFinite(Date.parse(deletedAt))) continue;
      const ts = Date.parse(deletedAt);
      const prev = map.get(id);
      if (!prev || ts > Date.parse(prev)) {
        map.set(id, new Date(ts).toISOString());
      }
    }
    return map;
  }

  if (typeof rawTombstones === 'object') {
    for (const [rawId, rawVal] of Object.entries(rawTombstones)) {
      const id = String(rawId ?? '').trim();
      const deletedAt =
        typeof rawVal === 'string'
          ? rawVal.trim()
          : rawVal && typeof rawVal === 'object' && typeof rawVal.deletedAt === 'string'
            ? rawVal.deletedAt.trim()
            : '';
      if (!id || !deletedAt || !Number.isFinite(Date.parse(deletedAt))) continue;
      const ts = Date.parse(deletedAt);
      const prev = map.get(id);
      if (!prev || ts > Date.parse(prev)) {
        map.set(id, new Date(ts).toISOString());
      }
    }
  }

  return map;
}

function parseTs(iso) {
  if (!iso || typeof iso !== 'string') return -1;
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : -1;
}

function compareItemsDeterministically(a, b) {
  const folderA = a.folder || '/';
  const folderB = b.folder || '/';
  const rootA = folderA === '/' ? 0 : 1;
  const rootB = folderB === '/' ? 0 : 1;
  if (rootA !== rootB) return rootA - rootB;

  const folderCmp = folderA.toLowerCase().localeCompare(folderB.toLowerCase());
  if (folderCmp !== 0) return folderCmp;

  const titleCmp = String(a.title || '')
    .toLowerCase()
    .localeCompare(String(b.title || '').toLowerCase());
  if (titleCmp !== 0) return titleCmp;

  return String(a.id || '').localeCompare(String(b.id || ''));
}

function mergeFolderLists(...lists) {
  const seen = new Map();
  for (const list of lists) {
    if (!Array.isArray(list)) continue;
    for (const raw of list) {
      const norm = normalizeFolder(raw);
      if (!norm || norm === '/') continue;
      const key = norm.toLowerCase();
      if (!seen.has(key)) {
        seen.set(key, norm);
      }
    }
  }
  return Array.from(seen.values()).sort((a, b) =>
    a.toLowerCase().localeCompare(b.toLowerCase())
  );
}

/**
 * Pure deterministic two-device per-item LWW merge comparing `updatedAt` vs
 * `tombstones[id]`.
 *
 * Rules:
 * - If a tombstone timestamp is strictly newer than the item's `updatedAt`,
 *   the item is deleted and the tombstone is preserved.
 * - If `remote` item is newer than `local` item (and not beaten by a newer
 *   local tombstone), take `remote` (`dirty: false, source: 'drive'`).
 * - If `local` item is newer than `remote` (or missing on remote and not
 *   beaten by a newer remote tombstone), keep `local` (`dirty: true`).
 * - Tombstones older than 90 days are pruned.
 * - Folder lists are merged into a unique sorted union.
 *
 * @param {{ items?: Array<object>, tombstones?: Record<string, string> | Array<object>, folders?: string[] } | null} localSnapshot
 * @param {{ items?: Array<object>, tombstones?: Record<string, string> | Array<object>, folders?: string[] } | null} remoteSnapshot
 * @param {{ nowMs?: number }} [options={}]
 * @returns {{
 *   items: Array<ReturnType<typeof createItem>>,
 *   tombstones: Record<string, string>,
 *   folders: string[],
 *   stats: { pulled: number, updated: number, deletedLocally: number, keptLocal: number },
 * }}
 */
export function mergeVaultSnapshots(localSnapshot, remoteSnapshot, { nowMs = Date.now() } = {}) {
  const localItemsMap = new Map();
  for (const raw of Array.isArray(localSnapshot?.items) ? localSnapshot.items : []) {
    if (!raw || typeof raw !== 'object') continue;
    const item = createItem(raw);
    localItemsMap.set(item.id, item);
  }

  const remoteItemsMap = new Map();
  for (const raw of Array.isArray(remoteSnapshot?.items) ? remoteSnapshot.items : []) {
    if (!raw || typeof raw !== 'object') continue;
    const item = createItem(raw);
    remoteItemsMap.set(item.id, item);
  }

  const localTombs = normalizeTombstoneInput(localSnapshot?.tombstones);
  const remoteTombs = normalizeTombstoneInput(remoteSnapshot?.tombstones);

  const allIds = new Set([
    ...localItemsMap.keys(),
    ...remoteItemsMap.keys(),
    ...localTombs.keys(),
    ...remoteTombs.keys(),
  ]);

  const mergedItems = [];
  const rawMergedTombs = new Map();
  const stats = {
    pulled: 0,
    updated: 0,
    deletedLocally: 0,
    keptLocal: 0,
  };

  for (const id of allIds) {
    const localItem = localItemsMap.get(id) || null;
    const remoteItem = remoteItemsMap.get(id) || null;
    const localTomb = localTombs.get(id) || '';
    const remoteTomb = remoteTombs.get(id) || '';
    const localTombTs = parseTs(localTomb);
    const remoteTombTs = parseTs(remoteTomb);
    const latestTombTs = Math.max(localTombTs, remoteTombTs);
    const latestTomb = localTombTs >= remoteTombTs ? localTomb : remoteTomb;

    const localTs = localItem ? parseTs(localItem.updatedAt) : -1;
    const remoteTs = remoteItem ? parseTs(remoteItem.updatedAt) : -1;

    // Neither side has the item — keep the latest tombstone.
    if (!localItem && !remoteItem) {
      if (latestTomb) {
        rawMergedTombs.set(id, latestTomb);
      }
      continue;
    }

    // Both sides have the item.
    if (localItem && remoteItem) {
      const winnerTs = Math.max(localTs, remoteTs);
      if (latestTombTs > winnerTs) {
        rawMergedTombs.set(id, latestTomb);
        stats.deletedLocally += 1;
        continue;
      }

      if (remoteTs > localTs) {
        mergedItems.push(createItem({ ...remoteItem, dirty: false, source: 'drive' }));
        stats.updated += 1;
      } else if (localTs > remoteTs) {
        mergedItems.push(createItem({ ...localItem, dirty: true }));
        stats.keptLocal += 1;
      } else if (localItem.dirty) {
        mergedItems.push(createItem({ ...localItem, dirty: true }));
        stats.keptLocal += 1;
      } else {
        mergedItems.push(createItem({ ...remoteItem, dirty: false, source: 'drive' }));
      }
      continue;
    }

    // Only remote has the item.
    if (remoteItem) {
      if (latestTombTs > remoteTs) {
        rawMergedTombs.set(id, latestTomb);
        continue;
      }
      mergedItems.push(createItem({ ...remoteItem, dirty: false, source: 'drive' }));
      stats.pulled += 1;
      continue;
    }

    // Only local has the item.
    if (localItem) {
      if (latestTombTs > localTs) {
        rawMergedTombs.set(id, latestTomb);
        stats.deletedLocally += 1;
        continue;
      }
      mergedItems.push(createItem({ ...localItem, dirty: true }));
      stats.keptLocal += 1;
    }
  }

  // Prune tombstones older than 90 days.
  const cutoffMs = nowMs - TOMBSTONE_MAX_AGE_MS;
  const tombstones = {};
  const sortedTombIds = Array.from(rawMergedTombs.keys()).sort();
  for (const id of sortedTombIds) {
    const deletedAt = rawMergedTombs.get(id);
    if (parseTs(deletedAt) >= cutoffMs) {
      tombstones[id] = deletedAt;
    }
  }

  mergedItems.sort(compareItemsDeterministically);

  const folders = mergeFolderLists(
    localSnapshot?.folders,
    remoteSnapshot?.folders,
    mergedItems.map((item) => item.folder)
  );

  return {
    items: mergedItems,
    tombstones,
    folders,
    stats,
  };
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

function getFormatLabel(item) {
  if (!item || typeof item !== 'object') return '.txt';
  if (item.kind === 'pdf') return '.pdf';
  if (item.kind === 'image') {
    const fileName = String(item.attachment?.fileName || '');
    const dotIdx = fileName.lastIndexOf('.');
    if (dotIdx > 0) return fileName.slice(dotIdx).toLowerCase();
    return 'image';
  }
  if (item.kind === 'note') return '.txt';
  return String(item.format ?? item.fmt ?? '.txt');
}

function getUpdatedDateLabel(item) {
  if (typeof item?.updatedAt === 'string' && item.updatedAt.length >= 10) {
    return item.updatedAt.slice(0, 10);
  }
  if (typeof item?.updated === 'string' && item.updated.trim()) {
    return item.updated.trim().slice(0, 10);
  }
  return '';
}

/**
 * Render a deterministic, single-read `_index.md` lookup table for plain-file
 * `.zip` exports and optional `_index.md` downloads.
 *
 * @param {Array<object>} [items=[]]
 * @returns {string}
 */
export function renderIndexMarkdown(items = []) {
  const sorted = [...(Array.isArray(items) ? items : [])].sort(compareItemsDeterministically);
  const lines = [
    '# cdp-brain — Index',
    '',
    'Read this single file first for instant, low-overhead lookups before opening individual notes or attachments.',
    '',
    '| Title | Folder | Tags | Format | Updated | Summary |',
    '| :--- | :--- | :--- | :--- | :--- | :--- |',
  ];

  for (const item of sorted) {
    const rawTitle = String(item?.title || '');
    const titleWithStar = item?.favourite ? `★ ${rawTitle}` : rawTitle;
    const titleCell = escapeMdCell(titleWithStar);
    const folderCell = escapeMdCell(item?.folder || '/');
    const tagsCell = formatTagsCell(item?.tags);
    const fmtCell = escapeMdCell(getFormatLabel(item));
    const updatedCell = escapeMdCell(getUpdatedDateLabel(item));
    const summaryCell = item?.summary ? escapeMdCell(item.summary) : '—';
    lines.push(
      `| ${titleCell} | ${folderCell} | ${tagsCell} | ${fmtCell} | ${updatedCell} | ${summaryCell} |`
    );
  }

  lines.push('');
  return lines.join('\n');
}
