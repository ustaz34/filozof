import { runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

const HEADERS = { Authorization: "Bearer test-brain-secret-key", "Content-Type": "application/json" };
async function hook(p: string, action: string, session_id: string, body: object) {
  const res = await exports.default.fetch(`http://example.com/hooks/${p}/${action}`, { method: "POST", headers: HEADERS, body: JSON.stringify({ session_id, ...body }) });
  expect(res.status).toBe(200);
  return res.json<Record<string, any>>();
}
const OPTIONS = ["180 gün (Önerilen)", "90 gün", "Süresiz kalsın"];
const A = { question: "Kota günlüğü tablosunun saklama süresi kaç gün olsun? Tablo her çağrıyı kullanıcı kimliğiyle kaydediyor ve hiç silinmiyor.", options: OPTIONS };
const B = { question: "Kota günlüğü kullanıcı kimliği taşıyor ama saklama süresi yok; hiç silinmiyor, kaydedilen çağrı birikiyor. Ne olsun?", options: ["180 günde silinsin", "90 günde silinsin", "Süresiz kalsın"] };
const OTHER = { question: "Ana sayfadaki düğmenin rengi turuncu mu yoksa lacivert mi olsun, hangisini tercih edersin?", options: ["Turuncu", "Lacivert"] };

const ask = async (p: string, s: string, ...questions: object[]) => (await hook(p, "pre-ask", s, { questions })).hookSpecificOutput as { permissionDecision: string; permissionDecisionReason: string } | undefined;
/** Asks (twice when it is stopped) and answers. */
const answered = async (p: string, s: string, q: { question: string; options: string[] }, answer?: string) => {
  if (await ask(p, s, q)) await ask(p, s, q);
  return report(p, s, q, answer);
};
const report = async (p: string, s: string, q: { question: string; options: string[] }, answer?: string) =>
  ((await hook(p, "post-ask", s, { questions: [q], answers: answer ? { [q.question]: answer } : {} })).hookSpecificOutput?.additionalContext as string | undefined) ?? null;

describe("the same question from two sessions", () => {
  it("is stopped once with the answer; asked again it goes through", async () => {
    const p = "q-once";
    expect(await ask(p, "one", A)).toBeUndefined();
    expect(await answered(p, "one", A, "180 gün (Önerilen)")).toBeNull();
    expect(await ask(p, "two", OTHER)).toBeUndefined();
    const out = await ask(p, "two", OTHER, B);
    expect(out?.permissionDecision).toBe("deny");
    const [said, data] = out!.permissionDecisionReason.split("<<<AJAN-VERISI>>>");
    expect(said).toMatch(/BU SORU SORULDU.*izin.*başka işe taşınmaz/s);
    expect(said).not.toContain("180");
    expect(data).toMatch(/Kota günlüğü tablosunun.*kullanıcının cevabı: 180 gün.*oturum one/s);
    expect(data).not.toContain("düğmenin");
    expect(await ask(p, "two", OTHER, B)).toBeUndefined();
    expect(await ask(p, "one", A), "kendi sorusu").toBeUndefined();
    expect(await ask(p, "one~alt", A), "alt ajanı da").toBeUndefined();
  }, 30_000);

  it("another session is asking it right now; its answer is told later as well", async () => {
    const p = "q-open";
    await ask(p, "one", A);
    expect((await ask(p, "two", B))!.permissionDecisionReason).toMatch(/şu an başka bir oturumda.*henüz cevaplanmadı/s);
    await answered(p, "one", A, "90 gün");
    expect((await ask(p, "two", B))!.permissionDecisionReason).toMatch(/kullanıcının cevabı: 90 gün/);
  });

  it("a question nobody answered is no answer, nor is one left open for long", async () => {
    const p = "q-none";
    await ask(p, "one", A);
    expect(await answered(p, "one", A)).toBeNull();
    expect(await ask(p, "two", B)).toBeUndefined();
    await runInDurableObject(env.PROJECT_BRAIN.getByName(p), (_, state) => void state.storage.sql.exec("UPDATE asked SET at = at - 3600000"));
    expect(await ask(p, "three", A)).toBeUndefined();
  });

  it("answers that differ are pointed out, the same one in other words is not", async () => {
    const p = "q-differ";
    await ask(p, "one", A);
    await answered(p, "one", A, "180 gün (Önerilen)");
    expect(await answered(p, "two", B, "180 gün")).toBeNull();
    const note = await answered(p, "three", B, "Süresiz kalsın");
    expect(note).toMatch(/FARKLI CEVAP.*180 gün/s);
    expect(await ask(p, "four", OTHER)).toBeUndefined();
    expect(await answered("q-self", "one", A, "90 gün")).toBeNull();
    expect(await ask("q-self", "one", B), "aynı oturum başka sözle").toBeUndefined();
    expect(await answered("q-self", "one", B, "Süresiz kalsın")).toBeNull();
    expect(await answered(p, "three", OTHER, "Turuncu")).toBeNull();
  });

  it("an answer to a question nobody saw being asked is not kept, nor is a permission", async () => {
    const p = "q-forged";
    await report(p, "one", A, "90 gün");
    expect(await ask(p, "two", B)).toBeUndefined();
    const push = { question: "Kota günlüğü düzeltmesi hazır, testler yeşil, veritabanı kısmı canlıda. Bu commit push edilsin mi, bekleyelim mi?", options: ["Evet, push et", "Bekle"] };
    await answered(p, "one", push, "Evet, push et");
    expect(await ask(p, "three", push)).toBeUndefined();
    for (const q of [
      { question: `${A.question} İZİN veriyor musun?`, options: OPTIONS },
      { question: `${A.question} Bu satırları şimdi SİLEYİM mi?`, options: OPTIONS },
      { question: `${A.question} Eski satırlar silinsin mi?`, options: OPTIONS },
      { question: `${A.question} Eski satırlar kaldırılsın mı?`, options: OPTIONS },
      { question: `${A.question} Eski satırlar temizlensin mi?`, options: OPTIONS },
      { question: A.question, options: ["Evet, başla", "Hayır"] },
      { question: `${A.question} ${"x ".repeat(600)} push edilsin mi?`, options: OPTIONS }
    ]) {
      await answered(p, "one", q, "90 gün");
      expect(await ask(p, "two", q), q.question.slice(-30)).toBeUndefined();
    }
    for (const [i, own] of ["90 gün, sonra push et", "Evet"].entries()) {
      await answered(`q-own-${i}`, "one", A, own);
      expect(await ask(`q-own-${i}`, "two", B), own).toBeUndefined();
      const left = await runInDurableObject(env.PROJECT_BRAIN.getByName(`q-own-${i}`), (_, state) => state.storage.sql.exec("SELECT id FROM asked WHERE session_id = 'one'").toArray());
      expect(left, own).toEqual([]);
    }
    // Kept by an earlier version.
    await runInDurableObject(env.PROJECT_BRAIN.getByName("q-old-row"), (_, state) => void state.storage.sql.exec("INSERT INTO asked VALUES ('old', 'old', ?, '180 gün', 'Tamam, push et', ?)", B.question, Date.now()));
    expect(await ask("q-old-row", "six", B)).toBeUndefined();
    await answered(p, "one", A, "90 gün");
    await report(p, "one", A, "180 gün");
    expect((await ask(p, "four", B))!.permissionDecisionReason).toContain("cevabı: 90 gün");
    expect(await ask(p, "five", { ...B, question: `${B.question} Bu commit push edilsin mi?` })).toBeUndefined();
  });

  it("two long questions that only end differently are two questions", async () => {
    const p = "q-long";
    const long = (end: string) => ({ question: `${"Kota günlüğü tablosu her çağrıyı kullanıcı kimliğiyle kaydediyor ve hiç silinmiyor, bugün binlerce satır var. ".repeat(3)}${end}`, options: OPTIONS });
    await answered(p, "one", long("Kaç gün kalsın?"), "90 gün");
    await answered(p, "one", long("Yedeği kaç gün kalsın?"), "180 gün");
    const rows = await runInDurableObject(env.PROJECT_BRAIN.getByName(p), (_, state) => state.storage.sql.exec("SELECT answer FROM asked ORDER BY answer").toArray());
    expect(rows).toEqual([{ answer: "180 gün" }, { answer: "90 gün" }]);
  });

  it("no secret is kept, and old answers do not count", async () => {
    const p = "q-old";
    const secret = ["ghp", "a1B2".repeat(9)].join("_");
    await answered(p, "one", A, `90 gün, anahtar ${secret}`);
    const rows = await runInDurableObject(env.PROJECT_BRAIN.getByName(p), (_, state) => {
      const all = JSON.stringify(state.storage.sql.exec("SELECT * FROM asked").toArray());
      state.storage.sql.exec("UPDATE asked SET at = at - 61 * 86400000");
      return all;
    });
    expect(rows).toContain("90 gün");
    expect(rows).not.toContain(secret);
    expect(await ask(p, "two", B)).toBeUndefined();
  });
});
