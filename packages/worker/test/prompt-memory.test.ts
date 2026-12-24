import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { FakeAi, FakeVectorize, injectVectorBindings, readRows } from "./helpers/fake-vector.js";

const HEADERS = { Authorization: "Bearer test-brain-secret-key", "Content-Type": "application/json" };
const LABEL = "[BU İŞLE İLGİLİ KAYITLAR]";
const ROUNDING = "Kargo ücreti kuruş olarak yuvarlanır, vergi yuvarlamadan sonra eklenir.";

async function brain(p: string) {
  const stub = env.PROJECT_BRAIN.getByName(p);
  const ai = new FakeAi();
  const index = new FakeVectorize();
  await injectVectorBindings(stub, ai, index);
  const save = async (content: string, more: { created_by?: string; category?: any } = {}) => {
    const r = await stub.memorySave({ projectId: p, category: "pitfall", content, ...more });
    if (!r.ok) throw new Error(r.error);
    return r.item.id;
  };
  return { stub, ai, index, save };
}
async function prompt(p: string, session_id: string, text: string, more: object = {}): Promise<string> {
  const res = await exports.default.fetch(`http://example.com/hooks/${p}/prompt`, { method: "POST", headers: HEADERS, body: JSON.stringify({ session_id, prompt: text, ...more }) });
  expect(res.status).toBe(200);
  const body = await res.json<Record<string, any>>();
  expect(body.ok).toBe(true);
  if (body.hookSpecificOutput) expect(body.hookSpecificOutput.hookEventName).toBe("UserPromptSubmit");
  return String(body.hookSpecificOutput?.additionalContext ?? "");
}

describe("what the team knows about the message just written", () => {
  it("comes up by itself, once per conversation, as other agents' data", async () => {
    const p = "pm-basic";
    const { index, save } = await brain(p);
    const id = await save(ROUNDING);
    await save("Giriş ekranının renkleri tema dosyasından okunur.");
    const text = await prompt(p, "s", ROUNDING);
    expect(text).toContain(LABEL);
    expect(text).toContain(id);
    expect(text).toContain("vergi yuvarlamadan sonra");
    expect(text).not.toContain("Giriş ekranının");
    expect(text.indexOf(LABEL)).toBeLessThan(text.indexOf("AJAN-VERISI"));
    expect(text.indexOf("vergi yuvarlamadan")).toBeGreaterThan(text.indexOf("AJAN-VERISI"));
    expect(index.violations).toEqual([]);

    expect(await prompt(p, "s", ROUNDING)).toBe("");
    expect(await prompt(p, "other", ROUNDING)).toContain(id);
    // The conversation that saw it is gone.
    await exports.default.fetch(`http://example.com/hooks/${p}/session-start`, { method: "POST", headers: HEADERS, body: JSON.stringify({ session_id: "s", source: "compact" }) });
    expect(await prompt(p, "s", ROUNDING)).toContain(id);
  }, 30_000);

  it("stays silent when nothing is close enough: a wrong hint costs more than none", async () => {
    const p = "pm-far";
    const { save } = await brain(p);
    await save(ROUNDING);
    expect(await prompt(p, "s", "Profil fotoğrafı yüklenince döner simge kalıyor")).toBe("");
    expect(await prompt(p, "s", "   ")).toBe("");
    // Some of the words are the same: 0.66.
    expect(await prompt(p, "s", "Kargo ücreti ekranında kuruş yazısı küçük görünüyor, düğme altta kalıyor ve liste geç açılıyor")).toBe("");
    // 0.73, and 0.62 by the approximate score an index gives when it is not asked for the real one.
    expect(await prompt(p, "s", "Kargo ücreti kuruş olarak mı yuvarlanır")).toContain(LABEL);
  });

  it("reads a short answer together with what it answers", async () => {
    const p = "pm-said";
    const { save } = await brain(p);
    const id = await save(ROUNDING);
    expect(await prompt(p, "s", "evet")).toBe("");
    expect(await prompt(p, "s", "evet", { said: ROUNDING })).toContain(id);
    // A long answer says at its end what it asks.
    const other = "Profil fotoğrafı yüklenince döner simge kalıyor. ".repeat(20);
    const same = `${ROUNDING} `.repeat(9);
    expect(await prompt(p, "t", "evet", { said: same + other })).toBe("");
    expect(await prompt(p, "t", "evet", { said: other + same })).toContain(id);
  });

  it("two at most, the closest first; own and retired records are left out", async () => {
    const p = "pm-two";
    const { stub, index, save } = await brain(p);
    // The same words in another order are as close to the message, and records of their own.
    const own = await save("Yuvarlamadan sonra vergi eklenir, olarak kuruş yuvarlanır ücreti kargo.", { created_by: "s" });
    const gone = await save("Eklenir sonra yuvarlamadan vergi, yuvarlanır olarak kuruş ücreti kargo.");
    const [key, stored] = [...index.vectors].find(([, v]) => v.metadata.memoryId === gone)!;
    await stub.reviewMemoryItem({ projectId: p, id: gone, still_valid: false });
    index.vectors.set(key, stored); // the real index still finds it for some seconds
    const third = await save("Vergi kargo sonra ücreti eklenir kuruş yuvarlamadan olarak yuvarlanır; üçüncü kayıt başka birkaç sözcük daha taşır.");
    const second = await save("Kuruş vergi olarak kargo yuvarlanır sonra ücreti eklenir yuvarlamadan ikinci.");
    const first = await save("Olarak kargo eklenir kuruş sonra ücreti vergi yuvarlanır yuvarlamadan.");
    const text = await prompt(p, "s", ROUNDING);
    for (const id of [own, gone, third]) expect(text).not.toContain(id);
    expect(text.indexOf(first)).toBeGreaterThan(0);
    expect(text.indexOf(second)).toBeGreaterThan(text.indexOf(first));
  });

  it("does not repeat what the session was shown about a file, and the other way round", async () => {
    const p = "pm-shared";
    const { save } = await brain(p);
    const about = "src/ship.ts kargo ücretini kuruş olarak yuvarlar.";
    const id = await save(about);
    const edit = async (s: string) => {
      const res = await exports.default.fetch(`http://example.com/hooks/${p}/pre-edit`, { method: "POST", headers: HEADERS, body: JSON.stringify({ session_id: s, repo_root: "/r", cwd: "/r", tool_name: "Edit", tool_input: { file_path: "/r/src/ship.ts" } }) });
      return String((await res.json<Record<string, any>>()).additionalContext ?? "");
    };
    expect(await prompt(p, "a", about)).toContain(id);
    expect(await edit("a")).not.toContain(id);
    expect(await edit("b")).toContain(id);
    expect(await prompt(p, "b", about)).toBe("");
  });

  it("shortens a long record and names the way to the rest", async () => {
    const p = "pm-long";
    const { save } = await brain(p);
    const long = `${ROUNDING} ${"Kargo ücreti kuruş yuvarlanır vergi eklenir olarak sonra yuvarlamadan. ".repeat(20)}SONU`;
    await save(long);
    const text = await prompt(p, "s", ROUNDING);
    expect(text).toContain("memory_search");
    expect(text).not.toContain("SONU");
    expect(text.length).toBeLessThan(1500);
  });

  it("without vectors, or when they do not answer, the message goes on without a word", async () => {
    const p = "pm-down";
    const { ai, index, save } = await brain(p);
    await save(ROUNDING);
    index.failQuery = true;
    expect(await prompt(p, "s", ROUNDING)).toBe("");
    index.failQuery = false;
    ai.failAll = true;
    expect(await prompt(p, "s", ROUNDING)).toBe("");
    ai.failAll = false;
    expect(await prompt(p, "s", ROUNDING)).toContain(LABEL);
    // An index made before records had a kind is asked once more without it.
    const old = await brain("pm-old");
    old.index.indexedProps.delete("kind");
    await old.save(ROUNDING);
    expect(await prompt("pm-old", "s", "Kargo ücreti kuruş olarak mı yuvarlanır")).toContain(LABEL);

    const calls = async (q: string, run: () => Promise<string>) => {
      const b = await brain(q);
      await run();
      return b.ai.calls.length;
    };
    // An empty memory is not worth a model call.
    expect(await calls("pm-empty", () => prompt("pm-empty", "s", ROUNDING))).toBe(0);
  });

  it("keeps nothing of the message, and a secret in it does not reach the model", async () => {
    const p = "pm-secret";
    const { stub, ai, save } = await brain(p);
    await save(ROUNDING);
    const secret = "sk-" + "ant-" + "api03-" + "Zx9".repeat(20);
    const seen: string[] = [];
    const run = ai.run.bind(ai);
    ai.run = async (m, input) => {
      seen.push(...[input.text].flat());
      return run(m, input);
    };
    // The end of what is looked up cuts the second one in two.
    await prompt(p, "s", `${ROUNDING} ${secret}`, { said: `anahtar ${secret} ${"x ".repeat(280)}` });
    expect(seen.join(" ")).toContain("Kargo");
    expect(seen.join(" ")).not.toContain("Zx9Zx9");
    const tables = await readRows<{ name: string }>(stub, "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '%fts%' AND name NOT LIKE '_cf%'");
    for (const { name } of tables) expect(JSON.stringify(await readRows(stub, `SELECT * FROM ${name}`)), name).not.toContain("Zx9Zx9");
  }, 30_000);
});
