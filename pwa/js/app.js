/* Reference Vault Offline-First PWA — Accessible UI Controller, IndexedDB & Drive Sync */

import {
  extractSummary,
  getTitleFromRelPath,
  parsePlainNote,
  renderIndexMarkdown,
} from "./notes.js";
import { scanSensitive } from "./privacy.js";
import { searchDocuments } from "./search.js";
import { extractPdfTextFromBuffer } from "./pdfText.js";
import {
  getAllDocuments,
  getDocument,
  putDocument,
  deleteDocument,
  getBlob,
  putBlob,
  deleteBlob,
  seedStarterVaultIfEmpty,
  loadSettings,
  saveSettings,
  exportVaultBackup,
  importVaultBackup,
} from "./storage.js";
import {
  isDriveConnected,
  connectGoogleDrive,
  disconnectGoogleDrive,
  syncWithGoogleDrive,
} from "./drive.js";
import {
  applyNotionImportPlan,
  planNotionImport,
  readFolderEntries,
  readZipEntries,
} from "./notionImport.js";

const DEFAULT_FOLDERS = ["/", "Home", "Personal IDs", "Taxes", "Travel"];
const IMAGE_FORMATS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg"]);
const TEXT_FORMATS = new Set([".txt", ".md", ".markdown"]);

const state = {
  docs: [],
  results: [],
  folders: [...DEFAULT_FOLDERS],
  tags: [],
  selectedPath: null,
  currentDoc: null,
  isEditing: false,
  isSyncing: false,
  pendingNotionPlan: null,
  lastDialogTrigger: null,
  searchTimer: null,
  activeObjectUrls: [],
  settings: loadSettings(),
};

const els = {
  connectionPill: document.getElementById("connection-pill"),
  connectionPillText: document.getElementById("connection-pill-text"),
  vaultSubtitle: document.getElementById("vault-subtitle"),
  syncBtn: document.getElementById("sync-btn"),
  settingsBtn: document.getElementById("settings-btn"),
  newNoteBtn: document.getElementById("new-note-btn"),
  themeToggleBtn: document.getElementById("theme-toggle-btn"),
  searchForm: document.getElementById("search-form"),
  searchInput: document.getElementById("search-input"),
  clearFiltersBtn: document.getElementById("clear-filters-btn"),
  folderFilter: document.getElementById("folder-filter"),
  tagFilter: document.getElementById("tag-filter"),
  liveStatus: document.getElementById("live-status"),
  docCount: document.getElementById("doc-count"),
  docList: document.getElementById("doc-list"),
  docListEmpty: document.getElementById("doc-list-empty"),
  readerHeading: document.getElementById("reader-heading"),
  docMeta: document.getElementById("doc-meta"),
  readerActions: document.getElementById("reader-actions"),
  editBtn: document.getElementById("edit-btn"),
  downloadNoteBtn: document.getElementById("download-note-btn"),
  deleteDocBtn: document.getElementById("delete-doc-btn"),
  readerEmpty: document.getElementById("reader-empty"),
  readerContent: document.getElementById("reader-content"),
  docReadView: document.getElementById("doc-read-view"),
  docTextBody: document.getElementById("doc-text-body"),
  docPdfView: document.getElementById("doc-pdf-view"),
  openPdfLink: document.getElementById("open-pdf-link"),
  downloadPdfLink: document.getElementById("download-pdf-link"),
  pdfBlobMissingNote: document.getElementById("pdf-blob-missing-note"),
  pdfTextEmpty: document.getElementById("pdf-text-empty"),
  pdfTextContent: document.getElementById("pdf-text-content"),
  pdfFrameWrap: document.getElementById("pdf-frame-wrap"),
  docPdfFrame: document.getElementById("doc-pdf-frame"),
  docImageView: document.getElementById("doc-image-view"),
  downloadImageLink: document.getElementById("download-image-link"),
  docImage: document.getElementById("doc-image"),
  docImageCaption: document.getElementById("doc-image-caption"),
  docEditView: document.getElementById("doc-edit-view"),
  editForm: document.getElementById("edit-form"),
  editTextarea: document.getElementById("edit-textarea"),
  editPrivacyAlert: document.getElementById("edit-privacy-alert"),
  editPrivacyList: document.getElementById("edit-privacy-list"),
  editPrivacyConfirm: document.getElementById("edit-privacy-confirm"),
  editError: document.getElementById("edit-error"),
  saveNoteBtn: document.getElementById("save-note-btn"),
  cancelEditBtn: document.getElementById("cancel-edit-btn"),
  // New Note dialog
  newNoteDialog: document.getElementById("new-note-dialog"),
  closeNewNoteBtn: document.getElementById("close-new-note-btn"),
  cancelNewNoteBtn: document.getElementById("cancel-new-note-btn"),
  newNoteForm: document.getElementById("new-note-form"),
  newNoteTitleInput: document.getElementById("new-note-title-input"),
  newNoteFolderSelect: document.getElementById("new-note-folder-select"),
  newNoteBodyInput: document.getElementById("new-note-body-input"),
  newNotePrivacyAlert: document.getElementById("new-note-privacy-alert"),
  newNotePrivacyList: document.getElementById("new-note-privacy-list"),
  newNotePrivacyConfirm: document.getElementById("new-note-privacy-confirm"),
  newNoteError: document.getElementById("new-note-error"),
  createNoteSubmitBtn: document.getElementById("create-note-submit-btn"),
  dialogFileInput: document.getElementById("dialog-file-input"),
  // Settings dialog
  settingsDialog: document.getElementById("settings-dialog"),
  closeSettingsBtn: document.getElementById("close-settings-btn"),
  driveStatusText: document.getElementById("drive-status-text"),
  lastSyncText: document.getElementById("last-sync-text"),
  settingsForm: document.getElementById("settings-form"),
  googleClientIdInput: document.getElementById("google-client-id-input"),
  vaultFolderNameInput: document.getElementById("vault-folder-name-input"),
  syncIndexCheckbox: document.getElementById("sync-index-checkbox"),
  settingsError: document.getElementById("settings-error"),
  settingsFeedback: document.getElementById("settings-feedback"),
  syncBlockedAlert: document.getElementById("sync-blocked-alert"),
  syncBlockedList: document.getElementById("sync-blocked-list"),
  connectDriveBtn: document.getElementById("connect-drive-btn"),
  settingsSyncBtn: document.getElementById("settings-sync-btn"),
  disconnectDriveBtn: document.getElementById("disconnect-drive-btn"),
  originDisplay: document.getElementById("origin-display"),
  pagesOriginNote: document.getElementById("pages-origin-note"),
  settingsImportFilesInput: document.getElementById("settings-import-files-input"),
  exportBackupBtn: document.getElementById("export-backup-btn"),
  importBackupInput: document.getElementById("import-backup-input"),
  downloadIndexBtn: document.getElementById("download-index-btn"),
  // Notion import
  importNotionZipInput: document.getElementById("import-notion-zip-input"),
  importNotionFolderInput: document.getElementById("import-notion-folder-input"),
  notionPreviewPanel: document.getElementById("notion-preview-panel"),
  notionPreviewSummary: document.getElementById("notion-preview-summary"),
  notionPreviewList: document.getElementById("notion-preview-list"),
  notionPrivacyAlert: document.getElementById("notion-privacy-alert"),
  notionPrivacyList: document.getElementById("notion-privacy-list"),
  notionAllowSensitiveCheckbox: document.getElementById("notion-allow-sensitive-checkbox"),
  applyNotionImportBtn: document.getElementById("apply-notion-import-btn"),
  cancelNotionImportBtn: document.getElementById("cancel-notion-import-btn"),
};

// ---- Helpers ----

function announce(message) {
  if (!els.liveStatus) return;
  if (els.liveStatus.textContent === message) {
    els.liveStatus.textContent = `${message} `;
  }
  els.liveStatus.textContent = message;
}

function showInlineError(el, message) {
  if (!el) return;
  el.textContent = `Error: ${message}`;
  el.hidden = false;
}

function clearInlineError(el) {
  if (!el) return;
  el.textContent = "";
  el.hidden = true;
}

function showInlineInfo(el, message) {
  if (!el) return;
  el.textContent = message;
  el.hidden = false;
}

function clearInlineInfo(el) {
  if (!el) return;
  el.textContent = "";
  el.hidden = true;
}

function todayIsoDate() {
  return new Date().toISOString().slice(0, 10);
}

function normalizeFormat(docOrPath) {
  if (typeof docOrPath === "string") {
    const idx = docOrPath.lastIndexOf(".");
    return idx >= 0 ? docOrPath.slice(idx).toLowerCase() : "";
  }
  const raw = (docOrPath?.format || "").toLowerCase().trim();
  if (raw) {
    return raw.startsWith(".") ? raw : `.${raw}`;
  }
  return normalizeFormat(docOrPath?.relPath || "");
}

function isEditableDoc(doc) {
  const fmt = normalizeFormat(doc);
  return TEXT_FORMATS.has(fmt);
}

function isPdfDoc(doc) {
  return normalizeFormat(doc) === ".pdf";
}

function isImageDoc(doc) {
  return IMAGE_FORMATS.has(normalizeFormat(doc));
}

function sanitizeFilename(title, suffix = ".txt") {
  const cleaned = String(title || "")
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .replace(/[\\/:*?"<>|]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^\.+/, "");
  const stem = cleaned || "Untitled Note";
  const safeSuffix = suffix.startsWith(".") ? suffix : `.${suffix}`;
  if (stem.toLowerCase().endsWith(safeSuffix.toLowerCase())) {
    return stem;
  }
  return `${stem}${safeSuffix}`;
}

function buildUniqueRelPath(folder, filename, existingPaths) {
  const cleanFolder = !folder || folder === "/" ? "" : folder.replace(/^\/+|\/+$/g, "");
  const dotIdx = filename.lastIndexOf(".");
  const stem = dotIdx > 0 ? filename.slice(0, dotIdx) : filename;
  const ext = dotIdx > 0 ? filename.slice(dotIdx) : "";

  let candidate = cleanFolder ? `${cleanFolder}/${filename}` : filename;
  let counter = 2;
  while (existingPaths.has(candidate)) {
    const numbered = `${stem}-${counter}${ext}`;
    candidate = cleanFolder ? `${cleanFolder}/${numbered}` : numbered;
    counter += 1;
  }
  return candidate;
}

function revokeActiveObjectUrls() {
  while (state.activeObjectUrls.length > 0) {
    const url = state.activeObjectUrls.pop();
    try {
      URL.revokeObjectURL(url);
    } catch {
      // Ignore revoke errors
    }
  }
}

function createTrackedObjectUrl(blob) {
  const url = URL.createObjectURL(blob);
  state.activeObjectUrls.push(url);
  return url;
}

function triggerFileDownload(filename, content, mimeType = "text/plain;charset=utf-8") {
  const blob = content instanceof Blob ? content : new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.rel = "noopener";
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function renderPrivacyFindings(listEl, findings) {
  listEl.textContent = "";
  for (const finding of findings) {
    const li = document.createElement("li");
    const linePart = finding.lineNumber ? `Line ${finding.lineNumber} — ` : "";
    const labelPart = finding.label || finding.rule || "Sensitive pattern";
    const excerptPart = finding.redactedExcerpt ? `: ${finding.redactedExcerpt}` : "";
    li.textContent = `${linePart}${labelPart}${excerptPart}`;
    listEl.appendChild(li);
  }
}

// ---- Theme Management ----

const darkMediaQuery = window.matchMedia("(prefers-color-scheme: dark)");

function getEffectiveTheme() {
  const explicit = document.documentElement.getAttribute("data-theme");
  if (explicit === "light" || explicit === "dark") {
    return explicit;
  }
  return darkMediaQuery.matches ? "dark" : "light";
}

function syncThemeButton() {
  const isDark = getEffectiveTheme() === "dark";
  els.themeToggleBtn.setAttribute("aria-pressed", isDark ? "true" : "false");
}

function initTheme() {
  const savedTheme = state.settings?.theme;
  if (savedTheme === "light" || savedTheme === "dark") {
    document.documentElement.setAttribute("data-theme", savedTheme);
  }
  syncThemeButton();
  darkMediaQuery.addEventListener("change", () => {
    if (!document.documentElement.hasAttribute("data-theme")) {
      syncThemeButton();
    }
  });
}

function toggleTheme() {
  const next = getEffectiveTheme() === "dark" ? "light" : "dark";
  document.documentElement.setAttribute("data-theme", next);
  state.settings = saveSettings({ theme: next }) || { ...state.settings, theme: next };
  syncThemeButton();
  announce(next === "dark" ? "Switched to dark theme" : "Switched to light theme");
}

// ---- Connection & Drive Status ----

function updateConnectionStatus() {
  const online = navigator.onLine !== false;
  const connected = isDriveConnected();

  els.connectionPill.classList.remove(
    "status-pill-local",
    "status-pill-connected",
    "status-pill-offline"
  );

  if (!online) {
    els.connectionPill.classList.add("status-pill-offline");
    els.connectionPillText.textContent = connected
      ? "Offline • Drive Paused"
      : "Offline • Local Vault";
  } else if (connected) {
    els.connectionPill.classList.add("status-pill-connected");
    els.connectionPillText.textContent = "Online • Drive Connected";
  } else {
    els.connectionPill.classList.add("status-pill-local");
    els.connectionPillText.textContent = "Online • Local Vault";
  }

  els.syncBtn.hidden = !connected;
  els.syncBtn.disabled = !online || state.isSyncing;

  // Sync Settings dialog Drive state
  els.connectDriveBtn.hidden = connected;
  els.settingsSyncBtn.hidden = !connected;
  els.disconnectDriveBtn.hidden = !connected;
  els.settingsSyncBtn.disabled = !online || state.isSyncing;

  if (connected) {
    els.driveStatusText.textContent = online
      ? "Connected to Google Drive. Select Sync Now to pull updates and push local .txt notes."
      : "Connected to Google Drive (currently offline). Changes are queued locally until you reconnect.";
  } else {
    els.driveStatusText.textContent =
      "Not connected. Your .txt notes stay offline on this device until you connect Google Drive.";
  }

  const lastSyncAt = state.settings?.lastSyncAt;
  if (lastSyncAt) {
    const formatted = new Date(lastSyncAt).toLocaleString();
    els.lastSyncText.textContent = `Last synced: ${formatted}`;
    els.lastSyncText.hidden = false;
  } else {
    els.lastSyncText.hidden = true;
  }
}

function updateOriginGuide() {
  const origin = window.location.origin;
  if (origin && origin !== "null") {
    els.originDisplay.textContent = origin;
    if (origin === "https://cdpatnoe.github.io") {
      els.pagesOriginNote.hidden = true;
    } else {
      els.pagesOriginNote.hidden = false;
    }
  }
}

// ---- Filters, Folders & Tags ----

function rebuildMetadataLists() {
  const folderSet = new Set(DEFAULT_FOLDERS);
  const tagSet = new Set();

  for (const doc of state.docs) {
    const folder = doc.folder || "/";
    folderSet.add(folder);
    if (Array.isArray(doc.tags)) {
      for (const tag of doc.tags) {
        if (tag) tagSet.add(tag);
      }
    }
  }

  const nonRootFolders = Array.from(folderSet)
    .filter((f) => f !== "/")
    .sort((a, b) => a.localeCompare(b));
  state.folders = ["/", ...nonRootFolders];
  state.tags = Array.from(tagSet).sort((a, b) => a.localeCompare(b));

  const total = state.docs.length;
  const dirtyCount = state.docs.filter((d) => d.dirty).length;
  const unsyncedSuffix = dirtyCount > 0 ? ` • ${dirtyCount} unsynced` : "";
  els.vaultSubtitle.textContent =
    `${total} offline ${total === 1 ? "document" : "documents"}${unsyncedSuffix} • Plain Text & PDF`;

  populateFilterSelects();
}

function populateFilterSelects() {
  const prevFolder = els.folderFilter.value;
  const prevTag = els.tagFilter.value;

  els.folderFilter.textContent = "";
  const allFoldersOpt = document.createElement("option");
  allFoldersOpt.value = "";
  allFoldersOpt.textContent = "All folders";
  els.folderFilter.appendChild(allFoldersOpt);

  for (const folder of state.folders) {
    const opt = document.createElement("option");
    opt.value = folder;
    opt.textContent = folder === "/" ? "Vault root (/)" : folder;
    els.folderFilter.appendChild(opt);
  }
  if (state.folders.includes(prevFolder)) {
    els.folderFilter.value = prevFolder;
  }

  els.tagFilter.textContent = "";
  const allTagsOpt = document.createElement("option");
  allTagsOpt.value = "";
  allTagsOpt.textContent = "All tags";
  els.tagFilter.appendChild(allTagsOpt);

  for (const tag of state.tags) {
    const opt = document.createElement("option");
    opt.value = tag;
    opt.textContent = `#${tag}`;
    els.tagFilter.appendChild(opt);
  }
  if (state.tags.includes(prevTag)) {
    els.tagFilter.value = prevTag;
  }

  // New Note dialog folder select
  const prevDialogFolder = els.newNoteFolderSelect.value;
  els.newNoteFolderSelect.textContent = "";
  for (const folder of state.folders) {
    const opt = document.createElement("option");
    opt.value = folder;
    opt.textContent = folder === "/" ? "Vault root (/)" : folder;
    els.newNoteFolderSelect.appendChild(opt);
  }
  if (state.folders.includes(prevDialogFolder)) {
    els.newNoteFolderSelect.value = prevDialogFolder;
  }
}

// ---- Document List Rendering ----

function renderDocumentList() {
  els.docList.textContent = "";
  els.docCount.textContent = String(state.results.length);
  els.docListEmpty.hidden = state.results.length > 0;

  for (const hit of state.results) {
    const doc = hit.doc || hit;
    const snippet = hit.snippet || doc.summary || "";
    const li = document.createElement("li");
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "doc-item-btn";
    btn.dataset.path = doc.relPath;

    const isSelected = state.selectedPath === doc.relPath;
    if (isSelected) {
      btn.setAttribute("aria-current", "true");
    }

    const titleRow = document.createElement("span");
    titleRow.className = "doc-item-title-row";

    const titleSpan = document.createElement("span");
    titleSpan.className = "doc-item-title";
    titleSpan.textContent = doc.title || doc.relPath;
    titleRow.appendChild(titleSpan);

    if (isSelected) {
      const flag = document.createElement("span");
      flag.className = "doc-item-selected-flag";
      flag.textContent = "Selected";
      titleRow.appendChild(flag);
    }

    if (doc.dirty) {
      const unsyncedBadge = document.createElement("span");
      unsyncedBadge.className = "meta-badge meta-badge-unsynced";
      unsyncedBadge.textContent = "Unsynced";
      titleRow.appendChild(unsyncedBadge);
    }

    btn.appendChild(titleRow);

    const metaRow = document.createElement("span");
    metaRow.className = "doc-item-meta";

    const folderBadge = document.createElement("span");
    folderBadge.className = "meta-badge";
    folderBadge.textContent = !doc.folder || doc.folder === "/" ? "Root" : doc.folder;
    metaRow.appendChild(folderBadge);

    const fmtBadge = document.createElement("span");
    fmtBadge.className = "meta-badge";
    const fmt = normalizeFormat(doc);
    fmtBadge.textContent = fmt || "FILE";
    metaRow.appendChild(fmtBadge);

    if (doc.updated) {
      const dateSpan = document.createElement("span");
      dateSpan.textContent = doc.updated;
      metaRow.appendChild(dateSpan);
    }

    if (Array.isArray(doc.tags) && doc.tags.length > 0) {
      for (const tag of doc.tags.slice(0, 3)) {
        const tagSpan = document.createElement("span");
        tagSpan.className = "meta-badge";
        tagSpan.textContent = `#${tag}`;
        metaRow.appendChild(tagSpan);
      }
    }

    btn.appendChild(metaRow);

    if (snippet) {
      const snippetSpan = document.createElement("span");
      snippetSpan.className = "doc-item-snippet";
      snippetSpan.textContent = snippet;
      btn.appendChild(snippetSpan);
    }

    btn.addEventListener("click", () => {
      openDocument(doc.relPath, { announceOpen: true });
    });

    li.appendChild(btn);
    els.docList.appendChild(li);
  }
}

// ---- Reader & Editor Rendering ----

function resetEditPrivacyBanner() {
  els.editPrivacyAlert.hidden = true;
  els.editPrivacyList.textContent = "";
  els.editPrivacyConfirm.checked = false;
}

function exitEditMode() {
  state.isEditing = false;
  els.docEditView.hidden = true;
  els.docReadView.hidden = false;
  clearInlineError(els.editError);
  resetEditPrivacyBanner();
  if (state.currentDoc && isEditableDoc(state.currentDoc)) {
    els.editBtn.hidden = false;
  }
}

function enterEditMode() {
  if (!state.currentDoc || !isEditableDoc(state.currentDoc)) return;
  state.isEditing = true;
  clearInlineError(els.editError);
  resetEditPrivacyBanner();

  const doc = state.currentDoc;
  els.editTextarea.value = doc.body || "";
  els.docReadView.hidden = true;
  els.docEditView.hidden = false;
  els.editBtn.hidden = true;
  els.editTextarea.focus();
  announce(`Editing ${doc.title}`);
}

function clearReaderView() {
  revokeActiveObjectUrls();
  state.currentDoc = null;
  state.selectedPath = null;
  exitEditMode();

  els.readerHeading.textContent = "Select a document";
  document.title = "Reference Vault — Offline Notes & Search";
  els.docMeta.textContent = "";
  els.docMeta.hidden = true;
  els.readerActions.hidden = true;
  els.readerEmpty.hidden = false;
  els.readerContent.hidden = true;
}

async function renderDocumentView(doc) {
  revokeActiveObjectUrls();
  state.currentDoc = doc;
  state.selectedPath = doc.relPath;
  exitEditMode();

  els.readerEmpty.hidden = true;
  els.readerContent.hidden = false;
  els.readerActions.hidden = false;
  els.docMeta.hidden = false;

  const title = doc.title || getTitleFromRelPath(doc.relPath) || doc.relPath;
  els.readerHeading.textContent = title;
  document.title = `${title} | Reference Vault`;

  // Build metadata strip safely with DOM nodes
  els.docMeta.textContent = "";

  const pathBadge = document.createElement("span");
  pathBadge.className = "meta-badge";
  pathBadge.textContent = doc.relPath;
  els.docMeta.appendChild(pathBadge);

  const fmt = normalizeFormat(doc);
  const fmtBadge = document.createElement("span");
  fmtBadge.className = "meta-badge";
  fmtBadge.textContent = fmt || "FILE";
  els.docMeta.appendChild(fmtBadge);

  if (doc.dirty) {
    const dirtyBadge = document.createElement("span");
    dirtyBadge.className = "meta-badge meta-badge-unsynced";
    dirtyBadge.textContent = "Unsynced";
    els.docMeta.appendChild(dirtyBadge);
  }

  if (doc.updated) {
    const updatedSpan = document.createElement("span");
    updatedSpan.textContent = `Updated ${doc.updated}`;
    els.docMeta.appendChild(updatedSpan);
  }

  if (Array.isArray(doc.tags) && doc.tags.length > 0) {
    for (const tag of doc.tags) {
      const tagSpan = document.createElement("span");
      tagSpan.className = "meta-badge";
      tagSpan.textContent = `#${tag}`;
      els.docMeta.appendChild(tagSpan);
    }
  }

  // Reset all viewer panes
  els.docTextBody.hidden = true;
  els.docTextBody.textContent = "";
  els.docPdfView.hidden = true;
  els.docPdfFrame.src = "about:blank";
  els.pdfFrameWrap.hidden = true;
  els.pdfBlobMissingNote.hidden = true;
  els.pdfTextEmpty.hidden = true;
  els.pdfTextContent.textContent = "";
  els.pdfTextContent.hidden = false;
  els.docImageView.hidden = true;
  els.docImage.removeAttribute("src");
  els.docImage.alt = "";
  els.docImageCaption.textContent = "";

  const editable = isEditableDoc(doc);
  els.editBtn.hidden = !editable;
  els.downloadNoteBtn.hidden = !editable;
  if (editable) {
    const downloadExt = fmt === ".md" || fmt === ".markdown" ? fmt : ".txt";
    els.downloadNoteBtn.textContent = `Download ${downloadExt}`;
  }
  els.deleteDocBtn.hidden = false;

  if (editable) {
    els.docTextBody.hidden = false;
    els.docTextBody.textContent = doc.body || "";
  } else if (isPdfDoc(doc)) {
    els.docPdfView.hidden = false;
    const rawBlob = await getBlob(doc.relPath).catch(() => null);
    const pdfBlob = rawBlob instanceof Blob ? rawBlob : rawBlob?.blob || null;
    const filename = doc.relPath.split("/").pop() || `${title}.pdf`;

    if (pdfBlob) {
      const blobUrl = createTrackedObjectUrl(pdfBlob);
      els.openPdfLink.href = blobUrl;
      els.openPdfLink.hidden = false;
      els.downloadPdfLink.href = blobUrl;
      els.downloadPdfLink.download = filename;
      els.downloadPdfLink.hidden = false;
      els.pdfBlobMissingNote.hidden = true;

      els.docPdfFrame.title = `PDF preview: ${title}`;
      els.docPdfFrame.src = blobUrl;
      els.pdfFrameWrap.hidden = false;
    } else {
      els.openPdfLink.hidden = true;
      els.downloadPdfLink.hidden = true;
      els.pdfFrameWrap.hidden = true;
      els.pdfBlobMissingNote.hidden = false;
    }

    const extracted = (doc.pdfText || "").trim();
    if (extracted) {
      els.pdfTextContent.textContent = extracted;
      els.pdfTextContent.hidden = false;
      els.pdfTextEmpty.hidden = true;
    } else {
      els.pdfTextContent.textContent = "";
      els.pdfTextContent.hidden = true;
      els.pdfTextEmpty.hidden = false;
    }
  } else if (isImageDoc(doc)) {
    els.docImageView.hidden = false;
    const rawBlob = await getBlob(doc.relPath).catch(() => null);
    const imgBlob = rawBlob instanceof Blob ? rawBlob : rawBlob?.blob || null;
    const filename = doc.relPath.split("/").pop() || title;

    if (imgBlob) {
      const blobUrl = createTrackedObjectUrl(imgBlob);
      els.docImage.src = blobUrl;
      els.docImage.alt = title;
      els.docImageCaption.textContent = `${title} (${doc.relPath})`;
      els.downloadImageLink.href = blobUrl;
      els.downloadImageLink.download = filename;
      els.downloadImageLink.hidden = false;
    } else {
      els.docImage.alt = `${title} (not cached locally)`;
      els.docImageCaption.textContent = `${title} (${doc.relPath}) — image file not cached locally yet.`;
      els.downloadImageLink.hidden = true;
    }
  } else {
    els.docTextBody.hidden = false;
    els.docTextBody.textContent = doc.summary || "Preview is not available for this file format.";
  }

  renderDocumentList();
}

// ---- Vault Loading, Search & Document Operations ----

async function reloadVault({ announceResults = false, autoSelectFirst = false } = {}) {
  state.docs = await getAllDocuments();
  rebuildMetadataLists();
  runSearch({ announceResults, autoSelectFirst });
}

function runSearch({ announceResults = true, autoSelectFirst = false } = {}) {
  const q = els.searchInput.value.trim();
  const folder = els.folderFilter.value;
  const tag = els.tagFilter.value;

  state.results = searchDocuments(state.docs, q, { folder, tag, limit: 200 });
  renderDocumentList();

  if (announceResults) {
    const n = state.results.length;
    const noun = n === 1 ? "document" : "documents";
    if (q) {
      announce(`Showing ${n} ${noun} for "${q}"`);
    } else if (folder || tag) {
      announce(`Filtered to ${n} ${noun}`);
    } else {
      announce(`Showing ${n} offline ${noun}`);
    }
  }

  if (autoSelectFirst && state.results.length > 0 && !state.selectedPath) {
    const firstDoc = state.results[0].doc || state.results[0];
    openDocument(firstDoc.relPath, { announceOpen: false });
  }
}

async function openDocument(relPath, { announceOpen = true } = {}) {
  try {
    const doc = (await getDocument(relPath)) || state.docs.find((d) => d.relPath === relPath);
    if (!doc) {
      announce(`Document not found: ${relPath}`);
      return;
    }
    await renderDocumentView(doc);
    if (announceOpen) {
      announce(`Opened ${doc.title || doc.relPath}`);
    }
  } catch (err) {
    announce(`Failed to open document: ${err.message}`);
  }
}

async function saveCurrentNote(event) {
  event.preventDefault();
  if (!state.currentDoc) return;
  clearInlineError(els.editError);

  const doc = state.currentDoc;
  const newText = els.editTextarea.value;
  const findings = scanSensitive(newText, doc.relPath);
  if (findings.length > 0 && !els.editPrivacyConfirm.checked) {
    renderPrivacyFindings(els.editPrivacyList, findings);
    els.editPrivacyAlert.hidden = false;
    els.editPrivacyConfirm.focus();
    announce(
      `Privacy check flagged ${findings.length} ${findings.length === 1 ? "pattern" : "patterns"}. Review and confirm before saving.`
    );
    return;
  }

  els.saveNoteBtn.disabled = true;
  try {
    const updatedDoc = parsePlainNote(doc.relPath, newText, Date.now(), {
      driveFileId: doc.driveFileId || "",
      driveModifiedTime: doc.driveModifiedTime || "",
      dirty: true,
      source: doc.source || "local",
    });

    await putDocument(updatedDoc);
    await reloadVault({ announceResults: false });
    await renderDocumentView(updatedDoc);
    announce(`Saved ${updatedDoc.title}`);
    els.editBtn.focus();
  } catch (err) {
    showInlineError(els.editError, err.message);
    announce(`Save failed: ${err.message}`);
  } finally {
    els.saveNoteBtn.disabled = false;
  }
}

function handleDownloadCurrentNote() {
  if (!state.currentDoc || !isEditableDoc(state.currentDoc)) return;
  const doc = state.currentDoc;
  const fmt = normalizeFormat(doc);
  const ext = fmt === ".md" || fmt === ".markdown" ? fmt : ".txt";
  const content = doc.body || "";
  const filename = doc.relPath.split("/").pop() || sanitizeFilename(doc.title, ext);
  const mimeType = ext === ".txt" ? "text/plain;charset=utf-8" : "text/markdown;charset=utf-8";
  triggerFileDownload(filename, content, mimeType);
  announce(`Downloaded ${filename}`);
}

async function handleDeleteCurrentDocument() {
  if (!state.currentDoc) return;
  const doc = state.currentDoc;
  const confirmed = window.confirm(
    `Remove "${doc.title || doc.relPath}" from your local offline vault?`
  );
  if (!confirmed) return;

  try {
    await deleteDocument(doc.relPath);
    await deleteBlob(doc.relPath).catch(() => {});
    clearReaderView();
    await reloadVault({ announceResults: false, autoSelectFirst: true });
    announce(`Removed ${doc.title || doc.relPath}`);
  } catch (err) {
    announce(`Delete failed: ${err.message}`);
  }
}

// ---- Local File Import (.txt, .md, .pdf, images) ----

async function importLocalFiles(fileList, targetFolder = "/") {
  const files = Array.from(fileList || []);
  if (files.length === 0) return;

  const existingPaths = new Set(state.docs.map((d) => d.relPath));
  const folder = targetFolder || "/";
  let importedCount = 0;
  let firstImportedPath = null;

  for (const file of files) {
    const ext = normalizeFormat(file.name) || (file.type === "application/pdf" ? ".pdf" : ".txt");
    const safeName = sanitizeFilename(file.name.replace(/\.[^.]+$/, ""), ext);
    const relPath = buildUniqueRelPath(folder, safeName, existingPaths);
    existingPaths.add(relPath);

    const nowMs = file.lastModified || Date.now();
    const updated = new Date(nowMs).toISOString().slice(0, 10);

    if (TEXT_FORMATS.has(ext) || file.type.startsWith("text/")) {
      const rawText = await file.text();
      const doc = parsePlainNote(relPath, rawText, nowMs, {
        driveFileId: "",
        driveModifiedTime: "",
        dirty: true,
        source: "local",
      });
      await putDocument(doc);
      importedCount += 1;
      if (!firstImportedPath) firstImportedPath = relPath;
    } else if (ext === ".pdf" || file.type === "application/pdf") {
      const buffer = await file.arrayBuffer();
      const pdfText = await extractPdfTextFromBuffer(buffer).catch(() => "");
      const title = getTitleFromRelPath(relPath);
      const doc = {
        relPath,
        folder,
        title,
        tags: [],
        format: ".pdf",
        updated,
        summary: pdfText ? extractSummary(pdfText) : "Imported PDF document.",
        body: "",
        pdfText,
        size: file.size,
        mtimeMs: nowMs,
        driveFileId: "",
        driveModifiedTime: "",
        dirty: true,
        source: "local",
      };
      await putBlob(relPath, file);
      await putDocument(doc);
      importedCount += 1;
      if (!firstImportedPath) firstImportedPath = relPath;
    } else if (IMAGE_FORMATS.has(ext) || file.type.startsWith("image/")) {
      const title = getTitleFromRelPath(relPath);
      const doc = {
        relPath,
        folder,
        title,
        tags: [],
        format: ext || ".png",
        updated,
        summary: "Imported image reference.",
        body: "",
        pdfText: "",
        size: file.size,
        mtimeMs: nowMs,
        driveFileId: "",
        driveModifiedTime: "",
        dirty: true,
        source: "local",
      };
      await putBlob(relPath, file);
      await putDocument(doc);
      importedCount += 1;
      if (!firstImportedPath) firstImportedPath = relPath;
    }
  }

  await reloadVault({ announceResults: false });
  if (firstImportedPath) {
    await openDocument(firstImportedPath, { announceOpen: false });
  }
  const noun = importedCount === 1 ? "file" : "files";
  announce(`Imported ${importedCount} local ${noun}`);
  return importedCount;
}

// ---- Dialog 1: New Note / Import ----

function resetNewNotePrivacyBanner() {
  els.newNotePrivacyAlert.hidden = true;
  els.newNotePrivacyList.textContent = "";
  els.newNotePrivacyConfirm.checked = false;
}

function openNewNoteDialog() {
  state.lastDialogTrigger =
    document.activeElement instanceof HTMLElement ? document.activeElement : els.newNoteBtn;
  clearInlineError(els.newNoteError);
  resetNewNotePrivacyBanner();
  els.newNoteForm.reset();

  const activeFolder = els.folderFilter.value;
  if (activeFolder && state.folders.includes(activeFolder)) {
    els.newNoteFolderSelect.value = activeFolder;
  } else {
    els.newNoteFolderSelect.value = "/";
  }

  els.newNoteDialog.showModal();
  els.newNoteTitleInput.focus();
}

function closeNewNoteDialog() {
  if (els.newNoteDialog.open) {
    els.newNoteDialog.close();
  }
}

async function handleCreateNote(event) {
  event.preventDefault();
  clearInlineError(els.newNoteError);

  const title = els.newNoteTitleInput.value.trim();
  if (!title) {
    showInlineError(els.newNoteError, "Please enter a note title.");
    els.newNoteTitleInput.focus();
    return;
  }

  const folder = els.newNoteFolderSelect.value || "/";
  const bodyRaw = els.newNoteBodyInput.value || "";
  const filename = sanitizeFilename(title, ".txt");

  const findings = scanSensitive(bodyRaw, filename);
  if (findings.length > 0 && !els.newNotePrivacyConfirm.checked) {
    renderPrivacyFindings(els.newNotePrivacyList, findings);
    els.newNotePrivacyAlert.hidden = false;
    els.newNotePrivacyConfirm.focus();
    announce(
      `Privacy check flagged ${findings.length} ${findings.length === 1 ? "pattern" : "patterns"}. Review and confirm before creating note.`
    );
    return;
  }

  els.createNoteSubmitBtn.disabled = true;
  try {
    const existingPaths = new Set(state.docs.map((d) => d.relPath));
    const relPath = buildUniqueRelPath(folder, filename, existingPaths);

    const doc = parsePlainNote(relPath, bodyRaw, Date.now(), {
      driveFileId: "",
      driveModifiedTime: "",
      dirty: true,
      source: "local",
    });

    await putDocument(doc);
    closeNewNoteDialog();
    await reloadVault({ announceResults: false });
    await renderDocumentView(doc);
    announce(`Created ${doc.title}`);
  } catch (err) {
    showInlineError(els.newNoteError, err.message);
  } finally {
    els.createNoteSubmitBtn.disabled = false;
  }
}

// ---- Dialog 2: Settings & Google Drive Sync ----

function populateSettingsForm() {
  state.settings = loadSettings();
  els.googleClientIdInput.value = state.settings.googleClientId || "";
  els.vaultFolderNameInput.value = state.settings.vaultFolderName || "Reference Vault";
  els.syncIndexCheckbox.checked = state.settings.syncIndexMd !== false;
  updateConnectionStatus();
}

function openSettingsDialog() {
  state.lastDialogTrigger =
    document.activeElement instanceof HTMLElement ? document.activeElement : els.settingsBtn;
  clearInlineError(els.settingsError);
  clearInlineInfo(els.settingsFeedback);
  els.syncBlockedAlert.hidden = true;
  els.syncBlockedList.textContent = "";
  populateSettingsForm();
  updateOriginGuide();
  els.settingsDialog.showModal();
  els.googleClientIdInput.focus();
}

function closeSettingsDialog() {
  if (els.settingsDialog.open) {
    els.settingsDialog.close();
  }
}

function persistSettingsFromForm() {
  const googleClientId = els.googleClientIdInput.value.trim();
  const vaultFolderName = els.vaultFolderNameInput.value.trim() || "Reference Vault";
  const syncIndexMd = Boolean(els.syncIndexCheckbox.checked);

  const folderChanged = vaultFolderName !== (state.settings.vaultFolderName || "Reference Vault");
  const patch = {
    googleClientId,
    vaultFolderName,
    syncIndexMd,
  };
  if (folderChanged) {
    patch.vaultFolderId = "";
  }
  state.settings = saveSettings(patch) || { ...state.settings, ...patch };
  return state.settings;
}

function handleSaveSettings(event) {
  event.preventDefault();
  clearInlineError(els.settingsError);
  persistSettingsFromForm();
  showInlineInfo(els.settingsFeedback, "Settings saved locally.");
  announce("Settings saved");
}

async function handleConnectDrive() {
  clearInlineError(els.settingsError);
  clearInlineInfo(els.settingsFeedback);

  const settings = persistSettingsFromForm();
  if (!settings.googleClientId) {
    showInlineError(
      els.settingsError,
      "Enter your Google OAuth Client ID first. Expand the 5-minute setup guide below for instructions."
    );
    els.googleClientIdInput.focus();
    return;
  }

  if (navigator.onLine === false) {
    showInlineError(els.settingsError, "You are offline. Reconnect to the internet to sign in to Google Drive.");
    return;
  }

  els.connectDriveBtn.disabled = true;
  try {
    await connectGoogleDrive(settings.googleClientId);
    updateConnectionStatus();
    showInlineInfo(els.settingsFeedback, "Connected to Google Drive. Starting sync…");
    announce("Connected to Google Drive");
    await handleSyncDrive();
  } catch (err) {
    showInlineError(els.settingsError, err.message || "Could not connect to Google Drive.");
    announce(`Google Drive connection failed: ${err.message}`);
  } finally {
    els.connectDriveBtn.disabled = false;
  }
}

async function handleSyncDrive() {
  if (state.isSyncing) return;
  if (!isDriveConnected()) {
    openSettingsDialog();
    return;
  }
  if (navigator.onLine === false) {
    announce("Cannot sync while offline. Your notes remain available locally.");
    return;
  }

  clearInlineError(els.settingsError);
  clearInlineInfo(els.settingsFeedback);
  els.syncBlockedAlert.hidden = true;
  els.syncBlockedList.textContent = "";

  state.isSyncing = true;
  updateConnectionStatus();
  announce("Syncing with Google Drive…");

  try {
    const result = await syncWithGoogleDrive({
      folderName: state.settings.vaultFolderName || "Reference Vault",
      folderId: state.settings.vaultFolderId || "",
      syncIndexMd: state.settings.syncIndexMd !== false,
      onProgress: (msg) => {
        if (typeof msg === "string" && msg.trim()) {
          announce(msg);
        }
      },
    });

    const patch = { lastSyncAt: new Date().toISOString() };
    if (result?.folderId) {
      patch.vaultFolderId = result.folderId;
    }
    state.settings = saveSettings(patch) || { ...state.settings, ...patch };

    await reloadVault({ announceResults: false });
    if (state.selectedPath) {
      const refreshed = await getDocument(state.selectedPath).catch(() => null);
      if (refreshed) {
        await renderDocumentView(refreshed);
      }
    }

    const pulled = Number(result?.pulled || 0);
    const pushed = Number(result?.pushed || 0);
    const skipped = Number(result?.skipped || 0);
    const blocked = Array.isArray(result?.blockedSensitive) ? result.blockedSensitive : [];

    if (blocked.length > 0) {
      els.syncBlockedList.textContent = "";
      for (const item of blocked) {
        const li = document.createElement("li");
        const path = item.relPath || item.title || "Note";
        const count = Array.isArray(item.findings) ? item.findings.length : 1;
        li.textContent = `${path} (${count} flagged ${count === 1 ? "pattern" : "patterns"})`;
        els.syncBlockedList.appendChild(li);
      }
      els.syncBlockedAlert.hidden = false;
    }

    const summaryMsg =
      `Sync complete: ${pulled} pulled, ${pushed} pushed` +
      (skipped > 0 ? `, ${skipped} unchanged` : "") +
      (blocked.length > 0 ? `, ${blocked.length} held local by privacy check` : "") +
      ".";
    showInlineInfo(els.settingsFeedback, summaryMsg);
    announce(summaryMsg);
  } catch (err) {
    showInlineError(els.settingsError, err.message || "Google Drive sync failed.");
    announce(`Sync failed: ${err.message}`);
  } finally {
    state.isSyncing = false;
    updateConnectionStatus();
  }
}

function handleDisconnectDrive() {
  disconnectGoogleDrive();
  updateConnectionStatus();
  showInlineInfo(els.settingsFeedback, "Disconnected from Google Drive. Offline notes remain in this browser.");
  announce("Disconnected from Google Drive");
}

async function handleExportBackup() {
  clearInlineError(els.settingsError);
  try {
    const exported = await exportVaultBackup();
    const jsonText = typeof exported === "string" ? exported : JSON.stringify(exported, null, 2);
    const filename = `reference-vault-backup-${todayIsoDate()}.json`;
    triggerFileDownload(filename, jsonText, "application/json;charset=utf-8");
    showInlineInfo(els.settingsFeedback, `Exported offline backup to ${filename}.`);
    announce(`Exported offline backup to ${filename}`);
  } catch (err) {
    showInlineError(els.settingsError, err.message || "Backup export failed.");
    announce(`Backup export failed: ${err.message}`);
  }
}

async function handleImportBackup(file) {
  if (!file) return;
  clearInlineError(els.settingsError);
  try {
    const text = await file.text();
    const res = await importVaultBackup(text);
    populateSettingsForm();
    await reloadVault({ announceResults: false, autoSelectFirst: true });
    const count = Number(
      res?.importedDocuments ?? res?.imported ?? res?.documents ?? state.docs.length
    );
    showInlineInfo(els.settingsFeedback, `Imported backup (${count} documents in vault).`);
    announce(`Imported offline backup (${count} documents)`);
  } catch (err) {
    showInlineError(els.settingsError, err.message || "Backup import failed.");
    announce(`Backup import failed: ${err.message}`);
  }
}

function handleDownloadIndex() {
  const indexMd = renderIndexMarkdown(state.docs);
  triggerFileDownload("_index.md", indexMd, "text/markdown;charset=utf-8");
  showInlineInfo(els.settingsFeedback, "Downloaded _index.md.");
  announce("Downloaded _index.md");
}

function resetNotionPreview() {
  state.pendingNotionPlan = null;
  if (els.notionPreviewPanel) els.notionPreviewPanel.hidden = true;
  if (els.notionPreviewSummary) els.notionPreviewSummary.textContent = "";
  if (els.notionPreviewList) els.notionPreviewList.textContent = "";
  if (els.notionPrivacyAlert) els.notionPrivacyAlert.hidden = true;
  if (els.notionPrivacyList) els.notionPrivacyList.textContent = "";
  if (els.notionAllowSensitiveCheckbox) els.notionAllowSensitiveCheckbox.checked = false;
}

function renderNotionPreview(plan) {
  state.pendingNotionPlan = plan;
  const noteCount = plan.notes.length;
  const attCount = plan.attachments.length;
  const sensCount = plan.sensitiveNotes.length;

  els.notionPreviewSummary.textContent =
    `Dry-run preview: ${noteCount} plain-text ${noteCount === 1 ? "note" : "notes"}, ` +
    `${attCount} ${attCount === 1 ? "attachment" : "attachments"} (PDF/images)` +
    (sensCount > 0 ? `, ${sensCount} flagged by privacy check` : "") +
    ".";

  els.notionPreviewList.textContent = "";
  const sampleItems = [
    ...plan.notes.map((n) => n.destRelPath),
    ...plan.attachments.map((a) => a.destRelPath),
  ];
  const shown = sampleItems.slice(0, 8);
  for (const rel of shown) {
    const li = document.createElement("li");
    li.textContent = rel;
    els.notionPreviewList.appendChild(li);
  }
  if (sampleItems.length > shown.length) {
    const li = document.createElement("li");
    li.textContent = `…and ${sampleItems.length - shown.length} more files`;
    els.notionPreviewList.appendChild(li);
  }

  els.notionPrivacyList.textContent = "";
  els.notionAllowSensitiveCheckbox.checked = false;
  if (sensCount > 0) {
    for (const item of plan.sensitiveNotes) {
      const li = document.createElement("li");
      const first = item.sensitiveFindings[0];
      const detail = first
        ? `${first.label}: ${first.redactedExcerpt}`
        : `${item.sensitiveFindings.length} flagged pattern(s)`;
      li.textContent = `${item.destRelPath} — ${detail}`;
      els.notionPrivacyList.appendChild(li);
    }
    els.notionPrivacyAlert.hidden = false;
  } else {
    els.notionPrivacyAlert.hidden = true;
  }

  els.notionPreviewPanel.hidden = false;
  els.applyNotionImportBtn.disabled = noteCount + attCount === 0;
  els.applyNotionImportBtn.focus();
  announce(els.notionPreviewSummary.textContent);
}

async function handleNotionSource(entries) {
  clearInlineError(els.settingsError);
  clearInlineInfo(els.settingsFeedback);
  resetNotionPreview();

  if (!entries || entries.length === 0) {
    showInlineError(
      els.settingsError,
      "No supported notes (.md, .txt) or attachments (.pdf, images) were found in that Notion export."
    );
    return;
  }

  const existingPaths = new Set(state.docs.map((d) => d.relPath));
  const plan = planNotionImport(entries, existingPaths);
  if (plan.notes.length === 0 && plan.attachments.length === 0) {
    showInlineError(
      els.settingsError,
      "No supported notes or PDF/image attachments were found in that Notion export."
    );
    return;
  }
  renderNotionPreview(plan);
}

async function handleApplyNotionImport() {
  const plan = state.pendingNotionPlan;
  if (!plan) return;
  clearInlineError(els.settingsError);
  els.applyNotionImportBtn.disabled = true;
  announce("Importing Notion export into local vault…");

  try {
    const allowSensitive = Boolean(els.notionAllowSensitiveCheckbox.checked);
    const res = await applyNotionImportPlan(plan, {
      allowSensitive,
      putDocument,
      putBlob,
      extractPdfText: extractPdfTextFromBuffer,
    });
    resetNotionPreview();
    await reloadVault({ announceResults: false, autoSelectFirst: true });

    const msg =
      `Notion import complete: ${res.importedNotes} plain-text ${res.importedNotes === 1 ? "note" : "notes"}, ` +
      `${res.importedAttachments} ${res.importedAttachments === 1 ? "attachment" : "attachments"}` +
      (res.skippedSensitive > 0 ? `, ${res.skippedSensitive} sensitive skipped` : "") +
      ".";
    showInlineInfo(els.settingsFeedback, msg);
    announce(msg);
  } catch (err) {
    showInlineError(els.settingsError, err.message || "Notion import failed.");
    announce(`Notion import failed: ${err.message}`);
  } finally {
    els.applyNotionImportBtn.disabled = false;
  }
}

// ---- Service Worker Registration ----

function registerServiceWorker() {
  if (!("serviceWorker" in navigator)) return;
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("./sw.js").catch(() => {
      // Service Worker registration can fail on non-secure or restricted origins; app remains functional.
    });
  });
}

// ---- Event Wiring ----

function bindDialogHandlers(dialogEl, closeButtons, fallbackTrigger) {
  for (const btn of closeButtons) {
    btn.addEventListener("click", () => {
      if (dialogEl.open) dialogEl.close();
    });
  }

  dialogEl.addEventListener("click", (event) => {
    if (event.target === dialogEl && dialogEl.open) {
      dialogEl.close();
    }
  });

  dialogEl.addEventListener("close", () => {
    const target = state.lastDialogTrigger || fallbackTrigger;
    state.lastDialogTrigger = null;
    if (target && typeof target.focus === "function") {
      target.focus();
    }
  });
}

function bindEvents() {
  els.themeToggleBtn.addEventListener("click", toggleTheme);
  els.newNoteBtn.addEventListener("click", openNewNoteDialog);
  els.settingsBtn.addEventListener("click", openSettingsDialog);
  els.syncBtn.addEventListener("click", handleSyncDrive);

  window.addEventListener("online", () => {
    updateConnectionStatus();
    announce("Back online");
  });
  window.addEventListener("offline", () => {
    updateConnectionStatus();
    announce("Offline mode active. All cached notes remain searchable.");
  });

  // Search & filters
  els.searchForm.addEventListener("submit", (event) => {
    event.preventDefault();
    clearTimeout(state.searchTimer);
    runSearch({ announceResults: true });
  });

  els.searchInput.addEventListener("input", () => {
    clearTimeout(state.searchTimer);
    state.searchTimer = setTimeout(() => {
      runSearch({ announceResults: true });
    }, 200);
  });

  els.folderFilter.addEventListener("change", () => {
    runSearch({ announceResults: true });
  });

  els.tagFilter.addEventListener("change", () => {
    runSearch({ announceResults: true });
  });

  els.clearFiltersBtn.addEventListener("click", () => {
    els.searchInput.value = "";
    els.folderFilter.value = "";
    els.tagFilter.value = "";
    runSearch({ announceResults: true });
    els.searchInput.focus();
  });

  // Reader & editor actions
  els.editBtn.addEventListener("click", enterEditMode);
  els.downloadNoteBtn.addEventListener("click", handleDownloadCurrentNote);
  els.deleteDocBtn.addEventListener("click", handleDeleteCurrentDocument);
  els.cancelEditBtn.addEventListener("click", () => {
    exitEditMode();
    if (state.currentDoc) {
      announce(`Cancelled editing ${state.currentDoc.title}`);
    }
    els.editBtn.focus();
  });
  els.editForm.addEventListener("submit", saveCurrentNote);
  els.editTextarea.addEventListener("input", () => {
    if (!els.editPrivacyAlert.hidden) {
      els.editPrivacyConfirm.checked = false;
    }
  });

  // New Note dialog
  bindDialogHandlers(
    els.newNoteDialog,
    [els.closeNewNoteBtn, els.cancelNewNoteBtn],
    els.newNoteBtn
  );
  els.newNoteForm.addEventListener("submit", handleCreateNote);
  els.newNoteBodyInput.addEventListener("input", () => {
    if (!els.newNotePrivacyAlert.hidden) {
      els.newNotePrivacyConfirm.checked = false;
    }
  });

  els.dialogFileInput.addEventListener("change", async () => {
    const files = els.dialogFileInput.files;
    if (!files || files.length === 0) return;
    const folder = els.newNoteFolderSelect.value || "/";
    try {
      await importLocalFiles(files, folder);
      closeNewNoteDialog();
    } catch (err) {
      showInlineError(els.newNoteError, err.message || "File import failed.");
    } finally {
      els.dialogFileInput.value = "";
    }
  });

  // Settings dialog
  bindDialogHandlers(els.settingsDialog, [els.closeSettingsBtn], els.settingsBtn);
  els.settingsForm.addEventListener("submit", handleSaveSettings);
  els.connectDriveBtn.addEventListener("click", handleConnectDrive);
  els.settingsSyncBtn.addEventListener("click", handleSyncDrive);
  els.disconnectDriveBtn.addEventListener("click", handleDisconnectDrive);
  els.exportBackupBtn.addEventListener("click", handleExportBackup);
  els.downloadIndexBtn.addEventListener("click", handleDownloadIndex);

  els.importNotionZipInput.addEventListener("change", async () => {
    const file = els.importNotionZipInput.files?.[0];
    if (!file) return;
    try {
      announce("Reading Notion ZIP export…");
      const entries = await readZipEntries(await file.arrayBuffer());
      await handleNotionSource(entries);
    } catch (err) {
      resetNotionPreview();
      showInlineError(els.settingsError, err.message || "Could not read Notion ZIP archive.");
      announce(`Notion import preview failed: ${err.message}`);
    } finally {
      els.importNotionZipInput.value = "";
    }
  });

  els.importNotionFolderInput.addEventListener("change", async () => {
    const files = els.importNotionFolderInput.files;
    if (!files || files.length === 0) return;
    try {
      announce("Scanning Notion export folder…");
      const entries = await readFolderEntries(files);
      await handleNotionSource(entries);
    } catch (err) {
      resetNotionPreview();
      showInlineError(els.settingsError, err.message || "Could not read Notion folder.");
      announce(`Notion import preview failed: ${err.message}`);
    } finally {
      els.importNotionFolderInput.value = "";
    }
  });

  els.applyNotionImportBtn.addEventListener("click", handleApplyNotionImport);
  els.cancelNotionImportBtn.addEventListener("click", () => {
    resetNotionPreview();
    announce("Cancelled Notion import preview");
  });

  els.settingsImportFilesInput.addEventListener("change", async () => {
    const files = els.settingsImportFilesInput.files;
    if (!files || files.length === 0) return;
    try {
      const count = await importLocalFiles(files, els.folderFilter.value || "/");
      showInlineInfo(
        els.settingsFeedback,
        `Imported ${count} local ${count === 1 ? "file" : "files"}.`
      );
    } catch (err) {
      showInlineError(els.settingsError, err.message || "File import failed.");
    } finally {
      els.settingsImportFilesInput.value = "";
    }
  });

  els.importBackupInput.addEventListener("change", async () => {
    const file = els.importBackupInput.files?.[0];
    if (!file) return;
    try {
      await handleImportBackup(file);
    } finally {
      els.importBackupInput.value = "";
    }
  });
}

async function init() {
  initTheme();
  updateOriginGuide();
  updateConnectionStatus();
  bindEvents();
  registerServiceWorker();

  try {
    await seedStarterVaultIfEmpty();
    await reloadVault({ announceResults: true, autoSelectFirst: true });
  } catch (err) {
    announce(`Could not load offline vault: ${err.message}`);
  }
}

init();
