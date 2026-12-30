/**
 * Node built-in test suite (`node --test tests/core.test.mjs`) for the
 * cdp-brain PWA JSON vault core engine (`cdp-brain.json` + `attachments/`).
 */

import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';
import { deflateSync } from 'node:zlib';

import {
  DEFAULT_FOLDERS,
  VAULT_SCHEMA_VERSION,
  cleanTitle,
  createItem,
  extractInlineTags,
  extractSummary,
  generateId,
  mergeVaultSnapshots,
  normalizeFolder,
  normalizeTags,
  renderIndexMarkdown,
  stripControlChars,
  stripUuidFromFileName,
  stripUuidTokens,
} from '../pwa/js/model.js';
import {
  _resetInMemoryStorageForTests,
  _seedRawItemForTests,
  _seedRawSettingsForTests,
  addChecklistItem,
  addNoteAttachment,
  cleanStoredItemTitles,
  consolidateOrphanNotionAttachments,
  deleteBlob,
  deleteItem,
  deleteTombstone,
  exportVaultBackup,
  getAllItems,
  getAllTombstones,
  getBlob,
  getItem,
  importVaultBackup,
  loadSettings,
  moveOrRenameItem,
  putBlob,
  putItem,
  putTombstone,
  removeChecklistItem,
  removeNoteAttachment,
  saveSettings,
  seedStarterVaultIfEmpty,
  toggleChecklistItem,
  toggleFavourite,
} from '../pwa/js/storage.js';
import { normalizeQueryTerms, searchItems } from '../pwa/js/search.js';
import { REDACTED_TOKEN, redactSensitiveLine, scanSensitive } from '../pwa/js/privacy.js';
import { extractPdfTextFromBuffer } from '../pwa/js/pdfText.js';
import {
  applyNotionImportPlan,
  notionMarkdownToPlainText,
  parseCsv,
  planNotionImport,
  readZipEntries,
  stripNotionUuid,
} from '../pwa/js/notionImport.js';
import { buildZipArchive, computeCrc32, exportVaultAsZip } from '../pwa/js/zipExport.js';
import {
  disconnectGoogleDrive,
  getDriveAuthState,
  isDriveConnected,
  syncWithGoogleDrive,
  trashDriveFileNow,
} from '../pwa/js/drive.js';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/**
 * Helper: build a minimal valid uncompressed or FlateDecode PDF containing text.
 */
function buildMinimalPdf(text, { compress = false, encrypted = false } = {}) {
  const escaped = text.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
  const contentStream = `BT /F1 12 Tf 72 720 Td (${escaped}) Tj ET`;
  const rawBytes = encoder.encode(contentStream);
  const streamBytes = compress ? new Uint8Array(deflateSync(rawBytes)) : rawBytes;
  const filterPart = compress ? '/Filter /FlateDecode ' : '';
  const encryptPart = encrypted ? '/Encrypt 9 0 R ' : '';

  const prefix = encoder.encode(
    `%PDF-1.4\n1 0 obj\n<< /Type /Catalog ${encryptPart}>>\nendobj\n2 0 obj\n<< ${filterPart}/Length ${streamBytes.byteLength} >>\nstream\n`
  );
  const suffix = encoder.encode('\nendstream\nendobj\n%%EOF\n');

  const out = new Uint8Array(prefix.byteLength + streamBytes.byteLength + suffix.byteLength);
  out.set(prefix, 0);
  out.set(streamBytes, prefix.byteLength);
  out.set(suffix, prefix.byteLength + streamBytes.byteLength);
  return out;
}

/**
 * Helper: in-memory Google Drive v3 API simulator for deterministic sync tests.
 */
function createMockDriveServer() {
  let idSeq = 1;
  const files = new Map(); // id -> { id, name, mimeType, parents, trashed, modifiedTime, content (string|Uint8Array) }
  const log = [];

  function seedFile({
    id = `drive-${idSeq++}`,
    name,
    mimeType,
    parents = [],
    trashed = false,
    modifiedTime = new Date().toISOString(),
    content = '',
  }) {
    const record = { id, name, mimeType, parents: [...parents], trashed, modifiedTime, content };
    files.set(id, record);
    return record;
  }

  function parseMultipart(body, contentType) {
    const match = /boundary=([^\s;]+)/i.exec(contentType || '');
    assert.ok(match, `Missing multipart boundary in ${contentType}`);
    const boundary = match[1];
    const bytes =
      body instanceof Uint8Array
        ? body
        : typeof body === 'string'
          ? encoder.encode(body)
          : new Uint8Array(body);

    const delimBytes = encoder.encode(`--${boundary}`);
    const positions = [];
    for (let i = 0; i <= bytes.length - delimBytes.length; i += 1) {
      let ok = true;
      for (let j = 0; j < delimBytes.length; j += 1) {
        if (bytes[i + j] !== delimBytes[j]) {
          ok = false;
          break;
        }
      }
      if (ok) positions.push(i);
    }
    assert.ok(positions.length >= 3, 'Expected 2 multipart sections');

    function extractPart(startIdx, endIdx) {
      let slice = bytes.subarray(startIdx + delimBytes.length, endIdx);
      if (slice[0] === 0x0d && slice[1] === 0x0a) slice = slice.subarray(2);
      // Trim trailing CRLF before next boundary
      if (slice.length >= 2 && slice[slice.length - 2] === 0x0d && slice[slice.length - 1] === 0x0a) {
        slice = slice.subarray(0, slice.length - 2);
      }
      // Split headers and body on \r\n\r\n
      for (let i = 0; i <= slice.length - 4; i += 1) {
        if (
          slice[i] === 0x0d &&
          slice[i + 1] === 0x0a &&
          slice[i + 2] === 0x0d &&
          slice[i + 3] === 0x0a
        ) {
          return {
            headers: decoder.decode(slice.subarray(0, i)),
            body: slice.subarray(i + 4),
          };
        }
      }
      throw new Error('Malformed multipart section');
    }

    const metaPart = extractPart(positions[0], positions[1]);
    const dataPart = extractPart(positions[1], positions[2]);
    const metadata = JSON.parse(decoder.decode(metaPart.body));
    return { metadata, dataBytes: new Uint8Array(dataPart.body), dataHeaders: dataPart.headers };
  }

  function jsonResponse(obj, status = 200) {
    return {
      ok: status >= 200 && status < 300,
      status,
      statusText: status === 200 ? 'OK' : 'Error',
      async json() {
        return obj;
      },
      async text() {
        return JSON.stringify(obj);
      },
    };
  }

  async function fetchImpl(url, options = {}) {
    const method = (options.method || 'GET').toUpperCase();
    const parsedUrl = new URL(url);
    const path = parsedUrl.pathname;
    log.push({ method, url, path });

    // Upload endpoints: POST /upload/drive/v3/files or PATCH /upload/drive/v3/files/:id
    if (path.startsWith('/upload/drive/v3/files')) {
      const { metadata, dataBytes } = parseMultipart(
        options.body,
        options.headers?.['Content-Type'] || options.headers?.['content-type']
      );
      const isJson = metadata.mimeType === 'application/json';
      const storedContent = isJson ? decoder.decode(dataBytes) : dataBytes;
      const nowIso = new Date().toISOString();

      if (method === 'POST') {
        const rec = seedFile({
          name: metadata.name,
          mimeType: metadata.mimeType,
          parents: metadata.parents || [],
          modifiedTime: nowIso,
          content: storedContent,
        });
        return jsonResponse({
          id: rec.id,
          name: rec.name,
          modifiedTime: rec.modifiedTime,
          size: String(dataBytes.byteLength),
          parents: rec.parents,
        });
      }

      if (method === 'PATCH') {
        const fileId = decodeURIComponent(path.split('/').pop());
        const existing = files.get(fileId);
        if (!existing) return jsonResponse({ error: 'Not found' }, 404);
        existing.name = metadata.name || existing.name;
        existing.mimeType = metadata.mimeType || existing.mimeType;
        existing.modifiedTime = nowIso;
        existing.content = storedContent;
        return jsonResponse({
          id: existing.id,
          name: existing.name,
          modifiedTime: existing.modifiedTime,
          size: String(dataBytes.byteLength),
          parents: existing.parents,
        });
      }
    }

    // Standard Drive API: /drive/v3/files...
    if (path === '/drive/v3/files' && method === 'POST') {
      const metadata = JSON.parse(options.body);
      const rec = seedFile({
        name: metadata.name,
        mimeType: metadata.mimeType,
        parents: metadata.parents || [],
      });
      return jsonResponse({ id: rec.id, name: rec.name, mimeType: rec.mimeType });
    }

    if (path === '/drive/v3/files' && method === 'GET') {
      const q = parsedUrl.searchParams.get('q') || '';
      const matched = [];
      for (const f of files.values()) {
        if (q.includes('trashed = false') && f.trashed) continue;
        const mimeMatch = /mimeType = '([^']+)'/.exec(q);
        if (mimeMatch && f.mimeType !== mimeMatch[1]) continue;
        const nameMatch = /name = '([^']+)'/.exec(q);
        if (nameMatch && f.name !== nameMatch[1]) continue;
        const parentMatch = /'([^']+)' in parents/.exec(q);
        if (parentMatch && !f.parents.includes(parentMatch[1])) continue;
        const size =
          typeof f.content === 'string'
            ? encoder.encode(f.content).byteLength
            : f.content.byteLength;
        matched.push({
          id: f.id,
          name: f.name,
          mimeType: f.mimeType,
          modifiedTime: f.modifiedTime,
          size: String(size),
          parents: f.parents,
        });
      }
      return jsonResponse({ files: matched });
    }

    const fileMatch = /^\/drive\/v3\/files\/([^/]+)$/.exec(path);
    if (fileMatch) {
      const fileId = decodeURIComponent(fileMatch[1]);
      const rec = files.get(fileId);
      if (!rec) return jsonResponse({ error: 'Not found' }, 404);

      if (method === 'GET' && parsedUrl.searchParams.get('alt') === 'media') {
        const bytes =
          typeof rec.content === 'string' ? encoder.encode(rec.content) : rec.content;
        return {
          ok: true,
          status: 200,
          statusText: 'OK',
          async text() {
            return typeof rec.content === 'string' ? rec.content : decoder.decode(rec.content);
          },
          async arrayBuffer() {
            return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
          },
        };
      }

      if (method === 'GET') {
        return jsonResponse({
          id: rec.id,
          name: rec.name,
          mimeType: rec.mimeType,
          trashed: rec.trashed,
        });
      }

      if (method === 'PATCH') {
        const patch = JSON.parse(options.body);
        if (typeof patch.trashed === 'boolean') {
          rec.trashed = patch.trashed;
        }
        return jsonResponse({ id: rec.id, trashed: rec.trashed });
      }
    }

    return jsonResponse({ error: `Unhandled ${method} ${url}` }, 400);
  }

  return { files, log, seedFile, fetchImpl };
}

beforeEach(async () => {
  _resetInMemoryStorageForTests();
  await disconnectGoogleDrive();
});

// ============================================================================
// 1. model.js
// ============================================================================

describe('model.js', () => {
  it('exports schema version, default folders, generateId, and stripControlChars', () => {
    assert.equal(VAULT_SCHEMA_VERSION, 1);
    assert.deepEqual(DEFAULT_FOLDERS, ['Home', 'Personal IDs', 'Taxes', 'Travel']);

    const id1 = generateId();
    const id2 = generateId();
    assert.ok(typeof id1 === 'string' && id1.length >= 16);
    assert.notEqual(id1, id2);

    assert.equal(stripControlChars('\ufeffHello\x00\x07\tWorld\nLine2'), 'Hello\tWorld\nLine2');
  });

  it('normalizes tags from arrays and comma/space strings with case-insensitive dedupe', () => {
    assert.deepEqual(normalizeTags('#Home, boiler  #home; MAINTENANCE'), [
      'Home',
      'boiler',
      'MAINTENANCE',
    ]);
    assert.deepEqual(normalizeTags(['#Travel', 'travel', '  packing ', '', '#Packing']), [
      'Travel',
      'packing',
    ]);
    assert.deepEqual(normalizeTags(null), []);
  });

  it('extracts inline #tags and summaries cleanly', () => {
    const text = '#tag1 #tag2\nKeep boiler pressure at 1.4 bar.\nSee https://example.com#frag and #123 and #Home';
    assert.deepEqual(extractInlineTags(text), ['tag1', 'tag2', 'Home']);
    assert.equal(extractSummary(text), 'Keep boiler pressure at 1.4 bar.');
    assert.equal(extractSummary('#onlytag #second'), '#onlytag #second');
  });

  it('creates normalized ItemRecords for notes, PDFs, and images', () => {
    const note = createItem({
      title: '  Boiler Notes  ',
      folder: '/Home/',
      tags: '#home, boiler, HOME',
      favourite: 1,
      body: 'Check cold pressure.\r\nReset if below 1 bar.',
    });
    assert.ok(note.id);
    assert.equal(note.kind, 'note');
    assert.equal(note.title, 'Boiler Notes');
    assert.equal(note.folder, 'Home');
    assert.deepEqual(note.tags, ['home', 'boiler']);
    assert.equal(note.favourite, true);
    assert.equal(note.summary, 'Check cold pressure.');
    assert.equal(note.attachment, null);
    assert.equal(note.dirty, false);
    assert.equal(note.source, 'local');

    const pdf = createItem({
      kind: 'pdf',
      folder: 'Taxes',
      attachment: {
        fileName: 'Receipt-2026.pdf',
        mimeType: 'application/pdf',
        size: 1024,
        driveFileId: 'drv-1',
        extractedText: 'Invoice total £120.00',
      },
    });
    assert.equal(pdf.title, 'Receipt-2026');
    assert.equal(pdf.summary, 'Invoice total £120.00');
    assert.equal(pdf.attachment.driveFileId, 'drv-1');

    const img = createItem({
      kind: 'image',
      title: 'Router Label',
      attachment: { fileName: 'router.jpg', mimeType: 'image/jpeg', size: 512 },
    });
    assert.equal(img.summary, 'Image attachment');
  });

  it('merges concurrent two-device edits, tombstones, 90-day pruning, and folder unions', () => {
    const nowMs = Date.parse('2026-12-29T12:00:00.000Z');
    const localSnapshot = {
      folders: ['Home', 'Work'],
      items: [
        createItem({
          id: 'item-local-newer',
          title: 'Local Edit Wins',
          folder: 'Work',
          body: 'Updated on phone',
          updatedAt: '2026-12-29T10:00:00.000Z',
          dirty: true,
        }),
        createItem({
          id: 'item-remote-newer',
          title: 'Old Local Title',
          folder: 'Home',
          body: 'Stale',
          updatedAt: '2026-12-28T08:00:00.000Z',
          dirty: false,
        }),
        createItem({
          id: 'item-deleted-remotely',
          title: 'Deleted on Mac',
          folder: 'Home',
          updatedAt: '2026-12-27T10:00:00.000Z',
        }),
        createItem({
          id: 'item-resurrected-locally',
          title: 'Re-edited after delete',
          folder: 'Home',
          updatedAt: '2026-12-29T09:00:00.000Z',
          dirty: true,
        }),
        createItem({
          id: 'item-local-only',
          title: 'Brand New Local',
          folder: 'Travel',
          updatedAt: '2026-12-29T11:00:00.000Z',
          dirty: true,
        }),
      ],
      tombstones: {
        'item-deleted-locally': '2026-12-29T08:00:00.000Z',
        'tomb-expired-100d': '2026-09-01T00:00:00.000Z',
      },
    };

    const remoteSnapshot = {
      folders: ['home', 'Taxes'],
      items: [
        createItem({
          id: 'item-local-newer',
          title: 'Older Remote',
          folder: 'Work',
          body: 'Old remote body',
          updatedAt: '2026-12-28T10:00:00.000Z',
        }),
        createItem({
          id: 'item-remote-newer',
          title: 'New Remote Title',
          folder: 'Home',
          favourite: true,
          body: 'Edited on Mac',
          updatedAt: '2026-12-29T11:30:00.000Z',
        }),
        createItem({
          id: 'item-deleted-locally',
          title: 'Should stay deleted',
          folder: 'Home',
          updatedAt: '2026-12-28T12:00:00.000Z',
        }),
        createItem({
          id: 'item-remote-only',
          title: 'Created on Mac',
          folder: 'Taxes',
          updatedAt: '2026-12-29T07:00:00.000Z',
        }),
      ],
      tombstones: {
        'item-deleted-remotely': '2026-12-29T06:00:00.000Z',
        'item-resurrected-locally': '2026-12-28T06:00:00.000Z',
      },
    };

    const merged = mergeVaultSnapshots(localSnapshot, remoteSnapshot, { nowMs });
    const byId = new Map(merged.items.map((i) => [i.id, i]));

    assert.equal(byId.get('item-local-newer')?.title, 'Local Edit Wins');
    assert.equal(byId.get('item-local-newer')?.dirty, true);

    assert.equal(byId.get('item-remote-newer')?.title, 'New Remote Title');
    assert.equal(byId.get('item-remote-newer')?.favourite, true);
    assert.equal(byId.get('item-remote-newer')?.dirty, false);
    assert.equal(byId.get('item-remote-newer')?.source, 'drive');

    assert.equal(byId.has('item-deleted-remotely'), false);
    assert.equal(byId.has('item-deleted-locally'), false);
    assert.equal(byId.get('item-resurrected-locally')?.title, 'Re-edited after delete');
    assert.equal(byId.get('item-remote-only')?.source, 'drive');
    assert.equal(byId.get('item-local-only')?.dirty, true);

    // Tombstones preserved for actual deletions, pruned after 90 days, removed for resurrected items
    assert.equal(merged.tombstones['item-deleted-remotely'], '2026-12-29T06:00:00.000Z');
    assert.equal(merged.tombstones['item-deleted-locally'], '2026-12-29T08:00:00.000Z');
    assert.equal(merged.tombstones['tomb-expired-100d'], undefined);
    assert.equal(merged.tombstones['item-resurrected-locally'], undefined);

    // Folders merged uniquely & sorted
    assert.deepEqual(merged.folders, ['Home', 'Taxes', 'Travel', 'Work']);

    // Stats accurate
    assert.deepEqual(merged.stats, {
      pulled: 1,
      updated: 1,
      deletedLocally: 1,
      keptLocal: 3,
    });
  });

  it('renders clean _index.md table with favourite star indicator', () => {
    const md = renderIndexMarkdown([
      createItem({
        id: '1',
        kind: 'note',
        title: 'Boiler | Notes',
        folder: 'Home',
        tags: ['home', 'boiler'],
        favourite: true,
        summary: 'Pressure 1.4 bar',
        updatedAt: '2026-12-29T08:00:00.000Z',
      }),
      createItem({
        id: '2',
        kind: 'pdf',
        title: 'Manual',
        folder: '/',
        attachment: { fileName: 'Manual.pdf', mimeType: 'application/pdf', size: 10 },
        updatedAt: '2026-12-28T08:00:00.000Z',
      }),
    ]);

    assert.ok(md.includes('| Title | Folder | Tags | Format | Updated | Summary |'));
    assert.ok(md.includes('| ★ Boiler \\| Notes | Home | #home #boiler | .txt | 2026-12-29 | Pressure 1.4 bar |'));
    assert.ok(md.includes('| Manual | / | — | .pdf | 2026-12-28 | (no embedded text) |'));
  });

  it('normalizes checklist and embedded attachments, summarizes checklist-only notes, and preserves them in LWW merge', () => {
    const checklistNote = createItem({
      id: 'chk-note',
      title: 'Packing List',
      folder: 'Travel',
      body: '',
      checklist: [
        { text: 'UK-to-EU\x00 plug adapter', done: true },
        { id: 'c-2', text: 'Boarding pass', done: 1 },
        { text: '   \x07  ', done: false },
        { id: 'c-3', text: 'Refillable water bottle', done: false },
        { id: 'c-4', text: 'Check departure platform', done: false },
      ],
      attachments: [
        {
          fileName: 'ticket.pdf',
          mimeType: 'application/pdf',
          size: 4096,
          extractedText: 'Carriage 12 Seat 44',
        },
      ],
      updatedAt: '2026-12-29T10:00:00.000Z',
    });

    assert.equal(checklistNote.checklist.length, 4);
    assert.ok(checklistNote.checklist[0].id);
    assert.equal(checklistNote.checklist[0].text, 'UK-to-EU plug adapter');
    assert.equal(checklistNote.checklist[0].done, true);
    assert.equal(checklistNote.checklist[1].id, 'c-2');
    assert.equal(checklistNote.checklist[1].done, true);
    assert.equal(checklistNote.checklist[2].done, false);
    assert.equal(checklistNote.attachment, null);
    assert.equal(checklistNote.attachments.length, 1);
    assert.ok(checklistNote.attachments[0].id);
    assert.equal(checklistNote.attachments[0].fileName, 'ticket.pdf');
    assert.equal(checklistNote.attachments[0].driveFileId, '');
    assert.ok(checklistNote.summary.startsWith('Checklist (2/4 done): UK-to-EU plug adapter'));

    // LWW merge preserves checklist & embedded attachments from winning revision
    const remoteNewer = createItem({
      ...checklistNote,
      checklist: [
        ...checklistNote.checklist.slice(0, 2),
        { id: 'c-3', text: 'Refillable water bottle', done: true },
        checklistNote.checklist[3],
      ],
      attachments: [
        { ...checklistNote.attachments[0], driveFileId: 'drv-emb-1' },
      ],
      updatedAt: '2026-12-29T11:00:00.000Z',
    });

    const merged = mergeVaultSnapshots(
      { items: [checklistNote], tombstones: {}, folders: ['Travel'] },
      { items: [remoteNewer], tombstones: {}, folders: ['Travel'] }
    );
    assert.equal(merged.items.length, 1);
    assert.equal(merged.items[0].checklist[2].done, true);
    assert.equal(merged.items[0].attachments[0].driveFileId, 'drv-emb-1');
  });
});

// ============================================================================
// 2. storage.js
// ============================================================================

describe('storage.js', () => {
  it('supports putItem, toggleFavourite, moveOrRenameItem, and deleteItem tombstones', async () => {
    const saved = await putItem({
      id: 'note-1',
      kind: 'note',
      title: 'Initial Title',
      folder: 'Home',
      tags: ['alpha'],
      favourite: false,
      body: 'Body text',
      updatedAt: '2026-01-01T00:00:00.000Z',
      dirty: false,
    });
    assert.equal(saved.id, 'note-1');
    assert.equal(saved.favourite, false);

    // toggleFavourite flips favourite, updates updatedAt, sets dirty=true
    const starred = await toggleFavourite('note-1');
    assert.equal(starred.favourite, true);
    assert.equal(starred.dirty, true);
    assert.notEqual(starred.updatedAt, '2026-01-01T00:00:00.000Z');
    assert.equal(await toggleFavourite('nonexistent'), null);

    // moveOrRenameItem updates title/folder/tags in place on the same id
    const moved = await moveOrRenameItem('note-1', {
      title: 'Renamed Note',
      folder: 'Travel',
      tags: '#travel, Packing',
    });
    assert.equal(moved.id, 'note-1');
    assert.equal(moved.title, 'Renamed Note');
    assert.equal(moved.folder, 'Travel');
    assert.deepEqual(moved.tags, ['travel', 'Packing']);
    assert.equal(moved.dirty, true);

    await assert.rejects(() => moveOrRenameItem('note-1', { title: '   ' }), /empty/i);
    await assert.rejects(() => moveOrRenameItem('missing-id', { title: 'X' }), /not found/i);

    // deleteItem records tombstone preserving attachment driveFileId
    await putItem({
      id: 'pdf-1',
      kind: 'pdf',
      title: 'Ticket',
      folder: 'Travel',
      attachment: {
        fileName: 'ticket.pdf',
        mimeType: 'application/pdf',
        size: 12,
        driveFileId: 'drv-ticket-99',
      },
    });
    await putBlob('pdf-1', new Uint8Array([1, 2, 3]));
    assert.ok(await getBlob('pdf-1'));

    const deleted = await deleteItem('pdf-1', { recordTombstone: true });
    assert.equal(deleted, true);
    assert.equal(await getItem('pdf-1'), null);

    const tombs = await getAllTombstones();
    assert.equal(tombs.length, 1);
    assert.equal(tombs[0].id, 'pdf-1');
    assert.equal(tombs[0].driveFileId, 'drv-ticket-99');

    await deleteBlob('pdf-1');
    assert.equal(await getBlob('pdf-1'), null);
    await deleteTombstone('pdf-1');
    assert.equal((await getAllTombstones()).length, 0);

    // recordTombstone: false leaves no tombstone
    await deleteItem('note-1', { recordTombstone: false });
    assert.equal((await getAllTombstones()).length, 0);
  });

  it('seeds 4 starter items with Boiler Manual Notes pre-starred and zero privacy false positives', async () => {
    const seeded1 = await seedStarterVaultIfEmpty();
    assert.equal(seeded1, true);

    const seeded2 = await seedStarterVaultIfEmpty();
    assert.equal(seeded2, false);

    const items = await getAllItems();
    assert.equal(items.length, 4);

    const boiler = items.find((i) => i.title === 'Boiler Manual Notes');
    assert.ok(boiler);
    assert.equal(boiler.folder, 'Home');
    assert.equal(boiler.favourite, true);

    const eurostar = items.find((i) => i.title === 'Eurostar Packing Checklist');
    assert.ok(eurostar);
    assert.equal(eurostar.folder, 'Travel');
    assert.equal(eurostar.checklist.length, 4);
    assert.equal(eurostar.checklist.filter((c) => c.done).length, 1);
    assert.equal(eurostar.checklist.filter((c) => !c.done).length, 3);

    const folders = new Set(items.map((i) => i.folder));
    assert.ok(folders.has('/'));
    assert.ok(folders.has('Home'));
    assert.ok(folders.has('Travel'));
    assert.ok(folders.has('Taxes'));

    for (const item of items) {
      const text = [item.body, ...(item.checklist || []).map((c) => c.text)].join('\n');
      const findings = scanSensitive(text, item.title);
      assert.deepEqual(findings, [], `Starter item "${item.title}" triggered privacy scanner`);
    }
  });

  it('round-trips v1 backups and migrates legacy documents backups', async () => {
    await putItem({
      id: 'item-a',
      kind: 'note',
      title: 'Note A',
      folder: 'Home',
      tags: ['home'],
      favourite: true,
      body: 'Hello world',
    });
    await putItem({
      id: 'item-b',
      kind: 'pdf',
      title: 'Bill',
      folder: 'Taxes',
      attachment: { fileName: 'bill.pdf', mimeType: 'application/pdf', size: 4, extractedText: 'Total £10' },
    });
    await putBlob('item-b', new Uint8Array([37, 80, 68, 70]));
    await putTombstone({ id: 'old-deleted', deletedAt: '2026-12-20T00:00:00.000Z', driveFileId: 'drv-old' });
    saveSettings({ googleClientId: 'cid-123', customFolders: ['Recipes'] });

    const backupJson = await exportVaultBackup();
    _resetInMemoryStorageForTests();

    const restored = await importVaultBackup(backupJson);
    assert.equal(restored.importedItems, 2);
    assert.equal(restored.importedBlobs, 1);
    assert.equal(restored.importedTombstones, 1);

    const restoredItemA = await getItem('item-a');
    assert.equal(restoredItemA.favourite, true);
    const restoredBlob = await getBlob('item-b');
    assert.deepEqual(new Uint8Array(await restoredBlob.arrayBuffer()), new Uint8Array([37, 80, 68, 70]));
    assert.equal(loadSettings().googleClientId, 'cid-123');
    assert.ok(loadSettings().customFolders.includes('Recipes'));

    // Legacy `documents` backup format migration
    _resetInMemoryStorageForTests();
    const legacyBackup = JSON.stringify({
      version: 1,
      settings: { googleClientId: 'legacy-cid', theme: 'dark' },
      documents: [
        {
          relPath: 'Home/Paint.txt',
          folder: 'Home',
          title: 'Paint',
          tags: ['decor'],
          format: '.txt',
          body: 'Kitchen walls: Dulux Almond White',
          mtimeMs: Date.parse('2026-05-01T10:00:00.000Z'),
        },
        {
          relPath: 'Taxes/Receipt.pdf',
          folder: 'Taxes',
          title: 'Receipt',
          tags: [],
          format: '.pdf',
          pdfText: 'Stationery £25',
          size: 3,
          mtimeMs: Date.parse('2026-05-02T10:00:00.000Z'),
        },
      ],
      blobs: [
        {
          relPath: 'Taxes/Receipt.pdf',
          mimeType: 'application/pdf',
          base64: Buffer.from([1, 2, 3]).toString('base64'),
        },
      ],
    });

    const legacyResult = await importVaultBackup(legacyBackup);
    assert.equal(legacyResult.importedItems, 2);
    assert.equal(legacyResult.importedBlobs, 1);

    const migratedItems = await getAllItems();
    const migratedPdf = migratedItems.find((i) => i.kind === 'pdf');
    assert.ok(migratedPdf);
    assert.equal(migratedPdf.attachment.extractedText, 'Stationery £25');
    const migratedBlob = await getBlob(migratedPdf.id);
    assert.deepEqual(new Uint8Array(await migratedBlob.arrayBuffer()), new Uint8Array([1, 2, 3]));
    assert.equal(loadSettings().googleClientId, 'legacy-cid');
    assert.equal(loadSettings().theme, 'dark');
  });

  it('migrates legacy refvault_pwa_settings_v1 and never persists OAuth tokens', () => {
    const store = new Map();
    const origLocalStorage = globalThis.localStorage;
    globalThis.localStorage = {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, String(v)),
      removeItem: (k) => store.delete(k),
    };

    try {
      store.set(
        'refvault_pwa_settings_v1',
        JSON.stringify({
          googleClientId: 'migrated-client-id.apps.googleusercontent.com',
          vaultFolderName: 'cdp-brain',
          theme: 'light',
          accessToken: 'SHOULD_NEVER_BE_KEPT',
        })
      );

      const loaded = loadSettings();
      assert.equal(loaded.googleClientId, 'migrated-client-id.apps.googleusercontent.com');
      assert.equal(loaded.theme, 'light');
      assert.equal('accessToken' in loaded, false);
      assert.ok(store.has('cdp_brain_settings_v1'));

      const saved = saveSettings({
        vaultJsonFileId: 'json-file-42',
        accessToken: 'secret-token-should-be-dropped',
      });
      assert.equal(saved.vaultJsonFileId, 'json-file-42');
      assert.equal('accessToken' in saved, false);
      assert.equal(store.get('cdp_brain_settings_v1').includes('secret-token'), false);
    } finally {
      if (origLocalStorage === undefined) {
        delete globalThis.localStorage;
      } else {
        globalThis.localStorage = origLocalStorage;
      }
    }
  });

  it('supports toggleChecklistItem, addChecklistItem, and removeChecklistItem with dirty & summary updates', async () => {
    await putItem({
      id: 'chk-1',
      kind: 'note',
      title: 'Weekend Errands',
      folder: 'Home',
      body: '',
      checklist: [{ id: 'c-1', text: 'Buy milk', done: false }],
      updatedAt: '2026-01-01T00:00:00.000Z',
      dirty: false,
    });

    const added = await addChecklistItem('chk-1', 'Pick up parcel');
    assert.equal(added.checklist.length, 2);
    assert.equal(added.checklist[1].text, 'Pick up parcel');
    assert.equal(added.checklist[1].done, false);
    assert.equal(added.dirty, true);
    assert.notEqual(added.updatedAt, '2026-01-01T00:00:00.000Z');
    assert.ok(added.summary.includes('Checklist (0/2 done)'));

    const toggled = await toggleChecklistItem('chk-1', 'c-1');
    assert.equal(toggled.checklist[0].done, true);
    assert.equal(toggled.dirty, true);
    assert.ok(toggled.summary.includes('Checklist (1/2 done)'));

    const secondId = toggled.checklist[1].id;
    const removed = await removeChecklistItem('chk-1', secondId);
    assert.equal(removed.checklist.length, 1);
    assert.equal(removed.checklist[0].id, 'c-1');
    assert.ok(removed.summary.includes('Checklist (1/1 done)'));

    assert.equal(await toggleChecklistItem('missing-item', 'c-1'), null);
    assert.equal(await toggleChecklistItem('chk-1', 'missing-check'), null);
    assert.equal(await addChecklistItem('chk-1', '   '), null);
    assert.equal(await removeChecklistItem('chk-1', 'missing-check'), null);
  });

  it('supports addNoteAttachment, removeNoteAttachment, deleteItem cleanup, and backup round-trip with embedded blobs', async () => {
    await putItem({
      id: 'note-att',
      kind: 'note',
      title: 'Trip Notes',
      folder: 'Travel',
      body: 'Hotel booking and map attached.',
      checklist: [{ id: 'c-trip', text: 'Print boarding pass', done: false }],
      dirty: false,
    });

    const pdfBytes = buildMinimalPdf('Embedded Eurostar Booking Confirmation');
    const { item: withPdf, attachment: pdfAtt } = await addNoteAttachment(
      'note-att',
      {
        fileName: 'eurostar-booking.pdf',
        mimeType: 'application/pdf',
        size: pdfBytes.byteLength,
        extractedText: 'Embedded Eurostar Booking Confirmation',
      },
      new Blob([pdfBytes], { type: 'application/pdf' })
    );
    assert.equal(withPdf.attachments.length, 1);
    assert.equal(withPdf.dirty, true);
    assert.equal(pdfAtt.fileName, 'eurostar-booking.pdf');
    assert.equal(pdfAtt.driveFileId, '');
    const storedPdf = await getBlob(pdfAtt.id);
    assert.deepEqual(new Uint8Array(await storedPdf.arrayBuffer()), pdfBytes);

    const imgBytes = new Uint8Array([137, 80, 78, 71, 1, 2, 3, 4]);
    const { attachment: imgAtt } = await addNoteAttachment(
      'note-att',
      { fileName: 'platform-map.png', mimeType: 'image/png', size: imgBytes.byteLength },
      imgBytes
    );

    // Round-trip backup preserves checklist + embedded attachment metadata + blobs keyed by att.id
    const backupJson = await exportVaultBackup();
    _resetInMemoryStorageForTests();
    const restored = await importVaultBackup(backupJson);
    assert.equal(restored.importedItems, 1);
    assert.equal(restored.importedBlobs, 2);

    const restoredNote = await getItem('note-att');
    assert.equal(restoredNote.checklist.length, 1);
    assert.equal(restoredNote.attachments.length, 2);
    assert.deepEqual(
      new Uint8Array(await (await getBlob(pdfAtt.id)).arrayBuffer()),
      pdfBytes
    );
    assert.deepEqual(
      new Uint8Array(await (await getBlob(imgAtt.id)).arrayBuffer()),
      imgBytes
    );

    // Simulate synced driveFileIds on both embedded attachments
    await putItem({
      ...restoredNote,
      attachments: [
        { ...restoredNote.attachments[0], driveFileId: 'drv-emb-pdf' },
        { ...restoredNote.attachments[1], driveFileId: 'drv-emb-img' },
      ],
    });

    // removeNoteAttachment removes metadata, deletes blob, records Drive tombstone
    const afterRemove = await removeNoteAttachment('note-att', pdfAtt.id, { recordTombstone: true });
    assert.equal(afterRemove.attachments.length, 1);
    assert.equal(afterRemove.dirty, true);
    assert.equal(await getBlob(pdfAtt.id), null);
    const tombsAfterRemove = await getAllTombstones();
    assert.ok(tombsAfterRemove.some((t) => t.id === pdfAtt.id && t.driveFileId === 'drv-emb-pdf'));

    // deleteItem cleans up remaining embedded attachment blobs & records their Drive tombstones
    const deleted = await deleteItem('note-att', { recordTombstone: true });
    assert.equal(deleted, true);
    assert.equal(await getBlob(imgAtt.id), null);
    const tombsAfterDelete = await getAllTombstones();
    assert.ok(tombsAfterDelete.some((t) => t.id === 'note-att'));
    assert.ok(tombsAfterDelete.some((t) => t.id === imgAtt.id && t.driveFileId === 'drv-emb-img'));

    await assert.rejects(
      () => addNoteAttachment('nonexistent-note', { fileName: 'x.pdf' }, new Uint8Array([1])),
      /not found/i
    );
  });
});

// ============================================================================
// 3. search.js
// ============================================================================

describe('search.js', () => {
  const sampleItems = [
    createItem({
      id: 'i-1',
      kind: 'note',
      title: 'Boiler Manual Notes',
      folder: 'Home',
      tags: ['home', 'boiler'],
      favourite: false,
      body: 'Reset the boiler if pressure drops below 1.0 bar.',
    }),
    createItem({
      id: 'i-2',
      kind: 'note',
      title: 'Winter Checklist',
      folder: 'Home',
      tags: ['maintenance'],
      favourite: true,
      body: 'Check the boiler and bleed radiators before frost.',
    }),
    createItem({
      id: 'i-3',
      kind: 'pdf',
      title: 'St-Pancras Ticket',
      folder: 'Travel',
      tags: ['eurostar'],
      favourite: true,
      attachment: {
        fileName: 'eurostar-2026.pdf',
        mimeType: 'application/pdf',
        size: 100,
        extractedText: 'Departure platform 9 London St-Pancras to Paris Gare du Nord.',
      },
    }),
    createItem({
      id: 'i-4',
      kind: 'note',
      title: 'Root Guide',
      folder: '/',
      tags: ['guide'],
      favourite: false,
      body: 'Welcome guide at root level.',
    }),
  ];

  it('normalizes quoted phrases, hyphens, diacritics, and unmatched quotes safely', () => {
    assert.deepEqual(normalizeQueryTerms('"Gare du Nord" St-Pancras café'), {
      phrases: ['gare du nord'],
      terms: ['st', 'pancras', 'cafe'],
    });
    assert.deepEqual(normalizeQueryTerms('"unbalanced quote'), {
      phrases: [],
      terms: ['unbalanced', 'quote'],
    });
  });

  it('ranks title matches higher than body matches and searches PDF extractedText', () => {
    const boilerHits = searchItems(sampleItems, 'boiler');
    assert.equal(boilerHits.length, 2);
    assert.equal(boilerHits[0].item.id, 'i-1'); // title match beats body-only match

    const pdfHits = searchItems(sampleItems, '"Gare du Nord" St-Pancras');
    assert.equal(pdfHits.length, 1);
    assert.equal(pdfHits[0].item.id, 'i-3');
    assert.ok(pdfHits[0].snippet.includes('Gare du Nord'));
  });

  it('supports favouritesOnly, favouritesFirst pinning, folder, and tag filters', () => {
    const browsePinned = searchItems(sampleItems, '', { favouritesFirst: true });
    assert.equal(browsePinned[0].item.favourite, true);
    assert.equal(browsePinned[1].item.favourite, true);
    assert.equal(browsePinned[2].item.favourite, false);

    const browseUnpinned = searchItems(sampleItems, '', { favouritesFirst: false });
    assert.equal(browseUnpinned[0].item.folder, '/'); // root first when not pinning favs

    const favOnly = searchItems(sampleItems, '', { favouritesOnly: true });
    assert.equal(favOnly.length, 2);
    assert.ok(favOnly.every((r) => r.item.favourite));

    const rootOnly = searchItems(sampleItems, '', { folder: '/' });
    assert.deepEqual(
      rootOnly.map((r) => r.item.id),
      ['i-4']
    );

    const tagFiltered = searchItems(sampleItems, '', { tag: '#EUROSTAR' });
    assert.deepEqual(
      tagFiltered.map((r) => r.item.id),
      ['i-3']
    );
  });

  it('searches checklist items and embedded note attachment fileName and extractedText', () => {
    const richItems = [
      ...sampleItems,
      createItem({
        id: 'i-5',
        kind: 'note',
        title: 'Paris Trip Plan',
        folder: 'Travel',
        body: 'Weekend getaway notes.',
        checklist: [
          { id: 'c-1', text: 'Pack rechargeable powerbank', done: false },
          { id: 'c-2', text: 'Reserve Louvre morning slot', done: true },
        ],
        attachments: [
          {
            id: 'att-hotel',
            fileName: 'marais-hotel-voucher.pdf',
            mimeType: 'application/pdf',
            size: 2048,
            extractedText: 'Check-in starts at 15:00 Rue des Rosiers confirmation',
          },
        ],
      }),
    ];

    const checklistHits = searchItems(richItems, 'powerbank');
    assert.equal(checklistHits.length, 1);
    assert.equal(checklistHits[0].item.id, 'i-5');
    assert.ok(checklistHits[0].snippet.includes('powerbank'));

    const embeddedPdfHits = searchItems(richItems, '"Rue des Rosiers"');
    assert.equal(embeddedPdfHits.length, 1);
    assert.equal(embeddedPdfHits[0].item.id, 'i-5');
    assert.ok(embeddedPdfHits[0].snippet.includes('Rue des Rosiers'));

    const embeddedFileNameHits = searchItems(richItems, 'marais voucher');
    assert.equal(embeddedFileNameHits.length, 1);
    assert.equal(embeddedFileNameHits[0].item.id, 'i-5');
  });
});

// ============================================================================
// 4. privacy.js & 5. pdfText.js
// ============================================================================

describe('privacy.js and pdfText.js', () => {
  it('detects sensitive personal data and always redacts raw secrets', () => {
    const secretLine = 'National Insurance number: QQ 12 34 56 C\npassword: MyUltraSecretPassword99';
    const findings = scanSensitive(secretLine, 'Personal.txt');
    const rules = new Set(findings.map((f) => f.rule));
    assert.ok(rules.has('uk_ni'));
    assert.ok(rules.has('secret_credential'));
    for (const f of findings) {
      assert.equal(f.redactedExcerpt.includes('QQ 12 34 56 C'), false);
      assert.equal(f.redactedExcerpt.includes('MyUltraSecretPassword99'), false);
      assert.ok(f.redactedExcerpt.includes(REDACTED_TOKEN));
    }

    assert.equal(redactSensitiveLine('-----BEGIN RSA PRIVATE KEY-----'), '[REDACTED PRIVATE KEY]');
    assert.deepEqual(scanSensitive('Boiler pressure is 1.4 bar when cold.', 'Boiler.txt'), []);
  });

  it('extracts text from uncompressed and FlateDecode PDFs and handles corrupt/encrypted PDFs cleanly', async () => {
    const plainPdf = buildMinimalPdf('Annual boiler service certificate');
    assert.equal(await extractPdfTextFromBuffer(plainPdf), 'Annual boiler service certificate');

    const compressedPdf = buildMinimalPdf('Eurostar return ticket London', { compress: true });
    assert.equal(await extractPdfTextFromBuffer(compressedPdf), 'Eurostar return ticket London');

    const encryptedPdf = buildMinimalPdf('Secret content', { encrypted: true });
    assert.equal(await extractPdfTextFromBuffer(encryptedPdf), '');

    assert.equal(await extractPdfTextFromBuffer(encoder.encode('not a pdf')), '');
  });
});

// ============================================================================
// 6. notionImport.js & 7. zipExport.js
// ============================================================================

describe('notionImport.js and zipExport.js', () => {
  it('imports nested Notion ZIP into JSON items + blobs with CSV tags, PDF text, and privacy gate', async () => {
    assert.equal(
      stripNotionUuid('Home Maintenance a1b2c3d4e5f60718293a4b5c6d7e8f90.md'),
      'Home Maintenance.md'
    );

    const csvRows = parseCsv('Name,Tags\n"Boiler Guide","home, urgent"\n');
    assert.equal(csvRows.length, 1);
    assert.equal(csvRows[0].name, 'Boiler Guide');

    const converted = notionMarkdownToPlainText(
      '---\ntitle: Test\n---\n# Heading\n**Bold** text with [PDF](Manual%20a1b2c3d4e5f60718293a4b5c6d7e8f90.pdf)'
    );
    assert.ok(converted.includes('Heading'));
    assert.ok(converted.includes('Bold text with Attachment: Manual.pdf'));

    const pdfBytes = buildMinimalPdf('Warranty valid until 2029');
    const innerZip = buildZipArchive([
      {
        path: 'ExportRoot/Home a1b2c3d4e5f60718293a4b5c6d7e8f90/Boiler Guide 11111111222222223333333344444444.md',
        data: '# Boiler Guide\nCheck pressure monthly.\n[Manual](Manual%20aaaaaaaabbbbbbbbccccccccdddddddd.pdf)\n#heating',
      },
      {
        path: 'ExportRoot/Home a1b2c3d4e5f60718293a4b5c6d7e8f90/Manual aaaaaaaabbbbbbbbccccccccdddddddd.pdf',
        data: pdfBytes,
      },
      {
        path: 'ExportRoot/Private 55555555666666667777777788888888/Secret.md',
        data: 'api_key: super-secret-key-9999',
      },
      {
        path: 'ExportRoot/metadata.csv',
        data: 'Name,Tags\nBoiler Guide,"boiler, maintenance"\n',
      },
    ]);
    const outerZip = buildZipArchive([{ path: 'Export-part-1.zip', data: innerZip }]);

    const entries = await readZipEntries(outerZip);
    const plan = planNotionImport(entries);
    assert.equal(plan.notes.length, 2);
    assert.equal(plan.embeddedAttachmentCount, 1);
    assert.equal(plan.attachments.length, 0);
    assert.equal(plan.sensitiveNotes.length, 1);

    const res = await applyNotionImportPlan(plan, {
      allowSensitive: false,
      putItem,
      putBlob,
    });
    assert.equal(res.importedNotes, 1);
    assert.equal(res.importedAttachments, 1);
    assert.equal(res.importedEmbeddedAttachments, 1);
    assert.equal(res.importedStandaloneAttachments, 0);
    assert.equal(res.skippedSensitive, 1);

    const items = await getAllItems();
    assert.equal(items.length, 1);
    const noteItem = items[0];

    assert.equal(noteItem.kind, 'note');
    assert.equal(noteItem.title, 'Boiler Guide');
    assert.equal(noteItem.folder, 'Home');
    assert.deepEqual(noteItem.tags, ['heating', 'boiler', 'maintenance']);
    assert.ok(noteItem.body.includes('Attachment: Manual.pdf'));

    assert.equal(noteItem.attachments.length, 1);
    const embeddedPdf = noteItem.attachments[0];
    assert.equal(embeddedPdf.fileName, 'Manual.pdf');
    assert.equal(embeddedPdf.mimeType, 'application/pdf');
    assert.equal(embeddedPdf.extractedText, 'Warranty valid until 2029');
    const storedPdfBlob = await getBlob(embeddedPdf.id);
    assert.ok(storedPdfBlob);
    assert.equal(storedPdfBlob.size, pdfBytes.byteLength);
  });

  it('computes standard CRC-32 and exports JSON items as plain .txt + PDF + _index.md ZIP', async () => {
    assert.equal(computeCrc32(encoder.encode('123456789')), 0xcbf43926);

    const pdfBytes = buildMinimalPdf('Receipt PDF body');
    await putItem({
      id: 'exp-note',
      kind: 'note',
      title: 'Boiler Notes',
      folder: 'Home',
      tags: ['home', 'boiler'],
      favourite: true,
      body: 'Pressure 1.4 bar',
    });
    await putItem({
      id: 'exp-pdf',
      kind: 'pdf',
      title: 'Receipt',
      folder: 'Taxes',
      attachment: { fileName: 'Receipt.pdf', mimeType: 'application/pdf', size: pdfBytes.byteLength },
    });
    await putBlob('exp-pdf', new Blob([pdfBytes], { type: 'application/pdf' }));

    const exported = await exportVaultAsZip({ getAllItems, getBlob, includeIndexMd: true });
    assert.match(exported.filename, /^cdp-brain-\d{4}-\d{2}-\d{2}\.zip$/);
    assert.equal(exported.fileCount, 3);

    const unzipped = await readZipEntries(exported.bytes);
    const byPath = new Map(unzipped.map((e) => [e.path, e]));

    assert.ok(byPath.has('Home/Boiler Notes.txt'));
    assert.ok(byPath.has('Taxes/Receipt.pdf'));
    assert.ok(byPath.has('_index.md'));

    const noteText = decoder.decode(byPath.get('Home/Boiler Notes.txt').bytes);
    assert.ok(noteText.includes('Pressure 1.4 bar'));
    assert.ok(noteText.includes('#home #boiler'));

    assert.deepEqual(byPath.get('Taxes/Receipt.pdf').bytes, pdfBytes);

    const indexText = decoder.decode(byPath.get('_index.md').bytes);
    assert.ok(indexText.includes('★ Boiler Notes'));
  });

  it('exports note checklists as [x]/[ ] lines and embedded attachment blobs alongside the note', async () => {
    const boardingPdf = buildMinimalPdf('Eurostar Coach 7 Seat 19');
    const mapPng = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);

    await putItem({
      id: 'note-with-extras',
      kind: 'note',
      title: 'Eurostar Trip',
      folder: 'Travel',
      tags: ['travel', 'eurostar'],
      body: 'Meet at St Pancras 60 minutes early.',
      checklist: [
        { id: 'c1', text: 'UK-to-EU plug adapter', done: true },
        { id: 'c2', text: 'Boarding pass', done: false },
      ],
    });
    await addNoteAttachment(
      'note-with-extras',
      {
        fileName: 'boarding-pass.pdf',
        mimeType: 'application/pdf',
        size: boardingPdf.byteLength,
        extractedText: 'Eurostar Coach 7 Seat 19',
      },
      new Blob([boardingPdf], { type: 'application/pdf' })
    );
    await addNoteAttachment(
      'note-with-extras',
      {
        fileName: 'station-map.png',
        mimeType: 'image/png',
        size: mapPng.byteLength,
      },
      mapPng
    );

    const exported = await exportVaultAsZip({ getAllItems, getBlob, includeIndexMd: true });
    assert.equal(exported.fileCount, 4);

    const unzipped = await readZipEntries(exported.bytes);
    const byPath = new Map(unzipped.map((e) => [e.path, e]));

    assert.ok(byPath.has('Travel/Eurostar Trip.txt'));
    assert.ok(byPath.has('Travel/boarding-pass.pdf'));
    assert.ok(byPath.has('Travel/station-map.png'));
    assert.ok(byPath.has('_index.md'));

    const noteText = decoder.decode(byPath.get('Travel/Eurostar Trip.txt').bytes);
    assert.ok(noteText.includes('Meet at St Pancras 60 minutes early.'));
    assert.ok(noteText.includes('[x] UK-to-EU plug adapter'));
    assert.ok(noteText.includes('[ ] Boarding pass'));
    assert.ok(noteText.includes('#travel #eurostar'));

    assert.deepEqual(byPath.get('Travel/boarding-pass.pdf').bytes, boardingPdf);
    assert.deepEqual(byPath.get('Travel/station-map.png').bytes, mapPng);
  });
});

// ============================================================================
// 8. drive.js
// ============================================================================

describe('drive.js', () => {
  it('exposes safe in-memory auth state and trashDriveFileNow PATCH helper', async () => {
    assert.equal(isDriveConnected(), false);
    assert.deepEqual(getDriveAuthState(), { connected: false, expiresAt: 0 });

    const drive = createMockDriveServer();
    const rec = drive.seedFile({ name: 'old.pdf', mimeType: 'application/pdf', content: new Uint8Array([1]) });

    assert.equal(await trashDriveFileNow(rec.id, { fetchImpl: drive.fetchImpl }), false); // not connected
    const trashed = await trashDriveFileNow(rec.id, {
      fetchImpl: drive.fetchImpl,
      tokenOverride: 'test-token',
    });
    assert.equal(trashed, true);
    assert.equal(drive.files.get(rec.id).trashed, true);
  });

  it('performs single-file cdp-brain.json sync, two-device merge, attachment upload/download, and tombstone Drive Trash', async () => {
    const drive = createMockDriveServer();
    const rootFolder = drive.seedFile({
      id: 'root-folder-1',
      name: 'cdp-brain',
      mimeType: 'application/vnd.google-apps.folder',
    });
    const attFolder = drive.seedFile({
      id: 'att-folder-1',
      name: 'attachments',
      mimeType: 'application/vnd.google-apps.folder',
      parents: [rootFolder.id],
    });
    const remotePdfBytes = buildMinimalPdf('Remote train ticket PDF');
    const remotePdfFile = drive.seedFile({
      id: 'drv-remote-pdf',
      name: 'train.pdf',
      mimeType: 'application/pdf',
      parents: [attFolder.id],
      content: remotePdfBytes,
    });
    const toBeTrashedPdf = drive.seedFile({
      id: 'drv-old-pdf',
      name: 'obsolete.pdf',
      mimeType: 'application/pdf',
      parents: [attFolder.id],
      content: new Uint8Array([9, 8, 7]),
    });

    const remoteJsonPayload = {
      schemaVersion: 1,
      updatedAt: '2026-12-29T10:00:00.000Z',
      folders: ['Home', 'Travel'],
      items: [
        createItem({
          id: 'shared-note',
          kind: 'note',
          title: 'Shared Note (Remote Older)',
          folder: 'Home',
          body: 'Old text from Mac',
          updatedAt: '2026-12-28T10:00:00.000Z',
        }),
        createItem({
          id: 'remote-pdf-item',
          kind: 'pdf',
          title: 'Train Ticket',
          folder: 'Travel',
          favourite: true,
          attachment: {
            fileName: 'train.pdf',
            mimeType: 'application/pdf',
            size: remotePdfBytes.byteLength,
            driveFileId: remotePdfFile.id,
            extractedText: '',
          },
          updatedAt: '2026-12-29T09:00:00.000Z',
        }),
        createItem({
          id: 'deleted-pdf-item',
          kind: 'pdf',
          title: 'Obsolete',
          folder: 'Home',
          attachment: {
            fileName: 'obsolete.pdf',
            mimeType: 'application/pdf',
            size: 3,
            driveFileId: toBeTrashedPdf.id,
          },
          updatedAt: '2026-12-20T09:00:00.000Z',
        }),
      ],
      tombstones: {},
    };
    const remoteJsonFile = drive.seedFile({
      id: 'drv-vault-json',
      name: 'cdp-brain.json',
      mimeType: 'application/json',
      parents: [rootFolder.id],
      content: JSON.stringify(remoteJsonPayload),
    });

    // Local device state: edited shared-note, added a new local PDF, deleted deleted-pdf-item
    await putItem({
      id: 'shared-note',
      kind: 'note',
      title: 'Shared Note (Local Newer)',
      folder: 'Home',
      tags: ['synced'],
      body: 'New text from Android',
      updatedAt: '2026-12-29T11:00:00.000Z',
      dirty: true,
    });
    const localImgBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
    await putItem({
      id: 'local-img-item',
      kind: 'image',
      title: 'Meter Photo',
      folder: 'Home',
      attachment: {
        fileName: 'meter.png',
        mimeType: 'image/png',
        size: localImgBytes.byteLength,
      },
      updatedAt: '2026-12-29T11:05:00.000Z',
      dirty: true,
    });
    await putBlob('local-img-item', new Blob([localImgBytes], { type: 'image/png' }));
    await putTombstone({
      id: 'deleted-pdf-item',
      deletedAt: '2026-12-29T11:10:00.000Z',
      driveFileId: toBeTrashedPdf.id,
    });

    const result = await syncWithGoogleDrive({
      folderName: 'cdp-brain',
      fetchImpl: drive.fetchImpl,
      tokenOverride: 'test-token',
    });

    assert.equal(result.folderId, rootFolder.id);
    assert.equal(result.pulled, 1); // remote-pdf-item
    assert.equal(result.pushed, 2); // shared-note + local-img-item
    assert.equal(result.trashed, 1); // drv-old-pdf trashed
    assert.deepEqual(result.blockedSensitive, []);
    assert.deepEqual(result.warnings, []);

    // Verify deleted PDF was trashed on Drive
    assert.equal(drive.files.get(toBeTrashedPdf.id).trashed, true);

    // Verify cdp-brain.json was updated in 1 single PATCH upload call
    const jsonUploads = drive.log.filter(
      (entry) => entry.path === `/upload/drive/v3/files/${remoteJsonFile.id}` && entry.method === 'PATCH'
    );
    assert.equal(jsonUploads.length, 1);

    const updatedRemoteJson = JSON.parse(drive.files.get(remoteJsonFile.id).content);
    const remoteIds = new Set(updatedRemoteJson.items.map((i) => i.id));
    assert.ok(remoteIds.has('shared-note'));
    assert.ok(remoteIds.has('remote-pdf-item'));
    assert.ok(remoteIds.has('local-img-item'));
    assert.equal(remoteIds.has('deleted-pdf-item'), false);
    assert.ok(updatedRemoteJson.tombstones['deleted-pdf-item']);

    // Verify local image was uploaded into attachments/ and its driveFileId was saved
    const syncedImg = await getItem('local-img-item');
    assert.equal(syncedImg.dirty, false);
    assert.equal(syncedImg.source, 'drive');
    assert.ok(syncedImg.attachment.driveFileId);
    const uploadedDriveImg = drive.files.get(syncedImg.attachment.driveFileId);
    assert.ok(uploadedDriveImg);
    assert.deepEqual(uploadedDriveImg.parents, [attFolder.id]);
    assert.deepEqual(uploadedDriveImg.content, localImgBytes);

    // Verify remote PDF blob was downloaded locally AND extractedText populated
    const pulledPdf = await getItem('remote-pdf-item');
    assert.equal(pulledPdf.favourite, true);
    assert.equal(pulledPdf.attachment.extractedText, 'Remote train ticket PDF');
    const pulledPdfBlob = await getBlob('remote-pdf-item');
    assert.deepEqual(new Uint8Array(await pulledPdfBlob.arrayBuffer()), remotePdfBytes);

    // Settings saved with vaultFolderId, vaultJsonFileId, lastSyncAt
    const settings = loadSettings();
    assert.equal(settings.vaultFolderId, rootFolder.id);
    assert.equal(settings.vaultJsonFileId, remoteJsonFile.id);
    assert.ok(settings.lastSyncAt);
  });

  it('blocks dirty sensitive items by default and uploads them when allowSensitive is true', async () => {
    const drive = createMockDriveServer();

    await putItem({
      id: 'clean-note',
      kind: 'note',
      title: 'Clean Note',
      folder: 'Home',
      body: 'Paint code: Dulux White',
      dirty: true,
    });
    await putItem({
      id: 'sensitive-note',
      kind: 'note',
      title: 'Bank Details',
      folder: 'Personal IDs',
      body: 'National Insurance: QQ 12 34 56 C',
      dirty: true,
    });
    const secretPdfBytes = buildMinimalPdf('Passport number 998877665');
    await putItem({
      id: 'sensitive-pdf',
      kind: 'pdf',
      title: 'Passport Scan',
      folder: 'Personal IDs',
      attachment: {
        fileName: 'passport.pdf',
        mimeType: 'application/pdf',
        size: secretPdfBytes.byteLength,
        extractedText: 'Passport number 998877665',
      },
      dirty: true,
    });
    await putBlob('sensitive-pdf', new Blob([secretPdfBytes], { type: 'application/pdf' }));

    // First sync: allowSensitive = false -> sensitive note & PDF blocked
    const res1 = await syncWithGoogleDrive({
      folderName: 'cdp-brain',
      allowSensitive: false,
      fetchImpl: drive.fetchImpl,
      tokenOverride: 'test-token',
    });

    assert.equal(res1.pushed, 1);
    assert.equal(res1.blockedSensitive.length, 2);
    assert.equal((await getItem('clean-note')).dirty, false);
    assert.equal((await getItem('sensitive-note')).dirty, true);
    assert.equal((await getItem('sensitive-pdf')).dirty, true);
    assert.equal((await getItem('sensitive-pdf')).attachment.driveFileId, '');

    // Verify remote cdp-brain.json does NOT contain sensitive items
    const jsonFile = Array.from(drive.files.values()).find((f) => f.name === 'cdp-brain.json');
    assert.ok(jsonFile);
    const parsed1 = JSON.parse(jsonFile.content);
    assert.deepEqual(
      parsed1.items.map((i) => i.id),
      ['clean-note']
    );

    // Second sync: allowSensitive = true -> previously blocked items now upload
    const res2 = await syncWithGoogleDrive({
      folderName: 'cdp-brain',
      allowSensitive: true,
      fetchImpl: drive.fetchImpl,
      tokenOverride: 'test-token',
    });

    assert.equal(res2.pushed, 2);
    assert.equal(res2.blockedSensitive.length, 0);
    assert.equal((await getItem('sensitive-note')).dirty, false);
    assert.equal((await getItem('sensitive-pdf')).dirty, false);
    assert.ok((await getItem('sensitive-pdf')).attachment.driveFileId);

    const parsed2 = JSON.parse(jsonFile.content);
    assert.equal(parsed2.items.length, 3);
  });

  it('re-downloads attachment blobs on forceFullSync while preserving dirty local edits', async () => {
    const drive = createMockDriveServer();
    const rootFolder = drive.seedFile({
      id: 'root-f',
      name: 'cdp-brain',
      mimeType: 'application/vnd.google-apps.folder',
    });
    const attFolder = drive.seedFile({
      id: 'att-f',
      name: 'attachments',
      mimeType: 'application/vnd.google-apps.folder',
      parents: [rootFolder.id],
    });
    const freshBytes = new Uint8Array([10, 20, 30, 40]);
    const attFile = drive.seedFile({
      id: 'drv-img-1',
      name: 'photo.png',
      mimeType: 'image/png',
      parents: [attFolder.id],
      content: freshBytes,
    });
    drive.seedFile({
      id: 'drv-json-1',
      name: 'cdp-brain.json',
      mimeType: 'application/json',
      parents: [rootFolder.id],
      content: JSON.stringify({
        schemaVersion: 1,
        folders: ['Home'],
        items: [
          createItem({
            id: 'img-1',
            kind: 'image',
            title: 'Photo',
            folder: 'Home',
            attachment: {
              fileName: 'photo.png',
              mimeType: 'image/png',
              size: freshBytes.byteLength,
              driveFileId: attFile.id,
            },
            updatedAt: '2026-12-28T00:00:00.000Z',
          }),
          createItem({
            id: 'dirty-note',
            kind: 'note',
            title: 'Old Remote Note',
            folder: 'Home',
            body: 'Old remote',
            updatedAt: '2026-12-28T00:00:00.000Z',
          }),
        ],
        tombstones: {},
      }),
    });

    // Seed stale local blob for img-1 and newer dirty local edit for dirty-note
    await putItem({
      id: 'img-1',
      kind: 'image',
      title: 'Photo',
      folder: 'Home',
      attachment: {
        fileName: 'photo.png',
        mimeType: 'image/png',
        size: 1,
        driveFileId: attFile.id,
      },
      updatedAt: '2026-12-28T00:00:00.000Z',
      dirty: false,
      source: 'drive',
    });
    await putBlob('img-1', new Uint8Array([0]));
    await putItem({
      id: 'dirty-note',
      kind: 'note',
      title: 'Fresh Local Edit',
      folder: 'Home',
      body: 'Keep my local edit',
      updatedAt: '2026-12-29T12:00:00.000Z',
      dirty: true,
    });

    const res = await syncWithGoogleDrive({
      folderName: 'cdp-brain',
      forceFullSync: true,
      fetchImpl: drive.fetchImpl,
      tokenOverride: 'test-token',
    });

    assert.equal(res.pushed, 1);
    assert.equal((await getItem('dirty-note')).title, 'Fresh Local Edit');
    const refreshedBlob = await getBlob('img-1');
    assert.deepEqual(new Uint8Array(await refreshedBlob.arrayBuffer()), freshBytes);
  });

  it('syncs embedded note attachments across two devices (upload, download, PDF extraction, and Drive Trash)', async () => {
    const drive = createMockDriveServer();
    const pdfBytes = buildMinimalPdf('Embedded Flight Itinerary London to Paris');
    const photoBytes = new Uint8Array([137, 80, 78, 71, 42, 43, 44, 45]);

    // Device A: create a note with checklist + two embedded attachments and sync
    await putItem({
      id: 'travel-note',
      kind: 'note',
      title: 'Paris Weekend',
      folder: 'Travel',
      body: 'Hotel and boarding pass inside.',
      checklist: [
        { id: 'c-a', text: 'Pack plug adapter', done: true },
        { id: 'c-b', text: 'Confirm taxi', done: false },
      ],
      dirty: true,
    });
    const { attachment: pdfAtt } = await addNoteAttachment(
      'travel-note',
      {
        fileName: 'itinerary.pdf',
        mimeType: 'application/pdf',
        size: pdfBytes.byteLength,
        extractedText: '',
      },
      new Blob([pdfBytes], { type: 'application/pdf' })
    );
    const { attachment: photoAtt } = await addNoteAttachment(
      'travel-note',
      {
        fileName: 'hotel-front.png',
        mimeType: 'image/png',
        size: photoBytes.byteLength,
      },
      photoBytes
    );

    const resA = await syncWithGoogleDrive({
      folderName: 'cdp-brain',
      fetchImpl: drive.fetchImpl,
      tokenOverride: 'test-token',
    });
    assert.equal(resA.pushed, 1);
    assert.deepEqual(resA.warnings, []);
    assert.deepEqual(resA.blockedSensitive, []);

    const syncedNoteA = await getItem('travel-note');
    assert.equal(syncedNoteA.attachments.length, 2);
    const syncedPdfAtt = syncedNoteA.attachments.find((a) => a.id === pdfAtt.id);
    const syncedPhotoAtt = syncedNoteA.attachments.find((a) => a.id === photoAtt.id);
    assert.ok(syncedPdfAtt.driveFileId);
    assert.ok(syncedPhotoAtt.driveFileId);

    // Verify both binaries were uploaded into attachments/
    const attFolder = Array.from(drive.files.values()).find((f) => f.name === 'attachments');
    assert.ok(attFolder);
    assert.deepEqual(drive.files.get(syncedPdfAtt.driveFileId).parents, [attFolder.id]);
    assert.deepEqual(drive.files.get(syncedPhotoAtt.driveFileId).parents, [attFolder.id]);

    // Device B: fresh local storage syncs and downloads checklist + embedded blobs + extracts PDF text
    _resetInMemoryStorageForTests();
    const resB = await syncWithGoogleDrive({
      folderName: 'cdp-brain',
      fetchImpl: drive.fetchImpl,
      tokenOverride: 'test-token',
    });
    assert.equal(resB.pulled, 1);
    assert.deepEqual(resB.warnings, []);

    const noteB = await getItem('travel-note');
    assert.equal(noteB.checklist.length, 2);
    assert.equal(noteB.checklist[0].done, true);
    assert.equal(noteB.attachments.length, 2);
    assert.equal(
      noteB.attachments.find((a) => a.id === pdfAtt.id).extractedText,
      'Embedded Flight Itinerary London to Paris'
    );
    assert.deepEqual(
      new Uint8Array(await (await getBlob(pdfAtt.id)).arrayBuffer()),
      pdfBytes
    );
    assert.deepEqual(
      new Uint8Array(await (await getBlob(photoAtt.id)).arrayBuffer()),
      photoBytes
    );

    // Device B removes the photo attachment and syncs -> remote photo trashed on Drive
    await removeNoteAttachment('travel-note', photoAtt.id, { recordTombstone: true });
    const resB2 = await syncWithGoogleDrive({
      folderName: 'cdp-brain',
      fetchImpl: drive.fetchImpl,
      tokenOverride: 'test-token',
    });
    assert.equal(resB2.trashed, 1);
    assert.equal(drive.files.get(syncedPhotoAtt.driveFileId).trashed, true);
    assert.equal(drive.files.get(syncedPdfAtt.driveFileId).trashed, false);
  });

  it('blocks dirty notes when sensitive data appears in checklist text or embedded attachment extractedText/fileName', async () => {
    const drive = createMockDriveServer();

    await putItem({
      id: 'sens-checklist',
      kind: 'note',
      title: 'Router Setup',
      folder: 'Home',
      body: 'Router checklist',
      checklist: [{ id: 'c-sec', text: 'password: SuperSecretRouter99', done: false }],
      dirty: true,
    });

    await putItem({
      id: 'sens-emb-text',
      kind: 'note',
      title: 'HR Letter',
      folder: 'Personal IDs',
      body: 'See attached PDF.',
      dirty: true,
    });
    const niPdfBytes = buildMinimalPdf('National Insurance: QQ 12 34 56 C');
    const { attachment: niAtt } = await addNoteAttachment(
      'sens-emb-text',
      {
        fileName: 'letter.pdf',
        mimeType: 'application/pdf',
        size: niPdfBytes.byteLength,
        extractedText: 'National Insurance: QQ 12 34 56 C',
      },
      new Blob([niPdfBytes], { type: 'application/pdf' })
    );

    await putItem({
      id: 'sens-emb-name',
      kind: 'note',
      title: 'Trip Docs',
      folder: 'Travel',
      body: 'Scans attached.',
      dirty: true,
    });
    const { attachment: passportAtt } = await addNoteAttachment(
      'sens-emb-name',
      {
        fileName: 'passport-copy.pdf',
        mimeType: 'application/pdf',
        size: 4,
        extractedText: '',
      },
      new Uint8Array([37, 80, 68, 70])
    );

    // First sync with allowSensitive = false: all 3 blocked, zero embedded blobs uploaded
    const res1 = await syncWithGoogleDrive({
      folderName: 'cdp-brain',
      allowSensitive: false,
      fetchImpl: drive.fetchImpl,
      tokenOverride: 'test-token',
    });
    assert.equal(res1.pushed, 0);
    assert.equal(res1.blockedSensitive.length, 3);
    assert.equal((await getItem('sens-emb-text')).attachments[0].driveFileId, '');
    assert.equal((await getItem('sens-emb-name')).attachments[0].driveFileId, '');

    // Second sync with allowSensitive = true: all 3 notes & embedded blobs upload cleanly
    const res2 = await syncWithGoogleDrive({
      folderName: 'cdp-brain',
      allowSensitive: true,
      fetchImpl: drive.fetchImpl,
      tokenOverride: 'test-token',
    });
    assert.equal(res2.pushed, 3);
    assert.equal(res2.blockedSensitive.length, 0);
    assert.ok((await getItem('sens-emb-text')).attachments.find((a) => a.id === niAtt.id).driveFileId);
    assert.ok(
      (await getItem('sens-emb-name')).attachments.find((a) => a.id === passportAtt.id).driveFileId
    );
  });
});

// ============================================================================
// 9. UUID title trimming & startup cleanup (v0.10.1)
// ============================================================================

describe('UUID title trimming & startup cleanup', () => {
  it('strips 32-hex Notion IDs, _all suffixes, and hyphenated UUIDs while preserving ordinary titles', () => {
    assert.equal(
      stripUuidTokens('Boiler Manual 2997733075bc8088bb46c75511b3ed58'),
      'Boiler Manual'
    );
    assert.equal(
      stripUuidTokens('Boiler_Manual_2997733075bc8088bb46c75511b3ed58'),
      'Boiler_Manual'
    );
    assert.equal(
      stripUuidTokens('Boiler-Manual-2997733075bc8088bb46c75511b3ed58'),
      'Boiler-Manual'
    );
    assert.equal(
      stripUuidTokens('Recipes 2997733075bc8088bb46c75511b3ed58_all'),
      'Recipes'
    );
    assert.equal(
      stripUuidTokens('Recipes 2997733075bc8088bb46c75511b3ed58 all'),
      'Recipes'
    );
    assert.equal(
      stripUuidTokens('Notes 29977330-75bc-8088-bb46-c75511b3ed58'),
      'Notes'
    );
    assert.equal(
      stripUuidTokens('Notes (2997733075bc8088bb46c75511b3ed58)'),
      'Notes'
    );
    assert.equal(
      stripUuidTokens('Notes [29977330-75bc-8088-bb46-c75511b3ed58]'),
      'Notes'
    );
    assert.equal(
      stripUuidTokens('2997733075bc8088bb46c75511b3ed58 - Boiler Manual'),
      'Boiler Manual'
    );
    assert.equal(
      stripUuidTokens('Boiler Manual 2997733075bc8088bb46c75511b3ed58 (1)'),
      'Boiler Manual (1)'
    );
    assert.equal(stripUuidTokens('2997733075bc8088bb46c75511b3ed58'), '');

    // Preserves non-UUID numbers, dates, serials, short hex hashes, and punctuation
    assert.equal(stripUuidTokens('Warranty WB992814'), 'Warranty WB992814');
    assert.equal(stripUuidTokens('Tax Return 2026-12-29'), 'Tax Return 2026-12-29');
    assert.equal(stripUuidTokens('Commit deadbeef12345678'), 'Commit deadbeef12345678');
    assert.equal(stripUuidTokens('--- Draft ---'), '--- Draft ---');

    // cleanTitle falls back to body summary or 'Untitled' when title is purely a UUID
    assert.equal(
      cleanTitle('2997733075bc8088bb46c75511b3ed58', '#home\nCall plumber Monday'),
      'Call plumber Monday'
    );
    assert.equal(cleanTitle('2997733075bc8088bb46c75511b3ed58', ''), 'Untitled');

    // stripUuidFromFileName keeps extensions intact
    assert.equal(
      stripUuidFromFileName('Boiler_Manual_2997733075bc8088bb46c75511b3ed58.md'),
      'Boiler_Manual.md'
    );
    assert.equal(
      stripUuidFromFileName('2997733075bc8088bb46c75511b3ed58.pdf'),
      'Untitled.pdf'
    );

    // normalizeFolder & createItem trim UUIDs automatically
    assert.equal(
      normalizeFolder('Home 2997733075bc8088bb46c75511b3ed58/Kitchen a1b2c3d4e5f60718293a4b5c6d7e8f90'),
      'Home/Kitchen'
    );
    assert.equal(normalizeFolder('2997733075bc8088bb46c75511b3ed58'), '/');

    const item = createItem({
      title: 'Meeting Notes 2997733075bc8088bb46c75511b3ed58',
      folder: 'Work 29977330-75bc-8088-bb46-c75511b3ed58',
      body: 'Discuss Q1 roadmap.',
    });
    assert.equal(item.title, 'Meeting Notes');
    assert.equal(item.folder, 'Work');

    const untitled = createItem({
      title: '2997733075bc8088bb46c75511b3ed58',
      body: 'Dentist appointment at 10am',
    });
    assert.equal(untitled.title, 'Dentist appointment at 10am');
  });

  it('handles underscore, _all, hyphenated, and UUID-only filenames during Notion import', () => {
    const plan = planNotionImport([
      {
        path: 'Recipes_2997733075bc8088bb46c75511b3ed58_all.md',
        bytes: encoder.encode('# Recipes\nPasta sauce'),
      },
      {
        path: 'Travel 29977330-75bc-8088-bb46-c75511b3ed58/2997733075bc8088bb46c75511b3ed58.md',
        bytes: encoder.encode('# Lisbon Hotel\nCheck-in 15:00'),
      },
      {
        path: 'Receipts_a1b2c3d4e5f60718293a4b5c6d7e8f90/Invoice_2997733075bc8088bb46c75511b3ed58.pdf',
        bytes: buildMinimalPdf('Paid in full'),
      },
    ]);

    const titles = plan.notes.map((n) => n.title).sort();
    assert.deepEqual(titles, ['Lisbon Hotel', 'Recipes']);
    const lisbon = plan.notes.find((n) => n.title === 'Lisbon Hotel');
    assert.equal(lisbon.folder, 'Travel');

    assert.equal(plan.attachments.length, 1);
    assert.equal(plan.attachments[0].title, 'Invoice');
    assert.equal(plan.attachments[0].folder, 'Receipts');
  });

  it('cleanStoredItemTitles cleans existing stored items, bumps updatedAt, marks dirty, and cleans customFolders', async () => {
    const oldIso = '2026-06-01T12:00:00.000Z';
    _seedRawItemForTests({
      id: 'legacy-uuid-note',
      kind: 'note',
      title: 'Grocery List 2997733075bc8088bb46c75511b3ed58',
      folder: 'Home 2997733075bc8088bb46c75511b3ed58',
      tags: ['home'],
      favourite: false,
      body: 'Milk and bread',
      summary: 'Milk and bread',
      checklist: [],
      attachment: null,
      attachments: [],
      createdAt: oldIso,
      updatedAt: oldIso,
      dirty: false,
      source: 'drive',
    });
    _seedRawItemForTests({
      id: 'already-clean-note',
      kind: 'note',
      title: 'Warranty WB992814',
      folder: 'Home',
      tags: [],
      favourite: false,
      body: 'Valid for 5 years',
      summary: 'Valid for 5 years',
      checklist: [],
      attachment: null,
      attachments: [],
      createdAt: oldIso,
      updatedAt: oldIso,
      dirty: false,
      source: 'drive',
    });
    _seedRawSettingsForTests({
      customFolders: ['Recipes 2997733075bc8088bb46c75511b3ed58', 'Home'],
    });

    const firstPass = await cleanStoredItemTitles();
    assert.equal(firstPass.cleanedItems, 1);
    assert.equal(firstPass.cleanedFolders, 1);

    const cleanedNote = await getItem('legacy-uuid-note');
    assert.equal(cleanedNote.title, 'Grocery List');
    assert.equal(cleanedNote.folder, 'Home');
    assert.equal(cleanedNote.dirty, true);
    assert.ok(Date.parse(cleanedNote.updatedAt) > Date.parse(oldIso));

    const untouchedNote = await getItem('already-clean-note');
    assert.equal(untouchedNote.title, 'Warranty WB992814');
    assert.equal(untouchedNote.updatedAt, oldIso);
    assert.equal(untouchedNote.dirty, false);

    assert.deepEqual(loadSettings().customFolders, ['Recipes', 'Home']);

    // Idempotent on second run
    const secondPass = await cleanStoredItemTitles();
    assert.equal(secondPass.cleanedItems, 0);
    assert.equal(secondPass.cleanedFolders, 0);
  });

  it('rewrites remote Drive cdp-brain.json when remote items still contain UUID suffixes', async () => {
    const drive = createMockDriveServer();
    const rootFolder = drive.seedFile({
      id: 'root-uuid-clean',
      name: 'cdp-brain',
      mimeType: 'application/vnd.google-apps.folder',
    });
    drive.seedFile({
      id: 'att-uuid-clean',
      name: 'attachments',
      mimeType: 'application/vnd.google-apps.folder',
      parents: [rootFolder.id],
    });
    const remoteJson = drive.seedFile({
      id: 'json-uuid-clean',
      name: 'cdp-brain.json',
      mimeType: 'application/json',
      parents: [rootFolder.id],
      content: JSON.stringify({
        schemaVersion: 1,
        updatedAt: '2026-06-01T10:00:00.000Z',
        folders: ['Home'],
        items: [
          {
            id: 'remote-uuid-1',
            kind: 'note',
            title: 'Car Service 2997733075bc8088bb46c75511b3ed58',
            folder: 'Home',
            tags: ['car'],
            favourite: false,
            body: 'Oil change at 40k miles',
            summary: 'Oil change at 40k miles',
            checklist: [],
            attachment: null,
            attachments: [],
            createdAt: '2026-06-01T10:00:00.000Z',
            updatedAt: '2026-06-01T10:00:00.000Z',
          },
        ],
        tombstones: {},
      }),
    });

    await syncWithGoogleDrive({
      folderName: 'cdp-brain',
      fetchImpl: drive.fetchImpl,
      tokenOverride: 'test-token',
    });

    const localItem = await getItem('remote-uuid-1');
    assert.equal(localItem.title, 'Car Service');

    const updatedRemote = JSON.parse(drive.files.get(remoteJson.id).content);
    assert.equal(updatedRemote.items[0].title, 'Car Service');
  });
});

// ============================================================================
// 10. Embedded Notion attachments & startup consolidation (v0.11.0)
// ============================================================================

describe('Embedded Notion attachments & consolidation', () => {
  it('embeds Markdown images, HTML <img>, and sibling-folder assets into parent notes while keeping loose files standalone', async () => {
    const pngBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3]);
    const jpgBytes = new Uint8Array([255, 216, 255, 224, 9, 8, 7]);
    const svgBytes = encoder.encode('<svg xmlns="http://www.w3.org/2000/svg"></svg>');
    const loosePdfBytes = buildMinimalPdf('Standalone tax statement');

    const plan = planNotionImport([
      {
        path: 'Home/Kitchen Remodel 2997733075bc8088bb46c75511b3ed58.md',
        bytes: encoder.encode(
          '# Kitchen Remodel\n![tile](Kitchen%20Remodel%202997733075bc8088bb46c75511b3ed58/tile.png)\n<img src="Kitchen%20Remodel%202997733075bc8088bb46c75511b3ed58/diagram.svg" />'
        ),
      },
      {
        path: 'Home/Kitchen Remodel 2997733075bc8088bb46c75511b3ed58/tile.png',
        bytes: pngBytes,
      },
      {
        path: 'Home/Kitchen Remodel 2997733075bc8088bb46c75511b3ed58/diagram.svg',
        bytes: svgBytes,
      },
      {
        // Unreferenced image sitting directly inside the note's Notion sibling asset folder
        path: 'Home/Kitchen Remodel 2997733075bc8088bb46c75511b3ed58/extra-swatch.jpg',
        bytes: jpgBytes,
      },
      {
        // Loose unlinked PDF stays standalone
        path: 'Taxes/Statement 2026.pdf',
        bytes: loosePdfBytes,
      },
    ]);

    assert.equal(plan.notes.length, 1);
    assert.equal(plan.embeddedAttachmentCount, 3);
    assert.equal(plan.notes[0].embeddedAttachments.length, 3);
    assert.equal(plan.attachments.length, 1);
    assert.equal(plan.attachments[0].title, 'Statement 2026');

    const res = await applyNotionImportPlan(plan, {
      allowSensitive: false,
      putItem,
      putBlob,
    });
    assert.equal(res.importedNotes, 1);
    assert.equal(res.importedEmbeddedAttachments, 3);
    assert.equal(res.importedStandaloneAttachments, 1);
    assert.equal(res.importedAttachments, 4);

    const items = await getAllItems();
    assert.equal(items.length, 2);

    const kitchen = items.find((i) => i.kind === 'note');
    assert.equal(kitchen.title, 'Kitchen Remodel');
    assert.equal(kitchen.attachments.length, 3);
    assert.deepEqual(
      kitchen.attachments.map((a) => a.fileName),
      ['tile.png', 'diagram.svg', 'extra-swatch.jpg']
    );

    for (const att of kitchen.attachments) {
      const storedBlob = await getBlob(att.id);
      assert.ok(storedBlob, `Expected stored blob for embedded attachment ${att.fileName}`);
      assert.equal(storedBlob.size, att.size);
    }

    const standalonePdf = items.find((i) => i.kind === 'pdf');
    assert.equal(standalonePdf.title, 'Statement 2026');
    assert.equal(standalonePdf.attachment.extractedText, 'Standalone tax statement');
  });

  it('consolidates previously-imported standalone Notion images/PDFs into parent notes without losing blobs or Drive IDs', async () => {
    const oldIso = '2026-06-01T10:00:00.000Z';
    const imgBytes = new Uint8Array([137, 80, 78, 71, 42, 43, 44]);
    const subImgBytes = new Uint8Array([255, 216, 255, 224, 55, 56]);
    const looseImgBytes = new Uint8Array([137, 80, 78, 71, 99]);

    await putItem({
      id: 'note-kitchen',
      kind: 'note',
      title: 'Kitchen Remodel',
      folder: 'Home',
      body: 'Countertop ideas\nAttachment: tile.png',
      createdAt: oldIso,
      updatedAt: oldIso,
      dirty: false,
      source: 'drive',
    });

    // Standalone image referenced by `Attachment: tile.png`
    await putItem({
      id: 'old-standalone-1',
      kind: 'image',
      title: 'tile',
      folder: 'Home/Kitchen Remodel',
      attachment: {
        fileName: 'tile.png',
        mimeType: 'image/png',
        size: imgBytes.byteLength,
        driveFileId: 'drv-shared-tile-1',
        extractedText: '',
      },
      createdAt: oldIso,
      updatedAt: oldIso,
      dirty: false,
      source: 'drive',
    });
    await putBlob('old-standalone-1', new Blob([imgBytes], { type: 'image/png' }));

    // Second standalone image sitting in exact Notion page subfolder `Home/Kitchen Remodel`
    await putItem({
      id: 'old-standalone-2',
      kind: 'image',
      title: 'paint',
      folder: 'Home/Kitchen Remodel',
      attachment: {
        fileName: 'paint.jpg',
        mimeType: 'image/jpeg',
        size: subImgBytes.byteLength,
        driveFileId: 'drv-shared-paint-2',
        extractedText: '',
      },
      createdAt: oldIso,
      updatedAt: oldIso,
      dirty: false,
      source: 'drive',
    });
    await putBlob('old-standalone-2', new Blob([subImgBytes], { type: 'image/jpeg' }));

    // Unrelated standalone image in default folder `Home` must remain standalone
    await putItem({
      id: 'unrelated-standalone',
      kind: 'image',
      title: 'Meter Photo',
      folder: 'Home',
      attachment: {
        fileName: 'meter.png',
        mimeType: 'image/png',
        size: looseImgBytes.byteLength,
        driveFileId: 'drv-meter-3',
        extractedText: '',
      },
      createdAt: oldIso,
      updatedAt: oldIso,
      dirty: false,
      source: 'drive',
    });
    await putBlob('unrelated-standalone', new Blob([looseImgBytes], { type: 'image/png' }));

    const result = await consolidateOrphanNotionAttachments();
    assert.equal(result.embeddedCount, 2);
    assert.equal(result.updatedNotes, 1);

    const updatedNote = await getItem('note-kitchen');
    assert.equal(updatedNote.dirty, true);
    assert.ok(Date.parse(updatedNote.updatedAt) > Date.parse(oldIso));
    assert.equal(updatedNote.attachments.length, 2);
    assert.deepEqual(
      updatedNote.attachments.map((a) => a.fileName),
      ['tile.png', 'paint.jpg']
    );
    assert.deepEqual(
      updatedNote.attachments.map((a) => a.driveFileId),
      ['drv-shared-tile-1', 'drv-shared-paint-2']
    );

    for (const att of updatedNote.attachments) {
      const blob = await getBlob(att.id);
      assert.ok(blob, `Blob should be preserved under new embedded id for ${att.fileName}`);
    }

    // Old standalone records removed & tombstoned WITHOUT driveFileId so Drive won't trash them
    assert.equal(await getItem('old-standalone-1'), null);
    assert.equal(await getItem('old-standalone-2'), null);
    assert.ok(await getItem('unrelated-standalone'));

    const tombs = await getAllTombstones();
    assert.equal(tombs.length, 2);
    assert.ok(tombs.every((t) => t.driveFileId === ''));

    // Idempotent on second run
    const second = await consolidateOrphanNotionAttachments();
    assert.equal(second.embeddedCount, 0);
    assert.equal(second.updatedNotes, 0);
  });

  it('does not trash a Drive attachment binary when its standalone item is consolidated into a parent note', async () => {
    const drive = createMockDriveServer();
    const rootFolder = drive.seedFile({
      id: 'root-cons',
      name: 'cdp-brain',
      mimeType: 'application/vnd.google-apps.folder',
    });
    const attFolder = drive.seedFile({
      id: 'att-cons',
      name: 'attachments',
      mimeType: 'application/vnd.google-apps.folder',
      parents: [rootFolder.id],
    });
    const sharedBinary = drive.seedFile({
      id: 'drv-keep-alive',
      name: 'tile.png',
      mimeType: 'image/png',
      parents: [attFolder.id],
      content: new Uint8Array([137, 80, 78, 71, 7, 8, 9]),
    });

    const oldIso = '2026-06-01T10:00:00.000Z';
    const remoteJson = drive.seedFile({
      id: 'json-cons',
      name: 'cdp-brain.json',
      mimeType: 'application/json',
      parents: [rootFolder.id],
      content: JSON.stringify({
        schemaVersion: 1,
        updatedAt: oldIso,
        folders: ['Home'],
        items: [
          {
            id: 'note-cons',
            kind: 'note',
            title: 'Kitchen Remodel',
            folder: 'Home',
            tags: [],
            favourite: false,
            body: 'Attachment: tile.png',
            summary: 'Attachment: tile.png',
            checklist: [],
            attachment: null,
            attachments: [],
            createdAt: oldIso,
            updatedAt: oldIso,
          },
          {
            id: 'standalone-cons',
            kind: 'image',
            title: 'tile',
            folder: 'Home/Kitchen Remodel',
            tags: [],
            favourite: false,
            body: '',
            summary: 'Image attachment',
            checklist: [],
            attachment: {
              fileName: 'tile.png',
              mimeType: 'image/png',
              size: 7,
              driveFileId: sharedBinary.id,
              extractedText: '',
            },
            attachments: [],
            createdAt: oldIso,
            updatedAt: oldIso,
          },
        ],
        tombstones: {},
      }),
    });

    // First sync pulls both items onto the device
    await syncWithGoogleDrive({
      folderName: 'cdp-brain',
      fetchImpl: drive.fetchImpl,
      tokenOverride: 'test-token',
    });
    assert.equal((await getAllItems()).length, 2);

    // Consolidate locally, then sync back to Drive
    const cons = await consolidateOrphanNotionAttachments();
    assert.equal(cons.embeddedCount, 1);

    const syncRes = await syncWithGoogleDrive({
      folderName: 'cdp-brain',
      fetchImpl: drive.fetchImpl,
      tokenOverride: 'test-token',
    });
    assert.equal(syncRes.trashed, 0);
    assert.equal(drive.files.get(sharedBinary.id).trashed, false);

    const updatedRemote = JSON.parse(drive.files.get(remoteJson.id).content);
    assert.equal(updatedRemote.items.length, 1);
    assert.equal(updatedRemote.items[0].id, 'note-cons');
    assert.equal(updatedRemote.items[0].attachments.length, 1);
    assert.equal(updatedRemote.items[0].attachments[0].driveFileId, sharedBinary.id);
  });
});


