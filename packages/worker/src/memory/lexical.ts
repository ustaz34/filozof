import { tokenizeForSearch } from "@agent-brain/shared";

/**
 * Lexical half of hybrid search, on SQLite FTS5 (supported in Durable Objects:
 * https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/).
 *
 * Why FTS5 instead of scanning every row in JS:
 * - BM25 ranking normalises for document length, so a 25 KB note that happens to contain every
 *   query word no longer outranks the short note that is actually about the question.
 * - A MATCH reads only the index pages of the query terms instead of every active row (Durable
 *   Object SQLite bills rows read).
 *
 * The FTS rows are keyed by the base table's rowid and kept in sync by triggers, so every writer
 * (insert, upsert, update, delete) is covered without having to remember to call a helper.
 * Turkish folding: the unicode61 tokenizer lower-cases and (remove_diacritics 2) strips ş ç ğ ö ü,
 * but has no rule for dotless ı / dotted İ, so the triggers replace those two before indexing.
 * Queries go through `tokenizeForSearch`, which applies the same folding.
 */

const FOLD = (expr: string) => `replace(replace(${expr}, 'ı', 'i'), 'İ', 'i')`;
const TOKENIZE = "tokenize = 'unicode61 remove_diacritics 2'";

const MEMORY_BODY = (r: "new" | "old") =>
  FOLD(`coalesce(${r}.category, '') || ' ' || coalesce(${r}.scope, '') || ' ' || coalesce(${r}.content, '')`);
// unicode61 splits on '/', '-', '.', '_' so a path is indexed as its segments
// ("supabase/functions/escrow-transition/index.ts" -> supabase functions escrow transition index ts).
//
// Two columns: what the file is called (path, words of its file name, the project's own terms for it)
// and what is said in and about it. A comment that mentions "finance engine" must not count as much as
// being named so. The indexer writes a summary as "description | exports(…) | terimler(…) | ad(…) | alan(…)".
const SUMMARY = (r: string) => `('| ' || coalesce(${r}summary, ''))`;
const NAME_START = (r: string) =>
  `(CASE WHEN instr(${SUMMARY(r)}, '| terimler(') > 0 THEN instr(${SUMMARY(r)}, '| terimler(') ELSE instr(${SUMMARY(r)}, '| ad(') END)`;
const NAME_END = (r: string) =>
  `(CASE WHEN instr(${SUMMARY(r)}, '| alan(') > 0 THEN instr(${SUMMARY(r)}, '| alan(') ELSE length(${SUMMARY(r)}) + 1 END)`;
const CODE_NAME = (r: string) =>
  FOLD(
    `coalesce(${r}path_or_name, '') || CASE WHEN ${NAME_START(r)} > 0 AND ${NAME_END(r)} > ${NAME_START(r)} THEN ' ' || substr(${SUMMARY(r)}, ${NAME_START(r)}, ${NAME_END(r)} - ${NAME_START(r)}) ELSE '' END`
  );
const CODE_BODY = (r: string) =>
  FOLD(
    `coalesce(${r}node_type, '') || ' ' || CASE WHEN ${NAME_START(r)} > 0 AND ${NAME_END(r)} > ${NAME_START(r)} THEN substr(${SUMMARY(r)}, 1, ${NAME_START(r)} - 1) || substr(${SUMMARY(r)}, ${NAME_END(r)}) ELSE ${SUMMARY(r)} END || ' ' || coalesce(${r}exports_json, '')`
  );

/** Searched columns of each index, and how BM25 weighs them. 1.5 to 2.5 for a name measured the same. */
const RANK = { memory_fts: "bm25(memory_fts)", code_fts: "bm25(code_fts, 2.0, 1.0)" } as const;
const TEXT = { memory_fts: "body", code_fts: "(name || ' ' || body)" } as const;

/** DDL for the FTS tables, their sync triggers and the one-time backfill. Idempotent. */
export function createLexicalIndexes(sql: SqlStorage): void {
  sql.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS memory_fts USING fts5(body, ${TOKENIZE})`);
  sql.exec(`CREATE TRIGGER IF NOT EXISTS memory_fts_ai AFTER INSERT ON memory_items BEGIN
    INSERT INTO memory_fts(rowid, body) VALUES (new.rowid, ${MEMORY_BODY("new")});
  END`);
  sql.exec(`CREATE TRIGGER IF NOT EXISTS memory_fts_ad AFTER DELETE ON memory_items BEGIN
    DELETE FROM memory_fts WHERE rowid = old.rowid;
  END`);
  sql.exec(`CREATE TRIGGER IF NOT EXISTS memory_fts_au AFTER UPDATE OF category, scope, content ON memory_items BEGIN
    DELETE FROM memory_fts WHERE rowid = old.rowid;
    INSERT INTO memory_fts(rowid, body) VALUES (new.rowid, ${MEMORY_BODY("new")});
  END`);

  createCodeIndex(sql);
  rebuildLexicalIndexes(sql);
}

/** (Re)creates the empty code index and its triggers; the columns of an FTS5 table cannot be altered. */
export function createCodeIndex(sql: SqlStorage): void {
  for (const t of ["code_fts_ai", "code_fts_ad", "code_fts_au"]) sql.exec(`DROP TRIGGER IF EXISTS ${t}`);
  sql.exec("DROP TABLE IF EXISTS code_fts");
  sql.exec(`CREATE VIRTUAL TABLE code_fts USING fts5(name, body, ${TOKENIZE})`);
  sql.exec(`CREATE TRIGGER IF NOT EXISTS code_fts_ai AFTER INSERT ON code_nodes BEGIN
    INSERT INTO code_fts(rowid, name, body) VALUES (new.rowid, ${CODE_NAME("new.")}, ${CODE_BODY("new.")});
  END`);
  sql.exec(`CREATE TRIGGER IF NOT EXISTS code_fts_ad AFTER DELETE ON code_nodes BEGIN
    DELETE FROM code_fts WHERE rowid = old.rowid;
  END`);
  sql.exec(`CREATE TRIGGER IF NOT EXISTS code_fts_au AFTER UPDATE OF node_type, path_or_name, summary, exports_json ON code_nodes BEGIN
    DELETE FROM code_fts WHERE rowid = old.rowid;
    INSERT INTO code_fts(rowid, name, body) VALUES (new.rowid, ${CODE_NAME("new.")}, ${CODE_BODY("new.")});
  END`);
}

/** Rebuilds both FTS tables from the base tables (backfill, or repair after a rowid change). */
export function rebuildLexicalIndexes(sql: SqlStorage): { memory: number; code: number } {
  sql.exec("DELETE FROM memory_fts");
  sql.exec(`INSERT INTO memory_fts(rowid, body) SELECT rowid, ${MEMORY_BODY("new").replaceAll("new.", "")} FROM memory_items`);
  sql.exec("DELETE FROM code_fts");
  sql.exec(`INSERT INTO code_fts(rowid, name, body) SELECT rowid, ${CODE_NAME("")}, ${CODE_BODY("")} FROM code_nodes`);
  const memory = Number(sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM memory_fts").one().n);
  const code = Number(sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM code_fts").one().n);
  return { memory, code };
}

/**
 * Question words and fillers that carry no topic. Matching them only adds noise: every long note
 * contains "ne", "nasıl", "için". Folded form (ı -> i), compared after tokenizeForSearch.
 */
const STOPWORDS = new Set([
  // Turkish
  "ve", "veya", "ile", "ama", "fakat", "bir", "bu", "su", "o", "da", "de", "ki", "mi", "mu",
  "ne", "neden", "nasil", "hangi", "kac", "kim", "nerede", "icin", "gibi", "daha", "cok", "en",
  "var", "yok", "mi", "midir", "olur", "olmali", "olarak", "sonra", "once", "her",
  "hic", "ise", "ya", "yani", "sey", "seyi", "yapilmali", "yapilir", "edilir", "eder",
  // English
  "the", "a", "an", "of", "to", "in", "on", "for", "and", "or", "is", "are", "be", "how",
  "what", "which", "why", "when", "where", "does", "do", "with", "from", "by", "it", "this", "that"
]);

/**
 * Turns a free-text question into an FTS5 MATCH expression.
 * - Each kept token becomes a prefix term (`"odeme"*`), so a Turkish suffix on the indexed word
 *   still matches ("hesap" -> "hesabi" needs the stem below, "odeme" -> "odemeler").
 * - Tokens of 6+ characters also add a shorter stem (drop up to 3 trailing characters, keep >= 4)
 *   for agglutinated forms ("silinmesi" -> "silin"*, "tablolarin" -> "tablol"*).
 * - Five-letter tokens ending in a vowel add their first four letters ("primi" -> "prim"*).
 * - Terms are OR-ed; BM25 rewards documents that contain more (and rarer) of them.
 * Returns null when nothing searchable is left.
 */
export function buildFtsQuery(query: string, maxTerms = 24): string | null {
  const terms = new Set<string>();
  for (const tok of tokenizeForSearch(query)) {
    // unicode61 treats '_' as a separator, so split the same way before quoting.
    for (const part of tok.split("_")) {
      if (part.length < 2 || STOPWORDS.has(part)) continue;
      terms.add(part);
      if (part.length >= 6) terms.add(part.slice(0, Math.max(4, part.length - 3)));
      // "primi", "ilanı": one vowel suffix on a four-letter word.
      else if (part.length === 5 && /[aeiou]$/.test(part)) terms.add(part.slice(0, 4));
      if (terms.size >= maxTerms) break;
    }
    if (terms.size >= maxTerms) break;
  }
  if (terms.size === 0) return null;
  // Tokens only contain \p{L}\p{N}, so quoting cannot be broken out of.
  return Array.from(terms, (t) => `"${t}"*`).join(" OR ");
}

/** Scripts written without spaces between words. */
const UNSPACED_RUN = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}ー]+/gu;

/**
 * Two-character pieces of the query's unspaced runs ("支払い処理" -> 支払, 払い, い処, 処理). unicode61 makes
 * one token of a whole run, so a word in the middle of a sentence is out of reach of a MATCH.
 */
export function unspacedPieces(query: string, max = 24): string[] {
  const pieces = new Set<string>();
  for (const run of query.normalize("NFC").match(UNSPACED_RUN) ?? []) {
    const chars = Array.from(run);
    if (chars.length === 1) pieces.add(run);
    for (let i = 0; i + 1 < chars.length; i++) pieces.add(chars[i]! + chars[i + 1]!);
  }
  return Array.from(pieces).slice(0, max);
}

/** Rowids holding the most pieces, shorter text first. Reads the whole table, so only for such queries. */
function searchPieces(sql: SqlStorage, table: "memory_fts" | "code_fts", pieces: string[], limit: number): number[] {
  const score = pieces.map((_, i) => `(instr(${TEXT[table]}, ?${i + 2}) > 0)`).join(" + ");
  return sql
    .exec<{ id: number }>(
      `SELECT id FROM (SELECT rowid AS id, ${score} AS hits, length(${TEXT[table]}) AS len FROM ${table})
       WHERE hits > 0 ORDER BY hits DESC, len, id LIMIT ?1`,
      limit,
      ...pieces
    )
    .toArray()
    .map((row) => Number(row.id));
}

export interface LexicalHit {
  rowid: number;
  /** 1-based position in the BM25 ordering. */
  rank: number;
  /** Raw bm25() value (lower = better), kept for diagnostics; 0 for a hit found only by its pieces. */
  bm25: number;
}

/** Top `limit` rowids of `table` (memory_fts | code_fts) for the query, best first. */
export function searchLexical(
  sql: SqlStorage,
  table: "memory_fts" | "code_fts",
  query: string,
  limit: number
): LexicalHit[] {
  const match = buildFtsQuery(query);
  const rows = match
    ? sql
        .exec<{ rowid: number; r: number }>(
          `SELECT rowid, ${RANK[table]} AS r FROM ${table} WHERE ${table} MATCH ? ORDER BY r LIMIT ?`,
          match,
          limit
        )
        .toArray()
    : [];
  const pieces = unspacedPieces(query);
  if (pieces.length === 0) return rows.map((row, i) => ({ rowid: Number(row.rowid), rank: i + 1, bm25: Number(row.r) }));

  const bm25 = new Map(rows.map((row) => [String(row.rowid), Number(row.r)]));
  const fused = reciprocalRankFusion([searchPieces(sql, table, pieces, limit).map(String), Array.from(bm25.keys())]);
  return Array.from(fused)
    .sort((a, b) => b[1] - a[1])
    .slice(0, limit)
    .map(([id], i) => ({ rowid: Number(id), rank: i + 1, bm25: bm25.get(id) ?? 0 }));
}

/**
 * FTS5 phrase expression for the whole query ("escrow-transition" -> "escrow transition"), or
 * null for a single-token query (that case is already the term list). A document that contains
 * the query as a phrase is almost always what was meant when someone types an identifier, a path
 * or a flag name, so it gets its own ranked list in the fusion. The last token is a prefix
 * ("security_invo" still matches "security_invoker").
 */
export function buildFtsPhrase(query: string, maxTokens = 12): string | null {
  const parts = tokenizeForSearch(query)
    .flatMap((t) => t.split("_"))
    .filter((t) => t.length > 0)
    .slice(0, maxTokens);
  if (parts.length < 2) return null;
  return `"${parts.join(" ")}"*`;
}

/** Rowids whose text contains the whole query as a phrase, best BM25 first. */
export function searchPhrase(
  sql: SqlStorage,
  table: "memory_fts" | "code_fts",
  query: string,
  limit: number
): LexicalHit[] {
  const match = buildFtsPhrase(query);
  if (!match) return [];
  const rows = sql
    .exec<{ rowid: number; r: number }>(
      `SELECT rowid, ${RANK[table]} AS r FROM ${table} WHERE ${table} MATCH ? ORDER BY r LIMIT ?`,
      match,
      limit
    )
    .toArray();
  return rows.map((row, i) => ({ rowid: Number(row.rowid), rank: i + 1, bm25: Number(row.r) }));
}

/** Reciprocal-rank-fusion constant (Cormack et al. 2009 use 60). */
export const RRF_K = 60;
/** Candidates taken from each ranked list before fusion (Vectorize topK with full metadata is capped at 50). */
export const SEARCH_CANDIDATE_POOL = 50;

/**
 * Reciprocal rank fusion: score(d) = Σ over lists of 1 / (k + rank_in_list(d)).
 * Cosine similarity and BM25 live on unrelated scales, so their raw values must not be compared
 * (taking the max of the two let any keyword hit beat a strong semantic match); ranks can be.
 * A document found by both lists rises above one found by only one.
 */
export function reciprocalRankFusion(lists: string[][], k = RRF_K): Map<string, number> {
  const scores = new Map<string, number>();
  for (const list of lists) {
    list.forEach((id, i) => {
      scores.set(id, (scores.get(id) ?? 0) + 1 / (k + i + 1));
    });
  }
  return scores;
}

/**
 * Fuses the semantic and the keyword list. Both are cut at SEARCH_CANDIDATE_POOL, so a document that
 * is missing from one of them may be just below the cut: it counts as ranked right after it, not as
 * worthless. Without that, being 50th in both lists beat being 1st in one (2/110 > 1/61), and the
 * best semantic match of a question in other words sank below any file that shared a common word.
 * A `bonus` list (the exact phrase, the project's own term) only adds: absence from it says nothing.
 * `best` is the score of a document that is first everywhere.
 */
export function fuseSearchLists(ranked: string[][], bonus: string[][], k = RRF_K): { scores: Map<string, number>; best: number } {
  const lists = ranked.filter((l) => l.length > 0);
  const extra = bonus.filter((l) => l.length > 0);
  const scores = reciprocalRankFusion([...lists, ...extra], k);
  const floor = 1 / (k + SEARCH_CANDIDATE_POOL + 1);
  for (const list of lists) {
    const present = new Set(list);
    for (const [id, s] of scores) if (!present.has(id)) scores.set(id, s + floor);
  }
  return { scores, best: Math.max(lists.length + extra.length, 1) / (k + 1) };
}

/**
 * Candidates whose summary lists a term of the project glossary ("terimler(finans motoru, …)") that
 * stands in the query as written, the most specific term first. The glossary says "this file IS the
 * finance engine"; to BM25 that is one more mention among all files that talk about it. Only files the
 * other lists already found are looked at, so a term of thousands of files ("migration") costs nothing.
 */
export function rankByDeclaredTerms(query: string, candidates: { id: string; summary: string | null }[]): string[] {
  const norm = (t: string) => ` ${tokenizeForSearch(t).flatMap((x) => x.split("_")).filter(Boolean).join(" ")} `;
  const q = norm(query);
  const holders = new Map<string, number>();
  const hits = candidates.map(({ id, summary }) => {
    const list = /(?:^|\| )terimler\(([^)]*)\)/.exec(summary ?? "")?.[1] ?? "";
    const terms = [...new Set(list.split(",").map(norm))].filter((t) => t.trim() !== "" && q.includes(t));
    for (const t of terms) holders.set(t, (holders.get(t) ?? 0) + 1);
    return { id, terms };
  });
  return hits
    .map(({ id, terms }, i) => ({ id, i, score: terms.reduce((s, t) => s + 1 / holders.get(t)!, 0) }))
    .filter((h) => h.score > 0)
    .sort((a, b) => b.score - a.score || a.i - b.i)
    .map((h) => h.id);
}
