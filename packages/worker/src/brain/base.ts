import { DurableObject } from "cloudflare:workers";
import {
  type AgentBrainConfig,
  type Lang,
  type WsMessage,
  AgentBrainConfigSchema,
  asLang,
  DEFAULT_ALARM_INTERVAL_MS,
  DEFAULT_LANDING_TOKEN_TTL_SECONDS,
  DEFAULT_LEASE_TTL_SECONDS,
  redactSecrets
} from "@agent-brain/shared";
import { BRAIN_SQLITE_SCHEMA } from "../db/schema.js";
import { runSchemaMigrations } from "./migrations.js";
import type { Env } from "../env.js";
import { inLanguage } from "../language.js";
import {
  type WsAttachment
} from "./codec.js";

export class BrainBase extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => this.createSchema());
  }

  /** The project was deleted and this object has not started again yet: there are no tables. */
  protected wiped = false;

  private createSchema(): void {
    this.ctx.storage.sql.exec(BRAIN_SQLITE_SCHEMA);
    // Numbered, recorded, idempotent migrations (#48); see ./migrations.ts.
    const { schema_version } = runSchemaMigrations(this.ctx.storage);
    if (this.getMeta("schema_version") !== String(schema_version)) {
      this.setMeta("schema_version", String(schema_version));
    }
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

  /** The last thing that went wrong inside the brain, for `doctor` and the dashboard. Never throws. */
  rememberError(where: string, message: string): void {
    try {
      const now = Date.now();
      const old = JSON.parse(this.getMeta("last_error") ?? "null") as { where?: string; at?: number } | null;
      // One write per place and ten minutes: a fault that repeats at every step must not cost a write each time.
      if (old && old.where === where && now - (old.at ?? 0) < 600_000) return;
      this.setMeta("last_error", JSON.stringify({ where, message: redactSecrets(message).slice(0, 300), at: now }), now);
    } catch {
      // over the write limit, or storage is gone: there is nowhere to note it
    }
  }

  protected ensureProjectId(projectId?: string): string {
    if (this.wiped) {
      this.wiped = false;
      this.createSchema();
    }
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

  /** The language of the project, or null when nobody chose one. */
  language(): Lang | null {
    return this.getStoredConfig()?.language ?? asLang(this.getMeta("language"));
  }

  /** Runs a method of this object in the language of the request that calls it (see ../language.ts, brainOf). */
  inLanguage(lang: Lang, method: string, args: unknown[]): unknown {
    const run = (this as unknown as Record<string, unknown>)[method];
    if (typeof run !== "function") throw new TypeError(`The brain does not implement the method "${method}".`);
    return inLanguage(lang, () => run.apply(this, args));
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
    // An alarm set for later (a retry in six hours) must not hold back the minute's cleanup.
    const at = Date.now() + DEFAULT_ALARM_INTERVAL_MS;
    const current = await this.ctx.storage.getAlarm();
    if (current === null || current > at) {
      await this.ctx.storage.setAlarm(at);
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
