import { runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

const HEADERS = { Authorization: "Bearer test-brain-secret-key", "Content-Type": "application/json" };
const call = async (url: string, body: object) => {
  const res = await exports.default.fetch(`http://example.com/${url}`, { method: "POST", headers: HEADERS, body: JSON.stringify(body) });
  expect(res.status, url).toBeLessThan(300);
  return res.json<Record<string, any>>();
};
const FN = (n: string) => `supabase/functions/${n}/index.ts`;
const SHARED = "supabase/functions/_shared/money.ts";

function project(p: string) {
  let n = 0;
  let main = "m";
  const hook = (action: string, session_id: string, body: object) => call(`hooks/${p}/${action}`, { session_id, ...body });
  const sql = <T extends Record<string, SqlStorageValue>>(q: string, ...a: SqlStorageValue[]) => runInDurableObject(env.PROJECT_BRAIN.getByName(p), (_, state) => state.storage.sql.exec<T>(q, ...a).toArray());
  return {
    hook,
    sql,
    deploy: (s: string, ...deploys: string[]) => hook("post-tool", s, { tool_name: "Bash", tool_input: { command: "x" }, deploys, deploy_state: "done", sha: "a".repeat(40), branch: "main", dirty: false }),
    edit: (s: string, f: string) => hook("post-tool", s, { tool_name: "Edit", tool_input: { file_path: f }, touched: [{ path: f, imports: [] }] }),
    /** from imports to */
    imports: async (...pairs: Array<[string, string]>) => {
      for (const f of new Set(pairs.flat())) await sql("INSERT OR IGNORE INTO code_nodes (node_id, node_type, path_or_name, updated_at) VALUES (?, 'file', ?, 1)", `file:${f}`, f);
      for (const [a, b] of pairs) await sql("INSERT INTO code_edges (from_node, to_node, edge_type) VALUES (?, ?, 'imports')", `file:${a}`, `file:${b}`);
    },
    land: async (session_id: string, files: string[], gone: string[] = []) => {
      const sha = String(++n).repeat(40).slice(0, 40);
      const t = await call(`api/${p}/landing/acquire`, { session_id, branch: "b", head_sha: `h${n}`, base_sha: main, origin_main_sha: main, lane_id: "web", changed_files: files });
      await call(`api/${p}/landing/complete`, { queue_id: t.queue_id, landed_sha: sha, status: "landed", session_id });
      main = sha;
      const { pending } = await call(`api/${p}/landed-deploys`, { sha, gone });
      return pending.map((x: { resource: string }) => x.resource);
    }
  };
}

describe("landed, but not live", () => {
  it("nobody deploys by hand here: says nothing", async () => {
    const { land } = project("pd-none");
    expect(await land("one", [FN("pay"), "supabase/migrations/1_a.sql"])).toEqual([]);
  }, 60_000);

  it("a function, and every function that uses changed shared code; not for tests and notes", async () => {
    const { land, deploy, imports } = project("pd-shared");
    await deploy("other", "edge:refund");
    await imports([FN("pay"), SHARED], [FN("refund"), "supabase/functions/_shared/mid.ts"], ["supabase/functions/_shared/mid.ts", SHARED], ["supabase/functions/mail/index.test.ts", SHARED], [SHARED, FN("pay")]);
    expect(await land("one", [SHARED])).toEqual(["edge:pay", "edge:refund"]);
    expect(await land("one", ["supabase/functions/mail/README.md", "supabase/functions/mail/index.test.ts", "src/a.ts"])).toEqual([]);
    expect(await land("one", [FN("new"), FN("old")], ["edge:old"])).toEqual(["edge:new"]);
  }, 60_000);

  it("deployed before it landed is as good, unless the file changed after that", async () => {
    const { land, deploy, edit, imports, sql } = project("pd-before");
    await imports([FN("pay"), SHARED]);
    await edit("one", SHARED);
    await deploy("one", "edge:pay");
    expect(await land("one", [SHARED])).toEqual([]);
    await edit("one", SHARED);
    await sql("UPDATE deploys SET last_at = last_at - 1000");
    expect(await land("one", [SHARED])).toEqual(["edge:pay"]);
    await deploy("two", "edge:pay");
    expect(await land("one", [SHARED])).toEqual(["edge:pay"]);
  }, 60_000);

  it("of two changed files the later one decides, in whatever order they are named", async () => {
    const { land, deploy, edit, imports, sql } = project("pd-two");
    const late = "supabase/functions/_shared/late.ts";
    await imports([FN("pay"), SHARED], [FN("pay"), late], [SHARED, late]);
    for (const order of [[SHARED, late], [late, SHARED]]) {
      await edit("one", SHARED);
      await edit("one", late);
      await deploy("one", "edge:pay");
      await sql("UPDATE session_files SET touched_at = touched_at + 60000 WHERE file_path = ?", late);
      expect(await land("one", order)).toEqual(["edge:pay"]);
      expect(await sql("SELECT because FROM pending_deploys")).toEqual([{ because: late }]);
    }
  }, 60_000);

  it("migrations: only from a session that applied none", async () => {
    const { land, deploy, sql } = project("pd-db");
    await deploy("one", "db");
    expect(await land("one", ["supabase/migrations/1_a.sql"])).toEqual([]);
    expect(await land("two", ["supabase/migrations/2_b.sql", "supabase/migrations/_archive/0_x.txt"])).toEqual(["db"]);
    await deploy("three", "db:main");
    expect(await sql("SELECT * FROM pending_deploys")).toEqual([]);
  }, 60_000);

  it("a deploy closes it; a new session hears of what stays open for an hour", async () => {
    const { land, deploy, hook, sql } = project("pd-close");
    await deploy("other", "edge:x");
    await land("one", [FN("pay"), FN("refund")]);
    const start = async (s: string) => JSON.stringify(await hook("session-start", s, {}));
    expect(await start("new")).not.toContain("yayınlanmadı");
    await sql("UPDATE pending_deploys SET at = at - 7200000");
    expect(await start("new2")).toMatch(/yayınlanmadı \(2\)/);
    await deploy("two", "edge:pay");
    expect(await start("new3")).toMatch(/yayınlanmadı \(1\).*edge:refund/);
    await deploy("two", "edge:*");
    expect(await start("new4")).not.toContain("yayınlanmadı");
  }, 60_000);
});
