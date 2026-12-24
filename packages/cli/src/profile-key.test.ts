import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { getKeyEnvFilePath, persistBrainApiKeyToOsEnv, upsertShellEnvExport } from "./profile.js";

describe("BRAIN_API_KEY saklama (#47)", { skip: process.platform === "win32" }, () => {
  it("anahtar .bashrc'ye değil 600 izinli ~/.agent-brain/env'e yazılır, düz metin olduğu açıkça bildirilir", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "ab-key-"));
    const prevKey = process.env.BRAIN_API_KEY;
    try {
      const key = "abk_" + "k".repeat(24);
      const rcPath = path.join(home, ".bashrc");
      // an older agent-brain version left the key inline in a world-readable .bashrc
      fs.writeFileSync(rcPath, upsertShellEnvExport("# benim ayarım\nexport FOO=1\n", "abk_eski_anahtar_degeri"), { mode: 0o644 });
      fs.mkdirSync(path.join(home, ".agent-brain"), { mode: 0o755 });
      fs.writeFileSync(getKeyEnvFilePath(home), "eski\n", { mode: 0o644 });

      const res = persistBrainApiKeyToOsEnv(key, { platform: "linux", homeDir: home, shellPath: "/bin/bash" });
      assert.equal(res.plaintext, true);
      assert.equal(res.target, getKeyEnvFilePath(home));
      assert.match(res.protection, /şifresiz/);
      assert.equal(res.rcPath, rcPath);

      const rc = fs.readFileSync(rcPath, "utf8");
      assert.ok(!rc.includes(key) && !rc.includes("abk_eski_anahtar_degeri"), rc);
      assert.ok(rc.includes("# benim ayarım") && rc.includes("export FOO=1"));
      assert.ok(rc.includes('. "$HOME/.agent-brain/env"'));
      assert.equal(fs.readFileSync(res.target, "utf8"), `export BRAIN_API_KEY="${key}"\n`);
      assert.equal(fs.statSync(res.target).mode & 0o777, 0o600);
      assert.equal(fs.statSync(path.dirname(res.target)).mode & 0o777, 0o700);

      // idempotent: a second run does not add a second block
      persistBrainApiKeyToOsEnv(key, { platform: "linux", homeDir: home, shellPath: "/bin/bash" });
      assert.equal(fs.readFileSync(rcPath, "utf8"), rc);

      // macOS login shells do not read .bashrc, fish reads neither
      const mac = persistBrainApiKeyToOsEnv(key, { platform: "darwin", homeDir: home, shellPath: "/bin/bash" });
      assert.equal(mac.rcPath, path.join(home, ".bash_profile"));
      const fish = persistBrainApiKeyToOsEnv(key, { platform: "darwin", homeDir: home, shellPath: "/opt/homebrew/bin/fish" });
      assert.equal(fish.rcPath, path.join(home, ".config/fish/conf.d/agent-brain.fish"));
      assert.ok(!fs.readFileSync(fish.rcPath!, "utf8").includes(key));
    } finally {
      if (prevKey === undefined) delete process.env.BRAIN_API_KEY;
      else process.env.BRAIN_API_KEY = prevKey;
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});
