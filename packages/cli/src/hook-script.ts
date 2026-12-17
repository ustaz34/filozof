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
import { execFileSync } from "node:child_process";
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

function warn(reason) {
  const text =
    "[AgentBrain UYARI] Ortak beyne ulaşılamadı (" + reason + "); bu adımda koordinasyon (kilit, radar, uyarılar) devre dışı. " +
    "Paralel çalışan ajanlarla çakışmamak için dikkatli ilerle.";
  const name = EVENT_NAMES[EVENT];
  if (name) {
    print({
      systemMessage: text,
      hookSpecificOutput: { hookEventName: name, additionalContext: text }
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
            return { projectId: String(cfg.projectId), workerUrl: String(process.env.AGENT_BRAIN_URL || cfg.workerUrl) };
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
  const name = EVENT_NAMES[EVENT];
  const hso = json && json.hookSpecificOutput;
  // Only fields from the Claude Code hook output schema are printed.
  if (name && hso && typeof hso === "object" && hso.hookEventName === name) {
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
    Stop: [group("stop")],
    SubagentStop: [group("subagent-stop")],
    SessionEnd: [group("session-end")]
  };
}
