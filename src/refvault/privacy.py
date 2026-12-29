"""Privacy scanner for detecting sensitive personal data before unencrypted sync.

Flags patterns such as UK National Insurance numbers, UK UTRs, passport
references, US SSNs, insurance/financial policy numbers, payment cards, IBANs,
UK bank details, and explicit credentials, while always redacting secret values
in reported excerpts so terminal/JSON logs never leak raw secrets.
"""

from __future__ import annotations

import re
from dataclasses import dataclass

REDACTED_TOKEN = "[REDACTED]"

# --- Detection regular expressions ---

_UK_NI_NUMBER_RE = re.compile(
    r"\b[A-CEGHJ-PR-TW-Z]{2}\s?\d{2}\s?\d{2}\s?\d{2}\s?[A-D]\b",
    re.IGNORECASE,
)
_UK_NI_KEYWORD_RE = re.compile(
    r"\b(?:National\s+Insurance(?:\s+(?:number|no\.?|num|#))?"
    r"|NI\s*(?:number|no\.?|num|#)|NINO)\b"
    r"|\bNI\s*[:#]",
    re.IGNORECASE,
)

_UK_UTR_RE = re.compile(
    r"\b(?:Unique\s+Taxpayer\s+Reference|UTR(?:\s*(?:number|no\.?|num|#))?)\b",
    re.IGNORECASE,
)

_PASSPORT_RE = re.compile(
    r"\bpassport(?:\s*(?:number|no\.?|num|#|id|details|copy|scan))?\b",
    re.IGNORECASE,
)

_US_SSN_NUMBER_RE = re.compile(r"\b\d{3}-\d{2}-\d{4}\b")
_US_SSN_KEYWORD_RE = re.compile(
    r"\b(?:Social\s+Security(?:\s+(?:number|no\.?|num|#))?"
    r"|SSN(?:\s*(?:number|no\.?|num|#))?)\b",
    re.IGNORECASE,
)

_POLICY_RE = re.compile(
    r"\bpolicy\s*(?:number|no\.?|num|#)\b"
    r"|\b(?:insurance|home|car|auto|motor|life|health|travel|pet|contents|buildings)"
    r"\s+policy\s*[:#-]\s*\S+"
    r"|\bpolicy\s*[:#]\s*[A-Za-z0-9][A-Za-z0-9\-/]{3,}\b",
    re.IGNORECASE,
)

_PAYMENT_CARD_RE = re.compile(
    r"\b\d{4}[ -]\d{4}[ -]\d{4}[ -]\d{4}\b"
    r"|\b3[47]\d{2}[ -]?\d{6}[ -]?\d{5}\b"
    r"|\b(?:4\d{12}(?:\d{3})?"
    r"|5[1-5]\d{14}"
    r"|2(?:22[1-9]|2[3-9]\d|[3-6]\d{2}|7[01]\d|720)\d{12}"
    r"|6(?:011|5\d{2})\d{12})\b"
)
_PAYMENT_CARD_CONTEXT_RE = re.compile(
    r"\b(?:credit|debit|payment)\s+card(?:\s+(?:number|no\.?|#))?\s*[:#-]?\s*\d[\d -]{10,}\d\b",
    re.IGNORECASE,
)

_IBAN_CANDIDATE_RE = re.compile(
    r"\b[A-Z]{2}\d{2}(?:[ -]?[A-Z0-9]{4}){2,7}(?:[ -]?[A-Z0-9]{1,4})?\b"
)
_IBAN_KEYWORD_RE = re.compile(r"\bIBAN\b", re.IGNORECASE)

_UK_SORT_CODE_RE = re.compile(r"\b\d{2}-\d{2}-\d{2}\b")
_UK_SORT_CODE_CONTEXT_RE = re.compile(
    r"\b(?:sort\s*code|account(?:\s*(?:number|no\.?|#))?|bank|bacs)\b",
    re.IGNORECASE,
)
_UK_SORT_CODE_EXPLICIT_RE = re.compile(
    r"\bsort\s*code\s*[:#-]?\s*\d{2}[- ]?\d{2}[- ]?\d{2}\b",
    re.IGNORECASE,
)
_UK_ACCOUNT_EXPLICIT_RE = re.compile(
    r"\baccount\s*(?:number|no\.?|#)\s*[:#-]?\s*\d{7,10}\b",
    re.IGNORECASE,
)
_EIGHT_DIGIT_RE = re.compile(r"\b\d{8}\b")

_CREDENTIAL_ASSIGN_RE = re.compile(
    r"\b(password|passwd|passcode|pin\s*code|secret|api[_ -]?key|"
    r"access[_ -]?token|auth[_ -]?token|private[_ -]?key|client[_ -]?secret)"
    r"(\s*[:=]\s*)(\S.+)$",
    re.IGNORECASE,
)
_PEM_PRIVATE_KEY_RE = re.compile(r"-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----")

# --- Redaction helpers ---

_LABEL_VALUE_REDACTORS: tuple[re.Pattern[str], ...] = (
    re.compile(
        r"(\b(?:National\s+Insurance|NI|NINO)\s*(?:number|no\.?|num|#)?\s*[:=#-]*\s*)"
        r"([A-Za-z]{2}\s?\d{2}\s?\d{2}\s?\d{2}\s?[A-Za-z]?\b|[A-Za-z0-9][A-Za-z0-9\-]{5,})",
        re.IGNORECASE,
    ),
    re.compile(
        r"(\b(?:Unique\s+Taxpayer\s+Reference|UTR)\s*(?:number|no\.?|num|#)?\s*[:=#-]*\s*)"
        r"(\d[\d\s\-]{7,13}\d)",
        re.IGNORECASE,
    ),
    re.compile(
        r"(\bpassport(?:\s*(?:number|no\.?|num|#|id))?(?:\s*[:=#-]+\s*|\s+))"
        r"([A-Za-z0-9]*\d[A-Za-z0-9\-/]{4,})",
        re.IGNORECASE,
    ),
    re.compile(
        r"(\bpolicy\s*(?:number|no\.?|num|#)?\s*[:=#-]+\s*|\bpolicy\s*(?:number|no\.?|num|#)\s+)"
        r"([A-Za-z0-9][A-Za-z0-9\-/]{2,})",
        re.IGNORECASE,
    ),
    re.compile(
        r"(\b(?:Social\s+Security|SSN)\s*(?:number|no\.?|num|#)?\s*[:=#-]*\s*)"
        r"(\d[\d\s\-]{7,11}\d)",
        re.IGNORECASE,
    ),
    re.compile(
        r"(\bIBAN\s*[:=#-]*\s*)([A-Za-z]{2}\d{2}[A-Za-z0-9\s\-]{8,34})",
        re.IGNORECASE,
    ),
    re.compile(
        r"(\bsort\s*code\s*[:=#-]*\s*)(\d{2}[- ]?\d{2}[- ]?\d{2})",
        re.IGNORECASE,
    ),
    re.compile(
        r"(\baccount\s*(?:number|no\.?|#)\s*[:=#-]*\s*)(\d[\d\s\-]{5,12}\d)",
        re.IGNORECASE,
    ),
)

_FALLBACK_LONG_DIGITS_RE = re.compile(
    r"\b(?!\d{4}-\d{2}-\d{2}\b)(?:[A-Za-z]{0,4}\d{5,}[A-Za-z0-9\-/]*|\d{2,}(?:[ -]\d{2,}){2,})\b"
)
_WHITESPACE_RE = re.compile(r"\s+")


@dataclass(frozen=True)
class SensitiveFinding:
    """A single redacted sensitive-data match detected during pre-import scanning."""

    rule: str
    label: str
    line_number: int
    redacted_excerpt: str

    def to_dict(self) -> dict[str, object]:
        """Serialize this finding to a JSON-friendly dictionary."""
        return {
            "rule": self.rule,
            "label": self.label,
            "line_number": self.line_number,
            "redacted_excerpt": self.redacted_excerpt,
        }


def _is_valid_iban_candidate(match_text: str) -> bool:
    compact = re.sub(r"[\s-]+", "", match_text)
    if not (15 <= len(compact) <= 34):
        return False
    digit_count = sum(1 for ch in compact if ch.isdigit())
    return digit_count >= 4


def _contains_iban(line: str) -> bool:
    if _IBAN_KEYWORD_RE.search(line):
        return True
    return any(_is_valid_iban_candidate(m.group(0)) for m in _IBAN_CANDIDATE_RE.finditer(line))


def _contains_uk_bank(line: str) -> bool:
    if _UK_SORT_CODE_EXPLICIT_RE.search(line) or _UK_ACCOUNT_EXPLICIT_RE.search(line):
        return True
    if _UK_SORT_CODE_RE.search(line) and (
        _UK_SORT_CODE_CONTEXT_RE.search(line) or _EIGHT_DIGIT_RE.search(line)
    ):
        return True
    return False


def _redact_iban_match(match: re.Match[str]) -> str:
    if _is_valid_iban_candidate(match.group(0)):
        return REDACTED_TOKEN
    return match.group(0)


def redact_sensitive_line(line: str, *, max_len: int = 100) -> str:
    """Return a readable excerpt with sensitive values replaced by ``[REDACTED]``."""
    redacted = line.strip()
    if not redacted:
        return ""

    if _PEM_PRIVATE_KEY_RE.search(redacted):
        return "[REDACTED PRIVATE KEY]"

    redacted = _CREDENTIAL_ASSIGN_RE.sub(rf"\1\2{REDACTED_TOKEN}", redacted)
    redacted = _UK_NI_NUMBER_RE.sub(REDACTED_TOKEN, redacted)
    redacted = _US_SSN_NUMBER_RE.sub(REDACTED_TOKEN, redacted)
    redacted = _PAYMENT_CARD_RE.sub(REDACTED_TOKEN, redacted)
    redacted = _IBAN_CANDIDATE_RE.sub(_redact_iban_match, redacted)

    for pattern in _LABEL_VALUE_REDACTORS:
        redacted = pattern.sub(rf"\1{REDACTED_TOKEN}", redacted)

    redacted = _UK_SORT_CODE_RE.sub(REDACTED_TOKEN, redacted)
    redacted = _FALLBACK_LONG_DIGITS_RE.sub(REDACTED_TOKEN, redacted)

    redacted = _WHITESPACE_RE.sub(" ", redacted).strip()
    if len(redacted) <= max_len:
        return redacted
    return redacted[: max_len - 3].rstrip() + "..."


def _detect_rules_in_line(line: str) -> list[tuple[str, str]]:
    """Return all ``(rule, label)`` pairs matched on *line*."""
    matched: list[tuple[str, str]] = []

    if _UK_NI_NUMBER_RE.search(line) or _UK_NI_KEYWORD_RE.search(line):
        matched.append(("uk_ni", "UK National Insurance"))

    if _UK_UTR_RE.search(line):
        matched.append(("uk_utr", "UK UTR (Taxpayer Reference)"))

    if _PASSPORT_RE.search(line):
        matched.append(("passport", "Passport reference"))

    if _US_SSN_NUMBER_RE.search(line) or _US_SSN_KEYWORD_RE.search(line):
        matched.append(("us_ssn", "US Social Security Number"))

    if _POLICY_RE.search(line):
        matched.append(("policy_number", "Policy number"))

    if _PAYMENT_CARD_RE.search(line) or _PAYMENT_CARD_CONTEXT_RE.search(line):
        matched.append(("payment_card", "Payment card"))

    if _contains_iban(line):
        matched.append(("iban", "Bank IBAN"))

    if _contains_uk_bank(line):
        matched.append(("uk_bank_account", "UK bank sort code / account"))

    if _CREDENTIAL_ASSIGN_RE.search(line) or _PEM_PRIVATE_KEY_RE.search(line):
        matched.append(("secret_credential", "Password / secret / API key"))

    return matched


def scan_sensitive(text: str, *, filename: str = "") -> list[SensitiveFinding]:
    """Scan *text* (and optional *filename*) for sensitive personal data.

    Returns a list of :class:`SensitiveFinding` objects whose ``redacted_excerpt``
    never contains raw secret values. Filename-only hits use ``line_number=0``.
    """
    findings: list[SensitiveFinding] = []
    seen_filename_rules: set[str] = set()

    if filename:
        for rule, label in _detect_rules_in_line(filename):
            seen_filename_rules.add(rule)
            findings.append(
                SensitiveFinding(
                    rule=rule,
                    label=label,
                    line_number=0,
                    redacted_excerpt=f"filename: {redact_sensitive_line(filename)}",
                )
            )

    for line_number, line in enumerate(text.splitlines(), start=1):
        if not line.strip():
            continue
        rules = _detect_rules_in_line(line)
        if not rules:
            continue
        excerpt = redact_sensitive_line(line)
        for rule, label in rules:
            findings.append(
                SensitiveFinding(
                    rule=rule,
                    label=label,
                    line_number=line_number,
                    redacted_excerpt=excerpt,
                )
            )

    return findings
