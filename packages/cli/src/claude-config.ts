// Claude Code proje ayarlarını (.mcp.json, .claude/settings.json) AgentBrain girdileriyle BİRLEŞTİREREK yazar.
// `agent-brain init` mevcut projede çalıştırıldığında kullanıcının MCP sunucuları, kancaları, eklentileri ve
// izinleri korunur; yalnız AgentBrain'e ait girdiler eklenir ya da güncellenir. Tekrar çalıştırmak aynı sonucu verir.

import fs from "node:fs";

export const AGENT_BRAIN_MCP_SERVER = "agent-brain";
export const AGENT_BRAIN_HOOK_ENDPOINTS = ["session-start", "pre-edit", "post-tool", "stop"] as const;

type JsonObject = Record<string, unknown>;

export class ExistingConfigError extends Error {
  constructor(public readonly filePath: string, reason: string) {
    super(
      `${filePath} okunamadı (${reason}). Dosyanın üzerine yazılmadı; düzeltip 'agent-brain init' komutunu yeniden çalıştırın.`
    );
    this.name = "ExistingConfigError";
  }
}

function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Dosya yoksa null döner. Varsa ve geçerli bir JSON nesnesi değilse ExistingConfigError fırlatır (üzerine yazılmasın). */
export function readExistingJsonObject(filePath: string): JsonObject | null {
  if (!fs.existsSync(filePath)) return null;
  const raw = fs.readFileSync(filePath, "utf8").replace(/^﻿/, "");
  if (!raw.trim()) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new ExistingConfigError(filePath, err instanceof Error ? err.message : String(err));
  }
  if (!isObject(parsed)) throw new ExistingConfigError(filePath, "kök değer bir JSON nesnesi değil");
  return parsed;
}

/** .mcp.json: diğer sunucular olduğu gibi kalır, yalnız "agent-brain" girdisi eklenir ya da güncellenir. */
export function mergeMcpJson(existing: JsonObject | null, agentBrainServer: JsonObject): JsonObject {
  const base: JsonObject = existing ? { ...existing } : {};
  if (base.mcpServers !== undefined && !isObject(base.mcpServers)) {
    throw new ExistingConfigError(".mcp.json", "mcpServers bir nesne değil");
  }
  const servers: JsonObject = isObject(base.mcpServers) ? { ...base.mcpServers } : {};
  servers[AGENT_BRAIN_MCP_SERVER] = agentBrainServer;
  base.mcpServers = servers;
  return base;
}

const AGENT_BRAIN_HOOK_URL = new RegExp(`/hooks/[^/]+/(${AGENT_BRAIN_HOOK_ENDPOINTS.join("|")})$`);

/** Daha önce `agent-brain init` tarafından eklenmiş bir HTTP kancası mı? (Worker URL'si değişmiş olsa da tanınır.) */
export function isAgentBrainHook(hook: unknown): boolean {
  if (!isObject(hook) || hook.type !== "http" || typeof hook.url !== "string") return false;
  if (!AGENT_BRAIN_HOOK_URL.test(hook.url)) return false;
  const headers = isObject(hook.headers) ? hook.headers : {};
  const allowed = Array.isArray(hook.allowedEnvVars) ? hook.allowedEnvVars : [];
  return String(headers.Authorization ?? "").includes("${BRAIN_API_KEY}") || allowed.includes("BRAIN_API_KEY");
}

function unionStrings(existing: unknown, added: string[]): string[] {
  const list = Array.isArray(existing) ? existing.filter((v): v is string => typeof v === "string") : [];
  for (const v of added) if (!list.includes(v)) list.push(v);
  return list;
}

/**
 * .claude/settings.json: kullanıcının bütün ayarları (eklentiler, izinler, kendi kancaları) korunur.
 * Her kanca olayında önceki AgentBrain kancaları çıkarılır, güncel AgentBrain grubu sona eklenir.
 */
export function mergeClaudeSettings(existing: JsonObject | null, agentBrain: JsonObject): JsonObject {
  const base: JsonObject = existing ? { ...existing } : {};

  base.allowedHttpHookUrls = unionStrings(base.allowedHttpHookUrls, (agentBrain.allowedHttpHookUrls as string[]) ?? []);
  base.httpHookAllowedEnvVars = unionStrings(
    base.httpHookAllowedEnvVars,
    (agentBrain.httpHookAllowedEnvVars as string[]) ?? []
  );

  if (base.hooks !== undefined && !isObject(base.hooks)) {
    throw new ExistingConfigError(".claude/settings.json", "hooks bir nesne değil");
  }
  const hooks: JsonObject = isObject(base.hooks) ? { ...base.hooks } : {};
  const ourHooks = isObject(agentBrain.hooks) ? agentBrain.hooks : {};

  for (const [event, ourGroups] of Object.entries(ourHooks)) {
    const current = hooks[event];
    if (current !== undefined && !Array.isArray(current)) {
      throw new ExistingConfigError(".claude/settings.json", `hooks.${event} bir dizi değil`);
    }
    const kept: unknown[] = [];
    for (const group of (current as unknown[] | undefined) ?? []) {
      if (!isObject(group) || !Array.isArray(group.hooks)) {
        kept.push(group);
        continue;
      }
      const remaining = group.hooks.filter((h) => !isAgentBrainHook(h));
      if (remaining.length === group.hooks.length) kept.push(group);
      else if (remaining.length > 0) kept.push({ ...group, hooks: remaining });
    }
    hooks[event] = [...kept, ...(Array.isArray(ourGroups) ? ourGroups : [])];
  }
  base.hooks = hooks;
  return base;
}
