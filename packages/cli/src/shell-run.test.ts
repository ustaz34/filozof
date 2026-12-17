import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { SHELL_OUTPUT_TAIL_BYTES, runShellCommand } from "./git.js";

describe("şerit testi çalıştırıcı (#13)", () => {
  it("1 MiB üstü çıktı veren başarılı komut başarılı sayılır, kuyruk sınırlı kalır", async () => {
    const res = await runShellCommand(
      `node -e "for (let i = 0; i < 30; i++) process.stdout.write('x'.repeat(100000)); setTimeout(() => process.stderr.write('SON'), 200)"`,
      process.cwd(),
      { echo: false }
    );
    assert.equal(res.ok, true);
    assert.equal(res.exitCode, 0);
    assert.equal(res.truncated, true);
    assert.ok(res.output.length <= SHELL_OUTPUT_TAIL_BYTES);
    assert.ok(res.output.endsWith("SON"));
  });

  it("çıkış kodu sürecin kendi kodudur", async () => {
    const res = await runShellCommand(`node -e "process.exitCode = 7"`, process.cwd(), { echo: false });
    assert.equal(res.ok, false);
    assert.equal(res.exitCode, 7);
  });

  it("çıktı gelirken terminale akıtılır (ayrı süreçte ölçülür)", () => {
    const gitModule = pathToFileURL(path.join(path.dirname(fileURLToPath(import.meta.url)), "git.js")).href;
    const script = `const m = await import(${JSON.stringify(gitModule)});
const r = await m.runShellCommand("node -e \\"for (let i = 0; i < 20; i++) process.stdout.write('ABQX'.repeat(25000))\\"");
process.stderr.write("RESULT " + r.ok + " " + r.exitCode);`;
    const child = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
    assert.equal(child.status, 0, child.stderr);
    assert.ok(child.stderr.includes("RESULT true 0"), child.stderr);
    assert.equal((child.stdout.match(/ABQX/g) ?? []).length, 500_000);
  });
});
