import { env, exports } from "cloudflare:workers";
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { ProjectBrainDO } from "../src/brain-do.js";

type CapturedRequest = { url: string; body: string };

/** Replaces the DO's outbound wake fetch with a stub; returns the capture list. */
async function stubWakeFetch(
  stub: DurableObjectStub<ProjectBrainDO>,
  respond: (url: string, attempt: number) => Response | Promise<Response>
): Promise<void> {
  await runInDurableObject(stub, async (instance: ProjectBrainDO) => {
    const captured: CapturedRequest[] = [];
    let attempt = 0;
    (instance as unknown as { __captured: CapturedRequest[] }).__captured = captured;
    (instance as unknown as { wakeFetch: (u: string, i: RequestInit) => Promise<Response> }).wakeFetch =
      async (url: string, init: RequestInit) => {
        attempt++;
        captured.push({ url, body: String(init.body ?? "") });
        return respond(url, attempt);
      };
  });
}

async function capturedRequests(stub: DurableObjectStub<ProjectBrainDO>): Promise<CapturedRequest[]> {
  return runInDurableObject(stub, async (instance: ProjectBrainDO) => {
    return [...((instance as unknown as { __captured?: CapturedRequest[] }).__captured ?? [])];
  });
}

describe("wake prompts (#46)", () => {
  it("tells woken Claude Code routines to call the real resume_task tool", async () => {
    const projectId = "wake-prompt-proj";
    const stub = env.PROJECT_BRAIN.getByName(projectId);
    await stub.registerWakeTarget({
      projectId,
      target_id: "routine-x",
      task_id: "task-x",
      kind: "claude_routine",
      endpoint_url: "https://api.anthropic.com/v1/claude_code/routines/trig_abc/fire",
      // Bound in vitest.config.ts, so the routine token is present and the routine is fired.
      secret_header_env: "WAKE_ALLOWED_SECRET",
      events: ["DEPENDENCY_READY"]
    });
    await stubWakeFetch(stub, () => new Response(JSON.stringify({}), { status: 200 }));

    const res = await stub.dispatchWake({
      projectId,
      event_type: "DEPENDENCY_READY",
      task_id: "task-x",
      summary: "deps landed"
    });
    expect(res.routines_fired).toBe(1);
    const reqs = await capturedRequests(stub);
    expect(reqs).toHaveLength(1);
    const text = (JSON.parse(reqs[0]!.body) as { text: string }).text;
    expect(text).toContain('resume_task(task_id="task-x"');
    expect(text).not.toContain("resume_handoff");
  });
});

describe("landing marks the derived task landed (#8)", () => {
  async function setupDeps(projectId: string) {
    const stub = env.PROJECT_BRAIN.getByName(projectId);
    // task-fe depends on task-be; task-be is landed by a session that never passes task_id
    await stub.setTaskDependencies({ projectId, task_id: "task-be", depends_on: [] });
    await stub.setTaskDependencies({ projectId, task_id: "task-fe", depends_on: ["task-be"] });
    return stub;
  }

  it("uses the task the session is bound to when land omits task_id", async () => {
    const projectId = "land-derive-bound";
    const stub = await setupDeps(projectId);
    await stub.registerSession({ projectId, session_id: "sess-be", environment: "local", task_id: "task-be" });

    const ticket = await stub.acquireLandingToken({
      projectId,
      session_id: "sess-be",
      lane_id: "web",
      base_sha: "sha_0",
      changed_files: ["apps/web/api.ts"]
    });
    expect(ticket.status).toBe("token_granted");
    expect((await stub.getLandingEntry(ticket.queue_id))?.task_id).toBe("task-be");

    await stub.completeLanding({ projectId, queue_id: ticket.queue_id, landed_sha: "sha_1", status: "landed" });

    const snap = await stub.getDashboardSnapshot(projectId);
    expect(snap.tasks.find((t) => t.task_id === "task-be")?.status).toBe("landed");
    expect(snap.tasks.find((t) => t.task_id === "task-fe")?.status).toBe("ready_to_land");
    expect(
      snap.events.some((e) => e.event_type === "DEPENDENCY_READY" && e.target_scope === "task-fe")
    ).toBe(true);
  });

  it("derives the task from ownership (handoff owner) and through the waiting queue", async () => {
    const projectId = "land-derive-owner";
    const stub = await setupDeps(projectId);
    // Session is registered without a task, but owns task-be through a saved handoff
    await stub.registerSession({ projectId, session_id: "sess-be", environment: "local" });
    await stub.saveHandoff({
      projectId,
      task_id: "task-be",
      session_id: "sess-be",
      snapshot: {
        task_id: "task-be",
        original_goal: "backend",
        current_cursor: { phase: "implementation", next_immediate_action: "land" },
        dead_ends_do_not_repeat: [],
        files_touched_and_learned: [],
        workspace_ref: { base_main_sha: "sha_0" },
        updated_at: Date.now()
      }
    });
    // Someone else holds the token, so sess-be waits and is promoted later
    const other = await stub.acquireLandingToken({
      projectId,
      session_id: "sess-other",
      lane_id: "mobile",
      base_sha: "sha_0",
      changed_files: ["apps/mobile/x.ts"]
    });
    const waiting = await stub.acquireLandingToken({
      projectId,
      session_id: "sess-be",
      lane_id: "web",
      base_sha: "sha_0",
      changed_files: ["apps/web/api.ts"]
    });
    expect(waiting.status).toBe("waiting");
    expect((await stub.getLandingEntry(waiting.queue_id))?.task_id).toBe("task-be");

    const done = await stub.completeLanding({ projectId, queue_id: other.queue_id, landed_sha: "sha_1", status: "landed" });
    expect(done.promoted_next?.id).toBe(waiting.queue_id);
    await stub.completeLanding({ projectId, queue_id: waiting.queue_id, landed_sha: "sha_2", status: "landed" });

    const snap = await stub.getDashboardSnapshot(projectId);
    expect(snap.tasks.find((t) => t.task_id === "task-be")?.status).toBe("landed");
    expect(snap.tasks.find((t) => t.task_id === "task-fe")?.status).toBe("ready_to_land");
  });
});

const API = (projectId: string, path: string) => `http://example.com/api/${projectId}/${path}`;
const HEADERS = { Authorization: "Bearer test-brain-secret-key", "Content-Type": "application/json" };

async function post(projectId: string, path: string, body: unknown): Promise<{ status: number; json: any }> {
  const res = await exports.default.fetch(API(projectId, path), {
    method: "POST",
    headers: HEADERS,
    body: JSON.stringify(body)
  });
  return { status: res.status, json: await res.json() };
}

async function sql<T>(stub: DurableObjectStub<ProjectBrainDO>, query: string, ...params: unknown[]): Promise<T[]> {
  return runInDurableObject(stub, async (_i: ProjectBrainDO, state) => {
    return state.storage.sql.exec(query, ...params).toArray() as T[];
  });
}

function acquire(stub: DurableObjectStub<ProjectBrainDO>, projectId: string, session: string, file: string, base = "sha_0") {
  return stub.acquireLandingToken({
    projectId,
    session_id: session,
    lane_id: "web",
    base_sha: base,
    changed_files: [file]
  });
}

describe("landing waiting queue liveness (#20)", () => {
  it("dedupes retries of the same session instead of inserting duplicate waiting rows", async () => {
    const projectId = "q-dedupe";
    const stub = env.PROJECT_BRAIN.getByName(projectId);
    await acquire(stub, projectId, "holder", "apps/web/a.ts");
    const w1 = await acquire(stub, projectId, "retrier", "apps/web/b.ts");
    const w2 = await acquire(stub, projectId, "retrier", "apps/web/b.ts");
    const w3 = await acquire(stub, projectId, "retrier", "apps/web/c.ts");
    expect(w1.status).toBe("waiting");
    expect(w2.queue_id).toBe(w1.queue_id);
    expect(w3.queue_id).toBe(w1.queue_id);
    const rows = await sql<{ cnt: number }>(
      stub,
      "SELECT COUNT(*) AS cnt FROM landing_queue WHERE session_id = 'retrier' AND status = 'waiting'"
    );
    expect(rows[0]!.cnt).toBe(1);
    const entry = await stub.getLandingEntry(w1.queue_id);
    expect(JSON.parse(entry!.changed_files_json)).toEqual(["apps/web/c.ts"]);
  });

  it("never promotes a dead waiter (lease ran out or stopped polling) and expires it", async () => {
    const projectId = "q-dead";
    const stub = env.PROJECT_BRAIN.getByName(projectId);
    const holder = await acquire(stub, projectId, "holder", "apps/web/a.ts");
    const deadLease = await acquire(stub, projectId, "gave-up-long-ago", "apps/web/b.ts");
    const silent = await acquire(stub, projectId, "gave-up-recently", "apps/web/c.ts");
    const live = await acquire(stub, projectId, "alive", "apps/web/d.ts");
    const past = Date.now() - 120_000;
    await sql(stub, "UPDATE landing_queue SET lease_expires_at = ?, last_seen_at = ? WHERE id = ?", past, past, deadLease.queue_id);
    // Lease still valid but not seen for 60 s (> 15 s freshness): must be skipped, not granted
    await sql(stub, "UPDATE landing_queue SET last_seen_at = ? WHERE id = ?", Date.now() - 60_000, silent.queue_id);

    const done = await stub.completeLanding({ projectId, queue_id: holder.queue_id, landed_sha: "sha_1", status: "landed" });
    expect(done.promoted_next?.id).toBe(live.queue_id);
    expect((await stub.getLandingEntry(deadLease.queue_id))?.status).toBe("aborted");
    expect((await stub.getLandingEntry(silent.queue_id))?.status).toBe("waiting");
  });

  it("expires dead waiters in the alarm and keeps live (polled) ones", async () => {
    const projectId = "q-alarm";
    const stub = env.PROJECT_BRAIN.getByName(projectId);
    await acquire(stub, projectId, "holder", "apps/web/a.ts");
    const dead = await acquire(stub, projectId, "dead", "apps/web/b.ts");
    const polled = await acquire(stub, projectId, "polled", "apps/web/c.ts");
    await sql(stub, "UPDATE landing_queue SET lease_expires_at = ? WHERE id IN (?, ?)", Date.now() - 1, dead.queue_id, polled.queue_id);
    // Polling through REST is a heartbeat... but only before the lease ran out:
    const pollDead = await exports.default.fetch(API(projectId, `landing/${polled.queue_id}`), { headers: HEADERS });
    expect(pollDead.status).toBe(200);
    expect(((await pollDead.json()) as any).entry.status).toBe("aborted");

    const fresh = await acquire(stub, projectId, "fresh", "apps/web/d.ts");
    const before = await stub.getLandingEntry(fresh.queue_id);
    const pollRes = await exports.default.fetch(API(projectId, `landing/${fresh.queue_id}`), { headers: HEADERS });
    expect(pollRes.status).toBe(200);
    const after = await sql<{ lease_expires_at: number }>(stub, "SELECT lease_expires_at FROM landing_queue WHERE id = ?", fresh.queue_id);
    expect(after[0]!.lease_expires_at).toBeGreaterThanOrEqual((before as any).lease_expires_at);

    await runInDurableObject(stub, async (_i: ProjectBrainDO, state) => {
      await state.storage.setAlarm(Date.now() + 1000);
    });
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect((await stub.getLandingEntry(dead.queue_id))?.status).toBe("aborted");
    expect((await stub.getLandingEntry(fresh.queue_id))?.status).toBe("waiting");
  });

  it("abort route drops a waiting entry; a holder's abort hands the token on", async () => {
    const projectId = "q-abort";
    const stub = env.PROJECT_BRAIN.getByName(projectId);
    const holder = await acquire(stub, projectId, "holder", "apps/web/a.ts");
    const quitter = await acquire(stub, projectId, "quitter", "apps/web/b.ts");
    const next = await acquire(stub, projectId, "next", "apps/web/c.ts");

    const wrong = await post(projectId, "landing/abort", { queue_id: quitter.queue_id, session_id: "someone-else" });
    expect(wrong.status).toBe(409);
    const ok = await post(projectId, "landing/abort", { queue_id: quitter.queue_id, session_id: "quitter", reason: "gave up" });
    expect(ok.status).toBe(200);
    expect(ok.json.ok).toBe(true);
    expect((await stub.getLandingEntry(quitter.queue_id))?.status).toBe("aborted");

    const handOver = await post(projectId, "landing/abort", { queue_id: holder.queue_id, session_id: "holder" });
    expect(handOver.status).toBe(200);
    expect(handOver.json.promoted_next.id).toBe(next.queue_id);
    expect((await stub.getLandingEntry(next.queue_id))?.status).toBe("token_granted");
  });
});

describe("landing token renew, holder check and monotonic main (#21)", () => {
  it("renews the holder's token and a waiter's lease; rejects non-holders and expired entries with 409", async () => {
    const projectId = "tok-renew";
    const stub = env.PROJECT_BRAIN.getByName(projectId);
    const holder = await acquire(stub, projectId, "holder", "apps/web/a.ts");
    const waiter = await acquire(stub, projectId, "waiter", "apps/web/b.ts");
    await sql(stub, "UPDATE landing_queue SET token_expires_at = ? WHERE id = ?", Date.now() + 5_000, holder.queue_id);

    const renewed = await post(projectId, "landing/renew", { queue_id: holder.queue_id, session_id: "holder" });
    expect(renewed.status).toBe(200);
    expect(renewed.json.ok).toBe(true);
    expect(renewed.json.expires_at).toBeGreaterThan(Date.now() + 50_000);

    const waiterRenew = await post(projectId, "landing/renew", { queue_id: waiter.queue_id, session_id: "waiter" });
    expect(waiterRenew.status).toBe(200);
    expect(waiterRenew.json.status).toBe("waiting");

    const foreign = await post(projectId, "landing/renew", { queue_id: holder.queue_id, session_id: "waiter" });
    expect(foreign.status).toBe(409);
    expect(foreign.json.code).toBe("not_holder");

    await sql(stub, "UPDATE landing_queue SET token_expires_at = ? WHERE id = ?", Date.now() - 1, holder.queue_id);
    const late = await post(projectId, "landing/renew", { queue_id: holder.queue_id, session_id: "holder" });
    expect(late.status).toBe(409);
    expect(late.json.code).toBe("expired");

    const missing = await post(projectId, "landing/renew", { queue_id: "lnd_nope", session_id: "holder" });
    expect(missing.status).toBe(404);
  });

  it("rejects completion by a non-holder or with an expired token unless a logged override is given", async () => {
    const projectId = "tok-complete";
    const stub = env.PROJECT_BRAIN.getByName(projectId);
    const holder = await acquire(stub, projectId, "holder", "apps/web/a.ts");
    const waiter = await acquire(stub, projectId, "waiter", "apps/web/b.ts");

    const notHolder = await post(projectId, "landing/complete", {
      queue_id: waiter.queue_id,
      landed_sha: "sha_x",
      status: "landed"
    });
    expect(notHolder.status).toBe(409);
    const wrongSession = await post(projectId, "landing/complete", {
      queue_id: holder.queue_id,
      session_id: "waiter",
      landed_sha: "sha_x",
      status: "landed"
    });
    expect(wrongSession.status).toBe(409);

    await sql(stub, "UPDATE landing_queue SET token_expires_at = ? WHERE id = ?", Date.now() - 1, holder.queue_id);
    const expired = await post(projectId, "landing/complete", {
      queue_id: holder.queue_id,
      session_id: "holder",
      landed_sha: "sha_1",
      status: "landed"
    });
    expect(expired.status).toBe(409);
    expect(expired.json.code).toBe("expired");
    expect((await stub.getRadar({ projectId })).latest_main_sha).toBeNull();

    const overridden = await post(projectId, "landing/complete", {
      queue_id: holder.queue_id,
      session_id: "holder",
      landed_sha: "sha_1",
      status: "landed",
      override_reason: "push already reached origin before the token expired"
    });
    expect(overridden.status).toBe(200);
    expect(overridden.json.entry.status).toBe("landed");
    const snap = await stub.getDashboardSnapshot(projectId);
    expect(snap.events.some((e) => e.event_type === "OVERRIDE_USED" && e.summary.includes(holder.queue_id))).toBe(true);
  });

  it("does not move latest_main_sha backwards when completions arrive out of order", async () => {
    const projectId = "tok-monotonic";
    const stub = env.PROJECT_BRAIN.getByName(projectId);
    const a = await acquire(stub, projectId, "sess-a", "apps/web/a.ts");
    // A's token expires (no renew); B gets the next token, pushes and completes first
    await sql(stub, "UPDATE landing_queue SET token_expires_at = ? WHERE id = ?", Date.now() - 1, a.queue_id);
    const b = await acquire(stub, projectId, "sess-b", "apps/web/b.ts");
    expect(b.status).toBe("token_granted");
    await stub.completeLanding({ projectId, queue_id: b.queue_id, session_id: "sess-b", onto_sha: "sha_0", landed_sha: "sha_b", status: "landed" });

    // A's late completion (it pushed earlier, on sha_0) must not move main back to sha_a
    const lateA = await stub.completeLanding({
      projectId,
      queue_id: a.queue_id,
      session_id: "sess-a",
      onto_sha: "sha_0",
      landed_sha: "sha_a",
      status: "landed",
      override_reason: "reported late"
    });
    expect(lateA.main_advanced).toBe(false);
    expect((await stub.getRadar({ projectId })).latest_main_sha).toBe("sha_b");

    // A commit rebased onto sha_b (its descendant) does advance main
    const c = await acquire(stub, projectId, "sess-c", "apps/web/c.ts", "sha_b");
    const doneC = await stub.completeLanding({ projectId, queue_id: c.queue_id, session_id: "sess-c", onto_sha: "sha_b", landed_sha: "sha_c", status: "landed" });
    expect(doneC.main_advanced).toBe(true);
    expect((await stub.getRadar({ projectId })).latest_main_sha).toBe("sha_c");
  });
});
