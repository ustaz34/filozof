import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  CrashScanner,
  type TestReportConfig,
  acquireTestLock,
  dropUnignoredReport,
  focusedRetry,
  hidesLaterSteps,
  judgeFailedLane,
  measureBaseline,
  removeStaleReport,
  reportFiles,
  runLaneCommand,
  sweepDeadBaselines
} from "./baseline.js";
import { runShellCommand } from "./git.js";
import { parseJunitFailures } from "./junit.js";
import { type WorkerLimits, computeWorkers, fillWorkers } from "./resources.js";

const keys = (xml: string, root?: string) => [...parseJunitFailures(xml, root).failed].sort();

describe("JUnit okuyucu: farklı koşucuların raporları", () => {
  it("node --test: suite dışındaki ve iç içe suite'ten sonraki kırmızılar, öznitelikte ham '>'", () => {
    const xml = `<?xml version="1.0"?><testsuites>
      <testcase name="kök a > b" classname="test"><failure message="x"/></testcase>
      <testsuite name="dış" tests="3" failures="2"><testsuite name="iç" failures="1"><testcase name="i1" classname="test"><failure/></testcase></testsuite>
      <testcase name="iç'ten sonra" classname="test"><failure>boom</failure></testcase><testcase name="geçer" classname="test"/></testsuite></testsuites>`;
    assert.deepEqual(keys(xml), ["dış::iç::test::i1", "dış::test::iç'ten sonra", "test::kök a > b"].sort());
    assert.equal(parseJunitFailures(xml).total, 4);
  });
  it("tek tırnaklı öznitelik okunur, geçen testin CDATA'sındaki <error kırmızı saymaz", () => {
    const xml = `<testsuite name='s'><testcase classname='c' name='t1'><system-out><![CDATA[<error> <failure/>]]></system-out></testcase><testcase classname='c' name='t2'><error/></testcase></testsuite>`;
    assert.deepEqual(keys(xml), ["s::c::t2"]);
  });
  it("aynı adlı testler birbirini aklamaz; dosya anahtarda", () => {
    const xml = (b: string) => `<testsuite name="s"><testcase file="a.py" name="t"/><testcase file="b.py" name="t">${b}</testcase><testcase file="b.py" name="t"><failure/></testcase></testsuite>`;
    assert.deepEqual(keys(xml("")), ["b.py::s::t #2"]);
  });
  it("mutlak yol depo köküne göre kısalır (taban worktree'si başka klasördedir)", () => {
    const xml = (r: string) => `<testsuite name="${r}/src/a.test.ts"><testcase classname="k" name="t"><failure/></testcase></testsuite>`;
    assert.deepEqual(keys(xml("C:\\x\\repo"), "C:/x/repo"), keys(xml("/tmp/wt"), "/tmp/wt"));
  });
  it("yarım kalmış ya da toplamı tutmayan rapor ölçüm sayılmaz", () => {
    assert.throws(() => parseJunitFailures(`<testsuites><testsuite name="a"><testcase name="t"/>`), /yarım/);
    assert.throws(() => parseJunitFailures(`<testsuites failures="2"><testsuite name="a"><testcase name="t"><failure/></testcase></testsuite></testsuites>`), /toplamıyla/);
  });
  it("zaman aşımı ayrı tür", () => {
    const r = parseJunitFailures(`<testsuite name="s"><testcase name="y"><failure message="Test timed out in 30000ms"/></testcase><testcase name="g"><failure message="expected 1"/></testcase></testsuite>`);
    assert.equal(r.cases.get("s::y")?.kind, "timeout");
    assert.equal(r.cases.get("s::g")?.kind, "failure");
  });
});

describe("işçi sayısı makineye göre", () => {
  const gb = 1024 ** 3;
  it("bellek, çekirdek ve üst sınırın en küçüğü; en az 1", () => {
    assert.equal(computeWorkers({ memoryPerWorkerMb: 3072 }, { availableBytes: 14 * gb, cpus: 16 }), 3);
    assert.equal(computeWorkers({}, { availableBytes: 64 * gb, cpus: 8 }), 7);
    assert.equal(computeWorkers({ maxWorkers: 2 }, { availableBytes: 64 * gb, cpus: 8 }), 2);
    assert.equal(computeWorkers({}, { availableBytes: 0, cpus: 1 }), 1);
    assert.equal(fillWorkers("t --w={workers}", 3), "t --w=3");
  });
});

describe("süreç: süre sınırı ve askıda kalanlar", () => {
  it("süre sınırını aşan komut ağacıyla öldürülür", async () => {
    const t = Date.now();
    const r = await runShellCommand(`node -e "setInterval(()=>{},1000)"`, process.cwd(), { echo: false, timeoutMs: 700 });
    assert.equal(r.timedOut, true);
    assert.equal(r.ok, false);
    assert.equal(r.exitCode, 124);
    assert.ok(Date.now() - t < 15_000);
  });
  it("çıktı borusunu tutan torun süreç sonucu süresiz bekletmez", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ab-torun-"));
    const f = path.join(dir, "a.cjs");
    fs.writeFileSync(f, `const c=require("child_process").spawn(process.execPath,["-e","setTimeout(()=>{},20000)"],{stdio:"inherit",detached:true});c.unref();`);
    const t = Date.now();
    const r = await runShellCommand(`node "${f}"`, dir, { echo: false });
    assert.equal(r.ok, true);
    assert.ok(Date.now() - t < 15_000, `${Date.now() - t} ms`);
  });
});

describe("çökme satırları", () => {
  it("sayı ve yol farkı aynı imza; iletinin farkı ayrı imza", () => {
    const scan = (s: string) => {
      const c = new CrashScanner();
      for (const ch of s.match(/[\s\S]{1,7}/g) ?? []) c.push(ch); // chunk borders anywhere
      return [...c.end()];
    };
    const a = scan("ok 1\n\u001b[31m⎯⎯ Unhandled Rejection ⎯⎯\u001b[39m\nTypeError: x at /tmp/a1/s.ts:12\n");
    assert.equal(a.length, 1);
    assert.deepEqual(a, scan("Unhandled Rejection\nTypeError: x at /home/b/s.ts:99\n"));
    assert.notDeepEqual(a, scan("Unhandled Rejection\nTypeError: y\n"));
    // vitest's summary differs with the number of errors, and must not swallow the first one's message.
    const vitest = (n: number) =>
      `⎯⎯ Unhandled Errors ⎯⎯\n\nVitest caught ${n} unhandled error${n > 1 ? "s" : ""} during the test run.\nThis might cause false positive tests. Resolve unhandled errors to make sure your tests are not affected.\n` +
      "\n⎯⎯ Unhandled Error ⎯⎯\nError: [vitest-worker]: Timeout calling \"onTaskUpdate\"\n    at x\n".repeat(n);
    assert.deepEqual(scan(vitest(1)), ['Unhandled Error | Error: [vitest-worker]: Timeout calling "onTaskUpdate"']);
    assert.deepEqual(scan(vitest(1)), scan(vitest(8)));
    assert.notDeepEqual(scan(vitest(1)), scan(vitest(1).replace("Timeout calling", "Lost")));
    assert.deepEqual(scan("test timed out\nnormal çıktı\n"), []);
  });
});

function git(cwd: string, ...args: string[]): string {
  const r = spawnSync("git", args, { cwd, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
}

// plan.json (tracked): { files: { "a.test": { t1: "pass|fail|timeout" } }, crash?: string }; second.json overrides
// it from the second run of the candidate on; RUN_LOG gets the arguments of every run.
const RUNNER = `const fs=require("fs");fs.mkdirSync("out",{recursive:true});
const n=(fs.existsSync("out/n")?+fs.readFileSync("out/n","utf8"):0)+1;fs.writeFileSync("out/n",String(n));
fs.appendFileSync(process.env.RUN_LOG,process.argv.slice(2).join(" ")+"\\n");
let plan=JSON.parse(fs.readFileSync("plan.json","utf8"));
if(n>1&&fs.existsSync("second.json"))plan=JSON.parse(fs.readFileSync("second.json","utf8"));
let red=0;const out=Object.entries(plan.files).map(([f,ts])=>'<testsuite name="'+f+'">'+Object.entries(ts).map(([t,s])=>{if(s!=="pass")red=1;return '<testcase classname="'+f+'" name="'+t+'">'+(s==="pass"?"":'<failure message="'+(s==="timeout"?"Test timed out in 5000ms":"expected 1")+'"/>')+"</testcase>"}).join("")+"</testsuite>").join("");
if(!plan.noReport)fs.writeFileSync("out/r.xml","<testsuites>"+out+"</testsuites>");
if(plan.crash){console.error("Unhandled Rejection\\n"+plan.crash);red=1}
process.exit(red);`;
type Plan = { files: Record<string, Record<string, "pass" | "fail" | "timeout">>; crash?: string; noReport?: boolean };

async function gate(o: {
  base: Plan;
  now: Plan;
  second?: Plan;
  report?: Partial<TestReportConfig>;
  limits?: WorkerLimits;
  command?: string;
  prepare?: (dir: string) => void;
}) {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "ab-kapi-test-")));
  const log = path.join(dir, "..", `${path.basename(dir)}.log`);
  process.env.RUN_LOG = log;
  try {
    git(dir, "init", "-q", "-b", "main");
    for (const [k, v] of [["user.email", "t@t"], ["user.name", "t"], ["core.autocrlf", "false"]]) git(dir, "config", k!, v!);
    fs.writeFileSync(path.join(dir, "run.cjs"), RUNNER);
    fs.writeFileSync(path.join(dir, ".gitignore"), "node_modules/\nout/\n");
    fs.writeFileSync(path.join(dir, "plan.json"), JSON.stringify(o.base));
    for (const f of Object.keys(o.base.files)) fs.writeFileSync(path.join(dir, f), "");
    git(dir, "add", ".");
    git(dir, "commit", "-qm", "taban");
    const baseSha = git(dir, "rev-parse", "HEAD");
    fs.writeFileSync(path.join(dir, "plan.json"), JSON.stringify(o.now));
    if (o.second) fs.writeFileSync(path.join(dir, "second.json"), JSON.stringify(o.second));
    o.prepare?.(dir);
    git(dir, "add", ".");
    git(dir, "commit", "-q", "--allow-empty", "-m", "iş");
    const command = o.command ?? "node run.cjs {workers}";
    const first = await runLaneCommand(fillWorkers(command, 4), dir, { echo: false });
    const v = await judgeFailedLane({
      cwd: dir,
      baseSha,
      command,
      exitCode: first.result.exitCode,
      crashes: first.crashes,
      report: { format: "junit", path: "out/r.xml", ...o.report },
      limits: o.limits,
      log: () => {}
    });
    assert.equal(git(dir, "worktree", "list").split("\n").length, 1, "geçici worktree kaldı");
    return { ...v, runs: fs.readFileSync(log, "utf8").trim().split("\n") };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(log, { force: true });
  }
}

const eski = { "a.test": { eski: "fail", iyi: "pass" }, "b.test": { b1: "pass" } } as const;

describe("iniş kapısı: bozuk iş inmez", () => {
  it("raporda görünmeyen yeni çökme durdurur (raporda yalnız eski kırmızı var)", async () => {
    const v = await gate({ base: { files: eski }, now: { files: eski, crash: "TypeError: yeni" } });
    assert.equal(v.ok, false);
    assert.match(v.message, /yeni çökme/);
  });
  it("tabanda da olan aynı çökme durdurmaz", async () => {
    const v = await gate({ base: { files: eski, crash: "TypeError: eski" }, now: { files: eski, crash: "TypeError: eski" } });
    assert.equal(v.ok, true, v.message);
  });
  it("tabanda koşan dosya hiç koşmadıysa durdurur; silinmiş dosya durdurmaz", async () => {
    const now = { files: { "a.test": eski["a.test"] } };
    const v = await gate({ base: { files: eski }, now });
    assert.equal(v.ok, false);
    assert.match(v.message, /hiç koşmadı:\n {2}- b\.test/);
    const silindi = await gate({ base: { files: eski }, now, prepare: (d) => fs.rmSync(path.join(d, "b.test")) });
    assert.equal(silindi.ok, true, silindi.message);
  });
  it("ikinci koşu raporsuz ya da testi içermeden biterse 'kararsız' sayılmaz", async () => {
    const now: Plan = { files: { ...eski, "b.test": { b1: "fail" } } };
    const raporsuz = await gate({ base: { files: eski }, now, second: { files: {}, noReport: true } });
    assert.equal(raporsuz.ok, false);
    const eksik = await gate({ base: { files: eski }, now, second: { files: { "a.test": eski["a.test"] } } });
    assert.equal(eksik.ok, false);
    assert.match(eksik.message, /b\.test::b1/);
  });
  it("ilk koşuda hiç koşmayan dosya ikincide kırmızıysa durdurur (odaklı ve tam koşu)", async () => {
    const now: Plan = { files: { "a.test": eski["a.test"] } };
    const second: Plan = { files: { ...eski, "b.test": { b1: "fail" } } };
    for (const report of [{}, { retryCommand: "node run.cjs 1 {files}" }]) {
      const v = await gate({ base: { files: eski }, now, second, report });
      assert.equal(v.ok, false, v.message);
      assert.match(v.message, /b\.test::b1/);
      assert.deepEqual([v.onlyRedTests, v.missedFiles], [false, ["b.test"]], "ilk koşu bütün testleri görmedi");
    }
  });
  it("ilk koşuda çöküp ikincide yalnız kırmızı kalan iş, 'yalnız kırmızı test' sayılmaz", async () => {
    const kirmizi = { ...eski, "b.test": { b1: "fail" } } as Plan["files"];
    const v = await gate({ base: { files: eski }, now: { files: kirmizi, crash: "TypeError: yeni" }, second: { files: kirmizi } });
    assert.deepEqual([v.ok, v.onlyRedTests], [false, false]);
    const w = await gate({ base: { files: eski }, now: { files: kirmizi } });
    assert.deepEqual([w.ok, w.onlyRedTests], [false, true]);
  });
  it("tabanda yalnız zaman aşımı olan test, gerçek hatayı aklamaz", async () => {
    const f = (s: "timeout" | "fail"): Plan => ({ files: { "a.test": { yavas: s } } });
    assert.equal((await gate({ base: f("timeout"), now: f("fail") })).ok, false);
    assert.equal((await gate({ base: f("timeout"), now: f("timeout") })).ok, true);
  });
  it("raporu yazan adımdan sonra adım varsa kıyas yapmaz", async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "ab-adim-"));
    const hides = (c: string) => hidesLaterSteps(c, "out/r.xml", cwd);
    assert.equal(hides("npm run check && vitest --outputFile=out/r.xml"), false);
    assert.equal(hides("vitest --outputFile=out/r.xml && npm run check"), true);
    // The path is not in the command: the writing step is unknown, a second step may be hidden.
    assert.equal(hides("vitest && tsc"), true);
    assert.equal(hides("vitest\ntsc"), true);
    assert.equal(hides("vitest run"), false);
    fs.writeFileSync(
      path.join(cwd, "package.json"),
      JSON.stringify({ scripts: { test: "vitest && tsc", tek: "vitest", all: "npm run tek", loop: "npm run loop", p: "vitest", postp: "tsc" } })
    );
    assert.equal(hides("npm run tek && npm run p -- --outputFile=out/r.xml"), true); // postp is skipped when p is red
    assert.equal(hides("npm run p && npm run tek -- --outputFile=out/r.xml"), false);
    assert.equal(hides("npm run yok"), true);
    assert.equal(hides("npm --prefix web test"), true);
    assert.equal(hides("npm --prefix web test -- --outputFile=out/r.xml"), true);
    assert.equal(hides("npm test --prefix web"), true);
    assert.equal(hides("npm run all -- --outputFile=out/r.xml"), false); // all -> tek
    assert.equal(hides("npm run loop -- --outputFile=out/r.xml"), true);
    assert.equal(hides("npm run t"), true); // no script "t"; the alias is only `npm t`
    assert.equal(hides("pnpm vitest run"), false);
    assert.equal(hides("pnpm exec vitest run --outputFile=out/r.xml"), false);
    assert.equal(hides("pnpm vitest run --outputFile=out/r.xml"), false);
    assert.equal(hides("npm test"), true);
    assert.equal(hides("npm run all"), false);
    assert.equal(hides("pnpm run p"), true);
    assert.equal(hides("npm run loop"), true);
    fs.writeFileSync(path.join(cwd, "package.json"), JSON.stringify({ scripts: { test: "vitest", posttest: "tsc" } }));
    assert.equal(hides("npm t"), true);
    assert.equal(hides("npm t -- --outputFile=out/r.xml"), true);
    fs.rmSync(cwd, { recursive: true, force: true });
    const v = await gate({ base: { files: eski }, now: { files: eski }, command: "node run.cjs out/r.xml && node -e 0" });
    assert.equal(v.ok, false);
    assert.match(v.message, /komutun sonuna/);
  });
  it("node_modules üzerinden depoya bağlı paket değiştiyse taban adayın kodunu kullanmaz", async () => {
    const bagla = (d: string) => {
      fs.mkdirSync(path.join(d, "packages", "lib"), { recursive: true });
      fs.writeFileSync(path.join(d, "packages", "lib", "i.js"), "1");
      fs.mkdirSync(path.join(d, "node_modules", "@x"), { recursive: true });
      fs.symlinkSync(path.join(d, "packages", "lib"), path.join(d, "node_modules", "@x", "lib"), "junction");
    };
    const v = await gate({ base: { files: eski }, now: { files: eski }, prepare: bagla });
    assert.equal(v.ok, false);
    assert.match(v.message, /packages\/lib .*setupCommand/);
    const kurulumlu = await gate({ base: { files: eski }, now: { files: eski }, prepare: bagla, report: { setupCommand: "node -e 0" } });
    assert.equal(kurulumlu.ok, true, kurulumlu.message);
  });
  it("test komutu paket kuruyorsa bağlı node_modules ile taban koşulmaz", async () => {
    const v = await gate({ base: { files: eski }, now: { files: eski }, command: "node run.cjs npm ci" });
    assert.equal(v.ok, false);
    assert.match(v.message, /gerçek klasörü silerdi/);
  });
});

describe("iniş kapısı: doğru iş yük yüzünden takılmaz", () => {
  const now: Plan = { files: { ...eski, "b.test": { b1: "timeout" } } };
  it("retryCommand yalnız düşen dosyayı koşar; geçerse iner", async () => {
    const v = await gate({
      base: { files: eski },
      now,
      second: { files: { "b.test": { b1: "pass" } } },
      report: { retryCommand: "node run.cjs tek {files}" }
    });
    assert.equal(v.ok, true, v.message);
    assert.match(v.message, /kararsız\): b\.test::b1/);
    assert.equal(v.runs.at(-1), "tek b.test");
  });
  it("retryCommand yoksa aynı komut daha az işçiyle koşar", async () => {
    // Fixed limits: the machine's free memory changes while the test runs.
    const v = await gate({ base: { files: eski }, now, second: { files: eski }, limits: { maxWorkers: 2, memoryPerWorkerMb: 64 } });
    assert.equal(v.ok, true, v.message);
    assert.equal(v.runs.at(-1), "1");
  });
  it("kabuk için tehlikeli dosya adı komuta konmaz, tam koşuya düşülür", async () => {
    const bad = "b$(x).test";
    const v = await gate({
      base: { files: { "a.test": eski["a.test"], [bad]: { b1: "pass" } } },
      now: { files: { "a.test": eski["a.test"], [bad]: { b1: "timeout" } } },
      report: { retryCommand: "node run.cjs tek {files}" }
    });
    assert.equal(v.ok, false);
    assert.doesNotMatch(v.runs.at(-1)!, /tek/);
  });
});

describe("çökme satırı sınırı", () => {
  it("sınırı aşan çökmeler sessizce düşmez, tabanda da aşılmış olsa durdurur", async () => {
    const c = new CrashScanner();
    const ad = (i: number) => String.fromCharCode(97 + (i % 26)) + String.fromCharCode(97 + Math.floor(i / 26));
    for (let i = 0; i < 250; i++) c.push(`Unhandled Rejection\nTypeError: ${ad(i)}\n`);
    const crashes = c.end();
    assert.equal(crashes.size, 201);
    const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "ab-sinir-")));
    try {
      git(dir, "init", "-q", "-b", "main");
      for (const [k, v] of [["user.email", "t@t"], ["user.name", "t"]]) git(dir, "config", k!, v!);
      fs.writeFileSync(
        path.join(dir, "run.cjs"),
        `const ad=${ad.toString()};for(let i=0;i<250;i++)console.log("Unhandled Rejection\\nTypeError: "+ad(i));
require("fs").writeFileSync("r.xml",'<testsuites><testsuite name="s"><testcase name="t"><failure/></testcase></testsuite></testsuites>');process.exitCode=1;`
      );
      git(dir, "add", ".");
      git(dir, "commit", "-qm", "x");
      const run = await runLaneCommand("node run.cjs", dir, { echo: false });
      const v = await judgeFailedLane({
        cwd: dir,
        baseSha: git(dir, "rev-parse", "HEAD"),
        command: "node run.cjs",
        exitCode: 1,
        crashes: run.crashes,
        report: { format: "junit", path: "r.xml" },
        log: () => {}
      });
      assert.equal(v.ok, false);
      assert.match(v.message, /kıyaslanamadı/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
  it("çok uzun satırın başındaki çökme kaybolmaz", () => {
    const c = new CrashScanner();
    c.push("Unhandled Rejection " + "x".repeat(20_000));
    assert.equal(c.end().size, 1);
  });
});

describe("kalıntı ve kilit", () => {
  function repo(): string {
    const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "ab-kilit-")));
    git(dir, "init", "-q", "-b", "main");
    git(dir, "config", "user.email", "t@t");
    git(dir, "config", "user.name", "t");
    git(dir, "commit", "-q", "--allow-empty", "-m", "x");
    return dir;
  }
  it("ölü sürecin taban worktree'si, bağın hedefine dokunmadan temizlenir", () => {
    const dir = repo();
    const dead = spawnSync(process.execPath, ["-e", "0"]).pid;
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), `ab-taban-${dead}-`));
    const mine = fs.mkdtempSync(path.join(os.tmpdir(), `ab-taban-${process.pid}-`));
    try {
      fs.mkdirSync(path.join(dir, "node_modules"));
      fs.writeFileSync(path.join(dir, "node_modules", "ok"), "1");
      git(dir, "worktree", "add", "--detach", path.join(tmp, "wt"));
      git(dir, "worktree", "add", "--detach", path.join(mine, "wt"));
      const link = path.join(tmp, "wt", "node_modules");
      fs.symlinkSync(path.join(dir, "node_modules"), link, "junction");
      fs.writeFileSync(path.join(tmp, "links.json"), JSON.stringify([link]));
      assert.equal(sweepDeadBaselines(dir), 1);
      assert.ok(!fs.existsSync(tmp));
      assert.ok(fs.existsSync(path.join(mine, "wt")), "yaşayan sürecinkine dokunuldu");
      assert.ok(fs.existsSync(path.join(dir, "node_modules", "ok")), "gerçek node_modules boşaldı");
      git(dir, "worktree", "remove", "--force", path.join(mine, "wt"));
    } finally {
      fs.rmSync(mine, { recursive: true, force: true });
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
  it("links.json worktree dışını gösteriyorsa hiçbir şey silinmez", () => {
    const dir = repo();
    const dead = spawnSync(process.execPath, ["-e", "0"]).pid;
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), `ab-taban-${dead}-`));
    const kurban = path.join(dir, "kurban.txt");
    fs.writeFileSync(kurban, "1");
    try {
      git(dir, "worktree", "add", "--detach", path.join(tmp, "wt"));
      fs.symlinkSync(dir, path.join(tmp, "wt", "bag"), "junction");
      for (const kotu of [kurban, path.join(tmp, "wt", "..", "..", path.basename(dir), "kurban.txt"), path.join(tmp, "wt", "bag", "kurban.txt")]) {
        fs.writeFileSync(path.join(tmp, "links.json"), JSON.stringify([kotu]));
        assert.equal(sweepDeadBaselines(dir), 0, kotu);
        assert.ok(fs.existsSync(kurban), kotu);
      }
      fs.unlinkSync(path.join(tmp, "wt", "bag"));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
  it("ikinci iniş birincisini bekler; ölü sahip beklenmez", async () => {
    const dir = repo();
    try {
      const birak = await acquireTestLock(dir, () => {}, 50);
      let aldi = false;
      const ikinci = acquireTestLock(dir, () => {}, 50).then((r) => ((aldi = true), r));
      await new Promise((r) => setTimeout(r, 300));
      assert.equal(aldi, false);
      birak();
      (await ikinci)();
      const lock = path.join(dir, ".git", "agent-brain-test.lock");
      assert.ok(!fs.existsSync(lock));
      fs.writeFileSync(lock, String(spawnSync(process.execPath, ["-e", "0"]).pid));
      (await acquireTestLock(dir, () => {}, 50))();

      // A dead holder whose number now belongs to a living program: nobody touches the lock.
      const file = path.join(dir, ".git", "agent-brain-test.lock");
      const times = { refreshMs: 100, staleMs: 400 };
      fs.writeFileSync(file, String(process.ppid));
      (await acquireTestLock(dir, () => {}, 20, times))();
      // A living one keeps it however long the test takes.
      const held = await acquireTestLock(dir, () => {}, 20, times);
      let taken = false;
      const next = acquireTestLock(dir, () => {}, 20, times).then((r) => ((taken = true), r));
      await new Promise((r) => setTimeout(r, 1500));
      assert.equal(taken, false);
      held();
      (await next)();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
  it("git'in yok saymadığı rapor silinir, yok saydığı kalır", () => {
    const dir = repo();
    try {
      fs.writeFileSync(path.join(dir, ".gitignore"), "b.xml\n");
      for (const f of ["a.xml", "b.xml"]) {
        fs.writeFileSync(path.join(dir, f), "x");
        dropUnignoredReport(dir, { format: "junit", path: f });
      }
      assert.deepEqual([fs.existsSync(path.join(dir, "a.xml")), fs.existsSync(path.join(dir, "b.xml"))], [false, true]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("birden çok rapor dosyası ve tabanın ayar dosyaları", () => {
  const put = (root: string, rel: string, text: string) => {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), text);
  };

  it("klasör ve desen bütün raporları bulur; bayat olanlar koşudan önce silinir", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ab-raporlar-"));
    put(root, "a/target/surefire-reports/TEST-A.xml", "");
    put(root, "b/target/surefire-reports/TEST-B.xml", "");
    put(root, "b/target/surefire-reports/B.txt", "");
    put(root, "node_modules/x/target/surefire-reports/TEST-X.xml", "");
    const names = (p: string) => reportFiles(root, p).map((f) => path.relative(root, f).replace(/\\/g, "/"));
    const both = ["a/target/surefire-reports/TEST-A.xml", "b/target/surefire-reports/TEST-B.xml"];
    assert.deepEqual(names("**/target/surefire-reports/*.xml"), both);
    assert.deepEqual(names("b/target"), [both[1]]);
    assert.deepEqual(names("yok/r.xml"), []);
    removeStaleReport(root, { format: "junit", path: "**/surefire-reports/*.xml" });
    assert.deepEqual(names("**/*.xml"), []);
    assert.ok(fs.existsSync(path.join(root, "b/target/surefire-reports/B.txt")));
  });

  it("taban, izlenmeyen .env ile ve bütün modüllerin raporuyla ölçülür; ayar değişince önbellek geçersiz", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ab-env-"));
    const git = (...a: string[]) => spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd: root, encoding: "utf8" }).stdout.trim();
    put(root, ".gitignore", ".env*\nout/\nnode_modules/\n");
    put(root, "web/package.json", "{}");
    put(
      root,
      "run.cjs",
      `const fs=require("fs");fs.mkdirSync("out/a",{recursive:true});fs.mkdirSync("out/b",{recursive:true});
const x=(n,red)=>'<testsuite name="s"><testcase name="t">'+(red?"<failure/>":"")+"</testcase></testsuite>";
const env=f=>fs.existsSync(f)&&fs.readFileSync(f,"utf8").includes("OK=1");
fs.writeFileSync("out/a/r.xml",x("a",!env(".env")));fs.writeFileSync("out/b/r.xml",x("b",!env("web/.env.test")));
process.exit(env(".env")&&env("web/.env.test")?0:1);`
    );
    git("init", "-q");
    git("add", "-A");
    git("commit", "-qm", "taban");
    put(root, ".env", "OK=1");
    put(root, "web/.env.test", "OK=0");
    const measure = () => measureBaseline({ cwd: root, baseSha: git("rev-parse", "HEAD"), command: "node run.cjs", report: { format: "junit", path: "out/**/*.xml" }, log: () => {} });
    // Both modules have a suite and a test of the same name; the report path tells them apart.
    assert.deepEqual([...(await measure()).failed.keys()], ["out/b/r.xml::s::t"]);
    put(root, "web/.env.test", "OK=1");
    assert.deepEqual([...(await measure()).failed.keys()], []);
  });
});

describe("ikinci koşu komutu", () => {
  it("komut satırına sığmayan dosya listesi yerine komutun tamamı koşar", () => {
    const report = { format: "junit", path: "r.xml", retryCommand: "npx vitest run {files}" } as TestReportConfig;
    const command = (n: number) => {
      const missingFiles = Array.from({ length: n }, (_, i) => `src/bir/klasor/dosya-${i}.test.ts`);
      return focusedRetry({ report }, { cases: new Map() }, { newFailures: [], crashes: [], missingFiles });
    };
    assert.match(command(3)!, /dosya-2\.test\.ts"$/);
    assert.equal(command(300), null);
  });
});
