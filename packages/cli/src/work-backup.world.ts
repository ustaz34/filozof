import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { type runWorkBackup, workDir } from "./work-backup.js";

export const git = (cwd: string, ...a: string[]) => execFileSync("git", a, { cwd, encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "pipe"] }).trim();
export const tmp = (n: string) => fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), `ab-wb-${n}-`)));
export const write = (root: string, rel: string, text: string) => {
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), text);
};
export function repo() {
  const top = tmp("repo");
  git(top, "init", "-q", "--bare", "-b", "main", "origin.git");
  git(top, "clone", "-q", path.join(top, "origin.git"), "app");
  const root = path.join(top, "app");
  git(root, "config", "user.email", "t@example.com");
  git(root, "config", "user.name", "t");
  git(root, "config", "core.autocrlf", "false");
  git(root, "checkout", "-q", "-B", "main");
  write(root, "a.txt", "bir\n");
  write(root, ".gitignore", ".env\n");
  git(root, "add", "-A");
  git(root, "commit", "-qm", "ilk");
  git(root, "push", "-q", "-u", "origin", "main");
  return { top, root };
}
export type Sent = Parameters<Parameters<typeof runWorkBackup>[0]["saveWorkBackup"]>[0];
export function note(home: string, session: string, root: string, dirty_at = 1) {
  const dir = workDir(session, home);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "n.json");
  fs.writeFileSync(file, JSON.stringify({ root, dirty_at }));
  return file;
}
