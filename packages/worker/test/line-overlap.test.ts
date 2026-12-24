import { env, exports } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { overlapOf, readLineChanges } from "../src/brain/line-overlap.js";

const HEADERS = { Authorization: "Bearer test-brain-secret-key", "Content-Type": "application/json" };
const P = "line-overlap";
const BASE = "a".repeat(40);
async function call(url: string, body: unknown) {
  const res = await exports.default.fetch(`http://example.com/${url}`, { method: "POST", headers: HEADERS, body: JSON.stringify(body) });
  expect(res.status).toBe(200);
  return res.json<Record<string, any>>();
}
/** `lines`: the hunk as git writes it. */
const diff = (path: string, header: string, lines: string[], extra = "") =>
  `diff --git a/${path} b/${path}\n${extra}index 1..2 100644\n--- ${extra ? "/dev/null" : `a/${path}`}\n+++ b/${path}\n@@ ${header} @@\n${lines.join("\n")}\n`;
const RATE = (to: string) => diff("src/rate.ts", "-10,3 +10,3", [" export function rate() {", "-  return DEFAULT_RATE;", `+  return ${to};`, " }"]);
const start = (session_id: string) => call(`hooks/${P}/session-start`, { session_id, repo_root: "/r", cwd: "/r" });
const place = (name: string) => Array.from(name, (c) => c.charCodeAt(0).toString(16).padStart(2, "0")).join("").padEnd(16, "0").slice(0, 16);
const save = (session_id: string, patch_text: string, extra: object = {}) =>
  call(`api/${P}/work-backup`, { session_id, place: place(session_id), label: "app", branch: `dal-${session_id}`, base_sha: BASE, patch_text, files: 1, skipped: [], ...extra });
const next = async (session_id: string): Promise<string> =>
  (await call(`hooks/${P}/post-tool`, { session_id, repo_root: "/r", cwd: "/r", tool_name: "Bash", tool_input: { command: "ls" } })).hookSpecificOutput?.additionalContext ?? "";
const one = (patch: string) => readLineChanges(patch)[0]!;

describe("two sessions on the same lines", () => {
  it("reads which lines a patch changes", () => {
    const [f, g] = readLineChanges(
      diff("a b.ts", "-1,5 +1,6", [" one", "-two", "+TWO", " three", " four", "+--- added", "+++ five", " five"]) +
        "diff --git a/i.png b/i.png\nindex 1..2 100644\nGIT binary patch\nliteral 3\nKcmZ\n\n" +
        diff("new.ts", "-0,0 +1 @@ export", ["+x", "\\ No newline at end of file"], "new file mode 100644\n")
    );
    expect(f).toMatchObject({ path: "a b.ts", created: false, changes: [{ at: 2, len: 1, old: ["two"], new: ["TWO"], near: ["one", "three"] }, { at: 5, len: 0, new: ["--- added", "++ five"], near: ["four", "five"] }] });
    expect(g).toMatchObject({ path: "new.ts", created: true, changes: [{ at: 1, len: 0, new: ["x"] }] });
  });

  it("agrees with git on what merges", () => {
    const at = (n: number, to = "x") => one(diff("f", `-${n},1 +${n},1`, ["-line of the base", `+${to}`]));
    expect(overlapOf(at(3), at(3, "y"), true)).not.toBeNull();
    expect(overlapOf(at(3), at(4, "y"), true)).not.toBeNull();
    expect(overlapOf(at(3), at(5, "y"), true)).toBeNull();
    expect(overlapOf(at(3), at(3), true)).toBeNull();
    // Another base: the numbers say nothing, the text does.
    expect(overlapOf(at(3), at(90, "y"), false)).not.toBeNull();
    const brace = (n: number, to: string) => one(diff("f", `-${n},1 +${n},1`, ["-  }", `+${to}`]));
    expect(overlapOf(brace(3, "a"), brace(3, "b"), false)).toBeNull();
  });

  it("tells the second one, once, what the first one made of the line", async () => {
    await start("l-one");
    await start("l-two");
    await save("l-one", RATE("0.15"));
    await save("l-two", RATE("0.20"));
    expect(await next("l-one")).not.toContain("DEFAULT_RATE");
    const told = await next("l-two");
    expect(told).toContain(`src/rate.ts "return DEFAULT_RATE;": onda "return 0.15;" oldu`);
    expect(told).toContain("'l-one' oturumu (dal-l-one)");
    expect(told.indexOf("AJAN-VERISI")).toBeLessThan(told.indexOf("DEFAULT_RATE"));
    await save("l-two", RATE("0.25"));
    expect(await next("l-two")).not.toContain("DEFAULT_RATE");
  }, 30_000);

  it("says nothing about the same change, landed work, its own work trees or another place in the file", async () => {
    for (const s of ["m-one", "m-same", "m-far", "m-late"]) await start(s);
    const path = "src/other.ts";
    const change = (n: number, to: string) => diff(path, `-${n},1 +${n},1`, ["-  return SOMETHING_ELSE;", `+  return ${to};`]);
    await save("m-one", change(10, "1"));
    await save("m-one", change(10, "2"), { place: "22222222" });
    await save("m-same", change(10, "1"), { place: "33333333" });
    await save("m-far", change(200, "3"));
    expect(await next("m-one")).not.toContain("SOMETHING_ELSE");
    expect(await next("m-far")).not.toContain("SOMETHING_ELSE");
    // m-same makes the same change as one tree of m-one, and another one than the second.
    expect(await next("m-same")).toContain(`onda "return 2;" oldu`);
    for (const [s, at] of [["m-one", place("m-one")], ["m-one", "22222222"], ["m-same", "33333333"], ["m-far", place("m-far")]] as const) await save(s, "", { place: at });
    await save("m-late", change(10, "9"));
    expect(await next("m-late")).not.toContain("SOMETHING_ELSE");
    const left = await runInDurableObject(env.PROJECT_BRAIN.getByName(P), (_o, s) => s.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM work_lines WHERE file_path = ?", path).one().n);
    expect(left).toBe(1);
  }, 30_000);

  it("keeps keys out of what it shows, and points to the backup when nobody is there", async () => {
    await start("k-one");
    await start("k-two");
    const key = ["ghp", "a1B2".repeat(9)].join("_");
    const change = (to: string) => diff("src/key.ts", "-1,1 +1,1", ["-const token = readToken();", `+${to}`]);
    const { task_id } = await save("k-one", change(`const token = "${key}";`));
    await call(`hooks/${P}/session-end`, { session_id: "k-one", repo_root: "/r", cwd: "/r" });
    await save("k-two", change("const token = null;"));
    const told = await next("k-two");
    expect(told).toContain("readToken");
    expect(told).not.toContain(key);
    expect(told).toContain(`trunkmates recover ${task_id}`);
    const sql = <T,>(fn: (sql: SqlStorage) => T) => runInDurableObject(env.PROJECT_BRAIN.getByName(P), (_o, s) => fn(s.storage.sql));
    expect(JSON.stringify(await sql((q) => q.exec("SELECT * FROM work_lines").toArray()))).not.toContain(key);
    // Two tasks of one session are one pair of hands.
    await start("k-own");
    await sql((q) => q.exec("UPDATE tasks SET owner_session_id = 'k-own' WHERE task_id IN (SELECT task_id FROM work_lines WHERE file_path = 'src/key.ts')").toArray());
    await save("k-own", change("const token = 1;"), { task_id: undefined, place: "44444444" });
    await sql((q) => q.exec("DELETE FROM peer_notes").toArray());
    await save("k-own", change("const token = 2;"), { place: "55555555" });
    expect(await next("k-own")).not.toContain("readToken");
  }, 30_000);
});
