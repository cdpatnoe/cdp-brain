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
  deleteDeletion,
  deleteDocument,
  exportVaultBackup,
  getAllDeletions,
  getAllDocuments,
  getBlob,
  getDocument,
  importVaultBackup,
  loadSettings,
  putBlob,
  putDeletion,
  putDocument,
  renameDocument,
  saveSettings,
  seedStarterVaultIfEmpty,
} from '../js/storage.js';
import { deflateRawSync } from 'node:zlib';
import {
  disconnectGoogleDrive,
  getDriveAuthState,
  isDriveConnected,
  syncWithGoogleDrive,
  trashDriveFileNow,
} from '../js/drive.js';
import {
  applyNotionImportPlan,
  notionMarkdownToPlainText,
  parseCsv,
  planNotionImport,
  readZipEntries,
  stripNotionUuid,
} from '../js/notionImport.js';
import { buildZipArchive, computeCrc32, exportVaultAsZip } from '../js/zipExport.js';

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
  assert.equal(lines[0], '# cdp-brain — Index');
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
    'BT /F1 12 Tf 72 720 Td (Hello cdp-brain \\(PDF\\)) Tj 0 -16 Td [(Euro) -150 (star)] TJ ET'
  );
  const text1 = await extractPdfTextFromBuffer(uncompressedPdf);
  assert.match(text1, /Hello cdp-brain \(PDF\)/);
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

  // Default folder is cdp-brain
  assert.equal(loadSettings().vaultFolderName, 'cdp-brain');

  // Verify seamless legacy settings migration from refvault_pwa_settings_v1 -> cdp_brain_settings_v1
  const mockStore = new Map([
    [
      'refvault_pwa_settings_v1',
      JSON.stringify({
        googleClientId: 'legacy-client.apps.googleusercontent.com',
        vaultFolderName: 'Reference Vault',
        theme: 'dark',
        accessToken: 'SHOULD_NOT_MIGRATE',
      }),
    ],
  ]);
  const prevLocalStorage = globalThis.localStorage;
  globalThis.localStorage = {
    getItem: (k) => (mockStore.has(k) ? mockStore.get(k) : null),
    setItem: (k, v) => mockStore.set(k, String(v)),
  };
  try {
    const migrated = loadSettings();
    assert.equal(migrated.googleClientId, 'legacy-client.apps.googleusercontent.com');
    assert.equal(migrated.vaultFolderName, 'Reference Vault');
    assert.equal(migrated.theme, 'dark');
    assert.equal('accessToken' in migrated, false);
    assert.ok(mockStore.has('cdp_brain_settings_v1'));
    assert.equal(mockStore.get('cdp_brain_settings_v1').includes('SHOULD_NOT_MIGRATE'), false);
  } finally {
    globalThis.localStorage = prevLocalStorage;
  }

  const saved = saveSettings({
    googleClientId: '12345-test.apps.googleusercontent.com',
    vaultFolderName: 'cdp-brain',
    theme: 'dark',
    accessToken: 'SHOULD_NEVER_BE_STORED',
    token: 'ALSO_NEVER_STORED',
  });
  assert.equal(saved.googleClientId, '12345-test.apps.googleusercontent.com');
  assert.equal(saved.vaultFolderName, 'cdp-brain');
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
          jsonData: { files: [{ id: driveState.rootId, name: 'cdp-brain' }] },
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
          name: 'cdp-brain',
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
    folderName: 'cdp-brain',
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
    folderName: 'cdp-brain',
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
    folderName: 'cdp-brain',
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
  assert.match(txtUpload.contentType, /^multipart\/related; boundary=cdp_brain_boundary_/);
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
  assert.ok(String(indexUpload.body).includes('# cdp-brain — Index'));
  assert.ok(
    String(indexUpload.body).includes('| Title | Folder | Tags | Format | Updated | Summary |')
  );

  // --- Pass 4: Explicit allowSensitive: true uploads the blocked note as text/plain ---
  driveState.uploads.length = 0;
  const res4 = await syncWithGoogleDrive({
    folderName: 'cdp-brain',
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

// ---------------------------------------------------------------------------
// 8. Pure-JS ZIP Archive Builder & Vault ZIP Export (v0.6.0)
// ---------------------------------------------------------------------------

test('buildZipArchive & exportVaultAsZip compute accurate CRC-32, set UTF-8 flag, and round-trip via readZipEntries', async () => {
  _resetInMemoryStorageForTests();

  // Verify standard IEEE 802.3 CRC-32 vector ("123456789" -> 0xcbf43926)
  assert.equal(computeCrc32(new TextEncoder().encode('123456789')), 0xcbf43926);
  assert.equal(computeCrc32(new Uint8Array(0)), 0x00000000);

  // Direct buildZipArchive check: verify UTF-8 flag bit 11 (0x0800) & STORE method 0
  const rawZip = buildZipArchive([
    { path: 'Travel/Café Itinerary.txt', data: 'Eurostar — café & croissants 🚆' },
    { path: 'Empty.txt', data: new Uint8Array(0) },
  ]);
  const rawView = new DataView(rawZip.buffer, rawZip.byteOffset, rawZip.byteLength);
  assert.equal(rawView.getUint32(0, true), 0x04034b50); // Local File Header signature
  assert.equal(rawView.getUint16(6, true) & 0x0800, 0x0800); // UTF-8 bit 11
  assert.equal(rawView.getUint16(8, true), 0); // STORE method 0

  const parsedRaw = await readZipEntries(rawZip);
  assert.equal(parsedRaw.length, 2);
  const cafeEntry = parsedRaw.find((e) => e.path === 'Travel/Café Itinerary.txt');
  assert.ok(cafeEntry);
  assert.equal(new TextDecoder().decode(cafeEntry.bytes), 'Eurostar — café & croissants 🚆');

  // Full vault export via exportVaultAsZip: UTF-8 .txt notes + binary PDF + missing blob skipped + _index.md
  await putDocument(
    parsePlainNote(
      'README.txt',
      'Root guide with UTF-8 café notes.\n#guide\n',
      Date.parse('2026-12-29T10:00:00.000Z'),
      { source: 'local' }
    )
  );
  await putDocument(
    parsePlainNote(
      'Home/Boiler — Café.txt',
      'Keep pressure at 1.5 bar.\n#home #boiler\n',
      Date.parse('2026-12-29T10:05:00.000Z'),
      { source: 'local' }
    )
  );

  const pdfBytes = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x34, 0x00, 0xff]);
  await putDocument({
    relPath: 'Home/Warranty.pdf',
    folder: 'Home',
    title: 'Warranty',
    tags: ['home'],
    format: '.pdf',
    updated: '2026-12-29',
    summary: 'Boiler warranty',
    body: '',
    pdfText: 'Valid until 2030',
    size: pdfBytes.byteLength,
    source: 'local',
  });
  await putBlob('Home/Warranty.pdf', new Blob([pdfBytes], { type: 'application/pdf' }));

  // Attachment whose blob is missing should be skipped gracefully
  await putDocument({
    relPath: 'Home/MissingPhoto.png',
    folder: 'Home',
    title: 'MissingPhoto',
    tags: [],
    format: '.png',
    updated: '2026-12-29',
    summary: 'Image attachment',
    body: '',
    pdfText: '',
    size: 128,
    source: 'local',
  });

  const exported = await exportVaultAsZip({
    getAllDocuments,
    getBlob,
    includeIndexMd: true,
  });
  assert.equal(exported.fileCount, 4); // README.txt, Home/Boiler — Café.txt, Home/Warranty.pdf, _index.md
  assert.match(exported.filename, /^cdp-brain-\d{4}-\d{2}-\d{2}\.zip$/);

  const entries = await readZipEntries(exported.bytes);
  const byPath = new Map(entries.map((e) => [e.path, e.bytes]));

  assert.equal(entries.length, 4);
  assert.equal(
    new TextDecoder().decode(byPath.get('Home/Boiler — Café.txt')),
    'Keep pressure at 1.5 bar.\n#home #boiler\n'
  );
  assert.deepEqual(Array.from(byPath.get('Home/Warranty.pdf')), Array.from(pdfBytes));

  const indexText = new TextDecoder().decode(byPath.get('_index.md'));
  assert.ok(indexText.includes('# cdp-brain — Index'));
  assert.ok(indexText.includes('| Title | Folder | Tags | Format | Updated | Summary |'));
  assert.ok(indexText.includes('Boiler — Café'));
  assert.ok(indexText.includes('Warranty'));

  // includeIndexMd: false omits _index.md
  const exportedNoIndex = await exportVaultAsZip({
    getAllDocuments,
    getBlob,
    includeIndexMd: false,
  });
  assert.equal(exportedNoIndex.fileCount, 3);
  const entriesNoIndex = await readZipEntries(exportedNoIndex.bytes);
  assert.equal(entriesNoIndex.some((e) => e.path === '_index.md'), false);
});

// ---------------------------------------------------------------------------
// 9. Storage v2: renameDocument, deletion tombstones, and customFolders
// ---------------------------------------------------------------------------

test('storage v2 supports renameDocument (doc + blob + stale tombstone clear), deletions CRUD, and customFolders settings', async () => {
  _resetInMemoryStorageForTests();

  // customFolders settings sanitization
  assert.deepEqual(loadSettings().customFolders, []);
  const s = saveSettings({
    customFolders: ['  Work/2026  ', 'work/2026', '../bad', '.hidden', 'Home', '/Travel/'],
  });
  assert.deepEqual(s.customFolders, ['Work/2026', 'Home', 'Travel']);
  assert.deepEqual(loadSettings().customFolders, ['Work/2026', 'Home', 'Travel']);

  // Deletions tombstone CRUD
  const tombstone = await putDeletion({
    relPath: 'Travel/New Boiler.pdf',
    driveFileId: 'old-trashed-id',
  });
  assert.equal(tombstone.relPath, 'Travel/New Boiler.pdf');
  assert.equal(tombstone.driveFileId, 'old-trashed-id');
  assert.equal((await getAllDeletions()).length, 1);

  // Seed a Drive-backed PDF with a binary blob + another doc to test collisions
  const originalBytes = new Uint8Array([9, 8, 7, 6, 5]);
  await putDocument({
    relPath: 'Home/Old Boiler.pdf',
    folder: 'Home',
    title: 'Old Boiler',
    tags: ['home', 'boiler'],
    format: '.pdf',
    updated: '2026-01-01',
    summary: 'Boiler manual',
    body: '',
    pdfText: 'Pressure 1.5 bar',
    size: originalBytes.byteLength,
    mtimeMs: 1000,
    driveFileId: 'drive-pdf-42',
    driveModifiedTime: '2026-01-01T00:00:00.000Z',
    dirty: false,
    source: 'drive',
  });
  await putBlob('Home/Old Boiler.pdf', new Blob([originalBytes], { type: 'application/pdf' }));

  await putDocument(
    parsePlainNote('Home/Existing.txt', 'Already here\n', Date.now(), { source: 'local' })
  );

  // Collision must reject
  await assert.rejects(
    () => renameDocument('Home/Old Boiler.pdf', 'Home/Existing.txt'),
    /already exists/i
  );

  // Path traversal / hidden segment must reject
  await assert.rejects(
    () => renameDocument('Home/Old Boiler.pdf', '../Escape.pdf'),
    /Forbidden|Invalid/i
  );
  await assert.rejects(
    () => renameDocument('Home/Old Boiler.pdf', 'Home/.secret.pdf'),
    /Forbidden|Invalid/i
  );

  // Valid move + rename: moves doc + blob, preserves Drive metadata, marks dirty, clears stale tombstone
  const renamed = await renameDocument('Home/Old Boiler.pdf', 'Travel/New Boiler.pdf');
  assert.equal(renamed.relPath, 'Travel/New Boiler.pdf');
  assert.equal(renamed.folder, 'Travel');
  assert.equal(renamed.title, 'New Boiler');
  assert.equal(renamed.dirty, true);
  assert.equal(renamed.driveFileId, 'drive-pdf-42');
  assert.equal(renamed.driveModifiedTime, '2026-01-01T00:00:00.000Z');
  assert.equal(renamed.pdfText, 'Pressure 1.5 bar');
  assert.deepEqual(renamed.tags, ['home', 'boiler']);
  assert.equal(renamed.format, '.pdf');
  assert.equal(renamed.source, 'drive');

  assert.equal(await getDocument('Home/Old Boiler.pdf'), null);
  assert.equal(await getBlob('Home/Old Boiler.pdf'), null);
  const movedBlob = await getBlob('Travel/New Boiler.pdf');
  assert.ok(movedBlob instanceof Blob);
  assert.deepEqual(Array.from(new Uint8Array(await movedBlob.arrayBuffer())), [9, 8, 7, 6, 5]);

  // Stale tombstone at destination path was cleared automatically
  assert.deepEqual(await getAllDeletions(), []);

  // Same-path rename succeeds cleanly without collision error
  const samePath = await renameDocument('Travel/New Boiler.pdf', 'Travel/New Boiler.pdf');
  assert.equal(samePath.relPath, 'Travel/New Boiler.pdf');

  // deleteDeletion works directly
  await putDeletion({ relPath: 'Home/Existing.txt', driveFileId: 'id-99' });
  assert.equal((await getAllDeletions()).length, 1);
  await deleteDeletion('Home/Existing.txt');
  assert.equal((await getAllDeletions()).length, 0);
});

// ---------------------------------------------------------------------------
// 10. Drive Sync v0.6.0: Trash tombstones, Rename/Move in place, Force Full Sync
// ---------------------------------------------------------------------------

test('syncWithGoogleDrive handles queued deletions (trash), in-place rename/move, and forceFullSync prune', async () => {
  _resetInMemoryStorageForTests();
  await disconnectGoogleDrive();

  // trashDriveFileNow returns false when disconnected or missing fileId
  assert.equal(await trashDriveFileNow(''), false);
  assert.equal(await trashDriveFileNow('file-1'), false);

  const readmeBody = 'Root readme.\n#guide\n';
  const boilerBody = 'Boiler reset instructions.\n#home #boiler\n';
  const toDeleteBody = 'Old note to trash.\n#archive\n';
  const remoteDeletedBody = 'Will disappear on Drive.\n#home\n';

  const mockDrive = {
    rootId: 'folder-root',
    homeId: 'folder-home',
    travelId: 'folder-travel',
    trashedRequests: [],
    uploads: [],
    downloads: [],
    filesByParent: {
      'folder-root': [
        {
          id: 'file-readme',
          name: 'README.txt',
          mimeType: 'text/plain',
          modifiedTime: '2026-12-28T10:00:00.000Z',
          size: String(new TextEncoder().encode(readmeBody).byteLength),
          parents: ['folder-root'],
        },
        {
          id: 'folder-home',
          name: 'Home',
          mimeType: 'application/vnd.google-apps.folder',
          parents: ['folder-root'],
        },
        {
          id: 'folder-travel',
          name: 'Travel',
          mimeType: 'application/vnd.google-apps.folder',
          parents: ['folder-root'],
        },
      ],
      'folder-home': [
        {
          id: 'file-boiler',
          name: 'Boiler.txt',
          mimeType: 'text/plain',
          modifiedTime: '2026-12-28T11:00:00.000Z',
          size: String(new TextEncoder().encode(boilerBody).byteLength),
          parents: ['folder-home'],
        },
        {
          id: 'file-to-trash',
          name: 'Old Note.txt',
          mimeType: 'text/plain',
          modifiedTime: '2026-12-28T11:30:00.000Z',
          size: String(new TextEncoder().encode(toDeleteBody).byteLength),
          parents: ['folder-home'],
        },
        {
          id: 'file-remote-gone',
          name: 'Remote Gone.txt',
          mimeType: 'text/plain',
          modifiedTime: '2026-12-28T11:45:00.000Z',
          size: String(new TextEncoder().encode(remoteDeletedBody).byteLength),
          parents: ['folder-home'],
        },
      ],
      'folder-travel': [],
    },
    fileContents: {
      'file-readme': readmeBody,
      'file-boiler': boilerBody,
      'file-to-trash': toDeleteBody,
      'file-remote-gone': remoteDeletedBody,
    },
  };

  function jsonResp(data, status = 200) {
    return {
      ok: status >= 200 && status < 300,
      status,
      statusText: 'OK',
      async json() {
        return data;
      },
      async text() {
        return JSON.stringify(data);
      },
    };
  }

  const mockFetch = async (url, options = {}) => {
    const method = (options.method || 'GET').toUpperCase();
    const u = new URL(url);

    if (method === 'GET' && u.pathname === '/drive/v3/files') {
      const q = u.searchParams.get('q') || '';
      if (q.includes("mimeType = 'application/vnd.google-apps.folder'")) {
        return jsonResp({ files: [{ id: mockDrive.rootId, name: 'cdp-brain' }] });
      }
      const m = /'([^']+)' in parents/.exec(q);
      return jsonResp({ files: mockDrive.filesByParent[m?.[1]] || [] });
    }

    if (method === 'GET' && u.pathname === `/drive/v3/files/${mockDrive.rootId}`) {
      return jsonResp({
        id: mockDrive.rootId,
        name: 'cdp-brain',
        mimeType: 'application/vnd.google-apps.folder',
        trashed: false,
      });
    }

    if (method === 'GET' && u.searchParams.get('alt') === 'media') {
      const fileId = u.pathname.split('/')[4];
      mockDrive.downloads.push(fileId);
      return {
        ok: true,
        status: 200,
        statusText: 'OK',
        async text() {
          return mockDrive.fileContents[fileId] || '';
        },
      };
    }

    // PATCH metadata (Drive Trash)
    if (method === 'PATCH' && u.pathname.startsWith('/drive/v3/files/')) {
      const fileId = u.pathname.split('/')[4];
      const payload = JSON.parse(options.body);
      mockDrive.trashedRequests.push({ fileId, payload });
      if (payload.trashed === true) {
        for (const parent of Object.keys(mockDrive.filesByParent)) {
          mockDrive.filesByParent[parent] = mockDrive.filesByParent[parent].filter(
            (f) => f.id !== fileId
          );
        }
      }
      return jsonResp({ id: fileId, trashed: Boolean(payload.trashed) });
    }

    // Multipart upload (POST create or PATCH update/move/rename)
    if (
      (method === 'POST' || method === 'PATCH') &&
      u.pathname.startsWith('/upload/drive/v3/files')
    ) {
      const fileId = method === 'PATCH' ? u.pathname.split('/')[5] : 'file-new-999';
      const addParents = u.searchParams.get('addParents') || '';
      const removeParents = u.searchParams.get('removeParents') || '';
      mockDrive.uploads.push({
        method,
        fileId,
        addParents,
        removeParents,
        body: String(options.body),
      });

      // Reflect in-place move & rename in mockDrive state
      if (method === 'PATCH') {
        const metaMatch = /\r\n\r\n(\{[^\r\n]+\})\r\n/.exec(String(options.body));
        const meta = metaMatch ? JSON.parse(metaMatch[1]) : {};
        let movedItem = null;
        for (const p of Object.keys(mockDrive.filesByParent)) {
          const idx = mockDrive.filesByParent[p].findIndex((f) => f.id === fileId);
          if (idx !== -1) {
            movedItem = mockDrive.filesByParent[p][idx];
            if (addParents && removeParents && p === removeParents) {
              mockDrive.filesByParent[p].splice(idx, 1);
            }
            break;
          }
        }
        if (movedItem) {
          if (meta.name) movedItem.name = meta.name;
          if (addParents && removeParents) {
            movedItem.parents = [addParents];
            mockDrive.filesByParent[addParents] = mockDrive.filesByParent[addParents] || [];
            mockDrive.filesByParent[addParents].push(movedItem);
          }
          movedItem.modifiedTime = '2026-12-29T10:00:00.000Z';
        }
      }

      return jsonResp({
        id: fileId,
        modifiedTime: '2026-12-29T10:00:00.000Z',
        size: String(String(options.body).length),
      });
    }

    throw new Error(`Unexpected mocked Drive request: ${method} ${url}`);
  };

  // Initial pull of all 4 Drive docs
  const initRes = await syncWithGoogleDrive({
    folderName: 'cdp-brain',
    syncIndexMd: false,
    fetchImpl: mockFetch,
    tokenOverride: 'tok-v060',
  });
  assert.equal(initRes.pulled, 4);
  assert.equal(initRes.trashed, 0);
  assert.equal(initRes.pruned, 0);

  // --- Test A: Queued deletion tombstone -> PATCH {"trashed": true}, cleared, not re-pulled ---
  await deleteDocument('Home/Old Note.txt');
  await putDeletion({ relPath: 'Home/Old Note.txt', driveFileId: 'file-to-trash' });

  // --- Test B: Rename & move Drive-backed note -> PATCH with new name + addParents/removeParents ---
  await renameDocument('Home/Boiler.txt', 'Travel/Heating Guide.txt');

  mockDrive.trashedRequests.length = 0;
  mockDrive.uploads.length = 0;
  mockDrive.downloads.length = 0;

  const syncRes = await syncWithGoogleDrive({
    folderName: 'cdp-brain',
    folderId: initRes.folderId,
    syncIndexMd: false,
    fetchImpl: mockFetch,
    tokenOverride: 'tok-v060',
  });

  // Verify deletion tombstone trashed & cleared
  assert.equal(syncRes.trashed, 1);
  assert.equal(mockDrive.trashedRequests.length, 1);
  assert.equal(mockDrive.trashedRequests[0].fileId, 'file-to-trash');
  assert.deepEqual(mockDrive.trashedRequests[0].payload, { trashed: true });
  assert.deepEqual(await getAllDeletions(), []);
  assert.equal(await getDocument('Home/Old Note.txt'), null);

  // Verify renamed/moved file used PATCH in place (no POST duplicate!) with addParents & removeParents
  assert.equal(syncRes.pushed, 1);
  assert.equal(mockDrive.uploads.length, 1);
  assert.equal(mockDrive.uploads[0].method, 'PATCH');
  assert.equal(mockDrive.uploads[0].fileId, 'file-boiler');
  assert.equal(mockDrive.uploads[0].addParents, 'folder-travel');
  assert.equal(mockDrive.uploads[0].removeParents, 'folder-home');
  assert.ok(mockDrive.uploads[0].body.includes('"name":"Heating Guide.txt"'));

  // Old path was NOT re-pulled as a duplicate!
  assert.equal(await getDocument('Home/Boiler.txt'), null);
  const movedDoc = await getDocument('Travel/Heating Guide.txt');
  assert.ok(movedDoc);
  assert.equal(movedDoc.dirty, false);
  assert.equal(movedDoc.driveFileId, 'file-boiler');

  // --- Test C: forceFullSync: true re-pulls unchanged files, prunes remotely-deleted clean Drive docs, preserves local dirty notes ---
  // Remove 'file-remote-gone' directly on Drive (simulating delete from another device)
  mockDrive.filesByParent['folder-home'] = mockDrive.filesByParent['folder-home'].filter(
    (f) => f.id !== 'file-remote-gone'
  );

  // Add an unsynced local dirty note + edit README.txt locally (dirty)
  const localReadme = await getDocument('README.txt');
  await putDocument({
    ...localReadme,
    body: 'Unsaved local edit on README.\n#guide\n',
    dirty: true,
  });
  await putDocument(
    parsePlainNote('Home/Draft Note.txt', 'Brand new dirty local draft.\n#home\n', Date.now(), {
      dirty: true,
      source: 'local',
    })
  );

  // Note: mockDrive now has README.txt (locally dirty) and Travel/Heating Guide.txt (clean, unchanged)
  // Locally we also have Home/Remote Gone.txt (clean, source: 'drive') which should be pruned!
  mockDrive.downloads.length = 0;
  mockDrive.uploads.length = 0;

  // For this test we also block uploading by keeping Draft Note clean or letting it push cleanly;
  // check that dirty README was NOT overwritten by Drive pull during forceFullSync!
  const fullRes = await syncWithGoogleDrive({
    folderName: 'cdp-brain',
    folderId: initRes.folderId,
    syncIndexMd: false,
    forceFullSync: true,
    fetchImpl: mockFetch,
    tokenOverride: 'tok-v060',
  });

  // Heating Guide.txt was unchanged on Drive yet was re-downloaded because forceFullSync === true
  assert.ok(mockDrive.downloads.includes('file-boiler'));
  assert.equal(fullRes.pulled, 1);
  // Remote Gone.txt (clean Drive doc missing remotely) was pruned
  assert.equal(fullRes.pruned, 1);
  assert.equal(await getDocument('Home/Remote Gone.txt'), null);
  // Dirty README.txt was NOT overwritten by old Drive content (and was pushed instead!)
  assert.equal(mockDrive.downloads.includes('file-readme'), false);
  const afterReadme = await getDocument('README.txt');
  assert.equal(afterReadme.body, 'Unsaved local edit on README.\n#guide\n');
  // Local dirty draft was preserved (and pushed)
  assert.ok(await getDocument('Home/Draft Note.txt'));

  // Direct trashDriveFileNow with tokenOverride succeeds
  const trashedDirect = await trashDriveFileNow('file-readme', {
    fetchImpl: mockFetch,
    tokenOverride: 'tok-v060',
  });
  assert.equal(trashedDirect, true);
});


