import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { ProjectBrainDO } from "../src/brain-do.js";

describe("text one agent writes for another", () => {
  it("is stored without secrets wherever it goes, and keeps its paths", async () => {
    const projectId = "redact-all";
    const stub = env.PROJECT_BRAIN.getByName(projectId);
    const secret = "k7Pq".repeat(8);
    const text = `C:/Users/dev/app/x.ts patladı\nPAY_SECRET_KEY=${secret}`;
    for (const s of ["a", "b"]) await stub.registerSession({ projectId, session_id: s, task_id: `t-${s}`, environment: "local" });
    const asked = await stub.askAgentChecked({ projectId, session_id: "a", to_session_id: "b", question: text });
    if (!asked.ok) throw new Error(asked.error);
    await stub.replyAgent({ projectId, message_id: asked.message.id, answer: text, session_id: "b" });
    await stub.postEvent({ projectId, from_session: "a", event_type: "BLOCKED", summary: text, payload: { note: text } });
    const dead = await stub.reportDeadEnd({ projectId, scope_paths: ["x.ts"], symptom: text, tried_approach: text, why_failed: text });
    await stub.resolveDeadEnd({ projectId, id: dead.id, resolution: text });
    await stub.registerSession({ projectId, session_id: "c", environment: "local", machine_label: text, branch: text });
    await stub.syncCodeGraph({ projectId, nodes: [{ node_id: "file:x.ts", node_type: "file", path_or_name: "x.ts", content_hash: "h", summary: text }], edges: [] });
    await stub.saveHandoff({
      projectId,
      task_id: "t-a",
      session_id: "a",
      snapshot: {
        task_id: "t-a",
        original_goal: text,
        current_cursor: { phase: "implementation", next_immediate_action: text },
        dead_ends_do_not_repeat: [],
        files_touched_and_learned: [],
        workspace_ref: { base_main_sha: "m0" },
        updated_at: Date.now()
      }
    });
    const dump = await runInDurableObject(stub, async (_i: ProjectBrainDO, state) =>
      ["agent_messages", "events", "dead_ends", "tasks", "sessions", "code_nodes"].map((t) => JSON.stringify(state.storage.sql.exec(`SELECT * FROM ${t}`).toArray()))
    );
    for (const table of dump) {
      expect(table).not.toContain(secret);
      expect(table).toContain("C:/Users/dev/app/x.ts");
    }
  }, 30_000);
});
