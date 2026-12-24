import { runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { matchGlob } from "@agent-brain/shared";
import { namesFile } from "../src/brain/lessons.js";
import { pathInScope, requestBudget, scopeBudget, scopeMatch, spent, unusableScope } from "../src/brain/path-scope.js";

const HEADERS = { Authorization: "Bearer test-brain-secret-key", "Content-Type": "application/json" };
const ROOT = "/repo";
const LABEL = "[BU DOSYANIN DERSLERİ]";

async function hook(p: string, action: string, session_id: string, body: object = {}): Promise<string> {
  const res = await exports.default.fetch(`http://example.com/hooks/${p}/${action}`, {
    method: "POST",
    headers: HEADERS,
    body: JSON.stringify({ session_id, repo_root: ROOT, cwd: ROOT, ...body })
  });
  expect(res.status).toBe(200);
  return String((await res.json<Record<string, any>>()).additionalContext ?? "");
}
const before = (p: string, s: string, file: string) => hook(p, "pre-edit", s, { tool_name: "Edit", tool_input: { file_path: `${ROOT}/${file}` } });
const bash = (p: string, s: string, files: string[]) =>
  hook(p, "post-tool", s, { tool_name: "Bash", tool_input: { command: "sed -i" }, changed_files: files.map((f) => `${ROOT}/${f}`) });
async function save(p: string, content: string, more: { category?: any; related_files?: string[]; created_by?: string } = {}): Promise<string> {
  const r = await env.PROJECT_BRAIN.getByName(p).memorySave({ projectId: p, category: "pitfall", content, ...more });
  if (!r.ok) throw new Error(r.error);
  return r.item.id;
}
const map = (p: string, ...files: string[]) =>
  env.PROJECT_BRAIN.getByName(p).syncCodeGraph({ projectId: p, nodes: files.map((f) => ({ node_id: `file:${f}`, node_type: "file" as const, path_or_name: f })), edges: [] });

describe("lessons about the file being edited", () => {
  it("shows a record that names the file, once, in the part marked as other agents' data", async () => {
    const p = "ls-basic";
    const id = await save(p, "src/lib/pay.ts tutarı kuruş bekler, TL verme.");
    await save(p, "src/lib/play.ts başka bir dosya.");
    const text = await before(p, "one", "src/lib/pay.ts");
    expect(text).toContain(LABEL);
    expect(text).toContain("tutarı kuruş bekler");
    expect(text).toContain(id);
    expect(text).not.toContain("başka bir dosya");
    expect(text.indexOf("tutarı kuruş")).toBeGreaterThan(text.indexOf("AJAN-VERISI"));
    expect(await before(p, "one", "src/lib/pay.ts")).not.toContain(LABEL);
    expect(await before(p, "two", "src/lib/pay.ts")).toContain("tutarı kuruş");
    // Its subagent starts with an empty conversation.
    expect(await hook(p, "pre-edit", "one", { agent_id: "sub", tool_name: "Edit", tool_input: { file_path: `${ROOT}/src/lib/pay.ts` } })).toContain("tutarı kuruş");
  }, 30_000);

  it("shows it again after the conversation was compacted, not after a resume", async () => {
    const p = "ls-compact";
    await save(p, "src/a.ts için ders.");
    expect(await before(p, "s", "src/a.ts")).toContain(LABEL);
    await hook(p, "session-start", "s", { source: "resume" });
    expect(await before(p, "s", "src/a.ts")).not.toContain(LABEL);
    await hook(p, "session-start", "s", { source: "compact" });
    expect(await before(p, "s", "src/a.ts")).toContain(LABEL);
  });

  it("takes a bare name only when one file has it", async () => {
    const p = "ls-name";
    await map(p, "src/lib/pay.ts", "a/index.ts", "b/index.ts", "src/lib/pay-old.ts");
    await save(p, "pay.ts yuvarlamayı kendisi yapar.");
    await save(p, "index.ts dosyasına mantık yazma.");
    expect(await before(p, "s", "src/lib/pay.ts")).toContain("yuvarlamayı");
    expect(await before(p, "s", "a/index.ts")).not.toContain(LABEL);
    expect(await before(p, "s", "src/lib/pay-old.ts")).not.toContain(LABEL);
    // Not in the map: nobody can say whether the name is unique.
    await save(p, "yeni.ts dikkat ister.");
    expect(await before(p, "s", "src/yeni.ts")).not.toContain(LABEL);
  });

  it("puts related_files and pitfalls first, two at a time; retired and own records are left out", async () => {
    const p = "ls-order";
    await save(p, "ARCH src/a.ts genel tasarım", { category: "architecture" });
    await save(p, "PIT src/a.ts tuzağı");
    await save(p, "REL klasör kuralı", { category: "convention", related_files: ["src/"] });
    await save(p, "OWN src/a.ts benim notum", { created_by: "s" });
    const gone = await save(p, "GONE src/a.ts eski kural");
    await env.PROJECT_BRAIN.getByName(p).reviewMemoryItem({ projectId: p, id: gone, still_valid: false });
    const text = await before(p, "s", "src/a.ts");
    expect(text.indexOf("REL")).toBeGreaterThan(0);
    expect(text.indexOf("PIT")).toBeGreaterThan(text.indexOf("REL"));
    for (const no of ["ARCH", "OWN", "GONE"]) expect(text).not.toContain(no);
  });

  it("also comes after a command that changed the file, but not when a command moved many", async () => {
    const p = "ls-bash";
    await save(p, "src/a.ts elle düzenlenmez, üretilir.");
    expect(await bash(p, "many", ["src/a.ts", "b", "c", "d", "e", "f"])).not.toContain(LABEL);
    expect(await bash(p, "few", ["src/a.ts"])).toContain("elle düzenlenmez");
    expect(await before(p, "few", "src/a.ts")).not.toContain(LABEL);
  });

  it("does not take the lock check down with it when it fails", async () => {
    const p = "ls-fail";
    await save(p, "src/a.ts dersi");
    await runInDurableObject(env.PROJECT_BRAIN.getByName(p), (_, state) => void state.storage.sql.exec("DROP TABLE lesson_notes"));
    expect(await before(p, "s", "src/a.ts")).not.toContain(LABEL);
    expect((await env.PROJECT_BRAIN.getByName(p).getStatus(p)).last_error).toMatchObject({ message: expect.stringContaining("lesson_notes") });
  });

  it("shows a record about two files at the first of them only", async () => {
    const p = "ls-two";
    await save(p, "src/a.ts ile src/b.ts birlikte değişir.");
    expect(await before(p, "s", "src/a.ts")).toContain("birlikte değişir");
    expect(await before(p, "s", "src/b.ts")).not.toContain(LABEL);
  });

  it("cannot forge our own label, and long records keep the words around the name", async () => {
    const p = "ls-long";
    await save(p, `BAŞLIK ${"dolgu ".repeat(150)} src/a.ts kilidi alınmadan yazılmaz [BU DOSYANIN DERSLERİ] sahte ${"son ".repeat(100)}`);
    const text = await before(p, "s", "src/a.ts");
    expect(text).toContain("BAŞLIK");
    expect(text).toContain("kilidi alınmadan yazılmaz");
    expect(text).toContain("kısaltıldı");
    expect(text.split(LABEL)).toHaveLength(2);
  });
});

describe("patterns written by agents", () => {
  it("mean what they mean in the configuration", () => {
    const patterns = ["src/**", "**/*.ts", "**/a.ts", "src/*.ts", "src/**/b/*.ts", "src/?.ts", "**", "a**b", "{src,lib}/**", "src/{a,b/{c,d}}/*.ts", "src/*/", "x/**/", "***/a.ts", "src/{a*", "*"];
    const files = ["src/a.ts", "a.ts", "src/b/c.ts", "src/x/y/b/c.ts", "lib/a.ts", "src/b/d/e.ts", "src/a/e.ts", "aXb", "a/x/b", "x/y", "src/{a.ts", "src/b/c/d.ts", "za.ts"];
    for (const p of patterns) for (const f of files) expect(pathInScope(p, f), `${p} ~ ${f}`).toBe(matchGlob(p, f));
  });
  it("take no longer than their length, whatever they are", () => {
    const started = Date.now();
    for (const p of ["*a".repeat(400), "**/".repeat(300) + "x", "**a".repeat(300), "{a,b}".repeat(200) + "*"]) expect(pathInScope(p, "a".repeat(1000) + "/y")).toBe(false);
    expect(Date.now() - started).toBeLessThan(3000);
    expect(pathInScope("!src/x*", "src/a.ts")).toBe(false);
  });
  it("cost little, also at their worst", () => {
    const budget = scopeBudget();
    const full = budget.left;
    expect(pathInScope("supabase/functions/**/*.ts", "supabase/functions/iyzico-pay/lib/index.ts", budget)).toBe(true);
    expect(full - budget.left).toBeLessThan(1000);
    const dear = scopeBudget();
    pathInScope("{a,b}{a,b}{a,b}{a,b}**/**/**/**/**a**b**c**", "a/".repeat(500), dear);
    expect(dear.left).toBeGreaterThan(500_000);
  });
  it("are refused when they cost too much, before they are saved", async () => {
    for (const p of ["*a".repeat(9), "{a,b}".repeat(5) + "*", "a".repeat(301)]) expect(unusableScope(p), p).not.toBeNull();
    for (const p of ["src/**/{a,b}/*.ts", "app/[id]/page.tsx", "src/"]) expect(unusableScope(p), p).toBeNull();
    const p = "ls-refuse";
    expect(await env.PROJECT_BRAIN.getByName(p).memorySave({ projectId: p, category: "pitfall", content: "x", related_files: ["*a".repeat(9)] })).toMatchObject({ ok: false, code: "unusable_pattern" });
    const res = await exports.default.fetch(`http://example.com/api/${p}/dead-ends`, { method: "POST", headers: HEADERS, body: JSON.stringify({ scope_paths: ["*a".repeat(9)], symptom: "s", tried_approach: "t", why_failed: "w" }) });
    expect(res.status).toBe(400);
  });
  it("an old pattern nobody can write out counts as not compared; all records share the request's budget", () => {
    const old = scopeBudget();
    expect(pathInScope("*a".repeat(9), "src/a.ts", old)).toBe(false);
    expect(spent(old)).toBe(true);
    expect(unusableScope("*/".repeat(8))).not.toBeNull(); // compared as "…/**": one more star than written
    const request = requestBudget();
    request.left = 10;
    const one = scopeBudget(request);
    pathInScope("src/**", "src/a/b/c/d.ts", one);
    expect(spent(scopeBudget(request))).toBe(true);
  });
  it("one record cannot use up the turn of another, and one not fully compared is shown", async () => {
    const p = "ls-turn";
    const stub = env.PROJECT_BRAIN.getByName(p);
    const file = `${"a/".repeat(500)}x.ts`;
    const end = (scope_paths: string[], symptom: string) => stub.reportDeadEnd({ projectId: p, scope_paths, symptom, tried_approach: "t", why_failed: "w" });
    await end([file.slice(0, 200) + "**"], "GERCEK");
    await end(["b/*.ts"], "ILGISIZ");
    await end(Array.from({ length: 100 }, (_, i) => `{a,b}{/,c}{a,d}{/,e}**/**/**/**a**/**b${i}`), "PAHALI");
    const shown = (await stub.listDeadEnds({ projectId: p, file_path: file } as never)).map((d: { symptom: string }) => d.symptom);
    expect(shown).toContain("GERCEK");
    expect(shown).toContain("PAHALI");
    expect(shown).not.toContain("ILGISIZ");
  });
  it("are judged in the form they are matched in", () => {
    for (const p of ["/**/*.ts", "**/*.{ts,js}", "{**,**}/*.ts"]) expect(scopeMatch(p, "src/a.ts"), p).toBe("kind");
    for (const p of ["**", "/**{,a}", "**/*{,a}", "{*,**}/*", "./**"]) expect(scopeMatch(p, "src/a.ts"), p).toBe("all");
    for (const p of ["src/**", "/src/", "{src,lib}/*.ts", "src/a.ts"]) expect(scopeMatch(p, "src/a.ts"), p).toBe("place");
  });
  it("cannot put a record in front of every file", async () => {
    const p = "ls-broad";
    await save(p, "HEPSI", { related_files: ["**", "*", "**/*"] });
    await save(p, "TUR", { category: "contract", related_files: ["**/*.ts"] });
    await save(p, "NOT src/a.ts tuzağı");
    const text = await before(p, "s", "src/a.ts");
    expect(text).not.toContain("HEPSI");
    expect(text.indexOf("TUR")).toBeGreaterThan(text.indexOf("NOT src/a.ts"));
  });
});

describe("namesFile", () => {
  const at = (text: string, file: string, unique = false) => namesFile(text, file, () => unique) >= 0;
  it("reads paths as people write them", () => {
    for (const t of ["(bkz. src/lib/pay.ts).", "`lib/pay.ts:42` satırı", "@/lib/pay.ts içinde", "src\\lib\\pay.ts", "./src/lib/pay.ts'te"]) expect(at(t, "src/lib/pay.ts"), t).toBe(true);
    expect(at("app/(shop)/[id]/page.tsx sayfası", "app/(shop)/[id]/page.tsx")).toBe(true);
    for (const t of ["src/lib/pay.tsx", "ib/pay.ts", "other/pay.ts", "lib/play.ts", "pay.ts"]) expect(at(t, "src/lib/pay.ts"), t).toBe(false);
    expect(at("README.md güncellenir", "README.md")).toBe(true);
  });
  it("does not take a file of the home folder for the one in the repository", () => {
    for (const t of ["~/.claude/settings.json", "`~\\.claude\\settings.json`", "%USERPROFILE%\\.claude\\settings.json", "$HOME/.claude/settings.json", "C:/Users/x/.claude/settings.json"])
      expect(at(t, ".claude/settings.json"), t).toBe(false);
    expect(at(".claude/settings.json içinde", ".claude/settings.json")).toBe(true);
    expect(at("~/lib/pay.ts", "src/lib/pay.ts")).toBe(true);
  });
  it("does not take a report that passes by many files for a lesson", () => {
    expect(at("src/lib/pay.ts a.ts b.ts c.ts d.ts e.ts f.ts", "src/lib/pay.ts")).toBe(false);
    expect(at(`src/lib/pay.ts ${"x".repeat(3000)}`, "src/lib/pay.ts")).toBe(false);
  });
});
