/* cdp-brain Offline-First PWA — Accessible UI Controller, Unified JSON Vault & Drive Sync */

import {
  DEFAULT_FOLDERS,
  cleanTitle,
  createItem,
  extractInlineTags,
  extractSummary,
  normalizeTags,
  renderIndexMarkdown,
  stripUuidTokens,
} from "./model.js";
import { scanSensitive } from "./privacy.js";
import { searchItems } from "./search.js";
import { extractPdfTextFromBuffer } from "./pdfText.js";
import {
  getAllItems,
  getItem,
  putItem,
  deleteItem,
  getBlob,
  putBlob,
  deleteBlob,
  toggleFavourite,
  moveOrRenameItem,
  toggleChecklistItem,
  addChecklistItem,
  removeChecklistItem,
  addNoteAttachment,
  removeNoteAttachment,
  cleanStoredItemTitles,
  consolidateOrphanNotionAttachments,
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
  trashDriveFileNow,
} from "./drive.js";
import {
  applyNotionImportPlan,
  planNotionImport,
  readFolderEntries,
  readZipEntries,
} from "./notionImport.js";
import { exportVaultAsZip } from "./zipExport.js";

const ROOT_DEFAULT_FOLDERS = ["/", ...DEFAULT_FOLDERS.filter((f) => f && f !== "/")];
const IMAGE_FORMATS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".svg",
  ".avif",
  ".bmp",
  ".heic",
  ".tif",
  ".tiff",
]);
const TEXT_FORMATS = new Set([".txt", ".md", ".markdown"]);
const SHARE_INBOX_CACHE = "cdp-brain-share-inbox-v1";
const SVG_NS = "http://www.w3.org/2000/svg";
const STAR_PATH_D =
  "M12 2.5l2.92 5.91 6.53.95-4.72 4.6 1.11 6.5L12 17.39 6.16 20.46l1.11-6.5-4.72-4.6 6.53-.95L12 2.5z";

const state = {
  items: [],
  results: [],
  folders: [...ROOT_DEFAULT_FOLDERS],
  tags: [],
  favouritesOnly: false,
  mobileView: "list",
  selectedId: null,
  currentItem: null,
  isEditing: false,
  isSyncing: false,
  pendingNotionPlan: null,
  lastDialogTrigger: null,
  searchTimer: null,
  activeObjectUrls: [],
  attachmentObjectUrls: [],
  attachmentRenderSeq: 0,
  settings: loadSettings(),
};

const els = {
  workspace: document.getElementById("main-content"),
  connectionPill: document.getElementById("connection-pill"),
  connectionPillText: document.getElementById("connection-pill-text"),
  syncBtn: document.getElementById("sync-btn"),
  settingsBtn: document.getElementById("settings-btn"),
  newNoteBtn: document.getElementById("new-note-btn"),
  themeToggleBtn: document.getElementById("theme-toggle-btn"),
  searchForm: document.getElementById("search-form"),
  searchInput: document.getElementById("search-input"),
  clearFiltersBtn: document.getElementById("clear-filters-btn"),
  filtersToggleBtn: document.getElementById("filters-toggle-btn"),
  filtersToggleLabel: document.getElementById("filters-toggle-label"),
  filtersDrawer: document.getElementById("filters-drawer"),
  folderFilter: document.getElementById("folder-filter"),
  tagFilter: document.getElementById("tag-filter"),
  favFilterBtn: document.getElementById("fav-filter-btn"),
  liveStatus: document.getElementById("live-status"),
  favStrip: document.getElementById("fav-strip"),
  favStripList: document.getElementById("fav-strip-list"),
  resultsHeading: document.getElementById("results-heading"),
  docCount: document.getElementById("doc-count"),
  unsyncedSummary: document.getElementById("unsynced-summary"),
  docList: document.getElementById("doc-list"),
  docListEmpty: document.getElementById("doc-list-empty"),
  backToListBtn: document.getElementById("back-to-list-btn"),
  readerHeading: document.getElementById("reader-heading"),
  docMeta: document.getElementById("doc-meta"),
  readerActions: document.getElementById("reader-actions"),
  favBtn: document.getElementById("fav-btn"),
  favBtnLabel: document.getElementById("fav-btn-label"),
  editBtn: document.getElementById("edit-btn"),
  renameMoveBtn: document.getElementById("rename-move-btn"),
  downloadNoteBtn: document.getElementById("download-note-btn"),
  downloadNoteLabel: document.getElementById("download-note-label"),
  deleteDocBtn: document.getElementById("delete-doc-btn"),
  readerEmpty: document.getElementById("reader-empty"),
  readerContent: document.getElementById("reader-content"),
  docReadView: document.getElementById("doc-read-view"),
  docTextBody: document.getElementById("doc-text-body"),
  // Interactive checklists
  docChecklistSection: document.getElementById("doc-checklist-section"),
  checklistProgressPill: document.getElementById("checklist-progress-pill"),
  checklistItems: document.getElementById("checklist-items"),
  addChecklistForm: document.getElementById("add-checklist-form"),
  addChecklistInput: document.getElementById("add-checklist-input"),
  addChecklistBtn: document.getElementById("add-checklist-btn"),
  // Inline note attachments
  docAttachmentsSection: document.getElementById("doc-attachments-section"),
  noteAttachmentsCount: document.getElementById("note-attachments-count"),
  noteAttachPrivacyAlert: document.getElementById("note-attach-privacy-alert"),
  noteAttachPrivacyList: document.getElementById("note-attach-privacy-list"),
  noteAttachmentsEmpty: document.getElementById("note-attachments-empty"),
  noteAttachmentsList: document.getElementById("note-attachments-list"),
  noteAttachInput: document.getElementById("note-attach-input"),
  // Standalone PDF / image viewers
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
  // Editor
  docEditView: document.getElementById("doc-edit-view"),
  editForm: document.getElementById("edit-form"),
  editTagsDetails: document.getElementById("edit-tags-details"),
  editTagsInput: document.getElementById("edit-tags-input"),
  editTextarea: document.getElementById("edit-textarea"),
  editPrivacyAlert: document.getElementById("edit-privacy-alert"),
  editPrivacyList: document.getElementById("edit-privacy-list"),
  editPrivacyConfirm: document.getElementById("edit-privacy-confirm"),
  editError: document.getElementById("edit-error"),
  saveNoteBtn: document.getElementById("save-note-btn"),
  cancelEditBtn: document.getElementById("cancel-edit-btn"),
  // Sticky mobile bottom bar
  mobileBottomBar: document.getElementById("mobile-bottom-bar"),
  mobAllBtn: document.getElementById("mob-all-btn"),
  mobFavBtn: document.getElementById("mob-fav-btn"),
  mobNewBtn: document.getElementById("mob-new-btn"),
  mobSyncBtn: document.getElementById("mob-sync-btn"),
  // New Note dialog
  newNoteDialog: document.getElementById("new-note-dialog"),
  closeNewNoteBtn: document.getElementById("close-new-note-btn"),
  cancelNewNoteBtn: document.getElementById("cancel-new-note-btn"),
  newNoteForm: document.getElementById("new-note-form"),
  newNoteTitleInput: document.getElementById("new-note-title-input"),
  newNoteOrgDetails: document.getElementById("new-note-org-details"),
  newNoteOrgSummary: document.getElementById("new-note-org-summary"),
  newNoteFolderSelect: document.getElementById("new-note-folder-select"),
  newNoteNewFolderInput: document.getElementById("new-note-new-folder-input"),
  newNoteTagsInput: document.getElementById("new-note-tags-input"),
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
  settingsError: document.getElementById("settings-error"),
  settingsFeedback: document.getElementById("settings-feedback"),
  syncBlockedAlert: document.getElementById("sync-blocked-alert"),
  syncBlockedList: document.getElementById("sync-blocked-list"),
  connectDriveBtn: document.getElementById("connect-drive-btn"),
  settingsSyncBtn: document.getElementById("settings-sync-btn"),
  forceSyncBtn: document.getElementById("force-sync-btn"),
  disconnectDriveBtn: document.getElementById("disconnect-drive-btn"),
  originDisplay: document.getElementById("origin-display"),
  pagesOriginNote: document.getElementById("pages-origin-note"),
  settingsImportFilesInput: document.getElementById("settings-import-files-input"),
  exportZipBtn: document.getElementById("export-zip-btn"),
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
  // Move / Rename dialog
  moveNoteDialog: document.getElementById("move-note-dialog"),
  closeMoveNoteBtn: document.getElementById("close-move-note-btn"),
  cancelMoveNoteBtn: document.getElementById("cancel-move-note-btn"),
  moveNoteForm: document.getElementById("move-note-form"),
  moveNoteCurrentPath: document.getElementById("move-note-current-path"),
  moveNoteTitleInput: document.getElementById("move-note-title-input"),
  moveNoteFolderSelect: document.getElementById("move-note-folder-select"),
  moveNoteNewFolderInput: document.getElementById("move-note-new-folder-input"),
  moveNoteTagsInput: document.getElementById("move-note-tags-input"),
  moveNoteError: document.getElementById("move-note-error"),
  saveMoveNoteBtn: document.getElementById("save-move-note-btn"),
  // Delete dialog
  deleteDocDialog: document.getElementById("delete-doc-dialog"),
  closeDeleteDocBtn: document.getElementById("close-delete-doc-btn"),
  cancelDeleteDocBtn: document.getElementById("cancel-delete-doc-btn"),
  deleteDocForm: document.getElementById("delete-doc-form"),
  deleteDocSummary: document.getElementById("delete-doc-summary"),
  deleteDriveTrashWrap: document.getElementById("delete-drive-trash-wrap"),
  deleteDriveTrashCheckbox: document.getElementById("delete-drive-trash-checkbox"),
  deleteDocError: document.getElementById("delete-doc-error"),
  confirmDeleteDocBtn: document.getElementById("confirm-delete-doc-btn"),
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

function formatShortDate(isoString) {
  const raw = String(isoString || "").trim();
  if (!raw) return "";
  return raw.length >= 10 ? raw.slice(0, 10) : raw;
}

const SHORT_MONTHS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
];

function formatFriendlyDate(isoString) {
  const raw = String(isoString || "").trim();
  if (!raw) return "";
  const match = raw.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!match) return formatShortDate(raw);
  const year = Number(match[1]);
  const monthIdx = Number(match[2]) - 1;
  const day = Number(match[3]);
  const monthName = SHORT_MONTHS[monthIdx];
  if (!monthName || !day) return formatShortDate(raw);
  const currentYear = new Date().getFullYear();
  return year === currentYear ? `${day} ${monthName}` : `${day} ${monthName} ${year}`;
}

function getFileExtension(name) {
  const raw = String(name || "");
  const idx = raw.lastIndexOf(".");
  return idx >= 0 ? raw.slice(idx).toLowerCase() : "";
}

function titleFromFilename(name, fallbackText = "") {
  const base = String(name || "").split("/").pop() || "";
  const withoutExt = base.replace(/\.[^.]+$/, "");
  const withoutUuid = stripUuidTokens(withoutExt);
  const spaced = withoutUuid.replace(/[_-]+/g, " ").replace(/\s+/g, " ").trim();
  return cleanTitle(spaced, fallbackText);
}

function isNoteItem(item) {
  return !item?.kind || item.kind === "note";
}

function isPdfItem(item) {
  return item?.kind === "pdf";
}

function isImageItem(item) {
  return item?.kind === "image";
}

function getItemKindLabel(item) {
  if (isPdfItem(item)) return "PDF";
  if (isImageItem(item)) return "Image";
  return "Note";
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

function normalizeCustomFolderPath(raw) {
  const trimmed = String(raw || "")
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .replace(/\\/g, "/")
    .trim();
  if (!trimmed || trimmed === "/") {
    return "";
  }
  const segments = trimmed
    .replace(/^\/+|\/+$/g, "")
    .split("/")
    .map((seg) => seg.trim());
  const clean = [];
  for (const seg of segments) {
    if (!seg || seg === "." || seg === ".." || seg.startsWith(".")) {
      throw new Error("Folder name cannot contain empty, hidden, or '..' segments.");
    }
    if (/[:*?"<>|]/.test(seg)) {
      throw new Error('Folder name cannot contain : * ? " < > | characters.');
    }
    clean.push(seg);
  }
  return clean.join("/");
}

function rememberCustomFolder(folder) {
  if (!folder || folder === "/") return;
  const current = Array.isArray(state.settings?.customFolders)
    ? state.settings.customFolders
    : [];
  const nextSet = new Set(current);
  if (!ROOT_DEFAULT_FOLDERS.includes(folder)) {
    nextSet.add(folder);
  }
  const customFolders = Array.from(nextSet).sort((a, b) => a.localeCompare(b));
  state.settings = saveSettings({ customFolders }) || { ...state.settings, customFolders };
}

function mergeTags(explicitRaw, bodyText = "") {
  const explicit = normalizeTags(explicitRaw);
  const inline = extractInlineTags(bodyText);
  return normalizeTags([...explicit, ...inline]);
}

function isMobileViewport() {
  return window.matchMedia("(max-width: 899px)").matches;
}

function getScrollBehavior() {
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth";
}

function formatFileSize(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n <= 0) return "";
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

function isImageAttachment(att) {
  const mime = String(att?.mimeType || "").toLowerCase();
  if (mime.startsWith("image/")) return true;
  return IMAGE_FORMATS.has(getFileExtension(att?.fileName || ""));
}

function isPdfAttachment(att) {
  const mime = String(att?.mimeType || "").toLowerCase();
  if (mime === "application/pdf") return true;
  return getFileExtension(att?.fileName || "") === ".pdf";
}

function formatNoteForTxtDownload(item) {
  const parts = [];
  const body = String(item?.body || "");
  if (body) parts.push(body);

  const checklist = Array.isArray(item?.checklist) ? item.checklist : [];
  if (checklist.length > 0) {
    const lines = checklist.map((entry) => `${entry.done ? "[x]" : "[ ]"} ${entry.text || ""}`);
    parts.push(lines.join("\n"));
  }

  const tags = Array.isArray(item?.tags) ? item.tags : [];
  if (tags.length > 0) {
    const inlineLower = new Set(extractInlineTags(body).map((t) => t.toLowerCase()));
    const missing = tags.filter((t) => t && !inlineLower.has(t.toLowerCase()));
    if (missing.length > 0) {
      parts.push(missing.map((t) => `#${t}`).join(" "));
    }
  }

  return parts.join("\n\n");
}

function createStarSvg(size = 13, filled = true) {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("class", "star-icon");
  svg.setAttribute("width", String(size));
  svg.setAttribute("height", String(size));
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("focusable", "false");
  const path = document.createElementNS(SVG_NS, "path");
  path.setAttribute("d", STAR_PATH_D);
  path.setAttribute("fill", filled ? "currentColor" : "none");
  path.setAttribute("stroke", "currentColor");
  path.setAttribute("stroke-width", "2");
  path.setAttribute("stroke-linejoin", "round");
  svg.appendChild(path);
  return svg;
}

function createFavouriteBadge() {
  const badge = document.createElement("span");
  badge.className = "meta-badge meta-badge-fav";
  badge.appendChild(createStarSvg(13, true));
  badge.appendChild(document.createTextNode("Favourite"));
  return badge;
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

function revokeAttachmentObjectUrls() {
  while (state.attachmentObjectUrls.length > 0) {
    const url = state.attachmentObjectUrls.pop();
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

function createAttachmentObjectUrl(blob) {
  const url = URL.createObjectURL(blob);
  state.attachmentObjectUrls.push(url);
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

// ---- Mobile View State (< 900px List <-> Detail) ----

function syncMobileNavState() {
  if (!els.mobAllBtn) return;
  if (!state.favouritesOnly && state.mobileView === "list") {
    els.mobAllBtn.setAttribute("aria-current", "page");
  } else {
    els.mobAllBtn.removeAttribute("aria-current");
  }
}

function setMobileView(view) {
  const next = view === "detail" ? "detail" : "list";
  state.mobileView = next;
  document.body.dataset.mobileView = next;
  if (els.workspace) {
    els.workspace.dataset.mobileView = next;
  }
  syncMobileNavState();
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
    els.connectionPillText.textContent = "Offline";
    els.connectionPill.title = connected
      ? "Offline — Google Drive sync paused"
      : "Offline — Local vault active";
  } else if (connected && state.isSyncing) {
    els.connectionPill.classList.add("status-pill-connected");
    els.connectionPillText.textContent = "Syncing…";
    els.connectionPill.title = "Syncing with Google Drive";
  } else if (connected) {
    els.connectionPill.classList.add("status-pill-connected");
    els.connectionPillText.textContent = "Synced";
    els.connectionPill.title = "Online — Google Drive connected";
  } else {
    els.connectionPill.classList.add("status-pill-local");
    els.connectionPillText.textContent = "Local";
    els.connectionPill.title = "Online — Local offline vault";
  }

  els.syncBtn.hidden = !connected;
  els.syncBtn.disabled = !online || state.isSyncing;
  if (els.mobSyncBtn) {
    els.mobSyncBtn.disabled = state.isSyncing;
  }

  // Sync Settings dialog Drive state
  els.connectDriveBtn.hidden = connected;
  els.settingsSyncBtn.hidden = !connected;
  els.forceSyncBtn.hidden = !connected;
  els.disconnectDriveBtn.hidden = !connected;
  els.settingsSyncBtn.disabled = !online || state.isSyncing;
  els.forceSyncBtn.disabled = !online || state.isSyncing;

  if (connected) {
    els.driveStatusText.textContent = online
      ? "Connected to Google Drive. Syncs one cdp-brain.json file plus original PDFs/images in cdp-brain/attachments/."
      : "Connected to Google Drive (currently offline). Changes are queued locally until you reconnect.";
  } else {
    els.driveStatusText.textContent =
      "Not connected. Syncs one cdp-brain.json file plus original PDFs/images in cdp-brain/attachments/ on your Google Drive.";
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

// ---- Filters, Folders, Tags & Favourites ----

function setFiltersDrawerOpen(open) {
  if (!els.filtersDrawer || !els.filtersToggleBtn) return;
  const isOpen = Boolean(open);
  els.filtersDrawer.hidden = !isOpen;
  els.filtersToggleBtn.setAttribute("aria-expanded", isOpen ? "true" : "false");
}

function syncFilterControls() {
  const q = els.searchInput ? els.searchInput.value.trim() : "";
  const folder = els.folderFilter ? els.folderFilter.value : "";
  const tag = els.tagFilter ? els.tagFilter.value : "";
  const hasAnyActive = Boolean(q || folder || tag || state.favouritesOnly);

  if (els.clearFiltersBtn) {
    els.clearFiltersBtn.hidden = !hasAnyActive;
  }

  let drawerFilterCount = 0;
  if (folder) drawerFilterCount += 1;
  if (tag) drawerFilterCount += 1;
  if (!isMobileViewport() && state.favouritesOnly) drawerFilterCount += 1;

  if (els.filtersToggleLabel) {
    els.filtersToggleLabel.textContent =
      drawerFilterCount > 0 ? `Filters (${drawerFilterCount})` : "Filters";
  }
  if (els.filtersToggleBtn) {
    els.filtersToggleBtn.dataset.active = drawerFilterCount > 0 ? "true" : "false";
  }
}

function syncFavFilterButton() {
  const pressed = state.favouritesOnly ? "true" : "false";
  if (els.favFilterBtn) {
    els.favFilterBtn.setAttribute("aria-pressed", pressed);
  }
  if (els.mobFavBtn) {
    els.mobFavBtn.setAttribute("aria-pressed", pressed);
  }
  syncMobileNavState();
  syncFilterControls();
}

function syncFavButton(item) {
  if (!els.favBtn || !els.favBtnLabel) return;
  const isFav = Boolean(item?.favourite);
  els.favBtn.setAttribute("aria-pressed", isFav ? "true" : "false");
  els.favBtnLabel.textContent = isFav ? "Favourited" : "Favourite";
}

function renderFavStrip() {
  if (!els.favStrip || !els.favStripList) return;
  const favItems = state.items
    .filter((item) => Boolean(item.favourite))
    .sort((a, b) => String(a.title || "").localeCompare(String(b.title || "")));

  els.favStripList.textContent = "";
  if (favItems.length === 0) {
    els.favStrip.hidden = true;
    return;
  }

  els.favStrip.hidden = false;
  for (const item of favItems) {
    const chip = document.createElement("button");
    chip.type = "button";
    chip.className = "fav-chip";
    chip.dataset.id = item.id;
    if (state.selectedId === item.id) {
      chip.setAttribute("aria-current", "true");
    }
    chip.appendChild(createStarSvg(15, true));
    const titleSpan = document.createElement("span");
    titleSpan.className = "fav-chip-title";
    titleSpan.textContent = item.title || item.attachment?.fileName || "Untitled";
    chip.appendChild(titleSpan);
    chip.addEventListener("click", () => {
      openItem(item.id, { announceOpen: true, openDetailOnMobile: true });
    });
    els.favStripList.appendChild(chip);
  }
}

function rebuildMetadataLists() {
  const folderSet = new Set(ROOT_DEFAULT_FOLDERS);
  const tagSet = new Set();

  if (Array.isArray(state.settings?.customFolders)) {
    for (const customFolder of state.settings.customFolders) {
      if (typeof customFolder === "string" && customFolder.trim()) {
        folderSet.add(customFolder.trim());
      }
    }
  }

  for (const item of state.items) {
    const folder = item.folder || "/";
    folderSet.add(folder);
    if (Array.isArray(item.tags)) {
      for (const tag of item.tags) {
        if (tag) tagSet.add(tag);
      }
    }
  }

  const nonRootFolders = Array.from(folderSet)
    .filter((f) => f !== "/")
    .sort((a, b) => a.localeCompare(b));
  state.folders = ["/", ...nonRootFolders];
  state.tags = Array.from(tagSet).sort((a, b) => a.localeCompare(b));

  const dirtyCount = state.items.filter((i) => i.dirty).length;
  if (els.unsyncedSummary) {
    if (dirtyCount > 0 && isDriveConnected()) {
      els.unsyncedSummary.textContent = `${dirtyCount} unsynced`;
      els.unsyncedSummary.hidden = false;
    } else {
      els.unsyncedSummary.textContent = "";
      els.unsyncedSummary.hidden = true;
    }
  }

  populateFilterSelects();
  renderFavStrip();
  syncFilterControls();
}

function populateFolderSelect(selectEl) {
  if (!selectEl) return;
  const prevValue = selectEl.value;
  selectEl.textContent = "";
  for (const folder of state.folders) {
    const opt = document.createElement("option");
    opt.value = folder;
    opt.textContent = folder === "/" ? "Vault root (/)" : folder;
    selectEl.appendChild(opt);
  }
  if (state.folders.includes(prevValue)) {
    selectEl.value = prevValue;
  }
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

  populateFolderSelect(els.newNoteFolderSelect);
  populateFolderSelect(els.moveNoteFolderSelect);
}

// ---- Document List Rendering ----

function renderDocumentList() {
  els.docList.textContent = "";
  els.docCount.textContent = String(state.results.length);
  els.docListEmpty.hidden = state.results.length > 0;

  for (const hit of state.results) {
    const item = hit.item || hit;
    const snippet = hit.snippet || item.summary || "";
    const li = document.createElement("li");
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "doc-item-btn";
    btn.dataset.id = item.id;

    const isSelected = state.selectedId === item.id;
    if (isSelected) {
      btn.setAttribute("aria-current", "true");
    }

    const titleRow = document.createElement("span");
    titleRow.className = "doc-item-title-row";

    const titleSpan = document.createElement("span");
    titleSpan.className = "doc-item-title";
    titleSpan.textContent = item.title || item.attachment?.fileName || "Untitled";
    titleRow.appendChild(titleSpan);

    if (item.favourite) {
      const indicators = document.createElement("span");
      indicators.className = "doc-item-indicators";
      const favStar = document.createElement("span");
      favStar.className = "doc-item-fav-star";
      favStar.appendChild(createStarSvg(14, true));
      const srFav = document.createElement("span");
      srFav.className = "sr-only";
      srFav.textContent = "Favourite";
      favStar.appendChild(srFav);
      indicators.appendChild(favStar);
      titleRow.appendChild(indicators);
    }

    btn.appendChild(titleRow);

    if (snippet) {
      const snippetSpan = document.createElement("span");
      snippetSpan.className = "doc-item-snippet";
      snippetSpan.textContent = snippet;
      btn.appendChild(snippetSpan);
    }

    const metaParts = [];
    if (item.folder && item.folder !== "/") {
      metaParts.push(item.folder);
    } else {
      metaParts.push("Notes");
    }
    if (!isNoteItem(item)) {
      metaParts.push(getItemKindLabel(item));
    }
    if (Array.isArray(item.checklist) && item.checklist.length > 0) {
      const doneCount = item.checklist.filter((c) => c.done).length;
      metaParts.push(`${doneCount}/${item.checklist.length} done`);
    }
    if (Array.isArray(item.attachments) && item.attachments.length > 0) {
      const n = item.attachments.length;
      metaParts.push(`${n} ${n === 1 ? "file" : "files"}`);
    }
    const friendlyDate = formatFriendlyDate(item.updatedAt);
    if (friendlyDate) {
      metaParts.push(friendlyDate);
    }

    const metaRow = document.createElement("span");
    metaRow.className = "doc-item-meta";
    metaRow.textContent = metaParts.join(" · ");

    if (item.dirty && isDriveConnected()) {
      const unsyncedSpan = document.createElement("span");
      unsyncedSpan.className = "doc-item-meta-unsynced";
      unsyncedSpan.textContent = "· Unsynced";
      metaRow.appendChild(document.createTextNode(" "));
      metaRow.appendChild(unsyncedSpan);
    }

    btn.appendChild(metaRow);

    btn.addEventListener("click", () => {
      openItem(item.id, { announceOpen: true, openDetailOnMobile: true });
    });

    li.appendChild(btn);
    els.docList.appendChild(li);
  }
}

// ---- Interactive Checklists inside Notes ----

function renderChecklist(item) {
  if (!els.docChecklistSection) return;
  if (!isNoteItem(item)) {
    els.docChecklistSection.hidden = true;
    els.checklistItems.textContent = "";
    els.checklistProgressPill.hidden = true;
    return;
  }

  els.docChecklistSection.hidden = false;
  const list = Array.isArray(item.checklist) ? item.checklist : [];
  const total = list.length;
  const doneCount = list.filter((c) => Boolean(c.done)).length;

  if (total > 0) {
    els.checklistProgressPill.textContent = `${doneCount} of ${total} done`;
    els.checklistProgressPill.hidden = false;
  } else {
    els.checklistProgressPill.textContent = "";
    els.checklistProgressPill.hidden = true;
  }

  els.checklistItems.textContent = "";
  list.forEach((entry, idx) => {
    const li = document.createElement("li");
    li.className = entry.done ? "checklist-row is-done" : "checklist-row";

    const label = document.createElement("label");
    label.className = "checklist-item-label";

    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    checkbox.className = "checklist-checkbox";
    checkbox.checked = Boolean(entry.done);
    checkbox.dataset.checkId = entry.id;
    checkbox.addEventListener("change", () => {
      handleToggleChecklist(item.id, entry.id, entry.text);
    });

    const textSpan = document.createElement("span");
    textSpan.className = "checklist-item-text";
    textSpan.textContent = entry.text;

    label.appendChild(checkbox);
    label.appendChild(textSpan);

    const removeBtn = document.createElement("button");
    removeBtn.type = "button";
    removeBtn.className = "btn btn-ghost btn-checklist-remove";
    removeBtn.setAttribute("aria-label", `Remove ${entry.text}`);
    removeBtn.textContent = "Remove";
    removeBtn.addEventListener("click", () => {
      handleRemoveChecklist(item.id, entry.id, entry.text, idx);
    });

    li.appendChild(label);
    li.appendChild(removeBtn);
    els.checklistItems.appendChild(li);
  });
}

async function handleToggleChecklist(itemId, checkId, entryText) {
  try {
    const updated = await toggleChecklistItem(itemId, checkId);
    if (!updated) return;
    state.currentItem = updated;
    await reloadVault({ announceResults: false });
    renderReaderMeta(updated);
    renderChecklist(updated);

    const checkboxes = els.checklistItems.querySelectorAll("input.checklist-checkbox");
    for (const cb of checkboxes) {
      if (cb.dataset.checkId === checkId) {
        cb.focus();
        break;
      }
    }

    const list = Array.isArray(updated.checklist) ? updated.checklist : [];
    const toggled = list.find((c) => c.id === checkId);
    const doneCount = list.filter((c) => c.done).length;
    const statusWord = toggled?.done ? "done" : "not done";
    announce(`Marked "${entryText}" ${statusWord} (${doneCount} of ${list.length} done)`);
  } catch (err) {
    announce(`Could not update checklist item: ${err.message}`);
  }
}

async function handleAddChecklist(event) {
  event.preventDefault();
  if (!state.currentItem || !isNoteItem(state.currentItem)) return;
  const text = els.addChecklistInput.value.trim();
  if (!text) {
    els.addChecklistInput.focus();
    announce("Enter text for the checklist item.");
    return;
  }

  els.addChecklistBtn.disabled = true;
  try {
    const updated = await addChecklistItem(state.currentItem.id, text);
    if (!updated) return;
    els.addChecklistInput.value = "";
    state.currentItem = updated;
    await reloadVault({ announceResults: false });
    renderReaderMeta(updated);
    renderChecklist(updated);
    els.addChecklistInput.focus();

    const list = Array.isArray(updated.checklist) ? updated.checklist : [];
    const doneCount = list.filter((c) => c.done).length;
    announce(`Added checklist item "${text}" (${doneCount} of ${list.length} done)`);
  } catch (err) {
    announce(`Could not add checklist item: ${err.message}`);
  } finally {
    els.addChecklistBtn.disabled = false;
  }
}

async function handleRemoveChecklist(itemId, checkId, entryText, removedIndex) {
  try {
    const updated = await removeChecklistItem(itemId, checkId);
    if (!updated) return;
    state.currentItem = updated;
    await reloadVault({ announceResults: false });
    renderReaderMeta(updated);
    renderChecklist(updated);

    const remaining = els.checklistItems.querySelectorAll("input.checklist-checkbox");
    if (remaining.length > 0) {
      const nextIdx = Math.min(removedIndex, remaining.length - 1);
      remaining[nextIdx].focus();
    } else {
      els.addChecklistInput.focus();
    }

    announce(`Removed checklist item "${entryText}"`);
  } catch (err) {
    announce(`Could not remove checklist item: ${err.message}`);
  }
}

// ---- Inline Note Attachments (PDFs & Photos inside Notes) ----

function resetNoteAttachPrivacyBanner() {
  if (!els.noteAttachPrivacyAlert) return;
  els.noteAttachPrivacyAlert.hidden = true;
  els.noteAttachPrivacyList.textContent = "";
}

async function renderNoteAttachments(item) {
  if (!els.docAttachmentsSection) return;
  const seq = ++state.attachmentRenderSeq;
  revokeAttachmentObjectUrls();

  if (!isNoteItem(item)) {
    els.docAttachmentsSection.hidden = true;
    els.noteAttachmentsList.textContent = "";
    els.noteAttachmentsCount.hidden = true;
    els.noteAttachmentsEmpty.hidden = true;
    resetNoteAttachPrivacyBanner();
    return;
  }

  els.docAttachmentsSection.hidden = false;
  const attachments = Array.isArray(item.attachments) ? item.attachments : [];
  if (attachments.length > 0) {
    els.noteAttachmentsCount.textContent =
      `${attachments.length} ${attachments.length === 1 ? "file" : "files"}`;
    els.noteAttachmentsCount.hidden = false;
    els.noteAttachmentsEmpty.hidden = true;
  } else {
    els.noteAttachmentsCount.textContent = "";
    els.noteAttachmentsCount.hidden = true;
    els.noteAttachmentsEmpty.hidden = false;
  }

  els.noteAttachmentsList.textContent = "";
  if (attachments.length === 0) return;

  const loaded = await Promise.all(
    attachments.map(async (att) => {
      const rawBlob = await getBlob(att.id).catch(() => null);
      const blob = rawBlob instanceof Blob ? rawBlob : rawBlob?.blob || null;
      return { att, blob };
    })
  );

  // Abort if user switched notes while loading blobs
  if (seq !== state.attachmentRenderSeq || state.currentItem?.id !== item.id) {
    return;
  }

  for (const { att, blob } of loaded) {
    const fileName = att.fileName || "Attachment";
    const li = document.createElement("li");
    li.className = "note-attachment-card";

    const topRow = document.createElement("div");
    topRow.className = "note-attachment-top";

    const blobUrl = blob ? createAttachmentObjectUrl(blob) : "";
    const isImg = isImageAttachment(att);
    const isPdf = isPdfAttachment(att);

    if (isImg && blobUrl) {
      const previewLink = document.createElement("a");
      previewLink.className = "note-attachment-preview-link";
      previewLink.href = blobUrl;
      previewLink.target = "_blank";
      previewLink.rel = "noopener noreferrer";
      previewLink.setAttribute("aria-label", `View full-size image ${fileName}`);

      const previewImg = document.createElement("img");
      previewImg.className = "note-attachment-preview";
      previewImg.src = blobUrl;
      previewImg.alt = fileName;
      previewImg.loading = "lazy";
      previewLink.appendChild(previewImg);
      li.appendChild(previewLink);
    }

    const info = document.createElement("div");
    info.className = "note-attachment-info";

    const nameEl = document.createElement("div");
    nameEl.className = "note-attachment-name";
    nameEl.textContent = fileName;
    info.appendChild(nameEl);

    const meta = document.createElement("div");
    meta.className = "note-attachment-meta";

    const typeBadge = document.createElement("span");
    typeBadge.className = "meta-badge";
    typeBadge.textContent = isPdf ? "PDF" : isImg ? "Image" : "File";
    meta.appendChild(typeBadge);

    const sizeStr = formatFileSize(att.size || blob?.size || 0);
    if (sizeStr) {
      const sizeSpan = document.createElement("span");
      sizeSpan.textContent = sizeStr;
      meta.appendChild(sizeSpan);
    }

    if (!blob) {
      const missingSpan = document.createElement("span");
      missingSpan.textContent = "Not cached locally — sync to download";
      meta.appendChild(missingSpan);
    }

    info.appendChild(meta);
    topRow.appendChild(info);
    li.appendChild(topRow);

    const actions = document.createElement("div");
    actions.className = "note-attachment-actions";

    if (blobUrl) {
      const openLink = document.createElement("a");
      openLink.className = "btn btn-secondary";
      openLink.href = blobUrl;
      openLink.target = "_blank";
      openLink.rel = "noopener noreferrer";
      openLink.setAttribute("aria-label", `Open ${fileName}`);
      openLink.textContent = "Open";
      actions.appendChild(openLink);

      const dlLink = document.createElement("a");
      dlLink.className = "btn btn-secondary";
      dlLink.href = blobUrl;
      dlLink.download = fileName;
      dlLink.setAttribute("aria-label", `Download ${fileName}`);
      dlLink.textContent = "Download";
      actions.appendChild(dlLink);
    }

    const removeBtn = document.createElement("button");
    removeBtn.type = "button";
    removeBtn.className = "btn btn-ghost";
    removeBtn.setAttribute("aria-label", `Remove ${fileName}`);
    removeBtn.textContent = "Remove";
    removeBtn.addEventListener("click", () => {
      handleRemoveNoteAttachment(item.id, att);
    });
    actions.appendChild(removeBtn);

    li.appendChild(actions);

    const extracted = String(att.extractedText || "").trim();
    if (isPdf && extracted) {
      const details = document.createElement("details");
      details.className = "attachment-text-details";

      const summary = document.createElement("summary");
      summary.className = "attachment-text-summary";
      summary.textContent = `Extracted text preview (${fileName})`;

      const textBody = document.createElement("div");
      textBody.className = "plain-text-view attachment-text-body";
      textBody.textContent = extracted;

      details.appendChild(summary);
      details.appendChild(textBody);
      li.appendChild(details);
    }

    els.noteAttachmentsList.appendChild(li);
  }
}

async function handleAttachFilesToNote(fileList) {
  const files = Array.from(fileList || []);
  if (files.length === 0 || !state.currentItem || !isNoteItem(state.currentItem)) return;

  const itemId = state.currentItem.id;
  const itemTitle = state.currentItem.title || "note";
  resetNoteAttachPrivacyBanner();

  let attachedCount = 0;
  let latestItem = state.currentItem;
  const allFindings = [];

  try {
    for (const file of files) {
      const ext = getFileExtension(file.name);
      const isPdf = ext === ".pdf" || file.type === "application/pdf";
      const isImg = IMAGE_FORMATS.has(ext) || file.type.startsWith("image/");
      if (!isPdf && !isImg) continue;

      let extractedText = "";
      if (isPdf) {
        const buffer = await file.arrayBuffer();
        extractedText = await extractPdfTextFromBuffer(buffer).catch(() => "");
      }

      const findings = scanSensitive(extractedText, file.name);
      if (findings.length > 0) {
        allFindings.push(...findings);
      }

      const res = await addNoteAttachment(
        itemId,
        {
          fileName: file.name || (isPdf ? "attachment.pdf" : "photo.png"),
          mimeType: file.type || (isPdf ? "application/pdf" : "image/png"),
          size: Number(file.size || 0),
          extractedText,
        },
        file
      );
      if (res?.item) {
        latestItem = res.item;
        attachedCount += 1;
      }
    }

    if (attachedCount > 0) {
      state.currentItem = latestItem;
      await reloadVault({ announceResults: false });
      renderReaderMeta(latestItem);
      await renderNoteAttachments(latestItem);

      if (allFindings.length > 0) {
        renderPrivacyFindings(els.noteAttachPrivacyList, allFindings);
        els.noteAttachPrivacyAlert.hidden = false;
      }

      const noun = attachedCount === 1 ? "file" : "files";
      const warnSuffix =
        allFindings.length > 0
          ? " — privacy check flagged potential patterns (Drive sync will skip until reviewed)"
          : "";
      announce(`Attached ${attachedCount} ${noun} to ${itemTitle}${warnSuffix}`);
    } else {
      announce("Choose PDF or image files to attach to this note.");
    }
  } catch (err) {
    announce(`Could not attach file: ${err.message}`);
  }
}

async function handleRemoveNoteAttachment(itemId, att) {
  const fileName = att?.fileName || "attachment";
  try {
    if (att?.driveFileId && isDriveConnected() && navigator.onLine !== false) {
      await trashDriveFileNow(att.driveFileId).catch(() => false);
    }
    const updated = await removeNoteAttachment(itemId, att.id, { recordTombstone: true });
    if (!updated) return;
    state.currentItem = updated;
    await reloadVault({ announceResults: false });
    renderReaderMeta(updated);
    await renderNoteAttachments(updated);
    announce(`Removed attachment ${fileName}`);
  } catch (err) {
    announce(`Could not remove attachment: ${err.message}`);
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
  if (state.currentItem) {
    els.favBtn.hidden = false;
    els.renameMoveBtn.hidden = false;
    if (isNoteItem(state.currentItem)) {
      els.editBtn.hidden = false;
    }
  }
}

function enterEditMode() {
  if (!state.currentItem || !isNoteItem(state.currentItem)) return;
  state.isEditing = true;
  clearInlineError(els.editError);
  resetEditPrivacyBanner();

  const item = state.currentItem;
  els.editTagsInput.value = Array.isArray(item.tags) ? item.tags.join(", ") : "";
  if (els.editTagsDetails) {
    els.editTagsDetails.open = false;
  }
  els.editTextarea.value = item.body || "";
  els.docReadView.hidden = true;
  els.docEditView.hidden = false;
  els.favBtn.hidden = true;
  els.editBtn.hidden = true;
  els.renameMoveBtn.hidden = true;
  els.editTextarea.focus();
  announce(`Editing ${item.title}`);
}

function clearReaderView() {
  revokeActiveObjectUrls();
  revokeAttachmentObjectUrls();
  state.currentItem = null;
  state.selectedId = null;
  exitEditMode();

  els.readerHeading.textContent = "Select a note";
  document.title = "cdp-brain — Offline Notes & Search";
  els.docMeta.textContent = "";
  els.docMeta.hidden = true;
  els.readerActions.hidden = true;
  els.favBtn.hidden = true;
  syncFavButton(null);
  els.docChecklistSection.hidden = true;
  els.docAttachmentsSection.hidden = true;
  resetNoteAttachPrivacyBanner();
  els.readerEmpty.hidden = false;
  els.readerContent.hidden = true;
  renderFavStrip();
}

function renderReaderMeta(item) {
  els.docMeta.textContent = "";

  const metaParts = [];
  if (item.folder && item.folder !== "/") {
    metaParts.push(item.folder);
  } else {
    metaParts.push("Notes");
  }
  if (!isNoteItem(item)) {
    metaParts.push(getItemKindLabel(item));
  }
  if (item.attachment?.fileName) {
    metaParts.push(item.attachment.fileName);
  }
  const friendlyDate = formatFriendlyDate(item.updatedAt);
  if (friendlyDate) {
    metaParts.push(`Updated ${friendlyDate}`);
  }

  const summarySpan = document.createElement("span");
  summarySpan.textContent = metaParts.join(" · ");
  els.docMeta.appendChild(summarySpan);

  if (item.favourite) {
    els.docMeta.appendChild(createFavouriteBadge());
  }

  if (item.dirty && isDriveConnected()) {
    const dirtyBadge = document.createElement("span");
    dirtyBadge.className = "meta-badge meta-badge-unsynced";
    dirtyBadge.textContent = "Unsynced";
    els.docMeta.appendChild(dirtyBadge);
  }

  if (Array.isArray(item.tags) && item.tags.length > 0) {
    for (const tag of item.tags) {
      const tagSpan = document.createElement("span");
      tagSpan.className = "meta-badge";
      tagSpan.textContent = `#${tag}`;
      els.docMeta.appendChild(tagSpan);
    }
  }
}

async function renderItemView(item) {
  revokeActiveObjectUrls();
  revokeAttachmentObjectUrls();
  resetNoteAttachPrivacyBanner();
  state.currentItem = item;
  state.selectedId = item.id;
  exitEditMode();

  els.readerEmpty.hidden = true;
  els.readerContent.hidden = false;
  els.readerActions.hidden = false;
  els.docMeta.hidden = false;

  const title = item.title || item.attachment?.fileName || "Untitled";
  els.readerHeading.textContent = title;
  document.title = `${title} | cdp-brain`;

  renderReaderMeta(item);
  syncFavButton(item);

  // Reset all viewer panes
  els.docTextBody.hidden = true;
  els.docTextBody.textContent = "";
  els.docChecklistSection.hidden = true;
  els.docAttachmentsSection.hidden = true;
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

  const editable = isNoteItem(item);
  els.favBtn.hidden = false;
  els.editBtn.hidden = !editable;
  els.renameMoveBtn.hidden = false;
  els.downloadNoteBtn.hidden = !editable;
  if (editable && els.downloadNoteLabel) {
    els.downloadNoteLabel.textContent = "Download";
  }
  els.deleteDocBtn.hidden = false;

  if (editable) {
    const bodyText = item.body || "";
    if (bodyText.trim()) {
      els.docTextBody.hidden = false;
      els.docTextBody.textContent = bodyText;
    } else {
      els.docTextBody.hidden = true;
      els.docTextBody.textContent = "";
    }
    renderChecklist(item);
    await renderNoteAttachments(item);
  } else if (isPdfItem(item)) {
    els.docPdfView.hidden = false;
    const rawBlob = await getBlob(item.id).catch(() => null);
    const pdfBlob = rawBlob instanceof Blob ? rawBlob : rawBlob?.blob || null;
    const filename = item.attachment?.fileName || sanitizeFilename(title, ".pdf");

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

    const extracted = String(item.attachment?.extractedText || "").trim();
    if (extracted) {
      els.pdfTextContent.textContent = extracted;
      els.pdfTextContent.hidden = false;
      els.pdfTextEmpty.hidden = true;
    } else {
      els.pdfTextContent.textContent = "";
      els.pdfTextContent.hidden = true;
      els.pdfTextEmpty.hidden = false;
    }
  } else if (isImageItem(item)) {
    els.docImageView.hidden = false;
    const rawBlob = await getBlob(item.id).catch(() => null);
    const imgBlob = rawBlob instanceof Blob ? rawBlob : rawBlob?.blob || null;
    const filename = item.attachment?.fileName || sanitizeFilename(title, ".png");

    if (imgBlob) {
      const blobUrl = createTrackedObjectUrl(imgBlob);
      els.docImage.src = blobUrl;
      els.docImage.alt = title;
      els.docImageCaption.textContent = `${title} (${filename})`;
      els.downloadImageLink.href = blobUrl;
      els.downloadImageLink.download = filename;
      els.downloadImageLink.hidden = false;
    } else {
      els.docImage.removeAttribute("src");
      els.docImage.alt = `${title} (not cached locally)`;
      els.docImageCaption.textContent = `${title} (${filename}) — image file not cached locally yet.`;
      els.downloadImageLink.hidden = true;
    }
  } else {
    els.docTextBody.hidden = false;
    els.docTextBody.textContent = item.summary || "Preview is not available for this item.";
  }

  renderDocumentList();
  renderFavStrip();
}

// ---- Vault Loading, Search & Item Operations ----

async function reloadVault({ announceResults = false, autoSelectFirst = false } = {}) {
  state.items = await getAllItems();
  rebuildMetadataLists();
  runSearch({ announceResults, autoSelectFirst });
}

function runSearch({ announceResults = true, autoSelectFirst = false } = {}) {
  const q = els.searchInput.value.trim();
  const folder = els.folderFilter.value;
  const tag = els.tagFilter.value;

  syncFilterControls();

  state.results = searchItems(state.items, q, {
    folder,
    tag,
    favouritesOnly: state.favouritesOnly,
    favouritesFirst: true,
    limit: 200,
  });
  renderDocumentList();

  if (announceResults) {
    const n = state.results.length;
    const noun = n === 1 ? "item" : "items";
    if (q && state.favouritesOnly) {
      announce(`Showing ${n} favourite ${noun} for "${q}"`);
    } else if (q) {
      announce(`Showing ${n} ${noun} for "${q}"`);
    } else if (state.favouritesOnly) {
      announce(`Showing ${n} favourite ${noun}`);
    } else if (folder || tag) {
      announce(`Filtered to ${n} ${noun}`);
    } else {
      announce(`Showing ${n} offline ${noun}`);
    }
  }

  if (autoSelectFirst && state.results.length > 0 && !state.selectedId) {
    const firstItem = state.results[0].item || state.results[0];
    openItem(firstItem.id, { announceOpen: false, openDetailOnMobile: false });
  }
}

async function openItem(id, { announceOpen = true, openDetailOnMobile = true } = {}) {
  try {
    const item = (await getItem(id)) || state.items.find((i) => i.id === id);
    if (!item) {
      announce("Item not found.");
      return;
    }
    await renderItemView(item);
    if (openDetailOnMobile && isMobileViewport()) {
      setMobileView("detail");
      window.scrollTo({ top: 0, behavior: getScrollBehavior() });
      if (els.readerHeading) {
        els.readerHeading.focus({ preventScroll: true });
      }
    }
    if (announceOpen) {
      announce(`Opened ${item.title || item.attachment?.fileName || "Untitled"}`);
    }
  } catch (err) {
    announce(`Failed to open item: ${err.message}`);
  }
}

async function handleToggleFavourite() {
  if (!state.currentItem) return;
  const id = state.currentItem.id;
  els.favBtn.disabled = true;
  try {
    const updated = await toggleFavourite(id);
    if (!updated) return;
    state.currentItem = updated;
    state.selectedId = updated.id;
    await reloadVault({ announceResults: false });
    renderReaderMeta(updated);
    syncFavButton(updated);
    renderDocumentList();
    renderFavStrip();
    const label = updated.title || updated.attachment?.fileName || "item";
    announce(
      updated.favourite
        ? `Added ${label} to favourites`
        : `Removed ${label} from favourites`
    );
  } catch (err) {
    announce(`Could not update favourite: ${err.message}`);
  } finally {
    els.favBtn.disabled = false;
  }
}

function handleToggleFavFilter() {
  state.favouritesOnly = !state.favouritesOnly;
  syncFavFilterButton();
  runSearch({ announceResults: true });
}

async function saveCurrentNote(event) {
  event.preventDefault();
  if (!state.currentItem) return;
  clearInlineError(els.editError);

  const item = state.currentItem;
  const newText = els.editTextarea.value;
  const findings = scanSensitive(newText, item.title);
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
    const mergedTags = mergeTags(els.editTagsInput.value, newText);
    const updatedItem = createItem({
      ...item,
      kind: "note",
      body: newText,
      tags: mergedTags,
      summary: newText.trim() ? extractSummary(newText) : "",
      updatedAt: new Date().toISOString(),
      dirty: true,
    });

    await putItem(updatedItem);
    await reloadVault({ announceResults: false });
    await renderItemView(updatedItem);
    announce(`Saved ${updatedItem.title}`);
    els.editBtn.focus();
  } catch (err) {
    showInlineError(els.editError, err.message);
    announce(`Save failed: ${err.message}`);
  } finally {
    els.saveNoteBtn.disabled = false;
  }
}

function handleDownloadCurrentNote() {
  if (!state.currentItem || !isNoteItem(state.currentItem)) return;
  const item = state.currentItem;
  const content = formatNoteForTxtDownload(item);
  const filename = sanitizeFilename(item.title, ".txt");
  triggerFileDownload(filename, content, "text/plain;charset=utf-8");
  announce(`Downloaded ${filename}`);
}

// ---- Dialog 3: Move / Rename / Tag Document ----

function openMoveNoteDialog() {
  if (!state.currentItem) return;
  const item = state.currentItem;
  state.lastDialogTrigger =
    document.activeElement instanceof HTMLElement ? document.activeElement : els.renameMoveBtn;
  clearInlineError(els.moveNoteError);
  els.moveNoteForm.reset();

  const currentFolder = item.folder || "/";
  if (!state.folders.includes(currentFolder)) {
    state.folders = ["/", ...state.folders.filter((f) => f !== "/"), currentFolder];
    populateFolderSelect(els.moveNoteFolderSelect);
  }
  const locLabel = currentFolder === "/" ? "Vault root (/)" : currentFolder;
  const attSuffix = item.attachment?.fileName ? ` • ${item.attachment.fileName}` : "";
  els.moveNoteCurrentPath.textContent = `Current: ${locLabel} • ${getItemKindLabel(item)}${attSuffix}`;
  els.moveNoteTitleInput.value = item.title || "";
  els.moveNoteFolderSelect.value = state.folders.includes(currentFolder) ? currentFolder : "/";
  els.moveNoteNewFolderInput.value = "";
  els.moveNoteTagsInput.value = Array.isArray(item.tags) ? item.tags.join(", ") : "";

  els.moveNoteDialog.showModal();
  els.moveNoteTitleInput.focus();
}

function closeMoveNoteDialog() {
  if (els.moveNoteDialog.open) {
    els.moveNoteDialog.close();
  }
}

async function handleMoveRenameSubmit(event) {
  event.preventDefault();
  if (!state.currentItem) {
    closeMoveNoteDialog();
    return;
  }
  clearInlineError(els.moveNoteError);

  const item = state.currentItem;
  const rawTitle = els.moveNoteTitleInput.value.trim();
  if (!rawTitle) {
    showInlineError(els.moveNoteError, "Please enter a document title.");
    els.moveNoteTitleInput.focus();
    return;
  }

  let targetFolder = els.moveNoteFolderSelect.value || "/";
  const rawNewFolder = els.moveNoteNewFolderInput.value.trim();
  let createdCustomFolder = "";
  if (rawNewFolder) {
    try {
      createdCustomFolder = normalizeCustomFolderPath(rawNewFolder);
      if (createdCustomFolder) {
        targetFolder = createdCustomFolder;
      }
    } catch (err) {
      showInlineError(els.moveNoteError, err.message);
      els.moveNoteNewFolderInput.focus();
      return;
    }
  }

  const nextTags = normalizeTags(els.moveNoteTagsInput.value);

  els.saveMoveNoteBtn.disabled = true;
  try {
    if (createdCustomFolder) {
      rememberCustomFolder(createdCustomFolder);
    }
    const updatedItem = await moveOrRenameItem(item.id, {
      title: rawTitle,
      folder: targetFolder,
      tags: nextTags,
    });
    state.lastDialogTrigger = els.renameMoveBtn;
    closeMoveNoteDialog();
    await reloadVault({ announceResults: false });
    const latestItem = updatedItem || (await getItem(item.id).catch(() => null));
    if (latestItem) {
      await renderItemView(latestItem);
    }
    const movedFolder = (latestItem?.folder || targetFolder || "/") !== (item.folder || "/");
    const renamedTitle = (latestItem?.title || rawTitle) !== (item.title || "");
    if (movedFolder) {
      const destLabel = targetFolder === "/" ? "Vault root" : targetFolder;
      announce(`Moved "${latestItem?.title || rawTitle}" to ${destLabel}`);
    } else if (renamedTitle) {
      announce(`Renamed document to ${latestItem?.title || rawTitle}`);
    } else {
      announce(`Updated ${latestItem?.title || rawTitle}`);
    }
  } catch (err) {
    showInlineError(els.moveNoteError, err.message || "Could not update document.");
    announce(`Update failed: ${err.message}`);
    els.moveNoteTitleInput.focus();
  } finally {
    els.saveMoveNoteBtn.disabled = false;
  }
}

// ---- Dialog 4: Accessible Delete Confirmation ----

function openDeleteDocDialog() {
  if (!state.currentItem) return;
  const item = state.currentItem;
  state.lastDialogTrigger =
    document.activeElement instanceof HTMLElement ? document.activeElement : els.deleteDocBtn;
  clearInlineError(els.deleteDocError);

  const label = item.title || item.attachment?.fileName || "Untitled";
  els.deleteDocSummary.textContent = `Remove "${label}" from your local offline vault?`;

  const hasEmbeddedDriveAtt =
    Array.isArray(item.attachments) && item.attachments.some((att) => Boolean(att?.driveFileId));
  const showDriveOption = Boolean(
    item.attachment?.driveFileId ||
      hasEmbeddedDriveAtt ||
      item.source === "drive" ||
      isDriveConnected()
  );
  els.deleteDriveTrashWrap.hidden = !showDriveOption;
  els.deleteDriveTrashCheckbox.checked = showDriveOption;

  els.deleteDocDialog.showModal();
  els.cancelDeleteDocBtn.focus();
}

function closeDeleteDocDialog() {
  if (els.deleteDocDialog.open) {
    els.deleteDocDialog.close();
  }
}

async function handleConfirmDeleteDocument(event) {
  event.preventDefault();
  if (!state.currentItem) {
    closeDeleteDocDialog();
    return;
  }
  clearInlineError(els.deleteDocError);

  const item = state.currentItem;
  const label = item.title || item.attachment?.fileName || "Untitled";
  const wantsDriveSync = els.deleteDriveTrashWrap.hidden
    ? true
    : Boolean(els.deleteDriveTrashCheckbox.checked);

  els.confirmDeleteDocBtn.disabled = true;
  try {
    let trashedNow = false;
    const driveIdsToTrash = [];
    if (item.attachment?.driveFileId) {
      driveIdsToTrash.push(item.attachment.driveFileId);
    }
    if (Array.isArray(item.attachments)) {
      for (const att of item.attachments) {
        if (att?.driveFileId) driveIdsToTrash.push(att.driveFileId);
      }
    }

    if (
      wantsDriveSync &&
      driveIdsToTrash.length > 0 &&
      isDriveConnected() &&
      navigator.onLine !== false
    ) {
      for (const driveId of driveIdsToTrash) {
        try {
          if (await trashDriveFileNow(driveId)) {
            trashedNow = true;
          }
        } catch {
          // Fallback to tombstone sync on next run
        }
      }
    }

    await deleteItem(item.id, { recordTombstone: wantsDriveSync });
    await deleteBlob(item.id).catch(() => {});

    let driveSuffix = "";
    if (trashedNow) {
      driveSuffix = " and moved attachment to Google Drive Trash";
    } else if (
      wantsDriveSync &&
      (driveIdsToTrash.length > 0 || item.source === "drive" || isDriveConnected())
    ) {
      driveSuffix = " (removal will sync to Google Drive on next sync)";
    }

    const onMobile = isMobileViewport();
    state.lastDialogTrigger = onMobile ? els.resultsHeading : els.readerHeading;
    closeDeleteDocDialog();
    clearReaderView();
    if (onMobile) {
      setMobileView("list");
    }
    await reloadVault({ announceResults: false, autoSelectFirst: !onMobile });
    if (onMobile && els.resultsHeading) {
      els.resultsHeading.focus();
    } else if (els.readerHeading) {
      els.readerHeading.focus();
    }
    announce(`Deleted ${label}${driveSuffix}`);
  } catch (err) {
    showInlineError(els.deleteDocError, err.message || "Delete failed.");
    announce(`Delete failed: ${err.message}`);
  } finally {
    els.confirmDeleteDocBtn.disabled = false;
  }
}

// ---- Local File Import (.txt, .md, .pdf, images) ----

async function importLocalFiles(fileList, targetFolder = "/", extraTags = "") {
  const files = Array.from(fileList || []);
  if (files.length === 0) return 0;

  const folder = targetFolder || "/";
  let importedCount = 0;
  let firstImportedId = null;

  for (const file of files) {
    const ext = getFileExtension(file.name) || (file.type === "application/pdf" ? ".pdf" : ".txt");
    const nowIso = new Date(file.lastModified || Date.now()).toISOString();

    if (TEXT_FORMATS.has(ext) || file.type.startsWith("text/")) {
      const rawText = await file.text();
      const title = titleFromFilename(file.name, rawText);
      const tags = mergeTags(extraTags, rawText);
      const item = createItem({
        kind: "note",
        title,
        folder,
        tags,
        favourite: false,
        body: rawText,
        summary: extractSummary(rawText),
        createdAt: nowIso,
        updatedAt: nowIso,
        dirty: true,
        source: "local",
      });
      await putItem(item);
      importedCount += 1;
      if (!firstImportedId) firstImportedId = item.id;
    } else if (ext === ".pdf" || file.type === "application/pdf") {
      const buffer = await file.arrayBuffer();
      const extractedText = await extractPdfTextFromBuffer(buffer).catch(() => "");
      const title = titleFromFilename(file.name, extractedText);
      const tags = normalizeTags(extraTags);
      const item = createItem({
        kind: "pdf",
        title,
        folder,
        tags,
        favourite: false,
        body: "",
        summary: extractedText ? extractSummary(extractedText) : "Imported PDF document.",
        attachment: {
          fileName: file.name || sanitizeFilename(title, ".pdf"),
          mimeType: file.type || "application/pdf",
          size: Number(file.size || 0),
          driveFileId: "",
          extractedText,
        },
        createdAt: nowIso,
        updatedAt: nowIso,
        dirty: true,
        source: "local",
      });
      await putBlob(item.id, file);
      await putItem(item);
      importedCount += 1;
      if (!firstImportedId) firstImportedId = item.id;
    } else if (IMAGE_FORMATS.has(ext) || file.type.startsWith("image/")) {
      const title = titleFromFilename(file.name);
      const tags = normalizeTags(extraTags);
      const item = createItem({
        kind: "image",
        title,
        folder,
        tags,
        favourite: false,
        body: "",
        summary: "Imported image reference.",
        attachment: {
          fileName: file.name || sanitizeFilename(title, ext || ".png"),
          mimeType: file.type || "image/png",
          size: Number(file.size || 0),
          driveFileId: "",
          extractedText: "",
        },
        createdAt: nowIso,
        updatedAt: nowIso,
        dirty: true,
        source: "local",
      });
      await putBlob(item.id, file);
      await putItem(item);
      importedCount += 1;
      if (!firstImportedId) firstImportedId = item.id;
    }
  }

  await reloadVault({ announceResults: false });
  if (firstImportedId) {
    await openItem(firstImportedId, { announceOpen: false, openDetailOnMobile: true });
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

function openNewNoteDialog({ prefillTitle = "", prefillBody = "", triggerEl = null } = {}) {
  const defaultTrigger = isMobileViewport() ? els.mobNewBtn : els.newNoteBtn;
  state.lastDialogTrigger =
    triggerEl instanceof HTMLElement
      ? triggerEl
      : document.activeElement instanceof HTMLElement && document.activeElement !== document.body
        ? document.activeElement
        : defaultTrigger;
  clearInlineError(els.newNoteError);
  resetNewNotePrivacyBanner();
  els.newNoteForm.reset();

  const activeFolder = els.folderFilter.value;
  if (activeFolder && state.folders.includes(activeFolder)) {
    els.newNoteFolderSelect.value = activeFolder;
  } else {
    els.newNoteFolderSelect.value = "/";
  }
  els.newNoteNewFolderInput.value = "";
  els.newNoteTagsInput.value = "";
  if (els.newNoteOrgDetails) {
    els.newNoteOrgDetails.open = false;
  }
  if (els.newNoteOrgSummary) {
    els.newNoteOrgSummary.textContent =
      activeFolder && activeFolder !== "/"
        ? `Folder: ${activeFolder} · Tags (optional)`
        : "Folder & tags (optional)";
  }

  if (prefillTitle) {
    els.newNoteTitleInput.value = prefillTitle;
  }
  if (prefillBody) {
    els.newNoteBodyInput.value = prefillBody;
  }

  els.newNoteDialog.showModal();
  els.newNoteTitleInput.focus();
}

function closeNewNoteDialog() {
  if (els.newNoteDialog.open) {
    els.newNoteDialog.close();
  }
}

function resolveNewNoteTargetFolder() {
  const rawNewFolder = els.newNoteNewFolderInput.value.trim();
  if (rawNewFolder) {
    const cleanCustom = normalizeCustomFolderPath(rawNewFolder);
    if (cleanCustom) {
      rememberCustomFolder(cleanCustom);
      return cleanCustom;
    }
  }
  return els.newNoteFolderSelect.value || "/";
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

  let folder = "/";
  try {
    folder = resolveNewNoteTargetFolder();
  } catch (err) {
    showInlineError(els.newNoteError, err.message);
    if (els.newNoteOrgDetails) {
      els.newNoteOrgDetails.open = true;
    }
    els.newNoteNewFolderInput.focus();
    return;
  }

  const bodyRaw = els.newNoteBodyInput.value || "";
  const findings = scanSensitive(bodyRaw, title);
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
    const tags = mergeTags(els.newNoteTagsInput.value, bodyRaw);
    const nowIso = new Date().toISOString();
    const item = createItem({
      kind: "note",
      title,
      folder,
      tags,
      favourite: false,
      body: bodyRaw,
      summary: extractSummary(bodyRaw),
      createdAt: nowIso,
      updatedAt: nowIso,
      dirty: true,
      source: "local",
    });

    await putItem(item);
    closeNewNoteDialog();
    await reloadVault({ announceResults: false });
    await openItem(item.id, { announceOpen: false, openDetailOnMobile: true });
    announce(`Created ${item.title}`);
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
  els.vaultFolderNameInput.value = state.settings.vaultFolderName || "cdp-brain";
  updateConnectionStatus();
}

function openSettingsDialog({ triggerEl = null } = {}) {
  state.lastDialogTrigger =
    triggerEl instanceof HTMLElement
      ? triggerEl
      : document.activeElement instanceof HTMLElement && document.activeElement !== document.body
        ? document.activeElement
        : els.settingsBtn;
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
  const vaultFolderName = els.vaultFolderNameInput.value.trim() || "cdp-brain";

  const folderChanged = vaultFolderName !== (state.settings.vaultFolderName || "cdp-brain");
  const patch = {
    googleClientId,
    vaultFolderName,
  };
  if (folderChanged) {
    patch.vaultFolderId = "";
    patch.vaultJsonFileId = "";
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

async function handleSyncDrive({ forceFullSync = false } = {}) {
  if (state.isSyncing) return;
  if (!isDriveConnected()) {
    openSettingsDialog();
    return;
  }
  if (navigator.onLine === false) {
    announce("Cannot sync while offline. Your vault remains available locally.");
    return;
  }

  clearInlineError(els.settingsError);
  clearInlineInfo(els.settingsFeedback);
  els.syncBlockedAlert.hidden = true;
  els.syncBlockedList.textContent = "";

  state.isSyncing = true;
  updateConnectionStatus();
  announce(forceFullSync ? "Starting full re-sync with Google Drive…" : "Syncing with Google Drive…");

  try {
    const result = await syncWithGoogleDrive({
      folderName: state.settings.vaultFolderName || "cdp-brain",
      folderId: state.settings.vaultFolderId || "",
      forceFullSync: Boolean(forceFullSync),
      onProgress: (msg) => {
        if (typeof msg === "string" && msg.trim()) {
          announce(msg);
        }
      },
    });

    const patch = { lastSyncAt: result?.syncedAt || new Date().toISOString() };
    if (result?.folderId) {
      patch.vaultFolderId = result.folderId;
    }
    if (result?.vaultJsonFileId) {
      patch.vaultJsonFileId = result.vaultJsonFileId;
    }
    state.settings = saveSettings(patch) || { ...state.settings, ...patch };

    await reloadVault({ announceResults: false });
    if (state.selectedId) {
      const refreshed = await getItem(state.selectedId).catch(() => null);
      if (refreshed) {
        await renderItemView(refreshed);
      } else {
        clearReaderView();
        if (isMobileViewport()) {
          setMobileView("list");
        } else {
          runSearch({ announceResults: false, autoSelectFirst: true });
        }
      }
    }

    const pulled = Number(result?.pulled || 0);
    const pushed = Number(result?.pushed || 0);
    const trashed = Number(result?.trashed || 0);
    const deletedLocally = Number(result?.deletedLocally || 0);
    const blocked = Array.isArray(result?.blockedSensitive) ? result.blockedSensitive : [];

    if (blocked.length > 0) {
      els.syncBlockedList.textContent = "";
      for (const entry of blocked) {
        const li = document.createElement("li");
        const label = entry.title || entry.id || "Item";
        const count = Array.isArray(entry.findings) ? entry.findings.length : 1;
        li.textContent = `${label} (${count} flagged ${count === 1 ? "pattern" : "patterns"})`;
        els.syncBlockedList.appendChild(li);
      }
      els.syncBlockedAlert.hidden = false;
    }

    const parts = [`${pulled} pulled`, `${pushed} pushed`];
    if (trashed > 0) parts.push(`${trashed} trashed`);
    if (deletedLocally > 0) parts.push(`${deletedLocally} removed locally`);
    if (blocked.length > 0) parts.push(`${blocked.length} held local by privacy check`);

    const prefix = forceFullSync ? "Full re-sync complete" : "Sync complete";
    const summaryMsg = `${prefix}: ${parts.join(", ")}.`;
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
  showInlineInfo(els.settingsFeedback, "Disconnected from Google Drive. Offline items remain in this browser.");
  announce("Disconnected from Google Drive");
}

async function handleExportZip() {
  clearInlineError(els.settingsError);
  els.exportZipBtn.disabled = true;
  announce("Building plain-files ZIP archive…");
  try {
    const res = await exportVaultAsZip({
      getAllItems,
      getBlob,
      includeIndexMd: true,
    });
    const filename = res?.filename || `cdp-brain-${todayIsoDate()}.zip`;
    const fileCount = Number(res?.fileCount || 0);
    const bytes = res?.bytes instanceof Uint8Array ? res.bytes : new Uint8Array(res?.bytes || []);
    const zipBlob = new Blob([bytes], { type: "application/zip" });
    triggerFileDownload(filename, zipBlob, "application/zip");
    const noun = fileCount === 1 ? "file" : "files";
    showInlineInfo(els.settingsFeedback, `Exported ${fileCount} plain ${noun} to ${filename}.`);
    announce(`Exported ${fileCount} plain ${noun} to ${filename}`);
  } catch (err) {
    showInlineError(els.settingsError, err.message || "ZIP export failed.");
    announce(`ZIP export failed: ${err.message}`);
  } finally {
    els.exportZipBtn.disabled = false;
  }
}

async function handleExportBackup() {
  clearInlineError(els.settingsError);
  try {
    const exported = await exportVaultBackup();
    const jsonText = typeof exported === "string" ? exported : JSON.stringify(exported, null, 2);
    const filename = `cdp-brain-backup-${todayIsoDate()}.json`;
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
      res?.importedItems ?? res?.importedDocuments ?? res?.imported ?? state.items.length
    );
    showInlineInfo(els.settingsFeedback, `Imported backup (${count} items in vault).`);
    announce(`Imported offline backup (${count} items)`);
  } catch (err) {
    showInlineError(els.settingsError, err.message || "Backup import failed.");
    announce(`Backup import failed: ${err.message}`);
  }
}

function handleDownloadIndex() {
  const indexMd = renderIndexMarkdown(state.items);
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

function formatNotionPlanEntryLabel(entry) {
  const base =
    entry.destRelPath ||
    `${entry.folder && entry.folder !== "/" ? `${entry.folder}/` : ""}${
      entry.title || entry.fileName || entry.sourcePath || "Untitled"
    }`;
  const embeddedCount = Array.isArray(entry.embeddedAttachments)
    ? entry.embeddedAttachments.length
    : 0;
  if (embeddedCount > 0) {
    const noun = embeddedCount === 1 ? "attachment" : "attachments";
    return `${base} (${embeddedCount} embedded ${noun})`;
  }
  return base;
}

function renderNotionPreview(plan) {
  state.pendingNotionPlan = plan;
  const noteCount = plan.notes.length;
  const embeddedCount =
    Number(plan.embeddedAttachmentCount) ||
    plan.notes.reduce((sum, n) => sum + (n.embeddedAttachments?.length || 0), 0);
  const standaloneCount = plan.attachments.length;
  const sensCount = plan.sensitiveNotes.length;

  const summaryParts = [
    `${noteCount} ${noteCount === 1 ? "note" : "notes"}` +
      (embeddedCount > 0
        ? ` (${embeddedCount} embedded ${embeddedCount === 1 ? "attachment" : "attachments"})`
        : ""),
  ];
  if (standaloneCount > 0) {
    summaryParts.push(
      `${standaloneCount} standalone ${standaloneCount === 1 ? "attachment" : "attachments"}`
    );
  }
  if (sensCount > 0) {
    summaryParts.push(`${sensCount} flagged by privacy check`);
  }

  els.notionPreviewSummary.textContent = `Dry-run preview: ${summaryParts.join(", ")}.`;

  els.notionPreviewList.textContent = "";
  const sampleItems = [
    ...plan.notes.map(formatNotionPlanEntryLabel),
    ...plan.attachments.map(formatNotionPlanEntryLabel),
  ];
  const shown = sampleItems.slice(0, 8);
  for (const label of shown) {
    const li = document.createElement("li");
    li.textContent = label;
    els.notionPreviewList.appendChild(li);
  }
  if (sampleItems.length > shown.length) {
    const li = document.createElement("li");
    li.textContent = `…and ${sampleItems.length - shown.length} more items`;
    els.notionPreviewList.appendChild(li);
  }

  els.notionPrivacyList.textContent = "";
  els.notionAllowSensitiveCheckbox.checked = false;
  if (sensCount > 0) {
    for (const entry of plan.sensitiveNotes) {
      const li = document.createElement("li");
      const first = entry.sensitiveFindings[0];
      const detail = first
        ? `${first.label}: ${first.redactedExcerpt}`
        : `${entry.sensitiveFindings.length} flagged pattern(s)`;
      li.textContent = `${formatNotionPlanEntryLabel(entry)} — ${detail}`;
      els.notionPrivacyList.appendChild(li);
    }
    els.notionPrivacyAlert.hidden = false;
  } else {
    els.notionPrivacyAlert.hidden = true;
  }

  els.notionPreviewPanel.hidden = false;
  els.applyNotionImportBtn.disabled = noteCount + standaloneCount === 0;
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

  const existingKeys = new Set(
    state.items.map((item) => {
      const folder = item.folder && item.folder !== "/" ? `${item.folder}/` : "";
      return `${folder}${item.attachment?.fileName || item.title || item.id}`;
    })
  );
  const plan = planNotionImport(entries, existingKeys);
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
      putItem,
      putBlob,
      extractPdfText: extractPdfTextFromBuffer,
    });
    resetNotionPreview();
    await reloadVault({ announceResults: false, autoSelectFirst: true });

    const embedded = Number(res.importedEmbeddedAttachments || 0);
    const standalone = Number(res.importedStandaloneAttachments || 0);
    const parts = [
      `${res.importedNotes} ${res.importedNotes === 1 ? "note" : "notes"}` +
        (embedded > 0
          ? ` (${embedded} embedded ${embedded === 1 ? "attachment" : "attachments"})`
          : ""),
    ];
    if (standalone > 0) {
      parts.push(`${standalone} standalone ${standalone === 1 ? "attachment" : "attachments"}`);
    }
    if (res.skippedSensitive > 0) {
      parts.push(`${res.skippedSensitive} sensitive skipped`);
    }
    const msg = `Notion import complete: ${parts.join(", ")}.`;
    showInlineInfo(els.settingsFeedback, msg);
    announce(msg);
  } catch (err) {
    showInlineError(els.settingsError, err.message || "Notion import failed.");
    announce(`Notion import failed: ${err.message}`);
  } finally {
    els.applyNotionImportBtn.disabled = false;
  }
}

// ---- Android Web Share Target & Quick-Capture ----

function cleanShareQueryParams() {
  try {
    const url = new URL(window.location.href);
    for (const key of ["shared", "share_title", "share_text", "share_url"]) {
      url.searchParams.delete(key);
    }
    const nextUrl = `${url.pathname}${url.search}${url.hash}`;
    window.history.replaceState(null, "", nextUrl);
  } catch {
    // Ignore history errors on restricted origins
  }
}

function composeSharedNoteBody(text, url) {
  const cleanText = String(text || "").trim();
  const cleanUrl = String(url || "").trim();
  if (cleanText && cleanUrl) {
    return cleanText.includes(cleanUrl) ? cleanText : `${cleanText}\n\n${cleanUrl}`;
  }
  return cleanText || cleanUrl;
}

function deriveSharedTitle(title, text, url) {
  const cleanTitle = String(title || "").trim();
  if (cleanTitle) return cleanTitle;
  const cleanUrl = String(url || "").trim();
  if (cleanUrl) {
    try {
      const parsed = new URL(cleanUrl);
      if (parsed.hostname) return `Saved from ${parsed.hostname}`;
    } catch {
      // Fall through to text-derived title
    }
  }
  const firstLine = String(text || "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean);
  if (firstLine) {
    return firstLine.length > 60 ? firstLine.slice(0, 60).trim() : firstLine;
  }
  return "Shared Note";
}

async function handleIncomingShare() {
  const params = new URLSearchParams(window.location.search);
  const isPostShare = params.get("shared") === "1";
  const getTitle = (params.get("share_title") || "").trim();
  const getText = (params.get("share_text") || "").trim();
  const getUrl = (params.get("share_url") || "").trim();

  if (isPostShare) {
    cleanShareQueryParams();
    if (!("caches" in window)) return;
    try {
      const inboxCache = await caches.open(SHARE_INBOX_CACHE);
      const expectedMetaUrl = new URL("./__share_meta.json", window.location.href).href;
      let metaResp = await inboxCache.match(expectedMetaUrl);
      if (!metaResp) {
        const keys = await inboxCache.keys();
        const metaKey = keys.find((req) => {
          try {
            return new URL(req.url).pathname.endsWith("/__share_meta.json");
          } catch {
            return false;
          }
        });
        if (metaKey) {
          metaResp = await inboxCache.match(metaKey);
        }
      }

      if (!metaResp) {
        await caches.delete(SHARE_INBOX_CACHE).catch(() => {});
        return;
      }

      const payload = await metaResp.json();
      const sharedFiles = [];
      if (Array.isArray(payload?.files)) {
        for (const meta of payload.files) {
          if (!meta?.cacheKey) continue;
          const fileResp = await inboxCache.match(meta.cacheKey);
          if (!fileResp) continue;
          const blob = await fileResp.blob();
          const fileObj = new File([blob], meta.name || "shared-file", {
            type: meta.type || blob.type || "application/octet-stream",
            lastModified: Number(meta.lastModified) || Date.now(),
          });
          sharedFiles.push(fileObj);
        }
      }

      await caches.delete(SHARE_INBOX_CACHE).catch(() => {});

      if (sharedFiles.length > 0) {
        const imported = await importLocalFiles(sharedFiles, "/");
        if (imported > 0) {
          announce(`Imported ${imported} shared ${imported === 1 ? "file" : "files"} into vault`);
        }
        return;
      }

      if (payload?.title || payload?.text || payload?.url) {
        openNewNoteDialog({
          prefillTitle: deriveSharedTitle(payload.title, payload.text, payload.url),
          prefillBody: composeSharedNoteBody(payload.text, payload.url),
        });
        announce("Loaded shared content into New Note dialog");
      }
    } catch (err) {
      await caches.delete(SHARE_INBOX_CACHE).catch(() => {});
      announce(`Could not process shared item: ${err.message}`);
    }
    return;
  }

  if (getTitle || getText || getUrl) {
    cleanShareQueryParams();
    openNewNoteDialog({
      prefillTitle: deriveSharedTitle(getTitle, getText, getUrl),
      prefillBody: composeSharedNoteBody(getText, getUrl),
    });
    announce("Loaded shared content into New Note dialog");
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

function isPointerOutsideDialog(event, dialogEl) {
  const rect = dialogEl.getBoundingClientRect();
  return (
    event.clientX < rect.left ||
    event.clientX > rect.right ||
    event.clientY < rect.top ||
    event.clientY > rect.bottom
  );
}

function bindDialogHandlers(dialogEl, closeButtons, fallbackTrigger) {
  for (const btn of closeButtons) {
    btn.addEventListener("click", () => {
      if (dialogEl.open) dialogEl.close();
    });
  }

  // Progressive fallback for browsers without native <dialog closedby="any">
  if (typeof HTMLDialogElement !== "undefined" && !("closedBy" in HTMLDialogElement.prototype)) {
    let pressedOutside = false;
    dialogEl.addEventListener("pointerdown", (event) => {
      pressedOutside = dialogEl.open && isPointerOutsideDialog(event, dialogEl);
    });
    dialogEl.addEventListener("pointerup", (event) => {
      if (pressedOutside && dialogEl.open && isPointerOutsideDialog(event, dialogEl)) {
        dialogEl.close();
      }
      pressedOutside = false;
    });
  }

  dialogEl.addEventListener("close", () => {
    const fallback = typeof fallbackTrigger === "function" ? fallbackTrigger() : fallbackTrigger;
    const target = state.lastDialogTrigger || fallback;
    state.lastDialogTrigger = null;
    if (target && typeof target.focus === "function") {
      target.focus();
    }
  });
}

function bindEvents() {
  els.themeToggleBtn.addEventListener("click", toggleTheme);
  els.newNoteBtn.addEventListener("click", () =>
    openNewNoteDialog({ triggerEl: els.newNoteBtn })
  );
  els.settingsBtn.addEventListener("click", () =>
    openSettingsDialog({ triggerEl: els.settingsBtn })
  );
  els.syncBtn.addEventListener("click", () => handleSyncDrive({ forceFullSync: false }));

  // Sticky Mobile Bottom Bar (< 900px)
  if (els.mobAllBtn) {
    els.mobAllBtn.addEventListener("click", () => {
      state.favouritesOnly = false;
      els.folderFilter.value = "";
      els.tagFilter.value = "";
      setMobileView("list");
      syncFavFilterButton();
      runSearch({ announceResults: true });
      window.scrollTo({ top: 0, behavior: getScrollBehavior() });
      if (els.resultsHeading) {
        els.resultsHeading.focus({ preventScroll: true });
      }
    });
  }
  if (els.mobFavBtn) {
    els.mobFavBtn.addEventListener("click", () => {
      setMobileView("list");
      handleToggleFavFilter();
      const target =
        state.favouritesOnly && els.favStrip && !els.favStrip.hidden
          ? els.favStrip
          : els.resultsHeading;
      if (target) {
        target.scrollIntoView({ behavior: getScrollBehavior(), block: "start" });
      }
    });
  }
  if (els.mobNewBtn) {
    els.mobNewBtn.addEventListener("click", () =>
      openNewNoteDialog({ triggerEl: els.mobNewBtn })
    );
  }
  if (els.mobSyncBtn) {
    els.mobSyncBtn.addEventListener("click", () => {
      if (isDriveConnected()) {
        handleSyncDrive({ forceFullSync: false });
      } else {
        openSettingsDialog({ triggerEl: els.mobSyncBtn });
      }
    });
  }

  // Mobile "← All notes" detail -> list back button
  if (els.backToListBtn) {
    els.backToListBtn.addEventListener("click", () => {
      if (state.isEditing) {
        exitEditMode();
      }
      setMobileView("list");
      const selectedBtn = state.selectedId
        ? els.docList.querySelector(`button[data-id="${CSS.escape(state.selectedId)}"]`)
        : null;
      if (selectedBtn instanceof HTMLElement) {
        selectedBtn.focus({ preventScroll: false });
      } else if (els.resultsHeading) {
        window.scrollTo({ top: 0, behavior: getScrollBehavior() });
        els.resultsHeading.focus({ preventScroll: true });
      }
    });
  }

  // Viewport resize across desktop/mobile breakpoint
  const desktopMediaQuery = window.matchMedia("(min-width: 900px)");
  desktopMediaQuery.addEventListener("change", (event) => {
    syncFilterControls();
    if (event.matches && !state.selectedId && state.results.length > 0) {
      const firstItem = state.results[0].item || state.results[0];
      openItem(firstItem.id, { announceOpen: false, openDetailOnMobile: false });
    }
  });

  window.addEventListener("online", () => {
    updateConnectionStatus();
    announce("Back online");
  });
  window.addEventListener("offline", () => {
    updateConnectionStatus();
    announce("Offline mode active. All cached items remain searchable.");
  });

  // Search & collapsible filters drawer
  if (els.filtersToggleBtn && els.filtersDrawer) {
    els.filtersToggleBtn.addEventListener("click", () => {
      setFiltersDrawerOpen(els.filtersDrawer.hidden);
    });
  }

  els.searchForm.addEventListener("submit", (event) => {
    event.preventDefault();
    clearTimeout(state.searchTimer);
    runSearch({ announceResults: true });
  });

  els.searchInput.addEventListener("input", () => {
    syncFilterControls();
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

  if (els.favFilterBtn) {
    els.favFilterBtn.addEventListener("click", handleToggleFavFilter);
  }

  els.clearFiltersBtn.addEventListener("click", () => {
    els.searchInput.value = "";
    els.folderFilter.value = "";
    els.tagFilter.value = "";
    state.favouritesOnly = false;
    syncFavFilterButton();
    runSearch({ announceResults: true });
    els.searchInput.focus();
  });

  // Interactive checklist & inline note attachments
  if (els.addChecklistForm) {
    els.addChecklistForm.addEventListener("submit", handleAddChecklist);
  }
  if (els.noteAttachInput) {
    els.noteAttachInput.addEventListener("change", async () => {
      const files = els.noteAttachInput.files;
      if (!files || files.length === 0) return;
      try {
        await handleAttachFilesToNote(files);
      } finally {
        els.noteAttachInput.value = "";
      }
    });
  }

  // Reader & editor actions
  els.favBtn.addEventListener("click", handleToggleFavourite);
  els.editBtn.addEventListener("click", enterEditMode);
  els.renameMoveBtn.addEventListener("click", openMoveNoteDialog);
  els.downloadNoteBtn.addEventListener("click", handleDownloadCurrentNote);
  els.deleteDocBtn.addEventListener("click", openDeleteDocDialog);
  els.cancelEditBtn.addEventListener("click", () => {
    exitEditMode();
    if (state.currentItem) {
      announce(`Cancelled editing ${state.currentItem.title}`);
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
    () => (isMobileViewport() ? els.mobNewBtn : els.newNoteBtn)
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
    clearInlineError(els.newNoteError);
    let folder = "/";
    try {
      folder = resolveNewNoteTargetFolder();
    } catch (err) {
      showInlineError(els.newNoteError, err.message);
      if (els.newNoteOrgDetails) {
        els.newNoteOrgDetails.open = true;
      }
      els.newNoteNewFolderInput.focus();
      els.dialogFileInput.value = "";
      return;
    }
    try {
      await importLocalFiles(files, folder, els.newNoteTagsInput.value);
      closeNewNoteDialog();
    } catch (err) {
      showInlineError(els.newNoteError, err.message || "File import failed.");
    } finally {
      els.dialogFileInput.value = "";
    }
  });

  // Move / Rename / Tag dialog
  bindDialogHandlers(
    els.moveNoteDialog,
    [els.closeMoveNoteBtn, els.cancelMoveNoteBtn],
    els.renameMoveBtn
  );
  els.moveNoteForm.addEventListener("submit", handleMoveRenameSubmit);

  // Delete Confirmation dialog
  bindDialogHandlers(
    els.deleteDocDialog,
    [els.closeDeleteDocBtn, els.cancelDeleteDocBtn],
    els.deleteDocBtn
  );
  els.deleteDocForm.addEventListener("submit", handleConfirmDeleteDocument);

  // Settings dialog
  bindDialogHandlers(els.settingsDialog, [els.closeSettingsBtn], els.settingsBtn);
  els.settingsForm.addEventListener("submit", handleSaveSettings);
  els.connectDriveBtn.addEventListener("click", handleConnectDrive);
  els.settingsSyncBtn.addEventListener("click", () => handleSyncDrive({ forceFullSync: false }));
  els.forceSyncBtn.addEventListener("click", () => handleSyncDrive({ forceFullSync: true }));
  els.disconnectDriveBtn.addEventListener("click", handleDisconnectDrive);
  els.exportZipBtn.addEventListener("click", handleExportZip);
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
  setMobileView("list");
  setFiltersDrawerOpen(false);
  syncFavFilterButton();
  updateOriginGuide();
  updateConnectionStatus();
  bindEvents();
  registerServiceWorker();

  try {
    await seedStarterVaultIfEmpty();
    const cleaned = await cleanStoredItemTitles();
    const consolidated = await consolidateOrphanNotionAttachments();
    await reloadVault({ announceResults: true, autoSelectFirst: !isMobileViewport() });
    if (cleaned.cleanedItems > 0 || consolidated.embeddedCount > 0) {
      const updates = [];
      if (cleaned.cleanedItems > 0) {
        const noun = cleaned.cleanedItems === 1 ? "title" : "titles";
        updates.push(`trimmed UUIDs from ${cleaned.cleanedItems} ${noun}`);
      }
      if (consolidated.embeddedCount > 0) {
        const noun = consolidated.embeddedCount === 1 ? "attachment" : "attachments";
        updates.push(`embedded ${consolidated.embeddedCount} ${noun} into their notes`);
      }
      announce(`Updated vault: ${updates.join(" and ")}. Sync to update Google Drive.`);
    }
    await handleIncomingShare();
  } catch (err) {
    announce(`Could not load offline vault: ${err.message}`);
  }
}

init();
