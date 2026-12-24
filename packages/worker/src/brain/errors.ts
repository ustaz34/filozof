import { countUse } from "./usage.js";
import { redactSecrets } from "@agent-brain/shared";
import { utf8Encoder } from "./codec.js";
import { familyOf } from "./inbox.js";
import { DAY_MS } from "./retention.js";

/**
 * The same command fails the same way in one session after another. The error is known by its text
 * without what changes each time; the session that gets past one that keeps coming back is asked to
 * write down how, and the next session that runs into it is shown that.
 */

export const ERROR_ID = /^err_[0-9a-f]{12}$/;
const ERROR_DAYS = 90;
/** Within this time the repeats in one session are one attempt to get something done. */
const REPEAT_WINDOW_MS = 30 * 60_000;
const REPEATS_ARE_A_LOOP = 4;
const REPEATS_ARE_WORTH_A_NOTE = 3;

export interface ErrorNote {
  id: string;
  sessions: number;
  count: number;
  /** In this session, in a row. */
  repeats: number;
  /** What the note is about; null: nothing to say this time. */
  say: { solution?: { id: string; text: string }; ask?: boolean; loop?: boolean } | null;
}

/** What stays the same when the error comes again elsewhere; null when that says too little. */
export function errorPattern(line: string): string | null {
  const pattern = redactSecrets(line)
    .slice(0, 400)
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, "<url>")
    .replace(/(?:[A-Za-z]:|~|\.{1,2})?(?:[\\/][^\\/\s:"'`<>|()[\],;]+)+[\\/]?/g, "<path>")
    .replace(/\b[0-9a-f]{7,64}\b/gi, "<id>")
    .replace(/\d+/g, "#")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 200);
  const words = pattern.replace(/<(?:url|path|id)>/g, " ").match(/\p{L}{2,}/gu) ?? [];
  return words.length >= 3 || /[A-Z]+(?:_[A-Z]+){2,}/.test(pattern) ? pattern : null;
}

export async function errorId(pattern: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", utf8Encoder.encode(pattern.toLowerCase())));
  return `err_${Array.from(digest.slice(0, 6), (b) => b.toString(16).padStart(2, "0")).join("")}`;
}

/** The record that says how to get past it; a rule that replaced it counts in its place. */
function solutionOf(sql: SqlStorage, id: string): { id: string; content: string } | null {
  let memory = sql.exec<{ solution_id: string | null }>("SELECT solution_id FROM error_memory WHERE id = ?", id).toArray()[0]?.solution_id ?? null;
  for (let i = 0; memory && i < 8; i++) {
    const row = sql.exec<{ status: string; superseded_by: string | null; content: string }>("SELECT status, superseded_by, content FROM memory_items WHERE id = ?", memory).toArray()[0];
    if (row?.status === "active") return { id: memory, content: row.content };
    memory = row?.superseded_by ?? null;
  }
  return null;
}

export function noteError(sql: SqlStorage, input: { id: string; pattern: string; session_id: string; now: number }): ErrorNote {
  const { id, now } = input;
  sql.exec(
    "INSERT INTO error_memory (id, pattern, last_at) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET last_at = excluded.last_at",
    id,
    input.pattern,
    now
  );
  const mine = sql.exec<{ repeats: number; last_at: number; told: string }>("SELECT repeats, last_at, told FROM error_sessions WHERE error_id = ? AND session_id = ?", id, input.session_id).toArray()[0];
  const again = mine !== undefined && now - mine.last_at < REPEAT_WINDOW_MS;
  const repeats = again ? mine.repeats + 1 : 1;
  const rows = sql.exec<{ session_id: string; count: number }>("SELECT session_id, count FROM error_sessions WHERE error_id = ?", id).toArray();
  const sessions = new Set([...rows.map((r) => familyOf(r.session_id)), familyOf(input.session_id)]).size;
  const count = rows.reduce((n, r) => n + r.count, 0) + 1;

  const told = new Set((mine?.told ?? "").split(",").filter(Boolean));
  const once = (what: string, when: boolean): boolean => {
    if (!when || told.has(what)) return false;
    told.add(what);
    return true;
  };
  const known = solutionOf(sql, id);
  if (known && told.has(`solution:${known.id}`)) countUse(sql, { error_again: 1 }, now);
  const loop = once("loop", repeats >= REPEATS_ARE_A_LOOP);
  // A note read an hour ago is not read again; one that did not help is, when the error goes in circles.
  const solution = known !== null && (once(`solution:${known.id}`, true) || loop);
  const ask = !known && once("ask", sessions >= 2 || repeats >= REPEATS_ARE_WORTH_A_NOTE);
  sql.exec(
    `INSERT INTO error_sessions (error_id, session_id, count, repeats, told, last_at) VALUES (?1, ?2, 1, ?3, ?4, ?5)
     ON CONFLICT(error_id, session_id) DO UPDATE SET count = count + 1, repeats = ?3, told = ?4, last_at = ?5`,
    id,
    input.session_id,
    repeats,
    [...told].join(","),
    now
  );
  const say = solution || ask || loop ? { ...(solution ? { solution: { id: known!.id, text: known!.content } } : {}), ...(ask ? { ask } : {}), ...(loop ? { loop } : {}) } : null;
  return { id, sessions, count, repeats, say };
}

/** false: this error was never seen, so the record stays an ordinary one. */
export function solveError(sql: SqlStorage, id: string, memoryId: string): boolean {
  if (sql.exec("SELECT 1 FROM error_memory WHERE id = ?", id).toArray().length === 0) return false;
  sql.exec("UPDATE error_memory SET solution_id = ? WHERE id = ?", memoryId, id);
  countUse(sql, { error_solved: 1 }, Date.now());
  return true;
}

export const errorCutoff = (now: number): number => now - ERROR_DAYS * DAY_MS;
