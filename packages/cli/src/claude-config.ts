// Claude Code proje ayarlarını (.mcp.json, .claude/settings.json) Trunkmates girdileriyle BİRLEŞTİREREK yazar.
// `trunkmates init` mevcut projede çalıştırıldığında kullanıcının MCP sunucuları, kancaları, eklentileri ve
// izinleri korunur; yalnız Trunkmates'e ait girdiler eklenir ya da güncellenir. Tekrar çalıştırmak aynı sonucu verir.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { type AgentBrainConfig, AgentBrainConfigSchema, type FlowConfig, type Lang, type LaneConfig, say } from "@agent-brain/shared";

export const AGENT_BRAIN_MCP_SERVER = "agent-brain";
/** Worker hook endpoints (/hooks/:projectId/<endpoint>); the old HTTP template used the first four. */
export const AGENT_BRAIN_HOOK_ENDPOINTS = [
  "session-start",
  "pre-edit",
  "post-tool",
  "stop",
  "stop-failure",
  "post-compact",
  "session-end",
  "subagent-start",
  "subagent-stop"
] as const;

type JsonObject = Record<string, unknown>;

export class ExistingConfigError extends Error {
  constructor(public readonly filePath: string, reason: string) {
    super(
      say(
        `${filePath} okunamadı (${reason}). Dosyanın üzerine yazılmadı; düzeltip 'trunkmates init' komutunu yeniden çalıştırın.`,
        `${filePath} could not be read (${reason}). The file was not overwritten; fix it and run 'trunkmates init' again.`
      )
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
  if (!isObject(parsed)) throw new ExistingConfigError(filePath, say("kök değer bir JSON nesnesi değil", "the top level is not a JSON object"));
  return parsed;
}

/** .mcp.json: diğer sunucular olduğu gibi kalır, yalnız "agent-brain" girdisi eklenir ya da güncellenir. */
export function mergeMcpJson(existing: JsonObject | null, agentBrainServer: JsonObject): JsonObject {
  const base: JsonObject = existing ? { ...existing } : {};
  if (base.mcpServers !== undefined && !isObject(base.mcpServers)) {
    throw new ExistingConfigError(".mcp.json", say("mcpServers bir nesne değil", "mcpServers is not an object"));
  }
  const servers: JsonObject = isObject(base.mcpServers) ? { ...base.mcpServers } : {};
  servers[AGENT_BRAIN_MCP_SERVER] = agentBrainServer;
  base.mcpServers = servers;
  return base;
}

const AGENT_BRAIN_HOOK_URL = new RegExp(`/hooks/[^/]+/(${AGENT_BRAIN_HOOK_ENDPOINTS.join("|")})$`);

/**
 * Daha önce `trunkmates init` tarafından eklenmiş bir kanca mı? Yeni komut kancası
 * (`node …/.claude/hooks/agent-brain-hook.mjs <olay>`, uyandırıcı `…/agent-brain-wake.mjs`) ya da eski HTTP kancası (Worker URL'si
 * değişmiş olsa da tanınır); ikisi de yeniden init'te çıkarılıp güncel grupla değiştirilir.
 */
export function isAgentBrainHook(hook: unknown): boolean {
  if (isObject(hook) && hook.type === "command") {
    const parts = [hook.command, ...(Array.isArray(hook.args) ? hook.args : [])].filter(
      (v): v is string => typeof v === "string"
    );
    return parts.some((p) => p.includes("agent-brain-hook.mjs") || p.includes("agent-brain-wake.mjs"));
  }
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
 * Her kanca olayında önceki Trunkmates kancaları çıkarılır, güncel Trunkmates grubu sona eklenir.
 */
export function mergeClaudeSettings(existing: JsonObject | null, agentBrain: JsonObject, opts: { openHttpHooks?: boolean } = {}): JsonObject {
  const base: JsonObject = existing ? { ...existing } : {};

  // These two are allow-lists: once the key exists, even empty, every HTTP hook it does not name is
  // blocked. They are written only when there is something to allow. An empty pair may be an older
  // init's mistake or a decision to block them all; only the user knows, so it goes on request only.
  for (const key of ["allowedHttpHookUrls", "httpHookAllowedEnvVars"] as const) {
    const ours = Array.isArray(agentBrain[key]) ? (agentBrain[key] as string[]) : [];
    if (ours.length > 0) base[key] = unionStrings(base[key], ours);
  }
  const emptyList = (v: unknown) => Array.isArray(v) && v.length === 0;
  if (opts.openHttpHooks && emptyList(base.allowedHttpHookUrls) && emptyList(base.httpHookAllowedEnvVars)) {
    delete base.allowedHttpHookUrls;
    delete base.httpHookAllowedEnvVars;
  }

  if (base.hooks !== undefined && !isObject(base.hooks)) {
    throw new ExistingConfigError(".claude/settings.json", say("hooks bir nesne değil", "hooks is not an object"));
  }
  const hooks: JsonObject = isObject(base.hooks) ? { ...base.hooks } : {};
  const ourHooks = isObject(agentBrain.hooks) ? agentBrain.hooks : {};

  for (const [event, ourGroups] of Object.entries(ourHooks)) {
    const current = hooks[event];
    if (current !== undefined && !Array.isArray(current)) {
      throw new ExistingConfigError(".claude/settings.json", say(`hooks.${event} bir dizi değil`, `hooks.${event} is not an array`));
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

/** The user's settings without any Trunkmates hook; groups and events that held only ours go with them. */
export function removeClaudeSettings(existing: JsonObject): JsonObject {
  if (!isObject(existing.hooks)) return existing;
  const hooks: JsonObject = {};
  for (const [event, groups] of Object.entries(existing.hooks)) {
    if (!Array.isArray(groups)) {
      hooks[event] = groups;
      continue;
    }
    const kept = groups.flatMap((g) => {
      if (!isObject(g) || !Array.isArray(g.hooks)) return [g];
      const rest = g.hooks.filter((h) => !isAgentBrainHook(h));
      return rest.length === g.hooks.length ? [g] : rest.length > 0 ? [{ ...g, hooks: rest }] : [];
    });
    if (kept.length > 0 || groups.length === 0) hooks[event] = kept;
  }
  const { hooks: _old, ...rest } = existing;
  return Object.keys(hooks).length > 0 ? { ...existing, hooks } : rest;
}

export function removeMcpJson(existing: JsonObject): JsonObject {
  if (!isObject(existing.mcpServers) || !(AGENT_BRAIN_MCP_SERVER in existing.mcpServers)) return existing;
  const { [AGENT_BRAIN_MCP_SERVER]: _ours, ...servers } = existing.mcpServers;
  const { mcpServers: _old, ...rest } = existing;
  return Object.keys(servers).length > 0 ? { ...existing, mcpServers: servers } : rest;
}

/** wrangler.jsonc without its r2_buckets block (and the comment above it): for an account without R2. */
export function withoutR2(jsonc: string): string {
  return jsonc.replace(/,\s*(?:\/\/[^\n]*\n\s*)*"r2_buckets"\s*:\s*\[[^\]]*\]/, "");
}

export interface AgentBrainConfigMergeInput {
  projectId: string;
  defaultBranch: string;
  workerUrl: string;
  detectedLanes: LaneConfig[];
  /** Replace the existing lanes with the detected ones (`init --redetect-lanes`). */
  redetectLanes?: boolean;
  /** Flows found by `detectProjectFlows`; used when the config has none (or with redetectFlows). */
  detectedFlows?: FlowConfig[];
  /** Replace the existing flows with the detected ones (`init --redetect-flows`). */
  redetectFlows?: boolean;
  /** What the hooks, the brain and the CLI speak in this project. */
  language?: Lang;
}

export interface AgentBrainConfigMergeResult {
  config: AgentBrainConfig;
  /** Detected lane ids the existing config lacks (NOT added: changing lanes changes locking; use --redetect-lanes). */
  suggestedLanes: string[];
  /** Existing lanes kept exactly as the user wrote them. */
  keptLanes: string[];
  /** Detected flow ids the existing flows lack (NOT added; use --redetect-flows). */
  suggestedFlows: string[];
  /** Detected flows written because the config had none (or --redetect-flows). */
  addedFlows: string[];
}

const DEFAULT_INIT_CONFIG = {
  hotAppendOnlyFiles: ["**/routes.ts", "**/i18n/*.json"],
  leaseTtlSeconds: 900,
  landingTokenTtlSeconds: 60,
  memoryPolicy: {
    managedRuleFiles: ["CLAUDE.md"],
    nudgeOnLocalMemoryWrite: true,
    autoInjectSessionRule: true
  }
};

/**
 * #19: `init` on a repo that already has .agent-brain.json keeps everything the user set (lanes,
 * flows, hotAppendOnlyFiles, TTLs, memoryPolicy, unknown keys) and only fills in what is missing.
 * Existing lanes are kept exactly (adding a lane changes which lock a file takes, so that is the
 * user's call: `init --redetect-lanes` replaces them); detected lanes they lack are only reported.
 */
export function mergeAgentBrainConfig(
  existing: JsonObject | null,
  input: AgentBrainConfigMergeInput
): AgentBrainConfigMergeResult {
  const base: JsonObject = { ...DEFAULT_INIT_CONFIG, ...(existing ?? {}) };
  base.projectId = input.projectId;
  base.defaultBranch = input.defaultBranch;
  base.workerUrl = input.workerUrl;
  if (input.language) base.language = input.language;

  const existingLanes = Array.isArray(existing?.lanes) ? (existing!.lanes as unknown[]) : [];
  const suggestedLanes: string[] = [];
  const keptLanes: string[] = [];
  if (input.redetectLanes || existingLanes.length === 0) {
    base.lanes = input.detectedLanes;
  } else {
    const ids = new Set<string>();
    for (const lane of existingLanes) {
      if (isObject(lane) && typeof lane.id === "string") {
        ids.add(lane.id);
        keptLanes.push(lane.id);
      }
    }
    suggestedLanes.push(...input.detectedLanes.filter((l) => !ids.has(l.id)).map((l) => l.id));
    base.lanes = existingLanes;
  }
  // Flows: hand-written flows are kept; detected ones fill an empty list (or replace on request).
  const existingFlows = Array.isArray(existing?.flows) ? (existing!.flows as unknown[]) : [];
  const detectedFlows = input.detectedFlows ?? [];
  const suggestedFlows: string[] = [];
  const addedFlows: string[] = [];
  if (detectedFlows.length > 0 && (input.redetectFlows || existingFlows.length === 0)) {
    base.flows = detectedFlows;
    addedFlows.push(...detectedFlows.map((f) => f.id));
  } else if (existingFlows.length > 0) {
    const ids = new Set(existingFlows.map((f) => (isObject(f) && typeof f.id === "string" ? f.id : "")));
    suggestedFlows.push(...detectedFlows.filter((f) => !ids.has(f.id)).map((f) => f.id));
  }
  const parsed = AgentBrainConfigSchema.safeParse(base);
  if (!parsed.success) {
    throw new ExistingConfigError(".agent-brain.json", parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "));
  }
  // Keep keys the schema does not know (zod strips them) so nothing the user wrote is lost.
  return { config: { ...base, ...parsed.data } as AgentBrainConfig, suggestedLanes, keptLanes, suggestedFlows, addedFlows };
}

/**
 * Claude Code's folder name for a project: the project root with every non [a-zA-Z0-9] UTF-16 unit
 * replaced by "-" (no lower-casing, leading "-" kept), NFC. Verified in Claude Code 2.1.351 cli.js:
 *   `function _b(A){return A.replace(/[^a-zA-Z0-9]/g,"-")}` and the auto-memory dir
 *   `join(CLAUDE_CODE_REMOTE_MEMORY_DIR ?? CLAUDE_CONFIG_DIR ?? ~/.claude, "projects", _b(gitRoot ?? projectRoot), "memory")`.
 * Tools that copy these folders between computers use the same rule.
 */
export function encodeClaudeProjectDir(projectRoot: string): string {
  return projectRoot.normalize("NFC").replace(/[^a-zA-Z0-9]/g, "-");
}

/** Claude config roots to search: CLAUDE_CODE_REMOTE_MEMORY_DIR, CLAUDE_CONFIG_DIR, extra dirs, ~/.claude (deduped). */
export function claudeConfigRoots(env: NodeJS.ProcessEnv = process.env, extra: string[] = []): string[] {
  const roots = [env.CLAUDE_CODE_REMOTE_MEMORY_DIR, env.CLAUDE_CONFIG_DIR, ...extra, path.join(os.homedir(), ".claude")]
    .filter((r): r is string => typeof r === "string" && r.trim() !== "")
    .map((r) => path.resolve(r));
  return Array.from(new Set(roots));
}

function sameFolder(a: string, b: string): boolean {
  try {
    return fs.realpathSync.native(a) === fs.realpathSync.native(b);
  } catch {
    return false; // the other spelling does not exist: a case-sensitive file system
  }
}

/** Existing Claude Code auto-memory folders of `projectRoot` under the given config roots. */
export function claudeProjectMemoryDirs(projectRoot: string, roots: string[]): string[] {
  const encoded = encodeClaudeProjectDir(path.resolve(projectRoot));
  const out: string[] = [];
  for (const root of roots) {
    const projectsDir = path.join(root, "projects");
    let entries: string[] = [];
    try {
      entries = fs.readdirSync(projectsDir);
    } catch {
      continue;
    }
    for (const entry of entries) {
      const dir = path.join(projectsDir, entry, "memory");
      // The same path may be typed in another case ("C--" vs "c--"): it is the same project exactly when
      // the file system says both names are one folder.
      const same = entry === encoded || (entry.toLowerCase() === encoded.toLowerCase() && sameFolder(path.join(projectsDir, entry), path.join(projectsDir, encoded)));
      if (same && fs.existsSync(dir)) out.push(dir);
    }
  }
  return out;
}

/** Every *.md under `target` (recursively; a file is returned as-is when it is .md). */
export function collectMarkdownFiles(target: string): string[] {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(target);
  } catch {
    return [];
  }
  if (stat.isFile()) return target.toLowerCase().endsWith(".md") ? [target] : [];
  if (!stat.isDirectory()) return [];
  const out: string[] = [];
  for (const entry of fs.readdirSync(target, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (entry.name === "node_modules" || entry.name === ".git") continue;
    out.push(...collectMarkdownFiles(path.join(target, entry.name)));
  }
  return out;
}

/**
 * Prepares a memory Markdown file for candidate extraction: drops a leading YAML frontmatter block
 * (`---` … `---`) and, in a MEMORY.md index, the lines that only link to another memory file
 * (`- [Title](file.md) — summary`): those files are imported themselves.
 */
export function prepareMemoryMarkdown(content: string, fileName: string): string {
  let text = content.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
  const fm = /^---\n[\s\S]*?\n---[ \t]*(?:\n|$)/.exec(text);
  if (fm) text = text.slice(fm[0].length);
  if (path.basename(fileName).toLowerCase() === "memory.md") {
    text = text
      .split("\n")
      .filter((line) => !/^\s*(?:[-*+]|\d+\.)\s+\[[^\]]*\]\([^)\s]+\.md(?:#[^)]*)?\)/i.test(line))
      .join("\n");
  }
  return text;
}

/** What a memory file says it is about (`description`, else `name` of its frontmatter), or "". */
export function memoryNoteTitle(content: string): string {
  const fm = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(content)?.[1] ?? "";
  for (const key of ["description", "name"]) {
    let value = new RegExp(`^${key}:[ \\t]*(.*)$`, "m").exec(fm)?.[1]?.trim() ?? "";
    if (/^".*"$/.test(value)) value = value.slice(1, -1).replace(/\\(["\\])/g, "$1");
    else if (/^'.*'$/.test(value)) value = value.slice(1, -1).replaceAll("''", "'");
    // A block scalar (`>`, `|`) has its text on the lines below; the name will do.
    if (value && !/^[>|][+-]?$/.test(value)) return value.length > 160 ? `${value.slice(0, 159).trimEnd()}…` : value;
  }
  return "";
}
