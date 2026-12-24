import { type Lesson, excerpt, markShown, wasShown } from "./lessons.js";
import type { VectorQueryOutcome } from "../memory/vector.js";

/**
 * "The team already knows something about what was just asked."
 *
 * Agents hardly ever search the shared memory by themselves, so the records closest in meaning to the
 * message a person sends come up with it. Measured on 110 real messages against 3,900 records (bge-m3):
 * at this score 4 in 10 were of use for the task, 4 or 5 in 10 were about the same subject and 1 in 8
 * was neither, and 1 message in 5 got any. A little lower (0.66) a third were beside the point.
 * The search page's own order cannot tell: its best hit is always the best of what there is.
 */
export const PROMPT_SCORE = 0.68;
/** More would be skimmed over. */
export const PROMPT_RECORDS = 2;
/** The closest ones may be the session's own, or already shown. */
export const PROMPT_CANDIDATES = 10;
const PROMPT_CHARS = 1500;
const SAID_CHARS = 600;

/**
 * What is looked up: "yes, go on" says nothing without the end of what it answers. `redact` sees the
 * texts before they are cut: half a secret is not recognised as one.
 */
export function promptQuery(prompt: unknown, said: unknown, redact: (text: string) => string): string {
  const clean = (x: unknown) => (typeof x === "string" ? redact(x).replace(/\s+/g, " ").trim() : "");
  return [clean(prompt).slice(0, PROMPT_CHARS), clean(said).slice(-SAID_CHARS)].filter(Boolean).join("\n");
}

export function hasVectors(sql: SqlStorage): boolean {
  return sql.exec("SELECT 1 FROM memory_items WHERE status = 'active' AND vector_indexed = 1 LIMIT 1").toArray().length > 0;
}

type Row = { id: string; category: string; content: string; created_by: string | null; staleness_status: string; created_at: number };

/** The records among these matches that this session has neither written nor seen. */
export function recordsForPrompt(sql: SqlStorage, sessionId: string, matches: VectorQueryOutcome["matches"], now: number): Lesson[] {
  const out: Lesson[] = [];
  for (const m of matches) {
    if (out.length >= PROMPT_RECORDS || m.score < PROMPT_SCORE) break;
    const id = m.metadata?.memoryId;
    if (typeof id !== "string" || wasShown(sql, sessionId, id)) continue;
    const row = sql.exec<Row>("SELECT id, category, content, created_by, staleness_status, created_at FROM memory_items WHERE id = ? AND status = 'active'", id).toArray()[0];
    if (!row || row.created_by === sessionId) continue;
    markShown(sql, sessionId, id, now);
    out.push({ id, category: row.category, created_at: row.created_at, stale: row.staleness_status !== "fresh", ...excerpt(row.content, 0) });
  }
  return out;
}
