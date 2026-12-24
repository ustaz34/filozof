import { normalizeRepoPath } from "@agent-brain/shared";
import { buildFtsPhrase, searchPhrase } from "../memory/lexical.js";
import { requestBudget, scopeBudget, scopeMatch, spent } from "./path-scope.js";
import { DAY_MS } from "./retention.js";

/**
 * "Somebody already learned something about this file."
 *
 * Agents save lessons and rarely search for them, so the ones about a file come up by themselves when
 * it is edited. Most records name their files only in the text (`related_files` is seldom filled in):
 * the text is read for them, through the search index, so that old records work as well.
 */

export interface Lesson {
  id: string;
  category: string;
  created_at: number;
  stale: boolean;
  /** The part of the record to show. */
  text: string;
  shortened: boolean;
}

/** Shown for one step; more would be skimmed over, and it takes the room of waiting mail. */
export const MAX_LESSONS = 2;
export const LESSON_NOTE_DAYS = 7;
const LESSON_CHARS = 480;
/** A command that changed more files than this moved them; it did not work on them. */
export const MAX_LESSON_FILES = 5;
/** Longer text, or text naming more files, is a report that passes by the file, not a lesson about it. */
const MAX_NAMING_CHARS = 2500;
const MAX_NAMED_FILES = 6;
const CANDIDATES = 40;
/** So many files with a similar name: the name says little. */
const ALIKE_LIMIT = 80;
/** What an agent has to know before the edit, first. */
const CATEGORY_RANK: Record<string, number> = { pitfall: 0, contract: 1, convention: 1 };

type Row = { id: string; category: string; content: string; created_by: string | null; staleness_status: string; created_at: number };
const ROW = "SELECT id, category, content, created_by, staleness_status, created_at FROM memory_items";
/** The files and folders an active record was saved for. */
export type MemoryFiles = { id: string; related: string[] };

const PATH_WORD = /[\p{L}\p{N}_@.()[\]$~+-]+(?:[\\/]+[\p{L}\p{N}_@.()[\]$~+-]+)*/gu;
const FILE_WORD = /\.[A-Za-z]\w{0,5}$/;

/** File names and paths written in a text, with where they stand. */
function namedFiles(text: string): Array<{ word: string; at: number }> {
  const out: Array<{ word: string; at: number }> = [];
  for (const m of text.matchAll(PATH_WORD)) {
    // "~/.claude/settings.json" is in the writer's home folder, not in the repository ("~/lib/a.ts" is an alias).
    if (/^~[\\/]+\./.test(m[0]) || /%[\\/]+$/.test(text.slice(Math.max(0, m.index - 3), m.index))) continue;
    // "(see src/a.ts)." and "@/lib/a.ts": the brackets of a sentence and the root of an alias are not the path.
    const word = m[0].replace(/\\/g, "/").replace(/[.)\]]+$/, "").replace(/^(?:[@~]|\.{1,2}(?=\/)|[([]+(?=[^)\]]*$))\/*(?=.)/, "");
    if (word) out.push({ word, at: m.index });
  }
  return out;
}

/** Where `text` names `file`: by a path that ends in it, or by its bare name when only one file has it. */
export function namesFile(text: string, file: string, bareNameIsUnique: () => boolean): number {
  if (text.length > MAX_NAMING_CHARS) return -1;
  const words = namedFiles(text);
  if (new Set(words.filter((w) => FILE_WORD.test(w.word)).map((w) => w.word.split("/").pop())).size > MAX_NAMED_FILES) return -1;
  const byPath = words.find((w) => w.word.includes("/") && (w.word === file || file.endsWith(`/${w.word}`)));
  if (byPath) return byPath.at;
  const base = file.split("/").pop()!;
  const byName = words.find((w) => w.word === base);
  return byName && (base === file || bareNameIsUnique()) ? byName.at : -1;
}

/** The start of the record, and the words around the file's name when they come later. */
export function excerpt(content: string, at: number): { text: string; shortened: boolean } {
  const text = content.replace(/\s+/g, " ").trim();
  if (text.length <= LESSON_CHARS) return { text, shortened: false };
  if (at < LESSON_CHARS * 0.6) return { text: `${text.slice(0, LESSON_CHARS)}…`, shortened: true };
  const head = text.slice(0, 140);
  const from = Math.max(140, Math.min(at - 100, text.length - (LESSON_CHARS - 140)));
  const to = from + LESSON_CHARS - 140;
  return { text: `${head} … ${text.slice(from, to)}${to < text.length ? "…" : ""}`, shortened: true };
}

/** Whether no other file of the map has this file's name. A file the map does not know cannot be told. */
function hasUniqueName(sql: SqlStorage, file: string): boolean {
  const base = file.split("/").pop()!;
  const phrase = buildFtsPhrase(base);
  if (!phrase) return false;
  // Unranked, so that a name like "index.ts" stops at the limit instead of reading every file.
  const alike = sql
    .exec<{ path_or_name: string }>(
      "SELECT path_or_name FROM code_nodes WHERE node_type = 'file' AND rowid IN (SELECT rowid FROM code_fts WHERE code_fts MATCH ? LIMIT ?)",
      `{name} : ${phrase}`,
      ALIKE_LIMIT
    )
    .toArray();
  const same = alike.filter((n) => n.path_or_name.split("/").pop() === base);
  return alike.length < ALIKE_LIMIT && same.length === 1 && same[0]!.path_or_name === file;
}

export const wasShown = (sql: SqlStorage, session: string, subject: string): boolean =>
  sql.exec("SELECT 1 FROM lesson_notes WHERE session_id = ? AND subject = ?", session, subject).toArray().length > 0;
export const markShown = (sql: SqlStorage, session: string, subject: string, now: number): void => {
  sql.exec("INSERT OR REPLACE INTO lesson_notes (session_id, subject, created_at) VALUES (?, ?, ?)", session, subject, now);
};

/**
 * Lessons about these files that this session was not shown yet. A file is looked up once per session
 * and a record shown once; a subagent has a conversation of its own and is a session of its own here.
 */
export function newLessons(sql: SqlStorage, sessionId: string, files: string[], now: number, withFiles: () => MemoryFiles[]): Lesson[] {
  const found = new Map<string, { row: Row; at: number; rank: number }>();
  const request = requestBudget();
  for (const raw of files) {
    const file = normalizeRepoPath(raw);
    if (!file || wasShown(sql, sessionId, `file:${file}`)) continue;
    markShown(sql, sessionId, `file:${file}`, now);

    const add = (row: Row, at: number, explicit: boolean): void => {
      if (row.created_by === sessionId || found.has(row.id)) return;
      found.set(row.id, { row, at, rank: (explicit ? 0 : 10) + (CATEGORY_RANK[row.category] ?? 2) + (row.staleness_status === "fresh" ? 0 : 5) });
    };
    for (const { id, related } of withFiles()) {
      const budget = scopeBudget(request);
      const hits = related.map((r) => scopeMatch(r, file, budget));
      // Not fully compared: looked up again at the next edit of the file.
      if (spent(budget)) sql.exec("DELETE FROM lesson_notes WHERE session_id = ? AND subject = ?", sessionId, `file:${file}`);
      // A pattern for a kind of file is not about this one: it goes behind. One for all files says nothing.
      if (!hits.includes("place") && !hits.includes("kind")) continue;
      const row = sql.exec<Row>(`${ROW} WHERE id = ? AND status = 'active'`, id).toArray()[0];
      if (row) add(row, 0, hits.includes("place"));
    }

    // The folder and the name first: "index.ts" alone is in too many records to be found among them.
    const parts = file.split("/");
    const rowids = new Set([parts.slice(-2).join("/"), parts.at(-1)!].flatMap((q) => searchPhrase(sql, "memory_fts", q, CANDIDATES).map((h) => h.rowid)));
    if (rowids.size === 0) continue;
    let unique: boolean | undefined;
    const isUnique = () => (unique ??= hasUniqueName(sql, file));
    for (const row of sql
      .exec<Row>(
        `${ROW} WHERE status = 'active' AND rowid IN (${Array.from(rowids, () => "?").join(",")})`,
        ...rowids
      )
      .toArray()) {
      const at = namesFile(row.content, file, isUnique);
      if (at >= 0) add(row, at, false);
    }
  }
  const lessons = Array.from(found.values())
    .filter((f) => !wasShown(sql, sessionId, f.row.id))
    .sort((a, b) => a.rank - b.rank || b.row.created_at - a.row.created_at)
    .slice(0, MAX_LESSONS);
  for (const l of lessons) markShown(sql, sessionId, l.row.id, now);
  return lessons.map(({ row, at }) => ({
    id: row.id,
    category: row.category,
    created_at: row.created_at,
    stale: row.staleness_status !== "fresh",
    ...excerpt(row.content, at)
  }));
}

/** The conversation that saw them is gone (compaction, /clear): they may be shown again. */
export function forgetLessons(sql: SqlStorage, sessionId: string): void {
  sql.exec("DELETE FROM lesson_notes WHERE session_id = ?", sessionId);
  sql.exec("DELETE FROM dead_end_seen WHERE session_id = ?", sessionId);
  sql.exec("UPDATE error_sessions SET told = '' WHERE session_id = ?", sessionId);
}

export const lessonCutoff = (now: number): number => now - LESSON_NOTE_DAYS * DAY_MS;
