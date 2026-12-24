import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { AgentBrainConfigSchema, classifyChangedFiles } from "@agent-brain/shared";
import { mergeAgentBrainConfig } from "./claude-config.js";
import { hidesLaterSteps, runsTests, untestedLaneFiles } from "./baseline.js";
import { withVitestReport, checkLaneCommands, detectProjectLanes } from "./detect.js";

const CLI_BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), "index.js");

function write(root: string, rel: string, content: string): void {
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), content);
}

/** Layout of a large repo (npm lockfile, `check` typecheck, `check:deno-types` ratchet, `mobil/` app, docs). */
function makeLargeRepo(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ab-lanes-"));
  write(
    root,
    "package.json",
    JSON.stringify({
      name: "shop",
      scripts: {
        check: "tsc --noEmit",
        test: "vitest",
        "check:deno-types": "node scripts/check-deno-typecheck-ratchet.mjs",
        "test:deno": "deno test -A --node-modules-dir=none supabase/functions/"
      },
      devDependencies: { vite: "^5" }
    })
  );
  write(root, "package-lock.json", "{}");
  write(root, "vite.config.ts", "");
  write(root, "src/main.tsx", "");
  write(root, "shared/x.ts", "");
  write(root, "supabase/functions/odeme/index.ts", "");
  write(root, "supabase/migrations/1.sql", "");
  write(root, "mobil/package.json", JSON.stringify({ name: "mobil", scripts: { tip: "tsc --noEmit", test: "jest" } }));
  write(root, "mobil/package-lock.json", "{}");
  write(root, "shop-plugin/package.json", JSON.stringify({ name: "shopify", scripts: { deploy: "shopify app deploy" } }));
  write(root, "docs/a.md", "");
  write(root, "wiki/b.md", "");
  write(root, "DEVIR-x.md", "");
  return root;
}

describe("koşmayan testler", () => {
  it("komutun ardındaki betiğe bakar; yalnız hiçbir şeridinde test koşmayan dosyaları sayar", () => {
    const root = makeLargeRepo();
    try {
      const detected = detectProjectLanes(root);
      write(root, "package.json", JSON.stringify({ scripts: { test: "vitest", check: "tsc --noEmit", ci: "npm run check && npm run birim", birim: "vitest run", kapi: "node a.mjs", postkapi: "jest" } }));
      assert.equal(runsTests("npm run check", root), false);
      assert.equal(runsTests("npm run ci", root), true);
      assert.equal(runsTests("npm run kapi", root), true);
      assert.equal(runsTests("npm --prefix mobil run test", root), true);
      assert.equal(runsTests("npm run yok", root), false);
      assert.equal(runsTests("cat latest.txt", root), false);
      const lane = (id: string, paths: string[], testCommand: string) => ({ id, paths, testCommand, mode: "parallel" as const });
      const cfg = AgentBrainConfigSchema.parse({
        projectId: "p",
        workerUrl: "https://x.test",
        lanes: [lane("web", ["src/**"], "npm run ci"), lane("ortak", ["shared/**"], "npm run check"), { ...lane("core", ["package.json", "src/cekirdek/**"], "npm run check"), mode: "serial" }]
      });
      const files = ["src/a.test.ts", "src/cekirdek/b.test.ts", "shared/c.test.ts", "shared/c.ts", "scripts/d.spec.mjs", "py/test_e.py", "go/f_test.go"];
      assert.deepEqual([...untestedLaneFiles(cfg, files, root)], [
        ["ortak", ["shared/c.test.ts"]],
        ["core", ["scripts/d.spec.mjs", "py/test_e.py", "go/f_test.go"]]
      ]);
      // A project set up today has no such file: what has no lane runs the project's own tests.
      const fresh = AgentBrainConfigSchema.parse({ projectId: "p", workerUrl: "https://x.test", lanes: detected });
      assert.deepEqual([...untestedLaneFiles(fresh, ["scripts/d.spec.mjs", "shared/c.test.ts"], root)], []);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("şerit tespiti (#10)", () => {
  it("test komutları projenin gerçek betiklerinden ve kilit dosyasının paket yöneticisinden gelir", () => {
    const root = makeLargeRepo();
    try {
      const lanes = detectProjectLanes(root);
      const byId = new Map(lanes.map((l) => [l.id, l]));
      assert.deepEqual(
        lanes.map((l) => `${l.id}:${l.mode}`),
        ["web:parallel", "mobil:parallel", "functions:parallel-per-subdir", "docs:parallel", "core:serial"]
      );
      assert.equal(
        byId.get("web")!.testCommand,
        "npm run check && npm run test -- --run --reporter=default --reporter=junit --outputFile.junit=.agent-brain-local/junit.xml"
      );
      assert.deepEqual(byId.get("web")!.testReport, { format: "junit", path: ".agent-brain-local/junit.xml" });
      assert.equal(hidesLaterSteps(byId.get("web")!.testCommand, ".agent-brain-local/junit.xml", root), false);
      assert.equal(byId.get("mobil")!.testReport, undefined);
      assert.equal(byId.get("mobil")!.testCommand, "npm --prefix mobil run tip && npm --prefix mobil run test");
      assert.equal(byId.get("functions")!.testCommand, "npm run check:deno-types");
      // What a file of no lane is tested with: the tests, not only the types.
      assert.equal(byId.get("core")!.testCommand, byId.get("web")!.testCommand);
      // no lane for a sub-package without typecheck/test scripts
      assert.equal(byId.has("shop-plugin"), false);

      const cfg = AgentBrainConfigSchema.parse({ projectId: "shop", workerUrl: "https://x.test", lanes });
      const lockOf = (f: string) => classifyChangedFiles(cfg, [f]).effectiveLockKey;
      assert.equal(lockOf("DEVIR-x.md"), "docs");
      assert.equal(lockOf("docs/a/b.md"), "docs");
      assert.equal(lockOf("wiki/c.md"), "docs");
      assert.equal(lockOf("mobil/app/x.tsx"), "mobil");
      assert.equal(lockOf("supabase/functions/odeme/index.ts"), "functions:supabase/functions/odeme");
      assert.equal(lockOf("supabase/migrations/2.sql"), "__GLOBAL_SERIAL__");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("tek depoda her uygulama kendi şeridini alır; kökün testi yoksa paketler de", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ab-mono-"));
    try {
      const pkg = (dir: string) => write(root, `${dir}/package.json`, JSON.stringify({ scripts: { test: "jest" } }));
      for (const d of ["apps/web", "apps/api", "packages/shared", "packages/ui"]) pkg(d);
      write(root, "package.json", JSON.stringify({ scripts: { typecheck: "tsc -b" } }));
      const commands = (file: string) =>
        classifyChangedFiles(AgentBrainConfigSchema.parse({ projectId: "m", workerUrl: "https://x.test", lanes: detectProjectLanes(root) }), [file]).testCommands;
      assert.deepEqual(commands("apps/api/a.ts"), ["npm --prefix apps/api run test"]);
      assert.deepEqual([...commands("packages/shared/a.ts")].sort(), ["npm --prefix packages/shared run test", "npm run typecheck"]);
      assert.deepEqual(commands("packages/ui/a.ts"), ["npm --prefix packages/ui run test"]);
      write(root, "package.json", JSON.stringify({ scripts: { test: "turbo test" } }));
      assert.deepEqual(commands("packages/shared/a.ts"), ["npm run test"]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("eksik betik ve PATH'te olmayan ikili için uyarır", () => {
    const root = makeLargeRepo();
    try {
      const nodeDir = path.dirname(process.execPath);
      const npmOnly = fs.mkdtempSync(path.join(os.tmpdir(), "ab-bin-"));
      fs.writeFileSync(path.join(npmOnly, "npm"), "#!/bin/sh\n", { mode: 0o755 });
      fs.writeFileSync(path.join(npmOnly, "node"), "#!/bin/sh\n", { mode: 0o755 });
      const lanes = detectProjectLanes(root).map((l) => (l.id === "core" ? { ...l, testCommand: "npm run typecheck" } : l));
      const warnings = checkLaneCommands(root, lanes, { PATH: npmOnly });
      assert.ok(warnings.some((w) => w.includes("'core'") && w.includes("'typecheck' betiği")), warnings.join("\n"));
      assert.ok(warnings.some((w) => w.includes("'functions'") && w.includes("'deno'")), warnings.join("\n"));
      assert.equal(warnings.some((w) => w.includes("'web'")), false, warnings.join("\n"));
      fs.rmSync(npmOnly, { recursive: true, force: true });
      assert.ok(nodeDir);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("init mevcut .agent-brain.json'ı birleştirir (#19)", () => {
  it("elle yazılmış şeritler, akışlar, TTL'ler ve bilinmeyen anahtarlar korunur; yeni şeritler yalnız önerilir", () => {
    const existing = {
      projectId: "shop",
      defaultBranch: "main",
      workerUrl: "https://eski.test",
      lanes: [{ id: "web", paths: ["src/**"], testCommand: "npm run check:ozel", mode: "parallel" }],
      flows: [{ id: "odeme", paths: ["src/odeme/**"] }],
      hotAppendOnlyFiles: ["src/routes.tsx"],
      leaseTtlSeconds: 1800,
      ozelAnahtar: { korunur: true }
    };
    const res = mergeAgentBrainConfig(existing, {
      projectId: "shop",
      defaultBranch: "main",
      workerUrl: "https://eski.test",
      detectedLanes: [
        { id: "web", paths: ["src/**"], testCommand: "npm run check && npm run test", mode: "parallel", invalidatesAllLanes: false },
        { id: "docs", paths: ["**/*.md"], testCommand: "node --version", mode: "parallel", invalidatesAllLanes: false }
      ]
    });
    assert.equal(res.config.lanes.find((l) => l.id === "web")!.testCommand, "npm run check:ozel");
    assert.deepEqual(res.suggestedLanes, ["docs"]);
    assert.deepEqual(res.config.lanes.map((l) => l.id), ["web"]);
    assert.deepEqual(res.config.flows?.map((f) => f.id), ["odeme"]);
    assert.deepEqual(res.config.hotAppendOnlyFiles, ["src/routes.tsx"]);
    assert.equal(res.config.leaseTtlSeconds, 1800);
    assert.deepEqual((res.config as unknown as Record<string, unknown>).ozelAnahtar, { korunur: true });
  });

  it("CLI: init tekrar çalışınca dosyanın üzerine yazmaz, bozuk dosyada hiçbir şeye dokunmaz", () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), "ab-init-merge-"));
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "ab-init-merge-home-"));
    try {
      execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo });
      write(repo, "package.json", JSON.stringify({ name: "demo" }));
      write(
        repo,
        ".agent-brain.json",
        JSON.stringify({
          projectId: "elle-secilmis",
          workerUrl: "https://brain.test",
          lanes: [{ id: "app", paths: ["**"], testCommand: "true", mode: "serial" }],
          leaseTtlSeconds: 1234
        })
      );
      const env = { ...process.env, HOME: home, USERPROFILE: home };
      delete (env as Record<string, string | undefined>).BRAIN_API_KEY;
      delete (env as Record<string, string | undefined>).AGENT_BRAIN_URL;
      execFileSync(process.execPath, [CLI_BIN, "trust", "https://brain.test"], { cwd: repo, env, stdio: "pipe" });
      execFileSync(process.execPath, [CLI_BIN, "init", "--yes", "--skip-migrate"], { cwd: repo, env, stdio: "pipe" });
      const cfg = JSON.parse(fs.readFileSync(path.join(repo, ".agent-brain.json"), "utf8"));
      assert.equal(cfg.projectId, "elle-secilmis");
      assert.equal(cfg.workerUrl, "https://brain.test");
      assert.equal(cfg.leaseTtlSeconds, 1234);
      assert.deepEqual(cfg.lanes.map((l: { id: string }) => l.id), ["app"]);

      fs.writeFileSync(path.join(repo, ".agent-brain.json"), "{ bozuk");
      fs.rmSync(path.join(repo, ".mcp.json"));
      let failed = false;
      try {
        execFileSync(process.execPath, [CLI_BIN, "init", "--yes", "--skip-migrate"], { cwd: repo, env, stdio: "pipe" });
      } catch {
        failed = true;
      }
      assert.ok(failed);
      assert.equal(fs.readFileSync(path.join(repo, ".agent-brain.json"), "utf8"), "{ bozuk");
      assert.equal(fs.existsSync(path.join(repo, ".mcp.json")), false);
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("doctor (#45)", () => {
  it("hook ucunu kimlikli yoklar, .agent-brain-local yok sayılmıyorsa ve şerit betiği eksikse bildirir", async () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), "ab-doctor-"));
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "ab-doctor-home-"));
    const hookCalls: Array<{ method: string; auth: string | undefined }> = [];
    const server = http.createServer((req, res) => {
      res.setHeader("Content-Type", "application/json");
      if (req.url === "/health") return res.end(JSON.stringify({ ok: true, version: "t" }));
      if (req.url?.endsWith("/radar")) return res.end(JSON.stringify({ active_sessions: [] }));
      if (req.url?.startsWith("/hooks/")) {
        hookCalls.push({ method: req.method ?? "", auth: req.headers.authorization });
        const okKey = req.headers.authorization === "Bearer dogru-anahtar";
        res.statusCode = okKey ? 405 : 401;
        return res.end(JSON.stringify({ ok: false }));
      }
      res.statusCode = 404;
      res.end("{}");
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const addr = server.address();
    const url = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;
    const runDoctor = (key: string) =>
      new Promise<{ status: number | null; out: string }>((resolve, reject) => {
        const env = { ...process.env, HOME: home, USERPROFILE: home, BRAIN_API_KEY: key, AGENT_BRAIN_URL: url };
        const child = spawn(process.execPath, [CLI_BIN, "doctor"], { cwd: repo, env, stdio: ["ignore", "pipe", "pipe"] });
        let out = "";
        child.stdout.on("data", (c) => (out += String(c)));
        child.stderr.on("data", (c) => (out += String(c)));
        child.on("error", reject);
        child.on("close", (status) => resolve({ status, out: out.replace(/\x1b\[[0-9;]*m/g, "") }));
      });
    try {
      execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo });
      write(repo, "package.json", JSON.stringify({ name: "demo", scripts: { check: "tsc --noEmit" } }));
      write(
        repo,
        ".agent-brain.json",
        JSON.stringify({ projectId: "demo", workerUrl: url, lanes: [{ id: "core", paths: ["**"], testCommand: "npm run typecheck", mode: "serial" }] })
      );
      write(repo, ".claude/settings.json", JSON.stringify({ allowedHttpHookUrls: [`${url}/hooks/*`], httpHookAllowedEnvVars: ["BRAIN_API_KEY"] }));

      const bad = await runDoctor("yanlis-anahtar");
      assert.equal(bad.status, 1, bad.out);
      assert.match(bad.out, /\[FAIL\].*Canlı hook \(\/hooks\).*401/);
      assert.match(bad.out, /\[FAIL\].*\.agent-brain-local\//);
      assert.match(bad.out, /\[WARN\].*'typecheck' betiği package\.json içinde yok/);
      assert.match(bad.out, /\[PASS\] git:/);

      write(repo, ".gitignore", ".agent-brain-local/\n");
      const good = await runDoctor("dogru-anahtar");
      assert.match(good.out, /\[PASS\].*Canlı hook \(\/hooks\).*405/);
      assert.match(good.out, /\[PASS\].*\.agent-brain-local\//);

      write(repo, ".agent-brain.json", JSON.stringify({ projectId: "demo", workerUrl: url, lanes: [{ id: "core", paths: ["src/**"], testCommand: "npm run check", mode: "serial" }] }));
      write(repo, "scripts/a.mjs", "");
      execFileSync("git", ["add", "scripts/a.mjs"], { cwd: repo });
      assert.match((await runDoctor("dogru-anahtar")).out, /\[WARN\].*Şeritsiz dosyalar.*1\/1 dosya.*scripts\/ 1/);
      // A lane that covers test files but only checks types: nothing said so before.
      write(repo, "src/a.test.ts", "");
      execFileSync("git", ["add", "src/a.test.ts"], { cwd: repo });
      assert.match((await runDoctor("dogru-anahtar")).out, /\[WARN\].*Koşmayan testler.*1 test dosyası.*src\/ 1.*'core'/);
      assert.ok(hookCalls.every((c) => c.method === "GET"), "yoklama yan etkisiz GET olmalı");
      assert.equal(hookCalls.at(-1)?.auth, "Bearer dogru-anahtar");
    } finally {
      server.closeAllConnections();
      server.close();
      fs.rmSync(repo, { recursive: true, force: true });
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("algılanan vitest şeridi taban kıyasıyla gelir", () => {
  it("alt paket ve paket yöneticisine göre; zincirli ya da kendi raporunu yazan betiğe dokunmaz", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ab-vitest-"));
    const lane = (script: string, extra: Record<string, string> = {}) => {
      write(root, "web/package.json", JSON.stringify({ scripts: { test: script, ...extra } }));
      return withVitestReport(root, "web", "pnpm", "pnpm --dir web run test");
    };
    const ok = lane("vitest run --passWithNoTests");
    assert.equal(ok.testCommand, "pnpm --dir web run test --run --reporter=default --reporter=junit --outputFile.junit=.agent-brain-local/junit.xml");
    assert.equal(ok.testReport!.path, "web/.agent-brain-local/junit.xml");
    assert.equal(hidesLaterSteps(ok.testCommand, ok.testReport!.path, root), false);
    for (const s of ["vitest run && echo x", "jest", "vitest --reporter=dot", "NODE_ENV=test vitest"]) assert.equal(lane(s).testReport, undefined, s);
    assert.equal(lane("vitest run", { posttest: "echo" }).testReport, undefined);
  });
});
