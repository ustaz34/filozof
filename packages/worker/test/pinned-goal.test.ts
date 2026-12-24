import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

const AGENT = { Authorization: "Bearer test-brain-secret-key", "Content-Type": "application/json" };

function api(projectId: string, sub: string, init: RequestInit = {}) {
  return exports.default.fetch(`http://example.com/api/${projectId}/${sub}`, init);
}

const snapshot = (taskId: string, goal: string) => ({
  task_id: taskId,
  original_goal: goal,
  current_cursor: { phase: "implementation", next_immediate_action: "devam" },
  dead_ends_do_not_repeat: [],
  files_touched_and_learned: [],
  workspace_ref: { base_main_sha: "sha_0" },
  updated_at: Date.now()
});

describe("sabit ana görev (tasks/:id/goal)", () => {
  it("görevi yoksa açar, okuma ucu yan etkisiz döner", async () => {
    const p = "pinned-goal-new";
    const put = await api(p, "tasks/oturum-aaaa1111/goal", {
      method: "PUT",
      headers: AGENT,
      body: JSON.stringify({ goal: "Ana görev: X kur\nDurum: ONAYLANDI", session_id: "s1" })
    });
    expect(put.status).toBe(200);
    expect(await put.json()).toMatchObject({ ok: true, created: true });

    const get = await api(p, "tasks/oturum-aaaa1111", { headers: AGENT });
    expect(get.status).toBe(200);
    const body = (await get.json()) as { task: Record<string, unknown> };
    expect(body.task.pinned_goal).toBe("Ana görev: X kur\nDurum: ONAYLANDI");
    expect(body.task.title).toBe("Ana görev: X kur");
    expect(body.task.owner_session_id).toBe("s1");

    expect((await api(p, "tasks/yok-boyle", { headers: AGENT })).status).toBe(404);
  }, 30_000); // ilk istek Durable Object'i ve göçlerini soğuk açar

  it("save_handoff sabit görevi ezmez, resume paketi onu taşır", async () => {
    const p = "pinned-goal-handoff";
    const stub = env.PROJECT_BRAIN.getByName(p);
    await stub.saveHandoff({ projectId: p, task_id: "t1", session_id: "s1", snapshot: snapshot("t1", "ilk devir") });
    expect(await stub.setPinnedGoal({ projectId: p, task_id: "t1", goal: "Ana görev: asıl iş" })).toMatchObject({
      ok: true,
      created: false
    });
    await stub.saveHandoff({ projectId: p, task_id: "t1", session_id: "s1", snapshot: snapshot("t1", "sonraki devir") });

    const view = await stub.getTask({ projectId: p, task_id: "t1" });
    expect(view?.task.pinned_goal).toBe("Ana görev: asıl iş");
    expect(view?.task.original_goal).toBe("sonraki devir");
    expect(view?.task.owner_session_id).toBe("s1");

    const bundle = await stub.resumeTask({ projectId: p, task_id: "t1", new_session_id: "s1" });
    expect(bundle.task.pinned_goal).toBe("Ana görev: asıl iş");
  });

  it("boş ve aşırı uzun hedefi reddeder; sırrı maskeleyip kalanını saklar", async () => {
    const p = "pinned-goal-reject";
    const stub = env.PROJECT_BRAIN.getByName(p);
    expect(await stub.setPinnedGoal({ projectId: p, task_id: "t", goal: "   " })).toMatchObject({ ok: false });
    expect(await stub.setPinnedGoal({ projectId: p, task_id: "t", goal: "x".repeat(200_001) })).toMatchObject({ ok: false });
    const sir = await stub.setPinnedGoal({
      projectId: p,
      task_id: "t",
      // Parçalı yazılır: düz metin hâli GitHub sır taramasına takılır.
      goal: `anahtar: ${["sk", "live", "51ABCDEFGHIJKLMNOPQRSTUVWXabcdefghijkl"].join("_")}`
    });
    expect(sir).toMatchObject({ ok: true, redacted: 1 });
    const kayit = await stub.getTask({ projectId: p, task_id: "t" });
    expect(kayit!.task.pinned_goal).toMatch(/^anahtar: \[GİZLENDİ/);
    expect(JSON.stringify(kayit)).not.toContain("51ABCDEF");
  });
});
