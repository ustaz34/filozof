import { env } from "cloudflare:workers";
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
