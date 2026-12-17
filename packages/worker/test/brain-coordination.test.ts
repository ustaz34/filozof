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
