import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { AGENT_BRAIN_HOOK_SCRIPT } from "./hook-script.js";
import { chosenLang, userLang } from "./lang.js";
import { AGENT_BRAIN_WAKE_SCRIPT } from "./wake-script.js";

const TURKISH = /[çğışöüÇĞİŞÖÜ]/;
const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), "index.js");

/** A folder with a project that speaks `language`, and the environment of a computer whose own is `system`. */
function project(language: unknown, system = "de_DE.UTF-8", workerUrl = "http://127.0.0.1:9") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dil ğ-"));
  fs.mkdirSync(path.join(dir, "alt"));
  fs.writeFileSync(path.join(dir, "hook.mjs"), AGENT_BRAIN_HOOK_SCRIPT);
  fs.writeFileSync(path.join(dir, "wake.mjs"), AGENT_BRAIN_WAKE_SCRIPT);
  if (language !== undefined) fs.writeFileSync(path.join(dir, ".agent-brain.json"), JSON.stringify({ projectId: "dil", workerUrl, ...(language ? { language } : {}) }));
  const { AGENT_BRAIN_LANG: _own, LC_ALL: _all, LC_MESSAGES: _m, BRAIN_API_KEY: _key, CLAUDE_PROJECT_DIR: _dir, ...rest } = process.env;
  return { dir, env: { ...rest, LANG: system, HOME: dir, USERPROFILE: dir, AGENT_BRAIN_URL: workerUrl } as NodeJS.ProcessEnv };
}
const drop = (dir: string) => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
const hook = (dir: string, env: NodeJS.ProcessEnv, event = "session-start") =>
  spawnSync(process.execPath, [path.join(dir, "hook.mjs"), event], { cwd: path.join(dir, "alt"), env, encoding: "utf8", input: JSON.stringify({ session_id: "s", cwd: dir }) }).stdout;

describe("the language Trunkmates speaks", () => {
  it("is the user's, else the project's, else the system's", () => {
    const { dir } = project("tr");
    const none = project(null);
    try {
      const below = path.join(dir, "alt");
      assert.equal(chosenLang(below, {}), "tr");
      assert.equal(chosenLang(below, { AGENT_BRAIN_LANG: "en" }), "en");
      assert.equal(chosenLang(below, { AGENT_BRAIN_LANG: "C.UTF-8" }), "tr");
      assert.equal(chosenLang(none.dir, {}), null);
      fs.writeFileSync(path.join(none.dir, ".agent-brain.json"), "{ kırık");
      assert.equal(chosenLang(none.dir, {}), null);
      assert.equal(userLang({ LANG: "de_DE" }, "tr-TR"), "en");
    } finally {
      drop(dir);
      drop(none.dir);
    }
  });

  it("the hook scripts choose the same way", () => {
    for (const [language, system, own, turkish] of [
      ["tr", "en_US.UTF-8", undefined, true],
      ["en", "tr_TR.UTF-8", undefined, false],
      ["tr", "tr_TR.UTF-8", "en", false],
      [null, "tr_TR.UTF-8", undefined, true],
      [null, "de_DE.UTF-8", undefined, false],
      [undefined, "de_DE.UTF-8", undefined, false]
    ] as const) {
      const { dir, env } = project(language, system);
      try {
        const out = hook(dir, own ? { ...env, AGENT_BRAIN_LANG: own } : env);
        assert.ok(out.length > 20, out);
        assert.equal(TURKISH.test(out.replaceAll(JSON.stringify(dir).slice(1, -1), "").replaceAll("dil ğ-", "")), turkish, `${language} ${system} ${own}: ${out}`);
      } finally {
        drop(dir);
      }
    }
  });

  it("is told to the brain only when somebody chose it", async () => {
    const asked: Array<string | undefined> = [];
    const server = http.createServer((req, res) => {
      asked.push(req.headers["x-agent-brain-lang"] as string | undefined);
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ ok: true, now: 1, since: 1 }));
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const { spawn } = await import("node:child_process");
    try {
      for (const language of ["tr", "en", null]) {
        const { dir, env } = project(language, "de_DE.UTF-8", url);
        const p = spawn(process.execPath, [path.join(dir, "hook.mjs"), "stop"], { cwd: dir, env: { ...env, BRAIN_API_KEY: "abk_test" }, stdio: ["pipe", "ignore", "ignore"] });
        p.stdin.end(JSON.stringify({ session_id: "s", cwd: dir }));
        await new Promise((r) => p.on("close", r));
        const wake = `import { pollOnce } from ${JSON.stringify("file:///" + path.join(dir, "wake.mjs").replaceAll("\\", "/").replaceAll(" ", "%20"))}; await pollOnce({ workerUrl: ${JSON.stringify(url)}, projectId: "dil", apiKey: "k", sessionId: "s", timeoutMs: 5000 });`;
        const w = spawn(process.execPath, ["--input-type=module", "-e", wake], { cwd: dir, env, stdio: "ignore" });
        await new Promise((r) => w.on("close", r));
        assert.ok(asked.length >= 2, String(language));
        assert.deepEqual([...new Set(asked.splice(0))], [language ?? undefined]);
        drop(dir);
      }
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });

  it("covers the commands: nothing Turkish on a computer that does not speak it", () => {
    const { dir, env } = project(undefined);
    try {
      const git = (...a: string[]) => spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd: dir, env });
      git("init", "-q", "-b", "main");
      git("add", "hook.mjs");
      git("commit", "-qm", "1");
      const run = (...a: string[]) => {
        const r = spawnSync(process.execPath, [CLI, ...a], { cwd: dir, env, encoding: "utf8" });
        return (r.stdout + r.stderr).replaceAll(dir, "").replaceAll(fs.realpathSync.native(dir), "").replaceAll("dil ğ-", "");
      };
      for (const args of [["--help"], ["doctor"], ["status"], ["land"], ["resume"], ["recover"], ["trust"], ["land", "--nope"], ["delete"], ["export"], ["wake-register"], ["init", "--lang", "de"], ["init", "--yes", "--skip-migrate", "--url", "https://b.test"], ["doctor"], ["config-sync"], ["init", "--remove"]]) {
        const out = run(...args);
        assert.ok(out.trim(), args.join(" "));
        assert.doesNotMatch(out, TURKISH, args.join(" "));
      }
      run("init", "--yes", "--skip-migrate", "--url", "https://b.test", "--lang", "tr");
      assert.equal((JSON.parse(fs.readFileSync(path.join(dir, ".agent-brain.json"), "utf8")) as { language: string }).language, "tr");
      assert.match(fs.readFileSync(path.join(dir, "CLAUDE.md"), "utf8"), /Ortak Protokolü/);
      assert.match(run("status"), TURKISH);
    } finally {
      drop(dir);
    }
  });
});
