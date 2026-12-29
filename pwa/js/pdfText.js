/**
 * Pure browser/Node ES module PDF text extractor with zero external dependencies.
 *
 * Handles uncompressed PDF content streams and `/FlateDecode` compressed streams
 * (via standard `DecompressionStream('deflate')` when available), literal & hex
 * strings, `Tj` / `TJ` / `'` / `"` text operators, and basic `/ToUnicode` CMaps.
 *
 * Never throws on encrypted, corrupted, truncated, or scanned image-only PDFs —
 * returns `''` cleanly if no embedded text can be extracted.
 */

const UNSUPPORTED_STREAM_FILTERS = [
  '/DCTDecode',
  '/JPXDecode',
  '/CCITTFaxDecode',
  '/JBIG2Decode',
  '/LZWDecode',
  '/ASCII85Decode',
  '/RunLengthDecode',
];

const CONTROL_CHAR_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g;

function toUint8Array(input) {
  if (!input) return null;
  if (input instanceof Uint8Array) return input;
  if (input instanceof ArrayBuffer) return new Uint8Array(input);
  if (ArrayBuffer.isView(input)) {
    return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  }
  return null;
}

function bytesToLatin1(bytes) {
  const chunks = [];
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) {
    const slice = bytes.subarray(i, Math.min(bytes.length, i + step));
    chunks.push(String.fromCharCode(...slice));
  }
  return chunks.join('');
}

async function inflateBytes(compressed) {
  if (typeof DecompressionStream !== 'function') {
    return null;
  }

  for (const format of ['deflate', 'deflate-raw']) {
    try {
      const ds = new DecompressionStream(format);
      const writer = ds.writable.getWriter();
      const writePromise = writer.write(compressed).then(() => writer.close());
      writePromise.catch(() => {});

      const reader = ds.readable.getReader();
      const outChunks = [];
      let total = 0;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          outChunks.push(value);
          total += value.byteLength;
        }
      }
      await writePromise;

      const result = new Uint8Array(total);
      let offset = 0;
      for (const chunk of outChunks) {
        result.set(chunk, offset);
        offset += chunk.byteLength;
      }
      return result;
    } catch {
      // Try next format or give up silently on invalid deflate stream.
    }
  }
  return null;
}

function findSequence(haystack, needle, startIdx) {
  outer: for (let i = startIdx; i <= haystack.length - needle.length; i += 1) {
    for (let j = 0; j < needle.length; j += 1) {
      if (haystack[i + j] !== needle[j]) continue outer;
    }
    return i;
  }
  return -1;
}

function encodeAscii(str) {
  const out = new Uint8Array(str.length);
  for (let i = 0; i < str.length; i += 1) {
    out[i] = str.charCodeAt(i) & 0xff;
  }
  return out;
}

const STREAM_BYTES = encodeAscii('stream');
const ENDSTREAM_BYTES = encodeAscii('endstream');

function parseToUnicodeCMap(text, cmap) {
  if (!text.includes('beginbfchar') && !text.includes('beginbfrange')) {
    return false;
  }

  const bfcharBlocks = text.match(/beginbfchar([\s\S]*?)endbfchar/g) || [];
  for (const block of bfcharBlocks) {
    const pairRe = /<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>/g;
    let m;
    while ((m = pairRe.exec(block)) !== null) {
      const src = m[1].toUpperCase();
      const dst = decodeHexToUnicode(m[2]);
      if (dst) cmap.set(src, dst);
    }
  }

  const bfrangeBlocks = text.match(/beginbfrange([\s\S]*?)endbfrange/g) || [];
  for (const block of bfrangeBlocks) {
    const rangeRe = /<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>/g;
    let m;
    while ((m = rangeRe.exec(block)) !== null) {
      const start = parseInt(m[1], 16);
      const end = parseInt(m[2], 16);
      let dstCode = parseInt(m[3], 16);
      const hexWidth = m[1].length;
      if (Number.isFinite(start) && Number.isFinite(end) && end >= start && end - start <= 512) {
        for (let code = start; code <= end; code += 1) {
          const key = code.toString(16).toUpperCase().padStart(hexWidth, '0');
          cmap.set(key, String.fromCodePoint(dstCode));
          dstCode += 1;
        }
      }
    }
  }
  return true;
}

function decodeHexToUnicode(hex) {
  const clean = hex.replace(/\s+/g, '');
  if (!clean) return '';
  const padded = clean.length % 2 === 1 ? `${clean}0` : clean;

  // UTF-16BE if >= 4 hex digits and either BOM or multi-byte Unicode mapping
  if (padded.length >= 4 && padded.length % 4 === 0) {
    const startIdx = padded.toUpperCase().startsWith('FEFF') ? 4 : 0;
    const chars = [];
    for (let i = startIdx; i < padded.length; i += 4) {
      const code = parseInt(padded.slice(i, i + 4), 16);
      if (code > 0) chars.push(String.fromCharCode(code));
    }
    return chars.join('');
  }

  const chars = [];
  for (let i = 0; i < padded.length; i += 2) {
    const code = parseInt(padded.slice(i, i + 2), 16);
    if (code > 0) chars.push(String.fromCharCode(code));
  }
  return chars.join('');
}

function decodePdfLiteralString(str, startIdx) {
  let i = startIdx + 1; // skip opening '('
  let depth = 1;
  let out = '';

  while (i < str.length && depth > 0) {
    const ch = str[i];
    if (ch === '\\') {
      i += 1;
      if (i >= str.length) break;
      const esc = str[i];
      if (esc === 'n') {
        out += '\n';
        i += 1;
      } else if (esc === 'r') {
        out += '\r';
        i += 1;
      } else if (esc === 't') {
        out += '\t';
        i += 1;
      } else if (esc === 'b') {
        out += '\b';
        i += 1;
      } else if (esc === 'f') {
        out += '\f';
        i += 1;
      } else if (esc === '(' || esc === ')' || esc === '\\') {
        out += esc;
        i += 1;
      } else if (esc === '\r') {
        i += str[i + 1] === '\n' ? 2 : 1;
      } else if (esc === '\n') {
        i += 1;
      } else if (esc >= '0' && esc <= '7') {
        let oct = esc;
        if (i + 1 < str.length && str[i + 1] >= '0' && str[i + 1] <= '7') {
          oct += str[i + 1];
          if (i + 2 < str.length && str[i + 2] >= '0' && str[i + 2] <= '7') {
            oct += str[i + 2];
          }
        }
        out += String.fromCharCode(parseInt(oct, 8) & 0xff);
        i += oct.length;
      } else {
        out += esc;
        i += 1;
      }
      continue;
    }

    if (ch === '(') {
      depth += 1;
      out += ch;
      i += 1;
      continue;
    }
    if (ch === ')') {
      depth -= 1;
      if (depth === 0) {
        i += 1;
        break;
      }
      out += ch;
      i += 1;
      continue;
    }

    out += ch;
    i += 1;
  }

  return { text: out, nextIdx: i };
}

function decodePdfHexString(hexContent, cmap) {
  const clean = hexContent.replace(/\s+/g, '').toUpperCase();
  if (!clean) return '';

  if (clean.startsWith('FEFF') && clean.length >= 8) {
    return decodeHexToUnicode(clean);
  }

  if (cmap && cmap.size > 0) {
    // Try 4-hex-digit (2-byte CID) mapping first if length divisible by 4, else 2-hex-digit
    for (const width of [4, 2]) {
      if (clean.length % width !== 0) continue;
      let matched = 0;
      const parts = [];
      for (let i = 0; i < clean.length; i += width) {
        const key = clean.slice(i, i + width);
        if (cmap.has(key)) {
          parts.push(cmap.get(key));
          matched += 1;
        } else if (width === 2) {
          const code = parseInt(key, 16);
          if (code >= 32 && code <= 126) parts.push(String.fromCharCode(code));
        }
      }
      if (matched > 0) {
        return parts.join('');
      }
    }
  }

  const padded = clean.length % 2 === 1 ? `${clean}0` : clean;
  let out = '';
  for (let i = 0; i < padded.length; i += 2) {
    const code = parseInt(padded.slice(i, i + 2), 16);
    if (code >= 9) out += String.fromCharCode(code);
  }
  return out;
}

function extractTextFromContentStream(content, cmap) {
  const pieces = [];
  let i = 0;
  const len = content.length;
  let inTextBlock = false;
  const operandStack = [];

  const flushOperands = () => {
    operandStack.length = 0;
  };

  while (i < len) {
    const ch = content[i];

    // Skip whitespace
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n' || ch === '\f') {
      i += 1;
      continue;
    }

    // Skip PDF comments
    if (ch === '%') {
      while (i < len && content[i] !== '\n' && content[i] !== '\r') i += 1;
      continue;
    }

    // Literal string (...)
    if (ch === '(') {
      const { text, nextIdx } = decodePdfLiteralString(content, i);
      operandStack.push({ type: 'string', value: text });
      i = nextIdx;
      continue;
    }

    // Hex string <...> (not dictionary <<)
    if (ch === '<') {
      if (content[i + 1] === '<') {
        i += 2;
        continue;
      }
      const end = content.indexOf('>', i + 1);
      if (end === -1) break;
      const hexStr = content.slice(i + 1, end);
      operandStack.push({ type: 'string', value: decodePdfHexString(hexStr, cmap) });
      i = end + 1;
      continue;
    }

    if (ch === '>' && content[i + 1] === '>') {
      i += 2;
      continue;
    }

    // Array [...] (used by TJ)
    if (ch === '[') {
      const arr = [];
      i += 1;
      while (i < len && content[i] !== ']') {
        const c = content[i];
        if (c === ' ' || c === '\t' || c === '\r' || c === '\n') {
          i += 1;
          continue;
        }
        if (c === '(') {
          const { text, nextIdx } = decodePdfLiteralString(content, i);
          arr.push({ type: 'string', value: text });
          i = nextIdx;
          continue;
        }
        if (c === '<' && content[i + 1] !== '<') {
          const end = content.indexOf('>', i + 1);
          if (end === -1) break;
          arr.push({
            type: 'string',
            value: decodePdfHexString(content.slice(i + 1, end), cmap),
          });
          i = end + 1;
          continue;
        }
        // Numeric kerning offset inside TJ array
        let numStart = i;
        while (i < len && !' \t\r\n[]()<>'.includes(content[i])) i += 1;
        const numVal = Number(content.slice(numStart, i));
        if (Number.isFinite(numVal)) {
          arr.push({ type: 'number', value: numVal });
        }
      }
      if (i < len && content[i] === ']') i += 1;
      operandStack.push({ type: 'array', value: arr });
      continue;
    }

    // PDF name /Foo
    if (ch === '/') {
      const start = i;
      i += 1;
      while (i < len && !' \t\r\n[]()<>/{}%'.includes(content[i])) i += 1;
      operandStack.push({ type: 'name', value: content.slice(start, i) });
      continue;
    }

    // Numbers or operators
    const start = i;
    while (i < len && !' \t\r\n[]()<>/{}%'.includes(content[i])) i += 1;
    const token = content.slice(start, i);

    if (/^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(token)) {
      operandStack.push({ type: 'number', value: Number(token) });
      continue;
    }

    if (token === 'BT') {
      inTextBlock = true;
      flushOperands();
      continue;
    }
    if (token === 'ET') {
      inTextBlock = false;
      if (pieces.length > 0 && !pieces[pieces.length - 1].endsWith('\n')) {
        pieces.push('\n');
      }
      flushOperands();
      continue;
    }

    if (inTextBlock) {
      if (token === 'Tj') {
        const last = operandStack[operandStack.length - 1];
        if (last && last.type === 'string' && last.value) {
          pieces.push(last.value);
        }
      } else if (token === "'" || token === '"') {
        const last = operandStack[operandStack.length - 1];
        if (pieces.length > 0 && !pieces[pieces.length - 1].endsWith('\n')) {
          pieces.push('\n');
        }
        if (last && last.type === 'string' && last.value) {
          pieces.push(last.value);
        }
      } else if (token === 'TJ') {
        const last = operandStack[operandStack.length - 1];
        if (last && last.type === 'array') {
          let buf = '';
          for (const item of last.value) {
            if (item.type === 'string') {
              buf += item.value;
            } else if (item.type === 'number' && item.value <= -120) {
              buf += ' ';
            }
          }
          if (buf) pieces.push(buf);
        }
      } else if (token === 'T*' || token === 'Td' || token === 'TD' || token === 'Tm') {
        if (pieces.length > 0) {
          const prev = pieces[pieces.length - 1];
          if (!prev.endsWith('\n') && !prev.endsWith(' ')) {
            pieces.push(token === 'T*' ? '\n' : ' ');
          }
        }
      }
    }

    flushOperands();
  }

  return pieces.join('');
}

function cleanExtractedText(raw) {
  return String(raw ?? '')
    .replace(CONTROL_CHAR_RE, '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .split('\n')
    .map((line) => line.replace(/[ \t]+/g, ' ').trim())
    .filter(Boolean)
    .join('\n')
    .trim();
}

/**
 * Extract embedded searchable text from a PDF ArrayBuffer (or Uint8Array).
 *
 * Gracefully handles uncompressed streams and `/FlateDecode` streams, and
 * returns `''` without throwing on encrypted, corrupted, or scanned PDFs.
 *
 * @param {ArrayBuffer | Uint8Array} arrayBuffer
 * @returns {Promise<string>}
 */
export async function extractPdfTextFromBuffer(arrayBuffer) {
  try {
    const bytes = toUint8Array(arrayBuffer);
    if (!bytes || bytes.byteLength < 8) {
      return '';
    }

    const headerProbe = bytesToLatin1(bytes.subarray(0, Math.min(1024, bytes.byteLength)));
    if (!headerProbe.includes('%PDF-')) {
      return '';
    }

    // Detect encrypted PDFs and bail out cleanly.
    const fullLatin1Probe =
      bytes.byteLength <= 512 * 1024
        ? bytesToLatin1(bytes)
        : headerProbe + bytesToLatin1(bytes.subarray(Math.max(0, bytes.byteLength - 65536)));
    if (/\/Encrypt\s+(?:\d+\s+\d+\s+R|<<)/.test(fullLatin1Probe)) {
      return '';
    }

    const decodedStreams = [];
    const cmap = new Map();

    let searchPos = 0;
    while (searchPos < bytes.length) {
      const streamPos = findSequence(bytes, STREAM_BYTES, searchPos);
      if (streamPos === -1) break;

      // Ensure 'stream' is not part of 'endstream' or another word.
      if (streamPos >= 3) {
        const before = bytes[streamPos - 1];
        if (
          (before >= 0x41 && before <= 0x5a) ||
          (before >= 0x61 && before <= 0x7a)
        ) {
          searchPos = streamPos + STREAM_BYTES.length;
          continue;
        }
      }

      // PDF spec: 'stream' must be followed by CRLF or LF (or CR in lenient PDFs).
      let dataStart = streamPos + STREAM_BYTES.length;
      if (bytes[dataStart] === 0x0d && bytes[dataStart + 1] === 0x0a) {
        dataStart += 2;
      } else if (bytes[dataStart] === 0x0a || bytes[dataStart] === 0x0d) {
        dataStart += 1;
      } else {
        searchPos = dataStart;
        continue;
      }

      const endPos = findSequence(bytes, ENDSTREAM_BYTES, dataStart);
      if (endPos === -1) break;

      // Trim trailing newline immediately before endstream.
      let dataEnd = endPos;
      if (dataEnd > dataStart && bytes[dataEnd - 1] === 0x0a) dataEnd -= 1;
      if (dataEnd > dataStart && bytes[dataEnd - 1] === 0x0d) dataEnd -= 1;

      const dictWindowStart = Math.max(0, streamPos - 1024);
      const dictContext = bytesToLatin1(bytes.subarray(dictWindowStart, streamPos));
      const lastDictOpen = dictContext.lastIndexOf('<<');
      const dictText = lastDictOpen !== -1 ? dictContext.slice(lastDictOpen) : dictContext;

      const isImageOrBinary =
        /\/Subtype\s*\/Image\b/.test(dictText) ||
        UNSUPPORTED_STREAM_FILTERS.some((f) => dictText.includes(f));

      if (!isImageOrBinary && dataEnd > dataStart) {
        const rawSlice = bytes.subarray(dataStart, dataEnd);
        let contentBytes = rawSlice;
        if (/\/FlateDecode\b/.test(dictText)) {
          contentBytes = await inflateBytes(rawSlice);
        }
        if (contentBytes && contentBytes.byteLength > 0) {
          const text = bytesToLatin1(contentBytes);
          const wasCmap = parseToUnicodeCMap(text, cmap);
          if (!wasCmap && (text.includes('BT') || text.includes('Tj') || text.includes('TJ'))) {
            decodedStreams.push(text);
          }
        }
      }

      searchPos = endPos + ENDSTREAM_BYTES.length;
    }

    const extractedParts = [];
    for (const streamText of decodedStreams) {
      const part = extractTextFromContentStream(streamText, cmap);
      const cleaned = cleanExtractedText(part);
      if (cleaned) {
        extractedParts.push(cleaned);
      }
    }

    return extractedParts.join('\n\n').trim();
  } catch {
    return '';
  }
}
