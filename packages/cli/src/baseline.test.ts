import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { compareFailures, judgeFailedLane, parseJunitFailures } from "./baseline.js";

const XML = `<?xml version="1.0" encoding="UTF-8"?>
<testsuites>
  <testsuite name="src/a.test.ts" tests="3" failures="1" errors="0">
    <testcase classname="src/a.test.ts" name="geçer" time="0.1"/>
    <testcase classname="src/a.test.ts" name="kırılır &amp; &quot;tırnak&quot;"><failure message="x">beklenen 1</failure></testcase>
    <testcase classname="src/a.test.ts" name="atlanır"><skipped/></testcase>
  </testsuite>
  <testsuite name="src/b.test.ts" tests="0" failures="0" errors="1">
  </testsuite>
</testsuites>`;

describe("taban kıyası: JUnit raporu", () => {
  it("kırmızı test ve yüklenemeyen dosyayı sayar, atlananı saymaz", () => {
    const r = parseJunitFailures(XML);
    assert.equal(r.total, 3);
    assert.deepEqual([...r.failed].sort(), [
      'src/a.test.ts::kırılır & "tırnak"',
      "src/b.test.ts::(dosya düzeyinde hata)"
    ]);
  });

  it("JUnit olmayan metni reddeder", () => {
    assert.throws(() => parseJunitFailures("FAIL src/a.test.ts"), /JUnit raporu değil/);
  });

  it("yeni, eski ve düzelen kırmızıları ayırır", () => {
    const c = compareFailures(new Set(["a", "b", "yeni"]), new Set(["a", "b", "duzeldi"]));
    assert.deepEqual(c, { newFailures: ["yeni"], preexisting: ["a", "b"], fixed: ["duzeldi"] });
  });
});

function git(cwd: string, ...args: string[]): string {
  const r = spawnSync("git", args, { cwd, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
}

// Fake test runner: tests listed in fails.txt fail; it needs node_modules/marker (an untracked
// directory the baseline worktree must get through a link).
const RUNNER = `const fs=require("fs");
const has=fs.existsSync("node_modules/marker/ok");
const fails=fs.readFileSync("fails.txt","utf8").split(/\\r?\\n/).filter(Boolean);
fs.mkdirSync("out",{recursive:true});
const flaky=fs.existsSync("flaky.txt")?fs.readFileSync("flaky.txt","utf8").trim():"";
if(flaky&&!fs.existsSync("out/ikinci")){fails.push(flaky);fs.writeFileSync("out/ikinci","1");}
const all=["t1","t2","t3"];
const cases=all.map(n=>fails.includes(n)||!has?'<testcase classname="x" name="'+n+'"><failure/></testcase>':'<testcase classname="x" name="'+n+'"/>').join("");
fs.mkdirSync("out",{recursive:true});
fs.writeFileSync("out/r.xml",'<testsuites><testsuite name="x">'+cases+"</testsuite></testsuites>");
process.exit(fails.length||!has?1:0);`;

function makeRepo(): { dir: string; base: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ab-taban-test-"));
  git(dir, "init", "-q", "-b", "main");
  git(dir, "config", "user.email", "t@t");
  git(dir, "config", "user.name", "t");
  git(dir, "config", "core.autocrlf", "false");
  fs.writeFileSync(path.join(dir, "run.js"), RUNNER);
  fs.writeFileSync(path.join(dir, ".gitignore"), "node_modules/\nout/\n");
  fs.writeFileSync(path.join(dir, "fails.txt"), "t1\n");
  git(dir, "add", ".");
  git(dir, "commit", "-qm", "taban");
  fs.mkdirSync(path.join(dir, "node_modules", "marker"), { recursive: true });
  fs.writeFileSync(path.join(dir, "node_modules", "marker", "ok"), "1");
  return { dir, base: git(dir, "rev-parse", "HEAD") };
}

const report = { format: "junit" as const, path: "out/r.xml" };
const quiet = () => {};

describe("taban kıyası: geçici worktree'de koşu", () => {
  it("main'de zaten kırmızı olan test inişi durdurmaz, node_modules sağlam kalır", async () => {
    const { dir, base } = makeRepo();
    try {
      spawnSync(process.execPath, ["run.js"], { cwd: dir });
      const v = await judgeFailedLane({ cwd: dir, baseSha: base, command: "node run.js", exitCode: 1, report, log: quiet });
      assert.equal(v.ok, true, v.message);
      assert.match(v.message, /zaten kırmızı \(1 test/);
      assert.ok(fs.existsSync(path.join(dir, "node_modules", "marker", "ok")), "gerçek node_modules boşaltıldı");
      assert.equal(git(dir, "worktree", "list").split("\n").length, 1, "geçici worktree kaldı");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("yeni kırmızı inişi durdurur ve adını söyler", async () => {
    const { dir, base } = makeRepo();
    try {
      fs.writeFileSync(path.join(dir, "fails.txt"), "t1\nt3\n");
      git(dir, "commit", "-qam", "iş");
      spawnSync(process.execPath, ["run.js"], { cwd: dir });
      const v = await judgeFailedLane({ cwd: dir, baseSha: base, command: "node run.js", exitCode: 1, report, log: quiet });
      assert.equal(v.ok, false);
      assert.match(v.message, /1 YENİ kırmızı/);
      assert.match(v.message, /x::t3/);
      assert.ok(fs.existsSync(path.join(dir, "node_modules", "marker", "ok")));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rapor yoksa ölçemedi der ve durdurur", async () => {
    const { dir, base } = makeRepo();
    try {
      const v = await judgeFailedLane({ cwd: dir, baseSha: base, command: "node run.js", exitCode: 1, report, log: quiet });
      assert.equal(v.ok, false);
      assert.match(v.message, /kıyas yapılamadı/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("taban kıyası: kararsız test", () => {
  it("yalnız ilk koşuda düşen test inişi durdurmaz, kararsız diye adı geçer", async () => {
    const { dir, base } = makeRepo();
    try {
      fs.writeFileSync(path.join(dir, "flaky.txt"), "t2");
      git(dir, "add", "flaky.txt");
      git(dir, "commit", "-qm", "kararsız");
      spawnSync(process.execPath, ["run.js"], { cwd: dir });
      const v = await judgeFailedLane({ cwd: dir, baseSha: base, command: "node run.js", exitCode: 1, report, log: quiet });
      assert.equal(v.ok, true, v.message);
      assert.match(v.message, /1 test ikinci koşuda geçti \(kararsız\): x::t2/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
