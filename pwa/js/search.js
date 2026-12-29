/**
 * Offline client-side BM25-inspired weighted full-text search across JSON
 * vault items (notes, PDFs, images), tags, folders, summaries, favourites, and
 * extracted PDF text.
 *
 * Zero external dependencies.
 */

const DIACRITICS_RE = /[\u0300-\u036f]/g;
const NON_ALNUM_RE = /[^\p{L}\p{N}]+/gu;
const CONTROL_CHAR_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g;
const MD_LINK_RE = /\[([^\]]+)\]\([^)]+\)/g;
const MD_DECOR_RE = /[`*_~#>]+/g;
const WHITESPACE_RE = /\s+/g;

const FIELD_WEIGHTS = {
  title: 6,
  tags: 4,
  summary: 3,
  folder: 2,
  content: 1,
};

const BM25_K1 = 1.2;
const BM25_B = 0.75;

function foldText(input) {
  return String(input ?? '')
    .normalize('NFD')
    .replace(DIACRITICS_RE, '')
    .toLowerCase();
}

function tokenizeFolded(folded) {
  const cleaned = folded.replace(NON_ALNUM_RE, ' ').trim();
  if (!cleaned) return [];
  return cleaned.split(/\s+/);
}

/**
 * Safely normalize a user search string into exact phrases and individual
 * terms. Handles quoted phrases, hyphens, punctuation, unmatched quotes, and
 * diacritics without ever throwing.
 *
 * @param {string} rawQuery
 * @returns {{ phrases: string[], terms: string[] }}
 */
export function normalizeQueryTerms(rawQuery) {
  let text = String(rawQuery ?? '').trim();
  if (!text) {
    return { phrases: [], terms: [] };
  }

  // If quotes are unbalanced, strip them so tokenization never breaks.
  let quoteCount = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === '"') quoteCount += 1;
  }
  if (quoteCount % 2 !== 0) {
    text = text.replace(/"/g, ' ');
  }

  const phrases = [];
  const phraseSeen = new Set();
  const terms = [];
  const termSeen = new Set();

  const tokenRe = /"([^"]*)"|(\S+)/g;
  let match;
  while ((match = tokenRe.exec(text)) !== null) {
    const rawPhrase = match[1];
    const rawWord = match[2];

    if (rawPhrase !== undefined) {
      const phraseTokens = tokenizeFolded(foldText(rawPhrase));
      if (phraseTokens.length > 0) {
        const normalizedPhrase = phraseTokens.join(' ');
        if (!phraseSeen.has(normalizedPhrase)) {
          phraseSeen.add(normalizedPhrase);
          phrases.push(normalizedPhrase);
        }
      }
    } else if (rawWord !== undefined) {
      const subTokens = tokenizeFolded(foldText(rawWord));
      for (const token of subTokens) {
        if (!termSeen.has(token)) {
          termSeen.add(token);
          terms.push(token);
        }
      }
    }
  }

  return { phrases, terms };
}

function compareItemsDeterministically(a, b, favouritesFirst = false) {
  if (favouritesFirst) {
    const favA = a.favourite ? 0 : 1;
    const favB = b.favourite ? 0 : 1;
    if (favA !== favB) return favA - favB;
  }

  const folderA = a.folder || '/';
  const folderB = b.folder || '/';
  const rootA = folderA === '/' ? 0 : 1;
  const rootB = folderB === '/' ? 0 : 1;
  if (rootA !== rootB) return rootA - rootB;

  const folderCmp = folderA.toLowerCase().localeCompare(folderB.toLowerCase());
  if (folderCmp !== 0) return folderCmp;

  const titleCmp = String(a.title || '')
    .toLowerCase()
    .localeCompare(String(b.title || '').toLowerCase());
  if (titleCmp !== 0) return titleCmp;

  return String(a.id || '').localeCompare(String(b.id || ''));
}

function cleanPlainText(text) {
  return String(text ?? '')
    .replace(CONTROL_CHAR_RE, '')
    .replace(MD_LINK_RE, '$1')
    .replace(MD_DECOR_RE, '')
    .replace(WHITESPACE_RE, ' ')
    .trim();
}

function truncateText(text, maxLen = 150) {
  if (text.length <= maxLen) return text;
  return text.slice(0, Math.max(1, maxLen - 1)).trimEnd() + '…';
}

function buildSnippet(item, phrases, terms) {
  const extractedText = item?.attachment?.extractedText || '';
  const checklistText = Array.isArray(item?.checklist)
    ? item.checklist.map((c) => c?.text || '').filter(Boolean).join(' · ')
    : '';
  const embeddedExtractedText = Array.isArray(item?.attachments)
    ? item.attachments.map((a) => a?.extractedText || '').filter(Boolean).join('\n')
    : '';
  const rawContent = [item?.body || '', checklistText, extractedText, embeddedExtractedText]
    .filter(Boolean)
    .join('\n');
  const plainContent = cleanPlainText(rawContent);
  const needles = [...phrases, ...terms].filter(Boolean);

  if (plainContent && needles.length > 0) {
    const foldedContent = foldText(plainContent);
    let bestIdx = -1;
    for (const needle of needles) {
      const idx = foldedContent.indexOf(needle);
      if (idx !== -1 && (bestIdx === -1 || idx < bestIdx)) {
        bestIdx = idx;
      }
    }

    if (bestIdx !== -1) {
      const windowSize = 150;
      const start = Math.max(0, bestIdx - 40);
      const end = Math.min(plainContent.length, start + windowSize);
      let slice = plainContent.slice(start, end).trim();
      if (start > 0) slice = `…${slice}`;
      if (end < plainContent.length) slice = `${slice}…`;
      return slice;
    }
  }

  if (item?.summary) {
    return truncateText(cleanPlainText(item.summary), 150);
  }
  if (plainContent) {
    return truncateText(plainContent, 150);
  }
  if (item?.attachment?.fileName) {
    return truncateText(cleanPlainText(item.attachment.fileName), 150);
  }
  if (Array.isArray(item?.attachments) && item.attachments.length > 0 && item.attachments[0]?.fileName) {
    return truncateText(cleanPlainText(item.attachments[0].fileName), 150);
  }
  return '';
}

function prepareField(text) {
  const folded = foldText(text);
  const tokens = tokenizeFolded(folded);
  return {
    joined: tokens.join(' '),
    tokens,
    length: tokens.length,
  };
}

function countTermMatches(tokens, term) {
  let scoreTf = 0;
  const allowPrefix = term.length >= 2;
  for (const tok of tokens) {
    if (tok === term) {
      scoreTf += 1;
    } else if (allowPrefix && tok.startsWith(term)) {
      scoreTf += 0.85;
    }
  }
  return scoreTf;
}

function countPhraseMatches(joined, phrase) {
  if (!joined || !phrase) return 0;
  const paddedJoined = ` ${joined} `;
  const paddedPhrase = ` ${phrase} `;
  let count = 0;
  let pos = 0;
  while ((pos = paddedJoined.indexOf(paddedPhrase, pos)) !== -1) {
    count += 1;
    pos += phrase.length + 1;
  }
  return count;
}

/**
 * Search and filter JSON vault items offline using BM25-inspired weighted
 * scoring across title (6x), tags (4x), summary (3x), folder (2x), and
 * body / attachment.extractedText / attachment.fileName (1x).
 *
 * When `query.trim()` is empty, returns filtered items sorted deterministically
 * (pinning `favourite: true` items first when `favouritesFirst === true`, then
 * root `/` first, folder A–Z, title A–Z).
 *
 * @param {Array<object>} items
 * @param {string} [query='']
 * @param {{ folder?: string, tag?: string, favouritesOnly?: boolean, favouritesFirst?: boolean, limit?: number }} [options={}]
 * @returns {Array<{ item: object, score: number, snippet: string }>}
 */
export function searchItems(
  items,
  query = '',
  { folder = '', tag = '', favouritesOnly = false, favouritesFirst = true, limit = 100 } = {}
) {
  const list = Array.isArray(items) ? items : [];
  const normalizedFolder = typeof folder === 'string' ? folder.trim() : '';
  const normalizedTag =
    typeof tag === 'string' ? tag.trim().replace(/^#+/, '').toLowerCase() : '';
  const onlyFavs = Boolean(favouritesOnly);
  const pinFavs = Boolean(favouritesFirst);
  const maxResults = Math.max(1, Number(limit) || 100);

  // Filter by folder (preserving exact root '/' distinction), tag, and favouritesOnly.
  const filtered = list.filter((item) => {
    if (!item) return false;
    if (onlyFavs && !item.favourite) {
      return false;
    }
    if (normalizedFolder !== '') {
      const itemFolder = item.folder || '/';
      if (normalizedFolder === '/') {
        if (itemFolder !== '/') return false;
      } else if (itemFolder.toLowerCase() !== normalizedFolder.toLowerCase()) {
        return false;
      }
    }
    if (normalizedTag !== '') {
      const itemTags = Array.isArray(item.tags) ? item.tags : [];
      const hasTag = itemTags.some(
        (t) => String(t ?? '').trim().replace(/^#+/, '').toLowerCase() === normalizedTag
      );
      if (!hasTag) return false;
    }
    return true;
  });

  const trimmedQuery = String(query ?? '').trim();
  const { phrases, terms } = normalizeQueryTerms(trimmedQuery);

  if (!trimmedQuery || (phrases.length === 0 && terms.length === 0)) {
    return [...filtered]
      .sort((a, b) => compareItemsDeterministically(a, b, pinFavs))
      .slice(0, maxResults)
      .map((item) => ({
        item,
        score: 0,
        snippet: buildSnippet(item, [], []),
      }));
  }

  // Prepare tokenized fields across filtered candidates.
  const prepared = filtered.map((item) => {
    const titleField = prepareField(item.title || '');
    const tagsField = prepareField(Array.isArray(item.tags) ? item.tags.join(' ') : '');
    const summaryField = prepareField(item.summary || '');
    const folderField = prepareField(item.folder || '');
    const checklistText = Array.isArray(item.checklist)
      ? item.checklist.map((c) => c?.text || '').filter(Boolean).join(' ')
      : '';
    const embeddedAttachmentsText = Array.isArray(item.attachments)
      ? item.attachments
          .map((a) => `${a?.fileName || ''} ${a?.extractedText || ''}`.trim())
          .filter(Boolean)
          .join(' ')
      : '';
    const contentText = [
      item.body || '',
      checklistText,
      item.attachment?.extractedText || '',
      item.attachment?.fileName || '',
      embeddedAttachmentsText,
    ]
      .filter(Boolean)
      .join(' ');
    const contentField = prepareField(contentText);

    return {
      item,
      fields: {
        title: titleField,
        tags: tagsField,
        summary: summaryField,
        folder: folderField,
        content: contentField,
      },
    };
  });

  const N = prepared.length || 1;
  const fieldNames = Object.keys(FIELD_WEIGHTS);
  const avgLen = {};
  for (const fieldName of fieldNames) {
    let totalLen = 0;
    for (const entry of prepared) {
      totalLen += entry.fields[fieldName].length;
    }
    avgLen[fieldName] = totalLen / N || 1;
  }

  // Document frequencies for IDF.
  const termDf = new Map();
  for (const term of terms) {
    let df = 0;
    for (const entry of prepared) {
      const matched = fieldNames.some(
        (fn) => countTermMatches(entry.fields[fn].tokens, term) > 0
      );
      if (matched) df += 1;
    }
    termDf.set(term, df);
  }

  const phraseDf = new Map();
  for (const phrase of phrases) {
    let df = 0;
    for (const entry of prepared) {
      const matched = fieldNames.some(
        (fn) => countPhraseMatches(entry.fields[fn].joined, phrase) > 0
      );
      if (matched) df += 1;
    }
    phraseDf.set(phrase, df);
  }

  const scored = [];

  for (const entry of prepared) {
    let totalScore = 0;
    let allMatched = true;

    for (const phrase of phrases) {
      let phraseScore = 0;
      const df = phraseDf.get(phrase) || 0;
      const idf = Math.log(1 + (N - df + 0.5) / (df + 0.5));

      for (const fn of fieldNames) {
        const tf = countPhraseMatches(entry.fields[fn].joined, phrase);
        if (tf > 0) {
          const dl = entry.fields[fn].length || 1;
          const bm25 =
            (tf * (BM25_K1 + 1)) /
            (tf + BM25_K1 * (1 - BM25_B + BM25_B * (dl / avgLen[fn])));
          phraseScore += FIELD_WEIGHTS[fn] * 1.5 * idf * bm25;
        }
      }

      if (phraseScore <= 0) {
        allMatched = false;
        break;
      }
      totalScore += phraseScore;
    }

    if (!allMatched) continue;

    for (const term of terms) {
      let termScore = 0;
      const df = termDf.get(term) || 0;
      const idf = Math.log(1 + (N - df + 0.5) / (df + 0.5));

      for (const fn of fieldNames) {
        const tf = countTermMatches(entry.fields[fn].tokens, term);
        if (tf > 0) {
          const dl = entry.fields[fn].length || 1;
          const bm25 =
            (tf * (BM25_K1 + 1)) /
            (tf + BM25_K1 * (1 - BM25_B + BM25_B * (dl / avgLen[fn])));
          termScore += FIELD_WEIGHTS[fn] * idf * bm25;
        }
      }

      if (termScore <= 0) {
        allMatched = false;
        break;
      }
      totalScore += termScore;
    }

    if (!allMatched || totalScore <= 0) continue;

    scored.push({
      item: entry.item,
      score: Number(totalScore.toFixed(6)),
      snippet: buildSnippet(entry.item, phrases, terms),
    });
  }

  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return compareItemsDeterministically(a.item, b.item, pinFavs);
  });

  return scored.slice(0, maxResults);
}
