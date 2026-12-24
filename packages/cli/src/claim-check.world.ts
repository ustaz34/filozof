import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before } from "node:test";
import { AGENT_BRAIN_HOOK_SCRIPT, HOOK_SCRIPT_REL_PATH } from "./hook-script.js";

/** A repository with the hook in it and a brain that agrees to everything, for the tests of what an agent says about its tests. */
export let root = "";
export let repo = "";
let env: NodeJS.ProcessEnv;
let server: http.Server;
let n = 0;
before(async () => {
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "ab-claim-")));
  server = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => res.setHeader("Content-Type", "application/json").end('{"ok":true}'));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  repo = path.join(root, "repo");
  fs.mkdirSync(path.join(repo, ".claude/hooks"), { recursive: true });
  fs.writeFileSync(path.join(repo, HOOK_SCRIPT_REL_PATH), AGENT_BRAIN_HOOK_SCRIPT);
  fs.writeFileSync(path.join(repo, ".agent-brain.json"), JSON.stringify({ projectId: "demo", workerUrl: url }));
  fs.writeFileSync(path.join(repo, "a.ts"), "1");
  const git = (...a: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd: repo, windowsHide: true });
  git("init", "-q", "-b", "main");
  git("add", ".");
  git("commit", "-qm", "ilk");
  const home = path.join(root, "home");
  fs.mkdirSync(home);
  env = { ...process.env, BRAIN_API_KEY: "k", AGENT_BRAIN_URL: url, AGENT_BRAIN_WORK_BACKUP: "0", HOME: home, USERPROFILE: home, CLAUDE_PROJECT_DIR: repo };
});
after(() => {
  server.close();
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
});

export async function hook(event: string, session_id: string, input: Record<string, unknown>, extra: NodeJS.ProcessEnv = {}): Promise<string> {
  const p = spawn(process.execPath, [path.join(repo, HOOK_SCRIPT_REL_PATH), event], { cwd: typeof input.cwd === "string" ? input.cwd : repo, env: { ...env, ...extra }, stdio: ["pipe", "pipe", "inherit"], windowsHide: true });
  p.stdin.end(JSON.stringify({ session_id, cwd: repo, tool_use_id: "t" + n++, ...input }));
  let out = "";
  p.stdout.on("data", (d) => (out += String(d)));
  await new Promise((r) => p.on("close", r));
  return out;
}
export const bash = (s: string, command: string, stdout = "", event = "post-tool") =>
  hook(event, s, { tool_name: "Bash", tool_input: { command }, ...(event === "post-tool" ? { tool_response: { stdout, stderr: "" } } : { error: "Exit code 1" }) });
export const edit = (s: string, file: string) => hook("post-tool", s, { tool_name: "Edit", tool_input: { file_path: path.join(repo, file) } });
export const stop = async (s: string, last_assistant_message: string, more = {}, extra: NodeJS.ProcessEnv = {}) => {
  const out = await hook("stop", s, { last_assistant_message, ...more }, extra);
  return out ? (JSON.parse(out) as { decision: string; reason: string }) : null;
};

/** Sessions that have nothing to do with each other, a few at a time. */
export async function each<T>(list: T[], one: (x: T, i: number) => Promise<void>): Promise<void> {
  const left = list.map((x, i) => [x, i] as const);
  await Promise.all(Array.from({ length: 6 }, async () => { for (let c = left.shift(); c; c = left.shift()) await one(...c); }));
}
