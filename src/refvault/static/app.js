/* Reference Vault Local Web UI — Safe DOM, Accessible State, CSRF-protected API client */
"use strict";

(() => {
  const THEME_STORAGE_KEY = "refvault-theme";

  const state = {
    csrfToken: "",
    vaultName: "Reference Vault",
    folders: [],
    tags: [],
    results: [],
    selectedPath: null,
    currentDoc: null,
    isEditing: false,
    lastDialogTrigger: null,
    searchTimer: null,
  };

  // DOM references
  const els = {
    vaultHeading: document.getElementById("vault-heading"),
    vaultSubtitle: document.getElementById("vault-subtitle"),
    newNoteBtn: document.getElementById("new-note-btn"),
    reindexBtn: document.getElementById("reindex-btn"),
    themeToggleBtn: document.getElementById("theme-toggle-btn"),
    searchForm: document.getElementById("search-form"),
    searchInput: document.getElementById("search-input"),
    clearFiltersBtn: document.getElementById("clear-filters-btn"),
    folderSelect: document.getElementById("folder-select"),
    tagSelect: document.getElementById("tag-select"),
    liveStatus: document.getElementById("live-status"),
    docCount: document.getElementById("doc-count"),
    docList: document.getElementById("doc-list"),
    docListEmpty: document.getElementById("doc-list-empty"),
    readerEmpty: document.getElementById("reader-empty"),
    readerContent: document.getElementById("reader-content"),
    docTitle: document.getElementById("doc-title"),
    docMeta: document.getElementById("doc-meta"),
    editBtn: document.getElementById("edit-btn"),
    openFileLink: document.getElementById("open-file-link"),
    docReadView: document.getElementById("doc-read-view"),
    docMarkdownBody: document.getElementById("doc-markdown-body"),
    docPdfView: document.getElementById("doc-pdf-view"),
    docPdfFrame: document.getElementById("doc-pdf-frame"),
    docImageView: document.getElementById("doc-image-view"),
    docImage: document.getElementById("doc-image"),
    docImageCaption: document.getElementById("doc-image-caption"),
    docEditView: document.getElementById("doc-edit-view"),
    editForm: document.getElementById("edit-form"),
    editTextarea: document.getElementById("edit-textarea"),
    editError: document.getElementById("edit-error"),
    saveNoteBtn: document.getElementById("save-note-btn"),
    cancelEditBtn: document.getElementById("cancel-edit-btn"),
    newNoteDialog: document.getElementById("new-note-dialog"),
    closeNewNoteBtn: document.getElementById("close-new-note-btn"),
    cancelNewNoteBtn: document.getElementById("cancel-new-note-btn"),
    newNoteForm: document.getElementById("new-note-form"),
    newNoteTitleInput: document.getElementById("new-note-title-input"),
    newNoteFolderSelect: document.getElementById("new-note-folder-select"),
    newNoteTagsInput: document.getElementById("new-note-tags-input"),
    newNoteSummaryInput: document.getElementById("new-note-summary-input"),
    newNoteBodyInput: document.getElementById("new-note-body-input"),
    newNoteError: document.getElementById("new-note-error"),
    createNoteSubmitBtn: document.getElementById("create-note-submit-btn"),
  };

  function announce(message) {
    if (!els.liveStatus) return;
    // Ensure identical consecutive messages still trigger live-region mutations when needed.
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

  // ---- Theme management (system preference + accessible toggle) ----
  const darkMediaQuery = window.matchMedia("(prefers-color-scheme: dark)");

  function getStoredTheme() {
    try {
      const val = window.localStorage.getItem(THEME_STORAGE_KEY);
      return val === "light" || val === "dark" ? val : null;
    } catch {
      return null;
    }
  }

  function saveStoredTheme(theme) {
    try {
      window.localStorage.setItem(THEME_STORAGE_KEY, theme);
    } catch {
      // Ignore storage failures in restricted contexts.
    }
  }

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
    const stored = getStoredTheme();
    if (stored) {
      document.documentElement.setAttribute("data-theme", stored);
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
    saveStoredTheme(next);
    syncThemeButton();
    announce(next === "dark" ? "Switched to dark theme" : "Switched to light theme");
  }

  // ---- API helpers ----
  async function apiGet(url) {
    const response = await fetch(url, {
      method: "GET",
      headers: { Accept: "application/json" },
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      throw new Error(data.error || `Request failed (${response.status})`);
    }
    return data;
  }

  async function apiPost(url, payload) {
    const response = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        "X-RefVault-Token": state.csrfToken,
      },
      body: JSON.stringify(payload || {}),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      throw new Error(data.error || `Request failed (${response.status})`);
    }
    return data;
  }

  // ---- Select population (safe DOM via createElement + textContent) ----
  function populateFilterSelects() {
    const currentFolder = els.folderSelect.value;
    const currentTag = els.tagSelect.value;

    els.folderSelect.textContent = "";
    const allFoldersOpt = document.createElement("option");
    allFoldersOpt.value = "";
    allFoldersOpt.textContent = "All folders";
    els.folderSelect.appendChild(allFoldersOpt);

    for (const folder of state.folders) {
      const opt = document.createElement("option");
      opt.value = folder;
      opt.textContent = folder === "/" ? "Vault root (/)" : folder;
      els.folderSelect.appendChild(opt);
    }
    if (state.folders.includes(currentFolder)) {
      els.folderSelect.value = currentFolder;
    }

    els.tagSelect.textContent = "";
    const allTagsOpt = document.createElement("option");
    allTagsOpt.value = "";
    allTagsOpt.textContent = "All tags";
    els.tagSelect.appendChild(allTagsOpt);

    for (const tag of state.tags) {
      const opt = document.createElement("option");
      opt.value = tag;
      opt.textContent = `#${tag}`;
      els.tagSelect.appendChild(opt);
    }
    if (state.tags.includes(currentTag)) {
      els.tagSelect.value = currentTag;
    }

    // Populate New Note folder selector as well
    const prevDialogFolder = els.newNoteFolderSelect.value;
    els.newNoteFolderSelect.textContent = "";
    const rootOpt = document.createElement("option");
    rootOpt.value = "";
    rootOpt.textContent = "Vault root (/)";
    els.newNoteFolderSelect.appendChild(rootOpt);

    for (const folder of state.folders) {
      if (folder === "/") continue;
      const opt = document.createElement("option");
      opt.value = folder;
      opt.textContent = folder;
      els.newNoteFolderSelect.appendChild(opt);
    }
    if (prevDialogFolder && state.folders.includes(prevDialogFolder)) {
      els.newNoteFolderSelect.value = prevDialogFolder;
    }
  }

  // ---- Document list rendering ----
  function renderDocumentList() {
    els.docList.textContent = "";
    els.docCount.textContent = String(state.results.length);
    els.docListEmpty.hidden = state.results.length > 0;

    for (const item of state.results) {
      const li = document.createElement("li");
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "doc-item-btn";
      btn.dataset.path = item.rel_path;

      const isSelected = state.selectedPath === item.rel_path;
      if (isSelected) {
        btn.setAttribute("aria-current", "true");
      }

      const titleRow = document.createElement("span");
      titleRow.className = "doc-item-title-row";

      const titleSpan = document.createElement("span");
      titleSpan.className = "doc-item-title";
      titleSpan.textContent = item.title;
      titleRow.appendChild(titleSpan);

      if (isSelected) {
        const flag = document.createElement("span");
        flag.className = "doc-item-selected-flag";
        flag.textContent = "Selected";
        titleRow.appendChild(flag);
      }
      btn.appendChild(titleRow);

      const metaRow = document.createElement("span");
      metaRow.className = "doc-item-meta";

      const folderBadge = document.createElement("span");
      folderBadge.className = "meta-badge";
      folderBadge.textContent = item.folder === "/" ? "Root" : item.folder;
      metaRow.appendChild(folderBadge);

      const fmtBadge = document.createElement("span");
      fmtBadge.className = "meta-badge";
      fmtBadge.textContent = (item.fmt || "").replace(/^\./, "").toUpperCase() || "FILE";
      metaRow.appendChild(fmtBadge);

      if (item.updated) {
        const dateSpan = document.createElement("span");
        dateSpan.textContent = item.updated;
        metaRow.appendChild(dateSpan);
      }
      btn.appendChild(metaRow);

      if (item.snippet) {
        const snippetSpan = document.createElement("span");
        snippetSpan.className = "doc-item-snippet";
        snippetSpan.textContent = item.snippet;
        btn.appendChild(snippetSpan);
      }

      btn.addEventListener("click", () => {
        openDocument(item.rel_path, { announceOpen: true });
      });

      li.appendChild(btn);
      els.docList.appendChild(li);
    }
  }

  // ---- Reader & Editor rendering ----
  function exitEditMode() {
    state.isEditing = false;
    els.docEditView.hidden = true;
    els.docReadView.hidden = false;
    clearInlineError(els.editError);
    if (state.currentDoc && state.currentDoc.editable) {
      els.editBtn.hidden = false;
    }
  }

  function enterEditMode() {
    if (!state.currentDoc || !state.currentDoc.editable) return;
    state.isEditing = true;
    clearInlineError(els.editError);
    els.editTextarea.value = state.currentDoc.content || "";
    els.docReadView.hidden = true;
    els.docEditView.hidden = false;
    els.editBtn.hidden = true;
    els.editTextarea.focus();
    announce(`Editing ${state.currentDoc.title}`);
  }

  function renderDocumentView(doc) {
    state.currentDoc = doc;
    state.selectedPath = doc.rel_path;
    exitEditMode();

    els.readerEmpty.hidden = true;
    els.readerContent.hidden = false;

    els.docTitle.textContent = doc.title;
    document.title = `${doc.title} | ${state.vaultName}`;

    // Build metadata strip safely with DOM nodes
    els.docMeta.textContent = "";
    const pathBadge = document.createElement("span");
    pathBadge.className = "meta-badge";
    pathBadge.textContent = doc.rel_path;
    els.docMeta.appendChild(pathBadge);

    const fmtBadge = document.createElement("span");
    fmtBadge.className = "meta-badge";
    fmtBadge.textContent = (doc.fmt || "").replace(/^\./, "").toUpperCase() || "FILE";
    els.docMeta.appendChild(fmtBadge);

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

    // Reset viewer panes
    els.docMarkdownBody.hidden = true;
    els.docMarkdownBody.textContent = "";
    els.docPdfView.hidden = true;
    els.docPdfFrame.src = "about:blank";
    els.docImageView.hidden = true;
    els.docImage.removeAttribute("src");
    els.docImage.alt = "";
    els.docImageCaption.textContent = "";
    els.editBtn.hidden = !doc.editable;
    els.openFileLink.hidden = true;

    if (doc.kind === "markdown" || doc.kind === "text") {
      els.docMarkdownBody.hidden = false;
      // Server-sanitized HTML rendered exclusively by refvault.webui.render_markdown_safe
      els.docMarkdownBody.innerHTML = doc.html || "";
    } else if (doc.kind === "pdf" && doc.file_url) {
      els.docPdfView.hidden = false;
      els.docPdfFrame.title = `PDF preview: ${doc.title}`;
      els.docPdfFrame.src = doc.file_url;
      els.openFileLink.href = doc.file_url;
      els.openFileLink.textContent = "Open PDF in new tab";
      els.openFileLink.hidden = false;
    } else if (doc.kind === "image" && doc.file_url) {
      els.docImageView.hidden = false;
      els.docImage.src = doc.file_url;
      els.docImage.alt = doc.title;
      els.docImageCaption.textContent = `${doc.title} (${doc.rel_path})`;
      els.openFileLink.href = doc.file_url;
      els.openFileLink.textContent = "Open image in new tab";
      els.openFileLink.hidden = false;
    }

    renderDocumentList();
  }

  function resolveRelativeVaultPath(baseRelPath, linkTarget) {
    const baseParts = baseRelPath.split("/");
    baseParts.pop(); // remove filename
    const targetParts = linkTarget.split("/");
    const stack = [...baseParts];
    for (const part of targetParts) {
      if (!part || part === ".") continue;
      if (part === "..") {
        if (stack.length > 0) stack.pop();
      } else {
        stack.push(part);
      }
    }
    return stack.join("/");
  }

  // ---- Data loading actions ----
  async function loadMeta() {
    const meta = await apiGet("/api/meta");
    state.csrfToken = meta.csrf_token || "";
    state.vaultName = meta.vault_name || "Reference Vault";
    state.folders = Array.isArray(meta.folders) ? meta.folders : [];
    state.tags = Array.isArray(meta.tags) ? meta.tags : [];

    els.vaultHeading.textContent = state.vaultName;
    const total = Number(meta.total_documents || 0);
    els.vaultSubtitle.textContent = `${total} indexed ${total === 1 ? "document" : "documents"} • Local offline search`;
    populateFilterSelects();
  }

  async function runSearch({ announceResults = true, autoSelectFirst = false } = {}) {
    const q = els.searchInput.value.trim();
    const folder = els.folderSelect.value;
    const tag = els.tagSelect.value;

    const params = new URLSearchParams();
    if (q) params.set("q", q);
    if (folder) params.set("folder", folder);
    if (tag) params.set("tag", tag);

    const data = await apiGet(`/api/search?${params.toString()}`);
    state.results = Array.isArray(data.results) ? data.results : [];
    renderDocumentList();

    if (announceResults) {
      const n = state.results.length;
      const noun = n === 1 ? "document" : "documents";
      if (q) {
        announce(`Showing ${n} ${noun} for "${q}"`);
      } else {
        announce(`Showing ${n} ${noun}`);
      }
    }

    if (autoSelectFirst && state.results.length > 0 && !state.selectedPath) {
      await openDocument(state.results[0].rel_path, { announceOpen: false });
    }
  }

  async function openDocument(relPath, { announceOpen = true } = {}) {
    try {
      const doc = await apiGet(`/api/doc?path=${encodeURIComponent(relPath)}`);
      renderDocumentView(doc);
      if (announceOpen) {
        announce(`Opened ${doc.title}`);
      }
    } catch (err) {
      announce(`Failed to open document: ${err.message}`);
    }
  }

  async function saveCurrentNote(event) {
    event.preventDefault();
    if (!state.currentDoc) return;
    clearInlineError(els.editError);
    els.saveNoteBtn.disabled = true;

    try {
      const result = await apiPost("/api/save", {
        path: state.currentDoc.rel_path,
        content: els.editTextarea.value,
      });
      await loadMeta();
      await runSearch({ announceResults: false });
      if (result.document) {
        renderDocumentView(result.document);
      } else {
        await openDocument(state.currentDoc.rel_path, { announceOpen: false });
      }
      announce(`Saved ${state.currentDoc.title}`);
      els.editBtn.focus();
    } catch (err) {
      showInlineError(els.editError, err.message);
      announce(`Save failed: ${err.message}`);
    } finally {
      els.saveNoteBtn.disabled = false;
    }
  }

  async function handleReindex() {
    els.reindexBtn.disabled = true;
    try {
      const stats = await apiPost("/api/reindex", {});
      await loadMeta();
      await runSearch({ announceResults: false });
      if (state.selectedPath) {
        try {
          await openDocument(state.selectedPath, { announceOpen: false });
        } catch {
          // Selected file may have been removed externally.
        }
      }
      const total = Number(stats.total || 0);
      const ms = Math.round(Number(stats.elapsed_ms || 0));
      announce(
        `Reindexed ${total} ${total === 1 ? "document" : "documents"} in ${ms} ms`
      );
    } catch (err) {
      announce(`Reindex failed: ${err.message}`);
    } finally {
      els.reindexBtn.disabled = false;
    }
  }

  // ---- Native Modal Dialog ("New Note") ----
  function openNewNoteDialog() {
    state.lastDialogTrigger = document.activeElement instanceof HTMLElement
      ? document.activeElement
      : els.newNoteBtn;
    clearInlineError(els.newNoteError);
    els.newNoteForm.reset();

    // Default dialog folder to currently selected filter folder (if non-root)
    const activeFolder = els.folderSelect.value;
    if (activeFolder && activeFolder !== "/" && state.folders.includes(activeFolder)) {
      els.newNoteFolderSelect.value = activeFolder;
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

    els.createNoteSubmitBtn.disabled = true;
    try {
      const result = await apiPost("/api/save", {
        title,
        folder: els.newNoteFolderSelect.value,
        tags: els.newNoteTagsInput.value,
        summary: els.newNoteSummaryInput.value,
        body: els.newNoteBodyInput.value,
        create_only: true,
      });

      closeNewNoteDialog();
      await loadMeta();
      await runSearch({ announceResults: false });
      if (result.document) {
        renderDocumentView(result.document);
        announce(`Created ${result.document.title}`);
      } else {
        announce(`Created ${title}`);
      }
    } catch (err) {
      showInlineError(els.newNoteError, err.message);
    } finally {
      els.createNoteSubmitBtn.disabled = false;
    }
  }

  // ---- Event wiring ----
  function bindEvents() {
    els.themeToggleBtn.addEventListener("click", toggleTheme);
    els.reindexBtn.addEventListener("click", handleReindex);
    els.newNoteBtn.addEventListener("click", openNewNoteDialog);

    els.searchForm.addEventListener("submit", (event) => {
      event.preventDefault();
      clearTimeout(state.searchTimer);
      runSearch({ announceResults: true }).catch((err) => {
        announce(`Search error: ${err.message}`);
      });
    });

    els.searchInput.addEventListener("input", () => {
      clearTimeout(state.searchTimer);
      state.searchTimer = setTimeout(() => {
        runSearch({ announceResults: true }).catch((err) => {
          announce(`Search error: ${err.message}`);
        });
      }, 220);
    });

    els.folderSelect.addEventListener("change", () => {
      runSearch({ announceResults: true }).catch((err) => {
        announce(`Filter error: ${err.message}`);
      });
    });

    els.tagSelect.addEventListener("change", () => {
      runSearch({ announceResults: true }).catch((err) => {
        announce(`Filter error: ${err.message}`);
      });
    });

    els.clearFiltersBtn.addEventListener("click", () => {
      els.searchInput.value = "";
      els.folderSelect.value = "";
      els.tagSelect.value = "";
      runSearch({ announceResults: true }).catch((err) => {
        announce(`Reset error: ${err.message}`);
      });
      els.searchInput.focus();
    });

    els.editBtn.addEventListener("click", enterEditMode);
    els.cancelEditBtn.addEventListener("click", () => {
      exitEditMode();
      if (state.currentDoc) {
        announce(`Cancelled editing ${state.currentDoc.title}`);
      }
      els.editBtn.focus();
    });
    els.editForm.addEventListener("submit", saveCurrentNote);

    // Intercept relative vault links inside rendered Markdown
    els.docMarkdownBody.addEventListener("click", (event) => {
      const target = event.target instanceof Element
        ? event.target.closest("a[data-vault-link]")
        : null;
      if (!target || !state.currentDoc) return;
      event.preventDefault();
      const rawLink = target.getAttribute("data-vault-link") || "";
      const resolved = resolveRelativeVaultPath(state.currentDoc.rel_path, rawLink);
      if (resolved) {
        openDocument(resolved, { announceOpen: true });
      }
    });

    // Dialog close handlers + explicit focus return
    els.closeNewNoteBtn.addEventListener("click", closeNewNoteDialog);
    els.cancelNewNoteBtn.addEventListener("click", closeNewNoteDialog);
    els.newNoteForm.addEventListener("submit", handleCreateNote);

    // Close modal when clicking backdrop (outside the dialog surface)
    els.newNoteDialog.addEventListener("click", (event) => {
      if (event.target === els.newNoteDialog) {
        closeNewNoteDialog();
      }
    });

    // Return focus explicitly to the trigger button whenever the dialog closes (Escape, Close, Cancel, Backdrop)
    els.newNoteDialog.addEventListener("close", () => {
      const returnTarget = state.lastDialogTrigger || els.newNoteBtn;
      if (returnTarget && typeof returnTarget.focus === "function") {
        returnTarget.focus();
      }
      state.lastDialogTrigger = null;
    });
  }

  async function init() {
    initTheme();
    bindEvents();
    try {
      await loadMeta();
      await runSearch({ announceResults: true, autoSelectFirst: true });
    } catch (err) {
      announce(`Could not load vault: ${err.message}`);
    }
  }

  init();
})();
