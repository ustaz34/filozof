import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { runWorkBackup } from "./work-backup.js";
import { git, note, repo, type Sent, tmp, write } from "./work-backup.world.js";

describe("work that is put aside keeps its backup", () => {
  /** What the brain holds: the newest patch of each place. */
  function setup() {
    const { root } = repo();
    const home = tmp("home");
    const file = note(home, "s", root);
    const held = new Map<string, Sent>();
    const run = async () => {
      await runWorkBackup({ saveWorkBackup: async (b) => (b.patch_text ? held.set(b.place, b) : held.delete(b.place), { ok: true, task_id: "t" }) }, { defaultBranch: "main" }, "s", root, home);
      return [...held.values()].map((b) => `${b.branch}: ${[...b.patch_text.matchAll(/^\+([^+].*)$/gm)].map((m) => m[1]).join(",")}`).sort();
    };
    return { root, file, run };
  }

  it("on another branch, until it is on origin", async () => {
    const { root, file, run } = setup();
    git(root, "checkout", "-qb", "a");
    write(root, "a.txt", "A\n");
    git(root, "commit", "-qam", "a");
    assert.deepEqual(await run(), ["a: A"]);
    git(root, "checkout", "-q", "main");
    assert.deepEqual(await run(), ["a: A"], "main is clean, but the commit is nowhere else");
    write(root, "b.txt", "B\n");
    assert.deepEqual(await run(), ["a: A", "main: B"]);
    fs.rmSync(path.join(root, "b.txt"));
    git(root, "push", "-q", "origin", "a");
    assert.deepEqual(await run(), []);
    assert.ok(!fs.existsSync(file));
  });

  it("in a stash, and with work begun after it", async () => {
    const { root, run } = setup();
    write(root, "a.txt", "A\n");
    assert.deepEqual(await run(), ["main: A"]);
    git(root, "stash");
    assert.deepEqual(await run(), ["main: A"]);
    write(root, "b.txt", "B\n");
    assert.deepEqual(await run(), ["main: A", "main: B"]);
    git(root, "stash", "pop", "-q");
    assert.deepEqual(await run(), ["main: A,B"]);
    git(root, "checkout", "-q", ".");
    fs.rmSync(path.join(root, "b.txt"));
    assert.deepEqual(await run(), [], "thrown away on purpose");
  });

  it("in a file that had to be left out later", async () => {
    const { root, run } = setup();
    write(root, "k.ts", "ok\n");
    assert.deepEqual(await run(), ["main: ok"]);
    write(root, "k.ts", `ok\nconst k = "${["ghp", "a1B2".repeat(9)].join("_")}";\n`);
    assert.deepEqual(await run(), ["main: ok"]);
    write(root, "b.txt", "B\n");
    assert.deepEqual(await run(), ["main: B", "main: ok"]);
    write(root, "k.ts", "ok 2\n");
    assert.deepEqual(await run(), ["main: B,ok 2"]);
  });

  it("uncommitted on a branch that was left with a stash, although the branch itself is on origin", async () => {
    const { root, run } = setup();
    git(root, "checkout", "-qb", "a");
    git(root, "push", "-q", "origin", "a");
    write(root, "a.txt", "A\n");
    await run();
    git(root, "stash");
    git(root, "checkout", "-q", "main");
    assert.deepEqual(await run(), ["a: A"]);
  });
});
