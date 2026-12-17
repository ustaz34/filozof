import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const CLI_BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), "index.js");

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

describe("depo kökü (#44)", () => {
  it("komutlar alt klasörden çalıştırılınca depo kökünü kullanır", () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), "ab-root-"));
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "ab-root-home-"));
    try {
      git(repo, "init", "-q", "-b", "main");
      fs.writeFileSync(path.join(repo, "package.json"), JSON.stringify({ name: "kok-demo" }));
      const sub = path.join(repo, "src", "derin klasör");
      fs.mkdirSync(sub, { recursive: true });
      const env = { ...process.env, HOME: home, USERPROFILE: home };
      delete (env as Record<string, string | undefined>).BRAIN_API_KEY;
      delete (env as Record<string, string | undefined>).AGENT_BRAIN_URL;

      const init = spawnSync(process.execPath, [CLI_BIN, "init", "--yes", "--skip-migrate", "--url", "https://brain.test"], {
        cwd: sub,
        env,
        encoding: "utf8"
      });
      assert.equal(init.status, 0, init.stderr + init.stdout);
      assert.ok(fs.existsSync(path.join(repo, ".agent-brain.json")), "config kökte değil");
      assert.equal(fs.existsSync(path.join(sub, ".agent-brain.json")), false);
      assert.ok(fs.existsSync(path.join(repo, ".claude", "settings.json")));

      const doctor = spawnSync(process.execPath, [CLI_BIN, "doctor"], { cwd: sub, env, encoding: "utf8" });
      assert.ok(doctor.stdout.includes("projectId=kok-demo"), doctor.stdout);
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});
