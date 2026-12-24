import { say } from "@agent-brain/shared";
import { HttpError } from "../security/request-policy.js";

/**
 * Which files every test reads, packed by the CLI after a landing (packages/cli/src/affected.ts), so that
 * a machine without a full run of its own can still run only the affected tests. Stored as it came: the
 * CLI checks it when it reads it.
 */

/** A SQLite value may have 2 MB. A record of 3,000 test files packs to 0.7 MB. */
export const MAX_RECORD_CHARS = 1_900_000;
const KEEP = 6;

export interface TestRecordInput {
  key: string;
  full_at: number;
  payload: string;
  session_id: string;
}

export function readTestRecordInput(key: string, body: Record<string, unknown>): TestRecordInput {
  if (!/^[0-9a-f]{32}$/.test(key)) throw new HttpError(400, say("Geçersiz kayıt anahtarı.", "Invalid record key."), "invalid_key");
  const { full_at, payload, session_id } = body;
  if (typeof full_at !== "number" || !Number.isFinite(full_at) || typeof session_id !== "string" || typeof payload !== "string" || !/^[A-Za-z0-9+/]+=*$/.test(payload)) {
    throw new HttpError(400, say("full_at (sayı), session_id ve payload (base64) gerekir.", "full_at (a number), session_id and payload (base64) are required."), "invalid_record");
  }
  if (payload.length > MAX_RECORD_CHARS) throw new HttpError(413, say("Test kaydı çok büyük.", "The test record is too large."), "record_too_large");
  return { key, full_at, payload, session_id: session_id.slice(0, 200) };
}

/** False: the one that is kept comes from a later full run. */
export function putTestRecord(sql: SqlStorage, input: TestRecordInput, now: number): boolean {
  // A clock that is ahead must not keep everybody else's records out.
  const fullAt = Math.min(input.full_at, now);
  const kept = sql.exec<{ full_at: number }>("SELECT full_at FROM test_records WHERE key = ?", input.key).toArray()[0];
  if (kept && kept.full_at > fullAt) return false;
  sql.exec("INSERT OR REPLACE INTO test_records (key, payload, full_at, session_id, saved_at) VALUES (?, ?, ?, ?, ?)", input.key, input.payload, fullAt, input.session_id, now);
  sql.exec("DELETE FROM test_records WHERE key NOT IN (SELECT key FROM test_records ORDER BY saved_at DESC LIMIT ?)", KEEP);
  return true;
}

export const getTestRecord = (sql: SqlStorage, key: string): { payload: string; full_at: number } | null =>
  sql.exec<{ payload: string; full_at: number }>("SELECT payload, full_at FROM test_records WHERE key = ?", key).toArray()[0] ?? null;
