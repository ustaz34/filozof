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
const CODE_BODY = (r: "new" | "old") =>
  FOLD(
    `coalesce(${r}.node_type, '') || ' ' || coalesce(${r}.path_or_name, '') || ' ' || coalesce(${r}.summary, '') || ' ' || coalesce(${r}.exports_json, '')`
  );

/** DDL for the FTS tables, their sync triggers and the one-time backfill. Idempotent. */
export function createLexicalIndexes(sql: SqlStorage): void {
  sql.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS memory_fts USING fts5(body, ${TOKENIZE})`);
  sql.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS code_fts USING fts5(body, ${TOKENIZE})`);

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

  sql.exec(`CREATE TRIGGER IF NOT EXISTS code_fts_ai AFTER INSERT ON code_nodes BEGIN
    INSERT INTO code_fts(rowid, body) VALUES (new.rowid, ${CODE_BODY("new")});
  END`);
  sql.exec(`CREATE TRIGGER IF NOT EXISTS code_fts_ad AFTER DELETE ON code_nodes BEGIN
    DELETE FROM code_fts WHERE rowid = old.rowid;
  END`);
  sql.exec(`CREATE TRIGGER IF NOT EXISTS code_fts_au AFTER UPDATE OF node_type, path_or_name, summary, exports_json ON code_nodes BEGIN
    DELETE FROM code_fts WHERE rowid = old.rowid;
    INSERT INTO code_fts(rowid, body) VALUES (new.rowid, ${CODE_BODY("new")});
  END`);

  rebuildLexicalIndexes(sql);
}

/** Rebuilds both FTS tables from the base tables (backfill, or repair after a rowid change). */
export function rebuildLexicalIndexes(sql: SqlStorage): { memory: number; code: number } {
  sql.exec("DELETE FROM memory_fts");
  sql.exec(`INSERT INTO memory_fts(rowid, body) SELECT rowid, ${MEMORY_BODY("new").replaceAll("new.", "")} FROM memory_items`);
  sql.exec("DELETE FROM code_fts");
  sql.exec(`INSERT INTO code_fts(rowid, body) SELECT rowid, ${CODE_BODY("new").replaceAll("new.", "")} FROM code_nodes`);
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
  "var", "yok", "mi", "midir", "olur", "olmali", "olarak", "sonra", "once", "zaman", "her",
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
      if (terms.size >= maxTerms) break;
    }
    if (terms.size >= maxTerms) break;
  }
  if (terms.size === 0) return null;
  // Tokens only contain \p{L}\p{N}, so quoting cannot be broken out of.
  return Array.from(terms, (t) => `"${t}"*`).join(" OR ");
}

export interface LexicalHit {
  rowid: number;
  /** 1-based position in the BM25 ordering. */
  rank: number;
  /** Raw bm25() value (lower = better), kept for diagnostics. */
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
  if (!match) return [];
  const rows = sql
    .exec<{ rowid: number; r: number }>(
      `SELECT rowid, bm25(${table}) AS r FROM ${table} WHERE ${table} MATCH ? ORDER BY r LIMIT ?`,
      match,
      limit
    )
    .toArray();
  return rows.map((row, i) => ({ rowid: Number(row.rowid), rank: i + 1, bm25: Number(row.r) }));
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
      `SELECT rowid, bm25(${table}) AS r FROM ${table} WHERE ${table} MATCH ? ORDER BY r LIMIT ?`,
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
