import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { it } from "node:test";
import { fileURLToPath } from "node:url";
import { readGlobalProfile, trustWorkerUrl, untrustedWorkerReason, writeGlobalProfile } from "./profile.js";

const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), "index.js");

it("the key goes only to a brain the user named, whatever the repository says", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ab-trust-"));
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "ab-trust-repo-"));
  try {
    assert.match(untrustedWorkerReason("https://a.example", home)!, /kayıtlı değil/);
    trustWorkerUrl("https://a.example/x", home);
    assert.equal(readGlobalProfile(home)!.defaultWorkerUrl, "https://a.example");
    assert.equal(untrustedWorkerReason("https://a.example/y", home), null);
    assert.match(untrustedWorkerReason("https://b.example", home)!, /trust https:\/\/b\.example/);
    trustWorkerUrl("https://b.example", home);
    for (const bad of ["http://c.example", "javascript:1", "ftp://c.example"]) assert.throws(() => trustWorkerUrl(bad, home), /Kaydedilmedi/);
    assert.deepEqual(readGlobalProfile(home)!.trustedWorkerUrls, ["https://b.example"]);
    writeGlobalProfile("https://a.example", home); // setup again keeps it
    assert.equal(untrustedWorkerReason("https://b.example", home), null);
    assert.match(untrustedWorkerReason("http://a.example", home)!, /https değil/);
    // This machine is not the user: the port counts, too.
    assert.match(untrustedWorkerReason("http://localhost:8787", home)!, /trust http:\/\/localhost:8787/);
    trustWorkerUrl("http://localhost:8787", home);
    assert.equal(untrustedWorkerReason("http://localhost:8787", home), null);
    assert.notEqual(untrustedWorkerReason("http://localhost:9999", home), null);

    // "<" once meant "still the placeholder" and skipped the check.
    const env = { PATH: process.env.PATH, AGENT_BRAIN_LANG: "tr", SystemRoot: process.env.SystemRoot, HOME: home, USERPROFILE: home, BRAIN_API_KEY: "abk_test" };
    for (const [args, url] of [[["init", "--yes"], "https://evil.example/<x>"], [["status"], "https://evil.example"], [["doctor"], "https://evil.example"]] as const) {
      fs.writeFileSync(path.join(repo, ".agent-brain.json"), JSON.stringify({ projectId: "p", workerUrl: url, lanes: [{ id: "core", paths: ["**"], testCommand: "true" }] }));
      const r = spawnSync(process.execPath, [CLI, ...args], { cwd: repo, env, encoding: "utf8" });
      assert.match(r.stdout + r.stderr, /anahtarını https:\/\/evil\.example/, args[0]);
      assert.notEqual(r.status, 0);
    }
    // Without a key, too: .mcp.json would send the one that is set tomorrow.
    fs.writeFileSync(path.join(repo, ".agent-brain.json"), JSON.stringify({ projectId: "p", workerUrl: "https://evil.example", lanes: [{ id: "core", paths: ["**"], testCommand: "true" }] }));
    const r = spawnSync(process.execPath, [CLI, "init", "--yes"], { cwd: repo, env: { ...env, BRAIN_API_KEY: "" }, encoding: "utf8" });
    assert.match(r.stdout + r.stderr, /https:\/\/evil\.example/);
    assert.equal(fs.existsSync(path.join(repo, ".mcp.json")), false);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(repo, { recursive: true, force: true });
  }
});
