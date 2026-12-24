import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { describe, it } from "node:test";
import { AGENT_BRAIN_HOOK_SCRIPT } from "./hook-script.js";
import { captureUnpushed, recoverWork, runWorkBackup, workDir } from "./work-backup.js";
import { git, note, repo, type Sent, tmp, write } from "./work-backup.world.js";

describe("backup of work that is not on origin", () => {
  it("sends commits and uncommitted files once, and says when origin has everything", async () => {
    const { root } = repo();
    const home = tmp("home");
    const file = note(home, "s1", root);
    const sent: Sent[] = [];
    const run = () => runWorkBackup({ saveWorkBackup: async (b) => (sent.push(b), { ok: true, task_id: "t" }) }, { defaultBranch: "main" }, "s1", root, home);
    git(root, "checkout", "-qb", "iş");
    write(root, "a.txt", "iki\n");
    git(root, "commit", "-qam", "yerel");
    write(root, "ş/yeni.txt", "çalışma\n");
    write(root, ".env", "X=1\n");
    const loose = () => git(root, "count-objects");
    const before = loose();
    await run();
    await run();
    assert.equal(sent.length, 1, "the same work is not sent again");
    assert.equal(loose(), before, "nothing is left behind in the repository");
    assert.equal(sent[0]!.branch, "iş");
    assert.equal(sent[0]!.base_sha, git(root, "rev-parse", "origin/main"));
    assert.equal(sent[0]!.files, 2);
    assert.ok(!JSON.stringify(sent).includes(root.replaceAll("\\", "\\\\")) && !JSON.stringify(sent).includes(".env"));
    git(root, "add", "-A");
    git(root, "commit", "-qm", "iki");
    git(root, "push", "-q", "origin", "HEAD:refs/heads/x");
    await run();
    assert.equal(sent.at(-1)!.patch_text, "");
    assert.equal(sent.length, 2);
    assert.ok(!fs.existsSync(file), "nothing left to look after");
  });

  it("leaves out a file with a key in it, and names it", () => {
    const { root } = repo();
    write(root, "ok.ts", "export const a = 1;\n");
    write(root, "gizli.ts", `const k = "${["ghp", "a1B2".repeat(9)].join("_")}";\n`);
    const { captured } = captureUnpushed(root, "main");
    assert.deepEqual(captured.files, ["ok.ts"]);
    assert.match(captured.skipped[0]!.reason, /anahtara benziyor/);
    assert.ok(!captured.patch.includes("ghp_"));
  });

  it("nobody was asked: a key in a line it only passes by or takes out, or a list of people, stays here too", () => {
    const { root } = repo();
    const key = ["ghp", "a1B2".repeat(9)].join("_");
    const people = (n: number) => Array.from({ length: n }, (_, i) => `Kişi ${i};0532 111 ${String(i).padStart(2, "0")} 33`).join("\n");
    write(root, "eski.ts", `const k = "${key}";\nexport const a = 1;\n`);
    write(root, "yakin.ts", `const k = "${key}";\nexport const a = 1;\n`);
    git(root, "add", "-A");
    git(root, "commit", "-qm", "önceden sızmış");
    git(root, "push", "-q");
    write(root, "eski.ts", "export const a = 1;\n");
    write(root, "yakin.ts", `const k = "${key}";\nexport const a = 2;\n`);
    write(root, "musteriler.csv", people(20));
    write(root, "iletisim.ts", `export const TEL = "0532 111 22 33";\n`);
    const { captured } = captureUnpushed(root, "main");
    assert.deepEqual(captured.files, ["iletisim.ts"], "one phone number is not a list of people");
    assert.ok(!captured.patch.includes(key));
    assert.match(captured.skipped.find((s) => s.path === "musteriler.csv")!.reason, /kişisel veri/);
  });

  it("finishes what another session of the project could not send, under its name", async () => {
    const { root } = repo();
    const home = tmp("home");
    write(root, "b.txt", "b\n");
    const long = Date.now() - 20 * 60_000;
    const put = (session: string, more: object = {}, at = long) => {
      const file = note(home, session, root, at);
      fs.writeFileSync(file, JSON.stringify({ root, session, project: "p", dirty_at: at, ...more }));
      return file;
    };
    const left = put("s1");
    put("yaşıyor", {}, Date.now());
    put("gönderilmiş", { places: { x: { digest: "d", branch: "main", out: [], head: "", dirty: true, at: Date.now() } } });
    put("başka-proje", { project: "q" });
    note(home, "eski-kanca", root, long);
    const sent: Sent[] = [];
    const run = (ok = true) => runWorkBackup({ saveWorkBackup: async (b) => (ok ? (sent.push(b), { ok: true, task_id: "t" }) : Promise.reject(new Error("yok"))) }, { defaultBranch: "main", projectId: "p" }, "s2", root, home);
    await assert.rejects(run(false), /yok/);
    await run();
    assert.deepEqual(sent.map((s) => [s.session_id, s.files]), [["s1", 1]]);
    assert.ok(JSON.parse(fs.readFileSync(left, "utf8")).places, "and it is noted as sent");
    await run();
    assert.equal(sent.length, 1);
  });

  it("carries a small change in a large file, and leaves large files out only when all of it is too much", () => {
    const { root } = repo();
    const lines = Array.from({ length: 60_000 }, (_, i) => `satır ${i} ${"x".repeat(40)}`);
    write(root, "big.txt", lines.join("\n"));
    git(root, "add", "-A");
    git(root, "commit", "-qm", "big");
    git(root, "push", "-q");
    write(root, "big.txt", lines.map((l, i) => (i === 5 ? "değişti" : l)).join("\n"));
    write(root, "small.txt", "s\n");
    assert.deepEqual(captureUnpushed(root, "main").captured.files, ["big.txt", "small.txt"]);
    // No byte is a letter: random text looks like a key now and then, and then only that file stays out.
    fs.writeFileSync(path.join(root, "dump.bin"), Buffer.concat([Buffer.from([0]), crypto.randomBytes(5 * 1024 * 1024).map((b) => b | 0x80)]));
    const { captured } = captureUnpushed(root, "main");
    assert.deepEqual(captured.files, ["small.txt"]);
    assert.deepEqual(captured.skipped.map((s) => s.path), ["big.txt", "dump.bin"]);
  });

  it("sends nothing when a file with a key cannot be told apart, and nothing of another repository", async () => {
    const { root } = repo();
    write(root, process.platform === "win32" ? "tab ş.ts" : "a\tb.ts", `const k = "${["ghp", "a1B2".repeat(9)].join("_")}";\n`);
    let sentText = "";
    try {
      sentText = captureUnpushed(root, "main").captured.patch;
    } catch (err) {
      assert.match(String(err), /ayrılamadı|başarısız|invalid/i);
    }
    assert.ok(!sentText.includes("ghp_"));
    write(root, ".gitattributes", "*.pem binary\n");
    write(root, "k.pem", `${["ghp", "a1B2".repeat(9)].join("_")}\n`);
    const again = captureUnpushed(root, "main").captured;
    assert.ok(again.skipped.some((s) => s.path === "k.pem") && !again.files.includes("k.pem"), "a text file that git calls binary");
    const other = repo().root;
    write(other, "x.txt", "başka proje\n");
    const home = tmp("home");
    const file = note(home, "s", other);
    await runWorkBackup({ saveWorkBackup: async () => assert.fail("sent") }, { defaultBranch: "main" }, "s", root, home);
    assert.ok(!fs.existsSync(file));
  });

  it("a run that is still at it is not disturbed, one that died is replaced", async () => {
    const { root } = repo();
    const home = tmp("home");
    note(home, "s", root);
    write(root, "b.txt", "b\n");
    const lock = path.join(workDir("s", home), "lock");
    fs.writeFileSync(lock, "other");
    let n = 0;
    const run = () => runWorkBackup({ saveWorkBackup: async () => (n++, { ok: true, task_id: "t" }) }, { defaultBranch: "main" }, "s", root, home);
    await run();
    assert.equal(n, 0);
    assert.equal(fs.readFileSync(lock, "utf8"), "other");
    const old = new Date(Date.now() - 6 * 60_000);
    fs.utimesSync(lock, old, old);
    await run();
    assert.equal(n, 1);
    assert.ok(!fs.existsSync(lock));
  });

  it("keeps the note when the brain is away or the work changed meanwhile", async () => {
    const { root } = repo();
    const home = tmp("home");
    const file = note(home, "s", root);
    write(root, "b.txt", "b\n");
    const cfg = { defaultBranch: "main" };
    await assert.rejects(runWorkBackup({ saveWorkBackup: async () => Promise.reject(new Error("yok")) }, cfg, "s", root, home), /yok/);
    assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).places, undefined);
    fs.rmSync(path.join(root, "b.txt"));
    fs.writeFileSync(file, JSON.stringify({ root, dirty_at: 1, sent: "eski" }));
    await runWorkBackup({ saveWorkBackup: async () => (fs.writeFileSync(file, JSON.stringify({ root, dirty_at: 2 })), { ok: true, task_id: "t" }) }, cfg, "s", root, home);
    assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).dirty_at, 2);
  });

  it("recover opens it in its own work tree, whatever the current one looks like", async () => {
    const { root } = repo();
    write(root, "a.txt", "yarım iş\n");
    write(root, "yeni.bin", "\0\x01");
    const { base, captured } = captureUnpushed(root, "main");
    write(root, "a.txt", "başka iş\n");
    const client = {
      resumeTask: async () => ({ work_backups: [{ place: "0123456789abcdef", label: "app", branch: "main", base_sha: base, files: 2, skipped: [], raw_bytes: 1, updated_at: 0 }] }) as never,
      getHandoffPatchChunk: async (_t: string, _o: number, _l?: number, place?: string) => {
        assert.equal(place, "0123456789abcdef");
        return { ok: true, offset: 0, next_offset: null, chunk: captured.patch, sha256: crypto.createHash("sha256").update(captured.patch).digest("hex"), total_bytes: Buffer.byteLength(captured.patch) };
      }
    };
    await recoverWork(client, root, "t");
    const dir = path.join(path.dirname(root), "app-worktrees", "recover-01234567-19700101000000");
    assert.equal(fs.readFileSync(path.join(dir, "a.txt"), "utf8"), "yarım iş\n");
    assert.ok(fs.existsSync(path.join(dir, "yeni.bin")));
    assert.equal(fs.readFileSync(path.join(root, "a.txt"), "utf8"), "başka iş\n");
    await assert.rejects(recoverWork(client, root, "t"), /zaten açılmış/);
  });
});

it("the hook notes changed work trees and starts the backup when the turn ends", async (t) => {
  const { root } = repo();
  const home = tmp("home");
  const server = http.createServer((_q, r) => r.end("{}"));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  write(root, ".agent-brain.json", JSON.stringify({ projectId: "p", workerUrl: url }));
  const ran = path.join(home, "ran.txt");
  const cli = path.join(home, "cli.js");
  fs.writeFileSync(cli, `require("fs").appendFileSync(${JSON.stringify(ran)}, process.argv.slice(2).join(" ") + " " + process.env.AGENT_BRAIN_SESSION_ID + "\\n")`);
  const hook = path.join(home, "hook.mjs");
  fs.writeFileSync(hook, AGENT_BRAIN_HOOK_SCRIPT);
  const step = async (event: string, input: object, extra: NodeJS.ProcessEnv = {}) => {
    const child = spawn(process.execPath, [hook, event], {
      cwd: root,
      env: { ...process.env, HOME: home, USERPROFILE: home, CLAUDE_PROJECT_DIR: root, AGENT_BRAIN_URL: url, BRAIN_API_KEY: "k", AGENT_BRAIN_CLI: cli, AGENT_BRAIN_WORK_BACKUP: "1", ...extra },
      stdio: ["pipe", "ignore", "ignore"]
    });
    child.stdin.end(JSON.stringify({ session_id: "s9", cwd: root, ...input }));
    await new Promise((r) => child.on("close", r));
  };
  const runs = async (tries = 30) => {
    for (let i = 0; i < tries && !fs.existsSync(ran); i++) await new Promise((r) => setTimeout(r, 100));
    return fs.existsSync(ran) ? fs.readFileSync(ran, "utf8").trim().split("\n") : [];
  };
  const edit = { tool_name: "Edit", tool_input: { file_path: path.join(root, "a.txt") } };
  await step("stop", {});
  await step("post-tool", edit, { AGENT_BRAIN_WORK_BACKUP: "0" });
  await step("stop", {});
  const elsewhere = repo().root;
  await step("post-tool", { cwd: elsewhere, tool_name: "Edit", tool_input: { file_path: path.join(elsewhere, "a.txt") } });
  assert.ok(!fs.existsSync(workDir("s9", home)), "nothing changed, switched off, or another repository");
  await step("post-tool", edit);
  assert.ok(!fs.existsSync(ran), "a short turn waits for its end");
  const old = new Date(Date.now() - 11 * 60_000);
  fs.utimesSync(path.join(workDir("s9", home), "started"), old, old);
  await step("post-tool", edit);
  assert.deepEqual(await runs(), ["backup-work s9"]);
  fs.rmSync(ran);
  await step("stop-failure", { error: "rate_limit" });
  assert.deepEqual(await runs(), ["backup-work s9"]);
  const noted = fs.readdirSync(workDir("s9", home)).filter((n) => n.endsWith(".json"));
  assert.equal(noted.length, 1);
  const kept = path.join(workDir("s9", home), noted[0]!);
  const now = JSON.parse(fs.readFileSync(kept, "utf8")) as { root: string; session: string; project: string };
  assert.equal(path.relative(now.root, root), "");
  assert.deepEqual([now.session, now.project], ["s9", "p"]);
  // The next session finds it unsent: the brain was away when s9 ended.
  fs.rmSync(ran);
  await step("session-start", { session_id: "s10", source: "startup" });
  assert.deepEqual((await runs(5)).filter((r) => r.startsWith("backup-work")), [], "it may still be at it");
  fs.writeFileSync(kept, JSON.stringify({ ...now, dirty_at: Date.now() - 20 * 60_000 }));
  await step("session-start", { session_id: "s10", source: "startup" });
  assert.deepEqual((await runs()).filter((r) => r.startsWith("backup-work")), ["backup-work s10"]);
});
