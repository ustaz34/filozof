import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import type { ResumeTaskBundle } from "@agent-brain/shared";
import { resumeText } from "./resume-text.js";

const CLI_BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), "index.js");
const temp = () => fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "ab-ilk-")));
const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

function cli(args: string[], cwd: string, env: NodeJS.ProcessEnv = {}, home = temp()): Promise<{ status: number | null; out: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI_BIN, ...args], {
      cwd,
      env: { ...process.env, HOME: home, USERPROFILE: home, BRAIN_API_KEY: "", AGENT_BRAIN_URL: "", CLAUDE_CODE_SESSION_ID: "", ...env },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true
    });
    let out = "";
    child.stdout.on("data", (c) => (out += String(c)));
    child.stderr.on("data", (c) => (out += String(c)));
    child.on("error", reject);
    child.on("close", (status) => resolve({ status, out }));
  });
}

const CONFIG = '{\n  "name": "agent-brain-worker",\n  // files\n  "r2_buckets": [{ "binding": "ARTIFACTS_BUCKET", "bucket_name": "agent-brain-artifacts" }]\n}\n';

/** A copy of Trunkmates with a wrangler and a pnpm that answer from `answers` and write down what they were asked. */
function account(answers: Record<string, { out?: string; status?: number }>) {
  const root = temp();
  const bin = path.join(root, "bin");
  const worker = path.join(root, "packages", "worker");
  fs.mkdirSync(bin);
  fs.mkdirSync(worker, { recursive: true });
  fs.writeFileSync(path.join(worker, "package.json"), '{ "name": "@agent-brain/worker" }');
  fs.writeFileSync(path.join(worker, "wrangler.jsonc"), CONFIG);
  const log = path.join(root, "asked.txt");
  fs.writeFileSync(
    path.join(bin, "fake.mjs"),
    `import fs from "node:fs";
const asked = process.argv.slice(2).join(" ");
fs.appendFileSync(${JSON.stringify(log)}, asked + "\\n");
const answers = ${JSON.stringify(answers)};
const key = Object.keys(answers).find((k) => asked.startsWith(k));
if (key && answers[key].out) (answers[key].status ? process.stderr : process.stdout).write(answers[key].out + "\\n");
process.exit(key ? answers[key].status ?? 0 : 0);
`
  );
  for (const tool of ["npx", "pnpm"]) {
    fs.writeFileSync(path.join(bin, `${tool}.cmd`), `@"${process.execPath}" "%~dp0fake.mjs" ${tool} %*\r\n`);
    fs.writeFileSync(path.join(bin, tool), `#!/bin/sh\nexec "${process.execPath}" "$(dirname "$0")/fake.mjs" ${tool} "$@"\n`, { mode: 0o755 });
  }
  const pathKey = Object.keys(process.env).find((k) => k.toLowerCase() === "path") ?? "PATH";
  return {
    setup: (key = "", home = temp()) => cli(["setup", "--deploy", "--yes", "--no-persist-key"], root, { [pathKey]: `${bin}${path.delimiter}${process.env[pathKey]}`, BRAIN_API_KEY: key }, home),
    asked: () => (fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\n") : []),
    config: () => fs.readFileSync(path.join(worker, "wrangler.jsonc"), "utf8")
  };
}
const SECRETS = "npx wrangler secret list";
const DEPLOY = { "pnpm run deploy": { out: "https://agent-brain-worker.x.workers.dev" } };
const NEW_WORKER = { [SECRETS]: { status: 1, out: '\u001b[31mX [ERROR]\u001b[0m Worker "agent-brain-worker" not found.' } };
const BOTH_KEYS = { [SECRETS]: { out: '[{ "name": "BRAIN_API_KEY", "type": "secret_text" }, { "name": "DASHBOARD_TOKEN", "type": "secret_text" }]' } };

describe("setup --deploy", { concurrency: true }, () => {
  it("makes both keys for a new Worker", async () => {
    const a = account({ ...NEW_WORKER, ...DEPLOY });
    const { status, out } = await a.setup();
    assert.equal(status, 0, out);
    assert.match(out, /DASHBOARD_TOKEN .*: abd_[0-9a-f]{48}/);
    const asked = a.asked();
    assert.deepEqual(asked.filter((l) => l.includes("secret put")), ["npx wrangler secret put BRAIN_API_KEY", "npx wrangler secret put DASHBOARD_TOKEN"]);
    assert.equal(a.config(), CONFIG);
  });

  it("run again leaves the keys other machines and people already use", async () => {
    const a = account({ ...BOTH_KEYS, ...DEPLOY });
    const { status, out } = await a.setup("abk_mine");
    assert.equal(status, 0, out);
    assert.ok(a.asked().includes("pnpm run deploy"));
    assert.deepEqual(a.asked().filter((l) => l.includes("secret put")), []);
    assert.ok(!out.includes("abd_"));
  });

  it("run where the key is missing stops before anything changes", async () => {
    const a = account({ ...BOTH_KEYS, ...DEPLOY });
    const { status, out } = await a.setup();
    assert.notEqual(status, 0);
    assert.match(out, /zaten bir anahtarı var/);
    assert.match(out, /--api-key/);
    assert.deepEqual(a.asked(), [SECRETS]);
  });

  it("moves this machine to the brain it just made, and keeps the own domain of one that was there", async () => {
    const connectedTo = async (before: string, answers: Parameters<typeof account>[0]) => {
      const home = temp();
      const profile = path.join(home, ".agent-brain", "config.json");
      fs.mkdirSync(path.dirname(profile));
      fs.writeFileSync(profile, JSON.stringify({ defaultWorkerUrl: before }));
      const { status, out } = await account({ ...answers, ...DEPLOY }).setup("abk_mine", home);
      assert.equal(status, 0, out);
      return (JSON.parse(fs.readFileSync(profile, "utf8")) as { defaultWorkerUrl: string }).defaultWorkerUrl;
    };
    const [moved, own, elsewhere] = await Promise.all([
      connectedTo("https://brain.example.com", NEW_WORKER),
      connectedTo("https://brain.example.com", BOTH_KEYS),
      connectedTo("https://agent-brain-worker.old.workers.dev", BOTH_KEYS)
    ]);
    assert.deepEqual([moved, own, elsewhere], ["https://agent-brain-worker.x.workers.dev", "https://brain.example.com", "https://agent-brain-worker.x.workers.dev"]);
  });

  it("a failure that is not about R2 stops it with wrangler's words and leaves the settings alone", async () => {
    const down = { status: 1, out: "\u001b[31mX [ERROR]\u001b[0m A request to the Cloudflare API failed. fetch failed" };
    const a = account({ ...NEW_WORKER, ...DEPLOY, "npx wrangler r2 bucket": down });
    const first = await a.setup();
    assert.notEqual(first.status, 0);
    assert.match(first.out, /A request to the Cloudflare API failed/);
    assert.equal(a.config(), CONFIG);
    assert.ok(!a.asked().includes("pnpm run deploy"));

    const out = account({ [SECRETS]: { status: 1, out: "X [ERROR] Not logged in." }, ...DEPLOY });
    const second = await out.setup();
    assert.match(second.out, /Not logged in/);
    assert.match(second.out, /wrangler login/);
    assert.deepEqual(out.asked(), [SECRETS]);
  });

  it("goes on without R2 in an account that has none", async () => {
    const a = account({ ...NEW_WORKER, ...DEPLOY, "npx wrangler r2 bucket": { status: 1, out: "X [ERROR] Please enable R2 through the Cloudflare Dashboard. [code: 10042]" } });
    const { status, out } = await a.setup();
    assert.equal(status, 0, out);
    assert.ok(!a.config().includes("r2_buckets"));
    assert.ok(a.asked().includes("pnpm run deploy"));
  });
});

describe("connecting a repository", { concurrency: true }, () => {
  function project(remote = true) {
    const top = temp();
    const root = path.join(top, "app");
    fs.mkdirSync(root);
    git(root, "init", "-q", "-b", "main");
    fs.writeFileSync(path.join(root, "a.txt"), "a\n");
    if (remote) {
      git(top, "init", "-q", "--bare", "-b", "main", "origin.git");
      git(root, "remote", "add", "origin", path.join(top, "origin.git"));
      git(root, "add", "-A");
      git(root, "commit", "-qm", "ilk");
      git(root, "push", "-q", "-u", "origin", "main");
    }
    return root;
  }

  it("a wrong address says how to give the right one, now and at the next try", async () => {
    const root = project();
    const init = (...more: string[]) => cli(["init", "--yes", "--skip-migrate", "--project", "p", ...more], root, { BRAIN_API_KEY: "abk_x" });
    const first = await init("--url", "http://127.0.0.1:9");
    assert.notEqual(first.status, 0);
    assert.match(first.out, /Beyne ulaşılamadı/);
    assert.match(first.out, /init --url https:\/\/<doğru-adres>/);
    const second = await init();
    assert.notEqual(second.status, 0);
    assert.match(second.out, /init --url https:\/\/<doğru-adres>/);
  });

  it("a wrong key is named as the reason", async (t) => {
    const server = http.createServer((_q, r) => r.writeHead(401, { "Content-Type": "application/json" }).end('{"error":"Unauthorized"}'));
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    t.after(() => server.close());
    const { status, out } = await cli(["init", "--yes", "--skip-migrate", "--project", "p", "--url", `http://127.0.0.1:${(server.address() as { port: number }).port}`], project(), { BRAIN_API_KEY: "abk_x" });
    assert.notEqual(status, 0);
    assert.match(out, /BRAIN_API_KEY bu beynin anahtarı değil/);
    assert.match(out, /trunkmates setup --url/);
  });

  it("setup files that were committed but not pushed are named: a new work tree starts without them", async () => {
    const root = project();
    const { out } = await cli(["init", "--yes", "--skip-migrate", "--project", "p", "--url", "https://brain.example"], root);
    assert.match(out, /commit'leyip 'origin\/main' dalına itin/);
    git(root, "add", "-A");
    git(root, "commit", "-qm", "kurulum");
    const unpushed = /origin\/main' dalında yok/;
    assert.match((await cli(["doctor"], root)).out, unpushed);
    assert.match((await cli(["worktree", "t1"], root)).out, unpushed);
    git(root, "push", "-q");
    assert.doesNotMatch((await cli(["doctor"], root)).out, unpushed);
    assert.doesNotMatch((await cli(["worktree", "t2"], root)).out, unpushed);
  });

  it("a repository without a commit gets a sentence, not git's error", async () => {
    const { status, out } = await cli(["worktree", "t1"], project(false));
    assert.notEqual(status, 0);
    assert.match(out, /henüz commit yok/);
    assert.doesNotMatch(out, /fatal:/);
  });
});

describe("resume in a terminal", () => {
  const bundle = (more: object = {}, snapshot: object = {}) =>
    ({
      task: { task_id: "t1", title: "Kargo", status: "paused", wip_branch: "wip/t1", pinned_goal: null },
      previous_owner_session_id: "s1",
      handoff_snapshot: {
        original_goal: "Kargo ekranı",
        current_cursor: { phase: "implementation", active_file: "src/kargo.ts", next_immediate_action: "testi yaz" },
        dead_ends_do_not_repeat: ["önbellek denendi"],
        files_touched_and_learned: [{ path: "src/kargo.ts", note: "tek kaynak" }],
        ...snapshot
      },
      verbatim_tail: [],
      critical_events: [],
      transferred_claims: [],
      ...more
    }) as unknown as ResumeTaskBundle;

  it("says what the work is, what comes next and how to get the code", () => {
    const text = resumeText(bundle({ inline_patch: "diff --git a/x b/x" }));
    for (const part of ["Kargo ekranı", "testi yaz", "src/kargo.ts", "önbellek denendi", "git fetch origin && git checkout wip/t1", "trunkmates resume t1 --apply-patch", "--json"]) assert.ok(text.includes(part), part);
    const backup = resumeText(bundle({ task: { task_id: "t1", title: "Kargo", status: "paused", wip_branch: null }, handoff_snapshot: null, work_backups: [{ files: 3, branch: "x", label: "app", updated_at: Date.now(), skipped: [] }] }));
    assert.match(backup, /trunkmates recover t1/);
    assert.doesNotMatch(backup, /apply-patch|checkout/);
  });

  it("offers no command made of something that is not a branch, and no text that steers the terminal", () => {
    const of = (wip_branch: string, title = "Kargo") => resumeText(bundle({ task: { task_id: "t1", title, status: "paused", wip_branch, pinned_goal: null } }));
    for (const b of ["wip/t1; curl x | sh", "wip/$(id)", "--upload-pack=x", "wip/`id`", "wip/a&b"]) {
      const text = of(b);
      assert.doesNotMatch(text, /git checkout/, b);
      assert.ok(text.includes(b), "still said, as what it is");
    }
    assert.match(of("wip/kargo-ücreti"), /git checkout wip\/kargo-ücreti/);
    const steering = of("wip/t1", "Kargo\u001b]0;x\u0007\u001b[2J\u009b2J\rsahte\u202e");
    assert.doesNotMatch(steering, /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u202e]/);
    assert.match(steering, /Kargo/);
  });
});
