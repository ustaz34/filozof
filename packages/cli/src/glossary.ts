import { say } from "@agent-brain/shared";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/**
 * Project glossary: bridges the language people ask in and the language the code is named in.
 *
 * In many repositories the code is named in English (`escrow-transition`, `ProjectRoom.tsx`,
 * `shared/v3/engine.ts`) while agents and people ask in another language ("emanet durumunu
 * değiştiren kapı", "proje odası sayfası", "finans motoru"). Neither half of hybrid search can
 * connect the two when the file itself carries no such words. The glossary adds the project's own
 * terms to a file's summary at index time (document expansion): no model call, no cost, and the
 * same words then help both the BM25 index and the embedding.
 *
 * File: `.agent-brain-glossary.json` at the repository root (optional).
 * {
 *   "entries": [
 *     { "terms": ["emanet", "emanet durumu"], "code": ["escrow"] },
 *     { "terms": ["finans motoru"], "code": ["shared/v3/engine"] }
 *   ]
 * }
 * Matching (case-insensitive) against the file path:
 * - a code term with "/" matches when the path contains it ("shared/v3/engine");
 * - otherwise every word of the code term must be a word of the path, where words come from
 *   splitting on separators and camelCase ("delete-account" -> delete + account;
 *   "ProjectRoom.tsx" -> project, room, tsx).
 */
export const GLOSSARY_FILE = ".agent-brain-glossary.json";

/** Most glossary terms added to one file (keeps summaries short and on topic). */
export const GLOSSARY_MAX_TERMS_PER_FILE = 12;

export interface GlossaryEntry {
  terms: string[];
  code: string[];
}

export interface Glossary {
  entries: GlossaryEntry[];
  /** Short digest of the file, for diagnostics. */
  digest: string;
}

export type GlossaryLoadResult =
  | { ok: true; glossary: Glossary | null }
  | { ok: false; error: string };

/** Reads the glossary; a missing file is not an error, a malformed one is reported (never silent). */
export function loadGlossary(cwd: string): GlossaryLoadResult {
  const file = path.join(cwd, GLOSSARY_FILE);
  let raw: string;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return { ok: true, glossary: null };
    return { ok: false, error: say(`${GLOSSARY_FILE} okunamadı: ${(err as Error).message}`, `${GLOSSARY_FILE} could not be read: ${(err as Error).message}`) };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    return { ok: false, error: say(`${GLOSSARY_FILE} geçerli JSON değil: ${(err as Error).message}`, `${GLOSSARY_FILE} is not valid JSON: ${(err as Error).message}`) };
  }
  const list = (parsed as { entries?: unknown })?.entries;
  if (!Array.isArray(list)) return { ok: false, error: say(`${GLOSSARY_FILE}: "entries" dizisi yok`, `${GLOSSARY_FILE}: there is no "entries" array`) };
  const entries: GlossaryEntry[] = [];
  try {
  list.forEach((e, i) => {
    const terms = Array.isArray((e as GlossaryEntry)?.terms) ? (e as GlossaryEntry).terms : null;
    const code = Array.isArray((e as GlossaryEntry)?.code) ? (e as GlossaryEntry).code : null;
    const clean = (xs: unknown[]) =>
      xs.filter((x): x is string => typeof x === "string").map((x) => x.trim()).filter(Boolean);
    if (!terms || !code || clean(terms).length === 0 || clean(code).length === 0) {
      throw new Error(say(
        `${GLOSSARY_FILE}: entries[${i}] "terms" ve "code" boş olmayan dizi olmalı`,
        `${GLOSSARY_FILE}: "terms" and "code" of entries[${i}] must be arrays that are not empty`
      ));
    }
    entries.push({ terms: clean(terms), code: clean(code).map((c) => c.toLowerCase()) });
  });
  } catch (err) {
    return { ok: false, error: (err as Error).message };
  }
  const digest = createHash("sha256").update(raw).digest("hex").slice(0, 12);
  return { ok: true, glossary: { entries, digest } };
}

/** Lower-case words of an identifier or path: separators and camelCase/PascalCase boundaries. */
export function splitIdentifierWords(text: string): string[] {
  return text
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((w) => w.length > 0);
}

/** Glossary terms that apply to a file path, in glossary order, without duplicates. */
export function glossaryTermsForPath(relPath: string, glossary: Glossary | null): string[] {
  if (!glossary) return [];
  const lowerPath = relPath.toLowerCase();
  const words = new Set(splitIdentifierWords(relPath));
  const out: string[] = [];
  for (const entry of glossary.entries) {
    const hit = entry.code.some((c) =>
      c.includes("/")
        ? lowerPath.includes(c)
        : splitIdentifierWords(c).every((w) => words.has(w))
    );
    if (!hit) continue;
    for (const t of entry.terms) {
      if (!out.includes(t)) out.push(t);
      if (out.length >= GLOSSARY_MAX_TERMS_PER_FILE) return out;
    }
  }
  return out;
}

/**
 * Words of the file name that the tokenizer would otherwise see as one token
 * ("ProjectRoom.tsx" -> "project room"); "" when splitting adds nothing.
 */
export function fileNameWords(relPath: string): string {
  const base = path.posix.basename(relPath.replace(/\\/g, "/")).replace(/\.[^.]+$/, "");
  const words = splitIdentifierWords(base);
  const plain = base.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  return words.length > plain.length ? words.join(" ") : "";
}

/**
 * What the glossary and file-name splitting add to one file's summary ("" when nothing). Also part
 * of the file's content hash, so editing the glossary re-sends exactly the files whose added words
 * changed, and nothing else.
 */
export function glossarySummaryAddition(relPath: string, glossary: Glossary | null): string {
  const parts: string[] = [];
  const terms = glossaryTermsForPath(relPath, glossary);
  if (terms.length > 0) parts.push(`terimler(${terms.join(", ")})`);
  const words = fileNameWords(relPath);
  if (words) parts.push(`ad(${words})`);
  return parts.join(" | ");
}
