/**
 * Text helpers shared by worker and CLI: Turkish-aware search folding (#42).
 */

// Combining Diacritical Marks block only (U+0300..U+036F): Latin/Greek/Cyrillic accents.
// Marks of other scripts (e.g. Japanese dakuten U+3099) are left alone.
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
