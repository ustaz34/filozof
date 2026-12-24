import { env, exports } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { expect, it } from "vitest";

const HEADERS = { Authorization: "Bearer test-brain-secret-key", "Content-Type": "application/json" };
const P = "broken-checks";
async function post(url: string, body: unknown, status = 200) {
  const res = await exports.default.fetch(`http://example.com/${url}`, { method: "POST", headers: HEADERS, body: JSON.stringify(body) });
  expect(res.status).toBe(status);
  return res.json<Record<string, any>>();
}
const start = (session_id: string, extra: object = {}) => post(`hooks/${P}/session-start`, { session_id, repo_root: "/r", cwd: "/r", ...extra });
const step = async (session_id: string) => (await post(`hooks/${P}/post-tool`, { session_id, repo_root: "/r", cwd: "/r", tool_name: "Bash", tool_input: { command: "ls" } })).additionalContext as string | undefined;
const sha = "abcdef1234567890";
const report = (session_id: string, extra: object = {}) =>
  post(`api/${P}/broken-checks`, { session_id, sha, broken: [{ name: "Deploy <x>", url: "https://ci/1", last_ok_sha: "1234567890ab" }, { name: "lint" }], ...extra });

it("wakes the session that landed it, and shows it what broke once, as other people's text", async () => {
  await start("lander");
  await start("bystander");
  const secret = ["ghp", "a1B2".repeat(9)].join("_");
  expect((await report("lander", { broken: [{ name: "Deploy <x>", url: `https://ci/1?t=${secret}`, last_ok_sha: "1234567890ab" }, { name: "lint" }] })).told).toBe("lander");
  await runInDurableObject(env.PROJECT_BRAIN.getByName(P), (_o, state) => {
    const stored = JSON.stringify([state.storage.sql.exec("SELECT * FROM events").toArray(), state.storage.sql.exec("SELECT * FROM wake_outbox").toArray()]);
    expect(stored).toContain("abcdef12");
    expect(stored).not.toContain(secret);
    // What channel.ts reads to keep it off other sessions' channels.
    expect(stored).toContain('to_session_id\\":\\"lander');
  });
  const wake = await post(`hooks/${P}/wake-check`, { session_id: "lander", all: true });
  expect(wake.events).toHaveLength(1);
  const seen = await step("lander");
  expect(seen).toContain("abcdef12");
  expect(seen).toContain("en son 12345678 ile sağlamdı");
  expect(seen).toContain("lint (daha önce sonucu görülmedi)");
  expect(seen!.indexOf("AJAN-VERISI")).toBeLessThan(seen!.indexOf("lint ("));
  expect((await step("lander")) ?? "").not.toContain("lint (");
  expect((await step("bystander")) ?? "").not.toContain("lint (");
}, 30_000);

it("goes to the task when the session has ended", async () => {
  await start("gone", { task_id: "t-1" });
  await post(`hooks/${P}/session-end`, { session_id: "gone", reason: "exit" });
  expect((await report("gone", { task_id: "t-1" })).told).toBe("t-1");
  expect((await report("never-seen")).told).toBe("never-seen");
  await post(`api/${P}/broken-checks`, { session_id: "gone", sha: "not a sha", broken: [{ name: "x" }] }, 400);
});
