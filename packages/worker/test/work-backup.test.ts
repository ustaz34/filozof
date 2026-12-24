import { env, exports } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { expect, it } from "vitest";

const HEADERS = { Authorization: "Bearer test-brain-secret-key", "Content-Type": "application/json" };
const P = "work-backup";
async function call(method: string, url: string, body?: unknown, status = 200) {
  const res = await exports.default.fetch(`http://example.com/${url}`, { method, headers: HEADERS, ...(body ? { body: JSON.stringify(body) } : {}) });
  expect(res.status).toBe(status);
  return res.json<Record<string, any>>();
}
const BASE = "a".repeat(40);
const save = (session_id: string, place: string, patch_text: string, extra: object = {}) =>
  call("POST", `api/${P}/work-backup`, { session_id, place, label: "app", branch: "iş", base_sha: BASE, patch_text, files: 1, skipped: [], ...extra });
const listed = async (task: string) => (await call("POST", `api/${P}/resume`, { task_id: task, peek: true })).work_backups as Array<Record<string, any>> | undefined;
const stored = () =>
  runInDurableObject(env.PROJECT_BRAIN.getByName(P), (_o, state) => state.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM patch_blobs").one().n);
const inBucket = async () => (await env.ARTIFACTS_BUCKET?.list({ prefix: `patches/${P}/` }))?.objects.length ?? 0;
const kept = async () => (await stored()) + (await inBucket());

it("keeps the newest work of each work tree and hands it to whoever takes the task over", async () => {
  await call("POST", `hooks/${P}/session-start`, { session_id: "sess-aaaa", repo_root: "/r", cwd: "/r" });
  const { task_id } = await save("sess-aaaa", "11111111", "diff 1\n");
  await save("sess-aaaa", "11111111", "diff ş2\n");
  await save("sess-aaaa", "22222222", "other\n", { skipped: [{ path: "k.ts", reason: "anahtar" }] });
  const list = (await listed(task_id))!;
  expect(list.map((b) => b.place).sort()).toEqual(["11111111", "22222222"]);
  expect(list.find((b) => b.place === "22222222")).toMatchObject({ label: "app", branch: "iş", base_sha: BASE, skipped: [{ path: "k.ts", reason: "anahtar" }] });
  expect((await call("GET", `api/${P}/handoff/${task_id}/patch?place=11111111`)).chunk).toBe("diff ş2\n");
  // The handoff patch is another thing: there is none.
  await call("GET", `api/${P}/handoff/${task_id}/patch`, undefined, 404);
  expect(await kept()).toBe(2);
  await save("sess-aaaa", "11111111", "");
  expect((await listed(task_id))!.map((b) => b.place)).toEqual(["22222222"]);
  expect(await kept()).toBe(1);
}, 30_000);

it("work that arrives after the task was taken over goes to the one who took it, who is told once", async () => {
  await call("POST", `hooks/${P}/session-start`, { session_id: "late-old", repo_root: "/r", cwd: "/r" });
  await call("POST", `hooks/${P}/stop-failure`, { session_id: "late-old", repo_root: "/r", cwd: "/r", error: "rate_limit" });
  const task_id = "session-late-old";
  await call("POST", `api/${P}/resume`, { task_id, new_session_id: "late-new" });
  await call("POST", `api/${P}/resume`, { task_id, new_session_id: "late-third", expected_owner_session_id: "late-new" });
  const told = async () =>
    runInDurableObject(env.PROJECT_BRAIN.getByName(P), (_o, state) =>
      state.storage.sql.exec<{ target_scope: string; summary: string }>("SELECT target_scope, summary FROM events WHERE event_type = 'WAKE_TASK' AND payload_json LIKE '%late_work_backup%'").toArray());
  expect((await save("late-old", "77777777", "")).task_id).toBe(task_id);
  expect(await told(), "gönderilmemiş kod yok").toEqual([]);
  expect((await save("late-old", "77777777", "geç\n")).task_id).toBe(task_id);
  await save("late-old", "77777777", "geç 2\n");
  expect((await listed(task_id))!.map((b) => b.place)).toEqual(["77777777"]);
  expect((await call("GET", `api/${P}/handoff/${task_id}/patch?place=77777777`)).chunk).toBe("geç 2\n");
  expect(await told()).toEqual([{ target_scope: "late-third", summary: expect.stringContaining(`trunkmates recover ${task_id}`) }]);
  // The limit is over and the first session works on: that is work of its own.
  await call("POST", `hooks/${P}/stop`, { session_id: "late-old", repo_root: "/r", cwd: "/r" });
  expect((await save("late-old", "77777777", "yeni iş\n")).task_id).not.toBe(task_id);
  expect(await told()).toHaveLength(1);
}, 30_000);

it("survives the clean-up while it is young, and goes with its task", async () => {
  const { task_id } = await save("sess-bbbb", "33333333", "young\n");
  const stub = env.PROJECT_BRAIN.getByName(P);
  const prune = () => runInDurableObject(stub, (o: any) => o.pruneStorage({ now: Date.now() + 26 * 3_600_000, force: true }));
  await prune();
  expect((await call("GET", `api/${P}/handoff/${task_id}/patch?place=33333333`)).chunk).toBe("young\n");
  await runInDurableObject(stub, (_o, state) => state.storage.sql.exec("DELETE FROM tasks WHERE task_id = ?", task_id));
  const before = await kept();
  await prune();
  expect(await kept()).toBe(before - 1);
});
