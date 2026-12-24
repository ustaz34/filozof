/**
 * Text helpers shared by worker and CLI: Turkish-aware search folding (#42) and
 * UTF-8 byte-safe truncation with visible markers (#18).
 */

// Combining Diacritical Marks block only (U+0300..U+036F): Latin/Greek/Cyrillic accents.
// Marks of other scripts (e.g. Japanese dakuten U+3099) are left alone.
import { say } from "./lang.js";
const COMBINING_MARKS = /[\u0300-\u036f]/g;

/**
 * Folds text for lexical search so Turkish and ASCII spellings meet:
 * "İade" -> "iade", "IŞIK" / "ışık" / "Işık" -> "isik", "Çağrı" -> "cagri", "ÖZET" -> "ozet".
 *
 * Steps: NFKC (fullwidth / ligatures / compatibility forms), Turkish lower-casing
 * (İ -> i, I -> ı; done by hand so it does not depend on the runtime's ICU locale data,
 * equivalent to `toLocaleLowerCase("tr")`), then dotless ı -> i, then NFD and removal of
 * combining accents (ş -> s, ğ -> g, ç -> c, ö -> o, ü -> u, â -> a), and NFC again.
 * The fold is idempotent and the same on every runtime.
 */
export function foldForSearch(text: string | null | undefined): string {
  if (text === null || text === undefined) return "";
  return String(text)
    .normalize("NFKC")
    .replace(/\u0130/g, "i") // İ (capital I with dot)
    .replace(/I/g, "\u0131") // I -> ı (Turkish rule), folded to i below
    .toLowerCase()
    .replace(/\u0131/g, "i") // ı -> i
    .normalize("NFD")
    .replace(COMBINING_MARKS, "")
    .replace(/\u00df/g, "ss") // ß
    .normalize("NFC");
}

/**
 * Folds and splits text into search tokens (runs of letters/digits, `_` kept inside
 * identifiers). Empty tokens are dropped; order and duplicates are kept.
 */
export function tokenizeForSearch(text: string | null | undefined): string[] {
  const folded = foldForSearch(text);
  return folded.match(/[\p{L}\p{N}_]+/gu) ?? [];
}

export function utf8ByteLength(text: string): number {
  let bytes = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0;
    bytes += cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4;
  }
  return bytes;
}

/** Longest prefix of `text` within `maxBytes` UTF-8 bytes, never splitting a code point. */
function utf8Head(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  let bytes = 0;
  let end = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0;
    const n = cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4;
    if (bytes + n > maxBytes) break;
    bytes += n;
    end += ch.length;
  }
  return text.slice(0, end);
}

/** Longest suffix of `text` within `maxBytes` UTF-8 bytes, never splitting a code point. */
function utf8Tail(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  const chars = Array.from(text);
  let bytes = 0;
  let count = 0;
  for (let i = chars.length - 1; i >= 0; i--) {
    const cp = chars[i]!.codePointAt(0) ?? 0;
    const n = cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4;
    if (bytes + n > maxBytes) break;
    bytes += n;
    count++;
  }
  return chars.slice(chars.length - count).join("");
}

export function truncationMarker(omittedBytes: number): string {
  return say(`…[kırpıldı: ${omittedBytes} bayt atlandı]…`, `…[shortened: ${omittedBytes} bytes left out]…`);
}

/**
 * Truncates `text` to at most `maxBytes` UTF-8 bytes (marker included), keeping `headRatio`
 * of the budget from the start and the rest from the end (test output: the summary and the
 * failures are at the end). Returns `text` unchanged when it already fits.
 */
export function truncateUtf8Middle(text: string, maxBytes: number, headRatio = 0.25): string {
  const total = utf8ByteLength(text);
  if (total <= maxBytes) return text;
  // marker length depends on the omitted count; reserve for the widest number
  const reserve = utf8ByteLength(truncationMarker(total)) + 2;
  const budget = Math.max(0, maxBytes - reserve);
  const ratio = Math.min(1, Math.max(0, headRatio));
  const head = utf8Head(text, Math.floor(budget * ratio));
  const tail = utf8Tail(text.slice(head.length), budget - utf8ByteLength(head));
  const omitted = total - utf8ByteLength(head) - utf8ByteLength(tail);
  const out = `${head}\n${truncationMarker(omitted)}\n${tail}`;
  return utf8ByteLength(out) <= maxBytes ? out : utf8Head(out, maxBytes);
}

/** Truncates to at most `maxBytes` UTF-8 bytes keeping the start, with a trailing marker. */
export function truncateUtf8End(text: string, maxBytes: number): string {
  const total = utf8ByteLength(text);
  if (total <= maxBytes) return text;
  const reserve = utf8ByteLength(truncationMarker(total)) + 1;
  const head = utf8Head(text, Math.max(0, maxBytes - reserve));
  const out = `${head} ${truncationMarker(total - utf8ByteLength(head))}`;
  return utf8ByteLength(out) <= maxBytes ? out : utf8Head(out, maxBytes);
}
