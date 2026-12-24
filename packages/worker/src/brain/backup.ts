import { say } from "@agent-brain/shared";
import { rebuildLexicalIndexes } from "../memory/lexical.js";
import { BrainLanding } from "./landing.js";
import { enqueueVectorDeletions } from "../memory/vector-queue.js";
import { deleteVectorIds, makeCodeMapVectorId, makeVectorId } from "../memory/vector.js";

/**
 * Taking a project out of the brain and putting it back, going back in time, and deleting for good.
 * Every route here needs DASHBOARD_TOKEN: no agent can read everything at once or delete anything.
 *
 * Left out of an export: the code map (`trunkmates index --full` builds it again), search indexes and
 * queues, which are derived, and vectors, which the alarm embeds again after an import.
 */
const NOT_EXPORTED = /^(sqlite_|_cf_|code_|memory_fts|schema_migrations$|vector_deletions$|wake_outbox$|peer_notes$|lesson_notes$|test_records$|work_backups$|work_lines$|usage_counts$|pending_deploys$|asked_told$|error_sessions$)/;
const EXPORTED_META = new Set(["config_json", "retention_json", "latest_main_sha"]);
/** Pseudo table for patches kept in R2; exported after the real ones. */
const R2_TABLE = "~r2";
const PAGE_ROWS = 500;
const PAGE_BYTES = 2 * 1024 * 1024;
const VECTORS_PER_STEP = 2000;

export interface BackupRow {
  t: string;
  r: Record<string, unknown>;
}

/** One kind of record a person can delete: table, key column and what hangs on it. */
const RECORDS: Record<string, { table: string; key: string; also?: Array<[table: string, column: string]> }> = {
  memory: { table: "memory_items", key: "id" },
  task: { table: "tasks", key: "task_id", also: [["task_texts", "task_id"], ["patch_blobs", "task_id"], ["work_backups", "task_id"], ["work_lines", "task_id"], ["contract_subscribers", "task_id"]] },
  message: { table: "agent_messages", key: "id" },
  answer: { table: "asked", key: "id", also: [["asked_told", "asked_id"]] },
  "dead-end": { table: "dead_ends", key: "id", also: [["dead_end_seen", "dead_end_id"]] },
  contract: { table: "contracts", key: "contract_id", also: [["contract_subscribers", "contract_id"]] },
  extension: { table: "dynamic_extensions", key: "key" },
  event: { table: "events", key: "id" },
  session: { table: "sessions", key: "session_id", also: [["symbol_claims", "session_id"], ["session_files", "session_id"]] },
  "wake-target": { table: "wake_targets", key: "target_id" }
};
export const RECORD_KINDS = Object.keys(RECORDS);

const toBase64 = (buf: ArrayBuffer): string => {
  const bytes = new Uint8Array(buf);
  let bin = "";
  // In parts: a spread of a whole patch would exceed the argument limit.
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
};
const fromBase64 = (b64: string): Uint8Array<ArrayBuffer> => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
const isBlob = (v: unknown): v is { $b64: string } => typeof v === "object" && v !== null && typeof (v as { $b64?: unknown }).$b64 === "string";
/** `patches/<project>/<task>/<file>` under this project's own prefix, whatever project it came from. */
const ownPatchKey = (projectId: string, key: string): string | null => {
  const m = /^patches\/[^/]+\/(.+)$/.exec(key);
  return m && !m[1]!.split("/").includes("..") ? `patches/${projectId}/${m[1]}` : null;
};

export class BrainBackup extends BrainLanding {
  private exportedTables(): string[] {
    return this.ctx.storage.sql
      .exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
      .toArray()
      .map((r) => r.name)
      .filter((n) => !NOT_EXPORTED.test(n));
  }

  /** One page of everything worth keeping. `next_cursor: null` on the last one. */
  async exportPage(input: { projectId: string; cursor?: string }): Promise<{
    ok: true;
    project_id: string;
    schema_version: number;
    rows: BackupRow[];
    next_cursor: string | null;
  }> {
    const projectId = this.ensureProjectId(input.projectId);
    const sql = this.ctx.storage.sql;
    const tables = this.exportedTables();
    const [fromTable, fromRow] = (input.cursor ?? "").split(":");
    let at = fromTable === R2_TABLE ? tables.length : fromTable ? tables.indexOf(fromTable) : 0;
    if (at < 0) throw new Error(say("Geçersiz cursor", "Invalid cursor"));
    let after = Number(fromRow ?? 0) || 0;
    const rows: BackupRow[] = [];
    let bytes = 0;
    let next: string | null = null;
    outer: for (; at < tables.length; at++, after = 0) {
      const t = tables[at]!;
      for (;;) {
        const part = sql.exec<Record<string, SqlStorageValue>>(`SELECT rowid AS _rid, * FROM "${t}" WHERE rowid > ? ORDER BY rowid LIMIT 100`, after).toArray();
        for (const { _rid, ...raw } of part) {
          if (rows.length >= PAGE_ROWS || bytes >= PAGE_BYTES) {
            next = `${t}:${after}`;
            break outer;
          }
          after = Number(_rid);
          if (t === "project_meta" && !EXPORTED_META.has(String(raw.key))) continue;
          const r = Object.fromEntries(Object.entries(raw).map(([k, v]) => [k, v instanceof ArrayBuffer ? { $b64: toBase64(v) } : v]));
          rows.push({ t, r });
          bytes += JSON.stringify(r).length;
        }
        if (part.length < 100) break;
      }
    }
    if (next === null) {
      if (at > tables.length || fromTable !== R2_TABLE) after = 0;
      const refs = sql
        .exec<{ rid: number; ref: string }>("SELECT rowid AS rid, patch_ref AS ref FROM tasks WHERE patch_ref LIKE 'r2:%' AND rowid > ? ORDER BY rowid", after)
        .toArray();
      for (const { rid, ref } of refs) {
        if (rows.length >= PAGE_ROWS || bytes >= PAGE_BYTES) {
          next = `${R2_TABLE}:${after}`;
          break;
        }
        const key = ref.slice(3);
        const obj = await this.env.ARTIFACTS_BUCKET?.get(key);
        // A patch that is gone is said, not skipped: the file must not look complete when it is not.
        const b64 = obj ? toBase64(await obj.arrayBuffer()) : null;
        rows.push({ t: R2_TABLE, r: { key, data: b64 } });
        bytes += b64?.length ?? 0;
        after = Number(rid);
      }
    }
    return { ok: true, project_id: projectId, schema_version: Number(this.getMeta("schema_version") ?? 0), rows, next_cursor: next };
  }

  /**
   * Takes one page of an export. The first page is only accepted by a brain without memories or tasks
   * of its own: an import never mixes with, or writes over, what is there.
   */
  async importPage(input: { projectId: string; import_id: string; rows: BackupRow[]; done?: boolean }): Promise<
    { ok: true; imported: number; skipped: number } | { ok: false; code: "not_empty"; error: string }
  > {
    const projectId = this.ensureProjectId(input.projectId);
    const sql = this.ctx.storage.sql;
    if (this.getMeta("import_id") !== input.import_id) {
      const own = sql
        .exec<{ n: number }>("SELECT (SELECT COUNT(*) FROM memory_items) + (SELECT COUNT(*) FROM tasks WHERE auto_session = 0) AS n")
        .one().n;
      if (own > 0) {
        return { ok: false, code: "not_empty", error: say(
          `'${projectId}' beyninde ${own} hafıza ve görev kaydı var; yedek yalnız boş bir projeye alınır.`,
          `The brain of '${projectId}' holds ${own} memories and tasks; a backup goes only into an empty project.`
        ) };
      }
      this.setMeta("import_id", input.import_id);
    }
    const bucket = this.env.ARTIFACTS_BUCKET;
    const tables = new Set(this.exportedTables());
    const columns = new Map<string, Set<string>>();
    const columnsOf = (t: string) => {
      if (!columns.has(t)) columns.set(t, new Set(sql.exec<{ name: string }>(`SELECT name FROM pragma_table_info(?)`, t).toArray().map((c) => c.name)));
      return columns.get(t)!;
    };
    let imported = 0;
    let skipped = 0;
    for (const { t, r } of input.rows) {
      if (t === R2_TABLE) {
        const key = ownPatchKey(projectId, String(r.key));
        if (!key || typeof r.data !== "string") {
          skipped++;
          continue;
        }
        const data = fromBase64(r.data);
        if (bucket) await bucket.put(key, data, { httpMetadata: { contentType: "application/gzip" } });
        else {
          sql.exec(
            "INSERT OR REPLACE INTO patch_blobs (patch_key, task_id, encoding, payload, raw_bytes, created_at) VALUES (?, ?, 'gzip', ?, ?, ?)",
            key,
            key.split("/")[2] ?? "",
            data.buffer,
            data.byteLength,
            Date.now()
          );
        }
        imported++;
        continue;
      }
      if (!tables.has(t) || (t === "project_meta" && !EXPORTED_META.has(String(r.key)))) {
        skipped++;
        continue;
      }
      const row = { ...r };
      if (t === "tasks" && typeof row.patch_ref === "string" && row.patch_ref.startsWith("r2:")) {
        const key = ownPatchKey(projectId, row.patch_ref.slice(3));
        const ref = key ? `${bucket ? "r2" : "sqlite"}:${key}` : null;
        if (typeof row.handoff_snapshot_json === "string" && ref) row.handoff_snapshot_json = row.handoff_snapshot_json.replaceAll(row.patch_ref, ref);
        row.patch_ref = ref;
      }
      if (t === "memory_items") Object.assign(row, { vector_indexed: 0, vector_attempts: 0, vector_next_retry_at: 0, vector_error: null });
      // An older or newer brain may have other columns: what both know is taken.
      const cols = Object.keys(row).filter((c) => columnsOf(t).has(c));
      if (cols.length === 0) {
        skipped++;
        continue;
      }
      sql.exec(
        `INSERT OR REPLACE INTO "${t}" (${cols.map((c) => `"${c}"`).join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`,
        ...cols.map((c) => {
          const v = row[c];
          return isBlob(v) ? fromBase64(v.$b64).buffer : (v as SqlStorageValue);
        })
      );
      imported++;
    }
    if (input.done) {
      sql.exec("DELETE FROM project_meta WHERE key = 'import_id'");
      // REPLACE deletes without the triggers: an import that was run again leaves the old words behind.
      rebuildLexicalIndexes(sql);
      await this.ensureAlarmScheduled();
      await this.scheduleVectorWork();
      this.broadcastWs({ type: "STATE_CHANGED", reason: "project_imported", timestamp: Date.now() });
    }
    return { ok: true, imported, skipped };
  }

  /** Deletes one record for good, with what belongs only to it (texts, stored patch, vector). */
  async deleteRecord(input: { projectId: string; kind: string; id: string }): Promise<{ ok: true } | { ok: false; error: string }> {
    const projectId = this.ensureProjectId(input.projectId);
    const def = RECORDS[input.kind];
    if (!def) return { ok: false, error: say(
      `Bilinmeyen kayıt türü: '${input.kind}' (${RECORD_KINDS.join(", ")})`,
      `Unknown record kind: '${input.kind}' (${RECORD_KINDS.join(", ")})`
    ) };
    const sql = this.ctx.storage.sql;
    const row = sql.exec<Record<string, SqlStorageValue>>(`SELECT * FROM ${def.table} WHERE ${def.key} = ?`, input.id).toArray()[0];
    if (!row) return { ok: false, error: say(`Kayıt bulunamadı: ${input.kind} '${input.id}'`, `Record not found: ${input.kind} '${input.id}'`) };
    if (input.kind === "task") {
      // Every patch the task ever stored, not only the current one.
      const prefix = `patches/${projectId}/${input.id}/`;
      const listed = await this.env.ARTIFACTS_BUCKET?.list({ prefix });
      const keys = listed?.objects.map((o) => o.key) ?? [];
      if (keys.length > 0) await this.env.ARTIFACTS_BUCKET!.delete(keys);
    }
    for (const [table, column] of def.also ?? []) sql.exec(`DELETE FROM ${table} WHERE ${column} = ?`, input.id);
    sql.exec(`DELETE FROM ${def.table} WHERE ${def.key} = ?`, input.id);
    if (input.kind === "memory") {
      enqueueVectorDeletions(sql, [makeVectorId(projectId, input.id)], Date.now());
      await this.scheduleVectorWork();
    }
    this.broadcastWs({ type: "STATE_CHANGED", reason: "record_deleted", timestamp: Date.now() });
    return { ok: true };
  }

  /**
   * One bounded step of deleting the whole project; call again until `done`. Vectors first, because
   * their ids are computed from the rows; then the stored patches; the database last.
   */
  async deleteProjectStep(input: { projectId: string }): Promise<{ ok: true; done: boolean; vectors: number; files: number }> {
    const projectId = this.ensureProjectId(input.projectId);
    const sql = this.ctx.storage.sql;
    const nodes = sql.exec<{ id: string }>("SELECT node_id AS id FROM code_nodes LIMIT ?", VECTORS_PER_STEP).toArray().map((r) => r.id);
    const memories = nodes.length > 0 ? [] : sql.exec<{ id: string }>("SELECT id FROM memory_items LIMIT ?", VECTORS_PER_STEP).toArray().map((r) => r.id);
    const queued =
      nodes.length + memories.length > 0 ? [] : sql.exec<{ id: string }>("SELECT vector_id AS id FROM vector_deletions LIMIT ?", VECTORS_PER_STEP).toArray().map((r) => r.id);
    const ids = [...nodes.map((id) => makeCodeMapVectorId(projectId, id)), ...memories.map((id) => makeVectorId(projectId, id)), ...queued];
    if (ids.length > 0) {
      if (this.env.MEMORY_INDEX) {
        const res = await deleteVectorIds(this.env.MEMORY_INDEX, ids);
        if (!res.ok) throw new Error(say(`${res.error}; hiçbir kayıt silinmedi, yeniden deneyin.`, `${res.error}; nothing was deleted, try again.`));
      }
      for (const id of nodes) sql.exec("DELETE FROM code_nodes WHERE node_id = ?", id);
      for (const id of memories) sql.exec("DELETE FROM memory_items WHERE id = ?", id);
      for (const id of queued) sql.exec("DELETE FROM vector_deletions WHERE vector_id = ?", id);
      return { ok: true, done: false, vectors: ids.length, files: 0 };
    }
    const listed = await this.env.ARTIFACTS_BUCKET?.list({ prefix: `patches/${projectId}/`, limit: 1000 });
    if (listed && listed.objects.length > 0) {
      await this.env.ARTIFACTS_BUCKET!.delete(listed.objects.map((o) => o.key));
      return { ok: true, done: false, vectors: 0, files: listed.objects.length };
    }
    for (const ws of this.ctx.getWebSockets()) ws.close(1001, say("Proje silindi", "The project was deleted"));
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
    this.wiped = true;
    this.restartSoon("project deleted");
    return { ok: true, done: true, vectors: 0, files: 0 };
  }

  /**
   * Puts the whole database back to how it was at `at`, up to 30 days ago
   * (https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/#pitr-point-in-time-recovery-api).
   * `undo_bookmark` brings back the present state. Vectors and stored patches are not part of it.
   */
  async restoreTo(input: { projectId: string; at?: number; bookmark?: string }): Promise<{ ok: true; bookmark: string; undo_bookmark: string }> {
    this.ensureProjectId(input.projectId);
    const bookmark = input.bookmark ?? (await this.ctx.storage.getBookmarkForTime(input.at!));
    const undo = await this.ctx.storage.onNextSessionRestoreBookmark(bookmark);
    this.restartSoon(say("geri dönüş", "restore"));
    return { ok: true, bookmark, undo_bookmark: undo };
  }

  /** The object must start again: with its schema after a delete, from the bookmark after a restore. */
  private restartSoon(reason: string): void {
    setTimeout(() => this.ctx.abort(reason), 100);
  }
}
