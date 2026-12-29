/**
 * Offline-first IndexedDB storage (`CDPBrainDB`) and non-secret settings store
 * for cdp-brain PWA.
 *
 * Security invariant: OAuth access tokens are NEVER persisted to `localStorage`
 * or `IndexedDB`. Only non-secret UI/sync preferences live in `localStorage`.
 *
 * Includes a seamless in-memory fallback when `indexedDB` / `localStorage` are
 * unavailable (e.g., Node.js unit tests). Zero external dependencies.
 */

import { getTitleFromRelPath, parsePlainNote } from './notes.js';

const DB_NAME = 'CDPBrainDB';
const DB_VERSION = 2;
const STORE_DOCUMENTS = 'documents';
const STORE_BLOBS = 'blobs';
const STORE_DELETIONS = 'deletions';
const SETTINGS_KEY = 'cdp_brain_settings_v1';
const LEGACY_SETTINGS_KEY = 'refvault_pwa_settings_v1';

const DEFAULT_SETTINGS = Object.freeze({
  googleClientId: '',
  vaultFolderName: 'cdp-brain',
  vaultFolderId: '',
  theme: 'system',
  lastSyncAt: '',
  syncIndexMd: true,
  customFolders: Object.freeze([]),
});

const ALLOWED_THEMES = new Set(['system', 'light', 'dark']);

// In-memory fallbacks used only in non-browser environments (e.g. Node tests).
const memoryDocs = new Map();
const memoryBlobs = new Map();
const memoryDeletions = new Map();
let memorySettingsJson = null;
let cachedDbPromise = null;

function hasIndexedDB() {
  return typeof globalThis.indexedDB !== 'undefined' && globalThis.indexedDB !== null;
}

function hasLocalStorage() {
  try {
    return typeof globalThis.localStorage !== 'undefined' && globalThis.localStorage !== null;
  } catch {
    return false;
  }
}

function validateRelPath(relPath) {
  if (typeof relPath !== 'string' || !relPath.trim()) {
    throw new Error('Document relPath must be a non-empty string.');
  }
  if (relPath.includes('\\') || relPath.startsWith('/') || /[\x00-\x1f\x7f]/.test(relPath)) {
    throw new Error(`Invalid relPath: ${relPath}`);
  }
  const segments = relPath.split('/');
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..' || seg.startsWith('.')) {
      throw new Error(`Forbidden path segment in relPath: ${relPath}`);
    }
  }
  return relPath;
}

function deriveFolderFromRelPath(relPath) {
  const idx = relPath.lastIndexOf('/');
  return idx === -1 ? '/' : relPath.slice(0, idx);
}

function normalizeDocRecord(doc) {
  if (!doc || typeof doc !== 'object') {
    throw new Error('Document record must be an object.');
  }
  const relPath = validateRelPath(doc.relPath);
  const folder = typeof doc.folder === 'string' && doc.folder.trim()
    ? doc.folder.trim()
    : deriveFolderFromRelPath(relPath);
  const tags = Array.isArray(doc.tags)
    ? doc.tags.map((t) => String(t ?? '').replace(/^#+/, '').trim()).filter(Boolean)
    : [];
  const source =
    doc.source === 'drive' || doc.source === 'starter' || doc.source === 'local'
      ? doc.source
      : 'local';

  return {
    relPath,
    folder,
    title: String(doc.title ?? '').trim() || getTitleFromRelPath(relPath) || relPath.split('/').pop(),
    tags,
    format: String(doc.format ?? '.txt').toLowerCase(),
    updated: String(doc.updated ?? new Date().toISOString().slice(0, 10)),
    summary: String(doc.summary ?? ''),
    body: String(doc.body ?? ''),
    pdfText: String(doc.pdfText ?? ''),
    size: Number.isFinite(Number(doc.size)) ? Number(doc.size) : 0,
    mtimeMs: Number.isFinite(Number(doc.mtimeMs)) ? Number(doc.mtimeMs) : Date.now(),
    driveFileId: doc.driveFileId ? String(doc.driveFileId) : '',
    driveModifiedTime: doc.driveModifiedTime ? String(doc.driveModifiedTime) : '',
    dirty: Boolean(doc.dirty),
    source,
  };
}

function requestToPromise(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error('IndexedDB request failed.'));
  });
}

function transactionDone(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error || new Error('IndexedDB transaction failed.'));
    tx.onabort = () => reject(tx.error || new Error('IndexedDB transaction aborted.'));
  });
}

/**
 * Open (or upgrade) the `CDPBrainDB` IndexedDB database (version 2).
 * Returns `null` when running in an environment without `indexedDB`.
 *
 * @returns {Promise<IDBDatabase | null>}
 */
export function openVaultDB() {
  if (!hasIndexedDB()) {
    return Promise.resolve(null);
  }
  if (cachedDbPromise) {
    return cachedDbPromise;
  }

  cachedDbPromise = new Promise((resolve, reject) => {
    const req = globalThis.indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = (event) => {
      const db = event.target.result;
      if (!db.objectStoreNames.contains(STORE_DOCUMENTS)) {
        db.createObjectStore(STORE_DOCUMENTS, { keyPath: 'relPath' });
      }
      if (!db.objectStoreNames.contains(STORE_BLOBS)) {
        db.createObjectStore(STORE_BLOBS, { keyPath: 'relPath' });
      }
      if (!db.objectStoreNames.contains(STORE_DELETIONS)) {
        db.createObjectStore(STORE_DELETIONS, { keyPath: 'relPath' });
      }
    };
    req.onsuccess = () => {
      const db = req.result;
      db.onclose = () => {
        cachedDbPromise = null;
      };
      resolve(db);
    };
    req.onerror = () => {
      cachedDbPromise = null;
      reject(req.error || new Error('Failed to open CDPBrainDB.'));
    };
  });

  return cachedDbPromise;
}

/**
 * Retrieve all stored document records.
 *
 * @returns {Promise<Array<object>>}
 */
export async function getAllDocuments() {
  const db = await openVaultDB();
  if (!db) {
    return Array.from(memoryDocs.values()).map((d) => ({ ...d, tags: [...d.tags] }));
  }
  const tx = db.transaction(STORE_DOCUMENTS, 'readonly');
  const store = tx.objectStore(STORE_DOCUMENTS);
  const rows = await requestToPromise(store.getAll());
  return Array.isArray(rows) ? rows : [];
}

/**
 * Retrieve a single document record by `relPath`, or `null` if absent.
 *
 * @param {string} relPath
 * @returns {Promise<object | null>}
 */
export async function getDocument(relPath) {
  if (typeof relPath !== 'string' || !relPath) return null;
  const db = await openVaultDB();
  if (!db) {
    const existing = memoryDocs.get(relPath);
    return existing ? { ...existing, tags: [...existing.tags] } : null;
  }
  const tx = db.transaction(STORE_DOCUMENTS, 'readonly');
  const store = tx.objectStore(STORE_DOCUMENTS);
  const row = await requestToPromise(store.get(relPath));
  return row ?? null;
}

/**
 * Insert or update a document record in `documents`.
 *
 * @param {object} doc
 * @returns {Promise<object>}
 */
export async function putDocument(doc) {
  const normalized = normalizeDocRecord(doc);
  const db = await openVaultDB();
  if (!db) {
    memoryDocs.set(normalized.relPath, { ...normalized, tags: [...normalized.tags] });
    return normalized;
  }
  const tx = db.transaction(STORE_DOCUMENTS, 'readwrite');
  const store = tx.objectStore(STORE_DOCUMENTS);
  store.put(normalized);
  await transactionDone(tx);
  return normalized;
}

/**
 * Delete a document record by `relPath`.
 *
 * @param {string} relPath
 * @returns {Promise<void>}
 */
export async function deleteDocument(relPath) {
  if (typeof relPath !== 'string' || !relPath) return;
  const db = await openVaultDB();
  if (!db) {
    memoryDocs.delete(relPath);
    return;
  }
  const tx = db.transaction(STORE_DOCUMENTS, 'readwrite');
  tx.objectStore(STORE_DOCUMENTS).delete(relPath);
  await transactionDone(tx);
}

/**
 * Retrieve a stored binary attachment (`Blob`) by `relPath`, or `null` if absent.
 *
 * @param {string} relPath
 * @returns {Promise<Blob | null>}
 */
export async function getBlob(relPath) {
  if (typeof relPath !== 'string' || !relPath) return null;
  const db = await openVaultDB();
  if (!db) {
    return memoryBlobs.get(relPath) ?? null;
  }
  const tx = db.transaction(STORE_BLOBS, 'readonly');
  const record = await requestToPromise(tx.objectStore(STORE_BLOBS).get(relPath));
  if (!record) return null;
  return record.blob ?? null;
}

/**
 * Store a binary attachment (`Blob`, `ArrayBuffer`, or `Uint8Array`) under `relPath`.
 *
 * @param {string} relPath
 * @param {Blob | ArrayBuffer | Uint8Array} blob
 * @returns {Promise<void>}
 */
export async function putBlob(relPath, blob) {
  const validPath = validateRelPath(relPath);
  const normalizedBlob =
    blob instanceof Blob ? blob : new Blob([blob], { type: 'application/octet-stream' });

  const db = await openVaultDB();
  if (!db) {
    memoryBlobs.set(validPath, normalizedBlob);
    return;
  }
  const tx = db.transaction(STORE_BLOBS, 'readwrite');
  tx.objectStore(STORE_BLOBS).put({
    relPath: validPath,
    blob: normalizedBlob,
    mimeType: normalizedBlob.type || 'application/octet-stream',
    size: normalizedBlob.size,
    updatedAt: Date.now(),
  });
  await transactionDone(tx);
}

/**
 * Delete a stored binary attachment by `relPath`.
 *
 * @param {string} relPath
 * @returns {Promise<void>}
 */
export async function deleteBlob(relPath) {
  if (typeof relPath !== 'string' || !relPath) return;
  const db = await openVaultDB();
  if (!db) {
    memoryBlobs.delete(relPath);
    return;
  }
  const tx = db.transaction(STORE_BLOBS, 'readwrite');
  tx.objectStore(STORE_BLOBS).delete(relPath);
  await transactionDone(tx);
}

/**
 * Record a deletion tombstone so the next Google Drive sync moves the remote
 * file into Google Drive Trash.
 *
 * @param {{ relPath: string, driveFileId?: string, deletedAt?: string }} entry
 * @returns {Promise<{ relPath: string, driveFileId: string, deletedAt: string }>}
 */
export async function putDeletion({
  relPath,
  driveFileId = '',
  deletedAt = new Date().toISOString(),
} = {}) {
  const validPath = validateRelPath(relPath);
  const record = {
    relPath: validPath,
    driveFileId: driveFileId ? String(driveFileId).trim() : '',
    deletedAt:
      typeof deletedAt === 'string' && deletedAt.trim()
        ? deletedAt.trim()
        : new Date().toISOString(),
  };

  const db = await openVaultDB();
  if (!db) {
    memoryDeletions.set(validPath, { ...record });
    return record;
  }
  const tx = db.transaction(STORE_DELETIONS, 'readwrite');
  tx.objectStore(STORE_DELETIONS).put(record);
  await transactionDone(tx);
  return record;
}

/**
 * Retrieve all pending deletion tombstones.
 *
 * @returns {Promise<Array<{ relPath: string, driveFileId: string, deletedAt: string }>>}
 */
export async function getAllDeletions() {
  const db = await openVaultDB();
  if (!db) {
    return Array.from(memoryDeletions.values()).map((r) => ({ ...r }));
  }
  const tx = db.transaction(STORE_DELETIONS, 'readonly');
  const rows = await requestToPromise(tx.objectStore(STORE_DELETIONS).getAll());
  return Array.isArray(rows) ? rows : [];
}

/**
 * Remove a processed deletion tombstone by `relPath`.
 *
 * @param {string} relPath
 * @returns {Promise<void>}
 */
export async function deleteDeletion(relPath) {
  if (typeof relPath !== 'string' || !relPath) return;
  const db = await openVaultDB();
  if (!db) {
    memoryDeletions.delete(relPath);
    return;
  }
  const tx = db.transaction(STORE_DELETIONS, 'readwrite');
  tx.objectStore(STORE_DELETIONS).delete(relPath);
  await transactionDone(tx);
}

/**
 * Rename and/or move a document (and any matching binary blob) to `newRelPath`.
 *
 * Validates `newRelPath`, rejects collisions with existing documents, marks the
 * moved record `dirty: true` while preserving its `driveFileId` so Google Drive
 * moves/renames in place, and clears any stale tombstone for `newRelPath`.
 *
 * @param {string} oldRelPath
 * @param {string} newRelPath
 * @returns {Promise<object>}
 */
export async function renameDocument(oldRelPath, newRelPath) {
  const validOldPath = validateRelPath(oldRelPath);
  const validNewPath = validateRelPath(newRelPath);

  const existing = await getDocument(validOldPath);
  if (!existing) {
    throw new Error(`Document not found: ${validOldPath}`);
  }

  if (validNewPath !== validOldPath) {
    const allDocs = await getAllDocuments();
    const targetLower = validNewPath.toLowerCase();
    const collision = allDocs.find(
      (doc) =>
        doc.relPath !== validOldPath &&
        (doc.relPath === validNewPath || doc.relPath.toLowerCase() === targetLower)
    );
    if (collision) {
      throw new Error(`A document already exists at "${validNewPath}".`);
    }
  }

  const now = Date.now();
  const today = new Date(now).toISOString().slice(0, 10);
  const updatedDoc = normalizeDocRecord({
    ...existing,
    relPath: validNewPath,
    folder: deriveFolderFromRelPath(validNewPath),
    title: getTitleFromRelPath(validNewPath),
    mtimeMs: now,
    updated: today,
    dirty: true,
  });

  const db = await openVaultDB();
  if (!db) {
    if (validNewPath !== validOldPath) {
      memoryDocs.delete(validOldPath);
      if (memoryBlobs.has(validOldPath)) {
        const blob = memoryBlobs.get(validOldPath);
        memoryBlobs.delete(validOldPath);
        memoryBlobs.set(validNewPath, blob);
      }
    }
    memoryDocs.set(validNewPath, { ...updatedDoc, tags: [...updatedDoc.tags] });
    memoryDeletions.delete(validNewPath);
    return updatedDoc;
  }

  let existingBlobRecord = null;
  if (validNewPath !== validOldPath) {
    const readTx = db.transaction(STORE_BLOBS, 'readonly');
    existingBlobRecord = await requestToPromise(readTx.objectStore(STORE_BLOBS).get(validOldPath));
  }

  const tx = db.transaction([STORE_DOCUMENTS, STORE_BLOBS, STORE_DELETIONS], 'readwrite');
  const docStore = tx.objectStore(STORE_DOCUMENTS);
  const blobStore = tx.objectStore(STORE_BLOBS);
  const delStore = tx.objectStore(STORE_DELETIONS);

  if (validNewPath !== validOldPath) {
    docStore.delete(validOldPath);
    if (existingBlobRecord) {
      blobStore.put({
        ...existingBlobRecord,
        relPath: validNewPath,
        updatedAt: now,
      });
      blobStore.delete(validOldPath);
    }
  }
  docStore.put(updatedDoc);
  delStore.delete(validNewPath);
  await transactionDone(tx);

  return updatedDoc;
}

function buildStarterNotes() {
  return [
    {
      relPath: 'README.txt',
      raw: [
        'cdp-brain is a lightweight, offline-first personal brain backed by plain .txt notes, original PDFs, images, and optional Google Drive sync.',
        '',
        'Folder Layout:',
        '- Home/ — Appliance manuals, paint codes, warranties, and maintenance checklists.',
        '- Travel/ — Packing lists, rail tickets, itineraries, and loyalty notes.',
        '- Taxes/ — Filing deadlines, expense checklists, and yearly summaries.',
        '- Personal IDs/ — Optional non-secret membership references. Keep logins and government IDs in a dedicated manager.',
        '',
        'How It Works:',
        '- Filename is the note title (e.g. Boiler Manual Notes.txt).',
        '- Folder is the category, and file modified time is the updated date.',
        '- Add optional #tags anywhere in the text for instant filtering.',
        '- No frontmatter or formatting syntax required — open and edit in any plain text editor on macOS, Android, or the web.',
        '',
        '#guide #setup',
        '',
      ].join('\n'),
    },
    {
      relPath: 'Home/Boiler Manual Notes.txt',
      raw: [
        'Keep the system pressure gauge in the green zone (1.2 to 1.5 bar) when cold.',
        '',
        'Reset Checklist:',
        '- Check cold pressure gauge reads above 1.0 bar',
        '- Confirm thermostat schedule is set to Auto',
        '- Hold the Reset button for 3 seconds and release',
        '',
        'Service Schedule:',
        '- Annual boiler inspection: every 12 months (book in September before winter)',
        '- Bleed upstairs radiators: autumn (check pressure afterwards)',
        '',
        '#home #boiler #maintenance',
        '',
      ].join('\n'),
    },
    {
      relPath: 'Travel/Eurostar Packing Checklist.txt',
      raw: [
        'Arrive at London St Pancras International at least 60 minutes before departure.',
        '',
        'Essentials:',
        '- Valid travel photo ID and digital rail ticket',
        '- EU Type C plug adapter and USB-C cable',
        '- Refillable water bottle (empty before security if required)',
        '- Compact umbrella and layered jacket',
        '',
        'Tip: Download offline station maps before boarding so directions work immediately on arrival.',
        '',
        '#travel #packing #eurostar',
        '',
      ].join('\n'),
    },
    {
      relPath: 'Taxes/HMRC Key Dates.txt',
      raw: [
        'Key UK Self Assessment calendar milestones for personal record-keeping.',
        '',
        'Milestones:',
        '- 6 April: Tax year starts — create a new folder for receipts and statements.',
        '- 31 July: Second payment on account — review mid-year tax estimate.',
        '- 31 October: Paper return deadline — online filing gives three extra months.',
        '- 31 January: Online filing and balance due — file early to avoid the January rush.',
        '',
        'Store login credentials and government reference identifiers in a dedicated credential manager rather than plain notes.',
        '',
        '#taxes #hmrc #dates',
        '',
      ].join('\n'),
    },
  ];
}

/**
 * Seed 4 clean headerless starter `.txt` notes ONLY when the vault database has
 * 0 documents.
 *
 * @returns {Promise<boolean>} `true` if seeded, `false` if the vault already had documents.
 */
export async function seedStarterVaultIfEmpty() {
  const existing = await getAllDocuments();
  if (existing.length > 0) {
    return false;
  }

  const now = Date.now();

  for (const item of buildStarterNotes()) {
    const note = parsePlainNote(item.relPath, item.raw, now, {
      dirty: false,
      source: 'starter',
    });
    await putDocument(note);
  }

  return true;
}

function sanitizeCustomFolders(rawFolders) {
  if (!Array.isArray(rawFolders)) return [];
  const seen = new Set();
  const result = [];
  for (const item of rawFolders) {
    if (typeof item !== 'string') continue;
    const cleaned = item
      .replace(/\\/g, '/')
      .replace(/^\/+|\/+$/g, '')
      .trim();
    if (!cleaned || /[\x00-\x1f\x7f]/.test(cleaned)) continue;
    const segments = cleaned.split('/').map((s) => s.trim());
    if (segments.some((seg) => !seg || seg === '.' || seg === '..' || seg.startsWith('.'))) {
      continue;
    }
    const normalized = segments.join('/');
    const key = normalized.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      result.push(normalized);
    }
  }
  return result;
}

function sanitizeSettings(raw) {
  const source = raw && typeof raw === 'object' ? raw : {};
  const theme = ALLOWED_THEMES.has(source.theme) ? source.theme : DEFAULT_SETTINGS.theme;
  const vaultFolderName =
    typeof source.vaultFolderName === 'string' && source.vaultFolderName.trim()
      ? source.vaultFolderName.trim()
      : DEFAULT_SETTINGS.vaultFolderName;

  return {
    googleClientId:
      typeof source.googleClientId === 'string' ? source.googleClientId.trim() : '',
    vaultFolderName,
    vaultFolderId:
      typeof source.vaultFolderId === 'string' ? source.vaultFolderId.trim() : '',
    theme,
    lastSyncAt: typeof source.lastSyncAt === 'string' ? source.lastSyncAt : '',
    syncIndexMd:
      typeof source.syncIndexMd === 'boolean'
        ? source.syncIndexMd
        : DEFAULT_SETTINGS.syncIndexMd,
    customFolders: sanitizeCustomFolders(source.customFolders),
  };
}

/**
 * Load non-secret PWA preferences from `localStorage`.
 * If `cdp_brain_settings_v1` is absent but legacy `refvault_pwa_settings_v1`
 * exists, seamlessly migrate those non-secret preferences (e.g. `googleClientId`).
 *
 * @returns {{ googleClientId: string, vaultFolderName: string, vaultFolderId: string, theme: string, lastSyncAt: string, syncIndexMd: boolean, customFolders: string[] }}
 */
export function loadSettings() {
  let rawJson = null;
  let migratedFromLegacy = false;
  if (hasLocalStorage()) {
    try {
      rawJson = globalThis.localStorage.getItem(SETTINGS_KEY);
      if (!rawJson) {
        const legacyJson = globalThis.localStorage.getItem(LEGACY_SETTINGS_KEY);
        if (legacyJson) {
          rawJson = legacyJson;
          migratedFromLegacy = true;
        }
      }
    } catch {
      rawJson = null;
    }
  } else {
    rawJson = memorySettingsJson;
  }

  if (!rawJson) {
    return { ...DEFAULT_SETTINGS, customFolders: [] };
  }

  try {
    const sanitized = sanitizeSettings(JSON.parse(rawJson));
    if (migratedFromLegacy && hasLocalStorage()) {
      try {
        globalThis.localStorage.setItem(SETTINGS_KEY, JSON.stringify(sanitized));
      } catch {
        // Ignore quota/private-mode storage write failures gracefully.
      }
    }
    return sanitized;
  } catch {
    return { ...DEFAULT_SETTINGS, customFolders: [] };
  }
}

/**
 * Merge and persist non-secret preferences to `localStorage`.
 * Any secret/token keys passed in `partial` are explicitly discarded.
 *
 * @param {object} partial
 * @returns {{ googleClientId: string, vaultFolderName: string, vaultFolderId: string, theme: string, lastSyncAt: string, syncIndexMd: boolean, customFolders: string[] }}
 */
export function saveSettings(partial = {}) {
  const current = loadSettings();
  const next = sanitizeSettings({
    ...current,
    ...(partial && typeof partial === 'object' ? partial : {}),
  });
  const serialized = JSON.stringify(next);

  if (hasLocalStorage()) {
    try {
      globalThis.localStorage.setItem(SETTINGS_KEY, serialized);
    } catch {
      // Ignore quota/private-mode storage write failures gracefully.
    }
  } else {
    memorySettingsJson = serialized;
  }

  return next;
}

function uint8ToBase64(bytes) {
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(bytes).toString('base64');
  }
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return globalThis.btoa(binary);
}

function base64ToUint8(base64) {
  if (typeof Buffer !== 'undefined') {
    const buf = Buffer.from(base64, 'base64');
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  }
  const binary = globalThis.atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

async function getAllBlobEntries() {
  const db = await openVaultDB();
  if (!db) {
    const entries = [];
    for (const [relPath, blob] of memoryBlobs.entries()) {
      entries.push({ relPath, blob });
    }
    return entries;
  }
  const tx = db.transaction(STORE_BLOBS, 'readonly');
  const rows = await requestToPromise(tx.objectStore(STORE_BLOBS).getAll());
  return Array.isArray(rows)
    ? rows.filter((r) => r && r.relPath && r.blob).map((r) => ({ relPath: r.relPath, blob: r.blob }))
    : [];
}

/**
 * Export the entire offline vault (documents, binary blobs, and non-secret
 * settings) as a portable JSON string.
 *
 * @returns {Promise<string>}
 */
export async function exportVaultBackup() {
  const documents = await getAllDocuments();
  const blobEntries = await getAllBlobEntries();
  const blobs = [];

  for (const { relPath, blob } of blobEntries) {
    const ab = await blob.arrayBuffer();
    blobs.push({
      relPath,
      mimeType: blob.type || 'application/octet-stream',
      base64: uint8ToBase64(new Uint8Array(ab)),
    });
  }

  return JSON.stringify(
    {
      version: 1,
      exportedAt: new Date().toISOString(),
      settings: loadSettings(),
      documents,
      blobs,
    },
    null,
    2
  );
}

/**
 * Restore documents, blobs, and non-secret settings from an exported JSON
 * backup string.
 *
 * @param {string} jsonString
 * @returns {Promise<{ importedDocuments: number, importedBlobs: number }>}
 */
export async function importVaultBackup(jsonString) {
  if (typeof jsonString !== 'string' || !jsonString.trim()) {
    throw new Error('Backup data must be a non-empty JSON string.');
  }

  let parsed;
  try {
    parsed = JSON.parse(jsonString);
  } catch {
    throw new Error('Backup file is not valid JSON.');
  }

  if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.documents)) {
    throw new Error('Invalid cdp-brain backup format.');
  }

  let importedDocuments = 0;
  for (const doc of parsed.documents) {
    await putDocument(doc);
    importedDocuments += 1;
  }

  let importedBlobs = 0;
  if (Array.isArray(parsed.blobs)) {
    for (const item of parsed.blobs) {
      if (!item || typeof item.relPath !== 'string' || typeof item.base64 !== 'string') {
        continue;
      }
      const bytes = base64ToUint8(item.base64);
      const blob = new Blob([bytes], {
        type: typeof item.mimeType === 'string' && item.mimeType
          ? item.mimeType
          : 'application/octet-stream',
      });
      await putBlob(item.relPath, blob);
      importedBlobs += 1;
    }
  }

  if (parsed.settings && typeof parsed.settings === 'object') {
    saveSettings(parsed.settings);
  }

  return { importedDocuments, importedBlobs };
}

/**
 * Reset in-memory storage (used in unit tests).
 */
export function _resetInMemoryStorageForTests() {
  memoryDocs.clear();
  memoryBlobs.clear();
  memoryDeletions.clear();
  memorySettingsJson = null;
}
