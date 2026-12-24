import { env, exports } from "cloudflare:workers";
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { ProjectBrainDO } from "../src/brain-do.js";

const API = (projectId: string, path: string) => `http://example.com/api/${projectId}/${path}`;
const HEADERS = { Authorization: "Bearer test-brain-secret-key", "Content-Type": "application/json" };
// Retention and on-demand prune are admin routes (#32): DASHBOARD_TOKEN, not BRAIN_API_KEY.
const ADMIN_HEADERS = { Authorization: "Bearer test-dashboard-secret-token", "Content-Type": "application/json" };

async function post(projectId: string, path: string, body: unknown): Promise<{ status: number; json: any }> {
  const res = await exports.default.fetch(API(projectId, path), {
    method: "POST",
    headers: HEADERS,
    body: JSON.stringify(body)
  });
  return { status: res.status, json: await res.json() };
}

async function get(projectId: string, path: string): Promise<{ status: number; json: any }> {
  const res = await exports.default.fetch(API(projectId, path), { headers: HEADERS });
  return { status: res.status, json: await res.json() };
}

async function sql<T>(stub: DurableObjectStub<ProjectBrainDO>, query: string, ...params: unknown[]): Promise<T[]> {
  return runInDurableObject(stub, async (_i: ProjectBrainDO, state) => {
    return state.storage.sql.exec(query, ...params).toArray() as T[];
  });
}

function snapshot(taskId: string) {
  return {
    task_id: taskId,
    original_goal: "goal",
    current_cursor: { phase: "implementation", next_immediate_action: "continue" },
    dead_ends_do_not_repeat: [],
    files_touched_and_learned: [],
    workspace_ref: { base_main_sha: "sha_0" },
    updated_at: Date.now()
  };
}

/** ~100 KB patch with multi-byte characters so chunk edges are exercised. */
function bigPatch(): string {
  const lines: string[] = ["diff --git a/src/x.ts b/src/x.ts", "--- a/src/x.ts", "+++ b/src/x.ts"];
  for (let i = 0; i < 2500; i++) lines.push(`+const satır_${i} = "çğışöü — ${"ğ".repeat(i % 7)}";`);
  return lines.join("\n") + "\n";
}

describe("handoff patch is paged, not returned whole (#18)", () => {
  it("MCP resume inlines only small patches; REST route pages the patch losslessly", async () => {
    const projectId = "patch-chunk-proj";
    const stub = env.PROJECT_BRAIN.getByName(projectId);
    const patch = bigPatch();
    await stub.saveHandoff({
      projectId,
      task_id: "task-big",
      session_id: "sess-a",
      status: "paused",
      snapshot: snapshot("task-big"),
      patch_text: patch
    });

    const bundle = await stub.resumeTask({ projectId, task_id: "task-big", new_session_id: "sess-b" });
    expect(bundle.inline_patch).toBeNull();
    expect(bundle.patch_info?.inline).toBe(false);
    expect(bundle.patch_info?.total_bytes).toBe(new TextEncoder().encode(patch).byteLength);
    expect(bundle.patch_info?.chunk_route).toBe(`/api/${projectId}/handoff/task-big/patch?offset=0&limit=16384`);
    expect(JSON.stringify(bundle).length).toBeLessThan(50_000);

    let offset: number | null = 0;
    let assembled = "";
    let sha = "";
    let calls = 0;
    while (offset !== null) {
      const res = await get(projectId, `handoff/task-big/patch?offset=${offset}&limit=10000`);
      expect(res.status).toBe(200);
      expect(new TextEncoder().encode(res.json.chunk).byteLength).toBeLessThanOrEqual(10000);
      // Every non-final chunk ends on a whole line
      if (!res.json.done) expect(res.json.chunk.endsWith("\n")).toBe(true);
      assembled += res.json.chunk;
      sha = res.json.sha256;
      offset = res.json.next_offset;
      calls++;
    }
    expect(calls).toBeGreaterThan(5);
    expect(assembled).toBe(patch);
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(patch)));
    expect(sha).toBe(Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join(""));

    // REST resume (CLI --apply-patch) still gets the whole patch by default
    await stub.saveHandoff({ projectId, task_id: "task-big", session_id: "sess-b", status: "paused", snapshot: snapshot("task-big") });
    const rest = await post(projectId, "resume", { task_id: "task-big", new_session_id: "sess-c" });
    expect(rest.status).toBe(200);
    expect(rest.json.inline_patch).toBe(patch);
    expect(rest.json.patch_info.inline).toBe(true);

    const missing = await get(projectId, "handoff/nope/patch");
    expect(missing.status).toBe(404);
  });

  it("a chunk with no newline is cut on a UTF-8 character boundary", async () => {
    const projectId = "patch-chunk-utf8";
    const stub = env.PROJECT_BRAIN.getByName(projectId);
    const patch = "ğ".repeat(3000); // 6000 bytes, no newline
    await stub.saveHandoff({ projectId, task_id: "t", session_id: "s", snapshot: snapshot("t"), patch_text: patch });
    const a = await stub.getHandoffPatchChunk({ projectId, task_id: "t", offset: 0, limit: 1025 });
    if (!a.ok) throw new Error("expected chunk");
    expect(a.next_offset).toBe(1024);
    const b = await stub.getHandoffPatchChunk({ projectId, task_id: "t", offset: 1025, limit: 999999 });
    if (!b.ok) throw new Error("expected chunk");
    expect(b.offset).toBe(1024); // moved back to a character start
    expect(a.chunk + b.chunk).toBe(patch);
  });
});

describe("Stop is a turn end, SessionEnd is the session end (#23)", () => {
  it("turn-end keeps session active and task in progress; end idles, releases, pauses; next turn restores", async () => {
    const projectId = "turn-end-proj";
    const stub = env.PROJECT_BRAIN.getByName(projectId);
    await stub.registerSession({ projectId, session_id: "s1", environment: "local", task_id: "t1" });
    await stub.saveHandoff({ projectId, task_id: "t1", session_id: "s1", status: "in_progress", snapshot: snapshot("t1") });
    await stub.claimSymbols({ projectId, session_id: "s1", task_id: "t1", file_path: "src/a.ts", intent: "edit" });

    const turn = await post(projectId, "sessions/turn-end", { session_id: "s1", task_id: "t1", summary: "cevap verdi" });
    expect(turn.status).toBe(200);
    expect((await sql<{ status: string }>(stub, "SELECT status FROM sessions WHERE session_id = 's1'"))[0]!.status).toBe("active");
    expect((await sql<{ status: string }>(stub, "SELECT status FROM tasks WHERE task_id = 't1'"))[0]!.status).toBe("in_progress");
    // A live owner between turns cannot be silently taken over
    const steal = await post(projectId, "resume", { task_id: "t1", new_session_id: "s2" });
    expect(steal.status).toBe(409);

    const end = await post(projectId, "sessions/end", { session_id: "s1" });
    expect(end.status).toBe(200);
    expect(end.json).toMatchObject({ ok: true, found: true, released_claims: 1, paused_tasks: ["t1"] });
    expect((await sql<{ status: string }>(stub, "SELECT status FROM sessions WHERE session_id = 's1'"))[0]!.status).toBe("closed");
    expect(await sql(stub, "SELECT id FROM symbol_claims WHERE session_id = 's1'")).toHaveLength(0);
    expect((await sql<{ status: string; paused_reason: string }>(stub, "SELECT status, paused_reason FROM tasks WHERE task_id = 't1'"))[0])
      .toEqual({ status: "paused", paused_reason: "session_end" });

    // Owner comes back (claude --resume): its next tool turn restores the task and the session
    await stub.recordToolTurn({ projectId, session_id: "s1", task_id: "t1", tool_name: "Edit", summary: "devam" });
    expect((await sql<{ status: string }>(stub, "SELECT status FROM tasks WHERE task_id = 't1'"))[0]!.status).toBe("in_progress");
    expect((await sql<{ status: string }>(stub, "SELECT status FROM sessions WHERE session_id = 's1'"))[0]!.status).toBe("active");

    // An explicit handoff pause is not undone by the old owner's later tool turns
    await stub.saveHandoff({ projectId, task_id: "t1", session_id: "s1", status: "paused", snapshot: snapshot("t1") });
    await stub.recordToolTurn({ projectId, session_id: "s1", task_id: "t1", tool_name: "Bash", summary: "trunkmates handoff" });
    expect((await sql<{ status: string }>(stub, "SELECT status FROM tasks WHERE task_id = 't1'"))[0]!.status).toBe("paused");
  });
});

describe("claims can be released, overridden with a logged reason, and are kept alive by heartbeats (#22)", () => {
  it("deny names holder/expiry/how; override bypass is per session and per claim; release frees the file", async () => {
    const projectId = "claims-proj";
    const stub = env.PROJECT_BRAIN.getByName(projectId);
    await stub.registerSession({ projectId, session_id: "holder", environment: "local", machine_label: "pc-1" });
    await stub.claimSymbols({
      projectId,
      session_id: "holder",
      file_path: "src/api.ts",
      intent: "imza değişiyor",
      severity: "breaking_contract"
    });

    const denied = await stub.checkPreEdit({ projectId, session_id: "other", file_path: "src/api.ts" });
    expect(denied.allowed).toBe(false);
    expect(denied.denied?.[0]).toMatchObject({ holder_session_id: "holder", holder_machine_label: "pc-1", file_path: "src/api.ts" });
    expect(denied.denied?.[0]?.expires_at).toBeGreaterThan(Date.now());
    expect(denied.deny_message).toContain("override_claim");
    expect(denied.deny_message).toContain("release_claims");

    // Heartbeat (holder's own pre-edit elsewhere) extends the holder's claims
    await sql(stub, "UPDATE symbol_claims SET expires_at = ? WHERE session_id = 'holder'", Date.now() + 5_000);
    await stub.checkPreEdit({ projectId, session_id: "holder", file_path: "src/other.ts" });
    const [{ expires_at }] = await sql<{ expires_at: number }>(stub, "SELECT expires_at FROM symbol_claims WHERE session_id = 'holder'");
    expect(expires_at).toBeGreaterThan(Date.now() + 60_000);

    const noReason = await post(projectId, "claims/override", { session_id: "other", file_path: "src/api.ts", reason: " " });
    expect(noReason.status).toBe(409);
    const ovr = await post(projectId, "claims/override", { session_id: "other", file_path: "src/api.ts", reason: "pc-1 çöktü" });
    expect(ovr.status).toBe(200);
    expect(ovr.json.bypassed_claims).toHaveLength(1);
    const events = await sql<{ summary: string }>(stub, "SELECT summary FROM events WHERE event_type = 'OVERRIDE_USED'");
    expect(events.some((e) => e.summary.includes("pc-1 çöktü"))).toBe(true);

    // The bypass is honoured on later pre-edit checks (hooks never carry override_reason)
    expect((await stub.checkPreEdit({ projectId, session_id: "other", file_path: "src/api.ts" })).allowed).toBe(true);
    // ...but only for that session
    expect((await stub.checkPreEdit({ projectId, session_id: "third", file_path: "src/api.ts" })).allowed).toBe(false);
    // ...and only for the bypassed claims
    await stub.claimSymbols({ projectId, session_id: "fourth", file_path: "src/api.ts", intent: "x", severity: "breaking_contract" });
    expect((await stub.checkPreEdit({ projectId, session_id: "other", file_path: "src/api.ts" })).allowed).toBe(false);

    const rel = await post(projectId, "claims/release", { session_id: "fourth" });
    expect(rel.json).toMatchObject({ ok: true, released: 1 });
    const relHolder = await post(projectId, "claims/release", { session_id: "holder", file_path: "src/api.ts" });
    expect(relHolder.json.released).toBe(1);
    expect((await stub.checkPreEdit({ projectId, session_id: "third", file_path: "src/api.ts" })).allowed).toBe(true);
    const nothing = await post(projectId, "claims/override", { session_id: "third", file_path: "src/api.ts", reason: "r" });
    expect(nothing.status).toBe(409);
    expect(nothing.json.code).toBe("nothing_to_override");
  });
});

describe("alarm prunes storage by a configurable retention policy (#48)", () => {
  it("deletes old idle sessions, finished landing rows, old events, old landed_commits and orphan patches", async () => {
    const projectId = "prune-proj";
    const stub = env.PROJECT_BRAIN.getByName(projectId);
    await stub.registerSession({ projectId, session_id: "live", environment: "local" });
    const day = 24 * 60 * 60 * 1000;
    const old = Date.now() - 40 * day;

    const set = await exports.default.fetch(API(projectId, "retention"), {
      method: "PUT",
      headers: ADMIN_HEADERS,
      body: JSON.stringify({ landedCommitsKeep: 50 })
    });
    expect(set.status).toBe(200);
    expect(((await set.json()) as any).retention).toMatchObject({ landedCommitsKeep: 50, eventDays: 30 });
    const bad = await exports.default.fetch(API(projectId, "retention"), {
      method: "PUT",
      headers: ADMIN_HEADERS,
      body: JSON.stringify({ noSuchKey: 1 })
    });
    expect(bad.status).toBe(400);

    await runInDurableObject(stub, async (_i: ProjectBrainDO, state) => {
      const q = state.storage.sql;
      q.exec("INSERT INTO sessions (session_id, environment, status, last_heartbeat, created_at) VALUES ('gone', 'local', 'idle', ?, ?)", old, old);
      q.exec("INSERT INTO sessions (session_id, environment, status, last_heartbeat, created_at) VALUES ('recent-idle', 'local', 'idle', ?, ?)", Date.now(), Date.now());
      q.exec("INSERT INTO landing_queue (id, session_id, lane_id, base_sha, changed_files_json, status, created_at) VALUES ('lq-old', 's', 'l', 'b', '[]', 'landed', ?)", old);
      q.exec("INSERT INTO landing_queue (id, session_id, lane_id, base_sha, changed_files_json, status, created_at, lease_expires_at) VALUES ('lq-wait', 's', 'l', 'b', '[]', 'waiting', ?, ?)", old, Date.now() + day);
      for (let i = 0; i < 60; i++) {
        q.exec(
          "INSERT INTO landed_commits (sha, parent_base_sha, lane_id, lock_key, changed_files_json, session_id, created_at) VALUES (?, ?, 'l', 'l', '[]', 's', ?)",
          `sha_${i}`, i === 0 ? "root" : `sha_${i - 1}`, old
        );
      }
      q.exec("INSERT INTO events (id, from_session, target_scope, event_type, summary, created_at) VALUES ('e-old', 's', 'all', 'LANDED', 'x', ?)", old);
      q.exec("INSERT INTO events (id, from_session, target_scope, event_type, summary, created_at) VALUES ('e-new', 's', 'all', 'LANDED', 'x', ?)", Date.now());
      const blob = new Uint8Array([1, 2, 3]);
      q.exec("INSERT INTO patch_blobs (patch_key, task_id, payload, raw_bytes, created_at) VALUES ('orphan', 't0', ?, 3, ?)", blob, old);
      q.exec("INSERT INTO patch_blobs (patch_key, task_id, payload, raw_bytes, created_at) VALUES ('kept', 't1', ?, 3, ?)", blob, old);
      q.exec("INSERT INTO patch_blobs (patch_key, task_id, payload, raw_bytes, created_at) VALUES ('landed-p', 't2', ?, 3, ?)", blob, old);
      q.exec("INSERT INTO patch_blobs (patch_key, task_id, payload, raw_bytes, created_at) VALUES ('fresh-orphan', 't3', ?, 3, ?)", blob, Date.now());
      q.exec("INSERT INTO tasks (task_id, title, original_goal, status, patch_ref, updated_at) VALUES ('t1', 't1', 'g', 'paused', 'sqlite:kept', ?)", old);
      q.exec("INSERT INTO tasks (task_id, title, original_goal, status, patch_ref, updated_at) VALUES ('t2', 't2', 'g', 'landed', 'sqlite:landed-p', ?)", old);
      q.exec("INSERT INTO wake_outbox (id, dedupe_key, target_id, event_type, summary, status, next_attempt_at, created_at, updated_at) VALUES ('w-old', 'd', 'tg', 'X', 's', 'delivered', 0, ?, ?)", old, old);
      q.exec("INSERT INTO wake_outbox (id, dedupe_key, target_id, event_type, summary, status, next_attempt_at, created_at, updated_at) VALUES ('w-pend', 'd2', 'tg', 'X', 's', 'pending', ?, ?, ?)", Date.now() + day, old, old);
    });

    const pruneRes = await exports.default.fetch(API(projectId, "maintenance/prune"), {
      method: "POST",
      headers: ADMIN_HEADERS,
      body: "{}"
    });
    const res = { status: pruneRes.status, json: (await pruneRes.json()) as any };
    expect(res.status).toBe(200);
    expect(res.json.report).toMatchObject({
      ran: true,
      sessions: 1,
      landing_rows: 1,
      landed_commits: 10,
      events: 1,
      landed_patches_dropped: 1,
      patch_blobs: 2,
      wake_outbox: 1
    });
    const ids = async (q: string) => (await sql<{ id: string }>(stub, q)).map((r) => r.id).sort();
    expect(await ids("SELECT session_id AS id FROM sessions")).toEqual(["live", "recent-idle"]);
    expect(await ids("SELECT id FROM landing_queue")).toEqual(["lq-wait"]);
    expect(await ids("SELECT id FROM events")).toEqual(["e-new"]);
    expect(await ids("SELECT patch_key AS id FROM patch_blobs")).toEqual(["fresh-orphan", "kept"]);
    expect(await ids("SELECT id FROM wake_outbox")).toEqual(["w-pend"]);
    const commits = await sql<{ sha: string }>(stub, "SELECT sha FROM landed_commits ORDER BY seq ASC");
    expect(commits).toHaveLength(50);
    expect(commits[0]!.sha).toBe("sha_10");

    // The alarm path is throttled: right after a run it does nothing
    const again = await runInDurableObject(stub, (i: ProjectBrainDO) => i.pruneStorage());
    expect(again.ran).toBe(false);
    await runDurableObjectAlarm(stub);

    const indexes = (await sql<{ name: string }>(stub, "SELECT name FROM sqlite_master WHERE type = 'index'")).map((r) => r.name);
    for (const name of ["idx_landing_queue_status", "idx_sessions_status", "idx_claims_expires", "idx_landed_commits_parent"]) {
      expect(indexes).toContain(name);
    }
  });

  it("acquire reads landed_commits by index: a pruned base is unknown and needs a re-verify", async () => {
    const projectId = "prune-acquire-proj";
    const stub = env.PROJECT_BRAIN.getByName(projectId);
    await runInDurableObject(stub, async (_i: ProjectBrainDO, state) => {
      const q = state.storage.sql;
      q.exec("INSERT INTO landed_commits (sha, parent_base_sha, lane_id, lock_key, changed_files_json, session_id, created_at) VALUES ('m1', 'm0', 'l', 'l', '[\"x.ts\"]', 's', 1)");
      q.exec("INSERT INTO landed_commits (sha, parent_base_sha, lane_id, lock_key, changed_files_json, session_id, created_at) VALUES ('m2', 'm1', 'l', 'l', '[\"y.ts\"]', 's', 2)");
      q.exec("INSERT INTO project_meta (key, value, updated_at) VALUES ('latest_main_sha', 'm2', 1)");
    });
    const known = await stub.acquireLandingToken({
      projectId, session_id: "a", lane_id: "web", base_sha: "m1", changed_files: ["z.ts"]
    });
    expect(known.status).toBe("token_granted");
    await stub.completeLanding({ projectId, queue_id: known.queue_id, status: "aborted", session_id: "a" });
    const unknown = await stub.acquireLandingToken({
      projectId, session_id: "b", lane_id: "web", base_sha: "pruned-or-foreign", changed_files: ["z.ts"]
    });
    expect(unknown.status).toBe("reverify_required");
  });
});
