import { DAY_MS } from "./retention.js";

/**
 * How often each part of the brain did something for an agent: notes shown, tools called. Counts per
 * day, no text and no session. `trunkmates report` reads them: what is never used can go, and what is
 * shown without being acted on needs work.
 */

export const USAGE_DAYS = 90;
const NAME = /^[a-z0-9_:]{1,80}$/;

/** Labels the brain puts on its own lines. Agent text cannot carry them (agent-content.ts), so one found is ours. */
const LABELS: ReadonlyArray<readonly [tr: string, en: string, name: string]> = [
  ["AYNI DOSYA", "SAME FILE", "same_file"],
  ["BU DOSYANIN DERSLERİ", "LESSONS OF THIS FILE", "lessons"],
  ["BU İŞLE İLGİLİ KAYITLAR", "RELATED RECORDS", "related"],
  ["YİNELENEN HATA", "RECURRING ERROR", "error_asked"],
  ["BU HATANIN ÇÖZÜMÜ", "FIX FOR THIS ERROR", "error_solution"],
  ["AYNI HATA", "SAME ERROR", "error_loop"],
  ["YAYIN KİLİDİ", "DEPLOY LOCK", "deploy_held"],
  ["BU SORU SORULDU", "ALREADY ASKED", "asked_before"],
  ["FARKLI CEVAP", "DIFFERENT ANSWER", "answers_differ"],
  ["KİLİTLİ", "EDIT HELD", "edit_held"],
  ["GELEN SORU", "QUESTION FOR YOU", "message"],
  ["BİLGİ (", "FYI (", "message"],
  ["SORU YANITI", "ANSWER TO YOUR QUESTION", "answer"],
  ["BAĞIŞIKLIK UYARISI", "KNOWN DEAD END", "dead_end"],
  ["SÖZLEŞME GÜNCELLENDİ", "CONTRACT UPDATED", "contract"],
  ["ANA GÖREV", "MAIN GOAL", "goal"]
];

/** The notes in what a hook answer is about to show, by name. */
export function notesIn(answer: unknown): Record<string, number> {
  const found: Record<string, number> = {};
  const a = answer as { held?: unknown; hookSpecificOutput?: { additionalContext?: unknown; permissionDecisionReason?: unknown } } | null;
  // The reason of a refusal repeats the context; a held deploy is words for the hook script to say.
  const text = a?.hookSpecificOutput?.permissionDecisionReason ?? a?.hookSpecificOutput?.additionalContext ?? a?.held;
  if (typeof text !== "string") return found;
  for (const [tr, en, name] of LABELS) {
    const n = text.split(`[${tr}`).length + text.split(`[${en}`).length - 2;
    if (n > 0) found[`note:${name}`] = (found[`note:${name}`] ?? 0) + n;
  }
  return found;
}

const day = (at: number): string => new Date(at).toISOString().slice(0, 10);

export function countUse(sql: SqlStorage, uses: Record<string, number>, now: number): void {
  for (const [name, n] of Object.entries(uses).slice(0, 50)) {
    if (!NAME.test(name) || !Number.isInteger(n) || n <= 0) continue;
    sql.exec(
      "INSERT INTO usage_counts (day, name, count) VALUES (?, ?, ?) ON CONFLICT(day, name) DO UPDATE SET count = count + excluded.count",
      day(now),
      name,
      n
    );
  }
}

export interface UsageReport {
  since: string;
  /** The first day anything was counted; a shorter history than asked for is not a quiet week. */
  counted_since: string | null;
  uses: Record<string, number>;
  sessions: number;
  landings: number;
  memories_saved: number;
  memories_retired: number;
}

export function usageReport(sql: SqlStorage, days: number, now: number): UsageReport {
  const since = day(now - (days - 1) * DAY_MS);
  const from = Date.parse(since);
  const n = (query: string): number => Number(sql.exec<{ n: number }>(query, from).one().n);
  return {
    since,
    counted_since: sql.exec<{ d: string | null }>("SELECT MIN(day) AS d FROM usage_counts").one().d,
    uses: Object.fromEntries(
      sql
        .exec<{ name: string; n: number }>("SELECT name, SUM(count) AS n FROM usage_counts WHERE day >= ? GROUP BY name ORDER BY n DESC", since)
        .toArray()
        .map((r) => [r.name, r.n])
    ),
    sessions: n("SELECT COUNT(*) AS n FROM sessions WHERE last_heartbeat >= ? AND instr(session_id, '~') = 0"),
    landings: n("SELECT COUNT(*) AS n FROM landed_commits WHERE created_at >= ?"),
    memories_saved: n("SELECT COUNT(*) AS n FROM memory_items WHERE created_at >= ? AND COALESCE(created_by, '') <> 'migrate-memory'"),
    memories_retired: n("SELECT COUNT(*) AS n FROM memory_items WHERE status = 'superseded' AND reviewed_at >= ?")
  };
}

export const usageCutoff = (now: number): string => day(now - USAGE_DAYS * DAY_MS);
