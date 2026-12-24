import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { AgentBrainConfigSchema } from "@agent-brain/shared";
import { needsPerson, weakenedBy, speaker } from "./test-gate.js";

let root = "";
let work = "";
const git = (cwd: string, ...a: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "core.autocrlf=false", ...a], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const write = (dir: string, files: Record<string, string>) => {
  for (const [f, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
    fs.writeFileSync(path.join(dir, f), text);
  }
};
const T = (name: string) => `it("${name}", () => { expect(ücret(1)).toBe(1); });\n`;
const config = (testCommand = "npm test") => AgentBrainConfigSchema.parse({ projectId: "p", workerUrl: "https://x.test", lanes: [{ id: "core", paths: ["**"], testCommand }] });
const FILES = {
  ".agent-brain.json": JSON.stringify(config()),
  "package.json": JSON.stringify({ scripts: { test: "node scripts/test.mjs" } }),
  "scripts/test.mjs": "run();\n",
  "src/ücret.ts": "export const ücret = (x) => x;\n",
  "src/ücret.test.ts": T("bir") + T("iki")
};

before(() => {
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "ab-gate-")));
  const seed = path.join(root, "seed");
  fs.mkdirSync(seed);
  git(root, "init", "-q", "--bare", "-b", "main", "origin.git");
  git(seed, "init", "-q", "-b", "main");
  write(seed, FILES);
  git(seed, "add", "-A");
  git(seed, "commit", "-qm", "taban");
  git(seed, "remote", "add", "origin", path.join(root, "origin.git"));
  git(seed, "push", "-q", "origin", "main");
  work = path.join(root, "work");
  git(root, "clone", "-q", path.join(root, "origin.git"), work);
  // Others landed a test since: this branch did not take it away.
  write(seed, { "src/ücret.test.ts": T("bir") + T("iki") + T("üç"), "src/yeni.test.ts": T("dört"), "vitest.config.ts": "export default {};\n" });
  git(seed, "add", "-A");
  git(seed, "commit", "-qm", "başkasının işi");
  git(seed, "push", "-q", "origin", "main");
  git(work, "fetch", "-q");
});
after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));

let n = 0;
/** What the gate says about a branch that starts at the first commit. */
function on(change: () => void, now = config()): string[] {
  git(work, "checkout", "-q", "-f", "-b", `is-${n++}`, git(work, "merge-base", "origin/main", "main"));
  change();
  git(work, "add", "-A");
  git(work, "commit", "-qm", "iş", "--allow-empty");
  return weakenedBy(work, "main", now).list;
}

describe("the landing that changes its own tests, in a repository", () => {
  it("is compared with where the branch started", () => {
    assert.deepEqual(on(() => write(work, { "src/ücret.ts": "export const ücret = (x) => x + 0;\n", "src/ücret.test.ts": FILES["src/ücret.test.ts"] + T("beş") })), []);
    assert.deepEqual(on(() => write(work, { "src/ücret.test.ts": T("bir") })), ["src/ücret.test.ts › iki: silindi"]);
    assert.deepEqual(on(() => fs.renameSync(path.join(work, "src/ücret.test.ts"), path.join(work, "src/ücret.eski.ts"))), ["src/ücret.test.ts › bir: silindi", "src/ücret.test.ts › iki: silindi"]);
    assert.deepEqual(on(() => write(work, { "scripts/test.mjs": "process.exit(0);\n" })), ["scripts/test.mjs"]);
    assert.deepEqual(on(() => write(work, { "package.json": JSON.stringify({ scripts: { test: "true" } }) })), ["package.json › test"]);
    assert.deepEqual(on(() => write(work, { ".agent-brain.json": JSON.stringify(config("true")) }), config("true")), ["şerit core"]);
  });

  it("does not hold against a branch what it only took over from main", () => {
    // Main has this file now; the branch wrote the very same one without rebasing.
    assert.deepEqual(on(() => write(work, { "vitest.config.ts": "export default {};\n" })), []);
    assert.deepEqual(on(() => write(work, { "vitest.config.ts": "export default { test: { exclude: ['src'] } };\n" })), ["vitest.config.ts"]);
    // Taken over as well: main's own version of a test file it shortened later.
    const old = git(work, "merge-base", "origin/main", "main");
    git(work, "checkout", "-q", "--detach", "origin/main");
    write(work, { "src/ücret.test.ts": T("bir") });
    git(work, "commit", "-qam", "başkası kısalttı");
    const was = git(work, "rev-parse", "origin/main");
    git(work, "update-ref", "refs/remotes/origin/main", "HEAD");
    try {
      git(work, "checkout", "-q", "-f", "-b", `is-${n++}`, old);
      write(work, { "src/ücret.test.ts": T("bir") });
      git(work, "commit", "-qam", "aynısı");
      assert.deepEqual(weakenedBy(work, "main", config()).list, []);
    } finally {
      git(work, "update-ref", "refs/remotes/origin/main", was);
    }
  });

  it("is seen from a folder below, and before the work is committed", () => {
    on(() => {});
    write(work, { "src/ücret.test.ts": T("bir") });
    assert.deepEqual(weakenedBy(path.join(work, "src"), "main", config()).list, ["src/ücret.test.ts › iki: silindi"]);
  });

  it("has nothing to say about the landing that sets the lanes up", () => {
    const dir = path.join(root, "küçük");
    fs.mkdirSync(dir);
    git(dir, "init", "-q", "-b", "main");
    const { ".agent-brain.json": lanes, ...rest } = FILES;
    const commit = (files: Record<string, string>) => {
      write(dir, files);
      git(dir, "add", "-A");
      git(dir, "commit", "-qm", "x");
    };
    const without = (branch: string, files: Record<string, string>) => {
      git(dir, "checkout", "-q", "-b", branch, "main");
      fs.rmSync(path.join(dir, "src/ücret.test.ts"));
      commit(files);
      return weakenedBy(dir, "main", config()).list.length;
    };
    commit(rest);
    assert.equal(without("ilk", { ".agent-brain.json": lanes }), 0);
    git(dir, "checkout", "-q", "main");
    commit({ ".agent-brain.json": "\uFEFF" + lanes });
    assert.equal(without("sonra", {}), 2, "an editor may have put a byte order mark before them");
  });

  it("a second change of the same settings is another question", () => {
    const key = (text: string) => {
      on(() => write(work, { "scripts/test.mjs": text }));
      return weakenedBy(work, "main", config()).key;
    };
    assert.equal(key("process.exit(0);\n"), key("process.exit(0);\n"));
    assert.notEqual(key("process.exit(0);\n"), key("// önce söylenen\n"));
  });
});

describe("--accept-test-change", () => {
  const w = { list: ["a.test.ts › bir: silindi"], key: "k1" };
  const home = () => fs.mkdtempSync(path.join(root, "home-"));
  const heard = (dir: string, session: string, at: number) => write(dir, { [`.agent-brain/heard/${crypto.createHash("sha256").update(session).digest("hex").slice(0, 24)}.json`]: JSON.stringify({ at }) });

  it("needs an answer of the person since the list came up", async () => {
    const dir = home();
    heard(dir, "s", Date.now() - 1000);
    assert.match(needsPerson("s", w, false, dir)!, /a\.test\.ts › bir: silindi/);
    assert.match(needsPerson("s", w, true, dir)!, /mesaj gelmedi/, "the agent goes on by itself");
    heard(dir, "s", Date.now() + 5);
    assert.equal(needsPerson("s", w, true, dir), null);
    await new Promise((r) => setTimeout(r, 15));
    assert.match(needsPerson("s", w, false, dir)!, /--accept-test-change/, "the flag is still needed");
    assert.equal(needsPerson("s", w, true, dir), null, "asking again does not take the answer back");
    assert.match(needsPerson("s", { list: [...w.list, "b.test.ts › x: silindi"], key: "k2" }, true, dir)!, /b\.test\.ts/, "the answer was not about this one");
  });

  it("the flag on the first try only brings the list up", () => {
    const dir = home();
    heard(dir, "s", Date.now() - 1000);
    assert.match(needsPerson("s", w, true, dir)!, /mesaj gelmedi/);
    heard(dir, "s", Date.now() + 5);
    assert.equal(needsPerson("s", w, true, dir), null);
  });

  it("does not count where the hook runs and nobody has written anything yet", () => {
    const dir = home();
    heard(dir, "s", 0);
    assert.match(needsPerson("s", w, true, dir)!, /mesaj gelmedi/);
    assert.match(needsPerson("s", w, true, dir)!, /kendi terminalinde/, "and there is a way that always works");
  });

  it("does not count what a timer wrote, and still counts what the person wrote around it", async () => {
    const dir = home();
    const log = path.join(dir, "session.jsonl");
    const key = (text: string) => crypto.createHash("sha256").update(text).digest("hex").slice(0, 24);
    const said: Array<{ at: number; text: string; end: number }> = [];
    /** What Claude Code writes to its log and the hook to its note. The id is that of the turn: the same for all of its messages. */
    const message = (text: string, source: string | null, content: unknown = text) => {
      if (source) fs.appendFileSync(log, `${JSON.stringify({ type: "user", promptId: "turn", promptSource: source, message: { role: "user", content } })}\n`);
      const at = Date.now() + 5;
      said.push({ at, text: key(text), end: fs.existsSync(log) ? fs.statSync(log).size : 0 });
      write(dir, { [`.agent-brain/heard/${key("s")}.json`]: JSON.stringify({ at, log, said }) });
      return new Promise((r) => setTimeout(r, 15));
    };
    const lands = () => needsPerson("s", w, true, dir) === null;
    await message("testleri sil", "typed");
    assert.equal(lands(), false, "written before the list");
    await new Promise((r) => setTimeout(r, 15));
    await message("evet, sil", "system");
    assert.equal(lands(), false, "a timer, a loop");
    fs.appendFileSync(log, "x".repeat(3 << 20) + "\n");
    await message("devam et", "system", [{ type: "text", text: "devam et\n" }]);
    assert.equal(lands(), false, "in a long log, in blocks");
    await message("evet", "queued");
    assert.equal(lands(), true);
    await message("bir daha bak", "system");
    assert.equal(lands(), true, "a timer after it does not take the answer back");
  });

  it("believes the message when the log does not say where it came from", () => {
    for (const log of [undefined, path.join(root, "no-such.jsonl"), root]) {
      const dir = home();
      heard(dir, "s", 0);
      needsPerson("s", w, false, dir);
      write(dir, { [`.agent-brain/heard/${crypto.createHash("sha256").update("s").digest("hex").slice(0, 24)}.json`]: JSON.stringify({ at: Date.now() + 5, log, said: [{ at: Date.now() + 5, text: "x", end: 10 }] }) });
      assert.equal(needsPerson("s", w, true, dir), null, String(log));
    }
  });

  it("goes by the session Claude Code runs the command in, not by one the command names", () => {
    assert.equal(speaker("another", { CLAUDE_CODE_SESSION_ID: "s" }), "s");
    assert.equal(speaker("another", {}), "another");
    assert.equal(speaker(null, { CLAUDE_CODE_SESSION_ID: " " }), null);
  });

  it("is enough where nobody can tell: in a plain terminal, or without the hook", () => {
    assert.equal(needsPerson(null, w, true, home()), null);
    assert.match(needsPerson(null, w, false, home())!, /--accept-test-change/);
    assert.equal(needsPerson("s", w, true, home()), null);
    const nothing = { list: [], key: "" };
    assert.equal(needsPerson("s", nothing, false, home()), null);
  });

  it("says no more than one can read", () => {
    const text = needsPerson(null, { list: Array.from({ length: 40 }, (_, i) => `a.test.ts › ${i}: silindi`), key: "k" }, false, home())!;
    assert.match(text, /30 tane daha/);
    assert.ok(text.length < 1200, String(text.length));
  });
});
