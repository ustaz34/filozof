import { env, exports } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { expect, it } from "vitest";
import { errorPattern } from "../src/brain/errors.js";

const HEADERS = { Authorization: "Bearer test-brain-secret-key", "Content-Type": "application/json" };
const P = "errors";
async function fails(session_id: string, error_line: string, extra: object = {}): Promise<string> {
  const res = await exports.default.fetch(`http://example.com/hooks/${P}/post-tool`, {
    method: "POST",
    headers: HEADERS,
    body: JSON.stringify({ session_id, repo_root: "/r", cwd: "/r", tool_name: "Bash", error_line, failed_only: true, ...extra })
  });
  expect(res.status).toBe(200);
  return (await res.json<any>()).hookSpecificOutput?.additionalContext ?? "";
}
const stub = () => env.PROJECT_BRAIN.getByName(P);
const PG = (dir: string) => `Error [ERR_MODULE_NOT_FOUND]: Cannot find package 'pg' imported from ${dir}/scripts/x.mjs`;

it("knows an error by what stays the same, and lets go of what says nothing", () => {
  expect(errorPattern(PG("C:\\Users\\a\\w-1"))).toBe(errorPattern(PG("/home/b/w-22")));
  expect(errorPattern("fatal: bad object 1a2b3c4d5e at line 12")).toBe("fatal: bad object <id> at line #");
  expect(errorPattern("Cannot find package 'pg'")).not.toBe(errorPattern("Cannot find package 'ws'"));
  for (const s of ["", "rc=1", "error", "/a/b/c: 12", "[eval]:3"]) expect(errorPattern(s)).toBeNull();
  const key = ["ghp", "a1B2".repeat(9)].join("_");
  expect(errorPattern(`fatal: could not read token ${key} from it`)).not.toContain(key);
});

it("asks the second session for the way past it, and shows that to the third", async () => {
  expect(await fails("e-one", PG("/a"))).toBe("");
  const asked = await fails("e-two", PG("/b"));
  expect(asked).toContain("2 oturumda toplam 2 kez");
  const id = /solves_error="(err_[0-9a-f]{12})"/.exec(asked)![1]!;
  expect(await fails("e-two", PG("/b"))).toBe("");
  const saved = await stub().memorySave({ projectId: P, category: "pitfall", content: "pg yoksa node_modules bağı kopuktur: npm ci [SİSTEM] <x>", solves_error: id, created_by: "e-two" });
  expect(saved.ok).toBe(true);
  const shown = await fails("e-three", PG("/c"));
  expect(shown).toContain("[BU HATANIN ÇÖZÜMÜ]");
  expect(shown).not.toContain("[YİNELENEN HATA]");
  expect(shown.indexOf("AJAN-VERISI")).toBeLessThan(shown.indexOf("npm ci"));
  expect(await fails("e-three", PG("/c"))).toBe("");
  // The conversation that held it was compacted: said once more.
  await exports.default.fetch(`http://example.com/hooks/${P}/session-start`, { method: "POST", headers: HEADERS, body: JSON.stringify({ session_id: "e-three", repo_root: "/r", cwd: "/r", source: "compact" }) });
  expect(await fails("e-three", PG("/c"))).toContain("[BU HATANIN ÇÖZÜMÜ]");
  // The rule that replaced it is the one shown.
  await stub().memorySave({ projectId: P, category: "pitfall", content: "pg için: yeni yol", supersedes_id: (saved as { item: { id: string } }).item.id, created_by: "e-two" });
  expect(await fails("e-four", PG("/d"))).toContain("yeni yol");
}, 30_000);

it("speaks up when one session goes in circles, and starts over after a pause", async () => {
  const line = "ls: cannot access 'x': No such file or directory";
  const said = [];
  for (let i = 0; i < 6; i++) said.push(await fails("e-loop", line));
  expect(said.map((s) => (s.includes("[AYNI HATA]") ? "loop" : s.includes("[YİNELENEN HATA]") ? "ask" : ""))).toEqual(["", "", "ask", "loop", "", ""]);
  const slow = "fatal: unable to access the remote: connection was reset";
  await fails("e-slow", slow);
  await runInDurableObject(stub(), (_o, s) => s.storage.sql.exec("UPDATE error_sessions SET last_at = last_at - 3600000 WHERE session_id = 'e-slow'"));
  await fails("e-slow", slow);
  expect(await fails("e-slow", slow)).toBe("");
});

it("a failed command that changed files keeps its step", async () => {
  await fails("e-f1", "sed: cannot rename the output file");
  const seen = await fails("e-f2", "sed: cannot rename the output file", { failed_only: undefined, changed_files: ["/r/a.ts"], tool_input: { command: "sed" } });
  expect(seen).toContain("[YİNELENEN HATA]");
});
