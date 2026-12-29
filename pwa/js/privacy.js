/**
 * Privacy scanner for detecting sensitive personal data before unencrypted sync.
 *
 * Mirrors `src/cdp_brain/privacy.py` rules (UK NI, UK UTR, passport, US SSN,
 * insurance/financial policy numbers, payment cards, IBAN, UK sort code /
 * account numbers, explicit credentials, PEM private keys) and always redacts
 * raw secret values in reported excerpts.
 *
 * Zero external dependencies.
 */

export const REDACTED_TOKEN = '[REDACTED]';

// --- Detection regular expressions (non-global to avoid stateful lastIndex) ---

const UK_NI_NUMBER_RE = /\b[A-CEGHJ-PR-TW-Z]{2}\s?\d{2}\s?\d{2}\s?\d{2}\s?[A-D]\b/i;
const UK_NI_KEYWORD_RE =
  /\b(?:National\s+Insurance(?:\s+(?:number|no\.?|num|#))?|NI\s*(?:number|no\.?|num|#)|NINO)\b|\bNI\s*[:#]/i;

const UK_UTR_RE = /\b(?:Unique\s+Taxpayer\s+Reference|UTR(?:\s*(?:number|no\.?|num|#))?)\b/i;

const PASSPORT_RE =
  /\bpassport(?:\s*(?:number|no\.?|num|#|id|details|copy|scan))?\b/i;

const US_SSN_NUMBER_RE = /\b\d{3}-\d{2}-\d{4}\b/;
const US_SSN_KEYWORD_RE =
  /\b(?:Social\s+Security(?:\s+(?:number|no\.?|num|#))?|SSN(?:\s*(?:number|no\.?|num|#))?)\b/i;

const POLICY_RE =
  /\bpolicy\s*(?:number|no\.?|num|#)\b|\b(?:insurance|home|car|auto|motor|life|health|travel|pet|contents|buildings)\s+policy\s*[:#-]\s*\S+|\bpolicy\s*[:#]\s*[A-Za-z0-9][A-Za-z0-9\-/]{3,}\b/i;

const PAYMENT_CARD_RE =
  /\b\d{4}[ -]\d{4}[ -]\d{4}[ -]\d{4}\b|\b3[47]\d{2}[ -]?\d{6}[ -]?\d{5}\b|\b(?:4\d{12}(?:\d{3})?|5[1-5]\d{14}|2(?:22[1-9]|2[3-9]\d|[3-6]\d{2}|7[01]\d|720)\d{12}|6(?:011|5\d{2})\d{12})\b/;
const PAYMENT_CARD_CONTEXT_RE =
  /\b(?:credit|debit|payment)\s+card(?:\s+(?:number|no\.?|#))?\s*[:#-]?\s*\d[\d -]{10,}\d\b/i;

const IBAN_CANDIDATE_GLOBAL_RE =
  /\b[A-Z]{2}\d{2}(?:[ -]?[A-Z0-9]{4}){2,7}(?:[ -]?[A-Z0-9]{1,4})?\b/g;
const IBAN_KEYWORD_RE = /\bIBAN\b/i;

const UK_SORT_CODE_RE = /\b\d{2}-\d{2}-\d{2}\b/;
const UK_SORT_CODE_CONTEXT_RE =
  /\b(?:sort\s*code|account(?:\s*(?:number|no\.?|#))?|bank|bacs)\b/i;
const UK_SORT_CODE_EXPLICIT_RE =
  /\bsort\s*code\s*[:#-]?\s*\d{2}[- ]?\d{2}[- ]?\d{2}\b/i;
const UK_ACCOUNT_EXPLICIT_RE =
  /\baccount\s*(?:number|no\.?|#)\s*[:#-]?\s*\d{7,10}\b/i;
const EIGHT_DIGIT_RE = /\b\d{8}\b/;

const CREDENTIAL_ASSIGN_RE =
  /\b(password|passwd|passcode|pin\s*code|secret|api[_ -]?key|access[_ -]?token|auth[_ -]?token|private[_ -]?key|client[_ -]?secret)(\s*[:=]\s*)(\S.+)$/i;
const PEM_PRIVATE_KEY_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/;

// --- Redaction regular expressions (global) ---

const UK_NI_NUMBER_GLOBAL_RE = new RegExp(UK_NI_NUMBER_RE.source, 'gi');
const US_SSN_NUMBER_GLOBAL_RE = new RegExp(US_SSN_NUMBER_RE.source, 'g');
const PAYMENT_CARD_GLOBAL_RE = new RegExp(PAYMENT_CARD_RE.source, 'g');
const UK_SORT_CODE_GLOBAL_RE = new RegExp(UK_SORT_CODE_RE.source, 'g');
const CREDENTIAL_ASSIGN_GLOBAL_RE = new RegExp(CREDENTIAL_ASSIGN_RE.source, 'gi');

const LABEL_VALUE_REDACTORS = [
  /(\b(?:National\s+Insurance|NI|NINO)\s*(?:number|no\.?|num|#)?\s*[:=#-]*\s*)([A-Za-z]{2}\s?\d{2}\s?\d{2}\s?\d{2}\s?[A-Za-z]?\b|[A-Za-z0-9][A-Za-z0-9\-]{5,})/gi,
  /(\b(?:Unique\s+Taxpayer\s+Reference|UTR)\s*(?:number|no\.?|num|#)?\s*[:=#-]*\s*)(\d[\d\s\-]{7,13}\d)/gi,
  /(\bpassport(?:\s*(?:number|no\.?|num|#|id))?(?:\s*[:=#-]+\s*|\s+))([A-Za-z0-9]*\d[A-Za-z0-9\-/]{4,})/gi,
  /(\bpolicy\s*(?:number|no\.?|num|#)?\s*[:=#-]+\s*|\bpolicy\s*(?:number|no\.?|num|#)\s+)([A-Za-z0-9][A-Za-z0-9\-/]{2,})/gi,
  /(\b(?:Social\s+Security|SSN)\s*(?:number|no\.?|num|#)?\s*[:=#-]*\s*)(\d[\d\s\-]{7,11}\d)/gi,
  /(\bIBAN\s*[:=#-]*\s*)([A-Za-z]{2}\d{2}[A-Za-z0-9\s\-]{8,34})/gi,
  /(\bsort\s*code\s*[:=#-]*\s*)(\d{2}[- ]?\d{2}[- ]?\d{2})/gi,
  /(\baccount\s*(?:number|no\.?|#)\s*[:=#-]*\s*)(\d[\d\s\-]{5,12}\d)/gi,
];

const FALLBACK_LONG_DIGITS_RE =
  /\b(?!\d{4}-\d{2}-\d{2}\b)(?:[A-Za-z]{0,4}\d{5,}[A-Za-z0-9\-/]*|\d{2,}(?:[ -]\d{2,}){2,})\b/g;
const WHITESPACE_RE = /\s+/g;

function isValidIbanCandidate(matchText) {
  const compact = matchText.replace(/[\s-]+/g, '');
  if (compact.length < 15 || compact.length > 34) {
    return false;
  }
  let digitCount = 0;
  for (const ch of compact) {
    if (ch >= '0' && ch <= '9') digitCount += 1;
  }
  return digitCount >= 4;
}

function containsIban(line) {
  if (IBAN_KEYWORD_RE.test(line)) {
    return true;
  }
  const matches = line.match(IBAN_CANDIDATE_GLOBAL_RE);
  if (!matches) return false;
  return matches.some((m) => isValidIbanCandidate(m));
}

function containsUkBank(line) {
  if (UK_SORT_CODE_EXPLICIT_RE.test(line) || UK_ACCOUNT_EXPLICIT_RE.test(line)) {
    return true;
  }
  if (
    UK_SORT_CODE_RE.test(line) &&
    (UK_SORT_CODE_CONTEXT_RE.test(line) || EIGHT_DIGIT_RE.test(line))
  ) {
    return true;
  }
  return false;
}

/**
 * Return a readable excerpt with sensitive values replaced by `[REDACTED]`.
 *
 * @param {string} line
 * @param {number} [maxLen=100]
 * @returns {string}
 */
export function redactSensitiveLine(line, maxLen = 100) {
  let redacted = String(line ?? '').trim();
  if (!redacted) return '';

  if (PEM_PRIVATE_KEY_RE.test(redacted)) {
    return '[REDACTED PRIVATE KEY]';
  }

  redacted = redacted.replace(CREDENTIAL_ASSIGN_GLOBAL_RE, `$1$2${REDACTED_TOKEN}`);
  redacted = redacted.replace(UK_NI_NUMBER_GLOBAL_RE, REDACTED_TOKEN);
  redacted = redacted.replace(US_SSN_NUMBER_GLOBAL_RE, REDACTED_TOKEN);
  redacted = redacted.replace(PAYMENT_CARD_GLOBAL_RE, REDACTED_TOKEN);
  redacted = redacted.replace(IBAN_CANDIDATE_GLOBAL_RE, (match) =>
    isValidIbanCandidate(match) ? REDACTED_TOKEN : match
  );

  for (const pattern of LABEL_VALUE_REDACTORS) {
    redacted = redacted.replace(pattern, `$1${REDACTED_TOKEN}`);
  }

  redacted = redacted.replace(UK_SORT_CODE_GLOBAL_RE, REDACTED_TOKEN);
  redacted = redacted.replace(FALLBACK_LONG_DIGITS_RE, REDACTED_TOKEN);

  redacted = redacted.replace(WHITESPACE_RE, ' ').trim();
  if (redacted.length <= maxLen) {
    return redacted;
  }
  return redacted.slice(0, Math.max(1, maxLen - 3)).trimEnd() + '...';
}

function detectRulesInLine(line) {
  const matched = [];

  if (UK_NI_NUMBER_RE.test(line) || UK_NI_KEYWORD_RE.test(line)) {
    matched.push(['uk_ni', 'UK National Insurance']);
  }

  if (UK_UTR_RE.test(line)) {
    matched.push(['uk_utr', 'UK UTR (Taxpayer Reference)']);
  }

  if (PASSPORT_RE.test(line)) {
    matched.push(['passport', 'Passport reference']);
  }

  if (US_SSN_NUMBER_RE.test(line) || US_SSN_KEYWORD_RE.test(line)) {
    matched.push(['us_ssn', 'US Social Security Number']);
  }

  if (POLICY_RE.test(line)) {
    matched.push(['policy_number', 'Policy number']);
  }

  if (PAYMENT_CARD_RE.test(line) || PAYMENT_CARD_CONTEXT_RE.test(line)) {
    matched.push(['payment_card', 'Payment card']);
  }

  if (containsIban(line)) {
    matched.push(['iban', 'Bank IBAN']);
  }

  if (containsUkBank(line)) {
    matched.push(['uk_bank_account', 'UK bank sort code / account']);
  }

  if (CREDENTIAL_ASSIGN_RE.test(line) || PEM_PRIVATE_KEY_RE.test(line)) {
    matched.push(['secret_credential', 'Password / secret / API key']);
  }

  return matched;
}

/**
 * Scan `text` (and optional `filename`) for sensitive personal data.
 *
 * Filename-only hits use `lineNumber: 0`. Raw secret values never appear in
 * `redactedExcerpt`.
 *
 * @param {string} text
 * @param {string} [filename='']
 * @returns {Array<{ rule: string, label: string, lineNumber: number, redactedExcerpt: string }>}
 */
export function scanSensitive(text, filename = '') {
  const findings = [];
  const safeFilename = String(filename ?? '');
  const safeText = String(text ?? '');

  if (safeFilename) {
    const filenameRules = detectRulesInLine(safeFilename);
    if (filenameRules.length > 0) {
      const excerpt = `filename: ${redactSensitiveLine(safeFilename)}`;
      for (const [rule, label] of filenameRules) {
        findings.push({
          rule,
          label,
          lineNumber: 0,
          redactedExcerpt: excerpt,
        });
      }
    }
  }

  const lines = safeText.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = lines[idx];
    if (!line.trim()) continue;
    const rules = detectRulesInLine(line);
    if (rules.length === 0) continue;
    const excerpt = redactSensitiveLine(line);
    const lineNumber = idx + 1;
    for (const [rule, label] of rules) {
      findings.push({
        rule,
        label,
        lineNumber,
        redactedExcerpt: excerpt,
      });
    }
  }

  return findings;
}
