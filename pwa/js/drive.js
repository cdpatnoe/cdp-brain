/**
 * Client-only Google Drive v3 incremental sync for Reference Vault PWA.
 *
 * Security & privacy invariants:
 * - OAuth access token lives strictly in JS memory (`accessToken`,
 *   `tokenExpiresAt`) and is NEVER written to `localStorage` or `IndexedDB`.
 * - Google Identity Services (`https://accounts.google.com/gsi/client`) is
 *   lazy-loaded ONLY when `connectGoogleDrive(clientId)` is explicitly called.
 * - All Drive reads and writes are strictly scoped to the resolved
 *   `Reference Vault` folder ID and its descendants.
 * - Dirty local notes are scanned with `scanSensitive()` before upload; flagged
 *   notes are blocked unless `allowSensitive === true`.
 * - Plain-text `.txt` notes are uploaded as genuine raw `text/plain`
 *   (`multipart/related`) so Google Drive never auto-converts them to Google
 *   Docs wrappers. Legacy `.md` notes preserve `text/markdown`.
 */

import {
  extractSummary,
  getTitleFromRelPath,
  parsePlainNote,
  renderIndexMarkdown,
} from './notes.js';
import { extractPdfTextFromBuffer } from './pdfText.js';
import { scanSensitive } from './privacy.js';
import {
  deleteBlob,
  deleteDeletion,
  deleteDocument,
  getAllDeletions,
  getAllDocuments,
  getBlob,
  putBlob,
  putDocument,
  saveSettings,
} from './storage.js';

const GIS_SCRIPT_URL = 'https://accounts.google.com/gsi/client';
const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive';
const DRIVE_API_BASE = 'https://www.googleapis.com/drive/v3';
const DRIVE_UPLOAD_BASE = 'https://www.googleapis.com/upload/drive/v3';
const FOLDER_MIME = 'application/vnd.google-apps.folder';
const GOOGLE_DOC_MIME = 'application/vnd.google-apps.document';
const INDEX_FILENAME = '_index.md';

const IGNORED_FILENAMES = new Set([INDEX_FILENAME, 'desktop.ini', 'Thumbs.db', 'Icon\r']);
const SUPPORTED_IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.heic']);
const SUPPORTED_TEXT_EXTS = new Set(['.md', '.txt']);
const SUPPORTED_PDF_EXTS = new Set(['.pdf']);

const EXT_TO_MIME = {
  '.md': 'text/markdown',
  '.txt': 'text/plain',
  '.pdf': 'application/pdf',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.heic': 'image/heic',
};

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

function getFileExtension(name) {
  const idx = name.lastIndexOf('.');
  if (idx <= 0) return '';
  return name.slice(idx).toLowerCase();
}

function isIgnoredName(name) {
  if (!name || name.startsWith('.')) return true;
  if (IGNORED_FILENAMES.has(name)) return true;
  if (name.endsWith('.tmp') || name.includes('.tmp.')) return true;
  return false;
}

function formatIsoDate(isoString) {
  if (typeof isoString === 'string' && isoString.length >= 10) {
    return isoString.slice(0, 10);
  }
  return new Date().toISOString().slice(0, 10);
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

  const safeName = escapeDriveQueryLiteral(folderName || 'Reference Vault');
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

  return createDriveFolder(fetchImpl, token, folderName || 'Reference Vault');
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

function buildUploadUrl(fileId, parentId, oldParentId) {
  const isUpdate = Boolean(fileId);
  const params = new URLSearchParams({
    uploadType: 'multipart',
    fields: 'id,name,modifiedTime,size,parents',
  });
  if (isUpdate && parentId && oldParentId && parentId !== oldParentId) {
    params.set('addParents', parentId);
    params.set('removeParents', oldParentId);
  }
  return isUpdate
    ? `${DRIVE_UPLOAD_BASE}/files/${encodeURIComponent(fileId)}?${params.toString()}`
    : `${DRIVE_UPLOAD_BASE}/files?${params.toString()}`;
}

async function uploadMultipartText(
  fetchImpl,
  token,
  { fileId = '', name, parentId, oldParentId = '', mimeType, content }
) {
  const boundary = `refvault_boundary_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
  const isUpdate = Boolean(fileId);
  const metadata = isUpdate
    ? { name, mimeType }
    : { name, mimeType, parents: [parentId] };

  const body =
    `--${boundary}\r\n` +
    'Content-Type: application/json; charset=UTF-8\r\n\r\n' +
    `${JSON.stringify(metadata)}\r\n` +
    `--${boundary}\r\n` +
    `Content-Type: ${mimeType}; charset=UTF-8\r\n\r\n` +
    `${content}\r\n` +
    `--${boundary}--`;

  const url = buildUploadUrl(fileId, parentId, oldParentId);

  return driveJsonRequest(fetchImpl, token, url, {
    method: isUpdate ? 'PATCH' : 'POST',
    headers: { 'Content-Type': `multipart/related; boundary=${boundary}` },
    body,
  });
}

async function uploadMultipartBinary(
  fetchImpl,
  token,
  { fileId = '', name, parentId, oldParentId = '', mimeType, bytes }
) {
  const boundary = `refvault_bin_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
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

  const url = buildUploadUrl(fileId, parentId, oldParentId);

  return driveJsonRequest(fetchImpl, token, url, {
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

async function ensureFolderPath(fetchImpl, token, folderPath, folderIdByPath) {
  if (!folderPath || folderPath === '/') {
    return folderIdByPath.get('/');
  }
  if (folderIdByPath.has(folderPath)) {
    return folderIdByPath.get(folderPath);
  }

  const parts = folderPath.split('/').filter(Boolean);
  let currentPath = '';
  let parentId = folderIdByPath.get('/');

  for (const part of parts) {
    currentPath = currentPath ? `${currentPath}/${part}` : part;
    if (folderIdByPath.has(currentPath)) {
      parentId = folderIdByPath.get(currentPath);
    } else {
      const createdId = await createDriveFolder(fetchImpl, token, part, parentId);
      folderIdByPath.set(currentPath, createdId);
      parentId = createdId;
    }
  }

  return parentId;
}

/**
 * Perform bidirectional incremental sync with the user's `Reference Vault`
 * folder in Google Drive.
 *
 * @param {object} [options]
 * @param {string} [options.folderName='Reference Vault']
 * @param {string} [options.folderId='']
 * @param {boolean} [options.syncIndexMd=true]
 * @param {boolean} [options.allowSensitive=false]
 * @param {boolean} [options.forceFullSync=false]
 * @param {(message: string) => void | null} [options.onProgress=null]
 * @param {typeof fetch} [options.fetchImpl=globalThis.fetch]
 * @param {string | null} [options.tokenOverride=null]
 * @returns {Promise<{ folderId: string, folderName: string, pulled: number, skipped: number, pushed: number, trashed: number, pruned: number, blockedSensitive: Array<{ relPath: string, title: string, findings: Array<object> }>, indexSynced: boolean, warnings: string[], syncedAt: string }>}
 */
export async function syncWithGoogleDrive({
  folderName = 'Reference Vault',
  folderId = '',
  syncIndexMd = true,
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

  report(`Resolving "${folderName}" folder in Google Drive…`);
  const rootFolderId = await resolveVaultFolderId(fetchImpl, token, folderName, folderId);
  saveSettings({ vaultFolderId: rootFolderId, vaultFolderName: folderName });

  const folderIdByPath = new Map([['/', rootFolderId]]);
  const remoteFiles = [];
  let remoteIndexFileId = '';
  const warnings = [];

  // Step 1: Walk subfolders strictly inside rootFolderId.
  const queue = [{ id: rootFolderId, folderPath: '/' }];
  const visitedFolders = new Set([rootFolderId]);

  while (queue.length > 0) {
    const { id: currentId, folderPath } = queue.shift();
    report(`Scanning ${folderPath === '/' ? folderName : folderPath}…`);
    const children = await listFolderChildren(fetchImpl, token, currentId);

    for (const entry of children) {
      const name = String(entry.name || '');
      if (!name || name.startsWith('.')) continue;

      if (entry.mimeType === FOLDER_MIME) {
        if (visitedFolders.has(entry.id)) continue;
        visitedFolders.add(entry.id);
        const childFolderPath = folderPath === '/' ? name : `${folderPath}/${name}`;
        folderIdByPath.set(childFolderPath, entry.id);
        queue.push({ id: entry.id, folderPath: childFolderPath });
        continue;
      }

      if (folderPath === '/' && name === INDEX_FILENAME) {
        remoteIndexFileId = entry.id;
        continue;
      }

      if (isIgnoredName(name)) continue;

      const isGoogleDoc = entry.mimeType === GOOGLE_DOC_MIME;
      const ext = getFileExtension(name);
      const isSupportedRegular =
        SUPPORTED_TEXT_EXTS.has(ext) ||
        SUPPORTED_PDF_EXTS.has(ext) ||
        SUPPORTED_IMAGE_EXTS.has(ext);

      if (!isGoogleDoc && !isSupportedRegular) {
        continue;
      }

      // Normalize legacy Google Docs wrappers to `.txt` when they lack a text extension.
      const normalizedName = isGoogleDoc
        ? SUPPORTED_TEXT_EXTS.has(ext)
          ? name
          : `${name}.txt`
        : name;
      const normalizedExt = isGoogleDoc
        ? SUPPORTED_TEXT_EXTS.has(ext)
          ? ext
          : '.txt'
        : ext;
      const relPath =
        folderPath === '/' ? normalizedName : `${folderPath}/${normalizedName}`;
      const remoteParentId =
        Array.isArray(entry.parents) && entry.parents.length > 0 ? entry.parents[0] : currentId;

      remoteFiles.push({
        id: entry.id,
        name: normalizedName,
        relPath,
        folder: folderPath,
        parentId: remoteParentId,
        mimeType: entry.mimeType || '',
        isGoogleDoc,
        ext: normalizedExt,
        modifiedTime: entry.modifiedTime || '',
        size: entry.size != null ? Number(entry.size) : null,
      });
    }
  }

  const remoteIdByPath = new Map(remoteFiles.map((r) => [r.relPath, r.id]));
  const remoteParentById = new Map(remoteFiles.map((r) => [r.id, r.parentId]));

  // Step 0: Process queued Drive deletions (move to reversible Google Drive Trash).
  const pendingDeletions = await getAllDeletions();
  const deletedRelPaths = new Set();
  const deletedDriveIds = new Set();
  let trashed = 0;

  for (const deletion of pendingDeletions) {
    const relPath = deletion?.relPath || '';
    if (!relPath) continue;
    const targetId = deletion.driveFileId || remoteIdByPath.get(relPath) || '';
    deletedRelPaths.add(relPath);
    if (targetId) {
      deletedDriveIds.add(targetId);
    }

    if (!targetId) {
      await deleteDeletion(relPath);
      continue;
    }

    report(`Moving ${relPath} to Google Drive Trash…`);
    try {
      await trashDriveFileNow(targetId, { fetchImpl, tokenOverride: token });
      await deleteDeletion(relPath);
      if (remoteIdByPath.get(relPath) === targetId) {
        remoteIdByPath.delete(relPath);
      }
      trashed += 1;
    } catch (err) {
      if (String(err?.message || '').includes('(404)')) {
        await deleteDeletion(relPath);
      } else {
        warnings.push(`Failed to trash ${relPath}: ${err.message}`);
      }
    }
  }

  // Step 2: Pull from Drive into IndexedDB (incremental or full re-sync).
  const existingDocs = await getAllDocuments();
  const localByPath = new Map(existingDocs.map((d) => [d.relPath, d]));
  const dirtyLocalByDriveId = new Map();
  for (const doc of existingDocs) {
    if (doc.dirty && doc.driveFileId) {
      dirtyLocalByDriveId.set(doc.driveFileId, doc);
    }
  }

  let pulled = 0;
  let skipped = 0;
  let pruned = 0;
  const encoder = new TextEncoder();

  for (const remote of remoteFiles) {
    // Skip any remote file that is queued for deletion / just trashed.
    if (deletedRelPaths.has(remote.relPath) || deletedDriveIds.has(remote.id)) {
      continue;
    }

    // Preserve locally renamed/moved dirty Drive docs until Step 3 pushes them.
    if (dirtyLocalByDriveId.has(remote.id)) {
      skipped += 1;
      continue;
    }

    const local = localByPath.get(remote.relPath);

    // Preserve unsynced local edits so push handles them cleanly.
    if (local && local.dirty) {
      skipped += 1;
      continue;
    }

    // Incremental skip if Drive modifiedTime and size match IndexedDB (bypassed on forceFullSync).
    const sameModified =
      Boolean(local && remote.modifiedTime) &&
      local.driveModifiedTime === remote.modifiedTime;
    const sameSize =
      remote.size === null || Number(local?.size ?? -1) === Number(remote.size);

    if (!forceFullSync && local && sameModified && sameSize) {
      skipped += 1;
      continue;
    }

    report(`Downloading ${remote.relPath}…`);

    try {
      const mtimeMs = remote.modifiedTime ? Date.parse(remote.modifiedTime) || Date.now() : Date.now();
      const mtimeDate = formatIsoDate(remote.modifiedTime);

      if (remote.ext === '.txt' || remote.ext === '.md') {
        const downloadUrl = remote.isGoogleDoc
          ? `${DRIVE_API_BASE}/files/${encodeURIComponent(remote.id)}/export?mimeType=text%2Fplain`
          : `${DRIVE_API_BASE}/files/${encodeURIComponent(remote.id)}?alt=media`;
        const rawText = await driveTextRequest(fetchImpl, token, downloadUrl);
        const size = remote.size ?? encoder.encode(rawText).byteLength;

        const parsed = parsePlainNote(remote.relPath, rawText, mtimeMs, {
          folder: remote.folder,
          format: remote.ext,
          size,
          driveFileId: remote.id,
          driveModifiedTime: remote.modifiedTime,
          dirty: false,
          source: 'drive',
        });
        const saved = await putDocument(parsed);
        localByPath.set(remote.relPath, saved);
        pulled += 1;
      } else if (remote.ext === '.pdf') {
        const downloadUrl = `${DRIVE_API_BASE}/files/${encodeURIComponent(remote.id)}?alt=media`;
        const buffer = await driveBinaryRequest(fetchImpl, token, downloadUrl);
        const blob = new Blob([buffer], { type: 'application/pdf' });
        await putBlob(remote.relPath, blob);
        const pdfText = await extractPdfTextFromBuffer(buffer);

        const saved = await putDocument({
          relPath: remote.relPath,
          folder: remote.folder,
          title: getTitleFromRelPath(remote.relPath),
          tags: [],
          format: '.pdf',
          updated: mtimeDate,
          summary: pdfText ? extractSummary(pdfText) : '(no embedded text)',
          body: '',
          pdfText,
          size: remote.size ?? buffer.byteLength,
          mtimeMs,
          driveFileId: remote.id,
          driveModifiedTime: remote.modifiedTime,
          dirty: false,
          source: 'drive',
        });
        localByPath.set(remote.relPath, saved);
        pulled += 1;
      } else if (SUPPORTED_IMAGE_EXTS.has(remote.ext)) {
        const downloadUrl = `${DRIVE_API_BASE}/files/${encodeURIComponent(remote.id)}?alt=media`;
        const buffer = await driveBinaryRequest(fetchImpl, token, downloadUrl);
        const mimeType = EXT_TO_MIME[remote.ext] || remote.mimeType || 'application/octet-stream';
        const blob = new Blob([buffer], { type: mimeType });
        await putBlob(remote.relPath, blob);

        const saved = await putDocument({
          relPath: remote.relPath,
          folder: remote.folder,
          title: getTitleFromRelPath(remote.relPath),
          tags: [],
          format: remote.ext,
          updated: mtimeDate,
          summary: 'Image attachment',
          body: '',
          pdfText: '',
          size: remote.size ?? buffer.byteLength,
          mtimeMs,
          driveFileId: remote.id,
          driveModifiedTime: remote.modifiedTime,
          dirty: false,
          source: 'drive',
        });
        localByPath.set(remote.relPath, saved);
        pulled += 1;
      }
    } catch (err) {
      warnings.push(`Failed to download ${remote.relPath}: ${err.message}`);
    }
  }

  // On forceFullSync, prune clean Drive-sourced local docs that no longer exist on Drive.
  if (forceFullSync) {
    const liveRemotePaths = new Set();
    const liveRemoteIds = new Set();
    for (const remote of remoteFiles) {
      if (deletedRelPaths.has(remote.relPath) || deletedDriveIds.has(remote.id)) {
        continue;
      }
      liveRemotePaths.add(remote.relPath);
      liveRemoteIds.add(remote.id);
    }

    for (const doc of existingDocs) {
      if (doc.dirty || doc.source !== 'drive') continue;
      const existsByPath = liveRemotePaths.has(doc.relPath);
      const existsById = Boolean(doc.driveFileId) && liveRemoteIds.has(doc.driveFileId);
      if (!existsByPath && !existsById) {
        await deleteDocument(doc.relPath);
        await deleteBlob(doc.relPath);
        localByPath.delete(doc.relPath);
        pruned += 1;
      }
    }
  }

  // Step 3: Push locally modified (`dirty: true`) notes & attachments (including in-place rename & folder move).
  const currentDocs = await getAllDocuments();
  const dirtyDocs = currentDocs.filter((doc) => doc.dirty);
  let pushed = 0;
  const blockedSensitive = [];

  for (const doc of dirtyDocs) {
    const filename = doc.relPath.split('/').pop();
    const ext = (doc.format || getFileExtension(filename) || '.txt').toLowerCase();

    if (ext === '.txt' || ext === '.md') {
      const content = String(doc.body ?? '');

      const findings = scanSensitive(content, doc.relPath);
      if (findings.length > 0 && !allowSensitive) {
        blockedSensitive.push({
          relPath: doc.relPath,
          title: doc.title,
          findings,
        });
        continue;
      }

      report(`Uploading ${doc.relPath}…`);
      const parentId = await ensureFolderPath(
        fetchImpl,
        token,
        doc.folder,
        folderIdByPath
      );
      const targetFileId = doc.driveFileId || remoteIdByPath.get(doc.relPath) || '';
      const oldParentId = targetFileId ? remoteParentById.get(targetFileId) || '' : '';
      const uploaded = await uploadMultipartText(fetchImpl, token, {
        fileId: targetFileId,
        name: filename,
        parentId,
        oldParentId,
        mimeType: ext === '.md' ? 'text/markdown' : 'text/plain',
        content,
      });

      const resolvedId = uploaded.id || targetFileId;
      if (resolvedId) {
        remoteParentById.set(resolvedId, parentId);
      }
      const contentBytes = encoder.encode(content).byteLength;
      await putDocument({
        ...doc,
        dirty: false,
        source: 'drive',
        driveFileId: resolvedId,
        driveModifiedTime: uploaded.modifiedTime || new Date().toISOString(),
        size: uploaded.size != null ? Number(uploaded.size) : contentBytes,
      });
      pushed += 1;
    } else {
      const blob = await getBlob(doc.relPath);
      if (!blob) {
        warnings.push(`Skipped pushing ${doc.relPath}: local binary blob not found.`);
        continue;
      }

      const findings = scanSensitive(doc.pdfText || '', doc.relPath);
      if (findings.length > 0 && !allowSensitive) {
        blockedSensitive.push({
          relPath: doc.relPath,
          title: doc.title,
          findings,
        });
        continue;
      }

      report(`Uploading ${doc.relPath}…`);
      const parentId = await ensureFolderPath(
        fetchImpl,
        token,
        doc.folder,
        folderIdByPath
      );
      const targetFileId = doc.driveFileId || remoteIdByPath.get(doc.relPath) || '';
      const oldParentId = targetFileId ? remoteParentById.get(targetFileId) || '' : '';
      const ab = await blob.arrayBuffer();
      const uploaded = await uploadMultipartBinary(fetchImpl, token, {
        fileId: targetFileId,
        name: filename,
        parentId,
        oldParentId,
        mimeType: EXT_TO_MIME[ext] || blob.type || 'application/octet-stream',
        bytes: new Uint8Array(ab),
      });

      const resolvedId = uploaded.id || targetFileId;
      if (resolvedId) {
        remoteParentById.set(resolvedId, parentId);
      }
      await putDocument({
        ...doc,
        dirty: false,
        source: 'drive',
        driveFileId: resolvedId,
        driveModifiedTime: uploaded.modifiedTime || new Date().toISOString(),
        size: uploaded.size != null ? Number(uploaded.size) : ab.byteLength,
      });
      pushed += 1;
    }
  }

  // Step 4: Regenerate and upload `_index.md` as genuine raw `text/markdown`.
  let indexSynced = false;
  if (syncIndexMd) {
    report('Updating _index.md in Google Drive…');
    const latestDocs = await getAllDocuments();
    const indexContent = renderIndexMarkdown(latestDocs);
    await uploadMultipartText(fetchImpl, token, {
      fileId: remoteIndexFileId,
      name: INDEX_FILENAME,
      parentId: rootFolderId,
      mimeType: 'text/markdown',
      content: indexContent,
    });
    indexSynced = true;
  }

  const syncedAt = new Date().toISOString();
  saveSettings({ lastSyncAt: syncedAt, vaultFolderId: rootFolderId });
  report('Sync complete.');

  return {
    folderId: rootFolderId,
    folderName,
    pulled,
    skipped,
    pushed,
    trashed,
    pruned,
    blockedSensitive,
    indexSynced,
    warnings,
    syncedAt,
  };
}
