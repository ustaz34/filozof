import { runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { AgentBrainConfigSchema } from "@agent-brain/shared";

const HEADERS = { Authorization: "Bearer test-brain-secret-key", "Content-Type": "application/json" };

describe("landing/check: what is between the tested base and main", () => {
  it("accepts recorded landings elsewhere; asks for a new test after a gap or a landing on the same files", async () => {
    const projectId = "land-check";
    const stub = env.PROJECT_BRAIN.getByName(projectId);
    const lane = (id: string) => ({ id, paths: [`${id}/**`], testCommand: "true" });
    await stub.configureProject({ projectId, config: AgentBrainConfigSchema.parse({ projectId, lanes: [lane("web"), lane("api")] }) });
    const land = async (session_id: string, lane_id: string, file: string, onto: string, sha: string, tells = true) => {
      const t = await stub.acquireLandingToken({ projectId, session_id, lane_id, base_sha: onto, origin_main_sha: onto, changed_files: [file] });
      expect(t.status).toBe("token_granted");
      await stub.completeLanding({ projectId, queue_id: t.queue_id, session_id, landed_sha: sha, ...(tells ? { onto_sha: onto } : {}), status: "landed" });
    };
    await land("s1", "api", "api/a.ts", "m0", "m1");
    await land("s2", "api", "api/b.ts", "m1", "m2");
    // m3 was pushed around the brain; the next landing sits on it.
    await land("s3", "api", "api/c.ts", "m3", "m4");

    // An older client did not say what it pushed onto; its parent is a guess.
    await land("s4", "api", "api/d.ts", "m4", "m5", false);

    const mine = await stub.acquireLandingToken({ projectId, session_id: "me", lane_id: "web", base_sha: "m5", origin_main_sha: "m5", changed_files: ["web/x.ts"] });
    const check = async (base_sha: string, onto_sha: string, changed_files = ["web/x.ts"]) => {
      const res = await exports.default.fetch(`http://example.com/api/${projectId}/landing/check`, {
        method: "POST",
        headers: HEADERS,
        body: JSON.stringify({ queue_id: mine.queue_id, base_sha, onto_sha, changed_files })
      });
      return res.json<{ ok: boolean; reverify_required?: boolean; reason?: string }>();
    };
    expect(await check("m0", "m2")).toEqual({ ok: true, reverify_required: false });
    expect((await check("m0", "m2", ["api/a.ts"])).reverify_required).toBe(true);
    // m4 is recorded and newest, but m3 in between is not.
    const gap = await check("m2", "m4");
    expect(gap.reverify_required).toBe(true);
    expect(gap.reason).toContain("m3");
    expect((await check("m4", "m5")).reverify_required).toBe(true);
  }, 30_000); // the first request opens the Durable Object cold
});

describe("two green landings that use each other's files", () => {
  const setup = async (projectId: string) => {
    const stub = env.PROJECT_BRAIN.getByName(projectId);
    await stub.configureProject({
      projectId,
      config: AgentBrainConfigSchema.parse({ projectId, lanes: [{ id: "web", paths: ["src/**"], testCommand: "true", mode: "parallel" }, { id: "api", paths: ["api/**"], testCommand: "true", mode: "parallel" }] })
    });
    const ask = (session_id: string, file: string, imports: string[] | null | undefined, origin_main_sha = "m0", lane_id = "web") =>
      stub.acquireLandingToken({ projectId, session_id, lane_id, base_sha: "m0", origin_main_sha, changed_files: [file], imports });
    const done = (session_id: string, queue_id: string) => stub.completeLanding({ projectId, queue_id, session_id, landed_sha: "m1", onto_sha: "m0", status: "landed" });
    const entry = async (queue_id: string) => (await runInDurableObject(stub, (_o, s) => s.storage.sql.exec<{ status: string }>("SELECT status FROM landing_queue WHERE id = ?", queue_id).toArray()))[0];
    return { ask, done, entry };
  };

  it("the second is tested again, whichever of the two does the importing", async () => {
    const a = await setup("land-imports-a");
    const first = await a.ask("s1", "src/util.ts", []);
    // The user of util.ts waits in the queue while the change of util.ts lands.
    const waiting = await a.ask("s2", "src/page.ts", ["src/util.ts"]);
    expect(waiting.status).toBe("waiting");
    expect((await a.done("s1", first.queue_id)).promoted_next).toBeNull();
    expect((await a.entry(waiting.queue_id))?.status).toBe("reverify_required");
    const later = await a.ask("s3", "src/other.ts", ["src/util.ts"], "m1");
    expect(later).toMatchObject({ status: "reverify_required" });
    expect(later.reason).toContain("src/util.ts");
    expect((await a.ask("s4", "src/unrelated.ts", ["src/x.ts"], "m1")).reverify_required).toBe(false);

    const b = await setup("land-imports-b");
    const user = await b.ask("s1", "src/page.ts", ["src/util.ts"]);
    await b.done("s1", user.queue_id);
    expect((await b.ask("s2", "src/util.ts", [], "m1")).status).toBe("reverify_required");
  }, 30_000);

  it("a language without known imports is tested again after a landing in its own lane only", async () => {
    const { ask, done } = await setup("land-imports-unknown");
    const first = await ask("s1", "src/a.py", null);
    await done("s1", first.queue_id);
    expect((await ask("s2", "api/b.py", null, "m1", "api")).reverify_required).toBe(false);
    expect((await ask("s3", "src/b.py", null, "m1")).status).toBe("reverify_required");
  }, 30_000);
});

describe("landing one commit of a session's standing task", () => {
  it("keeps the task open, unless another task waits for it; a plain task closes", async () => {
    const projectId = "land-standing";
    const stub = env.PROJECT_BRAIN.getByName(projectId);
    const land = async (task_id: string, sha: string) => {
      const session_id = `s-${task_id}`;
      await stub.registerSession({ projectId, session_id, task_id, environment: "local" });
      await stub.setTaskDependencies({ projectId, task_id, depends_on: [] });
      if (task_id !== "plain") await stub.setPinnedGoal({ projectId, task_id, session_id, goal: "uzun iş" });
      if (task_id === "awaited") await stub.setTaskDependencies({ projectId, task_id: "next", depends_on: ["awaited"] });
      const t = await stub.acquireLandingToken({ projectId, session_id, task_id, lane_id: "web", base_sha: "m0", origin_main_sha: "m0", changed_files: ["a.ts"] });
      await stub.completeLanding({ projectId, queue_id: t.queue_id, session_id, landed_sha: sha, onto_sha: "m0", status: "landed" });
      return (await stub.getTask({ projectId, task_id }))!.task.status;
    };
    expect(await land("standing", "c1")).toBe("in_progress");
    expect(await land("awaited", "c2")).toBe("landed");
    expect(await land("plain", "c3")).toBe("landed");
  }, 30_000);
});

describe("two landings of one session", () => {
  const files = (f: string) => ({ lane_id: "web", base_sha: "m0", origin_main_sha: "m0", changed_files: [f] });
  it("are two entries; a repeated request of one run is not", async () => {
    const projectId = "land-attempts";
    const stub = env.PROJECT_BRAIN.getByName(projectId);
    const a = await stub.acquireLandingToken({ projectId, session_id: "s", attempt_id: "a", ...files("a.ts") });
    expect(a.status).toBe("token_granted");
    expect((await stub.acquireLandingToken({ projectId, session_id: "s", attempt_id: "a", ...files("a.ts") })).queue_id).toBe(a.queue_id);
    const b = await stub.acquireLandingToken({ projectId, session_id: "s", attempt_id: "b", ...files("b.ts") });
    expect(b.status).toBe("waiting");
    expect(b.queue_id).not.toBe(a.queue_id);
    await stub.completeLanding({ projectId, queue_id: a.queue_id, session_id: "s", landed_sha: "m1", onto_sha: "m0", status: "landed" });
    // b's own files are what is compared and recorded.
    const second = await stub.completeLandingChecked({ projectId, queue_id: a.queue_id, session_id: "s", landed_sha: "m2", onto_sha: "m1", status: "landed" });
    expect(second).toMatchObject({ ok: false, code: "already_landed" });
  }, 30_000);

  it("a client without attempt ids does not get the token of other work, nor past the dependency gate", async () => {
    const projectId = "land-legacy";
    const stub = env.PROJECT_BRAIN.getByName(projectId);
    const a = await stub.acquireLandingToken({ projectId, session_id: "s", ...files("a.ts") });
    expect(a.status).toBe("token_granted");
    expect((await stub.acquireLandingToken({ projectId, session_id: "s", ...files("a.ts") })).queue_id).toBe(a.queue_id);
    await stub.setTaskDependencies({ projectId, task_id: "t", depends_on: ["unlanded"] });
    const b = await stub.acquireLandingToken({ projectId, session_id: "s", task_id: "t", ...files("b.ts") });
    expect(b.status).toBe("waiting_dependency");
    expect((await stub.getLandingEntry(a.queue_id))!.status).toBe("aborted");
  }, 30_000);

  it("a token cannot be renewed for ever", async () => {
    const projectId = "land-hold";
    const stub = env.PROJECT_BRAIN.getByName(projectId);
    const a = await stub.acquireLandingToken({ projectId, session_id: "s", attempt_id: "a", ...files("a.ts") });
    const renew = () => stub.renewLanding({ projectId, queue_id: a.queue_id, session_id: "s" });
    expect((await renew()).ok).toBe(true);
    await runInDurableObject(stub, (_o, state) => {
      state.storage.sql.exec("UPDATE landing_queue SET granted_at = granted_at - ?", 7 * 60 * 60_000);
    });
    expect(await renew()).toMatchObject({ ok: false, code: "expired" });
  }, 30_000);
});
