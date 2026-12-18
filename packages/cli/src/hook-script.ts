// The Claude Code hook program `agent-brain init` writes to .claude/hooks/agent-brain-hook.mjs.
//
// Why a command hook and not `type: "http"` (verified 2026-12-17 in
// https://code.claude.com/docs/en/hooks):
// - SessionStart supports only `type: "command"` and `type: "mcp_tool"` hooks ("SessionStart"
//   section), so the old HTTP SessionStart hook never ran (#2, #37).
// - HTTP hook headers can interpolate only environment variables ("HTTP hook fields"); the
//   machine name and the git branch are not environment variables (#37).
// - When an HTTP hook cannot reach its URL it is a non-blocking error that Claude never sees
//   ("HTTP response handling"); this program instead returns additionalContext + systemMessage
//   saying coordination is off for that step, and always exits 0 so the edit goes ahead (#38).
// - Exec form (`command: "node"`, `args: [...]`) works on Windows, macOS and Linux, and
//   `${CLAUDE_PROJECT_DIR}` is substituted into args ("Exec form and shell form",
//   "Reference scripts by path").
//
// The program is plain Node (>= 18: global fetch, AbortSignal.timeout) with no dependencies.
// It must not contain the two-character sequence dollar + open brace (embedded in String.raw).

import { agentBrainWakeHook } from "./wake-script.js";

export const HOOK_SCRIPT_REL_PATH = ".claude/hooks/agent-brain-hook.mjs";

/** Per-event timeouts in seconds, written into .claude/settings.json (`timeout`, #38). */
export const HOOK_TIMEOUTS_SECONDS = {
  "session-start": 15,
  "subagent-start": 10,
  "pre-edit": 10,
  "pre-bash": 10,
  "post-tool": 10,
  stop: 10,
  "subagent-stop": 10,
  // SessionEnd hooks share a 1.5 s budget unless a hook sets its own timeout (raises it, max 60 s):
  // https://code.claude.com/docs/en/hooks#sessionend
  "session-end": 5
} as const;

export type AgentBrainHookEvent = keyof typeof HOOK_TIMEOUTS_SECONDS;

export const AGENT_BRAIN_HOOK_SCRIPT = String.raw`#!/usr/bin/env node
// AgentBrain Claude Code hook. Written by 'agent-brain init'; re-run init to update it.
// Usage (from .claude/settings.json): node .claude/hooks/agent-brain-hook.mjs <event>
// Always exits 0: when the brain is unreachable the step goes ahead with a visible warning.
import { execFileSync, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const EVENT = process.argv[2] || "";
// Network timeouts stay below the hook timeouts in settings.json so the warning can be printed.
const FETCH_TIMEOUT_MS = {
  "session-start": 12000,
  "subagent-start": 7000,
  "pre-edit": 7000,
  "post-tool": 7000,
  stop: 7000,
  "subagent-stop": 7000,
  "session-end": 3500
};
const EVENT_NAMES = {
  "session-start": "SessionStart",
  "subagent-start": "SubagentStart",
  "pre-edit": "PreToolUse",
  "pre-bash": "PreToolUse",
  "post-tool": "PostToolUse"
};
const MAX_TOOL_RESPONSE_CHARS = 65536;
const MAX_SNAPSHOT_FILES = 2000;

function readStdin() {
  return new Promise((resolve) => {
    let data = "";
    if (process.stdin.isTTY) return resolve("");
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (c) => (data += c));
    process.stdin.on("end", () => resolve(data));
    process.stdin.on("error", () => resolve(data));
  });
}

function print(obj) {
  process.stdout.write(JSON.stringify(obj));
}

// Session-start notes (missing env vars / MCP commands, code map refresh); added to every output.
let envNote = null;
function addNote(note) {
  if (!note) return;
  if (!envNote) {
    envNote = note;
    return;
  }
  envNote = {
    context: envNote.context + "\n\n" + note.context,
    short: [envNote.short, note.short].filter(Boolean).join("\n")
  };
}

function warn(reason) {
  const text =
    "[AgentBrain UYARI] Ortak beyne ulaşılamadı (" + reason + "); bu adımda koordinasyon (kilit, radar, uyarılar) devre dışı. " +
    "Paralel çalışan ajanlarla çakışmamak için dikkatli ilerle.";
  const name = EVENT_NAMES[EVENT];
  if (name) {
    print({
      systemMessage: envNote && envNote.short ? text + "\n" + envNote.short : text,
      hookSpecificOutput: { hookEventName: name, additionalContext: envNote ? text + "\n\n" + envNote.context : text }
    });
  } else {
    process.stderr.write(text + "\n");
  }
}

function git(args, cwd, keepWhitespace) {
  try {
    const out = execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      timeout: 3000,
      stdio: ["ignore", "pipe", "ignore"],
      windowsHide: true,
      maxBuffer: 16 * 1024 * 1024
    });
    // porcelain status lines start with a space (" M file"): never trim those
    return keepWhitespace ? out : out.trim();
  } catch {
    return "";
  }
}

function loadConfig(startDirs) {
  for (const start of startDirs) {
    if (!start) continue;
    let dir = path.resolve(start);
    for (;;) {
      const file = path.join(dir, ".agent-brain.json");
      if (fs.existsSync(file)) {
        try {
          const cfg = JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
          if (cfg && cfg.projectId && (process.env.AGENT_BRAIN_URL || cfg.workerUrl)) {
            return {
              projectId: String(cfg.projectId),
              workerUrl: String(process.env.AGENT_BRAIN_URL || cfg.workerUrl),
              dir,
              requiredEnv: Array.isArray(cfg.requiredEnv) ? cfg.requiredEnv : [],
              defaultBranch: typeof cfg.defaultBranch === "string" && cfg.defaultBranch ? cfg.defaultBranch : "main"
            };
          }
        } catch {
          return null;
        }
        return null;
      }
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }
  return null;
}

// --- Bash edit detection (#36) -------------------------------------------------------------
// PreToolUse(Bash) stores (mtime, size) of every file git reports as changed or untracked;
// PostToolUse(Bash) takes the same snapshot again. Files that appeared, disappeared (e.g. a
// 'git checkout -- file') or whose mtime/size moved are the files this command changed.
function snapshotDir() {
  return path.join(os.tmpdir(), "agent-brain-hook");
}
function snapshotFile(input) {
  const key = [input.session_id || "", input.agent_id || "", input.tool_use_id || ""].join("|");
  return path.join(snapshotDir(), crypto.createHash("sha1").update(key).digest("hex").slice(0, 24) + ".json");
}
function dirtySnapshot(repoRoot) {
  const raw = git(["-c", "core.quotepath=off", "status", "--porcelain=v1", "-z", "--untracked-files=all"], repoRoot, true);
  const files = {};
  if (!raw) return files;
  const parts = raw.split("\0");
  let count = 0;
  for (let i = 0; i < parts.length && count < MAX_SNAPSHOT_FILES; i++) {
    const entry = parts[i];
    if (!entry || entry.length < 4) continue;
    const status = entry.slice(0, 2);
    const rel = entry.slice(3);
    if (status[0] === "R" || status[0] === "C") i++; // the next NUL field is the source path
    let sig = "missing";
    try {
      const st = fs.statSync(path.join(repoRoot, rel));
      sig = st.mtimeMs + ":" + st.size;
    } catch {}
    files[rel] = sig;
    count++;
  }
  return files;
}
function changedSince(before, after) {
  const out = [];
  for (const [f, sig] of Object.entries(after)) if (before[f] !== sig) out.push(f);
  for (const f of Object.keys(before)) if (!(f in after)) out.push(f);
  return out;
}

// --- Missing environment check (session start) ---------------------------------------------
// Names come from .agent-brain.json "requiredEnv", from env references in .mcp.json that have
// no default (dollar-brace NAME brace), and stdio MCP commands that are not on PATH. A name
// counts as set when the process has it or a local .env / .env.local declares it. Only NAMES
// are ever read or printed: values never leave this machine.
const MAX_ENV_REPORT = 20;
const ENV_REF_RE = /\$\{([A-Za-z_][A-Za-z0-9_]*)(:-[^}]*)?\}/g;
const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
  } catch {
    return null;
  }
}
function envFileKeys(dir) {
  const keys = new Set();
  for (const name of [".env", ".env.local"]) {
    let text = "";
    try {
      text = fs.readFileSync(path.join(dir, name), "utf8");
    } catch {
      continue;
    }
    for (const line of text.split(/\r?\n/)) {
      const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
      if (m && m[2].trim() !== "" && m[2].trim() !== '""' && m[2].trim() !== "''") keys.add(m[1]);
    }
  }
  return keys;
}
function commandOnPath(cmd) {
  if (!cmd || typeof cmd !== "string") return true;
  if (/[\\/]/.test(cmd)) return fs.existsSync(cmd);
  const exts = process.platform === "win32" ? ["", ...(process.env.PATHEXT || ".EXE;.CMD;.BAT").split(";")] : [""];
  for (const d of (process.env.PATH || "").split(path.delimiter)) {
    if (!d) continue;
    for (const ext of exts) {
      try {
        if (fs.statSync(path.join(d, cmd + ext)).isFile()) return true;
      } catch {}
    }
  }
  return false;
}
function collectEnvRefs(value, out) {
  if (typeof value === "string") {
    for (const m of value.matchAll(ENV_REF_RE)) if (!m[2]) out.add(m[1]);
  } else if (Array.isArray(value)) {
    for (const v of value) collectEnvRefs(v, out);
  } else if (value && typeof value === "object") {
    for (const v of Object.values(value)) collectEnvRefs(v, out);
  }
}
function environmentNote(rootDir, requiredEnv) {
  if (!rootDir) return null;
  const needed = new Map(); // name -> reasons[]
  const add = (name, why) => {
    if (!ENV_NAME_RE.test(name)) return;
    if (!needed.has(name)) needed.set(name, []);
    if (why && !needed.get(name).includes(why)) needed.get(name).push(why);
  };
  for (const e of Array.isArray(requiredEnv) ? requiredEnv : []) {
    if (typeof e === "string") add(e, "");
    else if (e && typeof e.name === "string") add(e.name, typeof e.purpose === "string" ? e.purpose.slice(0, 200) : "");
  }
  const missingCmds = [];
  const mcp = readJson(path.join(rootDir, ".mcp.json"));
  const servers = mcp && mcp.mcpServers && typeof mcp.mcpServers === "object" ? mcp.mcpServers : {};
  for (const [server, def] of Object.entries(servers)) {
    if (!def || typeof def !== "object") continue;
    const refs = new Set();
    collectEnvRefs(def, refs);
    for (const r of refs) add(r, "MCP: " + server);
    const stdio = !def.type || def.type === "stdio";
    if (stdio && typeof def.command === "string" && !def.command.includes("$") && !commandOnPath(def.command)) {
      missingCmds.push(def.command + " (MCP: " + server + ")");
    }
  }
  const fileKeys = envFileKeys(rootDir);
  const missing = [];
  for (const [name, why] of needed) {
    if ((process.env[name] || "") !== "" || fileKeys.has(name)) continue;
    missing.push(why.length ? name + " (" + why.join(", ") + ")" : name);
  }
  if (!missing.length && !missingCmds.length) return null;
  const more = (list) =>
    list.length > MAX_ENV_REPORT ? list.slice(0, MAX_ENV_REPORT).join("; ") + "; +" + (list.length - MAX_ENV_REPORT) + " daha" : list.join("; ");
  const parts = [];
  if (missing.length) parts.push("eksik ortam değişkeni: " + more(missing));
  if (missingCmds.length) parts.push("bulunamayan komut: " + more(missingCmds));
  const where =
    process.env.CLAUDE_CODE_REMOTE === "true"
      ? "bulut ortamının ortam ayarlarına (environment variables) eklemesi"
      : "yerelde .env dosyasına ya da kabuk ortamına eklemesi";
  const context =
    "[AgentBrain ORTAM] Bu oturumda " + parts.join(" | ") + ". " +
    "Bunlara bağlı araçlar çalışmayabilir. Kullanıcıya hangilerinin eksik olduğunu ve " + where + " gerektiğini kısaca söyle " +
    "(eksik komutlar için kurulum gerekir). Değerleri sohbete yazmasını isteme; değerleri dosyaya, commit'e ya da beyne yazma.";
  return { context, short: "[AgentBrain] Eksik ortam ayarı: " + parts.join(" | ") };
}

// --- Code map freshness without CI (session start) ---------------------------------------
// The brain reports code_map_sha: the default-branch commit the code map matches. When this
// checkout is exactly the default-branch tip and the map is behind, 'agent-brain index
// --since-brain' runs detached in the background (only the files git says changed). Without
// the CLI the agent is told so it can tell the user. AGENT_BRAIN_AUTO_INDEX=0 turns this off.
const AUTO_INDEX_LOCK_MS = 15 * 60 * 1000;

function findCli(rootDir) {
  if (process.env.AGENT_BRAIN_CLI) return process.env.AGENT_BRAIN_CLI;
  const bin = path.join(rootDir, "node_modules", ".bin", process.platform === "win32" ? "agent-brain.cmd" : "agent-brain");
  if (fs.existsSync(bin)) return bin;
  return commandOnPath("agent-brain") ? "agent-brain" : "";
}

function codeMapNote(cfg, radar, cwd) {
  if (!radar || typeof radar !== "object" || !("code_map_sha" in radar)) return null; // older worker
  if (process.env.AGENT_BRAIN_AUTO_INDEX === "0") return null;
  const root = git(["rev-parse", "--show-toplevel"], cwd);
  const head = git(["rev-parse", "HEAD"], cwd);
  if (!root || !head) return null;
  const branch = cfg.defaultBranch || "main";
  const tip =
    git(["rev-parse", "--verify", "--quiet", "origin/" + branch + "^{commit}"], cwd) ||
    git(["rev-parse", "--verify", "--quiet", branch + "^{commit}"], cwd);
  if (!tip || tip !== head) return null; // only on the exact default-branch tip
  const since = typeof radar.code_map_sha === "string" ? radar.code_map_sha : "";
  if (since === head) return null;
  const range = (since ? since.slice(0, 8) : "hiç dizinlenmemiş") + " → " + head.slice(0, 8);
  const cli = findCli(root);
  if (!cli) {
    return {
      context:
        "[AgentBrain KOD HARİTASI] Kod haritası " + branch + " dalının gerisinde (" + range + ") ve bu oturumda agent-brain CLI yok. " +
        "Etki ve kod arama sonuçları eksik olabilir. Kullanıcıya kısaca söyle: CLI'nin kurulu olduğu bir makinede 'agent-brain index --since-brain' çalıştırılmalı " +
        "ya da bulut ortamının kurulum betiğine CLI eklenip AGENT_BRAIN_CLI ayarlanmalı.",
      short: ""
    };
  }
  const localDir = path.join(root, ".agent-brain-local");
  const lock = path.join(localDir, "auto-index.lock");
  try {
    if (Date.now() - fs.statSync(lock).mtimeMs < AUTO_INDEX_LOCK_MS) {
      return { context: "[AgentBrain KOD HARİTASI] Kod haritası (" + range + ") arka planda güncelleniyor.", short: "" };
    }
  } catch {}
  try {
    fs.mkdirSync(localDir, { recursive: true });
    fs.writeFileSync(lock, String(process.pid));
    const log = fs.openSync(path.join(localDir, "auto-index.log"), "a");
    const isJs = /\.[cm]?js$/.test(cli);
    const child = spawn(isJs ? process.execPath : cli, isJs ? [cli, "index", "--since-brain"] : ["index", "--since-brain"], {
      cwd: root,
      detached: true,
      stdio: ["ignore", log, log],
      windowsHide: true,
      shell: !isJs && process.platform === "win32"
    });
    child.on("error", () => {});
    child.unref();
  } catch {
    return null;
  }
  return {
    context:
      "[AgentBrain KOD HARİTASI] Kod haritası " + branch + " dalının gerisindeydi (" + range + "); arka planda 'agent-brain index --since-brain' başlatıldı " +
      "(kayıt: .agent-brain-local/auto-index.log). Birkaç dakika etki ve kod arama sonuçları eksik olabilir.",
    short: ""
  };
}

async function main() {
  const raw = await readStdin();
  let input = {};
  try {
    const parsed = JSON.parse(raw || "{}");
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) input = parsed;
  } catch {}
  const cwd = input.cwd || process.cwd();
  const projectDir = process.env.CLAUDE_PROJECT_DIR || "";

  if (EVENT === "pre-bash") {
    const repoRoot = git(["rev-parse", "--show-toplevel"], cwd);
    if (!repoRoot) return;
    try {
      fs.mkdirSync(snapshotDir(), { recursive: true });
      fs.writeFileSync(snapshotFile(input), JSON.stringify({ repo_root: repoRoot, files: dirtySnapshot(repoRoot) }));
    } catch {}
    return; // no output: the Bash call is not affected
  }

  if (!FETCH_TIMEOUT_MS[EVENT]) {
    process.stderr.write("agent-brain-hook: bilinmeyen olay '" + EVENT + "'\n");
    return;
  }
  const cfg = loadConfig([projectDir, cwd]);
  if (EVENT === "session-start") {
    try {
      addNote(environmentNote(cfg ? cfg.dir : projectDir || git(["rev-parse", "--show-toplevel"], cwd), cfg ? cfg.requiredEnv : []));
    } catch {}
  }
  if (!cfg) return warn(".agent-brain.json bulunamadı");
  const apiKey = process.env.BRAIN_API_KEY || "";
  if (!apiKey) return warn("BRAIN_API_KEY ortam değişkeni tanımlı değil");

  const body = { ...input };
  body.project_dir = projectDir || undefined;
  if (process.env.AGENT_BRAIN_TASK_ID && !body.task_id) body.task_id = process.env.AGENT_BRAIN_TASK_ID;
  if (EVENT !== "stop" && EVENT !== "session-end" && EVENT !== "subagent-stop") {
    const repoRoot = git(["rev-parse", "--show-toplevel"], cwd);
    if (repoRoot) body.repo_root = repoRoot;
  }
  if (EVENT === "session-start" || EVENT === "subagent-start") {
    body.machine_label = process.env.AGENT_BRAIN_MACHINE || os.hostname();
    // symbolic-ref also works before the first commit; a detached HEAD is sent as detached@<sha>
    const branch = git(["symbolic-ref", "--short", "-q", "HEAD"], cwd);
    const sha = branch ? "" : git(["rev-parse", "--short", "HEAD"], cwd);
    if (branch) body.branch = branch;
    else if (sha) body.branch = "detached@" + sha;
    // CLAUDE_CODE_REMOTE is "true" in Claude Code on the web (https://code.claude.com/docs/en/hooks)
    body.environment = process.env.CLAUDE_CODE_REMOTE === "true" ? "cloud" : "local";
  }
  // The brain never needs file contents; keep the request small.
  if (body.tool_input && typeof body.tool_input === "object") {
    const ti = { ...body.tool_input };
    for (const k of ["content", "new_string", "old_string", "edits", "new_source"]) delete ti[k];
    body.tool_input = ti;
  }
  if (body.tool_response !== undefined) {
    let s = typeof body.tool_response === "string" ? body.tool_response : JSON.stringify(body.tool_response);
    if (s && s.length > MAX_TOOL_RESPONSE_CHARS) s = s.slice(0, MAX_TOOL_RESPONSE_CHARS);
    body.tool_response = s;
  }
  if (EVENT === "post-tool" && input.tool_name === "Bash") {
    const file = snapshotFile(input);
    try {
      const before = JSON.parse(fs.readFileSync(file, "utf8"));
      fs.rmSync(file, { force: true });
      body.changed_files = changedSince(before.files || {}, dirtySnapshot(before.repo_root)).map((f) =>
        path.join(before.repo_root, f)
      );
      if (!body.repo_root) body.repo_root = before.repo_root;
    } catch {}
  }

  const url = cfg.workerUrl.replace(/\/+$/, "") + "/hooks/" + encodeURIComponent(cfg.projectId) + "/" + EVENT;
  let res;
  try {
    res = await fetch(url, {
      method: "POST",
      headers: {
        Authorization: "Bearer " + apiKey,
        "Content-Type": "application/json",
        ...(input.session_id ? { "X-Session-Id": String(input.session_id) } : {})
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS[EVENT])
    });
  } catch (err) {
    const msg = err && err.name === "TimeoutError" ? "zaman aşımı" : "bağlantı hatası";
    const hint = process.env.CLAUDE_CODE_REMOTE === "true" ? "; bulut ortamının ağ izin listesinde Worker alan adı olmalı" : "";
    return warn(msg + hint);
  }
  if (!res.ok) return warn("HTTP " + res.status);
  let json = null;
  try {
    json = await res.json();
  } catch {
    return warn("geçersiz yanıt");
  }
  if (EVENT === "session-start") {
    try {
      addNote(codeMapNote(cfg, json && json.radar, cwd));
    } catch {}
  }
  const name = EVENT_NAMES[EVENT];
  const hso = json && json.hookSpecificOutput;
  // Only fields from the Claude Code hook output schema are printed.
  const ok = name && hso && typeof hso === "object" && hso.hookEventName === name;
  if (envNote && name) {
    const base = ok && typeof hso.additionalContext === "string" ? hso.additionalContext : "";
    print({
      ...(envNote.short ? { systemMessage: envNote.short } : {}),
      hookSpecificOutput: {
        ...(ok ? hso : {}),
        hookEventName: name,
        additionalContext: base ? base + "\n\n" + envNote.context : envNote.context
      }
    });
  } else if (ok) {
    print({ hookSpecificOutput: hso });
  }
}

main().catch((err) => warn("beklenmeyen hata: " + (err && err.message ? err.message : String(err))));
`;

/** One `type: "command"` hook entry that runs the script for `event`. */
export function agentBrainCommandHook(event: AgentBrainHookEvent): Record<string, unknown> {
  return {
    type: "command",
    command: "node",
    // eslint-disable-next-line no-template-curly-in-string
    args: ["${CLAUDE_PROJECT_DIR}/" + HOOK_SCRIPT_REL_PATH, event],
    timeout: HOOK_TIMEOUTS_SECONDS[event]
  };
}

/**
 * The hooks block of .claude/settings.json (#23 SessionEnd, #36 Bash/NotebookEdit/subagents,
 * #37 machine/branch, #38 timeouts). Event names and matcher syntax per
 * https://code.claude.com/docs/en/hooks ("Hook events", "Matcher patterns").
 */
export function agentBrainHooksConfig(): Record<string, unknown[]> {
  const group = (event: AgentBrainHookEvent, matcher?: string) => ({
    ...(matcher ? { matcher } : {}),
    hooks: [agentBrainCommandHook(event)]
  });
  return {
    SessionStart: [group("session-start")],
    SubagentStart: [group("subagent-start")],
    PreToolUse: [group("pre-edit", "Edit|MultiEdit|Write|NotebookEdit"), group("pre-bash", "Bash")],
    PostToolUse: [group("post-tool", "Edit|MultiEdit|Write|NotebookEdit|Bash")],
    // Two Stop hooks: the synchronous turn-end heartbeat, and the idle-session waker that keeps
    // polling in the background (asyncRewake; see wake-script.ts).
    Stop: [group("stop"), { hooks: [agentBrainWakeHook()] }],
    SubagentStop: [group("subagent-stop")],
    SessionEnd: [group("session-end")]
  };
}
