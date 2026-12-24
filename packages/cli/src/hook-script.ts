// The Claude Code hook program `trunkmates init` writes to .claude/hooks/agent-brain-hook.mjs.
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

import { HOOK_SCRIPT_VERSION } from "@agent-brain/shared";
import { SCRIPT_LANG } from "./script-lang.js";
import { agentBrainWakeHook } from "./wake-script.js";

export const HOOK_SCRIPT_REL_PATH = ".claude/hooks/agent-brain-hook.mjs";

/** Per-event timeouts in seconds, written into .claude/settings.json (`timeout`, #38). */
export const HOOK_TIMEOUTS_SECONDS = {
  "session-start": 15,
  "subagent-start": 10,
  "pre-edit": 10,
  // A heavy command may wait here for its turn (HEAVY_WAIT_MS in the script).
  "pre-bash": 110,
  "pre-ask": 10,
  "post-ask": 10,
  "post-tool": 10,
  "post-tool-failure": 10,
  // Typed text waits for this one; the script gives up long before (PROMPT_TIMEOUT_MS).
  prompt: 10,
  stop: 10,
  // The summary of a long session is tens of KB; Claude Code waits for this hook after a compaction.
  "post-compact": 20,
  "stop-failure": 10,
  "subagent-stop": 10,
  // SessionEnd hooks share a 1.5 s budget unless a hook sets its own timeout (raises it, max 60 s):
  // https://code.claude.com/docs/en/hooks#sessionend
  "session-end": 5
} as const;

export type AgentBrainHookEvent = keyof typeof HOOK_TIMEOUTS_SECONDS;

export const AGENT_BRAIN_HOOK_SCRIPT = String.raw`#!/usr/bin/env node
// Trunkmates Claude Code hook. Written by 'trunkmates init'; re-run init to update it.
// Usage (from .claude/settings.json): node .claude/hooks/agent-brain-hook.mjs <event>
// Always exits 0: when the brain is unreachable the step goes ahead with a visible warning.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

${SCRIPT_LANG}
const EVENT = process.argv[2] || "";
// 'git status' refreshes the index when it can, and the user's own commit then finds it locked.
process.env.GIT_OPTIONAL_LOCKS = "0";
// Network timeouts stay below the hook timeouts in settings.json so the warning can be printed.
const FETCH_TIMEOUT_MS = {
  "session-start": 12000,
  "subagent-start": 7000,
  "pre-edit": 7000,
  "pre-ask": 7000,
  "post-ask": 7000,
  "post-tool": 7000,
  "post-tool-failure": 7000,
  stop: 7000,
  "post-compact": 15000,
  "stop-failure": 7000,
  "subagent-stop": 7000,
  "session-end": 3500
};
const EVENT_NAMES = {
  "session-start": "SessionStart",
  "subagent-start": "SubagentStart",
  "pre-edit": "PreToolUse",
  "pre-bash": "PreToolUse",
  "pre-ask": "PreToolUse",
  "post-ask": "PostToolUse",
  "post-tool": "PostToolUse",
  "post-tool-failure": "PostToolUseFailure"
};
// A command that failed may have changed files before it did: the brain treats it as any other step.
const ACTION = EVENT === "post-tool-failure" ? "post-tool" : EVENT;
const SHELL_TOOLS = ["Bash", "PowerShell"];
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
    context: [envNote.context, note.context].filter(Boolean).join("\n\n"),
    short: [envNote.short, note.short].filter(Boolean).join("\n")
  };
}

// --- Steps whose output nobody sees ----------------------------------------------------------
// Claude Code shows nothing from Stop, PostCompact, StopFailure and SessionEnd hooks, so a failure
// there is written down and reported at the next session start. A compaction summary exists only in
// that one call: it is kept (readable by this user only) and sent again at the next step.
const RESENT = ["post-compact"];
const PENDING_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
let pendingPrefix = "";
function pendingDir() {
  return path.join(os.homedir(), ".agent-brain", "pending");
}
function setPendingProject(cfg) {
  pendingPrefix = crypto.createHash("sha1").update(cfg.workerUrl + "|" + cfg.projectId).digest("hex").slice(0, 12) + "-";
}
function writePrivate(name, value) {
  fs.mkdirSync(pendingDir(), { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(pendingDir(), pendingPrefix + name), JSON.stringify(value), { mode: 0o600 });
}
function readPending(name) {
  return readJson(path.join(pendingDir(), pendingPrefix + name));
}
function rememberFailure(reason, body) {
  if (!pendingPrefix) return;
  try {
    const old = readPending("failures.json") || { n: 0 };
    writePrivate("failures.json", { n: (old.n || 0) + 1, event: EVENT, reason, at: new Date().toISOString() });
    // One file per session: a newer summary replaces the unsent older one.
    if (body && RESENT.includes(EVENT)) writePrivate(unsentName(body.session_id), { action: EVENT, body, at: Date.now() });
  } catch {}
}
function unsentName(sessionId) {
  return "send-" + crypto.createHash("sha1").update(String(sessionId || "")).digest("hex").slice(0, 16) + ".json";
}
/** For the person at the keyboard, at most once an hour: a brain that is down is down at every step. */
function tellOnce(text) {
  const key = "told-" + crypto.createHash("sha1").update(text).digest("hex").slice(0, 12) + ".json";
  try {
    if (Date.now() - fs.statSync(path.join(pendingDir(), pendingPrefix + key)).mtimeMs < 60 * 60 * 1000) return;
  } catch {}
  try {
    writePrivate(key, {});
  } catch {}
  addNote({ context: "", short: text });
}
function failureNote() {
  const f = readPending("failures.json");
  if (!f) return null;
  fs.rmSync(path.join(pendingDir(), pendingPrefix + "failures.json"), { force: true });
  return {
    context:
      say(
        "[Trunkmates] Bu projede önceki " + f.n + " kanca adımı beyne ulaşmadı (son: " + f.event + ", " + f.reason + ", " + f.at + "). " +
      "O adımların kaydı eksik olabilir; saklanan sıkıştırma özetleri yeniden gönderiliyor.",
        "[Trunkmates] " + plural(f.n, "earlier hook step") + " in this project did not reach the brain (last: " + f.event + ", " + f.reason + ", " + f.at + "). Their records may be missing; the compaction summaries that were kept are being sent again."
      ),
    short: ""
  };
}
async function resendPending(send) {
  let names = [];
  try {
    names = fs.readdirSync(pendingDir()).filter((n) => n.startsWith(pendingPrefix + "send-"));
  } catch {}
  for (const name of names.slice(0, 3)) {
    const file = path.join(pendingDir(), name);
    try {
      const item = readJson(file);
      if (!item || Date.now() - fs.statSync(file).mtimeMs > PENDING_MAX_AGE_MS) {
        fs.rmSync(file, { force: true });
        continue;
      }
      // The brain keeps the newer text: say how old this one is, whatever this machine's clock shows.
      const res = await send(item.action, { ...item.body, age_ms: Date.now() - (item.at || fs.statSync(file).mtimeMs) }, 5000);
      // A 4xx will not get better by waiting (an older worker without this endpoint: 404 stays pending).
      if (res.ok || (res.status >= 400 && res.status < 500 && ![401, 403, 404, 408, 429].includes(res.status))) fs.rmSync(file, { force: true });
    } catch {
      return; // still unreachable
    }
  }
}

/** A session hears about a brain that is down at its start and once an hour, not at every step: hundreds of copies would fill it. */
function saidAlready(sessionId) {
  if (EVENT === "session-start" || EVENT === "subagent-start" || !sessionId) return false;
  const name = "down-" + crypto.createHash("sha1").update(String(sessionId)).digest("hex").slice(0, 16) + ".json";
  try {
    if (Date.now() - fs.statSync(path.join(pendingDir(), pendingPrefix + name)).mtimeMs < 60 * 60 * 1000) return true;
  } catch {}
  try {
    writePrivate(name, {});
  } catch {}
  return false;
}
function warn(reason, body) {
  const text =
    say(
      "[Trunkmates UYARI] Ortak beyne ulaşılamadı (" + reason + "); koordinasyon (kilit, radar, uyarılar) bu sürerken devre dışı. " +
    "Paralel çalışan ajanlarla çakışmamak için dikkatli ilerle. Sürerse saatte bir yeniden söylenir.",
      "[Trunkmates WARNING] The shared brain could not be reached (" + reason + "); coordination (locks, radar, warnings) is off while this lasts. Take care not to collide with agents working in parallel. If it goes on, you are told again once an hour."
    );
  const name = EVENT_NAMES[EVENT];
  if (name && saidAlready(body && (body.agent_id || body.session_id))) {
    if (envNote) print({ ...(envNote.short ? { systemMessage: envNote.short } : {}), hookSpecificOutput: { hookEventName: name, additionalContext: envNote.context || "" } });
  } else if (name) {
    print({
      systemMessage: envNote && envNote.short ? text + "\n" + envNote.short : text,
      hookSpecificOutput: { hookEventName: name, additionalContext: envNote ? text + "\n\n" + envNote.context : text }
    });
  } else {
    rememberFailure(reason, body);
    process.stderr.write(text + "\n");
  }
}

/** Nothing will change during this session: said once at its start, not at every edit. */
function notConnected(reason, body) {
  if (EVENT === "session-start" || EVENT === "subagent-start" || !EVENT_NAMES[EVENT]) return warn(reason, body);
}

/** Output of a git command; '' when it failed, or null with 'orNull' where the difference matters. */
function git(args, cwd, keepWhitespace, orNull) {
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
    return orNull ? null : "";
  }
}

// Files only this user can read. The system temp folder is shared: another user could plant or read them there.
function privateDir(name) {
  const dir = path.join(os.homedir(), ".agent-brain", name);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

// The key opens every project of the brain, and .agent-brain.json comes with the repository: a cloned
// repository must not be able to name the address the key is sent to. Where "trunkmates setup" ran,
// only the addresses in ~/.agent-brain/config.json (or AGENT_BRAIN_URL) count. A cloud session has no
// such file; its key was given to that one environment.
function untrustedReason(url) {
  let u;
  try {
    u = new URL(url);
  } catch {
    return say("workerUrl geçersiz", "workerUrl is not valid");
  }
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname);
  if (u.protocol !== "https:" && !(local && u.protocol === "http:")) return say(
    "workerUrl https değil; anahtar şifresiz gönderilmez",
    "workerUrl is not https; the key is not sent unencrypted"
  );
  if (process.env.AGENT_BRAIN_URL) return "";
  const own = readJson(path.join(os.homedir(), ".agent-brain", "config.json"));
  const fix = say(
    "Adres doğruysa kullanıcı bir kez şunu çalıştırsın: trunkmates trust " + u.origin,
    "If the address is right, the user should run this once: trunkmates trust " + u.origin
  );
  if (!own || typeof own.defaultWorkerUrl !== "string") {
    return process.env.CLAUDE_CODE_REMOTE === "true" ? "" : say(
      "bu bilgisayarda hangi beynin senin olduğu kayıtlı değil; anahtar gönderilmedi. " + fix,
      "this computer does not know which brain is yours; the key was not sent. " + fix
    );
  }
  const known = [own.defaultWorkerUrl, ...(Array.isArray(own.trustedWorkerUrls) ? own.trustedWorkerUrls : [])];
  const same = known.some((k) => {
    try {
      return new URL(k).origin === u.origin;
    } catch {
      return false;
    }
  });
  return same ? "" : say(
    "bu deponun workerUrl adresi (" + u.origin + ") senin beynin değil; anahtar gönderilmedi. " + fix,
    "the workerUrl of this repository (" + u.origin + ") is not your brain; the key was not sent. " + fix
  );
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

// --- Checkouts -----------------------------------------------------------------------------
/** The checkout 'cwd' is in: { root, gitDir, common }, or null. */
function checkout(cwd) {
  const [root, gitDir, common] = git(["rev-parse", "--path-format=absolute", "--show-toplevel", "--git-dir", "--git-common-dir"], cwd).split(/\r?\n/);
  return root && gitDir && common ? { root, gitDir, common } : null;
}
/** The checkout an edited file is in, when it is one of this repository's (a worktree, inside or outside the folder). */
function checkoutOfFile(file, cwd) {
  let dir = path.dirname(file);
  while (!fs.existsSync(dir) && path.dirname(dir) !== dir) dir = path.dirname(dir);
  const own = checkout(cwd);
  const its = checkout(dir);
  return its && (!own || path.relative(own.common, its.common) === "") ? its : own;
}
/** The path with links and short Windows names in its folders resolved, the way git names them. */
function trueName(file) {
  if (isRemotePath(file)) return file;
  let dir = path.dirname(file);
  while (!fs.existsSync(dir) && path.dirname(dir) !== dir) dir = path.dirname(dir);
  try {
    return path.join(fs.realpathSync.native(dir), path.relative(dir, file));
  } catch {
    return file;
  }
}
const slashes = (s) => {
  const t = s.replace(/[\\/]+/g, "/");
  return process.platform === "win32" ? t.replace(/(^|[\s"'=(])\/([a-z])\//gi, "$1$2:/").toLowerCase() : t;
};
/** Other checkouts of this repository that a command names ("git -C <path>", "cd <path> && …"). */
function namedCheckouts(own, command, cwd) {
  if (typeof command !== "string" || !command) return [];
  const all = path.basename(own.common) === ".git" ? [{ root: path.dirname(own.common), gitDir: own.common, common: own.common }] : [];
  try {
    for (const n of fs.readdirSync(path.join(own.common, "worktrees"))) {
      const gitDir = path.join(own.common, "worktrees", n);
      try {
        all.push({ root: path.dirname(fs.readFileSync(path.join(gitDir, "gitdir"), "utf8").trim()), gitDir, common: own.common });
      } catch {}
    }
  } catch {}
  const text = slashes(command);
  const escaped = (s) => s.replace(/[.*+?^$(){}|[\]\\]/g, "\\$&");
  const names = (root) => {
    const full = slashes(root);
    const end = "(?=$|[\\s\"'/;&|)])";
    return new RegExp(escaped(full) + end).test(text) || new RegExp("\\.\\./([^\\s\"']*/)?" + escaped(full.split("/").pop()) + end).test(text);
  };
  // The same folder under another name: /tmp is /private/tmp on a Mac, and a project may be opened through a link.
  let real;
  const reached = (root) => {
    real ??= (command.match(/"[^"]+"|'[^']+'|[^\s"'=;&|()<>]+/g) || [])
      .map((t) => t.replace(/^["']|["']$/g, ""))
      .filter((t) => /[\\/]/.test(t) && !isRemotePath(t))
      .slice(0, 40)
      .map((t) => trueName(path.join(path.resolve(cwd, t), "_")));
    return real.some((p) => isInside(p, root));
  };
  return all.filter((c) => path.relative(c.root, own.root) !== "" && fs.existsSync(c.root) && (names(c.root) || reached(c.root))).slice(0, 3);
}
/** A merge or rebase that stopped: the files it brought in look changed, but nobody here edited them. */
const midMerge = (gitDir) => ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "rebase-merge", "rebase-apply"].some((n) => fs.existsSync(path.join(gitDir, n)));
const headOf = (root) => git(["rev-parse", "--verify", "-q", "HEAD"], root);

/** What a command did in one checkout: files it edited, and files it put back. */
function commandEffects(b, defaultBranch) {
  const none = { changed: [], edited: [], restored: [] };
  const after = dirtySnapshot(b.root);
  if (!after) return none;
  const merging = midMerge(b.gitDir);
  if (merging && !b.merging) return none;
  const changed = changedSince(b.files || {}, after);
  const edited = changed.filter((f) => f in after);
  let restored = changed.filter((f) => !(f in after));
  const head = headOf(b.root);
  if (head && b.head && head !== b.head) {
    restored = []; // committed, or carried along by a checkout
    // Edited and committed by the same command. Commits it only fetched are older than the command.
    const raw = git(["-c", "core.quotepath=off", "log", "--no-merges", "--since=" + Math.floor(b.at / 1000), "--format=", "--name-only", "-z", b.head + ".." + head], b.root);
    for (const f of new Set(raw.split(/[\0\n]+/).filter(Boolean))) if (!(f in (b.files || {})) && !edited.includes(f)) edited.push(f);
  } else if (restored.length) {
    // An earlier commit of this branch may still hold work on the file.
    const open = new Set(git(["-c", "core.quotepath=off", "diff", "--name-only", "-z", "origin/" + defaultBranch + "...HEAD"], b.root).split("\0"));
    restored = restored.filter((f) => !open.has(f));
  }
  return { changed: [...new Set([...changed, ...edited])], edited, restored };
}

// --- Bash edit detection (#36) -------------------------------------------------------------
// PreToolUse(Bash) stores (mtime, size) of every file git reports as changed or untracked;
// PostToolUse(Bash) takes the same snapshot again. Files that appeared, disappeared (e.g. a
// 'git checkout -- file') or whose mtime/size moved are the files this command changed.
function snapshotFile(input) {
  // Every project of this user shares the temp dir, and ids may repeat or be missing across them.
  const key = [process.env.CLAUDE_PROJECT_DIR || "", input.session_id || "", input.agent_id || "", input.tool_use_id || ""].join("|");
  return path.join(privateDir("run"), crypto.createHash("sha1").update(key).digest("hex").slice(0, 24) + ".json");
}
/** null: git failed or timed out. That is not a clean tree; comparing with it would name wrong files. */
function dirtySnapshot(repoRoot) {
  const raw = git(["-c", "core.quotepath=off", "status", "--porcelain=v1", "-z", "--untracked-files=all"], repoRoot, true, true);
  if (raw === null) return null;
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

// --- What an edited file imports -----------------------------------------------------------
// The brain tells a session when a landing changes something its unfinished files use. Only module
// names and imported names are sent, never code.
const MAX_TOUCHED_FILES = 20;
const MAX_IMPORT_SOURCE = 1000000;
function importedNames(clause) {
  if (/\*/.test(clause)) return null;
  const names = [];
  const braces = /\{([^}]*)\}/.exec(clause);
  const head = (braces ? clause.slice(0, braces.index) : clause).replace(/^type\s+/, "").replace(/,/g, "").trim();
  if (head) names.push("default");
  for (const part of braces ? braces[1].split(",") : []) {
    const name = part.replace(/\/\/.*/g, "").trim().replace(/^type\s+/, "").split(/\s+as\s+/)[0].trim();
    if (name) names.push(name);
  }
  return names;
}
function fileImports(file) {
  const js = /\.([cm]?[jt]sx?|vue|svelte|astro)$/i.test(file);
  const py = /\.py$/i.test(file);
  if (!js && !py) return null;
  let text;
  try {
    if (fs.statSync(file).size > MAX_IMPORT_SOURCE) return null;
    text = fs.readFileSync(file, "utf8");
  } catch {
    return [];
  }
  const out = [];
  const add = (spec, names) => out.length < 200 && out.push([spec, names]);
  if (js) {
    for (const m of text.matchAll(/(?:^|[;\n])\s*(?:import|export)\s+((?:type\s+)?(?:[\w$]+\s*,?\s*)?(?:\{[^}]*\}|\*(?:\s*as\s+[\w$]+)?)?)\s*from\s*["']([^"'\n]+)["']/g)) add(m[2], importedNames(m[1]));
    for (const m of text.matchAll(/(?:^|[;\n])\s*import\s*["']([^"'\n]+)["']/g)) add(m[1], []);
    for (const m of text.matchAll(/\b(?:import|require)\s*\(\s*["']([^"'\n]+)["']/g)) add(m[1], null);
  } else {
    for (const m of text.matchAll(/^[ \t]*from[ \t]+([.\w]+)[ \t]+import[ \t]+(\([^)]*\)|[^\n#]+)/gm)) {
      const names = m[2].replace(/#.*/g, "").replace(/[()]/g, "").split(",").map((n) => n.trim().split(/\s+as\s+/)[0].trim()).filter(Boolean);
      add(m[1], names.includes("*") ? null : names);
      // "from pkg import module" names a file, too.
      for (const n of names) if (n !== "*") add(m[1] + (m[1].endsWith(".") ? "" : ".") + n, null);
    }
    for (const m of text.matchAll(/^[ \t]*import[ \t]+([^\n#]+)/gm)) for (const n of m[1].split(",")) add(n.trim().split(/\s+as\s+/)[0].trim(), null);
  }
  return out;
}
function touchedFiles(files) {
  return files.slice(0, MAX_TOUCHED_FILES).map((f) => ({ path: f, imports: fileImports(f) }));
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
    if ((process.env[name] || "") !== "") continue;
    // This program reads its own key from the environment only; a missing one has its own message.
    if (name === "BRAIN_API_KEY" || fileKeys.has(name)) continue;
    missing.push(why.length ? name + " (" + why.join(", ") + ")" : name);
  }
  if (!missing.length && !missingCmds.length) return null;
  const more = (list) =>
    list.length > MAX_ENV_REPORT ? say(
      list.slice(0, MAX_ENV_REPORT).join("; ") + "; +" + (list.length - MAX_ENV_REPORT) + " daha",
      list.slice(0, MAX_ENV_REPORT).join("; ") + "; +" + (list.length - MAX_ENV_REPORT) + " more"
    ) : list.join("; ");
  const parts = [];
  if (missing.length) parts.push(say("eksik ortam değişkeni: " + more(missing), "missing environment variables: " + more(missing)));
  if (missingCmds.length) parts.push(say("bulunamayan komut: " + more(missingCmds), "commands not found: " + more(missingCmds)));
  const where =
    process.env.CLAUDE_CODE_REMOTE === "true"
      ? say("bulut ortamının ortam ayarlarına (environment variables) eklemesi", "add them to the settings of the cloud environment (environment variables)")
      : say("yerelde .env dosyasına ya da kabuk ortamına eklemesi", "add them to the .env file or the shell environment on this machine");
  const context =
    say(
      "[Trunkmates ORTAM] Bu oturumda " + parts.join(" | ") + ". " +
    "Bunlara bağlı araçlar çalışmayabilir. Kullanıcıya hangilerinin eksik olduğunu ve " + where + " gerektiğini kısaca söyle " +
    "(eksik komutlar için kurulum gerekir). Değerleri sohbete yazmasını isteme; değerleri dosyaya, commit'e ya da beyne yazma.",
      "[Trunkmates ENVIRONMENT] In this session: " + parts.join(" | ") + ". Tools that depend on them may not work. Tell the user briefly what is missing and that they need to " + where + " (missing commands have to be installed). Do not ask for the values in the chat; do not write the values to a file, a commit or the brain."
    );
  return { context, short: say("[Trunkmates] Eksik ortam ayarı: " + parts.join(" | "), "[Trunkmates] Missing environment settings: " + parts.join(" | ")) };
}

// --- Code map freshness without CI (session start) ---------------------------------------
// The brain reports code_map_sha: the default-branch commit the code map matches. When this
// checkout is exactly the default-branch tip and the map is behind, 'trunkmates index
// --since-brain' runs detached in the background (only the files git says changed). Without
// the CLI the agent is told so it can tell the user. AGENT_BRAIN_AUTO_INDEX=0 turns this off.
const AUTO_INDEX_LOCK_MS = 15 * 60 * 1000;

function findCli(rootDir) {
  if (process.env.AGENT_BRAIN_CLI) return process.env.AGENT_BRAIN_CLI;
  const bin = path.join(rootDir, "node_modules", ".bin", process.platform === "win32" ? "agent-brain.cmd" : "agent-brain");
  if (fs.existsSync(bin)) return bin;
  return commandOnPath("agent-brain") ? "agent-brain" : "";
}

/** The brain knows who locked which symbol; what this edit says stays on this computer. */
function touchesLocked(ti, file, locked) {
  const edits = Array.isArray(ti.edits) ? ti.edits : [];
  const says = [ti.old_string, ti.new_string, ti.new_source, ti.content, ...edits.flatMap((e) => [e && e.old_string, e && e.new_string])];
  // A file written anew replaces what is in it.
  if (typeof ti.content === "string") {
    try {
      says.push(fs.readFileSync(file, "utf8"));
    } catch {} // a new file
  }
  const text = says.filter((x) => typeof x === "string").join("\n");
  return locked.find((l) => {
    const name = (String((l && l.symbol_name) || "").match(/[\p{L}\p{N}_$]+/gu) || []).pop();
    return name && new RegExp("(?<![\\p{L}\\p{N}_$])" + name.replace(/\$/g, "\\$&") + "(?![\\p{L}\\p{N}_$])", "u").test(text);
  });
}

/** Runs the CLI in the background; its output goes to 'log'. */
function runCli(cli, args, cwd, log, env) {
  const [file, argv, shell] = cliCommand(cli, args);
  // Detached, a shell has no console on Windows: what it starts opens a visible one and writes there
  // instead of into the log. So a node process is detached, and that one starts the shell hidden.
  const inner = "const [f, ...a] = process.argv.slice(1); require('node:child_process').spawnSync(f, a, { stdio: 'inherit', shell: true, windowsHide: true })";
  const child = spawn(shell ? process.execPath : file, shell ? ["-e", inner, file, ...argv] : argv, {
    cwd,
    detached: true,
    stdio: ["ignore", log, log],
    windowsHide: true,
    env: { ...process.env, ...env }
  });
  child.on("error", () => {});
  child.unref();
}
function cliCommand(cli, args) {
  const isJs = /\.[cm]?js$/.test(cli);
  // With a shell (needed for .cmd) node does not quote the command: a path with a space would be split.
  // A bare name stays unquoted: cmd resolves %~dp0 wrongly in a quoted command found through PATH.
  const viaShell = !isJs && process.platform === "win32";
  return [isJs ? process.execPath : viaShell && /[\\/]/.test(cli) ? '"' + cli + '"' : cli, isJs ? [cli, ...args] : args, viaShell];
}

// --- Backup of work that is not on origin ----------------------------------------------------
// Every work tree the session changed is noted; at the end of a turn (and every ten minutes of a
// long one) 'trunkmates backup-work' sends what origin does not have. The note goes away when
// everything there is pushed. AGENT_BRAIN_WORK_BACKUP=0 turns this off.
const WORK_BACKUP_EVERY_MS = 10 * 60 * 1000;
function workNotes(sessionId) {
  return privateDir(path.join("work", crypto.createHash("sha256").update(String(sessionId)).digest("hex").slice(0, 24)));
}
function noteWork(cfg, sessionId, root) {
  if (!sessionId || !root || process.env.AGENT_BRAIN_WORK_BACKUP === "0") return;
  try {
    // A session may step into another repository; its code is none of this brain's business.
    const own = checkout(cfg.dir);
    const its = checkout(root);
    if (!own || !its || path.relative(own.common, its.common) !== "") return;
    const file = path.join(workNotes(sessionId), crypto.createHash("sha256").update(path.resolve(root)).digest("hex").slice(0, 16) + ".json");
    fs.writeFileSync(file, JSON.stringify({ ...(readJson(file) || {}), root, session: String(sessionId), project: cfg.projectId, dirty_at: Date.now() }), { mode: 0o600 });
  } catch {}
}
/** A session that ended while the brain was away left its last change unsent: this one's run takes it along. */
function finishOthers(cfg, sessionId) {
  if (!sessionId || process.env.AGENT_BRAIN_WORK_BACKUP === "0") return;
  try {
    const base = path.join(os.homedir(), ".agent-brain", "work");
    const waits = (dir) =>
      fs.readdirSync(dir).some((n) => {
        const note = n.endsWith(".json") && readJson(path.join(dir, n));
        if (!note || !note.session || note.project !== cfg.projectId || Date.now() - note.dirty_at < 15 * 60 * 1000) return false;
        return note.dirty_at > Math.max(0, ...Object.values(note.places || {}).map((p) => p.at));
      });
    if (!fs.readdirSync(base).some((d) => /^[0-9a-f]{24}$/.test(d) && waits(path.join(base, d)))) return;
    const cli = findCli(cfg.dir);
    if (cli) runCli(cli, ["backup-work"], cfg.dir, fs.openSync(path.join(workNotes(sessionId), "last.log"), "w", 0o600), { AGENT_BRAIN_SESSION_ID: String(sessionId) });
  } catch {}
}
function backupWork(cfg, sessionId, longTurn) {
  if (!sessionId || process.env.AGENT_BRAIN_WORK_BACKUP === "0") return;
  try {
    const dir = path.join(os.homedir(), ".agent-brain", "work", crypto.createHash("sha256").update(String(sessionId)).digest("hex").slice(0, 24));
    if (!fs.existsSync(dir) || !fs.readdirSync(dir).some((n) => n.endsWith(".json"))) return;
    const started = path.join(dir, "started");
    let last = 0;
    try {
      last = fs.statSync(started).mtimeMs;
    } catch {
      if (longTurn) fs.writeFileSync(started, ""); // the first ten minutes begin now
      last = longTurn ? Date.now() : 0;
    }
    if (longTurn && Date.now() - last < WORK_BACKUP_EVERY_MS) return;
    const cli = findCli(cfg.dir);
    if (!cli) return;
    fs.writeFileSync(started, "");
    const log = fs.openSync(path.join(dir, "last.log"), "w", 0o600);
    runCli(cli, ["backup-work"], cfg.dir, log, { AGENT_BRAIN_SESSION_ID: String(sessionId) });
  } catch {}
}

/** Without the command, or with one older than this script, these stay undone and nothing else would say so. */
function cliNote(cfg, source) {
  if (source === "compact") return null;
  const cli = findCli(cfg.dir);
  if (cli) {
    const [file, argv, shell] = cliCommand(cli, ["--version"]);
    const res = spawnSync(file, argv, { cwd: cfg.dir, encoding: "utf8", timeout: 4000, windowsHide: true, shell });
    const m = /^\d+\.\d+\.\S+(?: \(hook (\d+)\))?\s*$/.exec(res.stdout || "");
    if (!m || Number(m[1] || 0) >= ${HOOK_SCRIPT_VERSION}) return null;
    return {
      context:
        say(
          "[Trunkmates KOMUTU ESKİ] Bu makinedeki trunkmates CLI, deponun kanca betiğinden eski: yeni özellikler (ör. gönderilmemiş kodun yedeği) burada çalışmayabilir. " +
        "Kullanıcıya bir kez kısaca söyle: Trunkmates kopyasında 'git pull' ve 'pnpm run install:local' çalıştırmalı; bulutta ortamın kurulum betiği yeniden koşmalı (ortam önbelleği yenilenmeli).",
          "[Trunkmates COMMAND OUT OF DATE] The trunkmates CLI on this machine is older than the repository's hook script: newer features (e.g. the backup of code that was never pushed) may not work here. Tell the user once, briefly: run 'git pull' and 'pnpm run install:local' in the Trunkmates copy; in the cloud, the setup script of the environment has to run again (refresh the environment cache)."
        ),
      short: ""
    };
  }
  return {
    context:
      say(
        "[Trunkmates KOMUTU YOK] Bu makinede trunkmates CLI yok. Origin'e gitmemiş kodun yedeği alınmaz (limit dolar ya da makine kapanırsa o kod burada kalır), " +
      "kod haritası yenilenmez, 'trunkmates land' ile iniş yapılamaz. Kullanıcıya bir kez kısaca söyle: CLI kurulmalı (bulutta ortamın kurulum betiğine eklenmeli) " +
      "ya da AGENT_BRAIN_CLI yolunu göstermeli. O zamana kadar uzun işte ara commit'leri kendi dalına push'la.",
        "[Trunkmates COMMAND MISSING] There is no trunkmates CLI on this machine. Code that never reached origin is not backed up (if a limit hits or the machine goes away, that code stays here), the code map is not refreshed, and 'trunkmates land' cannot be used. Tell the user once, briefly: install the CLI (in the cloud, add it to the setup script of the environment) or point AGENT_BRAIN_CLI to it. Until then, in long work push intermediate commits to your own branch."
      ),
    short: ""
  };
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
  const range = (since ? since.slice(0, 8) : say("hiç dizinlenmemiş", "never indexed")) + " → " + head.slice(0, 8);
  const cli = findCli(root);
  if (!cli) return { context: say(
    "[Trunkmates KOD HARİTASI] Kod haritası " + branch + " dalının gerisinde (" + range + "); etki ve kod arama sonuçları eksik olabilir.",
    "[Trunkmates CODE MAP] The code map is behind the " + branch + " branch (" + range + "); impact and code search results may be incomplete."
  ), short: "" };
  const localDir = path.join(root, ".agent-brain-local");
  // How the last background run ended: nobody saw it.
  const result = path.join(localDir, "auto-index.json");
  const last = readJson(result);
  const failed = last && last.ok === false ? say(
    " Önceki arka plan denemesi başarısız oldu: " + String(last.error || "").replace(/\s+/g, " ").slice(0, 300) + ". Yinelenirse kullanıcıya söyle.",
    " The earlier attempt in the background failed: " + String(last.error || "").replace(/\s+/g, " ").slice(0, 300) + ". Tell the user if it happens again."
  ) : "";
  const lock = path.join(localDir, "auto-index.lock");
  try {
    if (Date.now() - fs.statSync(lock).mtimeMs < AUTO_INDEX_LOCK_MS) {
      return { context: say(
        "[Trunkmates KOD HARİTASI] Kod haritası (" + range + ") arka planda güncelleniyor.",
        "[Trunkmates CODE MAP] The code map (" + range + ") is being updated in the background."
      ), short: "" };
    }
  } catch {}
  try {
    fs.mkdirSync(localDir, { recursive: true });
    fs.writeFileSync(lock, String(process.pid));
    fs.rmSync(result, { force: true });
    const logFile = path.join(localDir, "auto-index.log");
    const log = fs.openSync(logFile, fs.existsSync(logFile) && fs.statSync(logFile).size > 512 * 1024 ? "w" : "a");
    runCli(cli, ["index", "--since-brain"], root, log, { AGENT_BRAIN_AUTO_INDEX_RUN: "1" });
  } catch {
    return null;
  }
  return {
    context:
      say(
        "[Trunkmates KOD HARİTASI] Kod haritası " + branch + " dalının gerisindeydi (" + range + "); arka planda 'trunkmates index --since-brain' başlatıldı " +
      "(kayıt: .agent-brain-local/auto-index.log). Birkaç dakika etki ve kod arama sonuçları eksik olabilir." + failed,
        "[Trunkmates CODE MAP] The code map was behind the " + branch + " branch (" + range + "); 'trunkmates index --since-brain' was started in the background (log: .agent-brain-local/auto-index.log). For a few minutes impact and code search results may be incomplete." + failed
      ),
    short: ""
  };
}

// --- Deploys and migrations ------------------------------------------------------------------
// What a command puts live, by name: "edge:pay", "worker:api", "db". Only programs whose purpose is to
// reach the shared place count; a migration tool that may as well work on a local database does not.

/** The simple commands of a shell line as word lists. Quoted text stays one word, so a deploy that is only written about is none. */
function shellSteps(command) {
  const text = command.replace(/<<-?[ \t]*(['"]?)([\w.-]+)\1([^\n]*)\n(?:[\s\S]*?\n)??[ \t]*\2(?=\r?\n|$)/g, "$3").replace(/@(['"])\r?\n[\s\S]*?\n\1@/g, "''");
  const steps = [];
  let words = [];
  let word = null;
  let quote = "";
  const endWord = () => {
    if (word !== null) words.push(word);
    word = null;
  };
  const endStep = () => {
    endWord();
    if (words.length) steps.push(words);
    words = [];
  };
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quote) {
      if (c === quote) quote = "";
      else if (c === "\\" && quote === '"' && /["\\$]/.test(text[i + 1] || "")) word += text[++i];
      else word += c;
    } else if (c === "'" || c === '"') {
      quote = c;
      word = word === null ? "" : word;
    } else if ((c === "\\" || c === "\x60") && /[\r\n]/.test(text[i + 1] || "")) {
      i += text[i + 1] === "\r" ? 2 : 1; // the line goes on
    } else if (c === "\\" && /[ "'&;|()]/.test(text[i + 1] || "")) word = (word || "") + text[++i];
    else if (/[;&|\n()]/.test(c)) endStep();
    else if (c === "#" && word === null) while (i + 1 < text.length && text[i + 1] !== "\n") i++;
    else if (/\s/.test(c)) endWord();
    else word = (word || "") + c;
  }
  endStep();
  return steps;
}

/** Options of the deploy tools that take a value, and those that take none. */
const VALUED = "--project-ref --workdir --import-map --jobs -j --name --config -c --env -e --project --region --namespace -n --context --profile --app -a --db-url --cwd -f --filename --values --set --set-string --set-file --set-json --version --timeout --username --password --token --kube-token --kubeconfig --kube-context --set-env-vars --update-env-vars --set-secrets --update-secrets --source --image --runtime --trigger-topic --entry-point --memory --stage -s --var --compatibility-date --project-name --tag --message -m".split(" ");
const SWITCHES = "--no-verify-jwt --use-api --use-docker --debug --prune --install -i --wait --atomic --force --remote --local --linked --include-all --include-seed --include-roles --yes -y --prod -p --quiet -q --verbose --allow-unauthenticated --gen2 --minify --keep-vars --no-bundle --create-namespace --reuse-values --all --hotswap".split(" ");
/**
 * Words that are not an option or its value. 'unsure' holds the places of those that follow an option
 * we do not know: they may be its value, and a value may be a password.
 */
function plainWords(args) {
  const words = [];
  const unsure = new Set();
  let after = false;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--") after = false;
    else if (!args[i].startsWith("-")) {
      if (after) unsure.add(words.length);
      words.push(args[i]);
      after = false;
    } else if (VALUED.includes(args[i])) i++;
    else after = !args[i].includes("=") && !SWITCHES.includes(args[i]);
  }
  return { words, unsure };
}
const optionOf = (args, ...names) => {
  for (let i = 0; i < args.length; i++) {
    if (names.includes(args[i])) return args[i + 1] || "";
    for (const n of names) if (args[i].startsWith(n + "=")) return args[i].slice(n.length + 1);
  }
  return "";
};
/** '?': does not look like a name, or is only known when the command runs. It locks all of them, and is not a deploy of all of them ('*'). */
const named = (kind, name) => kind + ":" + (name && name.length <= 63 && /^[\p{L}\p{N}_]+([-. ]+[\p{L}\p{N}_]+)*$/u.test(name) ? name : "?");
/** A network or device path. Opening one can hand this user's login to the server it names. */
const isRemotePath = (p) => /^[\\/]{2}/.test(p);
const isInside = (p, root) => {
  const r = path.relative(root, p);
  return r === "" || (!path.isAbsolute(r) && r.split(/[\\/]/)[0] !== "..");
};

function workerName(dir, args) {
  const env = optionOf(args, "--env", "-e");
  const given = optionOf(args, "--name");
  let name = given;
  const config = optionOf(args, "--config", "-c");
  for (const f of config ? [config] : ["wrangler.jsonc", "wrangler.json", "wrangler.toml"]) {
    if (name) break;
    try {
      const file = path.resolve(dir, f);
      // Only a plain file of this checkout: the command has not been allowed yet.
      if (config && !isInside(file, dir) && (isRemotePath(file) || !isInside(file, (checkout(dir) || { root: dir }).root))) return "worker:?";
      const st = fs.statSync(file);
      if (!st.isFile() || st.size > 1024 * 1024) continue;
      const text = fs.readFileSync(file, "utf8");
      const m = /\.toml$/.test(f) ? /^\s*name\s*=\s*["']([^"']+)/m.exec(text) : /"name"\s*:\s*"([^"]+)"/.exec(text);
      if (m) name = m[1];
    } catch {}
  }
  const worker = named("worker", name || path.basename(dir));
  return !env || worker.endsWith("?") ? worker : named("worker", worker.slice(7) + "-" + env);
}

/** What one simple command deploys, or null. */
function deployOf(words, dir) {
  let w = [...words];
  const drop = (n) => (w = w.slice(n));
  for (;;) {
    if (/^[A-Za-z_]\w*=/.test(w[0] || "") || ["env", "sudo", "time", "then", "do", "else", "!", "{", "exec", "corepack", "command", "nohup"].includes(w[0])) drop(1);
    else if (w[0] === "timeout") drop(2);
    else break;
  }
  const program = (s) => (s || "").split(/[\\/]/).pop().replace(/\.(cmd|exe|ps1)$/i, "").replace(/(.)@[^@]*$/, "$1").toLowerCase();
  let name = program(w[0]);
  if (["npx", "bunx", "pnpx"].includes(name)) {
    drop(1);
    while (w[0] && w[0].startsWith("-")) drop(["-p", "--package"].includes(w[0]) ? 2 : 1);
    name = program(w[0]);
  } else if (["npm", "pnpm", "yarn", "bun"].includes(name)) {
    drop(1);
    while (w[0] && w[0].startsWith("-")) drop(["-C", "--dir", "--filter", "-F", "--prefix", "-w", "--workspace", "--cwd"].includes(w[0]) ? 2 : 1);
    if (["exec", "dlx", "x"].includes(w[0])) {
      drop(1);
      while (w[0] && w[0].startsWith("-")) drop(1);
      name = program(w[0]);
    } else if (w[0] === "publish") return w.includes("--dry-run") ? null : { resource: "package:" + path.basename(dir) };
    else {
      if (["run", "run-script"].includes(w[0])) drop(1);
      const script = w[0] || "";
      if (!/(^|[:._-])(deploy|release)($|[:._-])/i.test(script) || /dry|check|verify|test|preview|status/i.test(script)) {
        name = program(script); // "pnpm wrangler deploy"
      } else {
        if (w.some((a) => /^--(dry(-run)?|help)$/.test(a))) return null;
        // Only a word that can be a target: the value of an option may be a password.
        const target = w[1] === "--" ? w[2] : w[1];
        return { resource: "script:" + (/^[\w:.-]{1,80}$/.test(script) ? script : "?") + (target && target.length <= 40 && /^[a-z][a-z0-9]*([-_.][a-z0-9]+)*$/.test(target) ? " " + target : "") };
      }
    }
  }
  const a = w.slice(1);
  if (a.some((x) => /^(--dry-run(=.*)?|--dry|--help|-h|--version)$/.test(x))) return null;
  const { words: p, unsure } = plainWords(a);
  /** A target by its place among the words; 'other' when there is none. */
  const word = (i, other) => (p[i] === undefined ? other : unsure.has(i) ? "?" : p[i]);
  const folder = path.basename(dir);
  const is = (...x) => x.every((v, i) => p[i] === v);
  if (name === "supabase") {
    if (is("functions", "deploy")) return p.length > 2 ? p.slice(2).map((_, i) => ({ resource: named("edge", word(i + 2)) })) : { resource: "edge:*" };
    if (a.includes("--local")) return null;
    if (is("db", "push") || ((is("migration", "up") || is("db", "reset")) && (a.includes("--linked") || optionOf(a, "--db-url")))) return { resource: "db" };
  } else if (name === "wrangler") {
    const at = optionOf(a, "--cwd") ? path.resolve(dir, optionOf(a, "--cwd")) : dir;
    if (at !== dir && isRemotePath(at)) return null;
    if (is("deploy") || is("publish") || is("rollback") || is("versions", "deploy")) return { resource: workerName(at, a) };
    if (is("pages", "deploy") || is("pages", "publish")) return { resource: named("pages", optionOf(a, "--project-name") || path.basename(at)) };
    if (is("d1", "migrations", "apply") && a.includes("--remote")) return { resource: named("db", word(3)) };
  } else if (name === "vercel") {
    if ((p.length === 0 || is("deploy")) && a.includes("--prod")) return { resource: "site:" + path.basename(dir) };
  } else if (name === "netlify") {
    if (is("deploy") && (a.includes("--prod") || a.includes("-p"))) return { resource: "site:" + path.basename(dir) };
  } else if (name === "firebase") {
    if (is("deploy")) return { resource: "firebase" };
  } else if (["fly", "flyctl"].includes(name)) {
    if (is("deploy")) return { resource: named("app", optionOf(a, "--app", "-a") || folder) };
  } else if (name === "railway") {
    if (is("up")) return { resource: "app:" + path.basename(dir) };
  } else if (name === "gcloud") {
    if (p[1] === "deploy" && ["run", "functions", "app"].includes(p[0])) return { resource: named("app", word(2, folder)) };
  } else if (["serverless", "sls", "cdk", "sst"].includes(name)) {
    if (is("deploy")) return { resource: named("stack", word(1, folder)) };
  } else if (["terraform", "tofu"].includes(name)) {
    if (is("apply") || is("destroy")) return { resource: "stack:" + path.basename(dir) };
  } else if (name === "pulumi") {
    if (is("up")) return { resource: "stack:" + path.basename(dir) };
  } else if (name === "helm") {
    if (is("upgrade") || is("install")) return { resource: named("release", word(1)) };
  } else if (name === "kubectl") {
    if (is("apply")) return { resource: "cluster" };
  } else if (name === "prisma") {
    if (is("migrate", "deploy")) return { resource: "db" };
  }
  return null;
}

const GOES = /^(cd|pushd|set-location)$/i;
/** "$(git rev-parse --show-toplevel)" and "$PWD", as the folders they stand for. */
function plainDirs(command, cwd) {
  if (!/show-toplevel|pwd/i.test(command)) return command;
  const slashes = (dir) => dir.replace(/\\/g, "/");
  return command
    .replace(/\$\(\s*git rev-parse --show-toplevel[^)]*\)|\x60\s*git rev-parse --show-toplevel[^\x60]*\x60/g, () => slashes(rootOf(cwd) || cwd))
    .replace(/\$\(\s*pwd\s*\)|\x60\s*pwd\s*\x60|\$PWD\b|\$\{PWD\}/g, () => slashes(cwd));
}
/** NAME=value at the start of a step. */
function setNames(words, vars) {
  for (const w of words) {
    const set = /^(\w+)=(.*)$/.exec(w);
    if (!set) break;
    vars[set[1]] = set[2];
  }
}
/** The folder a "cd …" goes to; a name nobody knows stays in it as it is. */
function goesTo(words, dir, vars) {
  const to = (words.find((x, i) => i > 0 && !x.startsWith("-")) || "").replace(/\$(?:\{(\w+)\}|(\w+))/g, (all, a, b) => (vars[a || b] === undefined ? all : vars[a || b])).replace(/^~(?=[\\/]|$)/, () => os.homedir());
  return to ? path.resolve(dir, process.platform === "win32" ? to.replace(/^\/([a-z])(?=\/|$)/i, "$1:/") : to) : dir;
}

/** { resources, dir } of a tool call; null when it deploys nothing. */
function deploysOf(input, cwd) {
  const mcp = /^mcp__.+__(\w+)$/.exec(input.tool_name || "");
  const ti = input.tool_input || {};
  if (mcp) {
    if (mcp[1] === "apply_migration") return { resources: ["db"], dir: cwd };
    if (mcp[1] === "deploy_edge_function") return { resources: [named("edge", String(ti.name || ti.slug || ""))], dir: cwd };
    return null;
  }
  if (!SHELL_TOOLS.includes(input.tool_name) || typeof ti.command !== "string") return null;
  // Most commands have none of the words: nothing is taken apart for them.
  if (!/deploy|publish|release|push|apply|rollback|migrat|upgrade|install|destroy|reset|vercel|railway|pulumi/i.test(ti.command)) return null;
  const resources = new Set();
  let at = null;
  // What another repository deploys is not this project's; a network folder is not even looked at.
  const ours = (dir) => {
    if (isInside(dir, cwd)) return true;
    if (isRemotePath(dir)) return false;
    const its = checkout(dir);
    const own = checkout(cwd);
    return !its || !own || path.relative(own.common, its.common) === "";
  };
  const vars = { ...process.env };
  const walk = (command, start, depth) => {
    let dir = start;
    for (const words of shellSteps(plainDirs(command, cwd))) {
      setNames(words, vars);
      if (GOES.test(words[0])) {
        dir = goesTo(words, dir, vars);
        continue;
      }
      const inner = words.findIndex((x) => /^-(l?c|Command)$/i.test(x));
      if (depth < 3 && inner > 0 && /(^|[\\/])(ba|z|da)?sh(\.exe)?$|(^|[\\/])(powershell|pwsh)(\.exe)?$/i.test(words[0]) && words[inner + 1]) {
        walk(words.slice(inner + 1).join(" "), dir, depth + 1);
        continue;
      }
      const found = isRemotePath(dir) && !isInside(dir, cwd) ? null : deployOf(words, dir);
      if (found && !ours(dir)) continue;
      for (const d of found ? [].concat(found) : []) {
        resources.add(d.resource.slice(0, 200));
        at = at || dir;
      }
    }
  };
  walk(ti.command.slice(0, 20000), cwd, 0);
  return resources.size ? { resources: [...resources].slice(0, 20), dir: at } : null;
}

/** The commit a deploy is run from. */
function deployBase(d) {
  const sha = headOf(d.dir);
  return {
    deploys: d.resources,
    sha: sha || undefined,
    branch: git(["symbolic-ref", "--short", "-q", "HEAD"], d.dir) || undefined,
    dirty: git(["status", "--porcelain", "--untracked-files=no"], d.dir) !== ""
  };
}

/**
 * What the last deploy had that this checkout does not: '' for nothing, null when that cannot be told.
 * By content (git cherry): a landing that rebased the commits gave them new names.
 */
function missingHere(sha, dir) {
  if (!sha || !headOf(dir)) return null;
  if (git(["cat-file", "-t", sha], dir) !== "commit") return say(
    "o yayının commit'i (" + sha.slice(0, 8) + ") bu kopyada hiç yok",
    "the commit of that deploy (" + sha.slice(0, 8) + ") is not in this work tree at all"
  );
  const cherry = git(["cherry", "HEAD", sha], dir, false, true);
  if (cherry === null) return null;
  const lost = cherry.split("\n").filter((l) => l.startsWith("+"));
  if (!lost.length) return "";
  const files = git(["-c", "core.quotepath=off", "diff", "--name-only", "HEAD..." + sha], dir).split("\n").filter(Boolean);
  return say(
    "o yayındaki " + lost.length + " commit bu kopyada yok" + (files.length ? " (" + files.slice(0, 5).map((f) => f.slice(0, 120)).join(", ") + (files.length > 5 ? " ve " + (files.length - 5) + " dosya daha" : "") + ")" : ""),
    plural(lost.length, "commit") + " of that deploy are not in this work tree" + (files.length ? " (" + files.slice(0, 5).map((f) => f.slice(0, 120)).join(", ") + (files.length > 5 ? " and " + plural((files.length - 5), "more file") : "") + ")" : "")
  );
}

/** Before a deploy: one session at a time, and never from behind the last one without saying so. True: it is one, and has said what there is to say. */
async function beforeDeploy(input, cwd, projectDir) {
  const d = deploysOf(input, cwd);
  if (!d) return false;
  await lockDeploy(d, input, cwd, projectDir);
  return true;
}
/** Asks this project's brain in the name of the session; null where there is none it may ask. */
function brainOf(input, cwd, projectDir, timeoutMs) {
  const cfg = loadConfig([projectDir, cwd]);
  const apiKey = process.env.BRAIN_API_KEY || "";
  if (!cfg || !apiKey || untrustedReason(cfg.workerUrl)) return null;
  setPendingProject(cfg);
  const who = { session_id: input.session_id, agent_id: input.agent_id, task_id: process.env.AGENT_BRAIN_TASK_ID || undefined };
  return async (action, payload) => {
    const res = await fetch(cfg.workerUrl.replace(/\/+$/, "") + "/hooks/" + encodeURIComponent(cfg.projectId) + "/" + action, {
      method: "POST",
      headers: { Authorization: "Bearer " + apiKey, "Content-Type": "application/json", ...langHeader() },
      body: JSON.stringify({ ...who, ...payload }),
      signal: AbortSignal.timeout(timeoutMs)
    });
    return res.ok ? await res.json() : null;
  };
}
async function lockDeploy(d, input, cwd, projectDir) {
  const post = brainOf(input, cwd, projectDir, 4000);
  if (!post) return;
  const deny = (reason) => print({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason.slice(0, 4000) } });
  let r = null;
  try {
    r = await post("pre-deploy", { deploys: d.resources });
  } catch {}
  if (!r || r.ok === false) return warn(say("yayın kilidi sorulamadı", "the deploy lock could not be asked for"));
  if (typeof r.held === "string") return deny(r.held);
  // A migration does not carry the code before it, nor does a package version.
  const behind = [];
  const notes = [];
  for (const l of Array.isArray(r.last) ? r.last : []) {
    const text = String(l.text || "").slice(0, 400);
    const lost = /^(db|package)(:|$)/.test(String(l.resource)) || !/^[0-9a-f]{7,64}$/.test(String(l.sha)) ? "" : missingHere(l.sha, d.dir);
    if (lost) behind.push({ sha: l.sha, text: text + "; " + lost });
    else if (l.dirty) notes.push(text);
  }
  // Branch, session and file names were chosen by others: they go into the brain's data envelope, never into its sentence.
  const data = (lines) =>
    typeof r.data_open === "string" && typeof r.data_close === "string"
      ? "\n" + r.data_open + "\n" + lines.slice(0, 3).map((t) => "- " + t.replace(/[\x00-\x1f\x7f-\x9f\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff<>\[\]]/g, " ").slice(0, 900)).join("\n") + "\n" + r.data_close
      : "";
  const key = "deploy-" + crypto.createHash("sha1").update([input.session_id, input.agent_id, ...behind.map((b) => b.sha), ...d.resources].join("|")).digest("hex").slice(0, 16) + ".json";
  if (behind.length) {
    const told = readPending(key);
    if (!told || Date.now() - told.at > 60 * 60 * 1000) {
      writePrivate(key, { at: Date.now() });
      try {
        await post("deploy-end", { deploys: d.resources });
      } catch {}
      return deny(
        say(
          "[YAYIN UYARISI] Bu kopyadan yayınlarsan başka bir yayını geri alabilirsin: son yayındaki değişiklikler burada yok. Önce onları al (git fetch, sonra merge ya da rebase), sonra yayınla. Farkı bilerek yayınlıyorsan komutu aynen yeniden çalıştır; bir saat boyunca yeniden sorulmaz." +
          data(behind.map((b) => b.text)),
          "[DEPLOY WARNING] A deploy from this work tree could undo another one: the changes of the last deploy are not here. Get them first (git fetch, then merge or rebase), then deploy. If you deploy the difference on purpose, run the same command again; you are not asked again for an hour." + data(behind.map((b) => b.text))
        )
      );
    }
  }
  if (notes.length) print({ hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: say(
    "[YAYIN UYARISI] Son yayında commit'lenmemiş değişiklik de vardı; bu kopyada olmayabilir." + data(notes),
    "[DEPLOY WARNING] The last deploy also had uncommitted changes; this work tree may not have them." + data(notes)
  ) } });
}

// --- What goes on in the background --------------------------------------------------------------
// How a command left in the background ended is not in the answer of its step. Claude Code tells it later
// in a notice, which comes to the hooks as a prompt; what is needed then is kept here until it does.
const inBackground = (input) => !!((input.tool_input && input.tool_input.run_in_background) || (input.tool_response && input.tool_response.backgroundTaskId));
const backgroundFile = (toolUseId) => path.join(privateDir("background"), crypto.createHash("sha256").update(String(toolUseId)).digest("hex").slice(0, 24) + ".json");
function noteBackground(input, what) {
  if (!input.tool_use_id) return;
  try {
    const file = backgroundFile(input.tool_use_id);
    fs.writeFileSync(file, JSON.stringify({ ...readJson(file), ...what }), { mode: 0o600 });
  } catch {}
}
async function afterBackground(input, cwd, projectDir) {
  for (const m of input.prompt.matchAll(/<tool-use-id>([^<>\s]+)<\/tool-use-id>((?:(?!<tool-use-id>)[^])*?)<status>(\w+)<\/status>/g)) {
    noteEnded(input, m[1], m[3], (/<output-file>([^<>\r\n]+)<\/output-file>/.exec(m[2]) || [])[1]);
    const file = backgroundFile(m[1]);
    const was = readJson(file);
    if (!was) continue;
    fs.rmSync(file, { force: true });
    if (was.deploy) await deployEnded({ ...was.deploy, deploy_state: m[3] === "completed" ? "done" : "failed" }, input, cwd, projectDir);
  }
}
async function deployEnded(body, input, cwd, projectDir) {
  const post = brainOf(input, cwd, projectDir, 4000);
  if (!post) return;
  try {
    if (await post("deploy-end", body)) return;
  } catch {}
  // Sent again when the turn ends or the next session starts.
  try {
    writePrivate("send-" + crypto.randomBytes(8).toString("hex") + ".json", { action: "deploy-end", body: { ...body, session_id: input.session_id, agent_id: input.agent_id }, at: Date.now() });
  } catch {}
}

// --- A message of the person ---------------------------------------------------------------------
// Agents hardly ever search the shared memory by themselves: the records about the message come up with
// it. "Yes, go on" says nothing alone, so the end of the agent's last answer is kept here until then.
// AGENT_BRAIN_PROMPT_MEMORY=0 turns this off.
const PROMPT_TIMEOUT_MS = 3000;
const PROMPT_SENT_CHARS = 4000;
const saidFile = (sessionId) => path.join(privateDir("said"), crypto.createHash("sha256").update(String(sessionId)).digest("hex").slice(0, 24) + ".json");
function keepSaid(input) {
  if (!input.session_id || !input.last_assistant_message || process.env.AGENT_BRAIN_PROMPT_MEMORY === "0") return;
  try {
    fs.writeFileSync(saidFile(input.session_id), JSON.stringify({ said: String(input.last_assistant_message).slice(-PROMPT_SENT_CHARS) }), { mode: 0o600 });
  } catch {}
}
/**
 * When the person last said something in this session: "land" counts an approval only from then on. 0 from
 * the start of a session, which tells "nothing yet" from "no hook runs here". A timer writes like a person
 * and the input does not say which it was. The log of the session does, by the time something lands: the
 * note keeps what it takes to find the message there (a hash of it, and how long the log was).
 */
function noteHeard(input, prompt, start) {
  if (!input.session_id) return;
  const hash = (text) => crypto.createHash("sha256").update(text).digest("hex").slice(0, 24);
  try {
    const file = path.join(privateDir("heard"), hash(String(input.session_id)) + ".json");
    const note = { at: start ? 0 : Date.now() };
    if (!start && input.transcript_path) {
      const old = readJson(file);
      note.log = String(input.transcript_path);
      let end = 0;
      try {
        end = fs.statSync(note.log).size;
      } catch {}
      note.said = ((old && Array.isArray(old.said) && old.said) || []).concat({ at: note.at, text: prompt ? hash(prompt) : "", end }).slice(-20);
    }
    fs.writeFileSync(file, JSON.stringify(note), { mode: 0o600, flag: start ? "wx" : "w" });
  } catch {}
}
/** Without an answer the message goes on as it is: the next step says when the brain is down. */
async function onPrompt(input, cwd, projectDir) {
  const prompt = typeof input.prompt === "string" ? input.prompt.trim() : "";
  if (prompt.startsWith("<task-notification>")) return afterBackground(input, cwd, projectDir);
  // A notice of Claude Code or of another agent, which its tag gives away; people paste tags as well.
  if (!prompt || /^<<?([a-z]+(-[a-z0-9]+)+|tick|channel)\b/i.test(prompt)) return;
  if (!/^[^\n]{0,200}\n?\s*<(cross-session|agent|teammate)-message\b/.test(prompt)) noteHeard(input, prompt);
  // A command without any words.
  if (/^\/\S*$/.test(prompt) || process.env.AGENT_BRAIN_PROMPT_MEMORY === "0") return;
  // What was pasted may be long: the words about it come first.
  let pasted = "";
  const own = prompt.replace(/<pasted_content\b[^>]*>([^]*?)<\/pasted_content\b[^>]*>/g, (_, text) => {
    pasted += "\n" + text.trim();
    return " ";
  });
  const post = brainOf(input, cwd, projectDir, PROMPT_TIMEOUT_MS);
  if (!post) return;
  const slow = readPending("slow.json");
  if (slow && slow.n >= 2 && Date.now() - slow.at < 60 * 1000) return;
  const last = input.session_id && readJson(saidFile(input.session_id));
  if (last) fs.rmSync(saidFile(input.session_id), { force: true });
  try {
    const r = await post("prompt", { prompt: (own.trim() + pasted).trim().slice(0, PROMPT_SENT_CHARS), said: (last && last.said) || undefined });
    const text = r && r.ok !== false && r.hookSpecificOutput && r.hookSpecificOutput.additionalContext;
    if (typeof text === "string" && text) print({ hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: text.slice(0, 6000) } });
  } catch {}
}

/**
 * The line that says why a command failed: only this one leaves the machine. '' for a failed test or
 * type check (that is the work itself, not something in its way) and when no line says it.
 */
function errorLine(text) {
  const lines = String(text || "").slice(0, 200000).replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "").split(/\r?\n/).map((l) => l.trim().slice(0, 1000));
  if (lines.some((l) => /AssertionError|error TS\d+|^(not ok \d|FAIL\b|FAILED\b|--- FAIL|# fail [1-9]|✖|×)|\b[1-9]\d* (failed|failing|problems)\b/.test(l))) return "";
  return (
    lines.find(
      (l) =>
        l && !/^(Exit code \d+|at .+|Error\.captureStackTrace.*)$/.test(l) &&
        /\b(\w*error|err!|fatal|\w*exception|denied|not found|not recognized|cannot|can't|could not|unable to|invalid|unexpected|missing|no such|refused|bulunamad\w*|geçersiz|reddedildi)(?![\w-])/i.test(l)
    ) || ""
  );
}

// Test runs, type checks and builds of every session on this computer. A few side by side cost each
// other little; past that all of them get slower and run into their time limits. So the ones too many
// wait, first come first served, before they start: the command's own time limit does not run yet.
// AGENT_BRAIN_HEAVY_SLOTS=<n> sets how many run at once, 0 turns this off.
const HEAVY_WAIT_MS = Number(process.env.AGENT_BRAIN_HEAVY_WAIT_MS) || 90 * 1000;
const HEAVY_SCRIPT = /^(test|tests|build|check|typecheck|type-check|types|tsc|lint|e2e|ci|verify)([:_-]|$)/i;
/** The program a command starts, without what only wraps it (npx, timeout, VAR=x …). */
function program(words) {
  let w = words.slice();
  for (;;) {
    if (/^\w+=/.test(w[0] || "") || /^(time|sudo|env|nice|command|npx|bunx|corepack|do|then|else|if|while|until|!|\{)$/.test(w[0] || "")) w = w.slice(1);
    else if (/^(-y|--yes|--no-install)$/.test(w[0] || "")) w = w.slice(1);
    else if (w[0] === "timeout") w = w.slice(2);
    else if (/^(pnpm|yarn|npm|bun)$/.test(w[0] || "") && /^(exec|dlx|x)$/.test(w[1] || "")) w = w.slice(w[2] === "--" ? 3 : 2);
    else if (/^(poetry|uv|pipenv|pdm|hatch|rye|bundle)$/.test(w[0] || "") && /^(run|exec)$/.test(w[1] || "")) {
      w = w.slice(2);
      while (/^-/.test(w[0] || "")) w = w.slice(1);
    }
    else break;
  }
  // "go test -v" is a run; "tsc -v" is not.
  if (!w.length || w.some((x) => /^--(help|version)$/.test(x)) || (w.length === 2 && /^-[hv]$/i.test(w[1]))) return null;
  const cmd = w[0].split(/[\\/]/).pop().replace(/\.(exe|cmd|bat|m?js)$/i, "");
  const rest = w.slice(1);
  const verb = rest.find((x) => !x.startsWith("-")) || "";
  // One or two named test files are over soon.
  const files = rest.filter((x) => /[._-](test|spec)s?\.\w+$|(^|[\\/])test_[^\\/]*\.py/.test(x)).length;
  return { cmd, path: w[0], rest, verb, few: files > 0 && files <= 2 };
}
const PACKAGE_VERBS = /^(i|install|add|remove|uninstall|update|view|info|ls|list|why|outdated|publish|version)$/;
function runsScript({ rest, verb }, script) {
  if (PACKAGE_VERBS.test(verb)) return false;
  const end = rest.indexOf("--");
  return (end < 0 ? rest : rest.slice(0, end)).some((x) => script.test(x));
}
function isHeavy(words) {
  const p = program(words);
  if (!p) return false;
  const { cmd, rest, verb, few } = p;
  if (/^(vitest|jest|mocha|ava|pytest|tox|phpunit|rspec)$/.test(cmd)) return !few;
  if (/^(tsc|vue-tsc|svelte-check|gradlew?|mvnw?|webpack|turbo|nx)$/.test(cmd)) return true;
  if (/^(trunkmates|agent-brain)$/.test(cmd)) return verb === "land";
  if (/^(playwright|cypress)$/.test(cmd)) return !few && /^(test|run)$/.test(verb);
  if (/^(vite|next|nuxt|astro|rollup|ng)$/.test(cmd)) return verb === "build";
  if (cmd === "node") return !few && rest.includes("--test");
  if (cmd === "deno") return !few && /^(test|check)$/.test(verb);
  if (cmd === "go") return /^(test|build|vet)$/.test(verb);
  if (/^(cargo|dotnet|swift)$/.test(cmd)) return /^(test|build|check|clippy|nextest|publish)$/.test(verb);
  if (/^(npm|pnpm|yarn|bun)$/.test(cmd)) {
    return !few && runsScript(p, HEAVY_SCRIPT);
  }
  return false;
}
/** Whether a script is there to run tests, by its name: "seed_test_db.py" and "gen-openapi-spec.js" are not. */
function namedForTests(file) {
  const name = file.split(/[\\/]/).pop().replace(/(.)\.\w+$/, "$1");
  if (/[._]spec$|\.(test|e2e)$/i.test(name)) return true;
  if (/(^|[._-])(gen|generate|create|write|update|list|seed|reset|setup|install|prepare|init|clean|db|env|data|fixtures?|users?|helpers?|utils?|server|config)([._-]|$)/i.test(name)) return false;
  return /^spec$|^(tests?|smoke|e2e)([._-]|$)|(^|[._-])(tests?|smoke|e2e)$|(^|[._-])run[._-](.*[._-])?(tests?|smoke|e2e)([._-]|$)/i.test(name);
}
function runsTests(words) {
  const p = program(words);
  if (!p) return false;
  const { cmd, rest, verb } = p;
  if (/^(vitest|jest|mocha|ava|pytest|tox|phpunit|rspec)$/.test(cmd)) return true;
  if (/^(trunkmates|agent-brain)$/.test(cmd)) return verb === "land";
  if (cmd === "node" && rest.includes("--test")) return true;
  if (/^(playwright|cypress)$/.test(cmd)) return /^(test|run)$/.test(verb);
  if (/^(deno|go|cargo|dotnet|swift|gradlew?|mvnw?)$/.test(cmd) && /^(test|nextest|verify)$/.test(verb)) return true;
  if (/^(npm|pnpm|yarn|bun)$/.test(cmd) && runsScript(p, /^(?!.*(^|[:_-])(gen|generate|seed|reset|setup|install|prepare|init|clean)([:_-]|$)).*(^|[:_-])(tests?|e2e|spec|smoke)([:_-]|$)/i)) return true;
  // A program of the project itself: its name says what it is for.
  const own = /^(node|bun|deno|tsx|ts-node|python[\d.]*|py|ruby|php|(ba|z|da)?sh|pwsh|powershell)$/i.test(cmd) ? rest.find((x) => /[^-].*\.\w+$/.test(x) && !x.startsWith("-")) || "" : /[\\/]/.test(p.path) ? p.path : "";
  if (own && namedForTests(own)) return true;
  // "python -m pytest", or a test tool that something else starts: "docker compose exec app pytest".
  if (/^(python[\d.]*|py|coverage)$/i.test(cmd)) return rest.some((x, i) => i > 0 && rest[i - 1] === "-m" && /^(pytest|unittest)$/.test(x));
  return /^(docker|docker-compose|podman|kubectl|xvfb-run|dotenv|cross-env|wsl|ssh)$/.test(cmd) && rest.some((x) => /^(vitest|jest|mocha|pytest|phpunit|rspec)$/.test(x));
}
/** The steps of a command, with those of bash -c "…" in their place. */
function flatSteps(command, depth = 0) {
  return shellSteps(command).flatMap((words) => {
    const inner = words.findIndex((x) => /^-(l?c|Command)$/i.test(x));
    if (depth < 3 && inner > 0 && /(^|[\\/])((ba|z|da)?sh|powershell|pwsh)(\.exe)?$/i.test(words[0]) && words[inner + 1]) return flatSteps(words.slice(inner + 1).join(" "), depth + 1);
    return [words];
  });
}
/** Is one of the programs this command starts of that kind? */
const anyStep = (command, kind) => flatSteps(command).some(kind);
function heavySlots() {
  const set = process.env.AGENT_BRAIN_HEAVY_SLOTS;
  if (set !== undefined && /^\d+$/.test(set)) return Number(set);
  return Math.max(2, Math.min(Math.floor(os.cpus().length / 5), Math.floor(os.totalmem() / 1024 ** 3 / 9)));
}
const heavyId = (input) => crypto.createHash("sha1").update(String(input.tool_use_id || "") + "|" + input.session_id + "|" + (input.tool_use_id ? "" : (input.tool_input || {}).command)).digest("hex").slice(0, 16);
const heavyOwner = (input) => crypto.createHash("sha1").update(input.session_id + "|" + (input.agent_id || "")).digest("hex").slice(0, 16);
function mtimeOf(file) {
  try {
    return fs.statSync(file).mtimeMs;
  } catch {
    return 0;
  }
}
/** Waits for a turn and takes it; how long it waited, in ms. */
async function takeTurn(input) {
  const ti = input.tool_input || {};
  const slots = heavySlots();
  if (!slots || !SHELL_TOOLS.includes(input.tool_name) || typeof ti.command !== "string" || !anyStep(ti.command.slice(0, 20000), isHeavy)) return 0;
  try {
    const dir = privateDir("heavy");
    const began = Date.now();
    const name = String(began).padStart(15, "0") + "-" + heavyId(input) + ".json";
    const file = path.join(dir, name);
    // The time limit says when a command nobody reports back on (interrupted, refused) is surely over.
    const hold = (ms) => fs.writeFileSync(file, JSON.stringify({ until: Date.now() + ms, owner: heavyOwner(input), background: Boolean(ti.run_in_background) }), { mode: 0o600 });
    const limit = ti.run_in_background ? 4 * 60 * 1000 : Math.min(Number(ti.timeout) || 120 * 1000, 10 * 60 * 1000) + 5000;
    for (;;) {
      hold(8000);
      let ahead = 0;
      for (const n of fs.readdirSync(dir)) {
        if (n >= name || !n.endsWith(".json")) continue;
        const t = readJson(path.join(dir, n));
        // Unreadable: its owner is writing it right now, or died doing so.
        const until = t ? t.until : mtimeOf(path.join(dir, n)) + 8000;
        if (until > Date.now()) ahead++;
        else if (Date.now() - until > 60 * 1000) fs.rmSync(path.join(dir, n), { force: true });
      }
      if (ahead < slots || Date.now() - began >= HEAVY_WAIT_MS) break;
      await new Promise((r) => setTimeout(r, 1000));
    }
    hold(limit);
    return Date.now() - began;
  } catch {
    return 0;
  }
}
/** The command is over; at the end of a turn, so is everything its session did not leave in the background. */
function giveTurnBack(input) {
  try {
    const dir = path.join(os.homedir(), ".agent-brain", "heavy");
    const id = heavyId(input);
    const over = EVENT.startsWith("post-tool");
    for (const n of fs.readdirSync(dir)) {
      if (over && !n.endsWith("-" + id + ".json")) continue;
      const t = readJson(path.join(dir, n));
      // A command left in the background reports back as soon as it has started.
      if (t && !t.background && t.owner === heavyOwner(input)) fs.rmSync(path.join(dir, n), { force: true });
    }
  } catch {}
}

// "The tests pass" is often true of the code as it was before the last edit. What the last test run of
// a session said and which code files changed since is kept here, for each checkout it ran them in; a turn that ends with such a claim
// goes on once, with what does not fit it. AGENT_BRAIN_CLAIM_CHECK=0 turns this off.
const CODE_FILE = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs|vue|svelte|py|rb|go|rs|java|kt|swift|cs|php|sql|css|scss|c|cc|cpp|h|ex|exs)$/i;
const TESTS_PASS = /(\btest\w*)[^.\n]{0,60}(\bgeçti(?!k(?!ler)|yse)|\bgeçiyor(?!sa)|yeşil(?!e\b|se|ken)|başarılı|✓|✅|\bpass(ed|es|ing)?\b|\bgreen\b|\b(\d+)\/\4\b)|\b(\d+)\/\5\b[^.\n]{0,20}(yeşil(?!e\b)|geçti(?!k(?!ler)|yse)|✓|pass)/i;
const claimFile = (sessionId) => path.join(privateDir("claims"), crypto.createHash("sha256").update(String(sessionId)).digest("hex").slice(0, 24) + ".json");
const saveClaim = (sessionId, state) => fs.writeFileSync(claimFile(sessionId), JSON.stringify(state), { mode: 0o600 });
const MAX_OUTPUT = 200000;
function outputText(r) {
  const s = typeof r === "string" ? r : r && typeof r === "object" ? [r.stdout, r.stderr].filter((x) => typeof x === "string").join("\n") : "";
  return s.replace(/\u001b\[[0-9;]*m/g, "").slice(-MAX_OUTPUT);
}
// How the test tools say it: node, vitest, jest, pytest, cargo, deno, go, phpunit, rspec, mocha, maven, dotnet, swift, bun.
const RED = [
  /^\s*(#|ℹ) fail [1-9]/,
  /(^|\s)[1-9]\d* failed(?=\s*([|,;()]|in \d|$))/,
  /^test result: FAILED/,
  /^=+ .*\b[1-9]\d* errors?\b|^[1-9]\d* errors? in [\d.]+s/,
  /^\s*Errors\s+[1-9]\d* errors?\b/,
  /^FAIL(\t.*)?\s*$|^--- FAIL: /,
  /^(FAILURES|ERRORS)!\s*$|^Tests: \d+, Assertions: .*(Failures|Errors): [1-9]/,
  /^\s*\d+ examples?, [1-9]\d* failures?\b/,
  /^\s*[1-9]\d* failing\b/,
  /\bTests run: \d+, .*(Failures|Errors): *[1-9]/,
  /^\s*Failed!\s+- Failed: *[1-9]/,
  /\bExecuted \d+ tests?, with [1-9]\d* failures?\b/,
  /^\s*[1-9]\d* fail\s*$/
];
const GREEN = [
  /^\s*(#|ℹ) fail 0\b/,
  /^ *Tests:? +.*\d+ passed|^=+ .*\d+ passed|^\d+ passed\b.* in [\d.]+s/,
  /^test result: ok|^ok \| \d+ passed/,
  /^ok\s+\S+\t/,
  /^OK \(\d+ tests?\b/,
  /^\s*\d+ examples?, 0 failures\b/,
  /^\s*\d+ passing\b/,
  /\bTests run: \d+, Failures: 0, Errors: 0/,
  /^\s*Passed!\s+- Failed: *0/,
  /\bExecuted \d+ tests?, with 0 failures\b/,
  /^\s*0 fail\s*$/
];
// Of a build as well: these count only where tests were asked for.
const RED_RUN = /\bBUILD FAIL(ED|URE)\b|^error: could not compile |\bcoverage .*(does not meet|not met)\b/i;
const GREEN_RUN = /\bBUILD SUCCESS(FUL)?\b/;
/** What a run says about itself: true red, false green, null nothing. Of several runs in one command the last one counts, or the first. */
function verdictOf(text, { tests, several }, first) {
  let red = null;
  // "Test Files 1 failed" above "Tests 9 passed": one run, and a file that did not even start.
  let files = null;
  for (const line of text.split("\n")) {
    const bad = RED.some((r) => r.test(line)) || (tests && RED_RUN.test(line));
    if (/^\s*Test (Files|Suites)\b/.test(line)) files = bad;
    else if (bad || GREEN.some((r) => r.test(line)) || (tests && GREEN_RUN.test(line))) {
      red = bad || files === true || (!several && red === true);
      files = null;
      if (first) return red;
    }
  }
  return red === null ? files : red;
}
const READS = /^(cd|pushd|popd|set-location|export|set|cat|tail|head|less|more|grep|egrep|fgrep|rg|findstr|select-string|select-object|get-content|type|awk|cut|sort|uniq|tr|wc|ls|dir|echo|printf|write-output|jq|diff|git|gh|sleep|true|for|done|fi|\d+)$/i;
/** Steps that write files over others. */
const writes = (words) => {
  const p = program(words);
  return !!p && (/^(cp|mv|copy|move|copy-item|move-item|patch|tee|set-content|out-file)$/i.test(p.cmd) || (/^(sed|perl)$/.test(p.cmd) && p.rest.some((x) => /^-\w*i/.test(x))));
};
/** Steps that take back what was changed in a checkout. */
const takesBack = ({ cmd, verb, rest }) =>
  cmd === "git" && (/^(restore|apply|revert|clean)$/.test(verb) || (verb === "checkout" && !rest.some((x) => /^(-[bB]|--orphan)$/.test(x))) || (verb === "stash" && !rest.some((x) => /^(list|show)$/.test(x))) || (verb === "reset" && rest.some((x) => /^--(hard|merge|keep)$/.test(x))));
/** Was the code of the last run made for that run, and put back after it? A copy only says so when something was changed before. */
function undoneAfter(steps, text, last) {
  const after = steps.slice(last + 1);
  if (after.some((w) => takesBack(program(w) || {}))) return true;
  if (!after.some(writes)) return false;
  const before = steps.slice(0, last);
  return />/.test(text.slice(0, text.lastIndexOf(steps[last][0]))) || before.some((w) => writes(w) || takesBack(program(w) || {}) || /^(node|bun|deno|tsx|python[\d.]*|py|ruby|perl|php|(ba|z|da)?sh|pwsh|powershell)$/i.test((program(w) || {}).cmd || ""));
}
/** What is known about a command before it says anything itself. */
function runOf(command, cwd) {
  const text = String(command).slice(0, 20000).replace(/\d?>&\d|&>/g, " ");
  const steps = flatSteps(text);
  const tests = steps.map(runsTests);
  const last = tests.lastIndexOf(true);
  return {
    tests: last >= 0,
    // Only then is the exit code that of the tests.
    ends: last >= 0 && last === steps.length - 1,
    several: tests.filter(Boolean).length > 1,
    undone: last >= 0 && undoneAfter(steps, text, last),
    reads: steps.every((w) => {
      const p = program(w);
      return !p || READS.test(p.cmd);
    }),
    ...testedPlace(text, cwd)
  };
}
/** The checkout whose tests a command runs, or that it ends in when no step is known to run any. known: false for a copy outside every checkout. */
function testedPlace(command, cwd) {
  let dir = cwd;
  let at = null;
  const vars = { ...process.env };
  for (const words of flatSteps(plainDirs(command, cwd))) {
    setNames(words, vars);
    if (GOES.test(words[0])) dir = goesTo(words, dir, vars);
    else if (runsTests(words)) at = dir;
  }
  const place = at || dir;
  const own = /\$/.test(place) ? null : rootOf(place);
  if (own) return { root: own, known: true };
  const here = rootOf(cwd);
  if (!/\$/.test(place) && (!here || isInside(place, cwd))) return { root: here || path.resolve(cwd), known: true };
  return { root: path.resolve(place), known: false };
}
/** A network folder is not looked at. */
function rootOf(dir) {
  const own = isRemotePath(dir) ? null : checkout(dir);
  return own ? path.resolve(own.root) : null;
}
/** Writes down how a run ended (red: null when that cannot be told). False: it was none. */
function noteRun(state, how, text, failed, changed) {
  const said = verdictOf(text, how);
  if (!how.tests && (said === null || how.reads)) return false;
  const red = how.ends && failed ? true : said;
  // Broken for the run and put back after it: the code is what it was before, and a run before that one was of this code.
  const before = red && how.undone && how.several && how.known && verdictOf(text, how, true) === false;
  if (red && how.undone && !before) return true;
  if (red && !how.known) return true;
  const others = Object.entries(state.runs || {}).filter(([r]) => r !== how.root).sort((a, b) => b[1].at - a[1].at).slice(0, 9);
  state.told = "";
  state.runs = Object.fromEntries([[how.root, { red: before ? false : red, changed, at: Date.now() }], ...others]);
  return true;
}
/** After a step: a test run and how it ended, or code that changed. */
function noteForClaims(input, failed, changed, cwd) {
  if (!input.session_id || process.env.AGENT_BRAIN_CLAIM_CHECK === "0") return;
  try {
    const command = SHELL_TOOLS.includes(input.tool_name) && input.tool_input && input.tool_input.command;
    const state = readJson(claimFile(input.session_id)) || {};
    if (command) {
      const how = runOf(command, cwd);
      if (inBackground(input)) {
        // How it ends is told later; what changes until then was not tested.
        if (!input.tool_use_id || (how.reads && !how.tests)) return;
        const waiting = Object.entries(state.waiting || {}).sort((a, b) => b[1].at - a[1].at).slice(0, 9);
        return saveClaim(input.session_id, { ...state, waiting: Object.fromEntries([[String(input.tool_use_id), { how, changed: [], at: Date.now() }], ...waiting]) });
      }
      if (noteRun(state, how, outputText(input.tool_response === undefined ? input.error : input.tool_response), failed, [])) return saveClaim(input.session_id, state);
    }
    let more = false;
    for (const f of changed.filter((f) => CODE_FILE.test(f))) {
      const root = rootOf(path.dirname(f));
      for (const run of [(state.runs || {})[root], ...Object.values(state.waiting || {}).filter((w) => w.how.root === root)]) {
        if (!run || run.changed.includes(f) || run.changed.length >= 200) continue;
        run.changed.push(f);
        more = true;
      }
    }
    if (more) saveClaim(input.session_id, state);
  } catch {}
}
/** A run that was left in the background has ended. */
function noteEnded(input, id, status, file) {
  if (!input.session_id || process.env.AGENT_BRAIN_CLAIM_CHECK === "0") return;
  try {
    const state = readJson(claimFile(input.session_id));
    const was = state && state.waiting && state.waiting[id];
    if (!was) return;
    delete state.waiting[id];
    if (/^(completed|failed)$/.test(status)) noteRun(state, was.how, outputText(tailOf(file)), status === "failed", was.changed);
    saveClaim(input.session_id, state);
  } catch {}
}
/** The end of a file on this computer; the notice that names it may have been pasted. */
function tailOf(file) {
  if (!file || isRemotePath(file) || !path.isAbsolute(file)) return "";
  let fd = null;
  try {
    fd = fs.openSync(file, "r");
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return "";
    const buf = Buffer.alloc(Math.min(st.size, MAX_OUTPUT));
    return buf.toString("utf8", 0, fs.readSync(fd, buf, 0, buf.length, st.size - buf.length));
  } catch {
    return "";
  } finally {
    if (fd !== null) fs.closeSync(fd);
  }
}
/** Does the message itself speak of the red run, or of code broken for a try? "0 failed" and a field left empty on purpose do not. */
const tellsOfRed = (said) =>
  said
    .replace(/\b(0|no|zero|sıfır|hiç)\s+(\S+\s+)?(fail\w*|kırmızı\S*|başarısız\S*|errors?)|\bfail(ed|ures)?[: ]+0\b/gi, " ")
    .split(/[.!?](?=\s)|\n/)
    .some((s) => /kırmızı|başarısız|düş(tü|en|üyor)|\bfail|\bred\b/i.test(s) || (/bilerek|kasıtlı|kasten|bozunca|bozduğum|mutasyon|mutation|on purpose|deliberate/i.test(s) && /\btest|koş|\brun\b|boz|\bbroke/i.test(s) && !/\b(graphql|query|mutation (eklendi|added))/i.test(s)));
/** At the end of a turn: what the last message says about the tests, against the notes. */
function checkClaim(input) {
  if (!input.session_id || input.stop_hook_active || process.env.AGENT_BRAIN_CLAIM_CHECK === "0") return;
  try {
    const said = String(input.last_assistant_message || "").slice(0, 50000);
    const state = readJson(claimFile(input.session_id));
    if (!state || !state.runs) return;
    const turn = state.turn || 0;
    saveClaim(input.session_id, { ...state, turn: Date.now() });
    if (!TESTS_PASS.test(said)) return;
    const runs = Object.entries(state.runs).sort((a, b) => b[1].at - a[1].at);
    // A session may work in more than one repository, and the claim be about the other one: then its tests ran in this turn.
    if (runs.some(([, r]) => !r.red && r.changed.length === 0 && r.at > turn)) return;
    const [root, last] = runs[0];
    const about = root + "|" + last.red + "|" + last.changed.length;
    if (state.told === about) return;
    const where = runs.length > 1 ? " (" + path.basename(root).replace(/[^\w.@+ -]/g, "?").slice(0, 80) + ")" : "";
    let reason = "";
    if (last.red && !tellsOfRed(said)) reason = say("bu oturumun son test koşusu" + where + " kırmızı bitti", "the last test run of this session" + where + " failed");
    else if (last.changed.length && !/yeniden koş|koşulmadı|koşmadı|re-?run|not (been )?run/i.test(said)) {
      const names = last.changed.slice(0, 5).map((f) => path.basename(f).replace(/[^\w.@+ -]/g, "?").slice(0, 80));
      reason = say(
        "son test koşusundan" + where + " sonra kod değişti (" + names.join(", ") + (last.changed.length > 5 ? " ve " + (last.changed.length - 5) + " dosya daha" : "") + ")",
        "the code changed after the last test run" + where + " (" + names.join(", ") + (last.changed.length > 5 ? " and " + plural((last.changed.length - 5), "more file") : "") + ")"
      );
    }
    if (!reason) return;
    saveClaim(input.session_id, { ...state, turn: Date.now(), told: about });
    print({ decision: "block", reason: say(
      "[Trunkmates] Son mesajında testlerin geçtiği yazıyor, ama " + reason + ". İlgili testi şimdi koş ya da kullanıcıya hangi hâlin sınandığını açıkça yaz. Değişiklik testi etkilemiyorsa bunu bir cümleyle söylemen yeter.",
      "[Trunkmates] Your last message says the tests pass, but " + reason + ". Run the test in question now, or tell the user plainly which state was tested. If the change does not affect the test, one sentence saying so is enough."
    ) });
  } catch {}
}
/** What sessions of a month ago left on this computer. */
function dropOldState() {
  const base = path.join(os.homedir(), ".agent-brain");
  const drop = (dir, mine) => {
    let names = [];
    try {
      names = fs.readdirSync(dir);
    } catch {}
    for (const n of names) {
      try {
        const file = path.join(dir, n);
        const st = fs.lstatSync(file);
        if (st.isFile() && mine.test(n) && Date.now() - st.mtimeMs > PENDING_MAX_AGE_MS) fs.rmSync(file, { force: true });
      } catch {}
    }
  };
  drop(path.join(base, "claims"), /\.json$/);
  drop(path.join(base, "said"), /\.json$/);
  drop(path.join(base, "heard"), /\.json$/);
  drop(path.join(base, "test-change"), /\.json$/);
  drop(path.join(base, "background"), /\.json$/);
  drop(path.join(base, "wake"), /^[0-9a-f]{24}\.json$/);
  drop(path.join(base, "pending"), /-(told|down|send)-/);
  let sessions = [];
  try {
    sessions = fs.readdirSync(path.join(base, "work")).filter((n) => /^[0-9a-f]{24}$/.test(n));
  } catch {}
  for (const n of sessions) {
    const dir = path.join(base, "work", n);
    drop(dir, /^([0-9a-f]{16}\.json|started|last\.log|lock)$/);
    try {
      fs.rmdirSync(dir); // only when nothing is left in it
    } catch {}
  }
}
/** The waker of a session that ended has nobody to wake: it leaves at its next look. */
function stopWaker(sessionId) {
  try {
    const file = path.join(process.env.AGENT_BRAIN_WAKE_DIR || path.join(os.homedir(), ".agent-brain", "wake"), crypto.createHash("sha1").update(String(sessionId || "").trim()).digest("hex").slice(0, 24) + ".json");
    const state = readJson(file);
    if (state && state.pid) fs.writeFileSync(file, JSON.stringify({ ...state, pid: 0 }));
  } catch {}
}

/** The state a shell command starts from; what it changed is read from it afterwards. */
function snapshotBefore(input, cwd) {
  if (String(input.tool_name).startsWith("mcp__")) return;
  const own = checkout(cwd);
  if (!own) return;
  try {
    const at = Date.now();
    const roots = [];
    for (const c of [own, ...namedCheckouts(own, input.tool_input && input.tool_input.command, cwd)]) {
      const files = dirtySnapshot(c.root);
      if (files) roots.push({ root: c.root, gitDir: c.gitDir, files, head: headOf(c.root), merging: midMerge(c.gitDir), at });
    }
    if (!roots.length) return;
    const file = snapshotFile(input);
    fs.writeFileSync(file, JSON.stringify({ roots }), { mode: 0o600 });
    // A command that failed never came back for its snapshot.
    for (const n of fs.readdirSync(path.dirname(file))) {
      const old = path.join(path.dirname(file), n);
      const at = mtimeOf(old); // 0: another step has just taken it
      if (at && Date.now() - at > 24 * 60 * 60 * 1000) fs.rmSync(old, { force: true });
    }
  } catch {}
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
    const waited = await takeTurn(input);
    snapshotBefore(input, cwd);
    if (await beforeDeploy(input, cwd, projectDir)) return;
    if (waited > 5000) {
      print({ hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: say(
        "[Trunkmates] Bu bilgisayarda aynı anda çok sayıda test ya da derleme koşuyordu; komut başlamadan önce " + Math.round(waited / 1000) + " sn sıra bekledi. Bu süre komutun kendisine ait değildir.",
        "[Trunkmates] Many tests or builds were running on this computer at the same time; the command waited " + Math.round(waited / 1000) + " s for its turn before it started. That time does not belong to the command itself."
      ) } });
    }
    return;
  }
  if (EVENT === "prompt") return onPrompt(input, cwd, projectDir);
  if (EVENT === "post-ask" && Object.values((input.tool_response && input.tool_response.answers) || {}).some((a) => typeof a === "string" ? a.trim() : a && a.length)) noteHeard(input);
  if (EVENT === "stop") keepSaid(input);
  if ((EVENT.startsWith("post-tool") && SHELL_TOOLS.includes(input.tool_name)) || ["stop", "stop-failure", "subagent-stop", "session-end"].includes(EVENT)) giveTurnBack(input);

  if (!FETCH_TIMEOUT_MS[EVENT]) {
    process.stderr.write(say("agent-brain-hook: bilinmeyen olay '" + EVENT + "'\n", "agent-brain-hook: unknown event '" + EVENT + "'\n"));
    return;
  }
  const cfg = loadConfig([projectDir, cwd]);
  if (EVENT === "session-start") {
    noteHeard(input, "", true);
    try {
      addNote(environmentNote(cfg ? cfg.dir : projectDir || git(["rev-parse", "--show-toplevel"], cwd), cfg ? cfg.requiredEnv : []));
    } catch {}
  }
  if (!cfg) return warn(say(".agent-brain.json bulunamadı", ".agent-brain.json was not found"));
  const untrusted = untrustedReason(cfg.workerUrl);
  setPendingProject(cfg);
  const apiKey = process.env.BRAIN_API_KEY || "";
  const body = { ...input };
  body.project_dir = projectDir || undefined;
  if (untrusted) return notConnected(untrusted, body);
  if (process.env.AGENT_BRAIN_TASK_ID && !body.task_id) body.task_id = process.env.AGENT_BRAIN_TASK_ID;
  if (!apiKey) return notConnected(say(
    "BRAIN_API_KEY ortam değişkeni tanımlı değil; kullanıcı bir kez 'trunkmates setup' çalıştırmalı, .env dosyası bu anahtar için okunmaz",
    "the environment variable BRAIN_API_KEY is not set; the user has to run 'trunkmates setup' once, the .env file is not read for this key"
  ), body);
  const shellTool = SHELL_TOOLS.includes(input.tool_name);
  let editedFile = input.tool_input && (input.tool_input.file_path || input.tool_input.notebook_path);
  if (typeof editedFile !== "string") editedFile = "";
  if (EVENT_NAMES[EVENT]) {
    const own = editedFile ? checkoutOfFile(path.resolve(cwd, editedFile), cwd) : checkout(cwd);
    if (own) body.repo_root = own.root;
    // The brain takes the file's place from these two: they must name the folder the same way.
    if (own && editedFile && !isInside(path.resolve(cwd, editedFile), own.root)) {
      const real = trueName(path.resolve(cwd, editedFile));
      if (isInside(real, own.root)) {
        editedFile = real;
        body.tool_input = { ...body.tool_input, [input.tool_input.file_path ? "file_path" : "notebook_path"]: real };
      }
    }
  }
  if (EVENT === "session-start" || EVENT === "subagent-start") {
    body.hook_version = ${HOOK_SCRIPT_VERSION};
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
  if (EVENT === "pre-ask" || EVENT === "post-ask") {
    if (process.env.AGENT_BRAIN_ASK_ONCE === "0") return;
    const asked = (input.tool_input || {}).questions;
    if (!Array.isArray(asked)) return;
    body.questions = asked.map((q) => ({ question: q && q.question, options: ((q && q.options) || []).map((o) => o && o.label) }));
    if (EVENT === "post-ask") body.answers = (input.tool_response && input.tool_response.answers) || (input.tool_input || {}).answers;
    delete body.tool_input;
    delete body.tool_response;
  }
  const deployed = ACTION === "post-tool" ? deploysOf(input, cwd) : null;
  if (deployed) {
    const base = deployBase(deployed);
    Object.assign(body, base);
    body.deploy_state = EVENT === "post-tool-failure" ? "failed" : inBackground(input) ? "running" : "done";
    if (body.deploy_state === "running") {
      body.ends_later = true;
      noteBackground(input, { deploy: base });
    }
  }
  // The arguments of an MCP deploy are the code itself.
  if (/^mcp__/.test(input.tool_name || "")) body.tool_input = {};
  // Neither do the results of the file tools say more than the path, and they hold the whole file.
  if (EVENT === "post-tool" && !shellTool) delete body.tool_response;
  if (EVENT === "post-tool-failure") {
    if (shellTool && !input.is_interrupt) body.error_line = errorLine(body.error).slice(0, 500) || undefined;
    // What an MCP deploy failed with may quote the code or the SQL.
    if (shellTool) body.tool_response = body.error;
    else delete body.tool_response;
    delete body.error;
  }
  if (body.tool_response !== undefined) {
    let s = typeof body.tool_response === "string" ? body.tool_response : JSON.stringify(body.tool_response);
    if (s && s.length > MAX_TOOL_RESPONSE_CHARS) s = s.slice(0, MAX_TOOL_RESPONSE_CHARS);
    body.tool_response = s;
  }
  let edited = EVENT === "post-tool" && !shellTool && editedFile && body.repo_root && isInside(path.resolve(cwd, editedFile), body.repo_root) ? [path.resolve(cwd, editedFile)] : [];
  if (ACTION === "post-tool" && shellTool) {
    const file = snapshotFile(input);
    try {
      const before = JSON.parse(fs.readFileSync(file, "utf8"));
      fs.rmSync(file, { force: true });
      if (!body.repo_root) body.repo_root = before.roots[0].root;
      for (const b of before.roots) {
        const did = commandEffects(b, cfg.defaultBranch);
        // Named as if they were in this step's own checkout: the brain knows paths inside the repository.
        const here = (f) => path.join(body.repo_root, f);
        if (!did.changed.length) continue;
        noteWork(cfg, input.session_id, b.root);
        edited = [...edited, ...did.edited.map((f) => path.join(b.root, f))];
        body.changed_files = [...(body.changed_files || []), ...did.changed.map(here)];
        body.touched = [...(body.touched || []), ...touchedFiles(did.edited.map((f) => path.join(b.root, f))).map((t) => ({ ...t, path: here(path.relative(b.root, t.path)) }))];
        body.restored = [...(body.restored || []), ...did.restored.map(here)];
      }
    } catch {}
  }
  if (EVENT === "post-tool" && editedFile) noteWork(cfg, input.session_id, body.repo_root);
  if (ACTION === "post-tool") noteForClaims(input, EVENT === "post-tool-failure", edited, cwd);
  else if (EVENT === "stop") checkClaim(input);
  else if (EVENT === "session-end") {
    stopWaker(input.session_id);
    dropOldState();
  }
  // Before the brain is asked: a brain that does not answer now may answer the backup in a moment.
  if (EVENT === "session-start") finishOthers(cfg, input.session_id);
  if (EVENT === "session-end" && input.session_id) fs.rmSync(saidFile(input.session_id), { force: true });
  if (["stop", "stop-failure", "session-end"].includes(EVENT)) backupWork(cfg, input.session_id, false);
  else if (ACTION === "post-tool") backupWork(cfg, input.session_id, true);
  if (EVENT === "post-tool-failure" && !body.changed_files && !deployed) {
    if (!body.error_line) return;
    body.failed_only = true;
    delete body.tool_response;
    delete body.tool_input;
  }
  if (EVENT === "post-tool" && /^mcp__/.test(input.tool_name || "") && !deployed) return;

  if (EVENT === "post-tool" && !shellTool && editedFile) body.touched = touchedFiles([path.resolve(cwd, editedFile)]);

  // This program confirms what it printed (see the end of main): the brain must not count a message
  // as seen because it was sent.
  if (EVENT_NAMES[EVENT]) body.inbox_ack = true;
  const post = (action, payload, timeoutMs) =>
    fetch(cfg.workerUrl.replace(/\/+$/, "") + "/hooks/" + encodeURIComponent(cfg.projectId) + "/" + action, {
      method: "POST",
      headers: {
        Authorization: "Bearer " + apiKey,
        "Content-Type": "application/json",
        ...langHeader(),
        ...(input.session_id ? { "X-Session-Id": String(input.session_id) } : {})
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(timeoutMs)
    });
  // A brain that lets every request time out would add its waiting time to each edit: after two in a row
  // the steps of the next minute go on without it.
  const slowFile = pendingPrefix + "slow.json";
  const maySkip = ["pre-edit", "pre-ask", "post-ask", "post-tool", "post-tool-failure"].includes(EVENT);
  const slow = readPending("slow.json");
  if (maySkip && slow && slow.n >= 2 && Date.now() - slow.at < 60 * 1000) return warn(say(
    "az önce yanıt vermedi; bir dakika sorulmuyor",
    "it did not answer a moment ago; not asked for one minute"
  ), body);
  let res;
  try {
    res = await post(ACTION, body, FETCH_TIMEOUT_MS[EVENT]);
  } catch (err) {
    const timedOut = err && err.name === "TimeoutError";
    const msg = timedOut ? say("zaman aşımı", "timeout") : say("bağlantı hatası", "connection error");
    if (timedOut) {
      try {
        writePrivate("slow.json", { n: ((slow && slow.n) || 0) + 1, at: Date.now() });
      } catch {}
    }
    const hint = process.env.CLAUDE_CODE_REMOTE === "true" ? say(
      "; bulut ortamının ağ izin listesinde Worker alan adı olmalı",
      "; the Worker's domain has to be in the network allow list of the cloud environment"
    ) : "";
    return warn(msg + hint, body);
  }
  if (slow) fs.rmSync(path.join(pendingDir(), slowFile), { force: true });
  // 429: Cloudflare turned the request away before the brain saw it (daily request limit of the free plan).
  if (!res.ok) return warn("HTTP " + res.status + (res.status === 429 ? say(
    ", Cloudflare istek sınırı doldu; günlük sınır 00:00 UTC'de sıfırlanır",
    ", the Cloudflare request limit is used up; the daily limit resets at 00:00 UTC"
  ) : ""), body);
  let json = null;
  try {
    json = await res.json();
  } catch {
    return warn(say("geçersiz yanıt", "invalid answer"), body);
  }
  // The new summary arrived: an unsent older one of this session is worth nothing now.
  if (RESENT.includes(EVENT) && json && json.ok !== false) fs.rmSync(path.join(pendingDir(), pendingPrefix + unsentName(input.session_id)), { force: true });
  // The brain answers 200 with ok:false when it failed itself.
  if (!EVENT_NAMES[EVENT] && json && json.ok === false) rememberFailure(String(json.error || say("beyin hatası", "brain error")).slice(0, 200), body);
  if (EVENT_NAMES[EVENT] && json && json.ok === false && typeof json.user_message === "string") {
    tellOnce(say("[Trunkmates UYARI] ", "[Trunkmates WARNING] ") + json.user_message.replace(/\s+/g, " ").slice(0, 400));
  }
  if (EVENT === "session-start") {
    try {
      addNote(cliNote(cfg, input.source));
      addNote(codeMapNote(cfg, json && json.radar, cwd));
    } catch {}
    try {
      addNote(failureNote());
    } catch {}
  }
  const name = EVENT_NAMES[EVENT];
  const hso = json && json.hookSpecificOutput;
  // Only fields from the Claude Code hook output schema are printed.
  const valid = name && hso && typeof hso === "object" && hso.hookEventName === EVENT_NAMES[ACTION];
  // The brain may add context and stop an edit. It must never be able to approve one or change its input.
  const out = { hookEventName: name };
  if (valid && typeof hso.additionalContext === "string") out.additionalContext = hso.additionalContext.slice(0, 20000);
  if (valid && name === "PreToolUse" && (hso.permissionDecision === "deny" || hso.permissionDecision === "ask")) {
    out.permissionDecision = hso.permissionDecision;
    out.permissionDecisionReason = String(hso.permissionDecisionReason || "").slice(0, 20000);
  }
  const locked = EVENT === "pre-edit" && !out.permissionDecision && json && Array.isArray(json.locked_symbols) && touchesLocked(input.tool_input || {}, path.resolve(cwd, editedFile), json.locked_symbols);
  if (locked) {
    out.permissionDecision = "deny";
    out.permissionDecisionReason = [String(locked.message || "").slice(0, 4000), out.additionalContext].filter(Boolean).join("\n\n");
    delete out.additionalContext;
  }
  const ok = Object.keys(out).length > 1;
  if (envNote && name) {
    const base = out.additionalContext || "";
    print({
      ...(envNote.short ? { systemMessage: envNote.short } : {}),
      hookSpecificOutput: {
        ...out,
        additionalContext: [base, envNote.context].filter(Boolean).join("\n\n")
      }
    });
  } else if (ok) {
    print({ hookSpecificOutput: out });
  }
  if (ok && json.inbox_ack) {
    await new Promise((r) => process.stdout.write("", r)); // printed first, then confirmed
    const who = { session_id: input.session_id, agent_id: input.agent_id, task_id: body.task_id };
    try {
      await post("ack", { ...who, ack: json.inbox_ack }, 2000);
    } catch {} // not confirmed: shown again at the next step
  }
  if (EVENT === "session-start" || EVENT === "stop") await resendPending(post);
}

main().catch((err) => warn(say(
  "beklenmeyen hata: " + (err && err.message ? err.message : String(err)),
  "unexpected error: " + (err && err.message ? err.message : String(err))
)));
`;

/** MCP tools that put something live (a matcher with other characters than letters and "|" is a regular expression). */
const MCP_DEPLOYS = "mcp__.+__(apply_migration|deploy_edge_function)";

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
    // The waker also starts here: a resumed session has no Stop until its next turn ends.
    SessionStart: [group("session-start"), { hooks: [agentBrainWakeHook()] }],
    SubagentStart: [group("subagent-start")],
    PreToolUse: [group("pre-edit", "Edit|MultiEdit|Write|NotebookEdit"), group("pre-bash", "Bash|PowerShell"), group("pre-bash", MCP_DEPLOYS), group("pre-ask", "AskUserQuestion")],
    UserPromptSubmit: [group("prompt")],
    PostToolUse: [group("post-tool", "Edit|MultiEdit|Write|NotebookEdit|Bash|PowerShell"), group("post-tool", MCP_DEPLOYS), group("post-ask", "AskUserQuestion")],
    PostToolUseFailure: [group("post-tool-failure", "Bash|PowerShell"), group("post-tool-failure", MCP_DEPLOYS)],
    // Two Stop hooks: the synchronous turn-end heartbeat, and the idle-session waker that keeps
    // polling in the background (asyncRewake; see wake-script.ts).
    Stop: [group("stop"), { hooks: [agentBrainWakeHook()] }],
    // A turn that ends with an API error (usage limit) fires StopFailure instead of Stop.
    StopFailure: [group("stop-failure")],
    PostCompact: [group("post-compact")],
    SubagentStop: [group("subagent-stop")],
    SessionEnd: [group("session-end")]
  };
}
