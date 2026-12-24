import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { AgentBrainConfigSchema, classifyChangedFiles, upsertManagedRuleBlock } from "@agent-brain/shared";
import { withoutR2 } from "./claude-config.js";
import { checkLaneCommands, detectProjectLanes, scriptCommand } from "./detect.js";
import { defaultBranchProblem, detectDefaultBranch, runShellCommand } from "./git.js";
import { changedTests, ownRepoDir, worktreeSteps } from "./project-guards.js";
import { userLang } from "./lang.js";
import { NO_TEST_COMMAND } from "./test-commands.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLI_BIN = path.join(HERE, "index.js");

function temp(files: Record<string, string> = {}): string {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "ab-yeni-")));
  for (const [f, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
    fs.writeFileSync(path.join(dir, f), text);
  }
  return dir;
}
const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const drop = (dir: string) => fs.rmSync(dir, { recursive: true, force: true });

function cli(args: string[], cwd: string, env: NodeJS.ProcessEnv = {}): Promise<{ status: number | null; out: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI_BIN, ...args], {
      cwd,
      env: { ...process.env, HOME: cwd, USERPROFILE: cwd, BRAIN_API_KEY: "", AGENT_BRAIN_URL: "", ...env },
      stdio: ["ignore", "pipe", "pipe"]
    });
    let out = "";
    child.stdout.on("data", (c) => (out += String(c)));
    child.stderr.on("data", (c) => (out += String(c)));
    child.on("error", reject);
    child.on("close", (status) => resolve({ status, out }));
  });
}

describe("test command of a project that is not JavaScript", () => {
  const commandFor = (files: Record<string, string>, changed: string) => {
    const dir = temp(files);
    try {
      const lanes = detectProjectLanes(dir);
      return classifyChangedFiles(AgentBrainConfigSchema.parse({ projectId: "p", workerUrl: "https://x.test", lanes }), [changed]).testCommands;
    } finally {
      drop(dir);
    }
  };
  it("comes from the project's own tool", () => {
    assert.deepEqual(commandFor({ "pyproject.toml": "[tool.pytest.ini_options]\n", "uv.lock": "", "app/a.py": "" }, "app/a.py"), ["uv run pytest"]);
    assert.deepEqual(commandFor({ "requirements.txt": "django\n", "manage.py": "" }, "shop/models.py"), ["python manage.py test"]);
    assert.deepEqual(commandFor({ "go.mod": "module x" }, "cmd/main.go"), ["go vet ./... && go test ./..."]);
    assert.deepEqual(commandFor({ "Cargo.toml": "[workspace]\nmembers = []\n" }, "crates/a/src/lib.rs"), ["cargo test --workspace"]);
    assert.deepEqual(commandFor({ "go.mod": "module x" }, "go.mod"), ["go vet ./... && go test ./..."]);
    assert.deepEqual(commandFor({ Makefile: "build:\n\tcc\ntest: build\n\t./t\n" }, "src/a.c"), ["make test"]);
  });
  it("a monorepo whose root has no test script is tested by its parts", () => {
    const files = { "package.json": JSON.stringify({ private: true, workspaces: ["packages/*"] }), "packages/a/package.json": JSON.stringify({ name: "a", scripts: { test: "jest" } }), "api/go.mod": "module x", "svc/go.mod": "module y" };
    const core = commandFor(files, "package.json").join(" ");
    assert.notEqual(core, NO_TEST_COMMAND);
    assert.match(core, /packages\/a/);
    assert.match(core, /cd api && go vet \.\/\.\.\. && go test \.\/\.\.\. && cd \.\. && /, "the next one starts in the root again");
  });
  it("a wrapper is written the same on every system, and runs on this one", async () => {
    const files = { "pom.xml": "<project/>", mvnw: "#!/bin/sh\necho sarmalayici\n", "mvnw.cmd": "@echo sarmalayici\r\n" };
    assert.deepEqual(commandFor(files, "src/A.java"), ["./mvnw -B test"]);
    const dir = temp(files);
    fs.chmodSync(path.join(dir, "mvnw"), 0o755);
    try {
      for (const c of ["./mvnw -B test", "mvnw -B test"]) assert.match((await runShellCommand(c, dir, { echo: false })).output, /sarmalayici/, c);
    } finally {
      drop(dir);
    }
  });
  it("runs in the folder of the part it belongs to, beside a JavaScript root", () => {
    const files = { "package.json": JSON.stringify({ scripts: { test: "jest" } }), "api/go.mod": "module x", "ai kit/requirements.txt": "pytest\n" };
    assert.deepEqual(commandFor(files, "api/a.go"), ["cd api && go vet ./... && go test ./..."]);
    assert.deepEqual(commandFor(files, "ai kit/a.py"), ['cd "ai kit" && pytest']);
    assert.deepEqual([...commandFor({ "package.json": files["package.json"], "requirements.txt": "pytest" }, "x.py")], ["pytest"]);
  });
  it("a folder whose name a shell would act on gets no command", { skip: process.platform === "win32" }, () => {
    const dir = temp({ "package.json": "{}", "$(touch x)/go.mod": "module x", "a`b/requirements.txt": "pytest" });
    try {
      assert.ok(!JSON.stringify(detectProjectLanes(dir)).includes("touch"));
      assert.ok(!JSON.stringify(detectProjectLanes(dir)).includes("a`b"));
    } finally {
      drop(dir);
    }
  });
  it("a branch name that git would read as an option is refused", () => {
    const parse = (defaultBranch: string) => AgentBrainConfigSchema.safeParse({ projectId: "p", workerUrl: "https://x.test", defaultBranch, lanes: [{ id: "core", paths: ["**"], testCommand: "x" }] }).success;
    for (const ok of ["main", "release/2.0", "ana-dal", "özellik"]) assert.equal(parse(ok), true, ok);
    for (const bad of ["--upload-pack=x", "a b", "a..b", "a:b", ""]) assert.equal(parse(bad), false, bad);
  });
  it("that has no test is said, and does not pass as tested", () => {
    const dir = temp({ "README.md": "", "a.txt": "" });
    try {
      const lanes = detectProjectLanes(dir);
      assert.equal(lanes.find((l) => l.id === "core")!.testCommand, NO_TEST_COMMAND);
      assert.match(checkLaneCommands(dir, lanes).join("\n"), /test komutu bulunamadı/);
      assert.throws(() => execFileSync(NO_TEST_COMMAND, { shell: true as unknown as string, stdio: "pipe" }), /no test command/);
    } finally {
      drop(dir);
    }
  });
  it("quotes a folder name with a space for every package manager", () => {
    for (const pm of ["npm", "pnpm", "yarn", "bun"] as const) assert.match(scriptCommand(pm, "test", "apps/my app"), / "apps\/my app" run test$/);
  });
});

describe("somebody else's project", () => {
  it("setup --deploy never takes a folder that is not Trunkmates", () => {
    const own = temp({ "packages/worker/package.json": JSON.stringify({ name: "@agent-brain/worker" }, null, 2) });
    const theirs = temp({ "wrangler.jsonc": '{ "name": "shop" }', "packages/worker/package.json": '{ "name": "shop-worker" }' });
    try {
      assert.equal(ownRepoDir(theirs, own), own);
      assert.equal(ownRepoDir(own, theirs), own);
      assert.throws(() => ownRepoDir(theirs, theirs), /hiçbir şey yayınlanmadı/);
      assert.ok(fs.existsSync(path.join(ownRepoDir(theirs), "packages", "worker", "wrangler.jsonc")), "the one it was installed from");
    } finally {
      drop(own);
      drop(theirs);
    }
  });
  it("a landing that changes its own test is seen", () => {
    const config = (testCommand: string, more: object = {}) => AgentBrainConfigSchema.parse({ projectId: "p", workerUrl: "https://x.test", lanes: [{ id: "core", paths: ["**"], testCommand, ...more }] });
    const FILE = ".agent-brain.json";
    const old = config("npm run test");
    const seen = (now: typeof old, before: typeof old | null = old, changed = [FILE]) => changedTests((f) => (f === FILE && before ? JSON.stringify(before) : null), now, changed, ["src/a.ts", "docs/x.md"], () => null);
    assert.deepEqual(seen(old), []);
    assert.deepEqual(seen({ ...old, landingTokenTtlSeconds: 300 }), []);
    assert.deepEqual(seen(config("true")), ["şerit core"]);
    assert.deepEqual(seen(config("true"), null), []);
    assert.deepEqual(seen(config("npm run test", { testReport: { format: "junit", path: "r.xml" } })), ["şerit core"]);
    // The command stays, but a file is no longer tested with it.
    const lane = (id: string, paths: string[], testCommand: string) => ({ id, paths, testCommand });
    const two = (a: object, b: object) => AgentBrainConfigSchema.parse({ projectId: "p", workerUrl: "https://x.test", lanes: [a, b] });
    const before = two(lane("web", ["src/**"], "npm run test"), lane("docs", ["docs/**"], "node --version"));
    assert.deepEqual(seen(two(lane("web", ["yok/**"], "npm run test"), lane("docs", ["docs/**", "src/**"], "node --version")), before), ["şerit web"]);
    // The script behind the command, also through another one; other scripts do not matter.
    const pkg = (scripts: object) => JSON.stringify({ scripts });
    const was = { test: "npm run unit", unit: "vitest run", build: "vite build" };
    const script = (now: object) => changedTests((f) => (f === FILE ? JSON.stringify(old) : pkg(was)), old, ["package.json"], [], () => pkg(now));
    assert.deepEqual(script({ ...was, build: "x" }), []);
    assert.deepEqual(script({ ...was, unit: "true" }), ["package.json › unit"]);
    assert.deepEqual(script({ ...was, pretest: "x" }), ["package.json › pretest"]);
  });
  it("also through a second lane, a second lane with the same id, or another package", () => {
    const FILE = ".agent-brain.json";
    const cfg = (...lanes: object[]) => AgentBrainConfigSchema.parse({ projectId: "p", workerUrl: "https://x.test", lanes });
    const report = { format: "junit", path: "r.xml" };
    const seen = (old: object, now: ReturnType<typeof cfg>, changed: string[]) => changedTests((f) => (f === FILE ? JSON.stringify(old) : null), now, changed, ["src/a.ts", "docs/x.md"], () => null);
    // The same command: the lane before it decides how the result is judged.
    const web = { id: "web", paths: ["src/**"], testCommand: "npm test", testReport: report };
    const soft = { id: "first", paths: ["src/**"], testCommand: "npm test", testReport: { ...report, path: "other.xml" } };
    assert.deepEqual(seen(cfg(web), cfg(soft, web), [FILE]), ["şerit web"]);
    // Each file alone keeps its test, but in a later landing of both the added lane comes first and decides.
    const docs = { id: "docs", paths: ["docs/**"], testCommand: "true" };
    const added = { ...soft, paths: ["docs/**"] };
    assert.deepEqual(seen(cfg(web, docs), cfg(web, added, docs), [FILE]), ["şerit web"]);
    assert.deepEqual(seen(cfg(web, docs), cfg(web, { id: "slow", paths: ["docs/**"], testCommand: "npm test", timeoutMinutes: 1 }, docs), [FILE]), ["şerit web"]);
    assert.deepEqual(seen(cfg(web, docs), cfg(web, { ...web, id: "more", paths: ["docs/**"] }, docs), [FILE]), [], "judged the same");
    // Judged in two ways already: the weaker one may not reach more files.
    const two = (paths: string[]) => cfg({ ...web, paths: ["src/**"] }, { ...soft, paths });
    assert.deepEqual(seen(two(["docs/**"]), two(["docs/**"]), [FILE]), []);
    assert.deepEqual(seen(two(["docs/**"]), two(["docs/**", "yeni/**"]), [FILE]), ["şerit first", "şerit web"]);
    const none = { id: "none", paths: ["docs/**"], testCommand: "npm test" };
    assert.deepEqual(seen(cfg(web, none), cfg({ ...web, paths: ["src/**", "yeni/**"] }, none), [FILE]), ["şerit none", "şerit web"], "no rule is one too");
    const third = { ...web, id: "third", paths: ["yok/**"] };
    assert.deepEqual(seen(cfg(web, { ...soft, paths: ["x/**"] }, third), cfg(web, { ...soft, paths: ["x/**"] }, { ...third, testReport: soft.testReport }), [FILE]), ["şerit first", "şerit third", "şerit web"], "which lane has which rule");
    assert.deepEqual(seen(cfg(web, docs), cfg(web, { ...web, id: "short", paths: ["yok/**"], timeoutMinutes: 1 }, docs), [FILE]), ["şerit web"], "only the time differs");
    // Two lanes with one id: both tests run.
    const twice = cfg({ id: "x", paths: ["docs/**"], testCommand: "true" }, { id: "x", paths: ["src/**"], testCommand: "npm test" });
    assert.deepEqual(classifyChangedFiles(twice, ["docs/x.md", "src/a.ts"]).testCommands, ["true", "npm test"]);
    assert.equal(classifyChangedFiles(twice, ["docs/x.md", "src/a.ts"]).effectiveLockKey, "x");

    // The root script did not change, the one it calls in another package did.
    const script = (testCommand: string, root: object, web: object, now: object) => {
      const [r, w] = [JSON.stringify({ scripts: root }), JSON.stringify({ scripts: web })];
      const base: Record<string, string> = { [FILE]: JSON.stringify(cfg({ id: "core", paths: ["**"], testCommand })), "package.json": r, "web/package.json": w };
      return changedTests((f) => base[f] ?? null, cfg({ id: "core", paths: ["**"], testCommand }), ["web/package.json"], ["package.json", "web/package.json"], (f) => (f === "package.json" ? r : JSON.stringify({ scripts: now })));
    };
    const unit = { unit: "vitest run", build: "vite" };
    assert.deepEqual(script("npm run test", { test: "npm --prefix web run unit" }, unit, { ...unit, unit: "true" }), ["web/package.json › unit"]);
    assert.deepEqual(script("npm run test", { test: "npm --prefix web run unit" }, unit, { ...unit, build: "x" }), []);
    for (const command of ["npm t", "npm tst"]) assert.deepEqual(script(command, {}, { test: "jest" }, { test: "true" }), ["web/package.json › test"], command);
    const parts = { "test:unit": "jest", lint: "eslint" };
    for (const command of ["run-p test:*", "concurrently 'npm:test:*'", 'pnpm run "/^test:/"', "run-s test:{unit,e2e}"]) {
      assert.deepEqual(script(command, {}, parts, { ...parts, "test:unit": "true" }), ["web/package.json › test:unit"], command);
      assert.deepEqual(script(command, {}, parts, { ...parts, lint: "true" }), [], command);
    }
    const odd = { "npm:unit": "jest", "a:b": "jest" };
    assert.deepEqual(script("npm run npm:unit", {}, odd, { ...odd, "npm:unit": "true" }), ["web/package.json › npm:unit"]);
    assert.deepEqual(script('pnpm run "/^(x|a:b)$/"', {}, odd, { ...odd, "a:b": "true" }), ["web/package.json › a:b"]);
    assert.deepEqual(script("vitest run --maxWorkers {workers} *", {}, unit, { ...unit, unit: "true" }), [], "a placeholder names no script");
  });
  it("nothing the command starts opens a window of its own on Windows", () => {
    const src = path.join(HERE, "..", "src");
    const open: string[] = [];
    for (const f of fs.readdirSync(src).filter((n) => n.endsWith(".ts") && !n.endsWith(".test.ts") && n !== "trace-script.ts")) {
      const text = fs.readFileSync(path.join(src, f), "utf8");
      for (const m of text.matchAll(/(?<![.\w])(?:spawn|spawnSync|execFile|execFileSync|exec|execSync)\(/g)) {
        let depth = 0;
        let end = m.index + m[0].length - 1;
        do depth += text[end] === "(" ? 1 : text[end] === ")" ? -1 : 0;
        while (depth > 0 && ++end < text.length);
        if (!/noWindow|windowsHide/.test(text.slice(m.index, end))) open.push(`${f}:${text.slice(0, m.index).split("\n").length}`);
      }
    }
    assert.deepEqual(open, []);
  });
  it("a new worktree says what is still missing", () => {
    const dir = temp({ "package.json": "{}", "pnpm-lock.yaml": "", ".gitmodules": "" });
    try {
      assert.match(worktreeSteps(dir).join("\n"), /^pnpm install.*\ngit submodule update/);
      fs.mkdirSync(path.join(dir, "node_modules"));
      assert.equal(worktreeSteps(dir).length, 1);
    } finally {
      drop(dir);
    }
  });
});

describe("setup that is not there", () => {
  it("init without a brain says how to get one and writes nothing; doctor fails on a broken config and names missing files", async () => {
    const dir = temp({ "a.txt": "1" });
    try {
      git(dir, "init", "-q", "-b", "main");
      const init = await cli(["init", "--yes"], dir);
      assert.equal(init.status, 1);
      assert.match(init.out, /kayıtlı bir beyin.*trunkmates setup/s);
      assert.deepEqual(fs.readdirSync(dir).sort(), [".git", "a.txt"]);

      fs.writeFileSync(path.join(dir, ".agent-brain.json"), "{ bozuk");
      assert.match((await cli(["doctor"], dir)).out, /\[FAIL\]\S* \.agent-brain\.json/);
      fs.writeFileSync(path.join(dir, ".agent-brain.json"), JSON.stringify({ projectId: "p", workerUrl: "http://127.0.0.1:9", lanes: [{ id: "core", paths: ["**"], testCommand: "true" }] }));
      fs.mkdirSync(path.join(dir, ".claude"));
      fs.writeFileSync(path.join(dir, ".claude", "settings.json"), "{}");
      fs.writeFileSync(path.join(dir, ".gitignore"), ".claude/\n");
      const said = (await cli(["doctor"], dir)).out;
      assert.match(said, /\.mcp\.json: dosya yok/);
      assert.match(said, /'\.claude\/\*' yapıp altına '!\.claude\/settings\.json'/);
      assert.match(said, /Git origin/);
      const status = await cli(["status"], dir, { BRAIN_API_KEY: "x", AGENT_BRAIN_URL: "http://127.0.0.1:9" });
      assert.match(status.out, /Beyne ulaşılamadı: http:\/\/127\.0\.0\.1:9/);
    } finally {
      drop(dir);
    }
  });
});

describe("the default branch", () => {
  it("is what origin says, else the one that exists; a missing one is a problem, not an empty change list", () => {
    const origin = temp();
    const dir = temp({ "a.txt": "1" });
    try {
      git(origin, "init", "-q", "--bare", "-b", "gelistirme");
      git(dir, "init", "-q", "-b", "master");
      git(dir, "add", ".");
      git(dir, "commit", "-qm", "1");
      assert.equal(detectDefaultBranch(dir), "master");
      assert.match(defaultBranchProblem("main", dir)!, /'main' dalı yok.*--branch master/s);
      assert.equal(defaultBranchProblem("master", dir), null);
      git(dir, "remote", "add", "origin", origin);
      git(dir, "push", "-q", "origin", "HEAD:refs/heads/gelistirme");
      git(dir, "remote", "set-head", "origin", "-a");
      assert.equal(detectDefaultBranch(dir), "gelistirme");
      git(dir, "update-ref", "-d", "refs/remotes/origin/gelistirme");
      assert.equal(defaultBranchProblem("gelistirme", dir), null); // fetched on demand
    } finally {
      drop(origin);
      drop(dir);
    }
  });
});

describe("init in a new repository", () => {
  it("does not join a project of the same name unless told to, says what to commit, and can be taken out again", async () => {
    const server = http.createServer((req, res) => {
      res.setHeader("Content-Type", "application/json");
      if (req.method === "GET" && req.url === "/api/app/config") return void res.end(JSON.stringify({ config: { projectId: "app" } }));
      if (req.method === "PUT") return void res.end(JSON.stringify({ ok: true }));
      res.statusCode = 404;
      res.end("{}");
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const rules = "# Kurallarım\n\nMetnim.\n";
    const settings = { permissions: { deny: ["Bash(x)"] }, hooks: { Stop: [{ hooks: [{ type: "command", command: "node benim.mjs" }] }] } };
    const mcp = { mcpServers: { diger: { type: "http", url: "https://x.test" } } };
    const files = { "package.json": JSON.stringify({ name: "app" }), "CLAUDE.md": rules, ".gitignore": ".claude/\n", ".claude/settings.json": JSON.stringify(settings), ".mcp.json": JSON.stringify(mcp) };
    const dir = temp(files);
    const env = { BRAIN_API_KEY: "abk_test", AGENT_BRAIN_URL: url, AGENT_BRAIN_LANG: "en_US.UTF-8" };
    try {
      git(dir, "init", "-q", "-b", "master");
      const refused = await cli(["init", "--yes", "--skip-migrate"], dir, env);
      assert.equal(refused.status, 1, refused.out);
      assert.match(refused.out, /already has a project named 'app'/);
      assert.equal(fs.existsSync(path.join(dir, ".agent-brain.json")), false);

      const ok = await cli(["init", "--yes", "--skip-migrate", "--project", "app"], dir, env);
      assert.equal(ok.status, 0, ok.out);
      assert.equal((JSON.parse(fs.readFileSync(path.join(dir, ".agent-brain.json"), "utf8")) as { defaultBranch: string }).defaultBranch, "master");
      assert.match(ok.out, /\.agent-brain\.json: not committed/);
      assert.match(ok.out, /\.claude\/settings\.json: .*\.gitignore/);
      assert.doesNotMatch(ok.out, /[çğışöü]/i);
      assert.match(fs.readFileSync(path.join(dir, "CLAUDE.md"), "utf8"), /Trunkmates Shared Protocol/);
      // The block keeps its language on another person's machine.
      await cli(["init", "--yes", "--skip-migrate"], dir, { ...env, AGENT_BRAIN_LANG: "tr" });
      assert.match(fs.readFileSync(path.join(dir, "CLAUDE.md"), "utf8"), /Trunkmates Shared Protocol/);

      const removed = await cli(["init", "--remove"], dir, env);
      assert.equal(removed.status, 0, removed.out);
      assert.equal(fs.readFileSync(path.join(dir, "CLAUDE.md"), "utf8"), rules);
      assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, ".claude/settings.json"), "utf8")), settings);
      assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, ".mcp.json"), "utf8")), mcp);
      assert.equal(fs.existsSync(path.join(dir, ".agent-brain.json")), false);
      assert.deepEqual(fs.readdirSync(path.join(dir, ".claude/hooks")), []);
    } finally {
      server.closeAllConnections();
      server.close();
      drop(dir);
    }
  });
  it("--remove touches nothing outside the repository, whatever the project file names", async () => {
    const outer = temp({ "disari.md": "" });
    const dir = path.join(outer, "depo");
    fs.mkdirSync(dir);
    const block = upsertManagedRuleBlock("");
    try {
      fs.writeFileSync(path.join(outer, "disari.md"), block);
      fs.writeFileSync(path.join(dir, "ic.md"), "kural\n\n" + block);
      fs.writeFileSync(path.join(dir, ".agent-brain.json"), JSON.stringify({ projectId: "p", memoryPolicy: { managedRuleFiles: ["../disari.md", path.join(outer, "disari.md"), "ic.md"] } }));
      const res = await cli(["init", "--remove"], dir);
      assert.equal(res.status, 0, res.out);
      assert.equal(fs.readFileSync(path.join(outer, "disari.md"), "utf8"), block);
      assert.equal(fs.readFileSync(path.join(dir, "ic.md"), "utf8").trim(), "kural");
    } finally {
      drop(outer);
    }
  });
  it("an unknown command fails and names the real ones", async () => {
    const dir = temp();
    try {
      const res = await cli(["lnad"], dir);
      assert.equal(res.status, 1);
      assert.match(res.out, /'lnad'.*land/s);
    } finally {
      drop(dir);
    }
  });
});

describe("small things of a first installation", () => {
  it("the worker configuration without R2 is the same file without that block", () => {
    const strip = (t: string) => JSON.parse(t.replace(/^\s*\/\/.*$/gm, "").replace(/,(\s*[}\]])/g, "$1")) as Record<string, unknown>;
    const text = fs.readFileSync(path.resolve(HERE, "../../worker/wrangler.jsonc"), "utf8");
    const { r2_buckets, ...rest } = strip(text);
    assert.ok(r2_buckets);
    assert.deepEqual(strip(withoutR2(text)), rest);
    assert.equal(withoutR2(withoutR2(text)), withoutR2(text));
  });
  it("the language is the user's", () => {
    assert.equal(userLang({}, "tr-TR"), "tr");
    assert.equal(userLang({}, "de-DE"), "en");
    assert.equal(userLang({ LANG: "C.UTF-8" }, "tr-TR"), "tr");
    assert.equal(userLang({ LANG: "tr_TR.UTF-8" }, "en-US"), "tr");
    assert.equal(userLang({ AGENT_BRAIN_LANG: "en", LANG: "tr_TR" }, "tr-TR"), "en");
  });
});
