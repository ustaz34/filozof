import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { likeness, saysAllOf, wordRuns } from "../src/brain/similar.js";

const stub = (p: string) => env.PROJECT_BRAIN.getByName(p);
const save = async (projectId: string, content: string, extra: object = {}) => {
  const res = await stub(projectId).memorySave({ projectId, category: "pitfall", content, created_by: "s", ...extra });
  if (!res.ok) throw new Error(res.error);
  return res;
};
const LONG = "Ödeme bildirimi iki kez gelebilir, bu yüzden kayıt anahtarı istekten değil sipariş numarasından türetilir ve ikinci bildirim yalnız okunur";

describe("records that repeat one another", () => {
  it("knows an extract that is there word for word from one that is only close", () => {
    expect(saysAllOf("[Yayın › Sıra] Önce göç uygulanır,\nsonra fonksiyon yayınlanır.", "[Sıra] sonra fonksiyon yayınlanır.")).toBe(true);
    expect(saysAllOf("[Yayın] Önce göç uygulanır, sonra fonksiyon.", "[Sıra] sonra fonksiyon.")).toBe(false);
    expect(saysAllOf("kapı 8080 kullanılır", "kapı 80")).toBe(false);
    expect(saysAllOf("önce kapı 8080, sonra kapı 80 denenir", "kapı 80")).toBe(true);
    expect(saysAllOf("aynı", "aynı")).toBe(false);
    for (const denies of ["Do not use pnpm exec here.", "Never use pnpm exec", "use pnpm exec yerine corepack", "use pnpm exec değil, npx"]) expect(saysAllOf(denies, "use pnpm exec"), denies).toBe(false);
    expect(saysAllOf("Do not wait. Then use pnpm exec here.", "use pnpm exec")).toBe(true);
    expect(likeness(wordRuns("kısa bir not"), wordRuns("kısa bir not")).of_all).toBe(0);
  });

  it("writes the same text once, and keeps what the second call adds", async () => {
    const first = await save("sim-same", LONG, { related_files: ["src/a.ts"] });
    const again = await save("sim-same", `  ${LONG.replace(" ", "\n")} `, { related_files: ["src/b.ts"] });
    expect(again.already_saved).toBe(true);
    expect(again.item.id).toBe(first.item.id);
    expect(JSON.parse(again.item.related_files_json!)).toEqual(["src/a.ts", "src/b.ts"]);
    expect((await save("sim-same", LONG, { scope: "web" })).already_saved).toBeUndefined();
    // Replacing a record with its own text is still a replacement.
    expect((await save("sim-same", LONG, { supersedes_id: first.item.id })).item.id).not.toBe(first.item.id);
  });

  it("retires a record the new one holds whole, and only names one that is merely close", async () => {
    const near = await save("sim-absorb", LONG.replace("yalnız okunur", "atılır"));
    const half = await save("sim-absorb", "[Ödeme] kayıt anahtarı istekten değil", { related_files: ["src/pay.ts"] });
    const whole = await save("sim-absorb", `[Ödeme] ${LONG}`);
    expect(whole.absorbed).toEqual([half.item.id]);
    expect(JSON.parse(whole.item.related_files_json!)).toEqual(["src/pay.ts"]);
    expect(whole.similar?.map((s) => s.id)).toEqual([near.item.id]);
    const found = await stub("sim-absorb").memorySearch({ projectId: "sim-absorb", query: "kayıt anahtarı sipariş numarası" });
    expect(found.map((f) => [f.id, f.older_copies])).toEqual([[whole.item.id, [near.item.id]]]);
    const review = (body: object) =>
      exports.default.fetch(`http://example.com/api/sim-absorb/memory/${near.item.id}/review`, {
        method: "POST",
        headers: { Authorization: "Bearer test-brain-secret-key", "Content-Type": "application/json" },
        body: JSON.stringify(body)
      });
    expect((await review({ still_valid: false, replaced_by: half.item.id })).status).toBe(409);
    expect((await review({ still_valid: false, replaced_by: near.item.id })).status).toBe(409);
    const done = await (await review({ still_valid: false, replaced_by: whole.item.id })).json<any>();
    expect([done.item.status, done.item.superseded_by]).toEqual(["superseded", whole.item.id]);
    expect((await stub("sim-absorb").memorySearch({ projectId: "sim-absorb", query: "kayıt anahtarı sipariş numarası" })).map((f) => f.older_copies)).toEqual([undefined]);
  });

  it("copies do not push other answers out of a short list", async () => {
    for (let i = 0; i < 4; i++) await save("sim-fold", `${LONG} (ölçüm ${i})`);
    const other = await save("sim-fold", "Ödeme bildirimi imzası her istekte doğrulanır");
    const found = await stub("sim-fold").memorySearch({ projectId: "sim-fold", query: "ödeme bildirimi", limit: 2 });
    expect(found).toHaveLength(2);
    expect(found.map((f) => f.id)).toContain(other.item.id);
    // Retired copies do not hide the one that still holds.
    const again = await save("sim-fold", `${LONG} (ölçüm 9)`);
    expect(again.similar).toHaveLength(3);
    const folded = found.find((f) => f.older_copies);
    expect(folded?.older_copies).toHaveLength(3);
    expect(folded?.content).toContain("ölçüm 3");
  });
});
