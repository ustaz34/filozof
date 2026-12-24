import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { type TestInputs, canTrace, describeChanges, packRecords, planTests, saveRecords, scopeTestRun, sharedFiles, sharedKey, unpackRecords } from "./affected.js";
import { type LaneVerdict, type TestReportConfig, runLaneCommand, runReportedLane } from "./baseline.js";
import { parseJunitFailures } from "./junit.js";

const WORKER_MODULES = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../worker/node_modules");
const REPORT: TestReportConfig = { format: "junit", path: ".agent-brain-local/junit.xml", affectedOnly: true };
const COMMAND = "npm run test -- --reporter=default --reporter=junit --outputFile.junit=.agent-brain-local/junit.xml";

const pass = (body = "") => `import { expect, it } from "vitest";\n${body}\n`;
const FILES: Record<string, string> = {
  ".gitignore": "node_modules\n.agent-brain-local\nuretilen.txt\n",
  // npm overwrites NODE_OPTIONS with this value.
  ".npmrc": "node-options=--max-old-space-size=2048\n",
  "package.json": JSON.stringify({ name: "x", type: "module", scripts: { test: "vitest run", baska: "echo 1" } }),
  "vitest.config.ts": `import { defineConfig } from "vitest/config";\nexport default defineConfig({ test: { setupFiles: ["./hazirlik.ts"], maxWorkers: 2 } });\n`,
  "hazirlik.ts": "export {};\n",
  "src/topla.ts": "export const topla = (a: number, b: number) => a + b;\n",
  "src/ara.ts": `export { topla } from "./topla";\n`,
  "src/tip.ts": "export interface Tip { a: number }\n",
  "src/ithal.test.ts": pass(`import { topla } from "./ara";\nimport type { Tip } from "./tip";\nit("toplar", () => { const t: Tip = { a: 2 }; expect(topla(1, t.a)).toBe(3); });`),
  "src/tek.test.ts": pass(`it("tek", () => expect(1).toBe(1));`),
  "src/dinamik.test.ts": pass(`const ad = "sonradan";\nit("dinamik", async () => expect((await import(\`./\${ad}.ts\`)).x).toBe(1));`),
  "src/sonradan.ts": "export const x = 1;\n",
  "test/okur.test.ts": pass(`import { readFileSync } from "node:fs";\nit("okur", () => expect(readFileSync("veri/a.txt", "utf8")).toContain("a"));`),
  "test/listeler.test.ts": pass(`import fs from "node:fs";\nit("listeler", () => expect(fs.readdirSync("veri").length).toBeGreaterThan(0));`),
  "test/bakar.test.ts": pass(`import { existsSync } from "node:fs";\nit("yok", () => expect(existsSync("veri/yasak.txt")).toBe(false));`),
  "test/surec.test.ts": pass(`import { execFileSync } from "node:child_process";\nit("surec", () => expect(execFileSync(process.execPath, ["arac.mjs"], { encoding: "utf8" })).toBe("b"));`),
  "test/git.test.ts": pass(`import { execFileSync } from "node:child_process";\nit("git", () => expect(execFileSync("git", ["--version"], { encoding: "utf8" })).toContain("git"));`),
  "test/uretilen.test.ts": pass(`import { existsSync } from "node:fs";\nit("uretilen", () => expect(existsSync("uretilen.txt")).toBe(true));`),
  "test/kirmizi.test.ts": pass(`import { readFileSync } from "node:fs";\nit("eski kirmizi", () => expect(readFileSync("veri/k.txt", "utf8")).toBe("x"));`),
  "test/kirmizi2.test.ts": pass(`import { readFileSync } from "node:fs";\nit("eski kirmizi 2", () => expect(readFileSync("veri/k2.txt", "utf8")).toBe("x"));`),
  "test/kopya.test.ts": pass(`import fs from "node:fs";\nimport os from "node:os";\nit("kopya", () => { const d = fs.mkdtempSync(os.tmpdir() + "/k-"); fs.cpSync("kopya", d, { recursive: true }); expect(fs.readdirSync(d).length).toBeGreaterThan(0); fs.rmSync(d, { recursive: true }); });`),
  "kopya/x.txt": "x\n",
  "alt/yarn.lock": "1\n",
  "arac.mjs": `import { b } from "./arac-b.mjs";\nprocess.stdout.write(b);\n`,
  "arac-b.mjs": `export const b = "b";\n`,
  "veri/a.txt": "a\n",
  "veri/k.txt": "k\n",
  "veri/k2.txt": "k\n",
  "README.md": "x\n",
  ".env.deneme": "A=1\n",
  "eklenti/a.ts": "export const ad = 'a';\n",
  "src/eklentiler.ts": `export const hepsi = import.meta.glob("../eklenti/*.ts", { eager: true });\n`,
  "src/toplu.test.ts": pass(`import { hepsi } from "./eklentiler";\nit("toplu", () => { for (const m of Object.values(hepsi)) expect((m as { ad?: string }).ad).toBeDefined(); });`)
};
// Loader threads: what tsx and ts-node start, in a program of the test and in the test worker itself.
Object.assign(FILES, {
  "yukleyici.mjs": "export async function load(u, c, n) { return n(u, c); }\n",
  "kayitli.mjs": `import { register } from "node:module";\nregister("./yukleyici.mjs", import.meta.url);\nconst { b } = await import("./arac-b.mjs");\nprocess.stdout.write(b);\n`,
  "test/yukleyici.test.ts": pass(`import { execFileSync } from "node:child_process";\nit("yukleyici", () => expect(execFileSync(process.execPath, ["kayitli.mjs"], { encoding: "utf8" })).toBe("b"));`),
  "test/iscide.test.ts": pass(`import { register } from "node:module";\nimport { pathToFileURL } from "node:url";\nit("iscide", async () => { register("./yukleyici.mjs", pathToFileURL(process.cwd() + "/")); expect((await import("data:text/javascript,export const x = 1")).x).toBe(1); });`)
});
const ALWAYS = ["test/yukleyici.test.ts", "test/git.test.ts", "test/kopya.test.ts", "test/uretilen.test.ts"];

describe("etkilenen testler (gerçek vitest)", { skip: !canTrace() || !fs.existsSync(path.join(WORKER_MODULES, "vitest")) }, () => {
  let dir = "";
  let base = "";
  const git = (...a: string[]) => execFileSync("git", a, { cwd: dir, encoding: "utf8" }).trim();
  const write = (files: Record<string, string | null>) => {
    for (const [f, text] of Object.entries(files)) {
      const p = path.join(dir, f);
      if (text === null) fs.rmSync(p);
      else {
        fs.mkdirSync(path.dirname(p), { recursive: true });
        fs.writeFileSync(p, text);
      }
    }
  };
  const commit = (files: Record<string, string | null>) => {
    write(files);
    git("add", "-A");
    git("commit", "-qm", "x");
  };
  let lines: string[] = [];
  const land = async (allTests = false): Promise<LaneVerdict> => {
    lines = [];
    return runReportedLane({ cwd: dir, baseSha: base, command: COMMAND, report: REPORT, allTests, timeoutMs: 120_000, log: (m) => lines.push(m) });
  };
  const chosen = () => {
    const p = planTests({ cwd: dir, command: COMMAND, report: REPORT });
    return p.kind === "full" ? p.reason : [...p.tests, ...p.candidates.filter((f) => f.includes(".test."))].filter((t) => !ALWAYS.includes(t));
  };
  const ran = () => {
    const xml = fs.readFileSync(path.join(dir, REPORT.path), "utf8");
    return [...new Set([...xml.matchAll(/<testsuite name="([^"]+)"/g)].map((m) => m[1]!))].sort();
  };
  /** What a change on top of the recorded commit selects; the tree is put back afterwards. */
  const selectedBy = (files: Record<string, string | null>) => {
    const head = git("rev-parse", "HEAD");
    commit(files);
    try {
      return chosen();
    } finally {
      git("reset", "-q", "--hard", head);
    }
  };

  before(async () => {
    dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "ab etki-")));
    write(FILES);
    write({ "uretilen.txt": "x" });
    fs.symlinkSync(WORKER_MODULES, path.join(dir, "node_modules"), "junction");
    git("init", "-q", "-b", "main");
    git("config", "user.email", "t@example.com");
    git("config", "user.name", "t");
    git("config", "core.autocrlf", "false");
    git("add", "-A");
    git("commit", "-qm", "ilk");
    base = git("rev-parse", "HEAD");
    const v = await land();
    assert.equal(v.ok, true, v.message);
    assert.match(lines.join("\n"), /Bütün testler koşuyor: bu ortam için girdi kaydı yok/);
    assert.match(lines.join("\n"), /15 test dosyasının girdileri kaydedildi; 4 tanesi her inişte koşar/);
  });
  after(() => {
    if (!dir) return;
    fs.unlinkSync(path.join(dir, "node_modules"));
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  });

  it("değişiklik, onu kullanan testi seçer: ithal, okuma, listeleme, varlık sorma, alt süreç, dinamik ithal", () => {
    assert.deepEqual(chosen(), []);
    assert.deepEqual(selectedBy({ "README.md": "y\n" }), []);
    assert.deepEqual(selectedBy({ "src/topla.ts": "export const topla = () => 3;\n" }), ["src/ithal.test.ts"]);
    assert.deepEqual(selectedBy({ "src/tip.ts": "export interface Tip { a: number; b?: 1 }\n" }), [], "tip ithali koşuda yok");
    assert.deepEqual(selectedBy({ "src/sonradan.ts": "export const x = 2;\n" }), ["src/dinamik.test.ts"]);
    assert.deepEqual(selectedBy({ "veri/a.txt": "aa\n" }), ["test/okur.test.ts"]);
    assert.deepEqual(selectedBy({ "veri/a.txt": null }), ["test/listeler.test.ts", "test/okur.test.ts"]);
    assert.deepEqual(selectedBy({ "veri/yasak.txt": "1" }), ["test/bakar.test.ts", "test/listeler.test.ts"]);
    assert.deepEqual(selectedBy({ "veri/alt/c.txt": "1" }), ["test/listeler.test.ts"], "yeni klasör üst klasörün listesini değiştirir");
    assert.deepEqual(selectedBy({ "arac-b.mjs": `export const b = "c";\n` }), ["test/surec.test.ts"]);
    assert.deepEqual(selectedBy({ "src/tek.test.ts": pass(`it("tek", () => expect(2).toBe(2));`) }), ["src/tek.test.ts"]);
    assert.deepEqual(selectedBy({ "src/yeni.test.ts": pass(`it("y", () => {});`) }), ["src/yeni.test.ts"]);
  });

  it("import.meta.glob ile alınan klasöre eklenen dosya, onu kullanan testi seçer", () => {
    assert.deepEqual(selectedBy({ "eklenti/b.ts": "export const adi = 'b';\n" }), ["src/toplu.test.ts"]);
    assert.deepEqual(selectedBy({ "eklenti/a.ts": "export const ad = 'aa';\n" }), ["src/toplu.test.ts"]);
  });

  it("ortak dosya, bağımlılık ya da eski kayıt: hepsi koşar", () => {
    assert.match(String(selectedBy({ ".env.deneme": "A=2\n" })), /\.env\.deneme/);
    assert.match(String(selectedBy({ "vitest.birim.config.mts": "export default {};\n" })), /vitest\.birim/);
    assert.match(String(selectedBy({ "vitest.config.ts": FILES["vitest.config.ts"] + "//\n" })), /vitest\.config\.ts/);
    assert.match(String(selectedBy({ "hazirlik.ts": "export const a = 1;\n" })), /hazirlik\.ts/);
    assert.match(String(selectedBy({ "alt/yarn.lock": "2\n" })), /alt\/yarn\.lock/);
    assert.match(String(selectedBy({ "package-lock.json": "{}" })), /kaydı yok/);
    const pkg = (scripts: object) => JSON.stringify({ name: "x", type: "module", scripts });
    assert.match(String(selectedBy({ "package.json": pkg({ test: "vitest run --x", baska: "echo 1" }) })), /package\.json/);
    assert.deepEqual(selectedBy({ "package.json": pkg({ test: "vitest run", baska: "echo 2" }) }), []);
    const later = planTests({ cwd: dir, command: COMMAND, report: REPORT, now: Date.now() + 25 * 3_600_000 });
    assert.match(later.kind === "full" ? later.reason : "", /24 saatten eski/);
  });

  it("yalnız seçilenler koşar; duran inişin bozuk testi ikinci denemede atlanmaz; düzelince geçer", async () => {
    commit({ "src/topla.ts": "export const topla = (a: number, b: number) => a - b;\n" });
    const first = await land();
    assert.equal(first.ok, false);
    assert.match(first.message, /YENİ kırmızı test[\s\S]*toplar/);
    const again = await land();
    assert.equal(again.ok, false, "aynı bozuk commit 'girdisi değişmedi' diye geçmemeli");
    commit({ "src/topla.ts": "export const topla = (a: number, b: number) => b + a;\n" });
    const fixed = await land();
    assert.equal(fixed.ok, true, fixed.message);
    assert.deepEqual(ran(), [...ALWAYS, "src/ithal.test.ts"].sort());
    assert.deepEqual(chosen(), []);
  });

  it("kaydı olmayan makine başka makinenin kaydıyla yalnız etkilenenleri koşar", async () => {
    const records = path.join(dir, ".git", "agent-brain-inputs");
    const head = git("rev-parse", "HEAD");
    const packed = packRecords(dir, COMMAND, REPORT, head)!;
    assert.equal(packed.key, sharedKey(COMMAND, REPORT));
    assert.ok(packed.payload.length < 20_000);
    commit({ "veri/a.txt": "aa\n" });
    assert.equal(packRecords(dir, COMMAND, REPORT, git("rev-list", "--max-parents=0", "HEAD")) !== null, true, "tam koşunun commit'i inen dalda");
    git("checkout", "-q", "--orphan", "kopuk");
    git("commit", "-qm", "kopuk");
    assert.equal(packRecords(dir, COMMAND, REPORT, git("rev-parse", "HEAD")), null, "inmeyen commit'in kaydı kimsenin işine yaramaz");
    git("checkout", "-q", "main");

    const forget = () => fs.rmSync(records, { recursive: true });
    forget();
    assert.match(String(chosen()), /kaydı yok/);
    // Damaged, or made to put something else in a git command: a full run, not a crash.
    const pack = (change: (s: any) => void) => {
      const s = JSON.parse(zlib.brotliDecompressSync(Buffer.from(packed.payload, "base64")).toString());
      change(s);
      return zlib.brotliCompressSync(JSON.stringify(s)).toString("base64");
    };
    for (const bad of [
      "QQ==",
      pack((s) => (s.fullSha = "--output=x")),
      pack((s) => (s.tests["src/tek.test.ts"].sha = "--output=x")),
      pack((s) => (s.shared.f = [s.paths.length])),
      pack((s) => (s.tests["src/tek.test.ts"].f = ["0"])),
      pack((s) => delete s.shared),
      pack((s) => (s.tests = {}))
    ])
      assert.equal(unpackRecords(dir, COMMAND, REPORT, { payload: bad, full_at: packed.full_at }), false);
    assert.equal(fs.existsSync(records), false);
    // Written where case does not matter, read where it does.
    const lowered = pack((s) => {
      s.fold = true;
      s.tests["src/tek.test.ts"].f.push(s.paths.push("buyuk/harf.md") - 1);
    });
    assert.equal(unpackRecords(dir, COMMAND, REPORT, { payload: lowered, full_at: packed.full_at }), true);
    assert.deepEqual(chosen(), ["test/okur.test.ts"]);
    assert.deepEqual(selectedBy({ "Buyuk/Harf.md": "x\n" }), ["src/tek.test.ts", "test/okur.test.ts"]);
    // A clock far ahead does not make the record new; the brain knows when it came.
    const ahead = pack((s) => (s.fullAt = Date.now() + 9e9));
    assert.equal(unpackRecords(dir, COMMAND, REPORT, { payload: ahead, full_at: Date.now() - 25 * 3_600_000 }), true);
    assert.match(String(chosen()), /24 saatten eski/);
    const hollow = pack((s) => (s.tests["src/tek.test.ts"].f = []));
    assert.equal(unpackRecords(dir, COMMAND, REPORT, { payload: hollow, full_at: packed.full_at }), true);
    assert.deepEqual(chosen(), ["src/tek.test.ts", "test/okur.test.ts"]);
    forget();

    const asked: string[] = [];
    lines = [];
    const v = await runReportedLane({
      cwd: dir,
      baseSha: base,
      command: COMMAND,
      report: REPORT,
      timeoutMs: 120_000,
      log: (m) => lines.push(m),
      records: { load: async (key) => (asked.push(key), packed) }
    });
    assert.equal(v.ok, true, v.message);
    assert.deepEqual(asked, [packed.key]);
    assert.match(lines.join("\n"), /ortak kayıt kullanılıyor/);
    assert.deepEqual(ran(), [...ALWAYS, "test/okur.test.ts"].sort());
    assert.deepEqual(chosen(), [], "sonraki iniş artık kendi kaydıyla sürer");
  });

  it("koşmayan eski kırmızı 'düzelmiş' sayılmaz", async () => {
    commit({ "veri/k2.txt": "kk\n" });
    const v = await land();
    assert.equal(v.ok, true, v.message);
    assert.match(v.message, /1 test, \w+\); yeni kırmızı yok/);
    assert.doesNotMatch(v.message, /düzelmiş/);
  });

  it("main'de zaten kırmızı olan test durdurmaz; tabanda yalnız o dosya koşar", async () => {
    base = git("rev-parse", "HEAD"); // no cached full run of this one
    commit({ "veri/k.txt": "kk\n" });
    const v = await land();
    assert.equal(v.ok, true, v.message);
    assert.match(lines.join("\n"), /Taban koşusu: \w+ üzerinde 1 test dosyası/);
    assert.match(lines.join("\n"), /Taban: 1 testte 1 kırmızı/);
    assert.match(v.message, /1 test, \w+\); yeni kırmızı yok/);
  });

  it("etkilenen test yoksa komut yeşil biter; yeni test dosyası koşar", async () => {
    commit({ "src/yeni.test.ts": pass(`it("yeni", () => expect(1).toBe(1));`), "src/kullanilmaz.ts": "export {};\n" });
    const v = await land();
    assert.equal(v.ok, true, v.message);
    assert.deepEqual(ran(), [...ALWAYS, "src/yeni.test.ts"].sort());
  });

  it("çökme yüzünden duran iniş, testler yeşil görünse de ikinci denemede durur", async () => {
    commit({ "src/tek.test.ts": pass(`it("tek", () => { void Promise.reject(new Error("sahipsiz ret")); expect(1).toBe(1); });`) });
    for (const n of [1, 2]) {
      const v = await land();
      assert.equal(v.ok, false, `${n}. deneme`);
      assert.match(v.message, /çökme|kırmızı test yok/);
    }
    commit({ "src/tek.test.ts": FILES["src/tek.test.ts"]! });
    const v = await land();
    assert.equal(v.ok, true, v.message);
  });

  it("commit edilmemiş ağaçta sonuç kaydedilmez", async () => {
    commit({ "veri/a.txt": "bozuk\n" });
    write({ "veri/a.txt": "abc\n" });
    const v = await land();
    assert.equal(v.ok, true, v.message);
    git("checkout", "--", "veri/a.txt");
    assert.deepEqual(chosen(), ["test/okur.test.ts"], "commit'in kendisi hiç koşmadı");
  });

  it("boş seçim 'hepsi' demek değildir", async () => {
    const scope = scopeTestRun(dir, [], false);
    fs.rmSync(path.join(dir, REPORT.path), { force: true });
    const { result } = await runLaneCommand(COMMAND, dir, { echo: false, env: scope.env });
    scope.dispose();
    assert.equal(result.exitCode, 0, result.output);
    assert.doesNotMatch(result.output, /✓/);
  });
});

describe("kayıt", () => {
  const inputs = (files: string[], more: Partial<TestInputs> = {}): TestInputs => ({ files: new Set(files), dirs: new Set(), trees: new Set(), opaque: false, ...more });
  const passed = (...files: string[]) => parseJunitFailures(`<testsuites>${files.map((f) => `<testsuite name="${f}"><testcase classname="${f}" name="t"/></testsuite>`).join("")}</testsuites>`);
  const repo = () => {
    const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "ab-kayit-")));
    const git = (...a: string[]) => execFileSync("git", a, { cwd: dir, encoding: "utf8" }).trim();
    for (const f of ["a", "b", "c", "d"]) fs.writeFileSync(path.join(dir, `${f}.test.ts`), "");
    git("init", "-q");
    git("-c", "user.email=t@example.com", "-c", "user.name=t", "add", "-A");
    git("-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-qm", "x");
    const save = (map: Array<[string, TestInputs]>, result = passed("a.test.ts", "b.test.ts", "c.test.ts"), verdict: LaneVerdict = { ok: true, message: "" }) =>
      saveRecords({ cwd: dir, command: "t", report: REPORT, result, inputs: new Map(map), plan: { kind: "full", reason: "" }, sha: git("rev-parse", "HEAD"), verdict });
    return { dir, save, plan: () => planTests({ cwd: dir, command: "t", report: REPORT }) };
  };
  const all = ["a", "b", "c", "d"].map((f): [string, TestInputs] => [`${f}.test.ts`, inputs([`${f}.test.ts`])]);

  it("başlayıp raporda görünmeyen test yeniden koşar", { skip: !canTrace() }, () => {
    const r = repo();
    assert.deepEqual(r.save(all), { tests: 4, always: 1 });
    const p = r.plan();
    assert.deepEqual(p.kind === "some" && p.tests, ["d.test.ts"]);
    fs.rmSync(r.dir, { recursive: true, force: true });
  });
  it("ilk koşuda koşmayan dosya, ikinci koşuda geçse de yeniden koşar", { skip: !canTrace() }, () => {
    const r = repo();
    assert.deepEqual(r.save(all.slice(0, 3), undefined, { ok: true, message: "", missedFiles: ["d.test.ts"] }), { tests: 4, always: 1 });
    const p = r.plan();
    assert.deepEqual(p.kind === "some" && p.tests, ["d.test.ts"]);
    fs.rmSync(r.dir, { recursive: true, force: true });
  });
  it("nedeni kırmızı test olmayan ret tam koşunun kaydını bırakmaz", { skip: !canTrace() }, () => {
    const r = repo();
    r.save(all);
    r.save(all, undefined, { ok: false, message: "", onlyRedTests: false });
    assert.match(JSON.stringify(r.plan()), /kaydı yok/);
    fs.rmSync(r.dir, { recursive: true, force: true });
  });
  it("test belli olmadan listelenen klasör bütün testleri ilgilendirir; izlenemeyen süreç kayıt bıraktırmaz", { skip: !canTrace() }, () => {
    const r = repo();
    r.save([...all, ["*", inputs([], { dirs: new Set(["ek"]) })]]);
    assert.equal(r.plan().kind, "some");
    fs.mkdirSync(path.join(r.dir, "ek"));
    fs.writeFileSync(path.join(r.dir, "ek", "x.txt"), "");
    assert.match(JSON.stringify(r.plan()), /bütün testlerin kullandığı yol değişti: ek/);
    fs.rmSync(path.join(r.dir, "ek"), { recursive: true });
    r.save([...all, ["*", inputs([], { opaque: true })]]);
    assert.match(JSON.stringify(r.plan()), /kaydı yok/);
    fs.rmSync(r.dir, { recursive: true, force: true });
  });
});

describe("koşucuya verilen süzgeç", () => {
  it("yalnız asıl vitest süreci alır; bir testin başlattığı vitest almaz", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ab-suzgec-"));
    fs.mkdirSync(path.join(dir, "vitest"));
    const runner = path.join(dir, "vitest", "vitest.mjs");
    fs.writeFileSync(runner, "process.stdout.write(process.argv.slice(2).join(' '));");
    const scope = scopeTestRun(dir, ["a.test.ts"], false);
    const args = (env: NodeJS.ProcessEnv) => execFileSync(process.execPath, [runner, "run"], { encoding: "utf8", env });
    assert.match(args(scope.env), /^run .*\/a\.test\.ts --passWithNoTests$/);
    assert.equal(args({ ...scope.env, AGENT_BRAIN_TRACE_TEST: "b.test.ts" }), "run");
    // The command's own filter would run beside the chosen files, not on them.
    const own = (...a: string[]) => execFileSync(process.execPath, [runner, ...a], { encoding: "utf8", env: scope.env });
    assert.match(own("run", "--reporter=x", "./a.t"), /^run --reporter=x \S*\/a\.test\.ts --passWithNoTests$/);
    assert.match(own("run", "test/unit"), /^run \S*\/\.agent-brain-no-test --passWithNoTests$/);
    assert.match(own("run", "--project", "birim"), /^run --project birim \S*\/a\.test\.ts --passWithNoTests$/);
    scope.dispose();
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe("değişiklik açıklaması", () => {
  it("klasör boşalınca üst klasörün listesi de değişir", () => {
    const c = describeChanges([{ status: "D", path: "a/b/c.ts" }], ["a/d.ts"]);
    assert.ok(c.listings.has("a/b") && c.listings.has("a") && !c.listings.has("."));
    assert.ok(c.trees.has(".") && c.touched.has("a/b"));
    const m = describeChanges([{ status: "M", path: "a/d.ts" }], ["a/d.ts"]);
    assert.equal(m.listings.size + m.trees.size, 0);
  });
  it("yapılandırmanın ithal ettiği ve adını andığı dosyalar ortaktır", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ab-ortak-"));
    fs.mkdirSync(path.join(dir, "t"));
    fs.writeFileSync(path.join(dir, "vitest.config.ts"), `import { a } from "./t/a";\nexport default { test: { setupFiles: ["./t/s.ts"], x: a } };`);
    for (const f of ["a", "s", "z"]) fs.writeFileSync(path.join(dir, "t", `${f}.ts`), "export const a = 1;");
    assert.deepEqual([...sharedFiles(dir, ["vitest.config.ts", "t/a.ts", "t/s.ts", "t/z.ts"])].sort(), ["t/a.ts", "t/s.ts", "vitest.config.ts"]);
    assert.ok(sharedFiles(dir, ["t/a.ts", "t/z.ts"], "npx vitest run --config ./t/z.ts").has("t/z.ts"), "komutun adını verdiği");
    fs.writeFileSync(path.join(dir, "t", "package.json"), JSON.stringify({ scripts: { test: "vitest run -c z.ts" } }));
    assert.deepEqual([...sharedFiles(dir, ["t/a.ts", "t/z.ts", "t/package.json"])], ["t/z.ts"], "paketin betiğinin adını verdiği");
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
