import test from 'node:test';
import assert from 'node:assert/strict';

import {
  extractInlineTags,
  extractSummary,
  getTitleFromRelPath,
  parsePlainNote,
  renderIndexMarkdown,
  stripControlChars,
} from '../js/notes.js';
import { REDACTED_TOKEN, scanSensitive } from '../js/privacy.js';
import { normalizeQueryTerms, searchDocuments } from '../js/search.js';
import { extractPdfTextFromBuffer } from '../js/pdfText.js';
import {
  _resetInMemoryStorageForTests,
  deleteBlob,
  deleteDocument,
  exportVaultBackup,
  getAllDocuments,
  getBlob,
  getDocument,
  importVaultBackup,
  loadSettings,
  putBlob,
  putDocument,
  saveSettings,
  seedStarterVaultIfEmpty,
} from '../js/storage.js';
import { deflateRawSync } from 'node:zlib';
import {
  disconnectGoogleDrive,
  getDriveAuthState,
  isDriveConnected,
  syncWithGoogleDrive,
} from '../js/drive.js';
import {
  applyNotionImportPlan,
  notionMarkdownToPlainText,
  parseCsv,
  planNotionImport,
  readZipEntries,
  stripNotionUuid,
} from '../js/notionImport.js';

// ---------------------------------------------------------------------------
// Helper: Build minimal valid PDF buffers (uncompressed & FlateDecode)
// ---------------------------------------------------------------------------

function buildMinimalPdfBuffer(contentStreamText) {
  const streamBytes = new TextEncoder().encode(contentStreamText);
  const parts = [
    '%PDF-1.4\n',
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n',
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R >>\nendobj\n',
    `4 0 obj\n<< /Length ${streamBytes.byteLength} >>\nstream\n`,
    contentStreamText,
    '\nendstream\nendobj\n',
    '%%EOF\n',
  ];
  return new TextEncoder().encode(parts.join('')).buffer;
}

async function deflateBytes(inputBytes) {
  const cs = new CompressionStream('deflate');
  const writer = cs.writable.getWriter();
  writer.write(inputBytes);
  writer.close();
  const reader = cs.readable.getReader();
  const chunks = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    total += value.byteLength;
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

async function buildFlatePdfBuffer(contentStreamText) {
  const raw = new TextEncoder().encode(contentStreamText);
  const compressed = await deflateBytes(raw);
  const enc = new TextEncoder();
  const header = enc.encode(
    '%PDF-1.4\n' +
      '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n' +
      '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n' +
      '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R >>\nendobj\n' +
      `4 0 obj\n<< /Filter /FlateDecode /Length ${compressed.byteLength} >>\nstream\n`
  );
  const footer = enc.encode('\nendstream\nendobj\n%%EOF\n');
  const full = new Uint8Array(header.byteLength + compressed.byteLength + footer.byteLength);
  full.set(header, 0);
  full.set(compressed, header.byteLength);
  full.set(footer, header.byteLength + compressed.byteLength);
  return full.buffer;
}

// ---------------------------------------------------------------------------
// 1. Plain-text notes: stripControlChars, inline #tags, summary, parsePlainNote, _index.md
// ---------------------------------------------------------------------------

test('stripControlChars strips leading BOM and NUL/C0/DEL control chars while keeping tabs/newlines', () => {
  const raw = '\ufeffHello\x00 \x07World\tLine1\nLine2\x1f!\x7f';
  assert.equal(stripControlChars(raw), 'Hello World\tLine1\nLine2!');
  assert.equal(stripControlChars(null), '');
});

test('extractInlineTags finds inline #tags, deduplicates case-insensitively, and ignores numbers/URL fragments', () => {
  const text = [
    '\ufeff#Home #boiler (#maintenance) [#heating_2026]',
    'Check pressure at https://example.com#section and foo#notatag.',
    'Ignore issue #123 and pure #999999 numbers.',
    'Duplicate tags: #home #BOILER #Boiler #new-tag.',
  ].join('\n');

  assert.deepEqual(extractInlineTags(text), [
    'Home',
    'boiler',
    'maintenance',
    'heating_2026',
    'new-tag',
  ]);
  assert.deepEqual(extractInlineTags('No tags here, just #123 and https://x.com#sec'), []);
});

test('extractSummary skips tag-only lines, falls back when all lines are tags, and truncates cleanly', () => {
  const noteWithLeadingTags = [
    '',
    '  #home #boiler #maintenance  ',
    '',
    'Keep\x07 system   pressure at 1.5 bar when cold.',
    'Second line.',
  ].join('\n');
  assert.equal(
    extractSummary(noteWithLeadingTags),
    'Keep system pressure at 1.5 bar when cold.'
  );

  // Falls back to first non-empty line when every line is solely #tags
  const onlyTags = '\n  #home   #boiler \n#maintenance\n';
  assert.equal(extractSummary(onlyTags), '#home #boiler');

  // Truncation with ellipsis
  const truncated = extractSummary('A'.repeat(200), 20);
  assert.equal(truncated.length, 20);
  assert.ok(truncated.endsWith('…'));

  // Empty / whitespace input
  assert.equal(extractSummary('   \n\t\n  '), '');
});

test('getTitleFromRelPath derives clean title stems from vault paths', () => {
  assert.equal(getTitleFromRelPath('Home/Boiler Manual Notes.txt'), 'Boiler Manual Notes');
  assert.equal(getTitleFromRelPath('README.txt'), 'README');
  assert.equal(getTitleFromRelPath('Archive/Tax.2026.v2.txt'), 'Tax.2026.v2');
  assert.equal(getTitleFromRelPath('Quick Note'), 'Quick Note');
});

test('parsePlainNote parses headerless .txt notes using filename as title, folder as category, and mtime as updated', () => {
  const mtimeMs = Date.parse('2026-12-29T10:30:00.000Z');
  const raw =
    '\ufeff#home #boiler\r\n\r\nKeep pressure at 1.2 to 1.5 bar\x07.\r\nHold reset for 3s. #Boiler #maintenance\r\n';

  const doc = parsePlainNote('Home/Boiler Manual Notes.txt', raw, mtimeMs, {
    dirty: true,
    source: 'local',
  });

  assert.equal(doc.relPath, 'Home/Boiler Manual Notes.txt');
  assert.equal(doc.folder, 'Home');
  assert.equal(doc.title, 'Boiler Manual Notes');
  assert.equal(doc.format, '.txt');
  assert.equal(doc.updated, '2026-12-29');
  assert.deepEqual(doc.tags, ['home', 'boiler', 'maintenance']);
  assert.equal(doc.summary, 'Keep pressure at 1.2 to 1.5 bar.');
  assert.equal(
    doc.body,
    '#home #boiler\n\nKeep pressure at 1.2 to 1.5 bar.\nHold reset for 3s. #Boiler #maintenance\n'
  );
  assert.equal(doc.dirty, true);
  assert.equal(doc.source, 'local');
  assert.equal(doc.mtimeMs, mtimeMs);

  // Root file with no extension defaults format to .txt and folder to '/'
  const rootDoc = parsePlainNote('Scratchpad', 'Quick reminder', mtimeMs);
  assert.equal(rootDoc.folder, '/');
  assert.equal(rootDoc.title, 'Scratchpad');
  assert.equal(rootDoc.format, '.txt');
  assert.equal(rootDoc.summary, 'Quick reminder');
});

test('renderIndexMarkdown outputs exact header, deterministic sort, and pipe escaping', () => {
  const indexMd = renderIndexMarkdown([
    {
      relPath: 'Travel/Zebra.txt',
      folder: 'Travel',
      title: 'Zebra | Trip',
      tags: ['travel', 'rail'],
      format: '.txt',
      updated: '2026-12-20',
      summary: 'Line 1\nLine 2\x07',
    },
    {
      relPath: 'README.txt',
      folder: '/',
      title: 'README',
      tags: ['guide'],
      format: '.txt',
      updated: '2026-12-29',
      summary: 'Root guide',
    },
    {
      relPath: 'Home/Boiler.txt',
      folder: 'Home',
      title: 'Boiler Notes',
      tags: [],
      format: '.txt',
      updated: '2026-12-21',
      summary: '',
    },
  ]);

  const lines = indexMd.split('\n');
  assert.ok(lines.includes('| Title | Folder | Tags | Format | Updated | Summary |'));
  const dataRows = lines.filter(
    (l) => l.startsWith('| ') && !l.startsWith('| Title ') && !l.startsWith('| :---')
  );
  assert.equal(dataRows.length, 3);
  // Root '/' first, then Home, then Travel
  assert.match(dataRows[0], /^\| README \| \/ \| #guide \| \.txt \|/);
  assert.match(dataRows[1], /^\| Boiler Notes \| Home \| — \| \.txt \| 2026-12-21 \| — \|$/);
  assert.match(
    dataRows[2],
    /^\| Zebra \\\| Trip \| Travel \| #travel #rail \| \.txt \| 2026-12-20 \| Line 1 Line 2 \|$/
  );
});

// ---------------------------------------------------------------------------
// 2. Privacy scanner parity & redaction + headerless .txt starter notes
// ---------------------------------------------------------------------------

test('scanSensitive detects all sensitive categories and never leaks raw secrets', () => {
  const rawSecrets = [
    'QQ123456C',
    '1234567890',
    'AB9876543',
    '123-45-6789',
    'POL-998877',
    '4532-1234-5678-9010',
    'GB29NWBK60161331926819',
    '20-45-67',
    '87654321',
    'SuperSecretPass!99',
  ];

  const text = [
    'National Insurance: QQ123456C',
    'UTR number: 1234567890',
    'Passport number: AB9876543',
    'SSN: 123-45-6789',
    'Home policy: POL-998877',
    'Card: 4532-1234-5678-9010',
    'IBAN: GB29NWBK60161331926819',
    'Sort code 20-45-67 account number 87654321',
    'password = SuperSecretPass!99',
    '-----BEGIN RSA PRIVATE KEY-----',
  ].join('\n');

  const findings = scanSensitive(text, 'passport-scan.pdf');
  const rules = new Set(findings.map((f) => f.rule));

  for (const expectedRule of [
    'uk_ni',
    'uk_utr',
    'passport',
    'us_ssn',
    'policy_number',
    'payment_card',
    'iban',
    'uk_bank_account',
    'secret_credential',
  ]) {
    assert.ok(rules.has(expectedRule), `Expected rule ${expectedRule} to match`);
  }

  // Filename hit uses lineNumber 0
  assert.ok(findings.some((f) => f.rule === 'passport' && f.lineNumber === 0));

  // Verify zero raw secrets ever appear in any redactedExcerpt
  for (const finding of findings) {
    assert.ok(
      finding.redactedExcerpt.includes(REDACTED_TOKEN) ||
        finding.redactedExcerpt.includes('[REDACTED PRIVATE KEY]') ||
        finding.lineNumber === 0,
      `Expected redaction marker in: ${finding.redactedExcerpt}`
    );
    for (const secret of rawSecrets) {
      assert.equal(
        finding.redactedExcerpt.includes(secret),
        false,
        `Raw secret "${secret}" leaked in excerpt: ${finding.redactedExcerpt}`
      );
    }
  }
});

test('starter notes are headerless .txt with inline #tags and zero privacy false positives', async () => {
  _resetInMemoryStorageForTests();
  const seeded = await seedStarterVaultIfEmpty();
  assert.equal(seeded, true);
  assert.equal(await seedStarterVaultIfEmpty(), false);

  const docs = await getAllDocuments();
  assert.equal(docs.length, 4);

  const paths = new Set(docs.map((d) => d.relPath));
  assert.deepEqual(
    paths,
    new Set([
      'README.txt',
      'Home/Boiler Manual Notes.txt',
      'Travel/Eurostar Packing Checklist.txt',
      'Taxes/HMRC Key Dates.txt',
    ])
  );

  for (const doc of docs) {
    assert.equal(doc.format, '.txt');
    assert.ok(doc.tags.length > 0, `Expected inline #tags in ${doc.relPath}`);
    assert.equal(doc.body.includes('---'), false, `Unexpected YAML separator in ${doc.relPath}`);
    assert.doesNotMatch(doc.body, /^#{1,6}\s/m, `Unexpected Markdown heading in ${doc.relPath}`);
    assert.equal(doc.body.includes('`'), false, `Unexpected backtick in ${doc.relPath}`);
    assert.equal(doc.body.includes('**'), false, `Unexpected bold markdown in ${doc.relPath}`);

    const findings = scanSensitive(doc.body, doc.relPath);
    assert.deepEqual(findings, [], `Starter doc ${doc.relPath} triggered unexpected findings`);
  }
});

// ---------------------------------------------------------------------------
// 3. Search normalization & BM25 weighted ranking
// ---------------------------------------------------------------------------

test('normalizeQueryTerms handles phrases, hyphens, diacritics, and unmatched quotes safely', () => {
  assert.deepEqual(normalizeQueryTerms('"hot water" boiler-manual café'), {
    phrases: ['hot water'],
    terms: ['boiler', 'manual', 'cafe'],
  });

  // Unmatched quote never throws
  const unmatched = normalizeQueryTerms('"boiler reset');
  assert.deepEqual(unmatched, { phrases: [], terms: ['boiler', 'reset'] });

  assert.deepEqual(normalizeQueryTerms('--- ???'), { phrases: [], terms: [] });
});

test('searchDocuments ranks title/tag matches higher, supports phrases, PDF text, and root "/" filter', () => {
  const docs = [
    {
      relPath: 'README.txt',
      folder: '/',
      title: 'README',
      tags: ['guide'],
      summary: 'Overview of your notes and boiler tips.',
      body: 'General guide mentioning boiler once.',
      pdfText: '',
    },
    {
      relPath: 'Home/Boiler Manual Notes.txt',
      folder: 'Home',
      title: 'Boiler Manual Notes',
      tags: ['home', 'boiler'],
      summary: 'Reset steps for hot water.',
      body: 'Keep the hot water pressure at 1.5 bar. Follow self-assessment maintenance. #home #boiler',
      pdfText: '',
    },
    {
      relPath: 'Home/Radiator Manual.pdf',
      folder: 'Home',
      title: 'Radiator Manual',
      tags: ['home'],
      summary: 'Extracted PDF manual',
      body: '',
      pdfText: 'Bleed valve key size 5mm for upstairs bedroom radiator.',
    },
    {
      relPath: 'Travel/Eurostar.txt',
      folder: 'Travel',
      title: 'Eurostar',
      tags: ['travel'],
      summary: 'St Pancras departure notes.',
      body: 'Arrive early at St Pancras. #travel',
      pdfText: '',
    },
  ];

  // Title + tag match outranks body/summary match
  const boilerHits = searchDocuments(docs, 'boiler');
  assert.equal(boilerHits.length, 2);
  assert.equal(boilerHits[0].doc.relPath, 'Home/Boiler Manual Notes.txt');
  assert.ok(boilerHits[0].score > boilerHits[1].score);

  // Quoted phrase & hyphenated query
  const phraseHits = searchDocuments(docs, '"hot water" self-assessment');
  assert.equal(phraseHits.length, 1);
  assert.equal(phraseHits[0].doc.relPath, 'Home/Boiler Manual Notes.txt');

  // PDF text search
  const pdfHits = searchDocuments(docs, 'bleed valve 5mm');
  assert.equal(pdfHits.length, 1);
  assert.equal(pdfHits[0].doc.relPath, 'Home/Radiator Manual.pdf');
  assert.match(pdfHits[0].snippet, /Bleed valve key size 5mm/i);

  // Root folder '/' filter MUST preserve exact root match
  const rootOnly = searchDocuments(docs, '', { folder: '/' });
  assert.equal(rootOnly.length, 1);
  assert.equal(rootOnly[0].doc.relPath, 'README.txt');

  // Empty query deterministic ordering: root '/' first, then folder A-Z, then title A-Z
  const allSorted = searchDocuments(docs, '');
  assert.deepEqual(
    allSorted.map((h) => h.doc.relPath),
    [
      'README.txt',
      'Home/Boiler Manual Notes.txt',
      'Home/Radiator Manual.pdf',
      'Travel/Eurostar.txt',
    ]
  );

  // Tag filter
  const tagFiltered = searchDocuments(docs, '', { tag: '#boiler' });
  assert.equal(tagFiltered.length, 1);
  assert.equal(tagFiltered[0].doc.relPath, 'Home/Boiler Manual Notes.txt');
});

// ---------------------------------------------------------------------------
// 4. PDF text extraction (uncompressed, FlateDecode, encrypted, corrupted)
// ---------------------------------------------------------------------------

test('extractPdfTextFromBuffer extracts uncompressed and FlateDecode PDFs and never throws on bad inputs', async () => {
  const uncompressedPdf = buildMinimalPdfBuffer(
    'BT /F1 12 Tf 72 720 Td (Hello Reference Vault \\(PDF\\)) Tj 0 -16 Td [(Euro) -150 (star)] TJ ET'
  );
  const text1 = await extractPdfTextFromBuffer(uncompressedPdf);
  assert.match(text1, /Hello Reference Vault \(PDF\)/);
  assert.match(text1, /Euro star/);

  const flatePdf = await buildFlatePdfBuffer(
    'BT /F1 12 Tf 72 720 Td (Compressed FlateDecode Boiler Warranty 2026) Tj ET'
  );
  const text2 = await extractPdfTextFromBuffer(flatePdf);
  assert.match(text2, /Compressed FlateDecode Boiler Warranty 2026/);

  // Encrypted PDF returns '' cleanly
  const encryptedBuf = new TextEncoder().encode(
    '%PDF-1.4\n1 0 obj << /Encrypt 2 0 R >> endobj\n%%EOF'
  ).buffer;
  assert.equal(await extractPdfTextFromBuffer(encryptedBuf), '');

  // Corrupted / non-PDF bytes return '' cleanly
  const garbageBuf = new TextEncoder().encode('not a pdf at all \x00\xff').buffer;
  assert.equal(await extractPdfTextFromBuffer(garbageBuf), '');
  assert.equal(await extractPdfTextFromBuffer(new ArrayBuffer(0)), '');
});

// ---------------------------------------------------------------------------
// 5. Storage settings allowlist, default .txt format, & backup roundtrip
// ---------------------------------------------------------------------------

test('storage defaults format to .txt, never persists OAuth tokens, and roundtrips backups', async () => {
  _resetInMemoryStorageForTests();

  const saved = saveSettings({
    googleClientId: '12345-test.apps.googleusercontent.com',
    vaultFolderName: 'Reference Vault',
    theme: 'dark',
    accessToken: 'SHOULD_NEVER_BE_STORED',
    token: 'ALSO_NEVER_STORED',
  });
  assert.equal(saved.googleClientId, '12345-test.apps.googleusercontent.com');
  assert.equal(saved.theme, 'dark');
  assert.equal('accessToken' in saved, false);
  assert.equal('token' in loadSettings(), false);

  const plainDoc = await putDocument({
    relPath: 'Home/Paint Codes.txt',
    body: 'Living room matte white #home #paint',
  });
  assert.equal(plainDoc.format, '.txt');
  assert.equal(plainDoc.title, 'Paint Codes');

  await putDocument({
    relPath: 'Home/Warranty.pdf',
    folder: 'Home',
    title: 'Warranty',
    tags: ['home'],
    format: '.pdf',
    updated: '2026-12-29',
    summary: 'PDF summary',
    body: '',
    pdfText: 'Warranty valid until 2030',
    size: 16,
    source: 'local',
  });
  await putBlob(
    'Home/Warranty.pdf',
    new Blob([new Uint8Array([1, 2, 3, 4])], { type: 'application/pdf' })
  );

  const backupJson = await exportVaultBackup();
  assert.equal(backupJson.includes('SHOULD_NEVER_BE_STORED'), false);

  await deleteDocument('Home/Paint Codes.txt');
  await deleteDocument('Home/Warranty.pdf');
  await deleteBlob('Home/Warranty.pdf');
  assert.equal(await getDocument('Home/Warranty.pdf'), null);
  assert.equal(await getBlob('Home/Warranty.pdf'), null);

  const restored = await importVaultBackup(backupJson);
  assert.equal(restored.importedDocuments, 2);
  assert.equal(restored.importedBlobs, 1);

  const doc = await getDocument('Home/Warranty.pdf');
  assert.equal(doc.pdfText, 'Warranty valid until 2030');
  const blob = await getBlob('Home/Warranty.pdf');
  assert.ok(blob instanceof Blob);
  assert.deepEqual(Array.from(new Uint8Array(await blob.arrayBuffer())), [1, 2, 3, 4]);
});

// ---------------------------------------------------------------------------
// 6. Google Drive incremental .txt sync (pull, text/plain export & upload, skip, privacy gate)
// ---------------------------------------------------------------------------

test('syncWithGoogleDrive performs plain .txt pull, Google Doc text/plain export, text/plain push, and privacy blocking', async () => {
  _resetInMemoryStorageForTests();
  await disconnectGoogleDrive();
  assert.equal(isDriveConnected(), false);
  assert.deepEqual(getDriveAuthState(), { connected: false, expiresAt: 0 });

  const samplePdfBuf = buildMinimalPdfBuffer(
    'BT /F1 12 Tf 72 720 Td (Invoice 2026 Plumber Visit) Tj ET'
  );

  const readmeContent = 'Welcome from Drive plain text vault.\n\n#guide #drive\n';
  const legacyMdContent = 'Legacy markdown note still readable.\n#archive #legacy\n';
  const gdocContent = 'Exported cleanly as plain text.\n#home #legacy-doc\n';

  // Mock Google Drive API state
  const driveState = {
    rootId: 'folder-root',
    homeId: 'folder-home',
    createdFolders: [],
    uploads: [],
    downloads: [],
    indexId: 'file-index-1',
    filesByParent: {
      'folder-root': [
        {
          id: 'file-readme',
          name: 'README.txt',
          mimeType: 'text/plain',
          modifiedTime: '2026-12-28T10:00:00.000Z',
          size: String(new TextEncoder().encode(readmeContent).byteLength),
        },
        {
          id: 'file-index-1',
          name: '_index.md',
          mimeType: 'text/markdown',
          modifiedTime: '2026-12-28T10:00:00.000Z',
          size: '50',
        },
        {
          id: 'file-hidden',
          name: '.DS_Store',
          mimeType: 'application/octet-stream',
          modifiedTime: '2026-12-28T10:00:00.000Z',
          size: '10',
        },
        {
          id: 'folder-home',
          name: 'Home',
          mimeType: 'application/vnd.google-apps.folder',
          modifiedTime: '2026-12-28T10:00:00.000Z',
        },
      ],
      'folder-home': [
        {
          id: 'file-gdoc',
          name: 'Legacy Notes',
          mimeType: 'application/vnd.google-apps.document',
          modifiedTime: '2026-12-28T11:00:00.000Z',
        },
        {
          id: 'file-legacy-md',
          name: 'Old Guide.md',
          mimeType: 'text/markdown',
          modifiedTime: '2026-12-28T11:30:00.000Z',
          size: String(new TextEncoder().encode(legacyMdContent).byteLength),
        },
        {
          id: 'file-pdf',
          name: 'Plumber Invoice.pdf',
          mimeType: 'application/pdf',
          modifiedTime: '2026-12-28T12:00:00.000Z',
          size: String(samplePdfBuf.byteLength),
        },
      ],
    },
    fileContents: {
      'file-readme': readmeContent,
      'file-gdoc': gdocContent,
      'file-legacy-md': legacyMdContent,
    },
  };

  function makeResponse({
    ok = true,
    status = 200,
    jsonData = null,
    textData = '',
    binaryData = null,
  }) {
    return {
      ok,
      status,
      statusText: ok ? 'OK' : 'Error',
      async json() {
        return jsonData;
      },
      async text() {
        return textData;
      },
      async arrayBuffer() {
        return binaryData;
      },
    };
  }

  let nextId = 100;
  const mockFetch = async (url, options = {}) => {
    const method = (options.method || 'GET').toUpperCase();
    const auth = options.headers?.Authorization || '';
    assert.equal(auth, 'Bearer test-token-123');

    const u = new URL(url);

    // Search root folder or list folder children
    if (method === 'GET' && u.pathname === '/drive/v3/files') {
      const q = u.searchParams.get('q') || '';
      if (q.includes("mimeType = 'application/vnd.google-apps.folder'")) {
        return makeResponse({
          jsonData: { files: [{ id: driveState.rootId, name: 'Reference Vault' }] },
        });
      }
      const parentMatch = /'([^']+)' in parents/.exec(q);
      const parentId = parentMatch ? parentMatch[1] : '';
      return makeResponse({
        jsonData: { files: driveState.filesByParent[parentId] || [] },
      });
    }

    // Verify existing folder ID
    if (method === 'GET' && u.pathname === `/drive/v3/files/${driveState.rootId}`) {
      return makeResponse({
        jsonData: {
          id: driveState.rootId,
          name: 'Reference Vault',
          mimeType: 'application/vnd.google-apps.folder',
          trashed: false,
        },
      });
    }

    // Export legacy Google Doc as text/plain
    if (method === 'GET' && u.pathname.endsWith('/export')) {
      assert.equal(u.searchParams.get('mimeType'), 'text/plain');
      const fileId = u.pathname.split('/')[4];
      driveState.downloads.push(`export:${fileId}`);
      return makeResponse({ textData: driveState.fileContents[fileId] || '' });
    }

    // Media download
    if (method === 'GET' && u.searchParams.get('alt') === 'media') {
      const fileId = u.pathname.split('/')[4];
      driveState.downloads.push(`media:${fileId}`);
      if (fileId === 'file-pdf') {
        return makeResponse({ binaryData: samplePdfBuf });
      }
      return makeResponse({ textData: driveState.fileContents[fileId] || '' });
    }

    // Create folder
    if (method === 'POST' && u.pathname === '/drive/v3/files') {
      const meta = JSON.parse(options.body);
      const id = `folder-created-${++nextId}`;
      driveState.createdFolders.push({ id, ...meta });
      return makeResponse({ jsonData: { id, name: meta.name, mimeType: meta.mimeType } });
    }

    // Multipart upload (POST create or PATCH update)
    if (
      (method === 'POST' || method === 'PATCH') &&
      u.pathname.startsWith('/upload/drive/v3/files')
    ) {
      const id =
        method === 'PATCH' ? u.pathname.split('/')[5] : `file-uploaded-${++nextId}`;
      driveState.uploads.push({
        method,
        id,
        contentType: options.headers['Content-Type'],
        body: options.body,
      });
      return makeResponse({
        jsonData: {
          id,
          modifiedTime: '2026-12-29T09:00:00.000Z',
          size: String(
            typeof options.body === 'string' ? options.body.length : options.body.byteLength
          ),
        },
      });
    }

    throw new Error(`Unexpected mocked Drive request: ${method} ${url}`);
  };

  // --- Pass 1: Initial pull ---
  const res1 = await syncWithGoogleDrive({
    folderName: 'Reference Vault',
    syncIndexMd: true,
    fetchImpl: mockFetch,
    tokenOverride: 'test-token-123',
  });

  assert.equal(res1.folderId, 'folder-root');
  assert.equal(res1.pulled, 4); // README.txt, Legacy Notes.txt (exported), Old Guide.md, Plumber Invoice.pdf
  assert.equal(res1.skipped, 0);
  assert.equal(res1.indexSynced, true);

  const pulledReadme = await getDocument('README.txt');
  assert.equal(pulledReadme.title, 'README');
  assert.equal(pulledReadme.format, '.txt');
  assert.equal(pulledReadme.updated, '2026-12-28');
  assert.deepEqual(pulledReadme.tags, ['guide', 'drive']);
  assert.equal(pulledReadme.source, 'drive');

  // Legacy Google Doc without extension was normalized to .txt and exported as text/plain
  const pulledGdoc = await getDocument('Home/Legacy Notes.txt');
  assert.equal(pulledGdoc.title, 'Legacy Notes');
  assert.equal(pulledGdoc.format, '.txt');
  assert.deepEqual(pulledGdoc.tags, ['home', 'legacy-doc']);
  assert.match(pulledGdoc.body, /Exported cleanly as plain text/);

  // Legacy .md note parsed via parsePlainNote
  const pulledMd = await getDocument('Home/Old Guide.md');
  assert.equal(pulledMd.title, 'Old Guide');
  assert.equal(pulledMd.format, '.md');
  assert.deepEqual(pulledMd.tags, ['archive', 'legacy']);

  const pulledPdf = await getDocument('Home/Plumber Invoice.pdf');
  assert.equal(pulledPdf.format, '.pdf');
  assert.match(pulledPdf.pdfText, /Invoice 2026 Plumber Visit/);
  assert.ok((await getBlob('Home/Plumber Invoice.pdf')) instanceof Blob);

  // --- Pass 2: Incremental skip (no files changed -> zero re-downloads) ---
  driveState.downloads.length = 0;
  driveState.uploads.length = 0;

  const res2 = await syncWithGoogleDrive({
    folderName: 'Reference Vault',
    folderId: res1.folderId,
    syncIndexMd: false,
    fetchImpl: mockFetch,
    tokenOverride: 'test-token-123',
  });
  assert.equal(res2.pulled, 0);
  assert.equal(res2.skipped, 4);
  assert.equal(driveState.downloads.length, 0);

  // --- Pass 3: Push clean dirty .txt + legacy .md note + block sensitive dirty .txt note ---
  await putDocument(
    parsePlainNote(
      'Travel/Train Times.txt',
      'Depart 09:31 from St Pancras.\n\n#travel #eurostar\n',
      Date.parse('2026-12-29T08:00:00.000Z'),
      { dirty: true, source: 'local' }
    )
  );

  // Also edit pulled legacy .md note to verify text/markdown MIME preservation
  await putDocument({
    ...pulledMd,
    body: 'Updated legacy markdown note.\n#archive\n',
    dirty: true,
  });

  await putDocument(
    parsePlainNote(
      'Personal IDs/Tax Secret.txt',
      'National Insurance: QQ123456C\npassword: MySecretValue123\n',
      Date.parse('2026-12-29T08:00:00.000Z'),
      { dirty: true, source: 'local' }
    )
  );

  driveState.uploads.length = 0;
  driveState.createdFolders.length = 0;

  const res3 = await syncWithGoogleDrive({
    folderName: 'Reference Vault',
    folderId: res1.folderId,
    syncIndexMd: true,
    allowSensitive: false,
    fetchImpl: mockFetch,
    tokenOverride: 'test-token-123',
  });

  assert.equal(res3.pushed, 2); // Travel/Train Times.txt + Home/Old Guide.md
  assert.equal(res3.blockedSensitive.length, 1);
  assert.equal(res3.blockedSensitive[0].relPath, 'Personal IDs/Tax Secret.txt');
  assert.equal(driveState.createdFolders.length, 1);
  assert.equal(driveState.createdFolders[0].name, 'Travel');

  // Verify uploaded .txt note used genuine text/plain multipart/related with ZERO YAML frontmatter
  const txtUpload = driveState.uploads.find((u) => String(u.body).includes('Train Times.txt'));
  assert.ok(txtUpload, 'Expected Train Times.txt upload');
  assert.match(txtUpload.contentType, /^multipart\/related; boundary=/);
  assert.ok(String(txtUpload.body).includes('"mimeType":"text/plain"'));
  assert.ok(String(txtUpload.body).includes('Content-Type: text/plain; charset=UTF-8'));
  assert.equal(String(txtUpload.body).includes('google-apps.document'), false);
  assert.equal(String(txtUpload.body).includes('---\n'), false);

  // Verify edited legacy .md note preserved text/markdown MIME
  const mdUpload = driveState.uploads.find((u) => String(u.body).includes('Old Guide.md'));
  assert.ok(mdUpload, 'Expected Old Guide.md upload');
  assert.equal(mdUpload.method, 'PATCH');
  assert.ok(String(mdUpload.body).includes('"mimeType":"text/markdown"'));

  // Clean notes are no longer dirty; blocked note stays dirty
  assert.equal((await getDocument('Travel/Train Times.txt')).dirty, false);
  assert.equal((await getDocument('Home/Old Guide.md')).dirty, false);
  assert.equal((await getDocument('Personal IDs/Tax Secret.txt')).dirty, true);

  // Verify _index.md was also pushed as raw text/markdown with PATCH to existing indexId
  const indexUpload = driveState.uploads.find((u) => String(u.body).includes('_index.md'));
  assert.ok(indexUpload, 'Expected _index.md upload');
  assert.equal(indexUpload.method, 'PATCH');
  assert.equal(indexUpload.id, 'file-index-1');
  assert.ok(
    String(indexUpload.body).includes('| Title | Folder | Tags | Format | Updated | Summary |')
  );

  // --- Pass 4: Explicit allowSensitive: true uploads the blocked note as text/plain ---
  driveState.uploads.length = 0;
  const res4 = await syncWithGoogleDrive({
    folderName: 'Reference Vault',
    folderId: res1.folderId,
    syncIndexMd: false,
    allowSensitive: true,
    fetchImpl: mockFetch,
    tokenOverride: 'test-token-123',
  });
  assert.equal(res4.pushed, 1);
  assert.equal(res4.blockedSensitive.length, 0);
  assert.equal((await getDocument('Personal IDs/Tax Secret.txt')).dirty, false);
  const sensitiveUpload = driveState.uploads.find((u) =>
    String(u.body).includes('Tax Secret.txt')
  );
  assert.ok(sensitiveUpload);
  assert.ok(String(sensitiveUpload.body).includes('"mimeType":"text/plain"'));
});

// ---------------------------------------------------------------------------
// 7. Browser Notion Importer (.zip, nested .zip, CSV tags, PDFs, privacy gate)
// ---------------------------------------------------------------------------

function buildTestZip(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const { name, data, compress = true } of entries) {
    const nameBytes = new TextEncoder().encode(name);
    const rawBytes = data instanceof Uint8Array ? data : new TextEncoder().encode(String(data));
    const method = compress ? 8 : 0;
    const payload = compress ? new Uint8Array(deflateRawSync(rawBytes)) : rawBytes;

    const localHeader = new Uint8Array(30 + nameBytes.byteLength);
    const lv = new DataView(localHeader.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(8, method, true);
    lv.setUint32(18, payload.byteLength, true);
    lv.setUint32(22, rawBytes.byteLength, true);
    lv.setUint16(26, nameBytes.byteLength, true);
    localHeader.set(nameBytes, 30);

    localParts.push(localHeader, payload);

    const centralHeader = new Uint8Array(46 + nameBytes.byteLength);
    const cv = new DataView(centralHeader.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(10, method, true);
    cv.setUint32(20, payload.byteLength, true);
    cv.setUint32(24, rawBytes.byteLength, true);
    cv.setUint16(28, nameBytes.byteLength, true);
    cv.setUint32(42, offset, true);
    centralHeader.set(nameBytes, 46);
    centralParts.push(centralHeader);

    offset += localHeader.byteLength + payload.byteLength;
  }

  const centralSize = centralParts.reduce((sum, p) => sum + p.byteLength, 0);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, entries.length, true);
  ev.setUint16(10, entries.length, true);
  ev.setUint32(12, centralSize, true);
  ev.setUint32(16, offset, true);

  const totalLen = offset + centralSize + eocd.byteLength;
  const out = new Uint8Array(totalLen);
  let pos = 0;
  for (const part of [...localParts, ...centralParts, eocd]) {
    out.set(part, pos);
    pos += part.byteLength;
  }
  return out;
}

test('stripNotionUuid, parseCsv, and notionMarkdownToPlainText clean Notion exports', () => {
  assert.equal(
    stripNotionUuid('Boiler Manual 3a4b5c6d7e8f901234567890abcdef12.md'),
    'Boiler Manual.md'
  );
  assert.equal(
    stripNotionUuid('Home 3a4b5c6d7e8f901234567890abcdef12'),
    'Home'
  );

  const rows = parseCsv('Name,Tags\n"Boiler Manual","home, boiler"\n');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].name, 'Boiler Manual');
  assert.equal(rows[0].tags, 'home, boiler');

  const plain = notionMarkdownToPlainText(
    '# Boiler Manual\n\nHold **reset** dial. See [Warranty](Warranty%202026.pdf).\n',
    new Map([['warranty 2026.pdf', 'Warranty 2026.pdf']])
  );
  assert.ok(plain.includes('Hold reset dial.'));
  assert.ok(plain.includes('Attachment: Warranty 2026.pdf'));
  assert.equal(plain.includes('# Boiler'), false);
  assert.equal(plain.includes('**'), false);
});

test('readZipEntries unwraps nested Notion .zip, merges CSV tags, extracts PDFs, and enforces privacy gate', async () => {
  _resetInMemoryStorageForTests();

  const pdfBuf = new Uint8Array(
    buildMinimalPdfBuffer('BT /F1 12 Tf 72 720 Td (Worcester Warranty Serial WB8811) Tj ET')
  );
  const innerZip = buildTestZip([
    {
      name: 'NotionExport/Home 11111111111111111111111111111111/Boiler Guide 22222222222222222222222222222222.md',
      data: '# Boiler Guide\n\nCheck pressure dial monthly. [Manual](Boiler%20Warranty%2033333333333333333333333333333333.pdf)\n',
      compress: true,
    },
    {
      name: 'NotionExport/Home 11111111111111111111111111111111/Boiler Warranty 33333333333333333333333333333333.pdf',
      data: pdfBuf,
      compress: false,
    },
    {
      name: 'NotionExport/Home 11111111111111111111111111111111/Notes 44444444444444444444444444444444.csv',
      data: 'Name,Tags\n"Boiler Guide","home, heating"\n',
      compress: true,
    },
    {
      name: 'NotionExport/Taxes/Private NI.md',
      data: 'National Insurance: QQ 12 34 56 C\n',
      compress: true,
    },
  ]);

  // Wrap inside an outer zip just like Notion's Export-xxxx.zip
  const outerZip = buildTestZip([
    { name: 'Export-Part-1.zip', data: innerZip, compress: false },
    { name: '__MACOSX/._ignored', data: 'noise', compress: false },
  ]);

  const entries = await readZipEntries(outerZip);
  const plan = planNotionImport(entries, []);

  assert.equal(plan.notes.length, 2);
  assert.equal(plan.attachments.length, 1);
  assert.equal(plan.sensitiveNotes.length, 1);
  assert.equal(plan.sensitiveNotes[0].destRelPath, 'Taxes/Private NI.txt');
  assert.equal(
    plan.sensitiveNotes[0].sensitiveFindings[0].redactedExcerpt.includes('QQ 12 34 56 C'),
    false
  );

  // Apply with default allowSensitive: false -> safe note + PDF imported, sensitive skipped
  const res1 = await applyNotionImportPlan(plan, {
    allowSensitive: false,
    putDocument,
    putBlob,
  });
  assert.equal(res1.importedNotes, 1);
  assert.equal(res1.importedAttachments, 1);
  assert.equal(res1.skippedSensitive, 1);

  const boilerDoc = await getDocument('Home/Boiler Guide.txt');
  assert.ok(boilerDoc);
  assert.equal(boilerDoc.format, '.txt');
  assert.equal(boilerDoc.dirty, true);
  assert.ok(boilerDoc.tags.includes('home'));
  assert.ok(boilerDoc.tags.includes('heating'));
  assert.ok(boilerDoc.body.includes('Attachment: Boiler Warranty.pdf'));

  const pdfDoc = await getDocument('Home/Boiler Warranty.pdf');
  assert.ok(pdfDoc);
  assert.ok(pdfDoc.pdfText.includes('WB8811'));
  assert.ok((await getBlob('Home/Boiler Warranty.pdf')) instanceof Blob);
  assert.equal(await getDocument('Taxes/Private NI.txt'), null);

  // Apply with explicit allowSensitive: true -> imports sensitive note too
  const res2 = await applyNotionImportPlan(plan, {
    allowSensitive: true,
    putDocument,
    putBlob,
  });
  assert.equal(res2.importedNotes, 2);
  assert.equal(res2.skippedSensitive, 0);
  assert.ok(await getDocument('Taxes/Private NI.txt'));
});

