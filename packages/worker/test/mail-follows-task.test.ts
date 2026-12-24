import { env, exports } from "cloudflare:workers";
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { ProjectBrainDO } from "../src/brain-do.js";

const HEADERS = { Authorization: "Bearer test-brain-secret-key", "Content-Type": "application/json" };
const brain = (p: string) => env.PROJECT_BRAIN.getByName(p);
const HOUR = 3_600_000;

async function hook(p: string, action: string, body: Record<string, unknown>) {
  const res = await exports.default.fetch(`http://example.com/hooks/${p}/${action}`, { method: "POST", headers: HEADERS, body: JSON.stringify(body) });
  return res.json<Record<string, unknown> & { additionalContext?: string }>();
}
const step = async (p: string, session_id: string) => (await hook(p, "post-tool", { session_id, tool_name: "Read" })).additionalContext ?? "";
const sql = <T>(p: string, q: string, ...args: unknown[]) =>
  runInDurableObject(brain(p), async (_: ProjectBrainDO, s) => s.storage.sql.exec(q, ...args).toArray() as T[]);
const snapshot = (task_id: string, dead: string[] = []) => ({
  task_id,
  original_goal: "iş",
  current_cursor: { phase: "implementation" as const, next_immediate_action: "devam" },
  dead_ends_do_not_repeat: dead,
  files_touched_and_learned: [],
  workspace_ref: { base_main_sha: "sha_0" },
  updated_at: Date.now()
});
async function sessions(p: string, ...ids: string[]) {
  for (const id of ids) await brain(p).registerSession({ projectId: p, session_id: id, environment: "local" });
}
const handoff = (p: string, task: string, session_id: string, extra = {}) =>
  brain(p).saveHandoffChecked({ projectId: p, task_id: task, session_id, snapshot: snapshot(task) as never, ...extra });
const resume = (p: string, task: string, session: string) =>
  brain(p).resumeTaskChecked({ projectId: p, task_id: task, new_session_id: session, takeover: true, takeover_reason: "test" });

describe("what waits unread follows the task to its new owner", () => {
  it("moves questions, answers and events of the previous session, and what it was shown but did not answer", async () => {
    const p = "mail-move";
    await sessions(p, "old", "asker");
    await handoff(p, "t1", "old");
    const q = await brain(p).askAgentChecked({ projectId: p, to_session_id: "old", session_id: "asker", question: "oturuma soru" });
    await brain(p).askAgentChecked({ projectId: p, to_task_id: "t1", session_id: "asker", question: "göreve soru" });
    expect(await step(p, "old")).toContain("göreve soru"); // shown, not answered
    const own = await brain(p).askAgentChecked({ projectId: p, to_session_id: "asker", session_id: "old", question: "eskinin sorusu" });
    if (!q.ok || !own.ok) throw new Error("ask");
    await brain(p).replyAgent({ projectId: p, message_id: own.message.id, answer: "eskiye yanıt", session_id: "asker" });
    await brain(p).postEvent({ projectId: p, from_session: "asker", event_type: "BLOCKED", target_scope: "old", summary: "oturuma olay" });
    await brain(p).postEvent({ projectId: p, from_session: "asker", event_type: "BLOCKED", target_scope: "t1", summary: "göreve olay" });
    await new Promise((r) => setTimeout(r, 5));

    expect((await resume(p, "t1", "new")).ok).toBe(true);
    const got = await step(p, "new");
    for (const text of ["oturuma soru", "göreve soru", "eskiye yanıt", "oturuma olay", "göreve olay"]) expect(got).toContain(text);
    // and the new owner may answer what was asked of the old one
    expect((await brain(p).replyAgent({ projectId: p, message_id: q.message.id, answer: "tamam", session_id: "new" })).ok).toBe(true);
  });

  it("leaves a session its own mail while it has other open work", async () => {
    const p = "mail-busy";
    await sessions(p, "old", "asker");
    await handoff(p, "t1", "old");
    await handoff(p, "t2", "old");
    await brain(p).askAgentChecked({ projectId: p, to_session_id: "old", session_id: "asker", question: "kişisel soru" });
    await resume(p, "t1", "new");
    expect(await step(p, "new")).not.toContain("kişisel soru");
    expect(await step(p, "old")).toContain("kişisel soru");
  });

  it("sends a question for a session that handed its work off to the one that took it", async () => {
    const p = "mail-route";
    await sessions(p, "old", "asker");
    await handoff(p, "t1", "old");
    await resume(p, "t1", "mid");
    await resume(p, "t1", "new");
    const res = await brain(p).askAgentChecked({ projectId: p, to_session_id: "old", session_id: "asker", question: "kimde?" });
    expect(res).toMatchObject({ ok: true, target: { id: "new", note: expect.stringContaining("'old' artık çalışmıyor") } });
    expect(await step(p, "new")).toContain("kimde?");
  });
});

describe("messages", () => {
  it("an information message is shown once and is finished; a question for a closed session says so", async () => {
    const p = "msg-info";
    await sessions(p, "a", "b");
    await brain(p).askAgentChecked({ projectId: p, to_session_id: "b", session_id: "a", question: "bilgin olsun", reply_needed: false });
    expect(await step(p, "b")).toMatch(/\[BİLGİ .*bilgin olsun.*yanıt beklenmiyor/);
    expect(await sql(p, "SELECT status, delivered_to_sender AS d FROM agent_messages")).toEqual([{ status: "answered", d: 1 }]);
    expect(await step(p, "a")).not.toContain("bilgin olsun");
    await hook(p, "session-end", { session_id: "b" });
    const res = await brain(p).askAgentChecked({ projectId: p, to_session_id: "b", session_id: "a", question: "orada mısın" });
    expect(res).toMatchObject({ ok: true, target: { session_status: "closed", note: expect.stringContaining("KAPALI") } });
  });

  it("gives an answer to a finished subagent's question to its main session", async () => {
    const p = "msg-sub";
    await sessions(p, "main", "main~s1", "b");
    const q = await brain(p).askAgentChecked({ projectId: p, to_session_id: "b", session_id: "main~s1", question: "soru" });
    if (!q.ok) throw new Error("ask");
    await brain(p).replyAgent({ projectId: p, message_id: q.message.id, answer: "alt ajana yanıt", session_id: "b" });
    expect(await step(p, "main")).not.toContain("alt ajana yanıt"); // still working: its own
    await brain(p).endSession({ projectId: p, session_id: "main~s1" });
    expect(await step(p, "main")).toContain("alt ajana yanıt");
    expect(await step(p, "main")).not.toContain("alt ajana yanıt");
  });

  it("tells the asker once that nobody answered", async () => {
    const p = "msg-silent";
    await sessions(p, "a", "b");
    await brain(p).askAgentChecked({ projectId: p, to_session_id: "b", session_id: "a", question: "yanıtsız kalan" });
    await sql(p, "UPDATE agent_messages SET created_at = ?", Date.now() - 25 * HOUR);
    await brain(p).pruneStorage({ force: true });
    await runDurableObjectAlarm(brain(p));
    expect(await step(p, "a")).toContain("25 saattir yanıtsız");
    await brain(p).pruneStorage({ force: true });
    expect(await sql(p, "SELECT 1 FROM events WHERE summary LIKE '%saattir yanıtsız%'")).toHaveLength(1);
  });
});

describe("who holds a task", () => {
  it("a session that waits for its user keeps its task; a closed one does not", async () => {
    const p = "hold";
    await sessions(p, "a");
    await handoff(p, "t1", "a");
    await sql(p, "UPDATE sessions SET status = 'idle', last_heartbeat = ? WHERE session_id = 'a'", Date.now() - 2 * HOUR);
    const plain = { projectId: p, task_id: "t1", new_session_id: "b" };
    expect(await brain(p).resumeTaskChecked(plain)).toMatchObject({ ok: false, code: "owner_active", error: expect.stringContaining("120 dk") });
    expect((await brain(p).getRadar({ projectId: p })).open_tasks[0]).toMatchObject({ task_id: "t1", owner_silent_sec: 7200 });
    await brain(p).endSession({ projectId: p, session_id: "a" });
    expect((await brain(p).getRadar({ projectId: p })).open_tasks[0]!.owner_silent_sec).toBeUndefined();
    expect(await brain(p).resumeTaskChecked(plain)).toMatchObject({ ok: true });
  });

  it("lists a task whose work landed and whose session ended last, as done-looking", async () => {
    const p = "done";
    await sessions(p, "a", "b");
    await handoff(p, "biten", "a");
    await handoff(p, "süren", "b");
    await sql(p, "INSERT INTO landing_queue (id, session_id, task_id, lane_id, base_sha, changed_files_json, status, created_at) VALUES ('q', 'a', 'biten', 'l', 'b', '[]', 'landed', 1)");
    await brain(p).endSession({ projectId: p, session_id: "b" });
    await brain(p).endSession({ projectId: p, session_id: "a" });
    const list = async () => (await brain(p).getRadar({ projectId: p })).open_tasks.map((t) => [t.task_id, t.looks_done ?? false]);
    expect(await list()).toEqual([["süren", false], ["biten", true]]);
    await sql(p, "INSERT INTO session_files (session_id, file_path, imports_json, touched_at) VALUES ('a', 'x.ts', NULL, ?)", Date.now());
    expect(Object.fromEntries(await list())).toEqual({ "süren": false, biten: false });
  });

  it("a subagent's handoff leaves the task with its main session", async () => {
    const p = "sub-save";
    await sessions(p, "main", "main~s1");
    await handoff(p, "t1", "main~s1");
    expect(await sql(p, "SELECT owner_session_id AS o FROM tasks WHERE task_id = 't1'")).toEqual([{ o: "main" }]);
  });
});

describe("records", () => {
  it("a summary that arrives late does not replace a newer one", async () => {
    const p = "late-summary";
    await sessions(p, "a");
    await hook(p, "post-compact", { session_id: "a", compact_summary: "yeni özet" });
    expect(await hook(p, "post-compact", { session_id: "a", compact_summary: "eski özet", age_ms: HOUR })).toMatchObject({ ok: true, stale: true });
    expect(await sql(p, "SELECT body FROM task_texts")).toEqual([{ body: "yeni özet" }]);
  });

  it("a way a handoff rules out warns whoever edits the file it names, once", async () => {
    const p = "handoff-dead-end";
    await sessions(p, "a", "b");
    await sql(p, "INSERT INTO code_nodes (node_id, node_type, path_or_name, content_hash, updated_at) VALUES ('file:src/db/pool.ts', 'file', 'src/db/pool.ts', 'h', 1)");
    const dead = ["src/db/pool.ts içinde bağlantı havuzunu büyütmek kilitlenmeyi çözmüyor.", "genel bir not"];
    await handoff(p, "t1", "a", { snapshot: snapshot("t1", dead) });
    await handoff(p, "t1", "a", { snapshot: snapshot("t1", dead) });
    expect(await sql(p, "SELECT scope_paths_json AS s FROM dead_ends")).toEqual([{ s: '["src/db/pool.ts"]' }]);
    const res = await hook(p, "pre-edit", { session_id: "b", tool_name: "Edit", tool_input: { file_path: "src/db/pool.ts" } });
    expect(JSON.stringify(res)).toContain("havuzunu büyütmek");
  });

  it("a forked session is told that the ids in its history are not its own; a subagent gets only its identity and the locks", async () => {
    const p = "fork";
    await sessions(p, "a");
    await handoff(p, "paused-task", "a", { status: "paused" });
    const start = await hook(p, "session-start", { session_id: "f", source: "fork" });
    expect(start.additionalContext).toContain("çatallandı");
    expect(start.additionalContext).toContain("paused-task");
    const sub = await hook(p, "subagent-start", { session_id: "f", agent_id: "s1" });
    expect(sub.additionalContext).toContain('session_id="f~s1"');
    expect(sub.additionalContext).not.toContain("paused-task");
    expect(sub.additionalContext!.length).toBeLessThan(500);
  });
});
