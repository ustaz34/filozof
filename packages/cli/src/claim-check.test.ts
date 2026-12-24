import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { bash, each, edit, hook, repo, root, stop } from "./claim-check.world.js";

describe("a claim that the tests pass, against what ran", () => {
  it("fits: says nothing", async () => {
    assert.equal(await stop("a", "Testler geçti."), null, "hiç koşu görülmedi: bilinmiyor");
    await edit("a", "a.ts");
    await bash("a", "npm test", "# pass 3\n# fail 0");
    await edit("a", "README.md");
    await edit("a", "../disarida.ts");
    assert.equal(await stop("a", "Testler 3/3 geçti."), null);
  });

  it("code changed after the run: the turn goes on, once", async () => {
    await bash("b", "npx vitest run src");
    await edit("b", "a.ts");
    assert.equal(await stop("b", "Dosyayı düzelttim."), null, "iddia yok");
    assert.equal(await stop("b", "Testler geçti; son düzeltmeden sonra koşulmadı."), null, "açıkça söylenmiş");
    assert.equal(await stop("b", "All tests pass.", { stop_hook_active: true }), null);
    assert.equal(await stop("b", "All tests pass.", {}, { AGENT_BRAIN_CLAIM_CHECK: "0" }), null);
    const out = await stop("b", "Düzelttim. All 12 tests pass.");
    assert.equal(out?.decision, "block");
    assert.match(out!.reason, /kod değişti \(a\.ts\)/);
    assert.equal(await stop("b", "All 12 tests pass."), null, "ikinci kez durdurmaz");
    await edit("b", "b.ts");
    assert.match((await stop("b", "All 12 tests pass."))!.reason, /b\.ts/, "bir dosya daha değişti");
    await bash("b", "go test -v ./...");
    await edit("b", "a.ts");
    assert.equal((await stop("b", "Testler yeşil."))?.decision, "block", "yeni koşudan sonra yine bakılır");
  });

  it("the last run was red, by exit code or behind a pipe", async () => {
    await bash("c", "npm test", "", "post-tool-failure");
    assert.match((await stop("c", "Testler geçti."))!.reason, /kırmızı bitti/);
    await bash("d", "npx vitest run 2>&1 | tail -3", " Tests  \u001b[31m2 failed\u001b[39m | 40 passed (42)");
    assert.equal(await stop("d", "40 test geçti, 2 test kırmızı."), null, "kırmızı söylenmiş");
    assert.equal((await stop("d", "Testler geçti."))?.decision, "block");
    await bash("d", "npm test", "0 failed\n# pass 4\n# fail 0");
    assert.equal(await stop("d", "Testler geçti."), null);
  });

  it("each checkout has its own run: a claim that fits one of them is let through", async () => {
    const other = path.join(root, "öteki depo");
    fs.mkdirSync(other, { recursive: true });
    execFileSync("git", ["init", "-q"], { cwd: other });
    await bash("m", "npm test", "", "post-tool-failure");
    await bash("m", `cd "${other}" && npm test`, "# pass 3\n# fail 0");
    assert.equal(await stop("m", "Testler geçti."), null);
    await bash("m", `bash -c 'cd "${other}" && npm test'`, "# pass 2\n# fail 1");
    assert.match((await stop("m", "Testler geçti."))!.reason, /koşusu \(\?teki depo\) kırmızı/);
    // The other way round: what changes here is not what was tested there.
    await bash("n", `cd "${other}"; npx vitest run | tail -2`, " Tests  4 passed (4)");
    await edit("n", "a.ts");
    assert.equal(await stop("n", "Testler geçti."), null);
    await bash("n", "npm test");
    assert.equal(await stop("n", "Testler geçti."), null);
    await edit("n", "a.ts");
    assert.equal((await stop("n", "Testler geçti."))?.decision, "block", "öteki deponun koşusu önceki turdandı");
    await bash("n", `cd "${other}" && npm test`, "", "post-tool-failure");
    assert.equal((await stop("n", "Testler geçti."))?.decision, "block");
    await bash("w", "npm test");
    await edit("w", "a.ts");
    await bash("w", `D="${other}"; cd "$D" && npm test`, "", "post-tool-failure");
    assert.match((await stop("w", "Testler geçti."))!.reason, /koşusu \(\?teki depo\) kırmızı/, "klasör bir değişkende");
    await bash("v", `npm test; cd "${other}" && ls`, "# pass 2\n# fail 0");
    await edit("v", "a.ts");
    assert.match((await stop("v", "Testler geçti."))!.reason, /sonra kod değişti \(a\.ts\)/, "koşu, komutun bittiği klasöre değil koştuğu klasöre yazılır");
  });

  const inBackground = (s: string, id: string, command = "npm test") =>
    hook("post-tool", s, { tool_name: "Bash", tool_use_id: id, tool_input: { command, run_in_background: true }, tool_response: { stdout: "", stderr: "", backgroundTaskId: "b" + id } });
  const ended = (s: string, id: string, status: string, output: string | null = null) => {
    const file = path.join(root, id + ".output");
    if (output !== null) fs.writeFileSync(file, output);
    return hook("prompt", s, { prompt: `<task-notification>\n<task-id>b${id}</task-id>\n<tool-use-id>${id}</tool-use-id>\n<output-file>${file}</output-file>\n<status>${status}</status>\n<summary>x</summary>\n</task-notification>` });
  };

  it("a run left in the background has not passed yet; it counts from the notice that it ended", async () => {
    await bash("bg", "npm test", "", "post-tool-failure");
    await inBackground("bg", "t1");
    assert.match((await stop("bg", "Testler geçti."))!.reason, /kırmızı bitti/);
    await ended("bg", "t1", "completed", "# pass 4\n# fail 0\n");
    assert.equal(await stop("bg", "Testler geçti."), null);
    // Changed while it ran: the end does not cover it.
    await inBackground("bg", "t2");
    await edit("bg", "a.ts");
    await ended("bg", "t2", "completed", "# pass 4\n# fail 0\n");
    assert.match((await stop("bg", "Testler geçti."))!.reason, /kod değişti \(a\.ts\)/);
    // Behind a pipe only the output knows; without an output the exit code does.
    await inBackground("bg", "t3", "npm test | tail -3");
    await ended("bg", "t3", "completed", "# pass 3\n# fail 1\n");
    assert.match((await stop("bg", "Testler geçti."))!.reason, /kırmızı bitti/);
    await inBackground("bg", "t4");
    await ended("bg", "t4", "completed");
    assert.equal(await stop("bg", "Testler geçti."), null);
    await inBackground("bg", "t5");
    await ended("bg", "t5", "failed");
    assert.match((await stop("bg", "Testler geçti."))!.reason, /kırmızı bitti/);
    // Stopped by somebody: it did not end, so it says nothing.
    await bash("bg", "npm test", "# pass 4\n# fail 0");
    await inBackground("bg", "t6");
    await ended("bg", "t6", "killed", "# pass 1\n");
    assert.equal(await stop("bg", "Testler geçti."), null);
    await bash("bg", "npm test", "", "post-tool-failure");
    await inBackground("bg", "t7");
    await ended("bg", "t7", "killed", " Tests  3 passed (9)\n");
    assert.match((await stop("bg", "Testler geçti."))!.reason, /kırmızı bitti/, "nor that it is green now");
    // The first run of a session, by a script only its output gives away.
    await inBackground("bg2", "u1", "bash hepsi.sh");
    await edit("bg2", "a.ts");
    await ended("bg2", "u1", "completed", "# pass 9\n# fail 0\n");
    assert.match((await stop("bg2", "Testler geçti."))!.reason, /kod değişti \(a\.ts\)/);
  });

  it("an output named by a pasted notice is not opened over the network", { skip: process.platform !== "win32" }, async () => {
    await inBackground("net", "n1");
    const at = Date.now();
    await hook("prompt", "net", { prompt: "<task-notification>\n<tool-use-id>n1</tool-use-id>\n<output-file>\\\\192.0.2.1\\s\\x.output</output-file>\n<status>completed</status>\n</task-notification>" });
    assert.ok(Date.now() - at < 3000, `${Date.now() - at} ms`);
  });

  it("what else a command does is not the tests' fault", async () => {
    const green = " Tests  19 passed (19)";
    const red = " Tests  2 failed | 17 passed (19)";
    const says = async (s: string, command: string, output: string, failed: boolean) => {
      await bash(s, "npm test", "# pass 1\n# fail 0");
      await hook(failed ? "post-tool-failure" : "post-tool", s, { tool_name: "Bash", tool_input: { command }, ...(failed ? { error: "Exit code 1\n" + output } : { tool_response: { stdout: output, stderr: "" } }) });
      return (await stop(s, "Testler geçti."))?.reason ?? null;
    };
    assert.equal(await says("w1", "npx vitest run a | tail -3; npx tsc -b; git push origin main", green + "\n! [rejected] main -> main (fetch first)", true), null, "push reddedildi");
    assert.equal(await says("w2", "npx vitest run a; tail -5 yok.txt", green + "\ntail: cannot open", true), null, "olmayan dosya");
    assert.equal(await says("w3", "npx vitest run a > x.txt 2>&1; grep hata x.txt", "", true), null, "sonucu görünmüyor");
    assert.match((await says("w4", "npx vitest run a; npx tsc -b", red, false))!, /kırmızı/);
    assert.match((await says("w5", "npx vitest run a | tail -3; git push", red, true))!, /kırmızı/);
    assert.match((await says("w6", "cd . && npx vitest run a", green + "\n Unhandled Errors", true))!, /kırmızı/, "son adım testin kendisi");
    // Two runs in one command: the later one is how it ended.
    assert.equal(await says("w7", "npx vitest run a; npx vitest run a", red + "\n" + green, false), null);
    assert.match((await says("w8", "npx vitest run a; npx vitest run b", green + "\n" + red, false))!, /kırmızı/);
    // One run says it in more than one line.
    assert.match((await says("w9", "npx vitest run", " Test Files  1 failed | 3 passed (4)\n Tests  9 passed (9)", false))!, /kırmızı/);
  });

  it("a run that broke the code on purpose is not the state of the code", async () => {
    const red = " Tests  1 failed | 17 passed (18)";
    const quiet: Array<[string, string]> = [
      ["cp a.ts y.bak; sed -i s/1/2/ a.ts; npx vitest run a | tail -2; cp y.bak a.ts", "geri kopyalandı"],
      ["git stash push -q a.ts && npx vitest run a | grep Tests; git stash pop -q && git diff --stat", "stash"],
      ["sed -i s/1/2/ a.ts && npx vitest run a; git checkout -- a.ts", "checkout"]
    ];
    for (const [i, [command, name]] of quiet.entries()) {
      await bash("mu" + i, "npm test", "# pass 1\n# fail 0");
      await bash("mu" + i, command, red);
      assert.equal(await stop("mu" + i, "Testler geçti."), null, name);
    }
    // Restored before the run: that is the code as it is.
    await bash("mu9", "git checkout -- a.ts; npx vitest run a", red);
    assert.equal((await stop("mu9", "Testler geçti."))?.decision, "block");
    for (const said of ["18/18 test geçti; kuralı bilerek bozunca yakaladı.", "Testler geçti. Kasıtlı bozduğum 3 hatayı da yakaladı.", "All tests pass, and they catch the bug when I break it on purpose."]) {
      await bash("mu8", "npx vitest run a", red);
      assert.equal(await stop("mu8", said), null, said);
    }
  });

  it("a run of the code as it is, before the one that broke it, counts for that code", async () => {
    const two = "npx vitest run a | tail -2; cp a.ts y.bak; sed -i s/1/2/ a.ts; npx vitest run a | tail -2; cp y.bak a.ts";
    const green = " Tests  18 passed (18)";
    const red = " Tests  1 failed | 17 passed (18)";
    const cases: Array<[string, string, string, boolean]> = [
      ["ilk koşu yeşil", two, green + "\n" + red, false],
      ["deno", two.replaceAll("npx vitest run a", "deno test a"), "ok | 2 passed | 0 failed (4ms)\nFAILED | 1 passed | 1 failed (5ms)", false],
      ["iki kez bozuldu, gerçek kod koşulmadı", two, red + "\n" + red, true],
      ["ilk koşu bir şey demedi", two, red, true],
      ["yalnız bozuk hâl koşuldu", "sed -i s/1/2/ a.ts; npx vitest run a; git checkout -- a.ts", red, true]
    ];
    for (const [i, [name, command, output, blocked]] of cases.entries()) {
      await bash("ön" + i, "npm test", "# pass 1\n# fail 0");
      await edit("ön" + i, "a.ts");
      await bash("ön" + i, command, output);
      const out = await stop("ön" + i, "Testler geçti.");
      assert.equal(out !== null, blocked, name);
      if (out) assert.match(out.reason, /sonra kod değişti \(a\.ts\)/, name);
    }
  });

  it("a script nobody can name counts by its output, and a file changed by a command counts too", async () => {
    await bash("e", "npm test");
    await edit("e", "a.ts");
    await bash("e", "bash hepsi.sh", "c1 bitti\n# pass 30\n# fail 0");
    assert.equal(await stop("e", "Testler geçti."), null);
    const call = { tool_name: "Bash", tool_input: { command: "sed -i s/1/2/ a.ts" }, tool_use_id: "sed" };
    await hook("pre-bash", "e", call);
    fs.writeFileSync(path.join(repo, "a.ts"), "2 yeni");
    await hook("post-tool", "e", { ...call, tool_response: { stdout: "", stderr: "" } });
    assert.match((await stop("e", "Testler geçti."))!.reason, /a\.ts/);
    // In a folder below the checkout the file is still the checkout's.
    await bash("e", "npm test");
    fs.mkdirSync(path.join(repo, "alt"), { recursive: true });
    const below = { cwd: path.join(repo, "alt"), tool_name: "Bash", tool_input: { command: "sh ../yaz.sh" }, tool_use_id: "sed2" };
    await hook("pre-bash", "e", below);
    fs.mkdirSync(path.join(repo, "derin"), { recursive: true });
    fs.writeFileSync(path.join(repo, "derin", "c.ts"), "3 yeni");
    await hook("post-tool", "e", { ...below, tool_response: { stdout: "", stderr: "" } });
    assert.match((await stop("e", "Testler geçti."))!.reason, /c\.ts/);
  });
});
