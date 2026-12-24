import { plural, say } from "@agent-brain/shared";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AgentBrainConfig } from "@agent-brain/shared";
import type { BrainClient } from "./client.js";
import { type CapturedPatch, applyPatchText, captureHandoffPatch, getBaseMainSha, getRepoRoot, hasOriginRemote, runGit, secretsToShare, tryRunGit } from "./git.js";
import { fetchHandoffPatch } from "./handoff-patch.js";
import { plainText } from "./resume-text.js";

/**
 * A limit, a closed laptop or a cloud machine that is thrown away takes what was not pushed with it.
 * The hooks note every work tree a session changed (`~/.agent-brain/work/<session>/`), and at the end
 * of a turn `backup-work` sends what origin does not have. `recover` opens it again.
 */

/**
 * One noted work tree. The hook writes `root`, `session`, `project` and `dirty_at`. A work tree has a backup for each state its
 * work can be put aside in: the branch it is on, the newest stash of that branch, the files that had to
 * stay out. Changing the branch or stashing would otherwise replace the backup of work that is nowhere else.
 */
interface Noted {
  root: string;
  dirty_at: number;
  session?: string;
  project?: string;
  places?: Record<string, Place>;
  /** Digest of the one backup older versions made of a work tree. */
  sent?: string;
}
interface Place {
  digest: string;
  branch: string | null;
  /** Files that stayed out of it. */
  out: string[];
  head: string;
  /** Uncommitted changes were in it. */
  dirty: boolean;
  at: number;
}

/** A small change in a large text file is small; only when all of it is too much do the large files stay out. */
const FILE_LIMITS = [8 * 1024 * 1024, 256 * 1024];
const MAX_PATCH_BYTES = 4 * 1024 * 1024;

const sha = (s: string) => crypto.createHash("sha256").update(s).digest("hex");
export const workDir = (sessionId: string, home = os.homedir()) => path.join(home, ".agent-brain", "work", sha(sessionId).slice(0, 24));

/** Everything here that origin does not have. Files with a key or a list of people in them stay out, and are named. */
export function captureUnpushed(root: string, defaultBranch: string): { base: string; captured: CapturedPatch } {
  const base = getBaseMainSha(defaultBranch, root);
  const none: CapturedPatch = { patch: "", files: [], skipped: [] };
  // Committed and pushed: origin is the backup.
  const pushed = hasOriginRemote(root) && runGit(["rev-list", "--max-count=1", "HEAD", "--not", "--remotes=origin"], root) === "";
  if (pushed && runGit(["status", "--porcelain", "--untracked-files=normal"], root) === "") return { base, captured: none };
  const leaveOut = new Map<string, string>();
  let captured = none;
  const take = () => {
    for (const maxFileBytes of FILE_LIMITS) {
      captured = captureHandoffPatch(base, root, { maxFileBytes, leaveOut });
      if (Buffer.byteLength(captured.patch) <= MAX_PATCH_BYTES) return;
    }
    throw new Error(say(`yama çok büyük (${Buffer.byteLength(captured.patch)} byte)`, `the patch is too large (${Buffer.byteLength(captured.patch)} bytes)`));
  };
  take();
  const { found, unread } = secretsToShare(captured, base, root, null, true);
  for (const s of found) leaveOut.set(s.file, say(`${s.personal ? "kişisel veriye" : "anahtara"} benziyor (${s.label})`, `looks like ${s.personal ? "personal data" : "a key"} (${s.label})`));
  if (leaveOut.size > 0) {
    take();
    // Looked at again, only what is still in it: a file whose name was read differently is. Then nothing is sent.
    if (secretsToShare({ ...captured, skipped: [] }, base, root, null, true).found.length > 0) throw new Error(say(
      "anahtara benzeyen değer yamadan ayrılamadı",
      "a value that looks like a key could not be separated from the patch"
    ));
  }
  const skipped = captured.skipped.filter((s) => !unread.includes(s.path)).concat(unread.map((p) => ({ path: p, reason: say("çok büyük", "too large") })));
  return { base, captured: { ...captured, skipped } };
}

interface TreeState {
  branch: string | null;
  head: string;
  dirty: boolean;
  /** The newest stash made on this branch. */
  stash: string;
}
const branchOf = (root: string) => tryRunGit(["symbolic-ref", "--short", "-q", "HEAD"], root) || null;
/** Stashes of a branch, newest first: [commit, when it was made]. */
function stashesOf(root: string, branch: string | null): Array<[string, number]> {
  const on = branch ?? "(no branch)";
  return (tryRunGit(["stash", "list", "--format=%H%x09%ct%x09%gs"], root) ?? "")
    .split("\n")
    .map((l) => l.split("\t"))
    .filter(([, , s]) => s && (s.startsWith(`WIP on ${on}: `) || s.startsWith(`On ${on}: `)))
    .map(([id, at]) => [id!, Number(at) * 1000]);
}
function treeState(root: string): TreeState {
  const branch = branchOf(root);
  return {
    branch,
    head: tryRunGit(["rev-parse", "HEAD"], root) ?? "",
    dirty: runGit(["status", "--porcelain", "--untracked-files=normal"], root) !== "",
    stash: stashesOf(root, branch)[0]?.[0] ?? ""
  };
}
const placeId = (root: string, now: TreeState, out: string[]) =>
  sha([os.hostname(), path.resolve(root), now.branch ?? "", now.stash, ...out].join("|")).slice(0, 16);
const onOrigin = (root: string, commit: string) =>
  hasOriginRemote(root) && tryRunGit(["rev-list", "--max-count=1", commit, "--not", "--remotes=origin"], root) === "";

/** Is what this backup holds somewhere else by now? When in doubt it stays, until the brain drops it for its age. */
function isDone(root: string, old: Place, now: TreeState, out: string[]): boolean {
  // Stash times are whole seconds.
  if (stashesOf(root, old.branch).some(([, at]) => at + 1000 > old.at)) return false;
  const here = old.branch !== null && old.branch === now.branch;
  if (here && out.every((f) => old.out.includes(f))) return true; // the current backup, or origin, has all of it
  const tip = (old.branch && tryRunGit(["rev-parse", "--verify", "-q", `refs/heads/${old.branch}`], root)) || old.head;
  if (!tip || !onOrigin(root, tip)) return false;
  return here ? !now.dirty : !old.dirty || tip !== old.head;
}

const commonDir = (cwd: string) => tryRunGit(["rev-parse", "--path-format=absolute", "--git-common-dir"], cwd);

/** A change that waited this long was not sent when its turn ended: the brain or the network was away. */
const LEFT_BEHIND_MS = 15 * 60_000;

/** Other sessions of this project whose last change never reached the brain. They may be gone for good. */
function leftBehind(project: string, home: string): string[] {
  const base = path.join(home, ".agent-brain", "work");
  const sessions = new Set<string>();
  let dirs: string[] = [];
  try {
    dirs = fs.readdirSync(base);
  } catch {
    return [];
  }
  for (const dir of dirs) {
    try {
      for (const name of fs.readdirSync(path.join(base, dir)).filter((n) => n.endsWith(".json"))) {
        const note = JSON.parse(fs.readFileSync(path.join(base, dir, name), "utf8")) as Noted;
        const sent = Math.max(0, ...Object.values(note.places ?? {}).map((p) => p.at));
        if (note.session && note.project === project && note.dirty_at > sent && Date.now() - note.dirty_at > LEFT_BEHIND_MS) sessions.add(note.session);
      }
    } catch {
      // not a note, or gone meanwhile
    }
  }
  return [...sessions].slice(0, 20);
}

/** `cwd` is in the repository the client's project belongs to; a work tree of any other one is not sent. */
export async function runWorkBackup(
  client: Pick<BrainClient, "saveWorkBackup">,
  config: Pick<AgentBrainConfig, "defaultBranch"> & { projectId?: string },
  sessionId: string | null,
  cwd: string,
  home = os.homedir()
): Promise<void> {
  if (!sessionId) throw new Error(say(
    "backup-work bir Claude oturumunda çalışır (oturum kimliği yok).",
    "backup-work runs inside a Claude session (there is no session id)."
  ));
  await backupSession(client, config, sessionId, cwd, home, process.env.AGENT_BRAIN_TASK_ID);
  for (const other of config.projectId ? leftBehind(config.projectId, home) : []) await backupSession(client, config, other, cwd, home);
}

async function backupSession(
  client: Pick<BrainClient, "saveWorkBackup">,
  config: Pick<AgentBrainConfig, "defaultBranch">,
  sessionId: string,
  cwd: string,
  home: string,
  taskId?: string
): Promise<void> {
  const dir = workDir(sessionId, home);
  let names: string[] = [];
  try {
    names = fs.readdirSync(dir).filter((n) => n.endsWith(".json"));
  } catch {
    return; // nothing was changed
  }
  const lock = path.join(dir, "lock");
  try {
    // An earlier run still at it: the note stays, the next turn takes it along.
    if (Date.now() - fs.statSync(lock).mtimeMs < 5 * 60_000) return;
    fs.rmSync(lock, { force: true });
  } catch {
    // free
  }
  const mine = `${process.pid}-${crypto.randomUUID()}`;
  try {
    fs.writeFileSync(lock, mine, { flag: "wx" });
  } catch {
    return; // another one was faster
  }
  const holds = () => {
    try {
      return fs.readFileSync(lock, "utf8") === mine;
    } catch {
      return false;
    }
  };
  const failed: string[] = [];
  try {
    for (const name of names) {
      if (!holds()) return; // took so long that another run began
      fs.utimesSync(lock, new Date(), new Date());
      const file = path.join(dir, name);
      const read = (): Noted | null => {
        try {
          return JSON.parse(fs.readFileSync(file, "utf8")) as Noted;
        } catch {
          return null;
        }
      };
      const note = read();
      const [own, its] = [commonDir(cwd), note && fs.existsSync(note.root) ? commonDir(note.root) : null];
      if (!note || !own || !its || path.relative(own, its) !== "") {
        // The work tree is gone (its last backup stays where it is), or it is not this project's.
        fs.rmSync(file, { force: true });
        continue;
      }
      try {
        const state = treeState(note.root);
        const { base, captured } = captureUnpushed(note.root, config.defaultBranch);
        const after = treeState(note.root);
        if (after.branch !== state.branch || after.head !== state.head || after.stash !== state.stash) continue; // moved on meanwhile: next time
        const digest = captured.patch ? sha(`${base}\n${captured.patch}`) : "";
        // Lock files and the like are never in a backup; what stayed out for its content may have been in the last one.
        const out = captured.skipped.filter((s) => /anahtar|kişisel|büyük|a key|personal|too large/.test(s.reason)).map((s) => s.path).sort();
        const place = placeId(note.root, state, out);
        const places = { ...note.places };
        const send = (at: string, branch: string | null, c: CapturedPatch) =>
          client.saveWorkBackup({
            session_id: sessionId,
            ...(taskId ? { task_id: taskId } : {}),
            place: at,
            label: path.basename(note.root).slice(0, 200) || "repo",
            ...(branch ? { branch: branch.slice(0, 300) } : {}),
            base_sha: base,
            patch_text: c.patch,
            files: c.files.length,
            skipped: c.skipped.slice(0, 50).map((s) => ({ path: s.path.slice(0, 1000), reason: s.reason.slice(0, 300) }))
          });
        const none: CapturedPatch = { patch: "", files: [], skipped: [] };
        const keep = () => {
          const now = read();
          // Changed again meanwhile: the note must outlive this run.
          if (Object.keys(places).length === 0 && now?.dirty_at === note.dirty_at) fs.rmSync(file, { force: true });
          else fs.writeFileSync(file, JSON.stringify({ ...(now ?? note), places, sent: undefined }), { mode: 0o600 });
        };
        if (digest) {
          if (places[place]?.digest !== digest) await send(place, state.branch, captured);
          places[place] = { digest, branch: state.branch, out, head: state.head, dirty: state.dirty, at: Date.now() };
          keep();
        }
        for (const [id, old] of Object.entries(places)) {
          if (digest && id === place) continue;
          if (!isDone(note.root, old, state, out)) continue;
          await send(id, old.branch, none);
          delete places[id];
        }
        if (note.sent) await send(sha(`${os.hostname()}|${path.resolve(note.root)}`).slice(0, 16), null, none);
        keep();
      } catch (err) {
        failed.push(`${path.basename(note.root)}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  } finally {
    if (holds()) fs.rmSync(lock, { force: true });
  }
  if (failed.length > 0) throw new Error(say(`Kod yedeği alınamadı: ${failed.join("; ")}`, `The code could not be backed up: ${failed.join("; ")}`));
}

/** Opens a backup in a work tree of its own, at the commit it was taken from: it always applies there. */
export async function recoverWork(client: Pick<BrainClient, "resumeTask" | "getHandoffPatchChunk">, cwd: string, taskId?: string, which?: string): Promise<void> {
  if (!taskId) throw new Error(say("Kullanım: trunkmates recover <task-id> [yedek]", "Usage: trunkmates recover <task-id> [backup]"));
  const backups = (await client.resumeTask({ task_id: taskId, peek: true })).work_backups ?? [];
  if (backups.length === 0) throw new Error(say(
    `'${taskId}' görevinde kod yedeği yok (origin'e gitmemiş değişiklik kalmamış ya da yedek alınmamış).`,
    `Task '${taskId}' has no code backup (nothing was left that had not reached origin, or no backup was made).`
  ));
  const matches = which ? backups.filter((b) => b.place.startsWith(which) || b.label === which || b.branch === which) : backups;
  if (matches.length !== 1) {
    console.log(`'${taskId}' yedekleri:`);
    for (const b of backups) console.log(plainText(say(
      `  ${b.place.slice(0, 8)}  ${b.label}${b.branch ? ` (${b.branch})` : ""}, ${b.files} dosya, ${new Date(b.updated_at).toLocaleString()}`,
      `  ${b.place.slice(0, 8)}  ${b.label}${b.branch ? ` (${b.branch})` : ""}, ${plural(b.files, "file")}, ${new Date(b.updated_at).toLocaleString()}`
    )));
    if (which) throw new Error(say(`'${which}' tek bir yedeği göstermiyor.`, `'${which}' does not name one single backup.`));
    console.log(say(`Birini seçin: trunkmates recover ${taskId} <kimlik>`, `Pick one: trunkmates recover ${taskId} <id>`));
    return;
  }
  const b = matches[0]!;
  const root = getRepoRoot(cwd);
  const has = () => tryRunGit(["cat-file", "-t", b.base_sha], root) === "commit";
  if (!has()) tryRunGit(["fetch", "origin"], root);
  if (!has()) throw new Error(say(
    `Yedeğin alındığı commit (${b.base_sha.slice(0, 8)}) bu depoda yok. Hiçbir şey değiştirilmedi.`,
    `The commit the backup was made on (${b.base_sha.slice(0, 8)}) is not in this repository. Nothing was changed.`
  ));
  const { text } = await fetchHandoffPatch((offset) => client.getHandoffPatchChunk(taskId, offset, undefined, b.place));
  const main = path.dirname(runGit(["rev-parse", "--path-format=absolute", "--git-common-dir"], root));
  const id = `${b.place.slice(0, 8)}-${new Date(b.updated_at).toISOString().replace(/\D/g, "").slice(0, 14)}`;
  const target = path.join(path.dirname(main), `${path.basename(main)}-worktrees`, `recover-${id}`);
  if (fs.existsSync(target)) throw new Error(say(`Bu yedek zaten açılmış: ${target}`, `This backup is already open: ${target}`));
  fs.mkdirSync(path.dirname(target), { recursive: true });
  runGit(["worktree", "add", "-b", `recover/${id}`, target, b.base_sha], root);
  applyPatchText(text, target);
  console.log(say(
    `[trunkmates] Yedek açıldı: ${target} (dal recover/${id}, ${b.files} dosya, commit'lenmemiş).`,
    `[trunkmates] The backup was opened: ${target} (branch recover/${id}, ${plural(b.files, "file")}, uncommitted).`
  ));
  for (const s of b.skipped) console.log(plainText(say(`  Yedekte yok: ${s.path}: ${s.reason}`, `  Not in the backup: ${s.path}: ${s.reason}`)));
}
