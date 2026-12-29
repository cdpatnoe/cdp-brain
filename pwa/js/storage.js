/**
 * Offline-first IndexedDB storage (`RefVaultDB`) and non-secret settings store
 * for Reference Vault PWA.
 *
 * Security invariant: OAuth access tokens are NEVER persisted to `localStorage`
 * or `IndexedDB`. Only non-secret UI/sync preferences live in `localStorage`.
 *
 * Includes a seamless in-memory fallback when `indexedDB` / `localStorage` are
 * unavailable (e.g., Node.js unit tests). Zero external dependencies.
 */

import { extractSummary, parseFrontmatter } from './markdown.js';

const DB_NAME = 'RefVaultDB';
const DB_VERSION = 1;
const STORE_DOCUMENTS = 'documents';
const STORE_BLOBS = 'blobs';
const SETTINGS_KEY = 'refvault_pwa_settings_v1';

const DEFAULT_SETTINGS = Object.freeze({
  googleClientId: '',
  vaultFolderName: 'Reference Vault',
  vaultFolderId: '',
  theme: 'system',
  lastSyncAt: '',
  syncIndexMd: true,
});

const ALLOWED_THEMES = new Set(['system', 'light', 'dark']);

// In-memory fallbacks used only in non-browser environments (e.g. Node tests).
const memoryDocs = new Map();
const memoryBlobs = new Map();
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
    title: String(doc.title ?? '').trim() || relPath.split('/').pop(),
    tags,
    format: String(doc.format ?? '.md').toLowerCase(),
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
 * Open (or upgrade) the `RefVaultDB` IndexedDB database (version 1).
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
      reject(req.error || new Error('Failed to open RefVaultDB.'));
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

function buildStarterNotes() {
  const today = '2026-12-29';
  return [
    {
      relPath: 'README.md',
      folder: '/',
      raw: [
        '---',
        'title: Reference Vault Guide',
        'tags: [guide, setup]',
        `updated: ${today}`,
        'summary: Folder conventions and offline-first workflow for Reference Vault.',
        '---',
        '',
        '# Reference Vault',
        '',
        'A lightweight, offline-first personal reference vault backed by plain Markdown (`.md`) files, original PDFs, and optional Google Drive sync.',
        '',
        '## Folder Layout',
        '',
        '- **Home/** — Appliance manuals, paint codes, warranties, and maintenance checklists.',
        '- **Travel/** — Packing lists, rail tickets, itineraries, and loyalty notes.',
        '- **Taxes/** — Filing deadlines, expense checklists, and yearly summaries.',
        '- **Personal IDs/** — Optional non-secret membership references. Keep passwords and government IDs in a dedicated password manager.',
        '',
        '## Conventions',
        '',
        '1. Use clear, human-readable filenames such as `Boiler Manual Notes.md`.',
        '2. Keep notes in raw Markdown so they open cleanly in Obsidian, VS Code, and any text editor.',
        '3. Sync with Google Drive whenever you want an updated copy across macOS and Android.',
        '',
      ].join('\n'),
    },
    {
      relPath: 'Home/Boiler Manual Notes.md',
      folder: 'Home',
      raw: [
        '---',
        'title: Boiler Manual Notes',
        'tags: [home, boiler, maintenance]',
        `updated: ${today}`,
        'summary: Annual service interval, pressure gauge target, and reset procedure.',
        '---',
        '',
        '# Boiler Manual Notes',
        '',
        'Keep the system pressure gauge in the green zone (`1.2` to `1.5 bar`) when cold.',
        '',
        '## Reset Checklist',
        '',
        '- [x] Check cold pressure gauge reads above 1.0 bar',
        '- [ ] Confirm thermostat schedule is set to Auto',
        '- [ ] Hold the Reset button for 3 seconds and release',
        '',
        '## Service Schedule',
        '',
        '| Task | Frequency | Notes |',
        '| :--- | :--- | :--- |',
        '| Annual boiler inspection | Every 12 months | Book in September before winter |',
        '| Bleed upstairs radiators | Autumn | Check pressure afterwards |',
        '',
      ].join('\n'),
    },
    {
      relPath: 'Travel/Eurostar Packing Checklist.md',
      folder: 'Travel',
      raw: [
        '---',
        'title: Eurostar Packing Checklist',
        'tags: [travel, packing, eurostar]',
        `updated: ${today}`,
        'summary: Quick St Pancras departure checklist and cabin bag essentials.',
        '---',
        '',
        '# Eurostar Packing Checklist',
        '',
        'Arrive at London St Pancras International at least 60 minutes before departure.',
        '',
        '## Essentials',
        '',
        '- [x] Valid travel photo ID and digital rail ticket',
        '- [x] EU Type C plug adapter and USB-C cable',
        '- [ ] Refillable water bottle (empty before security if required)',
        '- [ ] Compact umbrella and layered jacket',
        '',
        '> Tip: Download offline station maps before boarding so directions work immediately on arrival.',
        '',
      ].join('\n'),
    },
    {
      relPath: 'Taxes/HMRC Key Dates.md',
      folder: 'Taxes',
      raw: [
        '---',
        'title: HMRC Key Dates',
        'tags: [taxes, hmrc, dates]',
        `updated: ${today}`,
        'summary: UK Self Assessment tax year milestones and filing deadlines.',
        '---',
        '',
        '# HMRC Key Dates',
        '',
        'Key UK Self Assessment calendar milestones for personal record-keeping.',
        '',
        '| Milestone | Date | Reminder |',
        '| :--- | :--- | :--- |',
        '| Tax year starts | 6 April | Create new folder for receipts and statements |',
        '| Second payment on account | 31 July | Review mid-year tax estimate |',
        '| Paper return deadline | 31 October | Online filing gives three extra months |',
        '| Online filing & balance due | 31 January | File early to avoid January rush |',
        '',
        'Store login credentials and government reference identifiers in a dedicated password manager rather than plain notes.',
        '',
      ].join('\n'),
    },
  ];
}

/**
 * Seed 4 clean starter `.md` notes ONLY when the vault database has 0 documents.
 *
 * @returns {Promise<boolean>} `true` if seeded, `false` if the vault already had documents.
 */
export async function seedStarterVaultIfEmpty() {
  const existing = await getAllDocuments();
  if (existing.length > 0) {
    return false;
  }

  const now = Date.now();
  const encoder = new TextEncoder();

  for (const item of buildStarterNotes()) {
    const { meta, body } = parseFrontmatter(item.raw);
    const bytes = encoder.encode(item.raw);
    await putDocument({
      relPath: item.relPath,
      folder: item.folder,
      title: meta.title,
      tags: meta.tags,
      format: '.md',
      updated: meta.updated,
      summary: meta.summary || extractSummary(body),
      body,
      pdfText: '',
      size: bytes.byteLength,
      mtimeMs: now,
      driveFileId: '',
      driveModifiedTime: '',
      dirty: false,
      source: 'starter',
    });
  }

  return true;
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
  };
}

/**
 * Load non-secret PWA preferences from `localStorage`.
 *
 * @returns {{ googleClientId: string, vaultFolderName: string, vaultFolderId: string, theme: string, lastSyncAt: string, syncIndexMd: boolean }}
 */
export function loadSettings() {
  let rawJson = null;
  if (hasLocalStorage()) {
    try {
      rawJson = globalThis.localStorage.getItem(SETTINGS_KEY);
    } catch {
      rawJson = null;
    }
  } else {
    rawJson = memorySettingsJson;
  }

  if (!rawJson) {
    return { ...DEFAULT_SETTINGS };
  }

  try {
    return sanitizeSettings(JSON.parse(rawJson));
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

/**
 * Merge and persist non-secret preferences to `localStorage`.
 * Any secret/token keys passed in `partial` are explicitly discarded.
 *
 * @param {object} partial
 * @returns {{ googleClientId: string, vaultFolderName: string, vaultFolderId: string, theme: string, lastSyncAt: string, syncIndexMd: boolean }}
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
    throw new Error('Invalid Reference Vault backup format.');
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
  memorySettingsJson = null;
}
