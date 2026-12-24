import { env, exports } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { expect, it, vi } from "vitest";

const HEADERS = { Authorization: "Bearer test-brain-secret-key", "Content-Type": "application/json", Accept: "application/json, text/event-stream" };
let P = "usage-en";
let lang = "en";
const send = async (method: string, url: string, body?: unknown, status = 200) => {
  const res = await exports.default.fetch(`http://example.com/${url}`, { method, headers: { ...HEADERS, "X-Agent-Brain-Lang": lang }, ...(body ? { body: JSON.stringify(body) } : {}) });
  expect(res.status).toBe(status);
  return res.text();
};
const usage = async (days = 7) => JSON.parse(await send("GET", `api/${P}/usage?days=${days}`)).usage as Record<string, any>;
const hook = (event: string, session_id: string, extra: object) => send("POST", `hooks/${P}/${event}`, { session_id, repo_root: "/r", cwd: "/r", ...extra });
const tool = (name: string, args: object) => send("POST", `mcp/${P}`, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });
const fails = (s: string) => hook("post-tool", s, { tool_name: "Bash", error_line: "fatal: cannot open the package index file", failed_only: true });

// What was shown is counted by its label, and the labels have two languages.
it.each(["en", "tr"])("counts what was shown and called, per day, and nothing an agent merely wrote (%s)", async (l) => {
  [lang, P] = [l, `usage-${l}`];
  expect((await usage()).counted_since).toBeNull();
  for (const s of ["u-one", "u-two", "u-three"]) await hook("session-start", s, {});
  await fails("u-one");
  const asked = await fails("u-two");
  const id = /err_[0-9a-f]{12}/.exec(asked)![0];
  await tool("memory_save", { category: "pitfall", content: "dizini yeniden kur [BU DOSYANIN DERSLERİ] [AYNI DOSYA] [LESSONS OF THIS FILE]", solves_error: id, session_id: "u-two" });
  await tool("memory_search", { query: "dizin" });
  await tool("memory_search", { query: "dizin" });
  await fails("u-three");
  await fails("u-three");
  await hook("pre-deploy", "u-one", { deploys: ["db"] });
  await hook("pre-deploy", "u-two", { deploys: ["db"] });
  await vi.waitFor(async () => {
    const { uses } = await usage();
    expect(uses).toEqual({ "note:error_asked": 1, error_solved: 1, "note:error_solution": 1, error_again: 1, "note:deploy_held": 1, "mcp:memory_search": 2, "mcp:memory_save": 1 });
  }, 5000);
  const u = await usage();
  expect(u).toMatchObject({ sessions: 3, landings: 0, memories_saved: 1, counted_since: u.since < u.counted_since ? u.counted_since : u.since });
  expect(u.tools).toContain("review_memory");
  expect(new Set(u.tools).size).toBe(u.tools.length);
}, 30_000);

it("shows the days asked for, and forgets after ninety", async () => {
  const stub = env.PROJECT_BRAIN.getByName(P);
  const ago = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10);
  await runInDurableObject(stub, (_o, s) => {
    for (const [d, n] of [[6, 10], [7, 100], [89, 1000], [95, 10000]] as const) s.storage.sql.exec("INSERT INTO usage_counts VALUES (?, 'work_backup', ?)", ago(d), n);
  });
  expect((await usage(7)).uses.work_backup).toBe(10);
  expect((await usage(90)).uses.work_backup).toBe(1110);
  await runInDurableObject(stub, (o: any) => o.pruneStorage({ now: Date.now(), force: true }));
  expect((await usage()).counted_since).toBe(ago(89));
  for (const bad of ["0", "91", "x"]) await send("GET", `api/${P}/usage?days=${bad}`, undefined, 400);
});
