import { env, exports } from "cloudflare:workers";
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { ProjectBrainDO } from "../src/brain-do.js";
import { fitResumeBundle } from "../src/mcp/handler.js";

const HEADERS = { Authorization: "Bearer test-brain-secret-key", "Content-Type": "application/json" };
const A = "aaaaaaaa-1111-4111-8111-111111111111";
const B = "bbbbbbbb-2222-4222-8222-222222222222";

async function hook(p: string, action: string, body: Record<string, unknown>) {
  const res = await exports.default.fetch(`http://example.com/hooks/${p}/${action}`, { method: "POST", headers: HEADERS, body: JSON.stringify(body) });
  expect(res.status).toBe(200);
  return res.json<Record<string, unknown> & { additionalContext?: string }>();
}
const api = (p: string, sub: string, init: RequestInit = {}) =>
  exports.default.fetch(`http://example.com/api/${p}/${sub}`, { headers: HEADERS, ...init });
const sql = <T>(p: string, query: string, ...params: unknown[]): Promise<T[]> =>
  runInDurableObject(env.PROJECT_BRAIN.getByName(p), async (_i: ProjectBrainDO, state) => state.storage.sql.exec(query, ...params).toArray() as T[]);
const snapshot = (task_id: string, goal = "iş") => ({
  task_id,
  original_goal: goal,
  current_cursor: { phase: "implementation" as const, next_immediate_action: "devam" },
  dead_ends_do_not_repeat: [],
  files_touched_and_learned: [],
  workspace_ref: { base_main_sha: "sha_0" },
  updated_at: Date.now()
});

describe("a session can be continued elsewhere without anybody preparing it", () => {
  it("keeps the turns, the compaction summary and the goal of a session that hit its usage limit", async () => {
    const p = "ct-limit";
    await hook(p, "session-start", { session_id: A });
    await hook(p, "stop", { session_id: A, last_assistant_message: "Kargo ekranını düzeltiyorum\nayrıntı" });
    await hook(p, "post-compact", { session_id: A, trigger: "auto", compact_summary: "ÖZET: kargo ekranında üç dosya değişti" });
    const stub = env.PROJECT_BRAIN.getByName(p);
    expect(await stub.setPinnedGoal({ projectId: p, session_id: A, goal: "Kargo ekranı\nbaştan sona" })).toMatchObject({ ok: true, task_id: "session-aaaaaaaa", created: false });
    const failure = await hook(p, "stop-failure", { session_id: A, error: "rate_limit", last_assistant_message: "API Error: Rate limit reached" });
    expect(failure.released_tasks).toEqual(["session-aaaaaaaa"]);

    // Another account: the task is offered at start and taken over without force.
    const start = await hook(p, "session-start", { session_id: B });
    expect(start.additionalContext).toContain("session-aaaaaaaa «Kargo ekranı»");
    const bundle = await stub.resumeTask({ projectId: p, task_id: "session-aaaaaaaa", new_session_id: B });
    expect(bundle.session_summary?.text).toBe("ÖZET: kargo ekranında üç dosya değişti");
    expect(bundle.task.pinned_goal).toBe("Kargo ekranı\nbaştan sona");
    expect(bundle.verbatim_tail.map((t) => t.summary).join("|")).toContain("Kargo ekranını düzeltiyorum");
  });

  it("brings the goal back after a compaction and names the tool for the cut rest", async () => {
    const p = "ct-goal";
    await hook(p, "session-start", { session_id: A });
    const goal = ["Ana görev: ödeme akışı", ...Array.from({ length: 400 }, (_, i) => `madde ${i}: açıklama`)].join("\n");
    await env.PROJECT_BRAIN.getByName(p).setPinnedGoal({ projectId: p, session_id: A, goal });
    const back = await hook(p, "session-start", { session_id: A, source: "compact" });
    expect(back.additionalContext).toContain("Ana görev: ödeme akışı\nmadde 0: açıklama");
    expect(back.additionalContext).toContain("read_task_text");
    expect(new TextEncoder().encode(back.additionalContext).byteLength).toBeLessThanOrEqual(9216);
    let text = "";
    for (let offset: number | null = 0; offset !== null; ) {
      const page = (await (await api(p, `tasks/session-aaaaaaaa/text/pinned_goal?offset=${offset}`)).json()) as { text: string; next_offset: number | null };
      text += page.text;
      offset = page.next_offset;
    }
    expect(text).toBe(goal);
  });

  it("masks a home path or a secret instead of losing the text", async () => {
    const p = "ct-mask";
    const stub = env.PROJECT_BRAIN.getByName(p);
    await hook(p, "session-start", { session_id: A });
    const home = ["C:", "Users", "ayse", "proje"].join("\\");
    expect(await stub.setPinnedGoal({ projectId: p, session_id: A, goal: `Kayıt ${home} altında` })).toMatchObject({ ok: true, redacted: 1 });
    await hook(p, "post-compact", { session_id: A, compact_summary: `özet ${home}` });
    const rows = await sql<{ body: string }>(p, "SELECT body FROM task_texts UNION ALL SELECT pinned_goal FROM tasks");
    expect(rows).toHaveLength(2);
    for (const r of rows) expect(r.body).not.toContain("ayse");
  });

  it("opens no task for a subagent, for a session that has one, or when the project turned it off", async () => {
    const p = "ct-off";
    const stub = env.PROJECT_BRAIN.getByName(p);
    await stub.registerSession({ projectId: p, session_id: A, environment: "local", task_id: "t1" });
    await hook(p, "stop", { session_id: A, last_assistant_message: "x" });
    await hook(p, "stop", { session_id: A, agent_id: "ag1", last_assistant_message: "x" });
    expect((await sql<{ task_id: string }>(p, "SELECT task_id FROM tasks")).map((r) => r.task_id)).toEqual(["t1"]);
  });

  it("keeps a summary resumable when the session registered a task and compacted in its first turn", async () => {
    const p = "ct-first-turn";
    const stub = env.PROJECT_BRAIN.getByName(p);
    await stub.registerSession({ projectId: p, session_id: A, environment: "local", task_id: "oturum-a" });
    await hook(p, "post-compact", { session_id: A, compact_summary: "ilk turun özeti" });
    const bundle = await stub.resumeTask({ projectId: p, task_id: "oturum-a", new_session_id: B, takeover: true });
    expect(bundle.session_summary?.text).toBe("ilk turun özeti");
  });

  it("keeps the words of a conversation no longer than 30 quiet days, and what was written to last for good", async () => {
    const p = "ct-words";
    const stub = env.PROJECT_BRAIN.getByName(p);
    const talk = async (session: string) => {
      await hook(p, "session-start", { session_id: session });
      await hook(p, "stop", { session_id: session, last_assistant_message: `${session} konuştu` });
      await hook(p, "post-compact", { session_id: session, compact_summary: `${session} özeti` });
    };
    await talk(A);
    await stub.setPinnedGoal({ projectId: p, session_id: A, goal: "A'nın hedefi" });
    await talk(B);
    await stub.saveHandoff({ projectId: p, task_id: "session-bbbbbbbb", session_id: B, snapshot: snapshot("session-bbbbbbbb", "B'nin işi") });
    const C = "cccccccc-3333-4333-8333-333333333333";
    await talk(C);
    await stub.setPinnedGoal({ projectId: p, session_id: C, goal: "sürüyor" });
    const quiet = (days: number, task: string) => sql(p, "UPDATE tasks SET updated_at = ? WHERE task_id = ?", Date.now() - days * 86_400_000, task);
    await quiet(31, "session-aaaaaaaa");
    await quiet(31, "session-bbbbbbbb");
    await quiet(29, "session-cccccccc");
    await stub.pruneStorage({ force: true });
    expect(await sql(p, "SELECT task_id, body FROM task_texts")).toEqual([{ task_id: "session-cccccccc", body: `${C} özeti` }]);
    const rows = await sql<Record<string, string | null>>(p, "SELECT * FROM tasks ORDER BY task_id");
    expect(rows.map((r) => r.verbatim_tail_json === "[]")).toEqual([true, true, false]);
    expect(rows[0]!.pinned_goal).toBe("A'nın hedefi");
    expect(rows[1]!.handoff_snapshot_json).toContain("B'nin işi");
  });

  it("masks the title of a handoff like the rest of it", async () => {
    const p = "ct-title";
    const key = ["ghp", "a1B2".repeat(9)].join("_");
    const stub = env.PROJECT_BRAIN.getByName(p);
    await stub.saveHandoff({ projectId: p, task_id: "t1", title: `anahtar ${key} ile dene`, snapshot: snapshot("t1") });
    await stub.saveHandoff({ projectId: p, task_id: "t2", snapshot: snapshot("t2", `önce ${key}`) });
    const titles = await sql<{ title: string }>(p, "SELECT title, original_goal FROM tasks ORDER BY task_id");
    expect(JSON.stringify(titles)).not.toContain(key.slice(0, 12));
    expect(titles[0]!.title).toMatch(/^anahtar \[GİZLENDİ:.*\] ile dene$/);
  });

  it("finds its task again when its session row was pruned", async () => {
    const p = "ct-pruned";
    await hook(p, "session-start", { session_id: A });
    await hook(p, "stop", { session_id: A, last_assistant_message: "x" });
    await sql(p, "DELETE FROM sessions");
    expect((await hook(p, "session-start", { session_id: A, source: "resume" })).task_id).toBe("session-aaaaaaaa");
  });
});

describe("a task has one owner, and a lost one is told", () => {
  it("tells the previous owner, stops its mail and turns, and refuses its later handoff", async () => {
    const p = "ct-owner";
    const stub = env.PROJECT_BRAIN.getByName(p);
    await stub.registerSession({ projectId: p, session_id: A, environment: "local", task_id: "t1" });
    await stub.saveHandoff({ projectId: p, task_id: "t1", session_id: A, snapshot: snapshot("t1", "A'nın işi") });
    await sql(p, "UPDATE sessions SET status = 'idle' WHERE session_id = ?", A);
    // Idle is a session that waits for its user, not one that is gone.
    expect(await stub.resumeTaskChecked({ projectId: p, task_id: "t1", new_session_id: B })).toMatchObject({ ok: false, code: "owner_active" });
    await stub.resumeTask({ projectId: p, task_id: "t1", new_session_id: B, takeover: true });
    await stub.saveHandoff({ projectId: p, task_id: "t1", session_id: B, snapshot: snapshot("t1", "B'nin işi") });

    expect((await hook(p, "post-tool", { session_id: A, tool_name: "Read" })).additionalContext).toContain("oturumu devraldı");
    const put = await api(p, "handoff", { method: "POST", body: JSON.stringify({ task_id: "t1", session_id: A, snapshot: snapshot("t1", "ezme") }) });
    expect(put.status).toBe(409);
    expect(await put.json()).toMatchObject({ code: "owner_active", current_owner_session_id: B });
    await hook(p, "stop", { session_id: A, last_assistant_message: "eski sahibin turu" });
    const [t1] = await sql<{ original_goal: string; verbatim_tail_json: string }>(p, "SELECT * FROM tasks WHERE task_id = 't1'");
    expect(t1!.original_goal).toBe("B'nin işi");
    expect(t1!.verbatim_tail_json).not.toContain("eski sahibin turu");
    await stub.saveHandoff({ projectId: p, task_id: "t1", session_id: A, takeover: true, snapshot: snapshot("t1", "bilerek") });
  });

  it("can be read without being taken over", async () => {
    const p = "ct-peek";
    const stub = env.PROJECT_BRAIN.getByName(p);
    await stub.registerSession({ projectId: p, session_id: A, environment: "local", task_id: "t1" });
    await stub.saveHandoff({ projectId: p, task_id: "t1", session_id: A, snapshot: snapshot("t1") });
    const res = await api(p, "resume", { method: "POST", body: JSON.stringify({ task_id: "t1", peek: true }) });
    expect(await res.json()).toMatchObject({ new_owner_session_id: A, handoff_snapshot: { original_goal: "iş" } });
    expect(await sql(p, "SELECT session_id, status FROM sessions")).toEqual([{ session_id: A, status: "active" }]);
    expect(await sql(p, "SELECT 1 FROM events WHERE event_type = 'HANDOFF'")).toEqual([]);
  });

  it("does not reopen landed work with a late note, and drops a patch only when asked", async () => {
    const p = "ct-landed";
    const stub = env.PROJECT_BRAIN.getByName(p);
    await stub.saveHandoff({ projectId: p, task_id: "t1", session_id: A, status: "landed", snapshot: snapshot("t1"), patch_text: "diff" });
    const late = await stub.saveHandoff({ projectId: p, task_id: "t1", session_id: A, snapshot: snapshot("t1", "not") });
    expect(late.task.status).toBe("landed");
    expect(late.patch_ref).not.toBeNull();
    const cleared = await stub.saveHandoff({ projectId: p, task_id: "t1", session_id: A, status: "in_progress", snapshot: snapshot("t1"), patch_text: "" });
    expect(cleared.task).toMatchObject({ status: "in_progress", patch_ref: null });
  });

  it("tells an idle session that its lock ran out", async () => {
    const p = "ct-lease";
    const stub = env.PROJECT_BRAIN.getByName(p);
    await stub.registerSession({ projectId: p, session_id: A, environment: "local" });
    await stub.claimSymbols({ projectId: p, session_id: A, file_path: "src/a.ts", symbol_name: "ode", intent: "x", severity: "breaking_contract" });
    await sql(p, "UPDATE symbol_claims SET expires_at = 1");
    await runDurableObjectAlarm(stub);
    expect((await hook(p, "post-tool", { session_id: A, tool_name: "Read" })).additionalContext).toContain("src/a.ts#ode");
  });
});

describe("resume bundle within the MCP limit", () => {
  it("cuts the long texts to a page and keeps the snapshot and the last turns", () => {
    const out = fitResumeBundle({
      task: { task_id: "t", pinned_goal: "g".repeat(90_000) },
      session_summary: { text: "s".repeat(30_000), updated_at: 1, next_offset: 30_000 },
      handoff_snapshot: snapshot("t"),
      verbatim_tail: [{ timestamp: 1, session_id: "a", summary: "son tur" }]
    });
    expect(JSON.stringify(out).length).toBeLessThanOrEqual(40_000);
    expect(out.verbatim_tail).toHaveLength(1);
    expect(out.session_summary).toMatchObject({ next_offset: 14_000 });
  });
});

describe("only the owner writes a task that a live session works on", () => {
  async function owned(p: string) {
    const stub = env.PROJECT_BRAIN.getByName(p);
    await stub.registerSession({ projectId: p, session_id: A, environment: "local", task_id: "t1" });
    await stub.registerSession({ projectId: p, session_id: B, environment: "local" });
    await stub.saveHandoff({ projectId: p, task_id: "t1", session_id: A, snapshot: snapshot("t1", "A'nın işi"), patch_text: "A yaması" });
    await stub.setPinnedGoal({ projectId: p, task_id: "t1", session_id: A, goal: "A'nın hedefi" });
    return stub;
  }
  const t1 = async (p: string) => (await sql<Record<string, unknown>>(p, "SELECT * FROM tasks WHERE task_id = 't1'"))[0]!;

  it("refuses a handoff without a session id, and leaves record, status, patch and stored files alone", async () => {
    const p = "ct-anon";
    await owned(p);
    const before = await t1(p);
    const put = await api(p, "handoff", { method: "POST", body: JSON.stringify({ task_id: "t1", status: "paused", snapshot: snapshot("t1", "ezme"), patch_text: "başka yama" }) });
    expect(put.status).toBe(409);
    expect(await t1(p)).toEqual(before);
    expect(await sql(p, "SELECT patch_key FROM patch_blobs")).toHaveLength(1);
  });

  it("asks for the owner again after storing the patch", async () => {
    const p = "ct-race";
    const stub = env.PROJECT_BRAIN.getByName(p);
    await stub.registerSession({ projectId: p, session_id: A, environment: "local" });
    await stub.registerSession({ projectId: p, session_id: B, environment: "local" });
    await stub.saveHandoff({ projectId: p, task_id: "t1", status: "paused", snapshot: snapshot("t1") });
    const res = await runInDurableObject(stub, async (brain: ProjectBrainDO, state) => {
      const store = brain.savePatchArtifact.bind(brain);
      brain.savePatchArtifact = async (input) => {
        const stored = await store(input);
        state.storage.sql.exec("UPDATE tasks SET owner_session_id = ?, status = 'in_progress' WHERE task_id = 't1'", B);
        return stored;
      };
      return brain.saveHandoffChecked({ projectId: p, task_id: "t1", session_id: A, snapshot: snapshot("t1", "geç kalan"), patch_text: "yama" });
    });
    expect(res).toMatchObject({ ok: false, code: "owner_active", current_owner_session_id: B });
    expect(await t1(p)).toMatchObject({ owner_session_id: B, original_goal: "iş", patch_ref: null });
    expect(await sql(p, "SELECT 1 FROM patch_blobs")).toEqual([]);
  });

  it("announces a forced save and moves the task with its locks", async () => {
    const p = "ct-force";
    const stub = await owned(p);
    await stub.saveHandoff({ projectId: p, task_id: "t1", session_id: B, takeover: true, takeover_reason: "A kilitlendi", snapshot: snapshot("t1", "B") });
    expect((await t1(p)).owner_session_id).toBe(B);
    expect(await sql(p, "SELECT task_id FROM sessions WHERE session_id = ?", A)).toEqual([{ task_id: null }]);
    const [event] = await sql<{ summary: string }>(p, "SELECT summary FROM events WHERE event_type = 'OVERRIDE_USED'");
    expect(event!.summary).toContain("A kilitlendi");
    expect((await hook(p, "post-tool", { session_id: A, tool_name: "Read" })).additionalContext).toContain("oturumu devraldı");
  });

  it("keeps another session's goal, summary and turns out of it, and stores them with that session", async () => {
    const p = "ct-foreign";
    const stub = await owned(p);
    expect(await stub.setPinnedGoal({ projectId: p, task_id: "t1", session_id: B, goal: "sızan hedef" })).toMatchObject({ ok: false, code: "owner_active" });
    const put = await api(p, "tasks/t1/goal", { method: "PUT", body: JSON.stringify({ goal: "kimliksiz hedef" }) });
    expect(put.status).toBe(409);
    await hook(p, "stop", { session_id: B, task_id: "t1", last_assistant_message: "B'nin turu" });
    await hook(p, "post-compact", { session_id: B, task_id: "t1", compact_summary: "B'nin özeti" });
    await hook(p, "post-compact", { session_id: B, task_id: "yok-boyle", compact_summary: "B'nin özeti" });
    const row = await t1(p);
    expect(row).toMatchObject({ pinned_goal: "A'nın hedefi", pinned_goal_by: A });
    expect(row.verbatim_tail_json).not.toContain("B'nin turu");
    expect(await sql(p, "SELECT task_id, body FROM task_texts")).toEqual([{ task_id: "session-bbbbbbbb", body: "B'nin özeti" }]);

    // The owner's subagent is the owner.
    expect(await stub.setPinnedGoal({ projectId: p, task_id: "t1", session_id: `${A}~ag1`, goal: "alt ajandan" })).toMatchObject({ ok: true });
  });

  it("stores no part of a private key, cut or whole", async () => {
    const p = "ct-pem";
    await hook(p, "session-start", { session_id: A });
    const body = Array.from({ length: 6 }, (_, i) => `MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7VJ${i}`).join("\n");
    await hook(p, "post-compact", { session_id: A, compact_summary: `önce\n${["-----BEGIN", "PRIVATE KEY-----"].join(" ")}\n${body}` });
    const [text] = await sql<{ body: string }>(p, "SELECT body FROM task_texts");
    expect(text!.body).toBe("önce\n[GİZLENDİ:private-key]");
  });
});
