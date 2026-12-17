import { DurableObject } from "cloudflare:workers";
import {
  type AgentBrainConfig,
  type WsMessage,
  AgentBrainConfigSchema,
  DEFAULT_ALARM_INTERVAL_MS,
  DEFAULT_LANDING_TOKEN_TTL_SECONDS,
  DEFAULT_LEASE_TTL_SECONDS
} from "@agent-brain/shared";
import { BRAIN_SQLITE_SCHEMA } from "../db/schema.js";
import type { Env } from "../env.js";
import {
  type WsAttachment
} from "./codec.js";

export class BrainBase extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      this.ctx.storage.sql.exec(BRAIN_SQLITE_SCHEMA);
      // Safe online migrations for existing live DO instances
      const ensureCol = (table: string, col: string, ddlType: string) => {
        const cols = this.ctx.storage.sql
          .exec<{ name: string }>(`PRAGMA table_info(${table})`)
          .toArray();
        if (!cols.some((c) => c.name === col)) {
          this.ctx.storage.sql.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${ddlType}`);
        }
      };
      ensureCol("tasks", "depends_on_json", "TEXT");
      ensureCol("memory_items", "related_files_json", "TEXT");
      ensureCol("memory_items", "staleness_status", "TEXT NOT NULL DEFAULT 'fresh'");
      ensureCol("memory_items", "stale_reason", "TEXT");
      ensureCol("contracts", "skeleton_landed", "INTEGER NOT NULL DEFAULT 0");
      ensureCol("contracts", "skeleton_sha", "TEXT");
      // Agent-written protocols/playbooks need human review before other agents see them.
      ensureCol("dynamic_extensions", "review_status", "TEXT NOT NULL DEFAULT 'pending'");
      // Vector index bookkeeping (#16): 0 = pending, 1 = indexed, 2 = skipped by the code-map
      // vector policy/budget (#17), 3 = not applicable (non-file node / superseded memory whose
      // vector is gone). Old rows default to 0, so the alarm re-upserts them once with the
      // `kind` metadata (#3 backward compatibility: legacy vectors had no indexed `kind`).
      for (const table of ["memory_items", "code_nodes"]) {
        ensureCol(table, "vector_indexed", "INTEGER NOT NULL DEFAULT 0");
        ensureCol(table, "vector_attempts", "INTEGER NOT NULL DEFAULT 0");
        ensureCol(table, "vector_next_retry_at", "INTEGER NOT NULL DEFAULT 0");
        ensureCol(table, "vector_error", "TEXT");
      }
      this.ctx.storage.sql.exec(
        "UPDATE code_nodes SET vector_indexed = 3 WHERE node_type != 'file' AND vector_indexed = 0"
      );
      this.ctx.storage.sql.exec(
        "CREATE INDEX IF NOT EXISTS idx_memory_vector_pending ON memory_items(vector_indexed, vector_next_retry_at)"
      );
      this.ctx.storage.sql.exec(
        "CREATE INDEX IF NOT EXISTS idx_code_nodes_vector_pending ON code_nodes(vector_indexed, vector_next_retry_at)"
      );
      // #48: memory_items(status) for search/staleness scans (here, after related_files_json exists)
      this.ctx.storage.sql.exec("CREATE INDEX IF NOT EXISTS idx_memory_items_status ON memory_items(status)");
      // Memory review / staleness bookkeeping (#39)
      ensureCol("memory_items", "reviewed_at", "INTEGER");
      ensureCol("memory_items", "review_note", "TEXT");
      ensureCol("memory_items", "created_by_task", "TEXT");
      // Contract ownership takeovers (#40)
      ensureCol("contracts", "takeover_log_json", "TEXT");
      // Dead-end resolution (#41)
      ensureCol("dead_ends", "resolution", "TEXT");
      ensureCol("dead_ends", "resolved_at", "INTEGER");
      ensureCol("dead_ends", "resolved_by", "TEXT");
      // kv_state is plain shared state, not instructions: it never waits for review.
      this.ctx.storage.sql.exec(
        "UPDATE dynamic_extensions SET review_status = 'approved' WHERE kind = 'kv_state' AND review_status = 'pending'"
      );
      // Last human-approved body of a protocol/playbook (#32): served to agents while a newer
      // revision waits for review. Backfill: rows approved before this column existed.
      ensureCol("dynamic_extensions", "approved_body", "TEXT");
      ensureCol("dynamic_extensions", "approved_at", "INTEGER");
      this.ctx.storage.sql.exec(
        "UPDATE dynamic_extensions SET approved_body = schema_or_body, approved_at = updated_at WHERE review_status = 'approved' AND approved_body IS NULL"
      );
    });
  }

  // ---------------------------------------------------------------------------
  // Project Meta & Configuration Helpers
  // ---------------------------------------------------------------------------

  protected getMeta(key: string): string | null {
    const rows = this.ctx.storage.sql
      .exec<{ value: string }>("SELECT value FROM project_meta WHERE key = ?", key)
      .toArray();
    return rows[0]?.value ?? null;
  }

  protected setMeta(key: string, value: string, now = Date.now()): void {
    this.ctx.storage.sql.exec(
      `INSERT INTO project_meta (key, value, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      key,
      value,
      now
    );
  }

  protected ensureProjectId(projectId?: string): string {
    const existing = this.getMeta("project_id");
    if (projectId && projectId !== existing) {
      this.setMeta("project_id", projectId);
      return projectId;
    }
    return existing ?? projectId ?? "default";
  }

  protected getStoredConfig(): AgentBrainConfig | null {
    const raw = this.getMeta("config_json");
    if (!raw) return null;
    try {
      return AgentBrainConfigSchema.parse(JSON.parse(raw));
    } catch {
      return null;
    }
  }

  protected getLeaseTtlMs(): number {
    const cfg = this.getStoredConfig();
    return (cfg?.leaseTtlSeconds ?? DEFAULT_LEASE_TTL_SECONDS) * 1000;
  }

  protected getLandingTokenTtlMs(): number {
    const cfg = this.getStoredConfig();
    return (cfg?.landingTokenTtlSeconds ?? DEFAULT_LANDING_TOKEN_TTL_SECONDS) * 1000;
  }

  protected async ensureAlarmScheduled(): Promise<void> {
    const current = await this.ctx.storage.getAlarm();
    if (current === null) {
      await this.ctx.storage.setAlarm(Date.now() + DEFAULT_ALARM_INTERVAL_MS);
    }
  }

  async configureProject(input: {
    projectId: string;
    config: AgentBrainConfig;
  }): Promise<{ ok: true; config: AgentBrainConfig }> {
    const parsed = AgentBrainConfigSchema.parse(input.config);
    this.ensureProjectId(input.projectId);
    this.setMeta("config_json", JSON.stringify(parsed));
    this.broadcastWs({
      type: "STATE_CHANGED",
      reason: "project_configured",
      timestamp: Date.now()
    });
    return { ok: true, config: parsed };
  }

  async getProjectConfig(projectId?: string): Promise<AgentBrainConfig | null> {
    if (projectId) this.ensureProjectId(projectId);
    return this.getStoredConfig();
  }

  // ---------------------------------------------------------------------------
  // 1. Sessions & Radar
  // ---------------------------------------------------------------------------

  protected broadcastWs(msg: WsMessage): void {
    const sockets = this.ctx.getWebSockets();
    if (sockets.length === 0) return;
    const serialized = JSON.stringify(msg);
    for (const ws of sockets) {
      const att = ws.deserializeAttachment() as WsAttachment | null;
      if (!att?.authenticated) continue;
      try {
        ws.send(serialized);
      } catch {
        // Closed/stale socket will be cleaned up by webSocketClose/webSocketError
      }
    }
  }
}
