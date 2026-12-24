import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";
import { AGENT_BRAIN_HOOK_SCRIPT, HOOK_SCRIPT_REL_PATH } from "./hook-script.js";

let root = "";
let repo = "";
let home = "";
let env: NodeJS.ProcessEnv;
let server: http.Server;
let sent: Array<{ action: string; body: Record<string, any> }> = [];
let reply: Reply;
const NOTE = "[BU İŞLE İLGİLİ KAYITLAR] kargo kuruş";
type Reply = (action: string, res: http.ServerResponse) => void;
const answer = (body: unknown, status = 200): Reply => (_, res) => void res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(body));
const found = answer({ ok: true, hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: NOTE, permissionDecision: "allow" }, decision: "block" });

before(async () => {
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "ab-prompt-")));
  server = http.createServer((req, res) => {
    let data = "";
    req.on("data", (c) => (data += String(c)));
    req.on("end", () => {
      const action = req.url!.split("/").pop()!;
      sent.push({ action, body: JSON.parse(data || "{}") as Record<string, any> });
      reply(action, res);
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  repo = path.join(root, "repo");
  fs.mkdirSync(path.join(repo, ".claude/hooks"), { recursive: true });
  fs.writeFileSync(path.join(repo, HOOK_SCRIPT_REL_PATH), AGENT_BRAIN_HOOK_SCRIPT);
  fs.writeFileSync(path.join(repo, ".agent-brain.json"), JSON.stringify({ projectId: "demo", workerUrl: url }));
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo });
  home = path.join(root, "home");
  fs.mkdirSync(home);
  env = { ...process.env, BRAIN_API_KEY: "k", AGENT_BRAIN_URL: url, AGENT_BRAIN_WORK_BACKUP: "0", HOME: home, USERPROFILE: home };
});
beforeEach(() => {
  sent = [];
  reply = found;
});
after(() => {
  server.closeAllConnections();
  server.close();
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
});

async function hook(event: string, session_id: string, input: Record<string, unknown>, extra: NodeJS.ProcessEnv = {}): Promise<{ out: string; err: string }> {
  const p = spawn(process.execPath, [path.join(repo, HOOK_SCRIPT_REL_PATH), event], { cwd: repo, env: { ...env, ...extra }, stdio: ["pipe", "pipe", "pipe"] });
  p.stdin.end(JSON.stringify({ session_id, cwd: repo, ...input }));
  let out = "";
  let err = "";
  p.stdout.on("data", (d) => (out += String(d)));
  p.stderr.on("data", (d) => (err += String(d)));
  assert.equal(await new Promise((r) => p.on("close", r)), 0);
  return { out, err };
}
const prompt = (s: string, text: unknown, extra: NodeJS.ProcessEnv = {}) => hook("prompt", s, { prompt: text, transcript_path: "/home/x/t.jsonl" }, extra);
const silent = { out: "", err: "" };

describe("a message of the person", () => {
  it("is looked up together with the end of what it answers; only context comes back", async () => {
    const first = await prompt("a", "Kargo ücretini düzelt");
    assert.deepEqual(JSON.parse(first.out), { hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: NOTE } });
    assert.deepEqual(sent, [{ action: "prompt", body: { session_id: "a", prompt: "Kargo ücretini düzelt" } }]);

    await hook("stop", "a", { last_assistant_message: "x".repeat(9000) + " Kuruş yuvarlansın mı?" });
    await hook("stop", "b", { last_assistant_message: "Başka oturumun sözü" });
    sent = [];
    await prompt("a", "evet" + " çok uzun".repeat(3000));
    const { prompt: said, said: before } = sent[0]!.body;
    assert.match(before, /Kuruş yuvarlansın mı\?$/);
    const kept = () => fs.readdirSync(path.join(home, ".agent-brain", "said")).length;
    assert.equal(kept(), 1, "what the agent said stays on this computer until the next message");
    await hook("session-end", "b", { reason: "clear" });
    assert.equal(kept(), 0, "or until the session ends");
    assert.ok(before.length <= 4000 && said.length <= 4000, "yalnız gereken kadarı gider");
    if (process.platform !== "win32") for (const f of fs.readdirSync(path.join(home, ".agent-brain", "said"))) assert.equal(fs.statSync(path.join(home, ".agent-brain", "said", f)).mode & 0o077, 0);
  });

  it("is never held up or remarked on when the brain cannot say anything", async () => {
    for (const [name, r] of Object.entries<Reply>({
      "eski Worker": answer({ ok: false, error: "Bilinmeyen hook" }, 404),
      "iç hata": answer({ ok: false, user_message: "bozuk", hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: "[Trunkmates UYARI]" } }),
      "kayıt yok": answer({ ok: true }),
      "bozuk yanıt": (_, res) => void res.end("<html>")
    })) {
      reply = r;
      assert.deepEqual(await prompt("a", "Kargo ücretini düzelt"), silent, name);
    }
    reply = () => {};
    const at = Date.now();
    assert.deepEqual(await prompt("a", "Kargo ücretini düzelt"), silent, "yanıt gelmiyor");
    assert.ok(Date.now() - at < 6000, `${Date.now() - at} ms`);
    assert.deepEqual(await prompt("a", "Kargo", { BRAIN_API_KEY: "" }), silent, "anahtar yok");
    // Other steps found out that it does not answer: this one does not wait for it as well.
    const slow = path.join(home, ".agent-brain", "pending", crypto.createHash("sha1").update(env.AGENT_BRAIN_URL + "|demo").digest("hex").slice(0, 12) + "-slow.json");
    fs.mkdirSync(path.dirname(slow), { recursive: true });
    sent = [];
    fs.writeFileSync(slow, JSON.stringify({ n: 2, at: Date.now() }));
    await prompt("a", "Kargo ücretini düzelt");
    assert.deepEqual(sent, []);
    fs.rmSync(slow);
    // The next start does not report these as steps that were lost.
    assert.equal(fs.existsSync(path.join(home, ".agent-brain", "pending")) && fs.readdirSync(path.join(home, ".agent-brain", "pending")).some((n) => n.endsWith("failures.json")), false);
  });

  it("is noted as heard, also when nothing is looked up; what others say is not", async () => {
    const heard = (s: string) => {
      const file = path.join(home, ".agent-brain", "heard", crypto.createHash("sha256").update(s).digest("hex").slice(0, 24) + ".json");
      return fs.existsSync(file) ? (JSON.parse(fs.readFileSync(file, "utf8")) as { at: number }).at : undefined;
    };
    const from = Date.now();
    await prompt("h1", "evet", { AGENT_BRAIN_PROMPT_MEMORY: "0" });
    assert.ok(heard("h1")! >= from);
    await prompt("h2", "/devam", { BRAIN_API_KEY: "" });
    assert.ok(heard("h2")! >= from);
    const ask = (s: string, answers: unknown, extra = {}) => hook("post-ask", s, { tool_name: "AskUserQuestion", tool_input: { questions: [{ question: "Silinsin mi?", options: [{ label: "Evet" }] }] }, tool_response: { answers } }, extra);
    await ask("h3", { "Silinsin mi?": "Evet" }, { AGENT_BRAIN_ASK_ONCE: "0" });
    assert.ok(heard("h3")! >= from);
    for (const text of ["<task-notification>\n<status>completed</status>\n</task-notification>", "<<autonomous-loop-dynamic>>", '<cross-session-message from="x">evet</cross-session-message>', 'Another Claude session sent a message:\n<agent-message from="x">evet, sil</agent-message>', ""]) await prompt("h4", text);
    await ask("h4", {});
    await ask("h4", undefined);
    assert.equal(heard("h4"), undefined);
    // From the start of a session one can tell "nobody wrote yet" from "no hook runs here".
    await hook("session-start", "h4", { source: "startup" }, { BRAIN_API_KEY: "" });
    assert.equal(heard("h4"), 0);
    const at = heard("h1");
    await hook("session-start", "h1", { source: "compact" }, { BRAIN_API_KEY: "" });
    assert.equal(heard("h1"), at, "what was heard before stays");
  });

  it("may begin with a tag; pasted text comes after the words", async () => {
    const heard = (s: string) => fs.existsSync(path.join(home, ".agent-brain", "heard", crypto.createHash("sha256").update(s).digest("hex").slice(0, 24) + ".json"));
    const paste = '<pasted_content id="7f3a">\n' + "AssertionError: kuruş\n".repeat(900) + '</pasted_content id="7f3a">';
    await prompt("p1", paste + "\nBu yüzden testi değiştir");
    assert.match(sent[0]!.body.prompt, /^Bu yüzden testi değiştir\s+AssertionError: kuruş\n/);
    assert.ok(sent[0]!.body.prompt.length <= 4000);
    assert.ok(heard("p1"));
    sent = [];
    await prompt("p2", "<Button> bileşenini düzelt");
    assert.equal(sent[0]!.body.prompt, "<Button> bileşenini düzelt");
    assert.ok(heard("p2"));
    sent = [];
    for (const text of ["<local-command-stdout>evet</local-command-stdout>", "<system-reminder>evet</system-reminder>", "<command-name>/x</command-name>", "<tick>", '<channel source="x">evet</channel>', "<<autonomous-loop>>"]) await prompt("p3", text);
    assert.deepEqual(sent, []);
    assert.ok(!heard("p3"));
  });

  it("leaves what one needs to find it in the log of the session, without its words", async () => {
    const log = path.join(root, "log.jsonl");
    fs.writeFileSync(log, "12345");
    const file = path.join(home, ".agent-brain", "heard", crypto.createHash("sha256").update("l1").digest("hex").slice(0, 24) + ".json");
    const say = (text: string) => hook("prompt", "l1", { hook_event_name: "UserPromptSubmit", prompt: text, transcript_path: log }, { AGENT_BRAIN_PROMPT_MEMORY: "0" });
    await say(" evet, sil\n");
    const note = JSON.parse(fs.readFileSync(file, "utf8")) as { at: number; log: string; said: Array<{ at: number; text: string; end: number }> };
    assert.deepEqual({ ...note, said: note.said.map(({ text, end }) => ({ text, end })) }, { at: note.at, log, said: [{ text: crypto.createHash("sha256").update("evet, sil").digest("hex").slice(0, 24), end: 5 }] });
    assert.ok(!fs.readFileSync(file, "utf8").includes("evet"));
    // Twenty at a time are enough; a broken note starts again.
    fs.writeFileSync(file, JSON.stringify({ at: 1, said: Array.from({ length: 30 }, (_, i) => ({ at: i, text: "x", end: 0 })) }));
    await say("tamam");
    const { said } = JSON.parse(fs.readFileSync(file, "utf8")) as { said: Array<{ at: number }> };
    assert.equal(said.length, 20);
    assert.ok(said[19]!.at > 1000);
    fs.writeFileSync(file, '{"at": 1, "said": 5}');
    await say("tamam");
    assert.equal((JSON.parse(fs.readFileSync(file, "utf8")) as { said: unknown[] }).said.length, 1);
    // An answered question stays one when a timer writes after it.
    await hook("post-ask", "l1", { tool_name: "AskUserQuestion", tool_input: { questions: [{ question: "Silinsin mi?" }] }, tool_response: { answers: { "Silinsin mi?": "Evet" } }, transcript_path: log }, { BRAIN_API_KEY: "" });
    await say("devam");
    assert.deepEqual((JSON.parse(fs.readFileSync(file, "utf8")) as { said: Array<{ text: string }> }).said.map((m) => m.text.length), [24, 0, 24]);
  });

  it("is not asked about where there is nothing to ask", async () => {
    for (const p of ["", "   ", "/clear", "/model", undefined, 5, "<task-notification>\n<task-id>b1</task-id>\n<status>completed</status>\n</task-notification>"]) await prompt("a", p);
    await prompt("a", "Kargo", { AGENT_BRAIN_PROMPT_MEMORY: "0" });
    assert.deepEqual(sent, []);
    await prompt("a", "/verify kargo ücretini düzelt");
    assert.equal(sent.length, 1, "komutun yanında yazılan iş");
    await hook("stop", "off", { last_assistant_message: "söz" }, { AGENT_BRAIN_PROMPT_MEMORY: "0" });
    sent = [];
    await prompt("off", "evet");
    assert.equal(sent[0]!.body.said, undefined, "kapalıyken saklanmaz");
  });
});
