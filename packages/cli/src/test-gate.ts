import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { type AgentBrainConfig, AgentBrainConfigSchema, say } from "@agent-brain/shared";
import { filesAt, getBaseMainSha, getChangedFilesAgainstBase, getRepoRoot, hasOriginRemote, splitNul, tryRunGit } from "./git.js";
import { changedTests, isLaneName } from "./project-guards.js";
import { testTools, weakerTests } from "./weaker-tests.js";

/** What a landing changes about its own tests; `key` stands for exactly these changes. */
export interface Weakened {
  list: string[];
  key: string;
}

const READ = /\.([cm]?[jt]sx?|vue|svelte|astro|dart|lua|py|go|rs|java|kts?|scala|groovy|cs|fs|swift|php|rb|exs?|cr|cpp|cc|cxx|c|h|hpp|m|sql|sh|jsonc?|toml|ini|cfg|xml|dist|conf|ya?ml)$|(^|\/)\.[\w.]+$/;

/** Compared with the commit the branch started from: what others landed since is not this landing's doing. */
export function weakenedBy(cwd: string, defaultBranch: string, now: AgentBrainConfig): Weakened {
  const root = getRepoRoot(cwd);
  const base = getBaseMainSha(defaultBranch, root);
  const all = getChangedFilesAgainstBase(defaultBranch, root);
  // Also what is not committed yet: a deleted file may still be in the index.
  const index = splitNul(tryRunGit(["ls-files", "-z"], root) ?? "");
  // A file that is just as main has it today was taken over, not changed.
  const tip = tryRunGit(["rev-parse", "--verify", "--quiet", `${hasOriginRemote(root) ? "origin/" : ""}${defaultBranch}^{commit}`], root);
  const others = tip && tip !== base ? tryRunGit(["diff", "--name-only", "--no-renames", "-z", tip], root) : null;
  const differs = new Set([...splitNul(others ?? ""), ...all.filter((f) => others === null || (fs.existsSync(path.join(root, f)) && !index.includes(f)))]);
  const taken = new Set(all.filter((f) => !differs.has(f)));
  const changed = all.filter((f) => differs.has(f));
  const was = splitNul(tryRunGit(["ls-tree", "-r", "-z", "--name-only", "--full-tree", base], root) ?? "").filter((f) => !taken.has(f)).concat([...taken].filter((f) => fs.existsSync(path.join(root, f))));
  const read = (f: string) => {
    try {
      return fs.readFileSync(path.join(root, f), "utf8");
    } catch {
      return null;
    }
  };
  const here = new Set(index);
  for (const f of all) {
    if (fs.existsSync(path.join(root, f))) here.add(f);
    else here.delete(f);
  }
  const tracked = [...here];
  const known = new Set(was);
  const then = filesAt(base, [".agent-brain.json", ...new Set([...changed.filter((f) => known.has(f)), ...was.filter((f) => !here.has(f))])].filter((f) => READ.test(f)), root);
  const before = (f: string) => (taken.has(f) ? read(f) : (then.get(f) ?? null));
  let old: AgentBrainConfig;
  try {
    old = AgentBrainConfigSchema.parse(JSON.parse((before(".agent-brain.json") ?? "").replace(/^\uFEFF/, "")));
  } catch {
    return { list: [], key: "" }; // no lanes in the base commit: this landing sets them up
  }
  const landing = { was, now: tracked, changed, before, read };
  const settings = [...changedTests(before, now, changed, tracked, read), ...testTools(old, landing)];
  const list = [...new Set([...settings, ...weakerTests(landing)])];
  if (list.length === 0) return { list, key: "" };
  // The name of a changed setting does not say what it is now.
  const contents = settings.map((s) => (isLaneName(s) ? read(".agent-brain.json") : read(s.split(" › ")[0]!)));
  return { list, key: crypto.createHash("sha256").update(JSON.stringify([list, contents])).digest("hex") };
}

/** The session a landing runs in: the one Claude Code gives its commands, before any that a command names itself. */
export const speaker = (named: string | null, env: NodeJS.ProcessEnv = process.env): string | null => env.CLAUDE_CODE_SESSION_ID?.trim() || named;

const stateFile = (home: string, kind: string, session: string) => path.join(home, ".agent-brain", kind, `${crypto.createHash("sha256").update(session).digest("hex").slice(0, 24)}.json`);
const readJson = <T>(file: string): T | null => {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")) as T;
  } catch {
    return null;
  }
};

interface Heard {
  at?: number;
  log?: string;
  said?: Array<{ at: number; text: string; end: number }>;
}
const LOG_WINDOW = 1 << 20;
/** The log of the session says that Claude Code wrote this message itself: a timer, a loop. */
function automatic(log: string, message: { text: string; end: number }): boolean {
  try {
    const fd = fs.openSync(log, "r");
    try {
      const from = Math.max(0, message.end - LOG_WINDOW);
      const part = Buffer.alloc(2 * LOG_WINDOW);
      for (const line of part.toString("utf8", 0, fs.readSync(fd, part, 0, part.length, from)).split("\n")) {
        if (!line.includes('"promptSource":"system"')) continue;
        try {
          const content = (JSON.parse(line) as { message?: { content?: string | Array<{ text?: string }> } }).message?.content;
          const text = typeof content === "string" ? content : (content ?? []).map((c) => c.text ?? "").join("\n");
          if (crypto.createHash("sha256").update(text.trim()).digest("hex").slice(0, 24) === message.text) return true;
        } catch {} // the window begins or ends in this line
      }
    } finally {
      fs.closeSync(fd);
    }
  } catch {} // no log to read
  return false;
}
function heardSince(heard: Heard, at: number): boolean {
  if (!(heard.at! > at)) return false;
  const { log, said } = heard;
  // An answered question has no message to look for.
  if (!log || !Array.isArray(said)) return true;
  return said.some((m) => m.at > at && !automatic(log, m));
}

/**
 * Why this landing has to wait for the person; null when it may go on. `--accept-test-change` says that
 * they agreed, and an agent can write it as well as anybody: in a session with the hook, which leaves a
 * note from the start, it counts only when they wrote something after the list first came up.
 */
export function needsPerson(session: string | null, w: Weakened, accepted: boolean, home = os.homedir()): string | null {
  if (w.list.length === 0) return null;
  const heard = session ? readJson<Heard>(stateFile(home, "heard", session)) : null;
  if (session && heard?.at !== undefined) {
    const file = stateFile(home, "test-change", session);
    const asked = readJson<{ key?: string; at?: number }>(file);
    const same = asked?.key === w.key && typeof asked.at === "number";
    if (accepted && same && heardSince(heard, asked.at!)) return null;
    if (!same) {
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      fs.writeFileSync(file, JSON.stringify({ key: w.key, at: Date.now() }), { mode: 0o600 });
    }
  } else if (accepted) return null;
  const more = w.list.length > 10 ? say(`\n  … ve ${w.list.length - 10} tane daha`, `\n  … and ${w.list.length - 10} more`) : "";
  return (
    say(
      `Bu iniş, kendisini sınayan testleri de değiştiriyor:\n${w.list.slice(0, 10).map((s) => `  - ${s}`).join("\n")}${more}\n` +
    (accepted
      ? "--accept-test-change kullanıcının onayıyla geçer, ama bu liste çıktığından beri bu oturumda kullanıcıdan bir mesaj gelmedi. Listeyi ve nedenini kullanıcıya gösterip cevabını bekleyin, sonra aynı komutu yeniden çalıştırın; kullanıcı komutu kendi terminalinde de çalıştırabilir."
      : "Ajan bunu kendi kararıyla geçemez. Testi geri koyun; gerçekten değişmesi gerekiyorsa listeyi ve nedenini kullanıcıya gösterin. Onaylarsa komutu --accept-test-change ile çalıştırın."),
      `This landing also changes the tests that check it:\n${w.list.slice(0, 10).map((s) => `  - ${s}`).join("\n")}${more}\n${(accepted
      ? "--accept-test-change goes through with the user's approval, but the user has sent no message in this session since this list came up. Show the user the list and the reason, wait for the answer, then run the same command again; the user can also run it in their own terminal."
      : "An agent cannot pass this on its own decision. Put the test back; if it really has to change, show the user the list and the reason. If the user approves, run the command with --accept-test-change.")}`
    )
  );
}
