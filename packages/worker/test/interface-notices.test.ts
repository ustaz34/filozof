import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { specifierMeans } from "../src/brain/interface-notices.js";

const HEADERS = { Authorization: "Bearer test-brain-secret-key", "Content-Type": "application/json" };
const ROOT = "/repo";
type Imports = Array<[string, string[] | null]>;

async function post(url: string, body: unknown) {
  const res = await exports.default.fetch(`http://example.com/${url}`, { method: "POST", headers: HEADERS, body: JSON.stringify(body) });
  expect(res.status).toBe(200);
  return res.json<Record<string, any>>();
}
const start = (p: string, session_id: string) => post(`hooks/${p}/session-start`, { session_id, repo_root: ROOT, cwd: ROOT });
const edited = (p: string, session_id: string, file: string, imports?: Imports, extra: object = {}) =>
  post(`hooks/${p}/post-tool`, {
    session_id,
    repo_root: ROOT,
    cwd: ROOT,
    tool_name: "Edit",
    tool_input: { file_path: `${ROOT}/${file}` },
    ...(imports ? { touched: [{ path: `${ROOT}/${file}`, imports }] } : {}),
    ...extra
  });
const removed = (path: string, ...names: string[]) => ({ path, names: names.map((name) => ({ name, kind: "removed", detail: "" })) });
const report = async (p: string, changes: unknown[], session_id?: string, changed_files?: string[]) =>
  (await post(`api/${p}/interface-changes`, { ...(session_id ? { session_id } : {}), changes, changed_files: changed_files ?? (changes as Array<{ path: string }>).map((c) => c.path) }))
    .notified as string[];

describe("a landing that changes what unfinished work uses", () => {
  it("tells the session whose file imports the changed name, once, at its next step", async () => {
    const p = "in-basic";
    for (const s of ["lander", "uses", "other-name", "unrelated"]) await start(p, s);
    await edited(p, "uses", "src/new.ts", [["./lib/pay", ["charge"]]]);
    await edited(p, "other-name", "src/b.ts", [["@/lib/pay", ["refund"]]]);
    await edited(p, "unrelated", "src/c.ts", [["./lib/play", ["charge"]]]);
    await edited(p, "lander", "src/d.ts", [["./lib/pay", ["charge"]]]);
    const change = { path: "src/lib/pay.ts", names: [{ name: "charge", kind: "changed", detail: "(a) → (a, b)" }] };
    expect(await report(p, [change], "lander")).toEqual(["uses"]);
    const seen = await edited(p, "uses", "src/new.ts", []);
    expect(seen.additionalContext).toContain("src/lib/pay.ts (senin dosyan: src/new.ts): charge değişti ((a) → (a, b))");
    // `index --since-brain` sees the same commit later.
    expect(await report(p, [change])).toEqual([]);
    // Nobody else reads it as project news.
    expect((await start(p, "late")).additionalContext).not.toContain("charge");
  }, 30_000); // the first request opens the Durable Object cold

  it("follows aliases, re-exports and whole-module imports; a deleted file concerns every importer", async () => {
    const p = "in-alias";
    for (const s of ["lander", "alias", "barrel", "star", "same"]) await start(p, s);
    await env.PROJECT_BRAIN.getByName(p).syncCodeGraph({
      projectId: p,
      nodes: [
        { node_id: "file:src/lib/pay.ts", node_type: "file", path_or_name: "src/lib/pay.ts", exports: ["charge"] },
        { node_id: "file:src/lib/index.ts", node_type: "file", path_or_name: "src/lib/index.ts", exports: ["* from ./pay"] }
      ],
      edges: [{ from_node: "file:src/lib/index.ts", to_node: "file:src/lib/pay.ts", edge_type: "imports" }]
    });
    await edited(p, "alias", "src/a.ts", [["@/lib/pay", ["charge"]]]);
    await edited(p, "barrel", "src/b.ts", [["./lib", ["charge"]]]);
    await edited(p, "star", "src/c.ts", [["./lib/pay.js", null]]);
    await edited(p, "same", "src/lib/pay.ts", []);
    expect((await report(p, [removed("src/lib/pay.ts", "charge")], "lander")).sort()).toEqual(["alias", "barrel", "same", "star"]);
    await edited(p, "alias", "src/a.ts", [["@/lib/old", ["x"]]]);
    expect(await report(p, [{ path: "src/lib/old.ts", deleted: true, names: [] }], "lander")).toEqual(["alias"]);
  });

  it("asks the code map when the hook script is too old to send imports", async () => {
    const p = "in-old";
    for (const s of ["lander", "old"]) await start(p, s);
    await env.PROJECT_BRAIN.getByName(p).syncCodeGraph({
      projectId: p,
      nodes: ["src/x.ts", "src/y.ts"].map((f) => ({ node_id: `file:${f}`, node_type: "file" as const, path_or_name: f, exports: ["x"] })),
      edges: [{ from_node: "file:src/y.ts", to_node: "file:src/x.ts", edge_type: "imports" }]
    });
    await edited(p, "old", "src/y.ts");
    expect(await report(p, [removed("src/x.ts", "x")], "lander")).toEqual(["old"]);
  });

  it("does not tell the author, nor a session whose work has arrived on the default branch", async () => {
    const p = "in-author";
    for (const s of ["author", "done", "open"]) await start(p, s);
    // Pushed around `land`: nobody says who did it.
    await edited(p, "author", "src/lib/pay.ts", []);
    await edited(p, "author", "src/a.ts", [["./lib/pay", ["charge"]]]);
    await edited(p, "done", "src/b.ts", [["./lib/pay", ["charge"]]]);
    await edited(p, "open", "src/c.ts", [["./lib/pay", ["charge"]]]);
    expect(await report(p, [removed("src/lib/pay.ts", "charge")], undefined, ["src/lib/pay.ts", "src/b.ts"])).toEqual(["open"]);
  });

  it("counts a subagent's edits as its session's, and hands them over with the task", async () => {
    const p = "in-family";
    const stub = env.PROJECT_BRAIN.getByName(p);
    for (const s of ["lander", "parent", "heir"]) await start(p, s);
    await edited(p, "parent", "src/a.ts", [["./lib/pay", ["charge"]]], { agent_id: "sub1" });
    expect(await report(p, [removed("src/lib/pay.ts", "charge")], "lander")).toEqual(["parent"]);
    await stub.registerSession({ projectId: p, session_id: "parent", task_id: "t1", environment: "local" });
    await stub.setPinnedGoal({ projectId: p, task_id: "t1", session_id: "parent", goal: "iş" });
    await stub.resumeTask({ projectId: p, task_id: "t1", new_session_id: "heir", takeover: true, takeover_reason: "test" });
    expect(await report(p, [{ path: "src/lib/pay.ts", names: [{ name: "charge", kind: "changed", detail: "() → (x)" }] }], "lander")).toEqual(["heir"]);
  });

  it("in a repository of several packages, tells the one whose own file it is", async () => {
    const p = "in-mono";
    for (const s of ["lander", "web", "api"]) await start(p, s);
    await env.PROJECT_BRAIN.getByName(p).syncCodeGraph({
      projectId: p,
      nodes: ["apps/web/src/lib/pay.ts", "apps/api/src/lib/pay.ts"].map((f) => ({ node_id: `file:${f}`, node_type: "file" as const, path_or_name: f, exports: ["charge"] })),
      edges: []
    });
    await edited(p, "web", "apps/web/src/a.ts", [["@/lib/pay", ["charge"]]]);
    await edited(p, "api", "apps/api/src/a.ts", [["@/lib/pay", ["charge"]]]);
    expect(await report(p, [removed("apps/web/src/lib/pay.ts", "charge")], "lander")).toEqual(["web"]);
  });

  it("takes only the commits it is about for their author's, and an undone change made again for news", async () => {
    const p = "in-again";
    const stub = env.PROJECT_BRAIN.getByName(p);
    await start(p, "earlier");
    const t = await stub.acquireLandingToken({ projectId: p, session_id: "earlier", lane_id: "web", base_sha: "m0", origin_main_sha: "m0", changed_files: ["src/lib/pay.ts"] });
    await stub.completeLanding({ projectId: p, queue_id: t.queue_id, session_id: "earlier", landed_sha: "old", onto_sha: "m0", status: "landed" });
    await edited(p, "earlier", "src/a.ts", [["./lib/pay", ["charge"]]]);
    const change = (detail: string) => post(`api/${p}/interface-changes`, { shas: ["new"], changed_files: ["src/lib/pay.ts"], changes: [{ path: "src/lib/pay.ts", names: [{ name: "charge", kind: "changed", detail }] }] });
    expect((await change("() → (a)")).notified).toEqual(["earlier"]);
    expect((await change("() → (a)")).notified).toEqual([]);
    expect((await change("(a) → ()")).notified).toEqual(["earlier"]);
    expect((await change("() → (a)")).notified).toEqual(["earlier"]);
    // Put back: no open work any more.
    await edited(p, "earlier", "src/b.ts", [], { touched: [], restored: [`${ROOT}/src/a.ts`] });
    expect((await change("(a) → ()")).notified).toEqual([]);
  });

  it("names another session with open work in the same file, once", async () => {
    const p = "in-peers";
    for (const s of ["one", "two"]) await start(p, s);
    const before = (s: string, extra: object = {}) =>
      post(`hooks/${p}/pre-edit`, { session_id: s, repo_root: ROOT, cwd: ROOT, tool_name: "Edit", tool_input: { file_path: `${ROOT}/src/a.ts` }, ...extra }).then((r) => String(r.additionalContext ?? ""));
    expect(await before("one")).not.toContain("AYNI DOSYA");
    await edited(p, "one", "src/a.ts", []);
    expect(await before("one", { agent_id: "sub" })).not.toContain("AYNI DOSYA");
    const note = await before("two");
    expect(note).toContain("[AYNI DOSYA] Bu dosyada başka oturumun da inmemiş değişikliği var");
    // Names chosen by the other session stand in the part marked as other agents' data.
    expect(note.indexOf("'src/a.ts' dosyasında inmemiş değişikliği olan: 'one'")).toBeGreaterThan(note.indexOf("AJAN-VERISI"));
    expect(await before("two")).not.toContain("AYNI DOSYA");
    await edited(p, "two", "src/a.ts", []);
    expect(await before("one")).toContain("'two'");
  });

  it("reads specifiers without guessing", () => {
    expect(specifierMeans("apps/web/a.ts", "@acme/ui", "packages/ui/src")).toBe(true);
    expect(specifierMeans("apps/web/a.ts", "@acme/ui/button", "packages/ui/src/button")).toBe(true);
    expect(specifierMeans("apps/web/a.ts", "@acme/ui/button", "packages/ui/src/card")).toBe(false);
    expect(specifierMeans("src/a/b.ts", "../lib/pay", "src/lib/pay")).toBe(true);
    expect(specifierMeans("src/a/b.ts", "./lib/pay", "src/lib/pay")).toBe(false);
    expect(specifierMeans("src/a.ts", "@/lib/pay.js", "src/lib/pay")).toBe(true);
    expect(specifierMeans("src/a.ts", "react", "src/react")).toBe(false);
    expect(specifierMeans("app/a.py", ".pay", "app/pay")).toBe(true);
    expect(specifierMeans("app/x/a.py", "..pay", "app/pay")).toBe(true);
    expect(specifierMeans("main.py", "app.pay", "src/app/pay")).toBe(true);
  });
});
