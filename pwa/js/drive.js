/**
 * Client-only Google Drive v3 JSON vault sync (`cdp-brain.json` +
 * `attachments/`) for cdp-brain PWA.
 *
 * Security & privacy invariants:
 * - OAuth access token lives strictly in JS memory (`accessToken`,
 *   `tokenExpiresAt`) and is NEVER written to `localStorage` or `IndexedDB`.
 * - Google Identity Services (`https://accounts.google.com/gsi/client`) is
 *   lazy-loaded ONLY when `connectGoogleDrive(clientId)` is explicitly called.
 * - All Drive reads and writes are strictly scoped to the resolved
 *   `cdp-brain` folder ID (`cdp-brain.json` + `attachments/`).
 * - Dirty local items are scanned with `scanSensitive()` before upload; flagged
 *   items are held local-only unless `allowSensitive === true`.
 * - Deleted binary attachments are moved to reversible Google Drive Trash
 *   (`PATCH {"trashed": true}`), never permanently deleted.
 */

import {
  VAULT_SCHEMA_VERSION,
  createItem,
  mergeVaultSnapshots,
} from './model.js';
import { extractPdfTextFromBuffer } from './pdfText.js';
import { scanSensitive } from './privacy.js';
import {
  deleteBlob,
  deleteItem,
  deleteTombstone,
  getAllItems,
  getAllTombstones,
  getBlob,
  loadSettings,
  putBlob,
  putItem,
  putTombstone,
  saveSettings,
} from './storage.js';

const GIS_SCRIPT_URL = 'https://accounts.google.com/gsi/client';
const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive';
const DRIVE_API_BASE = 'https://www.googleapis.com/drive/v3';
const DRIVE_UPLOAD_BASE = 'https://www.googleapis.com/upload/drive/v3';
const FOLDER_MIME = 'application/vnd.google-apps.folder';
const VAULT_JSON_FILENAME = 'cdp-brain.json';
const ATTACHMENTS_FOLDER_NAME = 'attachments';

// Strictly in-memory OAuth token state (never persisted).
let accessToken = null;
let tokenExpiresAt = 0;
let gsiLoadPromise = null;

/**
 * Return `true` iff a non-expired in-memory OAuth access token is present.
 *
 * @returns {boolean}
 */
export function isDriveConnected() {
  return Boolean(accessToken && Date.now() < tokenExpiresAt);
}

/**
 * Return safe connection status without exposing the raw OAuth token.
 *
 * @returns {{ connected: boolean, expiresAt: number }}
 */
export function getDriveAuthState() {
  const connected = isDriveConnected();
  return {
    connected,
    expiresAt: connected ? tokenExpiresAt : 0,
  };
}

function loadGsiScript() {
  if (globalThis.google?.accounts?.oauth2) {
    return Promise.resolve();
  }
  if (typeof document === 'undefined') {
    return Promise.reject(
      new Error('Google Identity Services requires a browser environment.')
    );
  }
  if (gsiLoadPromise) {
    return gsiLoadPromise;
  }

  gsiLoadPromise = new Promise((resolve, reject) => {
    const existing = document.querySelector(`script[src="${GIS_SCRIPT_URL}"]`);
    if (existing) {
      if (globalThis.google?.accounts?.oauth2) {
        resolve();
        return;
      }
      existing.addEventListener('load', () => resolve(), { once: true });
      existing.addEventListener(
        'error',
        () => {
          gsiLoadPromise = null;
          reject(new Error('Failed to load Google Identity Services script.'));
        },
        { once: true }
      );
      return;
    }

    const script = document.createElement('script');
    script.src = GIS_SCRIPT_URL;
    script.async = true;
    script.defer = true;
    script.onload = () => {
      if (globalThis.google?.accounts?.oauth2) {
        resolve();
      } else {
        gsiLoadPromise = null;
        reject(new Error('Google Identity Services loaded but oauth2 API is unavailable.'));
      }
    };
    script.onerror = () => {
      gsiLoadPromise = null;
      reject(new Error('Could not load Google Identity Services (offline or blocked).'));
    };
    document.head.appendChild(script);
  });

  return gsiLoadPromise;
}

/**
 * Lazy-load Google Identity Services and request an in-memory OAuth access
 * token for Google Drive sync.
 *
 * @param {string} clientId
 * @returns {Promise<{ connected: boolean, expiresAt: number }>}
 */
export async function connectGoogleDrive(clientId) {
  const trimmedClientId = String(clientId ?? '').trim();
  if (!trimmedClientId) {
    throw new Error('Please enter your Google OAuth Client ID in Settings first.');
  }

  await loadGsiScript();

  return new Promise((resolve, reject) => {
    let settled = false;
    const tokenClient = globalThis.google.accounts.oauth2.initTokenClient({
      client_id: trimmedClientId,
      scope: DRIVE_SCOPE,
      callback: (response) => {
        if (settled) return;
        settled = true;
        if (!response || response.error || !response.access_token) {
          reject(
            new Error(
              response?.error_description ||
                response?.error ||
                'Google Drive sign-in was cancelled or failed.'
            )
          );
          return;
        }
        const expiresInSec = Number(response.expires_in) || 3600;
        accessToken = response.access_token;
        tokenExpiresAt = Date.now() + Math.max(60, expiresInSec - 60) * 1000;
        resolve(getDriveAuthState());
      },
      error_callback: (err) => {
        if (settled) return;
        settled = true;
        reject(new Error(err?.message || err?.type || 'Google OAuth popup error.'));
      },
    });

    tokenClient.requestAccessToken({ prompt: isDriveConnected() ? '' : 'consent' });
  });
}

/**
 * Clear the in-memory OAuth access token and revoke it with Google if loaded.
 *
 * @returns {Promise<void>}
 */
export async function disconnectGoogleDrive() {
  const tokenToRevoke = accessToken;
  accessToken = null;
  tokenExpiresAt = 0;

  if (tokenToRevoke && globalThis.google?.accounts?.oauth2?.revoke) {
    await new Promise((resolve) => {
      try {
        globalThis.google.accounts.oauth2.revoke(tokenToRevoke, () => resolve());
      } catch {
        resolve();
      }
    });
  }
}

function escapeDriveQueryLiteral(value) {
  return String(value ?? '').replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

async function driveJsonRequest(fetchImpl, token, url, options = {}) {
  const headers = {
    Authorization: `Bearer ${token}`,
    ...(options.headers || {}),
  };
  const response = await fetchImpl(url, { ...options, headers });
  if (!response.ok) {
    let detail = '';
    try {
      detail = await response.text();
    } catch {
      detail = '';
    }
    throw new Error(`Google Drive API error (${response.status}): ${detail || response.statusText}`);
  }
  return response.json();
}

async function driveTextRequest(fetchImpl, token, url) {
  const response = await fetchImpl(url, {
    method: 'GET',
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!response.ok) {
    throw new Error(`Google Drive download failed (${response.status})`);
  }
  return response.text();
}

async function driveBinaryRequest(fetchImpl, token, url) {
  const response = await fetchImpl(url, {
    method: 'GET',
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!response.ok) {
    throw new Error(`Google Drive binary download failed (${response.status})`);
  }
  return response.arrayBuffer();
}

async function createDriveFolder(fetchImpl, token, name, parentId = '') {
  const metadata = {
    name,
    mimeType: FOLDER_MIME,
    ...(parentId ? { parents: [parentId] } : {}),
  };
  const created = await driveJsonRequest(
    fetchImpl,
    token,
    `${DRIVE_API_BASE}/files?fields=id,name,mimeType`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json; charset=UTF-8' },
      body: JSON.stringify(metadata),
    }
  );
  return created.id;
}

async function resolveVaultFolderId(fetchImpl, token, folderName, folderId) {
  const trimmedId = String(folderId ?? '').trim();
  if (trimmedId) {
    try {
      const existing = await driveJsonRequest(
        fetchImpl,
        token,
        `${DRIVE_API_BASE}/files/${encodeURIComponent(trimmedId)}?fields=id,name,mimeType,trashed`
      );
      if (existing && existing.id && !existing.trashed && existing.mimeType === FOLDER_MIME) {
        return existing.id;
      }
    } catch {
      // Fall back to searching by folder name.
    }
  }

  const safeName = escapeDriveQueryLiteral(folderName || 'cdp-brain');
  const q = `mimeType = '${FOLDER_MIME}' and name = '${safeName}' and trashed = false`;
  const params = new URLSearchParams({
    q,
    fields: 'files(id,name,modifiedTime)',
    pageSize: '10',
  });
  const searchRes = await driveJsonRequest(
    fetchImpl,
    token,
    `${DRIVE_API_BASE}/files?${params.toString()}`
  );
  if (Array.isArray(searchRes.files) && searchRes.files.length > 0) {
    return searchRes.files[0].id;
  }

  return createDriveFolder(fetchImpl, token, folderName || 'cdp-brain');
}

async function listFolderChildren(fetchImpl, token, parentId) {
  const all = [];
  let pageToken = '';
  const safeParent = escapeDriveQueryLiteral(parentId);
  const q = `'${safeParent}' in parents and trashed = false`;

  do {
    const params = new URLSearchParams({
      q,
      fields: 'nextPageToken,files(id,name,mimeType,modifiedTime,size,parents)',
      pageSize: '1000',
    });
    if (pageToken) {
      params.set('pageToken', pageToken);
    }
    const res = await driveJsonRequest(
      fetchImpl,
      token,
      `${DRIVE_API_BASE}/files?${params.toString()}`
    );
    if (Array.isArray(res.files)) {
      all.push(...res.files);
    }
    pageToken = res.nextPageToken || '';
  } while (pageToken);

  return all;
}

function buildUploadUrl(fileId) {
  const isUpdate = Boolean(fileId);
  const params = new URLSearchParams({
    uploadType: 'multipart',
    fields: 'id,name,modifiedTime,size,parents',
  });
  return isUpdate
    ? `${DRIVE_UPLOAD_BASE}/files/${encodeURIComponent(fileId)}?${params.toString()}`
    : `${DRIVE_UPLOAD_BASE}/files?${params.toString()}`;
}

async function uploadMultipartJson(fetchImpl, token, { fileId = '', name, parentId, content }) {
  const boundary = `cdp_brain_json_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
  const isUpdate = Boolean(fileId);
  const metadata = isUpdate
    ? { name, mimeType: 'application/json' }
    : { name, mimeType: 'application/json', parents: [parentId] };

  const body =
    `--${boundary}\r\n` +
    'Content-Type: application/json; charset=UTF-8\r\n\r\n' +
    `${JSON.stringify(metadata)}\r\n` +
    `--${boundary}\r\n` +
    'Content-Type: application/json; charset=UTF-8\r\n\r\n' +
    `${content}\r\n` +
    `--${boundary}--`;

  return driveJsonRequest(fetchImpl, token, buildUploadUrl(fileId), {
    method: isUpdate ? 'PATCH' : 'POST',
    headers: { 'Content-Type': `multipart/related; boundary=${boundary}` },
    body,
  });
}

async function uploadMultipartBinary(
  fetchImpl,
  token,
  { fileId = '', name, parentId, mimeType, bytes }
) {
  const boundary = `cdp_brain_bin_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
  const isUpdate = Boolean(fileId);
  const metadata = isUpdate
    ? { name, mimeType }
    : { name, mimeType, parents: [parentId] };

  const encoder = new TextEncoder();
  const preamble = encoder.encode(
    `--${boundary}\r\n` +
      'Content-Type: application/json; charset=UTF-8\r\n\r\n' +
      `${JSON.stringify(metadata)}\r\n` +
      `--${boundary}\r\n` +
      `Content-Type: ${mimeType}\r\n\r\n`
  );
  const epilogue = encoder.encode(`\r\n--${boundary}--`);
  const payload = new Uint8Array(preamble.byteLength + bytes.byteLength + epilogue.byteLength);
  payload.set(preamble, 0);
  payload.set(bytes, preamble.byteLength);
  payload.set(epilogue, preamble.byteLength + bytes.byteLength);

  return driveJsonRequest(fetchImpl, token, buildUploadUrl(fileId), {
    method: isUpdate ? 'PATCH' : 'POST',
    headers: { 'Content-Type': `multipart/related; boundary=${boundary}` },
    body: payload,
  });
}

/**
 * Move an existing Google Drive file into Google Drive Trash (`PATCH` with
 * `{"trashed": true}`). Never performs permanent deletion.
 *
 * Returns `true` if trashed, or `false` if not connected or `driveFileId` is empty.
 *
 * @param {string} driveFileId
 * @param {object} [options]
 * @param {typeof fetch} [options.fetchImpl=globalThis.fetch]
 * @param {string | null} [options.tokenOverride=null]
 * @returns {Promise<boolean>}
 */
export async function trashDriveFileNow(
  driveFileId,
  { fetchImpl = globalThis.fetch, tokenOverride = null } = {}
) {
  const trimmedId = String(driveFileId ?? '').trim();
  if (!trimmedId) return false;

  const token = tokenOverride || (isDriveConnected() ? accessToken : null);
  if (!token) return false;

  if (typeof fetchImpl !== 'function') return false;

  await driveJsonRequest(
    fetchImpl,
    token,
    `${DRIVE_API_BASE}/files/${encodeURIComponent(trimmedId)}?fields=id,trashed`,
    {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json; charset=UTF-8' },
      body: JSON.stringify({ trashed: true }),
    }
  );
  return true;
}

function toPortableRemoteItem(item) {
  return {
    id: item.id,
    kind: item.kind,
    title: item.title,
    folder: item.folder,
    tags: Array.isArray(item.tags) ? [...item.tags] : [],
    favourite: Boolean(item.favourite),
    body: item.body || '',
    summary: item.summary || '',
    checklist: Array.isArray(item.checklist) ? item.checklist.map((c) => ({ ...c })) : [],
    attachment: item.attachment ? { ...item.attachment } : null,
    attachments: Array.isArray(item.attachments) ? item.attachments.map((a) => ({ ...a })) : [],
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
  };
}

function scanItemSensitive(item) {
  const checklistLines = Array.isArray(item.checklist)
    ? item.checklist.map((c) => c?.text || '').filter(Boolean)
    : [];
  const embeddedExtracted = Array.isArray(item.attachments)
    ? item.attachments.map((a) => a?.extractedText || '').filter(Boolean)
    : [];

  const textBlocks = [
    item.body || '',
    ...checklistLines,
    item.attachment?.extractedText || '',
    ...embeddedExtracted,
  ].filter(Boolean);

  const findings = scanSensitive(textBlocks.join('\n'), item.title || '');

  const seenNames = new Set();
  if (item.title) {
    seenNames.add(item.title);
  }
  if (item.attachment?.fileName && !seenNames.has(item.attachment.fileName)) {
    seenNames.add(item.attachment.fileName);
    findings.push(...scanSensitive('', item.attachment.fileName));
  }
  for (const att of Array.isArray(item.attachments) ? item.attachments : []) {
    if (att?.fileName && !seenNames.has(att.fileName)) {
      seenNames.add(att.fileName);
      findings.push(...scanSensitive('', att.fileName));
    }
  }
  return findings;
}

function snapshotsDiffer(remoteSnapshot, outboundItems, outboundTombstones, outboundFolders) {
  if (!remoteSnapshot) return true;

  if (Array.isArray(remoteSnapshot.items)) {
    for (const raw of remoteSnapshot.items) {
      if (!raw || typeof raw !== 'object') continue;
      const norm = createItem(raw);
      if (raw.title !== norm.title || raw.folder !== norm.folder) {
        return true;
      }
    }
  }

  const remoteItems = Array.isArray(remoteSnapshot.items)
    ? remoteSnapshot.items.map((raw) => toPortableRemoteItem(createItem(raw)))
    : [];
  if (remoteItems.length !== outboundItems.length) return true;

  const remoteById = new Map(remoteItems.map((i) => [i.id, i]));
  for (const item of outboundItems) {
    const prev = remoteById.get(item.id);
    if (!prev || JSON.stringify(prev) !== JSON.stringify(item)) {
      return true;
    }
  }

  const remoteTombs =
    remoteSnapshot.tombstones && typeof remoteSnapshot.tombstones === 'object'
      ? remoteSnapshot.tombstones
      : {};
  const remoteTombKeys = Object.keys(remoteTombs).sort();
  const outboundTombKeys = Object.keys(outboundTombstones).sort();
  if (remoteTombKeys.length !== outboundTombKeys.length) return true;
  for (let i = 0; i < outboundTombKeys.length; i += 1) {
    const k = outboundTombKeys[i];
    if (remoteTombKeys[i] !== k || remoteTombs[k] !== outboundTombstones[k]) {
      return true;
    }
  }

  const remoteFolders = Array.isArray(remoteSnapshot.folders) ? remoteSnapshot.folders : [];
  if (
    remoteFolders.length !== outboundFolders.length ||
    remoteFolders.some((f, idx) => f !== outboundFolders[idx])
  ) {
    return true;
  }

  return false;
}

/**
 * Perform bidirectional single-file JSON vault sync (`cdp-brain.json` +
 * `attachments/`) with Google Drive.
 *
 * @param {object} [options]
 * @param {string} [options.folderName='cdp-brain']
 * @param {string} [options.folderId='']
 * @param {boolean} [options.allowSensitive=false]
 * @param {boolean} [options.forceFullSync=false]
 * @param {(message: string) => void | null} [options.onProgress=null]
 * @param {typeof fetch} [options.fetchImpl=globalThis.fetch]
 * @param {string | null} [options.tokenOverride=null]
 * @returns {Promise<{
 *   folderId: string,
 *   folderName: string,
 *   vaultJsonFileId: string,
 *   pulled: number,
 *   pushed: number,
 *   trashed: number,
 *   deletedLocally: number,
 *   blockedSensitive: Array<{ id: string, title: string, folder: string, findings: Array<object> }>,
 *   warnings: string[],
 *   syncedAt: string,
 * }>}
 */
export async function syncWithGoogleDrive({
  folderName = 'cdp-brain',
  folderId = '',
  allowSensitive = false,
  forceFullSync = false,
  onProgress = null,
  fetchImpl = globalThis.fetch,
  tokenOverride = null,
} = {}) {
  const token = tokenOverride || (isDriveConnected() ? accessToken : null);
  if (!token) {
    throw new Error('Google Drive is not connected. Connect Google Drive first.');
  }
  if (typeof fetchImpl !== 'function') {
    throw new Error('No fetch implementation available for Google Drive sync.');
  }

  const report = (msg) => {
    if (typeof onProgress === 'function') {
      onProgress(msg);
    }
  };

  const warnings = [];
  const blockedSensitive = [];
  const blockedIds = new Set();

  // Step 1: Resolve/create root `cdp-brain/` folder and `attachments/` subfolder.
  report(`Resolving "${folderName}" folder in Google Drive…`);
  const rootFolderId = await resolveVaultFolderId(fetchImpl, token, folderName, folderId);
  saveSettings({ vaultFolderId: rootFolderId, vaultFolderName: folderName });

  report(`Scanning "${folderName}" root…`);
  const rootChildren = await listFolderChildren(fetchImpl, token, rootFolderId);

  let remoteJsonFileId = '';
  let attachmentsFolderId = '';

  for (const child of rootChildren) {
    if (child.mimeType === FOLDER_MIME && child.name === ATTACHMENTS_FOLDER_NAME && !attachmentsFolderId) {
      attachmentsFolderId = child.id;
    } else if (child.mimeType !== FOLDER_MIME && child.name === VAULT_JSON_FILENAME && !remoteJsonFileId) {
      remoteJsonFileId = child.id;
    }
  }

  if (!attachmentsFolderId) {
    report(`Creating "${ATTACHMENTS_FOLDER_NAME}/" folder in Google Drive…`);
    attachmentsFolderId = await createDriveFolder(
      fetchImpl,
      token,
      ATTACHMENTS_FOLDER_NAME,
      rootFolderId
    );
  }

  // Step 2: Download and parse remote `cdp-brain.json` if it exists.
  let remoteSnapshot = null;
  if (remoteJsonFileId) {
    report(`Downloading ${VAULT_JSON_FILENAME}…`);
    const rawJson = await driveTextRequest(
      fetchImpl,
      token,
      `${DRIVE_API_BASE}/files/${encodeURIComponent(remoteJsonFileId)}?alt=media`
    );
    try {
      const parsed = JSON.parse(rawJson);
      if (!parsed || typeof parsed !== 'object') {
        throw new Error('Root JSON value is not an object.');
      }
      remoteSnapshot = {
        items: Array.isArray(parsed.items) ? parsed.items : [],
        tombstones: parsed.tombstones && typeof parsed.tombstones === 'object' ? parsed.tombstones : {},
        folders: Array.isArray(parsed.folders) ? parsed.folders : [],
      };
    } catch (err) {
      throw new Error(`Remote ${VAULT_JSON_FILENAME} is corrupted or invalid JSON: ${err.message}`);
    }
  }

  // Step 3: Load local state and run deterministic two-device per-item LWW merge.
  const localItems = await getAllItems();
  const localTombstoneRows = await getAllTombstones();
  const currentSettings = loadSettings();

  const localTombstonesMap = {};
  const localTombstoneDriveIdById = new Map();
  for (const row of localTombstoneRows) {
    if (!row?.id || !row?.deletedAt) continue;
    localTombstonesMap[row.id] = row.deletedAt;
    if (row.driveFileId) {
      localTombstoneDriveIdById.set(row.id, row.driveFileId);
    }
  }

  const remoteItemsById = new Map();
  for (const raw of remoteSnapshot?.items || []) {
    if (!raw || typeof raw !== 'object') continue;
    const norm = createItem(raw);
    remoteItemsById.set(norm.id, norm);
  }

  const merged = mergeVaultSnapshots(
    {
      items: localItems,
      tombstones: localTombstonesMap,
      folders: currentSettings.customFolders || [],
    },
    remoteSnapshot
  );

  const mergedItemIds = new Set(merged.items.map((item) => item.id));

  // Remove locally any items defeated by a newer remote tombstone.
  for (const localItem of localItems) {
    if (!mergedItemIds.has(localItem.id)) {
      await deleteItem(localItem.id, { recordTombstone: false });
      await deleteBlob(localItem.id);
    }
  }

  // Step 4: Trash deleted attachment binaries on Google Drive (never trash files still referenced by live items).
  let trashed = 0;
  const liveDriveFileIds = new Set();
  for (const liveItem of merged.items) {
    if (liveItem?.attachment?.driveFileId) {
      liveDriveFileIds.add(liveItem.attachment.driveFileId);
    }
    for (const att of Array.isArray(liveItem?.attachments) ? liveItem.attachments : []) {
      if (att?.driveFileId) {
        liveDriveFileIds.add(att.driveFileId);
      }
    }
  }

  const trashCandidates = new Map(); // driveFileId -> tombstoneId

  for (const [id, driveFileId] of localTombstoneDriveIdById.entries()) {
    if (!mergedItemIds.has(id) && driveFileId && !liveDriveFileIds.has(driveFileId)) {
      trashCandidates.set(driveFileId, id);
    }
  }
  for (const deletedId of Object.keys(merged.tombstones)) {
    if (mergedItemIds.has(deletedId)) continue;
    const remoteDeleted = remoteItemsById.get(deletedId);
    const remoteAttId = remoteDeleted?.attachment?.driveFileId || '';
    if (remoteAttId && !liveDriveFileIds.has(remoteAttId) && !trashCandidates.has(remoteAttId)) {
      trashCandidates.set(remoteAttId, deletedId);
    }
    for (const att of Array.isArray(remoteDeleted?.attachments) ? remoteDeleted.attachments : []) {
      if (att?.driveFileId && !liveDriveFileIds.has(att.driveFileId) && !trashCandidates.has(att.driveFileId)) {
        trashCandidates.set(att.driveFileId, att.id || deletedId);
      }
    }
  }

  const failedTrashByTombstoneId = new Map();
  for (const [attDriveId, tombId] of trashCandidates.entries()) {
    report('Moving deleted attachment to Google Drive Trash…');
    try {
      await trashDriveFileNow(attDriveId, { fetchImpl, tokenOverride: token });
      trashed += 1;
    } catch (err) {
      if (!String(err?.message || '').includes('(404)')) {
        warnings.push(`Failed to trash deleted attachment (${attDriveId}): ${err.message}`);
        failedTrashByTombstoneId.set(tombId, attDriveId);
      }
    }
  }

  // Sync local tombstones store with merged & pruned tombstones.
  for (const row of localTombstoneRows) {
    if (!Object.prototype.hasOwnProperty.call(merged.tombstones, row.id)) {
      await deleteTombstone(row.id);
    }
  }
  for (const [id, deletedAt] of Object.entries(merged.tombstones)) {
    await putTombstone({
      id,
      deletedAt,
      driveFileId: failedTrashByTombstoneId.get(id) || '',
    });
  }

  // Step 5: Privacy-scan dirty items & upload new binary attachments into `attachments/`.
  const workingItems = merged.items.map((item) => ({
    ...item,
    tags: [...item.tags],
    checklist: Array.isArray(item.checklist) ? item.checklist.map((c) => ({ ...c })) : [],
    attachment: item.attachment ? { ...item.attachment } : null,
    attachments: Array.isArray(item.attachments) ? item.attachments.map((a) => ({ ...a })) : [],
  }));

  for (const item of workingItems) {
    if (!item.dirty) continue;
    const findings = scanItemSensitive(item);
    if (findings.length > 0 && !allowSensitive) {
      blockedIds.add(item.id);
      blockedSensitive.push({
        id: item.id,
        title: item.title,
        folder: item.folder,
        findings,
      });
    }
  }

  for (const item of workingItems) {
    if (blockedIds.has(item.id)) continue;
    if ((item.kind === 'pdf' || item.kind === 'image') && item.attachment && !item.attachment.driveFileId) {
      const blob = await getBlob(item.id);
      if (!blob) {
        warnings.push(`Skipped uploading attachment for "${item.title}": local binary blob missing.`);
      } else {
        report(`Uploading attachment ${item.attachment.fileName || item.title}…`);
        try {
          const ab = await blob.arrayBuffer();
          const uploaded = await uploadMultipartBinary(fetchImpl, token, {
            fileId: '',
            name: item.attachment.fileName || `${item.id}`,
            parentId: attachmentsFolderId,
            mimeType: item.attachment.mimeType || blob.type || 'application/octet-stream',
            bytes: new Uint8Array(ab),
          });
          item.attachment.driveFileId = uploaded.id || '';
          item.attachment.size = uploaded.size != null ? Number(uploaded.size) : ab.byteLength;
        } catch (err) {
          warnings.push(`Failed to upload attachment "${item.attachment.fileName || item.title}": ${err.message}`);
        }
      }
    }

    for (const att of Array.isArray(item.attachments) ? item.attachments : []) {
      if (!att || att.driveFileId) continue;
      const blob = await getBlob(att.id);
      if (!blob) {
        warnings.push(
          `Skipped uploading attachment "${att.fileName || att.id}" for "${item.title}": local binary blob missing.`
        );
        continue;
      }
      report(`Uploading attachment ${att.fileName || item.title}…`);
      try {
        const ab = await blob.arrayBuffer();
        const uploaded = await uploadMultipartBinary(fetchImpl, token, {
          fileId: '',
          name: att.fileName || `${att.id}`,
          parentId: attachmentsFolderId,
          mimeType: att.mimeType || blob.type || 'application/octet-stream',
          bytes: new Uint8Array(ab),
        });
        att.driveFileId = uploaded.id || '';
        att.size = uploaded.size != null ? Number(uploaded.size) : ab.byteLength;
      } catch (err) {
        warnings.push(`Failed to upload attachment "${att.fileName || att.id}": ${err.message}`);
      }
    }
  }

  // Step 6: Download missing (or `forceFullSync`) binary attachments into local `blobs` store.
  for (const item of workingItems) {
    if ((item.kind === 'pdf' || item.kind === 'image') && item.attachment?.driveFileId) {
      const existingBlob = await getBlob(item.id);
      const shouldDownload = !existingBlob || (forceFullSync && !item.dirty);
      if (shouldDownload) {
        report(`Downloading attachment ${item.attachment.fileName || item.title}…`);
        try {
          const buffer = await driveBinaryRequest(
            fetchImpl,
            token,
            `${DRIVE_API_BASE}/files/${encodeURIComponent(item.attachment.driveFileId)}?alt=media`
          );
          const blob = new Blob([buffer], {
            type: item.attachment.mimeType || 'application/octet-stream',
          });
          await putBlob(item.id, blob);
          if (item.kind === 'pdf' && !item.attachment.extractedText) {
            const extracted = await extractPdfTextFromBuffer(buffer);
            if (extracted) {
              item.attachment.extractedText = extracted;
            }
          }
        } catch (err) {
          warnings.push(
            `Failed to download attachment "${item.attachment.fileName || item.title}": ${err.message}`
          );
        }
      }
    }

    for (const att of Array.isArray(item.attachments) ? item.attachments : []) {
      if (!att?.driveFileId) continue;
      const existingBlob = await getBlob(att.id);
      const shouldDownload = !existingBlob || (forceFullSync && !item.dirty);
      if (!shouldDownload) continue;

      report(`Downloading attachment ${att.fileName || item.title}…`);
      try {
        const buffer = await driveBinaryRequest(
          fetchImpl,
          token,
          `${DRIVE_API_BASE}/files/${encodeURIComponent(att.driveFileId)}?alt=media`
        );
        const blob = new Blob([buffer], {
          type: att.mimeType || 'application/octet-stream',
        });
        await putBlob(att.id, blob);
        const isPdf =
          (att.mimeType || '').toLowerCase() === 'application/pdf' ||
          (att.fileName || '').toLowerCase().endsWith('.pdf');
        if (isPdf && !att.extractedText) {
          const extracted = await extractPdfTextFromBuffer(buffer);
          if (extracted) {
            att.extractedText = extracted;
          }
        }
      } catch (err) {
        warnings.push(
          `Failed to download attachment "${att.fileName || att.id}": ${err.message}`
        );
      }
    }
  }

  // Step 7: Build outbound `cdp-brain.json` and upload in 1 single multipart call.
  let pushed = 0;
  const outboundItems = [];
  for (const item of workingItems) {
    if (blockedIds.has(item.id)) {
      const prevRemote = remoteItemsById.get(item.id);
      if (prevRemote) {
        outboundItems.push(toPortableRemoteItem(prevRemote));
      }
      continue;
    }
    if (item.dirty) {
      pushed += 1;
    }
    outboundItems.push(toPortableRemoteItem(item));
  }

  const syncedAt = new Date().toISOString();
  const needsRemoteUpload = snapshotsDiffer(
    remoteSnapshot,
    outboundItems,
    merged.tombstones,
    merged.folders
  );

  let resolvedJsonFileId = remoteJsonFileId;
  if (needsRemoteUpload) {
    report(`Uploading ${VAULT_JSON_FILENAME}…`);
    const payload = {
      schemaVersion: VAULT_SCHEMA_VERSION,
      updatedAt: syncedAt,
      folders: merged.folders,
      items: outboundItems,
      tombstones: merged.tombstones,
    };
    const uploadedJson = await uploadMultipartJson(fetchImpl, token, {
      fileId: remoteJsonFileId,
      name: VAULT_JSON_FILENAME,
      parentId: rootFolderId,
      content: JSON.stringify(payload, null, 2),
    });
    resolvedJsonFileId = uploadedJson.id || remoteJsonFileId;
  }

  // Step 8: Persist merged items & settings locally.
  for (const item of workingItems) {
    if (blockedIds.has(item.id)) {
      await putItem({ ...item, dirty: true });
    } else {
      await putItem({ ...item, dirty: false, source: 'drive' });
    }
  }

  saveSettings({
    vaultFolderId: rootFolderId,
    vaultFolderName: folderName,
    vaultJsonFileId: resolvedJsonFileId,
    lastSyncAt: syncedAt,
    customFolders: merged.folders,
  });

  report('Sync complete.');

  return {
    folderId: rootFolderId,
    folderName,
    vaultJsonFileId: resolvedJsonFileId,
    pulled: merged.stats.pulled + merged.stats.updated,
    pushed,
    trashed,
    deletedLocally: merged.stats.deletedLocally,
    blockedSensitive,
    warnings,
    syncedAt,
  };
}
