/**
 * Offline-first IndexedDB storage (`CDPBrainDB` v3) and non-secret settings
 * store for cdp-brain PWA (`cdp-brain.json` + `attachments/`).
 *
 * Security invariant: OAuth access tokens are NEVER persisted to `localStorage`
 * or `IndexedDB`. Only non-secret UI/sync preferences live in `localStorage`.
 *
 * Includes a seamless in-memory fallback when `indexedDB` / `localStorage` are
 * unavailable (e.g., Node.js unit tests). Zero external dependencies.
 */

import {
  DEFAULT_FOLDERS,
  VAULT_SCHEMA_VERSION,
  createItem,
  generateId,
  normalizeFolder,
  normalizeTags,
  stripControlChars,
  stripUuidFromFileName,
} from './model.js';

const DB_NAME = 'CDPBrainDB';
const DB_VERSION = 3;
const STORE_ITEMS = 'items';
const STORE_BLOBS = 'blobs';
const STORE_TOMBSTONES = 'tombstones';
const LEGACY_STORE_DOCUMENTS = 'documents';
const LEGACY_STORE_DELETIONS = 'deletions';

const SETTINGS_KEY = 'cdp_brain_settings_v1';
const LEGACY_SETTINGS_KEY = 'refvault_pwa_settings_v1';

const DEFAULT_SETTINGS = Object.freeze({
  googleClientId: '',
  vaultFolderName: 'cdp-brain',
  vaultFolderId: '',
  vaultJsonFileId: '',
  theme: 'system',
  lastSyncAt: '',
  customFolders: Object.freeze([]),
});

const ALLOWED_THEMES = new Set(['system', 'light', 'dark']);

const LEGACY_IMAGE_EXTS = new Set([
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

// In-memory fallbacks used only in non-browser environments (e.g. Node tests).
const memoryItems = new Map();
const memoryBlobs = new Map();
const memoryTombstones = new Map();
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

function cloneItem(item) {
  return {
    ...item,
    tags: Array.isArray(item.tags) ? [...item.tags] : [],
    checklist: Array.isArray(item.checklist) ? item.checklist.map((c) => ({ ...c })) : [],
    attachment: item.attachment ? { ...item.attachment } : null,
    attachments: Array.isArray(item.attachments) ? item.attachments.map((a) => ({ ...a })) : [],
  };
}

function validateId(id, label = 'Item id') {
  if (typeof id !== 'string' || !id.trim()) {
    throw new Error(`${label} must be a non-empty string.`);
  }
  const clean = stripControlChars(id).trim();
  if (!clean) {
    throw new Error(`${label} must be a non-empty string.`);
  }
  return clean;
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
 * Open (or upgrade) the `CDPBrainDB` IndexedDB database (version 3).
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
      const tx = event.target.transaction;

      if (!db.objectStoreNames.contains(STORE_ITEMS)) {
        db.createObjectStore(STORE_ITEMS, { keyPath: 'id' });
      }

      if (db.objectStoreNames.contains(STORE_BLOBS)) {
        const existingBlobStore = tx.objectStore(STORE_BLOBS);
        if (existingBlobStore.keyPath !== 'id') {
          db.deleteObjectStore(STORE_BLOBS);
          db.createObjectStore(STORE_BLOBS, { keyPath: 'id' });
        }
      } else {
        db.createObjectStore(STORE_BLOBS, { keyPath: 'id' });
      }

      if (!db.objectStoreNames.contains(STORE_TOMBSTONES)) {
        db.createObjectStore(STORE_TOMBSTONES, { keyPath: 'id' });
      }

      if (db.objectStoreNames.contains(LEGACY_STORE_DOCUMENTS)) {
        db.deleteObjectStore(LEGACY_STORE_DOCUMENTS);
      }
      if (db.objectStoreNames.contains(LEGACY_STORE_DELETIONS)) {
        db.deleteObjectStore(LEGACY_STORE_DELETIONS);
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
 * Retrieve all stored vault items.
 *
 * @returns {Promise<Array<ReturnType<typeof createItem>>>}
 */
export async function getAllItems() {
  const db = await openVaultDB();
  if (!db) {
    return Array.from(memoryItems.values()).map(cloneItem);
  }
  const tx = db.transaction(STORE_ITEMS, 'readonly');
  const rows = await requestToPromise(tx.objectStore(STORE_ITEMS).getAll());
  return Array.isArray(rows) ? rows.map((row) => createItem(row)) : [];
}

/**
 * Retrieve a single vault item by `id`, or `null` if absent.
 *
 * @param {string} id
 * @returns {Promise<ReturnType<typeof createItem> | null>}
 */
export async function getItem(id) {
  if (typeof id !== 'string' || !id.trim()) return null;
  const cleanId = id.trim();
  const db = await openVaultDB();
  if (!db) {
    const existing = memoryItems.get(cleanId);
    return existing ? cloneItem(existing) : null;
  }
  const tx = db.transaction(STORE_ITEMS, 'readonly');
  const row = await requestToPromise(tx.objectStore(STORE_ITEMS).get(cleanId));
  return row ? createItem(row) : null;
}

/**
 * Insert or update a normalized `ItemRecord` in the `items` store.
 *
 * @param {object} item
 * @returns {Promise<ReturnType<typeof createItem>>}
 */
export async function putItem(item) {
  if (!item || typeof item !== 'object') {
    throw new Error('Item record must be an object.');
  }
  const normalized = createItem(item);
  const db = await openVaultDB();
  if (!db) {
    memoryItems.set(normalized.id, cloneItem(normalized));
    return cloneItem(normalized);
  }
  const tx = db.transaction(STORE_ITEMS, 'readwrite');
  tx.objectStore(STORE_ITEMS).put(normalized);
  await transactionDone(tx);
  return cloneItem(normalized);
}

/**
 * Delete an item by `id`, optionally recording a deletion tombstone (including
 * any attached `driveFileId` so Google Drive sync trashes the remote binary).
 * Also cleans up local blobs and records tombstones for any embedded
 * `item.attachments`.
 *
 * @param {string} id
 * @param {{ recordTombstone?: boolean }} [options={}]
 * @returns {Promise<boolean>}
 */
export async function deleteItem(id, { recordTombstone = true } = {}) {
  if (typeof id !== 'string' || !id.trim()) return false;
  const cleanId = id.trim();
  const existing = await getItem(cleanId);
  const driveFileId = existing?.attachment?.driveFileId || '';
  const embeddedAttachments = Array.isArray(existing?.attachments) ? existing.attachments : [];
  const deletedAt = new Date().toISOString();

  const db = await openVaultDB();
  if (!db) {
    const existed = memoryItems.delete(cleanId);
    if (existed) {
      for (const att of embeddedAttachments) {
        if (att?.id) {
          memoryBlobs.delete(att.id);
        }
        if (recordTombstone && att?.id && att?.driveFileId) {
          memoryTombstones.set(att.id, {
            id: att.id,
            deletedAt,
            driveFileId: att.driveFileId,
          });
        }
      }
      if (recordTombstone) {
        memoryTombstones.set(cleanId, { id: cleanId, deletedAt, driveFileId });
      }
    }
    return existed;
  }

  const stores = existing ? [STORE_ITEMS, STORE_BLOBS, STORE_TOMBSTONES] : [STORE_ITEMS];
  const tx = db.transaction(stores, 'readwrite');
  tx.objectStore(STORE_ITEMS).delete(cleanId);
  if (existing) {
    const blobStore = tx.objectStore(STORE_BLOBS);
    const tombStore = tx.objectStore(STORE_TOMBSTONES);
    for (const att of embeddedAttachments) {
      if (att?.id) {
        blobStore.delete(att.id);
      }
      if (recordTombstone && att?.id && att?.driveFileId) {
        tombStore.put({ id: att.id, deletedAt, driveFileId: att.driveFileId });
      }
    }
    if (recordTombstone) {
      tombStore.put({ id: cleanId, deletedAt, driveFileId });
    }
  }
  await transactionDone(tx);
  return Boolean(existing);
}

/**
 * Retrieve a stored binary attachment (`Blob`) by item `id`, or `null` if absent.
 *
 * @param {string} id
 * @returns {Promise<Blob | null>}
 */
export async function getBlob(id) {
  if (typeof id !== 'string' || !id.trim()) return null;
  const cleanId = id.trim();
  const db = await openVaultDB();
  if (!db) {
    return memoryBlobs.get(cleanId) ?? null;
  }
  const tx = db.transaction(STORE_BLOBS, 'readonly');
  const record = await requestToPromise(tx.objectStore(STORE_BLOBS).get(cleanId));
  return record?.blob ?? null;
}

/**
 * Store a binary attachment (`Blob`, `ArrayBuffer`, or `Uint8Array`) keyed by item `id`.
 *
 * @param {string} id
 * @param {Blob | ArrayBuffer | Uint8Array} blob
 * @returns {Promise<void>}
 */
export async function putBlob(id, blob) {
  const cleanId = validateId(id, 'Blob id');
  const normalizedBlob =
    blob instanceof Blob ? blob : new Blob([blob], { type: 'application/octet-stream' });

  const db = await openVaultDB();
  if (!db) {
    memoryBlobs.set(cleanId, normalizedBlob);
    return;
  }
  const tx = db.transaction(STORE_BLOBS, 'readwrite');
  tx.objectStore(STORE_BLOBS).put({
    id: cleanId,
    blob: normalizedBlob,
    mimeType: normalizedBlob.type || 'application/octet-stream',
    size: normalizedBlob.size,
    updatedAt: Date.now(),
  });
  await transactionDone(tx);
}

/**
 * Delete a stored binary attachment by item `id`.
 *
 * @param {string} id
 * @returns {Promise<void>}
 */
export async function deleteBlob(id) {
  if (typeof id !== 'string' || !id.trim()) return;
  const cleanId = id.trim();
  const db = await openVaultDB();
  if (!db) {
    memoryBlobs.delete(cleanId);
    return;
  }
  const tx = db.transaction(STORE_BLOBS, 'readwrite');
  tx.objectStore(STORE_BLOBS).delete(cleanId);
  await transactionDone(tx);
}

/**
 * Retrieve all stored deletion tombstones.
 *
 * @returns {Promise<Array<{ id: string, deletedAt: string, driveFileId: string }>>}
 */
export async function getAllTombstones() {
  const db = await openVaultDB();
  if (!db) {
    return Array.from(memoryTombstones.values()).map((r) => ({ ...r }));
  }
  const tx = db.transaction(STORE_TOMBSTONES, 'readonly');
  const rows = await requestToPromise(tx.objectStore(STORE_TOMBSTONES).getAll());
  return Array.isArray(rows)
    ? rows.map((r) => ({
        id: String(r.id || ''),
        deletedAt: String(r.deletedAt || ''),
        driveFileId: String(r.driveFileId || ''),
      }))
    : [];
}

/**
 * Record or update a deletion tombstone.
 *
 * @param {{ id: string, deletedAt?: string, driveFileId?: string }} entry
 * @returns {Promise<{ id: string, deletedAt: string, driveFileId: string }>}
 */
export async function putTombstone({
  id,
  deletedAt = new Date().toISOString(),
  driveFileId = '',
} = {}) {
  const cleanId = validateId(id, 'Tombstone id');
  const parsedTs = typeof deletedAt === 'string' ? Date.parse(deletedAt) : NaN;
  const record = {
    id: cleanId,
    deletedAt: Number.isFinite(parsedTs)
      ? new Date(parsedTs).toISOString()
      : new Date().toISOString(),
    driveFileId: typeof driveFileId === 'string' ? driveFileId.trim() : '',
  };

  const db = await openVaultDB();
  if (!db) {
    memoryTombstones.set(cleanId, { ...record });
    return { ...record };
  }
  const tx = db.transaction(STORE_TOMBSTONES, 'readwrite');
  tx.objectStore(STORE_TOMBSTONES).put(record);
  await transactionDone(tx);
  return { ...record };
}

/**
 * Delete a tombstone by item `id`.
 *
 * @param {string} id
 * @returns {Promise<void>}
 */
export async function deleteTombstone(id) {
  if (typeof id !== 'string' || !id.trim()) return;
  const cleanId = id.trim();
  const db = await openVaultDB();
  if (!db) {
    memoryTombstones.delete(cleanId);
    return;
  }
  const tx = db.transaction(STORE_TOMBSTONES, 'readwrite');
  tx.objectStore(STORE_TOMBSTONES).delete(cleanId);
  await transactionDone(tx);
}

/**
 * Toggle the `favourite` boolean flag on an item in place, updating `updatedAt`
 * and marking `dirty: true` so it syncs across devices.
 *
 * @param {string} id
 * @returns {Promise<ReturnType<typeof createItem> | null>}
 */
export async function toggleFavourite(id) {
  const existing = await getItem(id);
  if (!existing) {
    return null;
  }
  return putItem({
    ...existing,
    favourite: !existing.favourite,
    updatedAt: new Date().toISOString(),
    dirty: true,
  });
}

/**
 * Update an item's `title`, `folder`, and/or `tags` in place on the same `id`,
 * bumping `updatedAt` and marking `dirty: true`.
 *
 * @param {string} id
 * @param {{ title?: string, folder?: string, tags?: string | string[] }} [updates={}]
 * @returns {Promise<ReturnType<typeof createItem>>}
 */
export async function moveOrRenameItem(id, { title, folder, tags } = {}) {
  const existing = await getItem(id);
  if (!existing) {
    throw new Error(`Item not found: ${id}`);
  }

  let nextTitle = existing.title;
  if (title !== undefined) {
    const cleanedTitle = stripControlChars(String(title ?? '')).trim();
    if (!cleanedTitle) {
      throw new Error('Item title cannot be empty.');
    }
    nextTitle = cleanedTitle;
  }

  const nextFolder = folder !== undefined ? normalizeFolder(folder) : existing.folder;
  const nextTags = tags !== undefined ? normalizeTags(tags) : existing.tags;

  return putItem({
    ...existing,
    title: nextTitle,
    folder: nextFolder,
    tags: nextTags,
    updatedAt: new Date().toISOString(),
    dirty: true,
  });
}

/**
 * Toggle a checklist item's `done` flag inside a note, bumping `updatedAt` and
 * marking `dirty: true`.
 *
 * @param {string} itemId
 * @param {string} checkId
 * @returns {Promise<ReturnType<typeof createItem> | null>}
 */
export async function toggleChecklistItem(itemId, checkId) {
  const existing = await getItem(itemId);
  if (!existing) {
    return null;
  }
  const cleanCheckId = typeof checkId === 'string' ? checkId.trim() : '';
  if (!cleanCheckId) {
    return null;
  }
  let matched = false;
  const nextChecklist = (existing.checklist || []).map((entry) => {
    if (entry.id === cleanCheckId) {
      matched = true;
      return { ...entry, done: !entry.done };
    }
    return entry;
  });
  if (!matched) {
    return null;
  }

  return putItem({
    ...existing,
    checklist: nextChecklist,
    summary: existing.body.trim() ? existing.summary : '',
    updatedAt: new Date().toISOString(),
    dirty: true,
  });
}

/**
 * Append a new unchecked checklist entry to an item, bumping `updatedAt` and
 * marking `dirty: true`.
 *
 * @param {string} itemId
 * @param {string} text
 * @returns {Promise<ReturnType<typeof createItem> | null>}
 */
export async function addChecklistItem(itemId, text) {
  const existing = await getItem(itemId);
  if (!existing) {
    return null;
  }
  const cleanText = stripControlChars(String(text ?? ''))
    .replace(/\r\n|\r|\n/g, ' ')
    .trim();
  if (!cleanText) {
    return null;
  }

  const nextChecklist = [
    ...(existing.checklist || []),
    { id: generateId(), text: cleanText, done: false },
  ];

  return putItem({
    ...existing,
    checklist: nextChecklist,
    summary: existing.body.trim() ? existing.summary : '',
    updatedAt: new Date().toISOString(),
    dirty: true,
  });
}

/**
 * Remove a checklist entry by `checkId` from an item, bumping `updatedAt` and
 * marking `dirty: true`.
 *
 * @param {string} itemId
 * @param {string} checkId
 * @returns {Promise<ReturnType<typeof createItem> | null>}
 */
export async function removeChecklistItem(itemId, checkId) {
  const existing = await getItem(itemId);
  if (!existing) {
    return null;
  }
  const cleanCheckId = typeof checkId === 'string' ? checkId.trim() : '';
  if (!cleanCheckId) {
    return null;
  }
  const currentChecklist = existing.checklist || [];
  const nextChecklist = currentChecklist.filter((entry) => entry.id !== cleanCheckId);
  if (nextChecklist.length === currentChecklist.length) {
    return null;
  }

  return putItem({
    ...existing,
    checklist: nextChecklist,
    summary: existing.body.trim() ? existing.summary : '',
    updatedAt: new Date().toISOString(),
    dirty: true,
  });
}

/**
 * Attach a binary PDF/image directly inside a note, storing its blob under the
 * new attachment's `id`, bumping `updatedAt`, and marking `dirty: true`.
 *
 * @param {string} itemId
 * @param {{ fileName?: string, mimeType?: string, size?: number, extractedText?: string }} meta
 * @param {Blob | ArrayBuffer | Uint8Array} blob
 * @returns {Promise<{ item: ReturnType<typeof createItem>, attachment: { id: string, fileName: string, mimeType: string, size: number, driveFileId: string, extractedText: string } }>}
 */
export async function addNoteAttachment(
  itemId,
  { fileName = '', mimeType = '', size, extractedText = '' } = {},
  blob
) {
  const existing = await getItem(itemId);
  if (!existing) {
    throw new Error(`Item not found: ${itemId}`);
  }

  const resolvedMime =
    (typeof mimeType === 'string' && mimeType.trim()) ||
    (blob instanceof Blob && blob.type) ||
    'application/octet-stream';
  const normalizedBlob =
    blob instanceof Blob
      ? blob.type
        ? blob
        : new Blob([blob], { type: resolvedMime })
      : new Blob([blob], { type: resolvedMime });

  const parsedSize = Number(size);
  const resolvedSize =
    Number.isFinite(parsedSize) && parsedSize >= 0 ? parsedSize : normalizedBlob.size;

  const att = {
    id: generateId(),
    fileName: stripControlChars(String(fileName ?? '')).trim() || 'attachment',
    mimeType: resolvedMime,
    size: resolvedSize,
    driveFileId: '',
    extractedText: stripControlChars(String(extractedText ?? ''))
      .replace(/\r\n/g, '\n')
      .replace(/\r/g, '\n'),
  };

  await putBlob(att.id, normalizedBlob);

  const updatedItem = await putItem({
    ...existing,
    attachments: [...(existing.attachments || []), att],
    updatedAt: new Date().toISOString(),
    dirty: true,
  });
  const storedAttachment =
    updatedItem.attachments.find((entry) => entry.id === att.id) || { ...att };

  return { item: updatedItem, attachment: storedAttachment };
}

/**
 * Remove an embedded attachment from a note, deleting its local blob and
 * optionally recording a Drive tombstone if it was previously synced.
 *
 * @param {string} itemId
 * @param {string} attachmentId
 * @param {{ recordTombstone?: boolean }} [options={}]
 * @returns {Promise<ReturnType<typeof createItem> | null>}
 */
export async function removeNoteAttachment(
  itemId,
  attachmentId,
  { recordTombstone = true } = {}
) {
  const existing = await getItem(itemId);
  if (!existing) {
    return null;
  }
  const cleanAttId = typeof attachmentId === 'string' ? attachmentId.trim() : '';
  if (!cleanAttId) {
    return null;
  }
  const currentAttachments = existing.attachments || [];
  const target = currentAttachments.find((entry) => entry.id === cleanAttId);
  if (!target) {
    return null;
  }

  const nowIso = new Date().toISOString();
  await deleteBlob(target.id);
  if (recordTombstone && target.driveFileId) {
    await putTombstone({
      id: target.id,
      deletedAt: nowIso,
      driveFileId: target.driveFileId,
    });
  }

  return putItem({
    ...existing,
    attachments: currentAttachments.filter((entry) => entry.id !== cleanAttId),
    updatedAt: nowIso,
    dirty: true,
  });
}

function buildStarterItems(nowIso) {
  return [
    {
      id: 'starter-welcome',
      kind: 'note',
      title: 'Welcome to cdp-brain',
      folder: '/',
      tags: ['guide', 'setup'],
      favourite: false,
      body: [
        'cdp-brain is a lightweight, offline-first personal brain for notes, PDFs, and images with fast single-file Google Drive sync.',
        '',
        'Folder Layout:',
        '- Home — Appliance manuals, paint codes, warranties, and maintenance checklists.',
        '- Travel — Packing lists, rail tickets, itineraries, and loyalty notes.',
        '- Taxes — Filing deadlines, expense checklists, and yearly summaries.',
        '- Personal IDs — Optional non-secret membership references. Keep logins and government IDs in a dedicated manager.',
        '',
        'Key Features:',
        '- Star important items as Favourites to pin them to the top of your vault.',
        '- Add tags to notes, PDFs, and images for instant filtering and offline search.',
        '- Sync cleanly across macOS and Android via one cdp-brain.json file plus attachments/ on Google Drive.',
        '- Export everything anytime as plain .txt files, original PDFs/images, and _index.md in a standard .zip.',
      ].join('\n'),
      createdAt: nowIso,
      updatedAt: nowIso,
      dirty: false,
      source: 'starter',
    },
    {
      id: 'starter-boiler-manual',
      kind: 'note',
      title: 'Boiler Manual Notes',
      folder: 'Home',
      tags: ['home', 'boiler', 'maintenance'],
      favourite: true,
      body: [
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
      ].join('\n'),
      createdAt: nowIso,
      updatedAt: nowIso,
      dirty: false,
      source: 'starter',
    },
    {
      id: 'starter-eurostar-packing',
      kind: 'note',
      title: 'Eurostar Packing Checklist',
      folder: 'Travel',
      tags: ['travel', 'packing', 'eurostar'],
      favourite: false,
      body: [
        'Arrive at London St Pancras International at least 60 minutes before departure.',
        '',
        'Tip: Download offline station maps before boarding so directions work immediately on arrival.',
      ].join('\n'),
      checklist: [
        { id: 'chk-eurostar-1', text: 'UK-to-EU plug adapter', done: true },
        { id: 'chk-eurostar-2', text: 'Boarding pass', done: false },
        { id: 'chk-eurostar-3', text: 'Refillable water bottle', done: false },
        { id: 'chk-eurostar-4', text: 'Check departure platform', done: false },
      ],
      createdAt: nowIso,
      updatedAt: nowIso,
      dirty: false,
      source: 'starter',
    },
    {
      id: 'starter-hmrc-dates',
      kind: 'note',
      title: 'HMRC Key Dates',
      folder: 'Taxes',
      tags: ['taxes', 'hmrc', 'dates'],
      favourite: false,
      body: [
        'Key UK Self Assessment calendar milestones for personal record-keeping.',
        '',
        'Milestones:',
        '- 6 April: Tax year starts — create a new folder for receipts and statements.',
        '- 31 July: Second payment on account — review mid-year tax estimate.',
        '- 31 October: Paper return deadline — online filing gives three extra months.',
        '- 31 January: Online filing and balance due — file early to avoid the January rush.',
        '',
        'Store login credentials and government reference identifiers in a dedicated credential manager rather than plain notes.',
      ].join('\n'),
      createdAt: nowIso,
      updatedAt: nowIso,
      dirty: false,
      source: 'starter',
    },
  ];
}

/**
 * Seed 4 clean starter items ONLY when the vault database has 0 items.
 * `Boiler Manual Notes` is pre-starred (`favourite: true`) so Favourites works
 * out of the box. Zero privacy false positives.
 *
 * @returns {Promise<boolean>} `true` if seeded, `false` if the vault already had items.
 */
export async function seedStarterVaultIfEmpty() {
  const existing = await getAllItems();
  if (existing.length > 0) {
    return false;
  }

  const nowIso = new Date().toISOString();
  for (const raw of buildStarterItems(nowIso)) {
    await putItem(raw);
  }
  return true;
}

function sanitizeCustomFolders(rawFolders) {
  if (!Array.isArray(rawFolders)) return [];
  const seen = new Set();
  const result = [];
  for (const item of rawFolders) {
    if (typeof item !== 'string') continue;
    const normalized = normalizeFolder(item);
    if (!normalized || normalized === '/') continue;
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
    vaultJsonFileId:
      typeof source.vaultJsonFileId === 'string' ? source.vaultJsonFileId.trim() : '',
    theme,
    lastSyncAt: typeof source.lastSyncAt === 'string' ? source.lastSyncAt : '',
    customFolders: sanitizeCustomFolders(source.customFolders),
  };
}

/**
 * Load non-secret PWA preferences from `localStorage`.
 * If `cdp_brain_settings_v1` is absent but legacy `refvault_pwa_settings_v1`
 * exists, seamlessly migrate those non-secret preferences (e.g. `googleClientId`).
 *
 * @returns {{ googleClientId: string, vaultFolderName: string, vaultFolderId: string, vaultJsonFileId: string, theme: string, lastSyncAt: string, customFolders: string[] }}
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
 * @param {object} [partial={}]
 * @returns {{ googleClientId: string, vaultFolderName: string, vaultFolderId: string, vaultJsonFileId: string, theme: string, lastSyncAt: string, customFolders: string[] }}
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
    for (const [id, blob] of memoryBlobs.entries()) {
      entries.push({ id, blob });
    }
    return entries;
  }
  const tx = db.transaction(STORE_BLOBS, 'readonly');
  const rows = await requestToPromise(tx.objectStore(STORE_BLOBS).getAll());
  return Array.isArray(rows)
    ? rows.filter((r) => r && r.id && r.blob).map((r) => ({ id: r.id, blob: r.blob }))
    : [];
}

function collectExportFolders(items, customFolders) {
  const seen = new Map();
  for (const folder of [...DEFAULT_FOLDERS, ...(customFolders || []), ...items.map((i) => i.folder)]) {
    const norm = normalizeFolder(folder);
    if (!norm || norm === '/') continue;
    const key = norm.toLowerCase();
    if (!seen.has(key)) {
      seen.set(key, norm);
    }
  }
  return Array.from(seen.values()).sort((a, b) =>
    a.toLowerCase().localeCompare(b.toLowerCase())
  );
}

/**
 * Export the entire offline vault (items, folders, tombstones, base64 binary
 * blobs, and non-secret settings) as a portable JSON string.
 *
 * @returns {Promise<string>}
 */
export async function exportVaultBackup() {
  const items = await getAllItems();
  const tombstones = await getAllTombstones();
  const settings = loadSettings();
  const blobEntries = await getAllBlobEntries();
  const blobs = [];

  for (const { id, blob } of blobEntries) {
    const ab = await blob.arrayBuffer();
    blobs.push({
      id,
      mimeType: blob.type || 'application/octet-stream',
      base64: uint8ToBase64(new Uint8Array(ab)),
    });
  }

  return JSON.stringify(
    {
      schemaVersion: VAULT_SCHEMA_VERSION,
      exportedAt: new Date().toISOString(),
      settings,
      folders: collectExportFolders(items, settings.customFolders),
      items,
      tombstones,
      blobs,
    },
    null,
    2
  );
}

function convertLegacyDocToItem(doc) {
  const relPath = String(doc?.relPath ?? '').trim();
  const fileName = relPath.split('/').pop() || '';
  const dotIdx = fileName.lastIndexOf('.');
  const ext = String(doc?.format || (dotIdx > 0 ? fileName.slice(dotIdx) : '.txt')).toLowerCase();

  let kind = 'note';
  if (ext === '.pdf') {
    kind = 'pdf';
  } else if (LEGACY_IMAGE_EXTS.has(ext)) {
    kind = 'image';
  }

  const folderFromPath = (() => {
    const idx = relPath.lastIndexOf('/');
    return idx === -1 ? '/' : relPath.slice(0, idx);
  })();
  const folder = normalizeFolder(doc?.folder || folderFromPath);
  const titleFromPath = dotIdx > 0 ? fileName.slice(0, dotIdx) : fileName;
  const title = stripControlChars(String(doc?.title ?? '')).trim() || titleFromPath || 'Untitled';

  const mtimeMs = Number.isFinite(Number(doc?.mtimeMs)) ? Number(doc.mtimeMs) : Date.now();
  const iso = new Date(mtimeMs).toISOString();

  const attachment =
    kind === 'note'
      ? null
      : {
          fileName: fileName || `${title}${ext}`,
          mimeType: EXT_TO_MIME[ext] || 'application/octet-stream',
          size: Number.isFinite(Number(doc?.size)) ? Number(doc.size) : 0,
          driveFileId: typeof doc?.driveFileId === 'string' ? doc.driveFileId.trim() : '',
          extractedText: String(doc?.pdfText ?? ''),
        };

  return createItem({
    kind,
    title,
    folder,
    tags: doc?.tags,
    favourite: Boolean(doc?.favourite),
    body: kind === 'note' ? String(doc?.body ?? '') : '',
    summary: String(doc?.summary ?? ''),
    attachment,
    createdAt: iso,
    updatedAt: iso,
    dirty: Boolean(doc?.dirty ?? true),
    source: doc?.source === 'drive' || doc?.source === 'starter' ? doc.source : 'local',
  });
}

/**
 * Restore items, blobs, tombstones, and non-secret settings from an exported
 * JSON backup string. Supports BOTH v1 JSON vault backups (`items`) and legacy
 * plain-file backups (`documents`).
 *
 * @param {string} jsonString
 * @returns {Promise<{ importedItems: number, importedBlobs: number, importedTombstones: number }>}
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

  if (
    !parsed ||
    typeof parsed !== 'object' ||
    (!Array.isArray(parsed.items) && !Array.isArray(parsed.documents))
  ) {
    throw new Error('Invalid cdp-brain backup format.');
  }

  let importedItems = 0;
  let importedBlobs = 0;
  let importedTombstones = 0;

  if (Array.isArray(parsed.items)) {
    for (const rawItem of parsed.items) {
      if (!rawItem || typeof rawItem !== 'object') continue;
      await putItem(rawItem);
      importedItems += 1;
    }

    if (Array.isArray(parsed.blobs)) {
      for (const entry of parsed.blobs) {
        if (!entry || typeof entry.id !== 'string' || typeof entry.base64 !== 'string') {
          continue;
        }
        const bytes = base64ToUint8(entry.base64);
        const blob = new Blob([bytes], {
          type:
            typeof entry.mimeType === 'string' && entry.mimeType
              ? entry.mimeType
              : 'application/octet-stream',
        });
        await putBlob(entry.id, blob);
        importedBlobs += 1;
      }
    }

    if (Array.isArray(parsed.tombstones)) {
      for (const tomb of parsed.tombstones) {
        if (!tomb || typeof tomb.id !== 'string' || !tomb.id.trim()) continue;
        await putTombstone({
          id: tomb.id,
          deletedAt: tomb.deletedAt,
          driveFileId: tomb.driveFileId || '',
        });
        importedTombstones += 1;
      }
    } else if (parsed.tombstones && typeof parsed.tombstones === 'object') {
      for (const [id, deletedAt] of Object.entries(parsed.tombstones)) {
        if (!id || typeof deletedAt !== 'string') continue;
        await putTombstone({ id, deletedAt, driveFileId: '' });
        importedTombstones += 1;
      }
    }
  } else {
    // Legacy v1 `documents` backup migration: map each relPath to its newly generated item id.
    const relPathToId = new Map();
    for (const doc of parsed.documents) {
      if (!doc || typeof doc !== 'object') continue;
      const converted = convertLegacyDocToItem(doc);
      const saved = await putItem(converted);
      if (typeof doc.relPath === 'string' && doc.relPath.trim()) {
        relPathToId.set(doc.relPath.trim(), saved.id);
      }
      importedItems += 1;
    }

    if (Array.isArray(parsed.blobs)) {
      for (const entry of parsed.blobs) {
        if (!entry || typeof entry.base64 !== 'string') continue;
        const targetId =
          (typeof entry.id === 'string' && entry.id.trim()) ||
          (typeof entry.relPath === 'string' && relPathToId.get(entry.relPath.trim())) ||
          '';
        if (!targetId) continue;
        const bytes = base64ToUint8(entry.base64);
        const blob = new Blob([bytes], {
          type:
            typeof entry.mimeType === 'string' && entry.mimeType
              ? entry.mimeType
              : 'application/octet-stream',
        });
        await putBlob(targetId, blob);
        importedBlobs += 1;
      }
    }
  }

  const folderExtras = Array.isArray(parsed.folders) ? parsed.folders : [];
  if (parsed.settings && typeof parsed.settings === 'object') {
    const mergedFolders = [
      ...(Array.isArray(parsed.settings.customFolders) ? parsed.settings.customFolders : []),
      ...folderExtras,
    ];
    saveSettings({
      ...parsed.settings,
      customFolders: mergedFolders,
    });
  } else if (folderExtras.length > 0) {
    const current = loadSettings();
    saveSettings({
      customFolders: [...current.customFolders, ...folderExtras],
    });
  }

  return { importedItems, importedBlobs, importedTombstones };
}

/**
 * Clean Notion/UUID tokens out of any already-stored item titles, folder
 * paths, and custom folders in place. Updated items receive a strictly newer
 * `updatedAt` timestamp and `dirty: true` so the next Google Drive sync
 * propagates clean titles across devices without re-importing.
 *
 * @returns {Promise<{ cleanedItems: number, cleanedFolders: number }>}
 */
export async function cleanStoredItemTitles() {
  const db = await openVaultDB();
  let rawRows = [];
  if (!db) {
    rawRows = Array.from(memoryItems.values()).map(cloneItem);
  } else {
    const tx = db.transaction(STORE_ITEMS, 'readonly');
    const rows = await requestToPromise(tx.objectStore(STORE_ITEMS).getAll());
    rawRows = Array.isArray(rows) ? rows : [];
  }

  let cleanedItems = 0;
  const baseNowMs = Date.now();

  for (const raw of rawRows) {
    if (!raw || typeof raw !== 'object') continue;
    const normalized = createItem(raw);
    const prevTitle = typeof raw.title === 'string' ? raw.title : '';
    const prevFolder = typeof raw.folder === 'string' ? raw.folder : '/';

    if (normalized.title !== prevTitle || normalized.folder !== prevFolder) {
      const prevTs = Date.parse(raw.updatedAt || '');
      const nextTs = Number.isFinite(prevTs) ? Math.max(baseNowMs, prevTs + 1000) : baseNowMs;
      await putItem({
        ...normalized,
        updatedAt: new Date(nextTs).toISOString(),
        dirty: true,
      });
      cleanedItems += 1;
    }
  }

  let cleanedFolders = 0;
  let rawSettingsJson = null;
  if (hasLocalStorage()) {
    try {
      rawSettingsJson = globalThis.localStorage.getItem(SETTINGS_KEY);
    } catch {
      rawSettingsJson = null;
    }
  } else {
    rawSettingsJson = memorySettingsJson;
  }

  if (rawSettingsJson) {
    try {
      const parsed = JSON.parse(rawSettingsJson);
      if (Array.isArray(parsed?.customFolders)) {
        const sanitizedFolders = sanitizeCustomFolders(parsed.customFolders);
        if (JSON.stringify(parsed.customFolders) !== JSON.stringify(sanitizedFolders)) {
          cleanedFolders = parsed.customFolders.filter(
            (folder, idx) => sanitizedFolders[idx] !== folder
          ).length || 1;
          saveSettings({ customFolders: sanitizedFolders });
        }
      }
    } catch {
      // Ignore malformed settings JSON.
    }
  }

  return { cleanedItems, cleanedFolders };
}

function extractBodyAttachmentRefs(body) {
  const refs = new Set();
  const text = stripControlChars(String(body ?? ''));
  for (const match of text.matchAll(/(?:^|\s)Attachment:\s*([^\n\r]+)/gi)) {
    const raw = match[1].trim().replace(/[),.;]+$/, '').trim();
    if (!raw) continue;
    refs.add(raw.toLowerCase());
    const stripped = stripUuidFromFileName(raw);
    if (stripped) {
      refs.add(stripped.toLowerCase());
    }
  }
  return refs;
}

function noteSubfolderKey(note) {
  const folder = normalizeFolder(note?.folder || '/');
  const title = stripControlChars(String(note?.title ?? '')).trim();
  if (!title) return '';
  return folder === '/' ? title : `${folder}/${title}`;
}

/**
 * Consolidate previously-imported standalone Notion images/PDFs into their
 * parent notes' `attachments[]` list.
 *
 * Matches standalone items that are either explicitly referenced via
 * `Attachment: <fileName>` in a note's body or sitting in a note's exact
 * Notion page subfolder (`<note.folder>/<note.title>`). Local blobs are copied
 * to the new embedded attachment ID and `driveFileId` is preserved on the
 * parent note; old standalone records are tombstoned with an empty
 * `driveFileId` so Drive sync cleans up the duplicate item without trashing
 * the underlying binary file.
 *
 * @returns {Promise<{ embeddedCount: number, updatedNotes: number }>}
 */
export async function consolidateOrphanNotionAttachments() {
  const allItems = await getAllItems();
  const notes = allItems.filter((item) => item.kind === 'note');
  const standalones = allItems.filter(
    (item) => (item.kind === 'image' || item.kind === 'pdf') && item.attachment && item.source !== 'starter'
  );

  if (notes.length === 0 || standalones.length === 0) {
    return { embeddedCount: 0, updatedNotes: 0 };
  }

  const defaultFoldersLower = new Set(DEFAULT_FOLDERS.map((f) => f.toLowerCase()));
  const notesById = new Map(notes.map((n) => [n.id, cloneItem(n)]));
  const refsByNoteId = new Map();
  const notesBySubfolder = new Map();

  for (const note of notes) {
    refsByNoteId.set(note.id, extractBodyAttachmentRefs(note.body));
    const subKey = noteSubfolderKey(note).toLowerCase();
    if (subKey) {
      const list = notesBySubfolder.get(subKey) || [];
      list.push(note);
      notesBySubfolder.set(subKey, list);
    }
  }

  const findParentNote = (standalone) => {
    const rawFile = String(standalone.attachment?.fileName || '').trim();
    const cleanFile = stripUuidFromFileName(rawFile) || rawFile;
    const candidateNames = new Set(
      [rawFile.toLowerCase(), cleanFile.toLowerCase()].filter(Boolean)
    );
    const attFolderLower = normalizeFolder(standalone.folder).toLowerCase();

    // Strategy 1: Explicit `Attachment: <fileName>` mention in note body
    const refMatches = [];
    for (const note of notes) {
      const noteRefs = refsByNoteId.get(note.id);
      if (!noteRefs || noteRefs.size === 0) continue;
      let hit = false;
      for (const cand of candidateNames) {
        if (noteRefs.has(cand)) {
          hit = true;
          break;
        }
      }
      if (hit) refMatches.push(note);
    }

    if (refMatches.length > 0) {
      const exactSub = refMatches.find(
        (n) => noteSubfolderKey(n).toLowerCase() === attFolderLower
      );
      if (exactSub) return exactSub;

      const sameFolder = refMatches.find(
        (n) => normalizeFolder(n.folder).toLowerCase() === attFolderLower
      );
      if (sameFolder) return sameFolder;

      if (refMatches.length === 1) return refMatches[0];
    }

    // Strategy 2: Exact Notion page subfolder `<note.folder>/<note.title>` (excluding top-level default folders)
    if (attFolderLower && attFolderLower !== '/' && !defaultFoldersLower.has(attFolderLower)) {
      const subMatches = notesBySubfolder.get(attFolderLower) || [];
      if (subMatches.length === 1) {
        const candidate = subMatches[0];
        if (standalone.kind === 'image' || (refsByNoteId.get(candidate.id)?.size || 0) > 0) {
          return candidate;
        }
      }
    }

    return null;
  };

  const dirtyNoteIds = new Set();
  const baseNowMs = Date.now();
  let embeddedCount = 0;

  for (const standalone of standalones) {
    const matched = findParentNote(standalone);
    if (!matched) continue;

    const parent = notesById.get(matched.id);
    if (!parent) continue;

    const rawFileName = String(standalone.attachment.fileName || '').trim() || `${standalone.title || 'attachment'}`;
    const cleanFileName = stripUuidFromFileName(rawFileName) || rawFileName;
    const driveFileId = String(standalone.attachment.driveFileId || '').trim();
    const size = Number(standalone.attachment.size || 0);

    const alreadyEmbedded = (parent.attachments || []).some(
      (att) =>
        (driveFileId && att.driveFileId === driveFileId) ||
        (att.fileName.toLowerCase() === cleanFileName.toLowerCase() && Number(att.size || 0) === size)
    );

    if (!alreadyEmbedded) {
      const newAttId = generateId();
      const blob = await getBlob(standalone.id);
      if (blob) {
        await putBlob(newAttId, blob);
      }
      parent.attachments = [
        ...(parent.attachments || []),
        {
          id: newAttId,
          fileName: cleanFileName,
          mimeType: standalone.attachment.mimeType || 'application/octet-stream',
          size: blob ? blob.size : size,
          driveFileId,
          extractedText: standalone.attachment.extractedText || '',
        },
      ];
      dirtyNoteIds.add(parent.id);
    }

    // Remove the old standalone entry and record a tombstone without driveFileId
    // so Drive removes the duplicate item while preserving the shared binary file.
    await deleteItem(standalone.id, { recordTombstone: false });
    await deleteBlob(standalone.id);
    await putTombstone({
      id: standalone.id,
      deletedAt: new Date(baseNowMs).toISOString(),
      driveFileId: '',
    });
    embeddedCount += 1;
  }

  for (const noteId of dirtyNoteIds) {
    const parent = notesById.get(noteId);
    if (!parent) continue;
    const prevTs = Date.parse(parent.updatedAt || '');
    const nextTs = Number.isFinite(prevTs) ? Math.max(baseNowMs, prevTs + 1000) : baseNowMs;
    await putItem({
      ...parent,
      updatedAt: new Date(nextTs).toISOString(),
      dirty: true,
    });
  }

  return {
    embeddedCount,
    updatedNotes: dirtyNoteIds.size,
  };
}

/**
 * Reset in-memory storage (used in unit tests).
 */
export function _resetInMemoryStorageForTests() {
  memoryItems.clear();
  memoryBlobs.clear();
  memoryTombstones.clear();
  memorySettingsJson = null;
  cachedDbPromise = null;
}

/**
 * Insert a raw un-normalized item directly into in-memory storage (used only
 * by unit tests to simulate pre-migration records).
 *
 * @param {object} rawItem
 */
export function _seedRawItemForTests(rawItem) {
  if (!rawItem || typeof rawItem !== 'object' || !rawItem.id) {
    throw new Error('Raw test item must have an id.');
  }
  memoryItems.set(String(rawItem.id), cloneItem(rawItem));
}

/**
 * Write raw un-normalized settings JSON into in-memory storage (used only by
 * unit tests to simulate pre-migration settings).
 *
 * @param {object} rawSettings
 */
export function _seedRawSettingsForTests(rawSettings) {
  memorySettingsJson = JSON.stringify(rawSettings || {});
}

