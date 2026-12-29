/**
 * Offline-first Markdown frontmatter parser, serializer, safe XSS-proof
 * renderer, and deterministic `_index.md` generator.
 *
 * Parity with `src/refvault/parsers.py`, `src/refvault/indexer.py`, and
 * `src/refvault/webui.py`. Zero external dependencies.
 */

const CONTROL_CHAR_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g;
const CTRL_AND_SPACE_RE = /[\x00-\x20]+/g;
const HEADING_FIRST_RE = /^#\s+(.+?)\s*#*\s*$/;
const HEADING_ANY_RE = /^(#{1,6})\s+(.+?)\s*#*\s*$/;
const HR_RE = /^\s*([-*_])(?:\s*\1){2,}\s*$/;
const UL_RE = /^\s*[-*+]\s+(.*)$/;
const OL_RE = /^\s*\d+\.\s+(.*)$/;
const BQ_RE = /^\s*>\s?(.*)$/;
const TABLE_SEP_RE = /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)+\|?\s*$/;
const INLINE_CODE_RE = /`([^`]+)`/g;
const MD_LINK_RE = /\[([^\]]+)\]\(([^)]+)\)/g;
const MD_DECOR_RE = /[`*_~]+/g;
const WHITESPACE_RE = /\s+/g;
const BOLD_AST_RE = /\*\*(.+?)\*\*/g;
const BOLD_UND_RE = /(?<!\w)__(.+?)__(?!\w)/g;
const ITALIC_AST_RE = /(?<!\*)\*(?!\s)(.+?)(?<!\s)\*(?!\*)/g;
const ITALIC_UND_RE = /(?<!\w)_(?!\s)(.+?)(?<!\s)_(?!\w)/g;
const URL_SCHEME_RE = /^([a-zA-Z][a-zA-Z0-9+.-]*):/;

function stripControlChars(text) {
  return String(text ?? '').replace(CONTROL_CHAR_RE, '');
}

function escapeHtml(text) {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#x27;');
}

function stripQuotes(value) {
  const trimmed = String(value ?? '').trim();
  if (
    trimmed.length >= 2 &&
    trimmed[0] === trimmed[trimmed.length - 1] &&
    (trimmed[0] === "'" || trimmed[0] === '"')
  ) {
    const inner = trimmed.slice(1, -1);
    if (trimmed[0] === '"') {
      return inner.replace(/\\(["\\])/g, '$1').trim();
    }
    return inner.trim();
  }
  return trimmed;
}

function normalizeTags(rawTags) {
  const seen = new Set();
  const cleaned = [];
  for (const item of rawTags) {
    const tag = stripControlChars(stripQuotes(item))
      .replace(/^#+/, '')
      .trim();
    if (!tag) continue;
    const key = tag.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      cleaned.push(tag);
    }
  }
  return cleaned;
}

function extractTagsFromValue(raw) {
  if (raw == null) return [];
  if (Array.isArray(raw)) {
    return normalizeTags(raw);
  }
  const str = String(raw);
  if (str.includes(',')) {
    return normalizeTags(str.split(','));
  }
  return normalizeTags(str.split(/\s+/));
}

function cleanSnippet(text, maxLen = 120) {
  let cleaned = stripControlChars(text);
  cleaned = cleaned.replace(MD_LINK_RE, '$1');
  cleaned = cleaned.replace(MD_DECOR_RE, '');
  cleaned = cleaned.replace(WHITESPACE_RE, ' ').trim();
  if (cleaned.length <= maxLen) return cleaned;
  return cleaned.slice(0, Math.max(1, maxLen - 1)).trimEnd() + '…';
}

function todayUtcDate() {
  return new Date().toISOString().slice(0, 10);
}

/**
 * Parse YAML frontmatter from the start of a Markdown document.
 *
 * Supports `---` delimiters (closed by `---` or `...`), inline `[a, b]` lists,
 * comma-separated tags, and multiline `- item` lists, with BOM and control-char
 * stripping.
 *
 * @param {string} rawText
 * @returns {{ meta: { title: string, tags: string[], updated: string, summary: string }, body: string }}
 */
export function parseFrontmatter(rawText) {
  let text = String(rawText ?? '');
  if (text.startsWith('\ufeff')) {
    text = text.slice(1);
  }
  text = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');

  const lines = text.split('\n');
  const emptyMeta = { title: '', tags: [], updated: '', summary: '' };

  if (!lines.length || lines[0].trim() !== '---') {
    return { meta: emptyMeta, body: stripControlChars(text) };
  }

  let endIdx = -1;
  for (let i = 1; i < lines.length; i += 1) {
    const trimmed = lines[i].trim();
    if (trimmed === '---' || trimmed === '...') {
      endIdx = i;
      break;
    }
  }

  if (endIdx === -1) {
    return { meta: emptyMeta, body: stripControlChars(text) };
  }

  const rawMeta = {};
  let currentListKey = null;

  for (let i = 1; i < endIdx; i += 1) {
    const rawLine = lines[i];
    const stripped = rawLine.trim();
    if (!stripped || stripped.startsWith('#')) {
      continue;
    }

    if (currentListKey !== null && stripped.startsWith('- ')) {
      const item = stripControlChars(stripQuotes(stripped.slice(2)));
      if (!Array.isArray(rawMeta[currentListKey])) {
        rawMeta[currentListKey] = [];
      }
      if (item) {
        rawMeta[currentListKey].push(item);
      }
      continue;
    }

    currentListKey = null;
    const colonIdx = rawLine.indexOf(':');
    if (colonIdx === -1) {
      continue;
    }

    const key = rawLine.slice(0, colonIdx).trim().toLowerCase();
    const val = rawLine.slice(colonIdx + 1).trim();
    if (!key) {
      continue;
    }

    if (!val) {
      rawMeta[key] = [];
      currentListKey = key;
    } else if (val.startsWith('[') && val.endsWith(']')) {
      const inner = val.slice(1, -1).trim();
      const items = inner
        ? inner
            .split(',')
            .map((part) => stripControlChars(stripQuotes(part)))
            .filter(Boolean)
        : [];
      rawMeta[key] = items;
    } else {
      rawMeta[key] = stripControlChars(stripQuotes(val));
    }
  }

  const body = stripControlChars(lines.slice(endIdx + 1).join('\n').replace(/^\n+/, ''));

  const scalar = (v) => (typeof v === 'string' ? v.trim() : '');

  return {
    meta: {
      title: scalar(rawMeta.title),
      tags: extractTagsFromValue(rawMeta.tags),
      updated: scalar(rawMeta.updated),
      summary: scalar(rawMeta.summary),
    },
    body,
  };
}

function formatYamlScalar(value) {
  const cleaned = stripControlChars(String(value ?? ''))
    .replace(/[\r\n]+/g, ' ')
    .trim();
  if (!cleaned) return '';
  if (
    /^["'\[{#&*!|>%@`-]|:\s/.test(cleaned) ||
    cleaned.endsWith(':')
  ) {
    return `"${cleaned.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
  }
  return cleaned;
}

/**
 * Serialize metadata and Markdown body with clean YAML frontmatter.
 *
 * @param {{ title?: string, tags?: string[] | string, updated?: string, summary?: string }} meta
 * @param {string} body
 * @returns {string}
 */
export function serializeMarkdown(meta = {}, body = '') {
  const safeMeta = meta && typeof meta === 'object' ? meta : {};
  const title = formatYamlScalar(safeMeta.title) || 'Untitled Note';
  const tags = extractTagsFromValue(safeMeta.tags).map((t) =>
    t.replace(/[\[\],\r\n]/g, '').trim()
  ).filter(Boolean);
  const updated = formatYamlScalar(safeMeta.updated) || todayUtcDate();
  const summary = formatYamlScalar(safeMeta.summary);

  const lines = [
    '---',
    `title: ${title}`,
    `tags: [${tags.join(', ')}]`,
    `updated: ${updated}`,
  ];
  if (summary) {
    lines.push(`summary: ${summary}`);
  }
  lines.push('---', '');

  const cleanBody = stripControlChars(String(body ?? ''))
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .trimEnd();

  if (cleanBody) {
    lines.push(cleanBody);
  }
  lines.push('');

  return lines.join('\n');
}

/**
 * Extract the first `# Heading` outside fenced code blocks.
 *
 * @param {string} body
 * @returns {string | null}
 */
export function extractFirstHeading(body) {
  const lines = String(body ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
  let inCodeBlock = false;
  for (const line of lines) {
    const stripped = line.trim();
    if (stripped.startsWith('```')) {
      inCodeBlock = !inCodeBlock;
      continue;
    }
    if (inCodeBlock) continue;
    const match = HEADING_FIRST_RE.exec(stripped);
    if (match) {
      const heading = stripControlChars(match[1]).trim();
      if (heading) return heading;
    }
  }
  return null;
}

/**
 * Extract the first readable prose line from a Markdown body, stripped of
 * Markdown syntax and control characters.
 *
 * @param {string} body
 * @param {number} [maxLen=120]
 * @returns {string}
 */
export function extractSummary(body, maxLen = 120) {
  const lines = String(body ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
  let inCodeBlock = false;
  for (const line of lines) {
    const stripped = line.trim();
    if (stripped.startsWith('```')) {
      inCodeBlock = !inCodeBlock;
      continue;
    }
    if (inCodeBlock || !stripped) continue;
    if (
      stripped.startsWith('#') ||
      stripped.startsWith('|') ||
      /^[-=*]+$/.test(stripped)
    ) {
      continue;
    }
    let cleaned = stripped.replace(/^[-*>•\s]+/, '').trim();
    cleaned = cleaned.replace(/^\[[ xX]\]\s+/, '').trim();
    if (cleaned) {
      return cleanSnippet(cleaned, maxLen);
    }
  }
  return '';
}

function isSafeLinkUrl(rawUrl) {
  let url = String(rawUrl ?? '').trim();
  if (url.startsWith('<') && url.endsWith('>')) {
    url = url.slice(1, -1).trim();
  }
  if (!url) {
    return { isSafe: false, isExternal: false, cleanedUrl: '' };
  }

  const collapsed = url.replace(CTRL_AND_SPACE_RE, '');
  if (!collapsed || collapsed.startsWith('//')) {
    return { isSafe: false, isExternal: false, cleanedUrl: '' };
  }

  const schemeMatch = URL_SCHEME_RE.exec(collapsed);
  if (schemeMatch) {
    const scheme = schemeMatch[1].toLowerCase();
    if (scheme === 'http' || scheme === 'https') {
      return { isSafe: true, isExternal: true, cleanedUrl: url };
    }
    return { isSafe: false, isExternal: false, cleanedUrl: '' };
  }

  return { isSafe: true, isExternal: false, cleanedUrl: url };
}

function renderInlineSafe(text) {
  const codePlaceholders = [];
  let working = String(text ?? '').replace(INLINE_CODE_RE, (_, code) => {
    const idx = codePlaceholders.length;
    codePlaceholders.push(`<code>${escapeHtml(code)}</code>`);
    return `\x00CODE${idx}\x00`;
  });

  const linkPlaceholders = [];
  working = working.replace(MD_LINK_RE, (_, labelRaw, urlRaw) => {
    const idx = linkPlaceholders.length;
    const safeLabel = escapeHtml(labelRaw);
    const { isSafe, isExternal, cleanedUrl } = isSafeLinkUrl(urlRaw);
    if (!isSafe) {
      linkPlaceholders.push(safeLabel);
    } else if (isExternal) {
      const escapedUrl = escapeHtml(cleanedUrl);
      linkPlaceholders.push(
        `<a href="${escapedUrl}" target="_blank" rel="noopener noreferrer">${safeLabel}</a>`
      );
    } else if (cleanedUrl.startsWith('#')) {
      const escapedUrl = escapeHtml(cleanedUrl);
      linkPlaceholders.push(`<a href="${escapedUrl}">${safeLabel}</a>`);
    } else {
      const escapedUrl = escapeHtml(cleanedUrl);
      linkPlaceholders.push(
        `<a href="#${escapedUrl}" data-vault-link="${escapedUrl}">${safeLabel}</a>`
      );
    }
    return `\x00LINK${idx}\x00`;
  });

  // Escape ALL remaining untrusted HTML before applying inline emphasis tags.
  let escaped = escapeHtml(working);
  escaped = escaped.replace(BOLD_AST_RE, '<strong>$1</strong>');
  escaped = escaped.replace(BOLD_UND_RE, '<strong>$1</strong>');
  escaped = escaped.replace(ITALIC_AST_RE, '<em>$1</em>');
  escaped = escaped.replace(ITALIC_UND_RE, '<em>$1</em>');

  for (let idx = 0; idx < linkPlaceholders.length; idx += 1) {
    escaped = escaped.replace(`\x00LINK${idx}\x00`, linkPlaceholders[idx]);
  }
  for (let idx = 0; idx < codePlaceholders.length; idx += 1) {
    escaped = escaped.replace(`\x00CODE${idx}\x00`, codePlaceholders[idx]);
  }

  return escaped;
}

function splitTableRow(line) {
  let stripped = line.trim();
  if (stripped.startsWith('|')) stripped = stripped.slice(1);
  if (stripped.endsWith('|')) stripped = stripped.slice(0, -1);
  return stripped.split('|').map((cell) => cell.trim());
}

function formatListItem(rawItem) {
  const trimmed = String(rawItem ?? '').trimStart();
  if (trimmed.startsWith('[x] ') || trimmed.startsWith('[X] ')) {
    const content = renderInlineSafe(trimmed.slice(4));
    return (
      '<span class="task-marker" aria-hidden="true">[x]</span> ' +
      '<span class="visually-hidden">Completed: </span>' +
      content
    );
  }
  if (trimmed.startsWith('[ ] ')) {
    const content = renderInlineSafe(trimmed.slice(4));
    return (
      '<span class="task-marker" aria-hidden="true">[ ]</span> ' +
      '<span class="visually-hidden">Not completed: </span>' +
      content
    );
  }
  return renderInlineSafe(rawItem);
}

/**
 * Render Markdown to XSS-safe HTML.
 *
 * Escapes all untrusted HTML first. Shifts heading levels relative to the
 * document's minimum heading level starting at `headingBaseLevel` (capped at
 * `h6`) so document reader panes maintain a strictly valid heading hierarchy.
 *
 * @param {string} mdText
 * @param {number} [headingBaseLevel=2]
 * @returns {string}
 */
export function renderMarkdownSafe(mdText, headingBaseLevel = 2) {
  const lines = String(mdText ?? '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .split('\n');

  let minMdHeading = 6;
  let inFenceScan = false;
  for (const line of lines) {
    if (line.trim().startsWith('```')) {
      inFenceScan = !inFenceScan;
      continue;
    }
    if (inFenceScan) continue;
    const m = HEADING_ANY_RE.exec(line);
    if (m) {
      minMdHeading = Math.min(minMdHeading, m[1].length);
    }
  }

  const baseLevel = Math.max(1, Math.min(6, Number(headingBaseLevel) || 1));
  const out = [];
  let i = 0;
  const n = lines.length;

  while (i < n) {
    const line = lines[i];
    const stripped = line.trim();

    if (!stripped) {
      i += 1;
      continue;
    }

    // Fenced code block
    if (stripped.startsWith('```')) {
      const fenceLang = stripped.slice(3).trim();
      const codeLines = [];
      i += 1;
      while (i < n && !lines[i].trim().startsWith('```')) {
        codeLines.push(lines[i]);
        i += 1;
      }
      if (i < n && lines[i].trim().startsWith('```')) {
        i += 1;
      }
      const escapedCode = escapeHtml(codeLines.join('\n'));
      const label = fenceLang
        ? `Code block (${escapeHtml(fenceLang)})`
        : 'Code block';
      out.push(
        `<pre class="code-block" role="region" aria-label="${label}" tabindex="0">` +
          `<code>${escapedCode}</code></pre>`
      );
      continue;
    }

    // Horizontal rule
    if (HR_RE.test(line)) {
      out.push('<hr>');
      i += 1;
      continue;
    }

    // Heading
    const hMatch = HEADING_ANY_RE.exec(line);
    if (hMatch) {
      const rawLevel = hMatch[1].length;
      const level =
        baseLevel > 1
          ? Math.min(6, baseLevel + (rawLevel - minMdHeading))
          : Math.min(6, rawLevel);
      out.push(`<h${level}>${renderInlineSafe(hMatch[2])}</h${level}>`);
      i += 1;
      continue;
    }

    // Pipe table (header + separator)
    if (line.includes('|') && i + 1 < n && TABLE_SEP_RE.test(lines[i + 1])) {
      const headers = splitTableRow(line);
      i += 2;
      const bodyRows = [];
      while (i < n && lines[i].trim() && lines[i].includes('|')) {
        bodyRows.push(splitTableRow(lines[i]));
        i += 1;
      }
      const theadCells = headers
        .map((cell) => `<th scope="col">${renderInlineSafe(cell)}</th>`)
        .join('');
      const tbodyHtmlRows = bodyRows.map((row) => {
        const tds = headers
          .map((_, colIdx) => `<td>${renderInlineSafe(row[colIdx] ?? '')}</td>`)
          .join('');
        return `<tr>${tds}</tr>`;
      });
      out.push(
        '<div class="table-wrap" role="region" aria-label="Data table" tabindex="0">' +
          `<table><thead><tr>${theadCells}</tr></thead>` +
          `<tbody>${tbodyHtmlRows.join('')}</tbody></table></div>`
      );
      continue;
    }

    // Blockquote
    if (BQ_RE.test(line)) {
      const bqLines = [];
      while (i < n) {
        const bqMatch = BQ_RE.exec(lines[i]);
        if (!bqMatch) break;
        bqLines.push(bqMatch[1]);
        i += 1;
      }
      const innerHtml = renderMarkdownSafe(bqLines.join('\n'), baseLevel);
      out.push(`<blockquote>${innerHtml}</blockquote>`);
      continue;
    }

    // Unordered list
    if (UL_RE.test(line)) {
      const items = [];
      while (i < n) {
        const ulMatch = UL_RE.exec(lines[i]);
        if (!ulMatch) break;
        items.push(`<li>${formatListItem(ulMatch[1])}</li>`);
        i += 1;
      }
      out.push(`<ul>${items.join('')}</ul>`);
      continue;
    }

    // Ordered list
    if (OL_RE.test(line)) {
      const items = [];
      while (i < n) {
        const olMatch = OL_RE.exec(lines[i]);
        if (!olMatch) break;
        items.push(`<li>${formatListItem(olMatch[1])}</li>`);
        i += 1;
      }
      out.push(`<ol>${items.join('')}</ol>`);
      continue;
    }

    // Paragraph
    const paraLines = [];
    while (i < n) {
      const cur = lines[i];
      const curStripped = cur.trim();
      if (
        !curStripped ||
        curStripped.startsWith('```') ||
        HR_RE.test(cur) ||
        HEADING_ANY_RE.test(cur) ||
        BQ_RE.test(cur) ||
        UL_RE.test(cur) ||
        OL_RE.test(cur) ||
        (cur.includes('|') && i + 1 < n && TABLE_SEP_RE.test(lines[i + 1]))
      ) {
        break;
      }
      paraLines.push(renderInlineSafe(curStripped));
      i += 1;
    }
    if (paraLines.length) {
      out.push(`<p>${paraLines.join('<br>')}</p>`);
    }
  }

  return out.join('\n');
}

function escapeMdCell(text) {
  const sanitized = stripControlChars(String(text ?? ''));
  const cleaned = sanitized
    .split(/\r\n|\r|\n/)
    .join(' ')
    .replace(WHITESPACE_RE, ' ')
    .trim();
  return cleaned.replace(/\|/g, '\\|');
}

function formatTagsCell(tags) {
  if (!Array.isArray(tags) || tags.length === 0) {
    return '—';
  }
  const formatted = tags
    .map((tag) => escapeMdCell(String(tag ?? '').replace(/^#+/, '').trim()))
    .filter(Boolean)
    .map((tag) => `#${tag}`);
  return formatted.length ? formatted.join(' ') : '—';
}

function compareDocsForIndex(a, b) {
  const folderA = a.folder || '/';
  const folderB = b.folder || '/';
  const rootA = folderA === '/' ? 0 : 1;
  const rootB = folderB === '/' ? 0 : 1;
  if (rootA !== rootB) return rootA - rootB;

  const folderCmp = folderA.toLowerCase().localeCompare(folderB.toLowerCase());
  if (folderCmp !== 0) return folderCmp;

  const titleA = String(a.title || '');
  const titleB = String(b.title || '');
  const titleCmp = titleA.toLowerCase().localeCompare(titleB.toLowerCase());
  if (titleCmp !== 0) return titleCmp;

  return String(a.relPath || '').toLowerCase().localeCompare(String(b.relPath || '').toLowerCase());
}

/**
 * Render a deterministic, single-read `_index.md` lookup table matching the
 * Python Reference Vault indexer format.
 *
 * @param {Array<{ title?: string, folder?: string, tags?: string[], format?: string, fmt?: string, updated?: string, summary?: string, relPath?: string }>} docs
 * @returns {string}
 */
export function renderIndexMarkdown(docs = []) {
  const sorted = [...(Array.isArray(docs) ? docs : [])].sort(compareDocsForIndex);
  const lines = [
    '# Reference Vault — Index',
    '',
    'Read this single file first for instant, low-overhead lookups before opening individual notes or PDFs.',
    '',
    '| Title | Folder | Tags | Format | Updated | Summary |',
    '| :--- | :--- | :--- | :--- | :--- | :--- |',
  ];

  for (const doc of sorted) {
    const titleCell = escapeMdCell(doc.title || '');
    const folderCell = escapeMdCell(doc.folder || '/');
    const tagsCell = formatTagsCell(doc.tags);
    const fmtCell = escapeMdCell(doc.format ?? doc.fmt ?? '');
    const updatedCell = escapeMdCell(doc.updated || '');
    const summaryCell = doc.summary ? escapeMdCell(doc.summary) : '—';
    lines.push(
      `| ${titleCell} | ${folderCell} | ${tagsCell} | ${fmtCell} | ${updatedCell} | ${summaryCell} |`
    );
  }

  lines.push('');
  return lines.join('\n');
}
