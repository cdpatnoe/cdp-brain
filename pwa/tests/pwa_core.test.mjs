import test from 'node:test';
import assert from 'node:assert/strict';

import {
  extractFirstHeading,
  extractSummary,
  parseFrontmatter,
  renderIndexMarkdown,
  renderMarkdownSafe,
  serializeMarkdown,
} from '../js/markdown.js';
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
import {
  disconnectGoogleDrive,
  getDriveAuthState,
  isDriveConnected,
  syncWithGoogleDrive,
} from '../js/drive.js';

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
// 1. Markdown frontmatter, serialization, safe rendering, and _index.md
// ---------------------------------------------------------------------------

test('parseFrontmatter handles BOM, control chars, inline, comma, and multiline tags', () => {
  const inlineDoc =
    '\ufeff---\n' +
    'title: "Boiler\x07 Manual Notes"\n' +
    'tags: [home, "#boiler", Boiler, maintenance]\n' +
    'updated: 2026-12-29\n' +
    'summary: Service interval and reset.\n' +
    '---\n\n# Boiler Manual\n\nKeep pressure at 1.5 bar.\n';

  const parsed = parseFrontmatter(inlineDoc);
  assert.equal(parsed.meta.title, 'Boiler Manual Notes');
  assert.deepEqual(parsed.meta.tags, ['home', 'boiler', 'maintenance']);
  assert.equal(parsed.meta.updated, '2026-12-29');
  assert.equal(parsed.meta.summary, 'Service interval and reset.');
  assert.match(parsed.body, /^# Boiler Manual/);

  const multilineDoc =
    '---\n' +
    'title: Eurostar Checklist\n' +
    'tags:\n' +
    '  - travel\n' +
    '  - "#eurostar"\n' +
    '  - packing\n' +
    '---\nPack light.\n';
  const multi = parseFrontmatter(multilineDoc);
  assert.deepEqual(multi.meta.tags, ['travel', 'eurostar', 'packing']);

  const commaDoc = '---\ntitle: Tax Notes\ntags: taxes, hmrc, 2026\n...\nBody line.\n';
  const comma = parseFrontmatter(commaDoc);
  assert.deepEqual(comma.meta.tags, ['taxes', 'hmrc', '2026']);
  assert.equal(comma.body, 'Body line.\n');
});

test('serializeMarkdown roundtrips cleanly through parseFrontmatter', () => {
  const serialized = serializeMarkdown(
    {
      title: 'Home: Boiler Notes',
      tags: ['home', '#boiler', 'home'],
      updated: '2026-12-29',
      summary: 'Reset steps & engineer number',
    },
    '# Boiler\n\nHold reset for 3s.'
  );
  const parsed = parseFrontmatter(serialized);
  assert.equal(parsed.meta.title, 'Home: Boiler Notes');
  assert.deepEqual(parsed.meta.tags, ['home', 'boiler']);
  assert.equal(parsed.meta.updated, '2026-12-29');
  assert.equal(parsed.meta.summary, 'Reset steps & engineer number');
  assert.equal(parsed.body.trim(), '# Boiler\n\nHold reset for 3s.');
});

test('extractFirstHeading and extractSummary skip code fences and strip markdown syntax', () => {
  const md = [
    '```markdown',
    '# Not a real heading',
    '```',
    '',
    '# Real Heading',
    '',
    '| Col | Val |',
    '| --- | --- |',
    '---',
    '- [x] Check [Boiler Guide](https://example.com) for **pressure** `1.5 bar`\x07',
  ].join('\n');

  assert.equal(extractFirstHeading(md), 'Real Heading');
  assert.equal(extractSummary(md), 'Check Boiler Guide for pressure 1.5 bar');
  assert.equal(extractSummary('A'.repeat(200), 20).length, 20);
  assert.ok(extractSummary('A'.repeat(200), 20).endsWith('…'));
});

test('renderMarkdownSafe prevents XSS and renders headings, tables, checkboxes, and safe links', () => {
  const hostileMd = [
    '# Title',
    '',
    '## Subheading',
    '',
    '<script>alert(1)</script><img src=x onerror=alert(2)>',
    '',
    'Bad links: [click](javascript:alert(1)), [obf](java\tscript:alert(2)), [data](data:text/html,<svg/onload=alert(3)>), [vb](vbscript:msgbox(1)), [proto](//evil.example)',
    '',
    'Good links: [Docs](https://example.com/guide) and [Boiler](Home/Boiler.md) and [Top](#top)',
    '',
    '- [x] Completed **step** with `code`',
    '- [ ] Pending *item*',
    '',
    '| Item | Status |',
    '| :--- | :--- |',
    '| Filter | Clean |',
    '',
    '> Quoted note',
    '',
    '---',
  ].join('\n');

  const html = renderMarkdownSafe(hostileMd, 3);

  // Strict XSS safety
  assert.doesNotMatch(html, /<script/i);
  assert.doesNotMatch(html, /<img/i);
  assert.doesNotMatch(html, /javascript:/i);
  assert.doesNotMatch(html, /vbscript:/i);
  assert.doesNotMatch(html, /data:text\/html/i);
  assert.doesNotMatch(html, /href="\/\/evil\.example"/i);
  assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));

  // Heading base level offset (3 -> h3, h4, no h1/h2)
  assert.ok(html.includes('<h3>Title</h3>'));
  assert.ok(html.includes('<h4>Subheading</h4>'));
  assert.doesNotMatch(html, /<h[12]>/);

  // Safe links
  assert.ok(
    html.includes('<a href="https://example.com/guide" target="_blank" rel="noopener noreferrer">Docs</a>')
  );
  assert.ok(html.includes('data-vault-link="Home/Boiler.md"'));
  assert.ok(html.includes('<a href="#top">Top</a>'));

  // Accessible checkboxes, inline formatting, table, blockquote, hr
  assert.ok(html.includes('Completed: </span>Completed <strong>step</strong> with <code>code</code>'));
  assert.ok(html.includes('Not completed: </span>Pending <em>item</em>'));
  assert.ok(html.includes('<th scope="col">Item</th>'));
  assert.ok(html.includes('<td>Clean</td>'));
  assert.ok(html.includes('<blockquote><p>Quoted note</p></blockquote>'));
  assert.ok(html.includes('<hr>'));
});

test('renderIndexMarkdown outputs exact header, deterministic sort, and pipe escaping', () => {
  const indexMd = renderIndexMarkdown([
    {
      relPath: 'Travel/Zebra.md',
      folder: 'Travel',
      title: 'Zebra | Trip',
      tags: ['travel', 'rail'],
      format: '.md',
      updated: '2026-12-20',
      summary: 'Line 1\nLine 2\x07',
    },
    {
      relPath: 'README.md',
      folder: '/',
      title: 'Reference Vault Guide',
      tags: ['guide'],
      format: '.md',
      updated: '2026-12-29',
      summary: 'Root guide',
    },
    {
      relPath: 'Home/Boiler.md',
      folder: 'Home',
      title: 'Boiler Notes',
      tags: [],
      format: '.md',
      updated: '2026-12-21',
      summary: '',
    },
  ]);

  const lines = indexMd.split('\n');
  assert.ok(lines.includes('| Title | Folder | Tags | Format | Updated | Summary |'));
  const dataRows = lines.filter((l) => l.startsWith('| ') && !l.startsWith('| Title ') && !l.startsWith('| :---'));
  assert.equal(dataRows.length, 3);
  // Root '/' first, then Home, then Travel
  assert.match(dataRows[0], /^\| Reference Vault Guide \| \/ \| #guide \| \.md \|/);
  assert.match(dataRows[1], /^\| Boiler Notes \| Home \| — \| \.md \| 2026-12-21 \| — \|$/);
  assert.match(dataRows[2], /^\| Zebra \\\| Trip \| Travel \| #travel #rail \| \.md \| 2026-12-20 \| Line 1 Line 2 \|$/);
});

// ---------------------------------------------------------------------------
// 2. Privacy scanner parity & redaction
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

test('starter notes pass privacy scanner with zero false positives', async () => {
  _resetInMemoryStorageForTests();
  const seeded = await seedStarterVaultIfEmpty();
  assert.equal(seeded, true);
  assert.equal(await seedStarterVaultIfEmpty(), false);

  const docs = await getAllDocuments();
  assert.equal(docs.length, 4);
  for (const doc of docs) {
    const md = serializeMarkdown(doc, doc.body);
    const findings = scanSensitive(md, doc.relPath);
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
      relPath: 'README.md',
      folder: '/',
      title: 'Reference Vault Guide',
      tags: ['guide'],
      summary: 'Overview of your notes and boiler tips.',
      body: 'General guide mentioning boiler once.',
      pdfText: '',
    },
    {
      relPath: 'Home/Boiler Manual Notes.md',
      folder: 'Home',
      title: 'Boiler Manual Notes',
      tags: ['home', 'boiler'],
      summary: 'Reset steps for hot water.',
      body: 'Keep the hot water pressure at 1.5 bar. Follow self-assessment maintenance.',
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
      relPath: 'Travel/Eurostar.md',
      folder: 'Travel',
      title: 'Eurostar Checklist',
      tags: ['travel'],
      summary: 'St Pancras departure notes.',
      body: 'Arrive early at St Pancras.',
      pdfText: '',
    },
  ];

  // Title + tag match outranks body/summary match
  const boilerHits = searchDocuments(docs, 'boiler');
  assert.equal(boilerHits.length, 2);
  assert.equal(boilerHits[0].doc.relPath, 'Home/Boiler Manual Notes.md');
  assert.ok(boilerHits[0].score > boilerHits[1].score);

  // Quoted phrase & hyphenated query
  const phraseHits = searchDocuments(docs, '"hot water" self-assessment');
  assert.equal(phraseHits.length, 1);
  assert.equal(phraseHits[0].doc.relPath, 'Home/Boiler Manual Notes.md');

  // PDF text search
  const pdfHits = searchDocuments(docs, 'bleed valve 5mm');
  assert.equal(pdfHits.length, 1);
  assert.equal(pdfHits[0].doc.relPath, 'Home/Radiator Manual.pdf');
  assert.match(pdfHits[0].snippet, /Bleed valve key size 5mm/i);

  // Root folder '/' filter MUST preserve exact root match
  const rootOnly = searchDocuments(docs, '', { folder: '/' });
  assert.equal(rootOnly.length, 1);
  assert.equal(rootOnly[0].doc.relPath, 'README.md');

  // Empty query deterministic ordering: root '/' first, then folder A-Z, then title A-Z
  const allSorted = searchDocuments(docs, '');
  assert.deepEqual(
    allSorted.map((h) => h.doc.relPath),
    [
      'README.md',
      'Home/Boiler Manual Notes.md',
      'Home/Radiator Manual.pdf',
      'Travel/Eurostar.md',
    ]
  );

  // Tag filter
  const tagFiltered = searchDocuments(docs, '', { tag: '#boiler' });
  assert.equal(tagFiltered.length, 1);
  assert.equal(tagFiltered[0].doc.relPath, 'Home/Boiler Manual Notes.md');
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
// 5. Storage settings allowlist & backup roundtrip
// ---------------------------------------------------------------------------

test('storage settings never persist OAuth tokens and backup roundtrips docs + blobs', async () => {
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
  await putBlob('Home/Warranty.pdf', new Blob([new Uint8Array([1, 2, 3, 4])], { type: 'application/pdf' }));

  const backupJson = await exportVaultBackup();
  assert.equal(backupJson.includes('SHOULD_NEVER_BE_STORED'), false);

  await deleteDocument('Home/Warranty.pdf');
  await deleteBlob('Home/Warranty.pdf');
  assert.equal(await getDocument('Home/Warranty.pdf'), null);
  assert.equal(await getBlob('Home/Warranty.pdf'), null);

  const restored = await importVaultBackup(backupJson);
  assert.equal(restored.importedDocuments, 1);
  assert.equal(restored.importedBlobs, 1);

  const doc = await getDocument('Home/Warranty.pdf');
  assert.equal(doc.pdfText, 'Warranty valid until 2030');
  const blob = await getBlob('Home/Warranty.pdf');
  assert.ok(blob instanceof Blob);
  assert.deepEqual(Array.from(new Uint8Array(await blob.arrayBuffer())), [1, 2, 3, 4]);
});

// ---------------------------------------------------------------------------
// 6. Google Drive incremental sync (pull, unchanged skip, export, push, privacy block)
// ---------------------------------------------------------------------------

test('syncWithGoogleDrive performs incremental pull, Google Doc export, raw push, and privacy blocking', async () => {
  _resetInMemoryStorageForTests();
  await disconnectGoogleDrive();
  assert.equal(isDriveConnected(), false);
  assert.deepEqual(getDriveAuthState(), { connected: false, expiresAt: 0 });

  const samplePdfBuf = buildMinimalPdfBuffer(
    'BT /F1 12 Tf 72 720 Td (Invoice 2026 Plumber Visit) Tj ET'
  );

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
          name: 'README.md',
          mimeType: 'text/markdown',
          modifiedTime: '2026-12-28T10:00:00.000Z',
          size: '92',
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
          name: 'Legacy Notes.md',
          mimeType: 'application/vnd.google-apps.document',
          modifiedTime: '2026-12-28T11:00:00.000Z',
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
      'file-readme':
        '---\ntitle: Drive README\ntags: [guide]\nupdated: 2026-12-28\n---\n\nWelcome from Drive.\n',
      'file-gdoc': '# Legacy Google Doc\n\nExported cleanly as Markdown.\n',
    },
  };

  function makeResponse({ ok = true, status = 200, jsonData = null, textData = '', binaryData = null }) {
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

    // Export legacy Google Doc as Markdown
    if (method === 'GET' && u.pathname.endsWith('/export')) {
      assert.equal(u.searchParams.get('mimeType'), 'text/markdown');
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
        method === 'PATCH'
          ? u.pathname.split('/')[5]
          : `file-uploaded-${++nextId}`;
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
          size: String(typeof options.body === 'string' ? options.body.length : options.body.byteLength),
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
  assert.equal(res1.pulled, 3); // README.md, Legacy Notes.md (exported), Plumber Invoice.pdf
  assert.equal(res1.skipped, 0);
  assert.equal(res1.indexSynced, true);

  const pulledReadme = await getDocument('README.md');
  assert.equal(pulledReadme.title, 'Drive README');
  assert.equal(pulledReadme.source, 'drive');

  const pulledGdoc = await getDocument('Home/Legacy Notes.md');
  assert.equal(pulledGdoc.title, 'Legacy Google Doc');
  assert.match(pulledGdoc.body, /Exported cleanly as Markdown/);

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
  assert.equal(res2.skipped, 3);
  assert.equal(driveState.downloads.length, 0);

  // --- Pass 3: Push clean dirty note (new subfolder) + block sensitive dirty note ---
  await putDocument({
    relPath: 'Travel/Train Times.md',
    folder: 'Travel',
    title: 'Train Times',
    tags: ['travel'],
    format: '.md',
    updated: '2026-12-29',
    summary: 'Eurostar morning train.',
    body: '# Train Times\n\nDepart 09:31 from St Pancras.',
    dirty: true,
    source: 'local',
  });

  await putDocument({
    relPath: 'Personal IDs/Tax Secret.md',
    folder: 'Personal IDs',
    title: 'Tax Secret',
    tags: ['taxes'],
    format: '.md',
    updated: '2026-12-29',
    summary: 'Sensitive test note',
    body: 'National Insurance: QQ123456C\npassword: MySecretValue123',
    dirty: true,
    source: 'local',
  });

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

  assert.equal(res3.pushed, 1); // Only Travel/Train Times.md
  assert.equal(res3.blockedSensitive.length, 1);
  assert.equal(res3.blockedSensitive[0].relPath, 'Personal IDs/Tax Secret.md');
  assert.equal(driveState.createdFolders.length, 1);
  assert.equal(driveState.createdFolders[0].name, 'Travel');

  // Verify uploaded note used raw text/markdown multipart/related (NOT Google Docs mime!)
  const noteUpload = driveState.uploads.find((u) => String(u.body).includes('Train Times.md'));
  assert.ok(noteUpload, 'Expected Train Times.md upload');
  assert.match(noteUpload.contentType, /^multipart\/related; boundary=/);
  assert.ok(String(noteUpload.body).includes('"mimeType":"text/markdown"'));
  assert.equal(String(noteUpload.body).includes('google-apps.document'), false);

  // Clean note is no longer dirty; blocked note stays dirty
  assert.equal((await getDocument('Travel/Train Times.md')).dirty, false);
  assert.equal((await getDocument('Personal IDs/Tax Secret.md')).dirty, true);

  // Verify _index.md was also pushed as raw text/markdown with PATCH to existing indexId
  const indexUpload = driveState.uploads.find((u) => String(u.body).includes('_index.md'));
  assert.ok(indexUpload, 'Expected _index.md upload');
  assert.equal(indexUpload.method, 'PATCH');
  assert.equal(indexUpload.id, 'file-index-1');
  assert.ok(String(indexUpload.body).includes('| Title | Folder | Tags | Format | Updated | Summary |'));

  // --- Pass 4: Explicit allowSensitive: true uploads the blocked note ---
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
  assert.equal((await getDocument('Personal IDs/Tax Secret.md')).dirty, false);
});
