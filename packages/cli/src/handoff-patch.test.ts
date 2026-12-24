import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { fetchHandoffPatch } from "./handoff-patch.js";

const CLI_BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), "index.js");
const sha = (t: string) => crypto.createHash("sha256").update(t, "utf8").digest("hex");

function pager(text: string, size: number, tamper?: (i: number, chunk: string) => string) {
  const bytes = Buffer.from(text, "utf8");
  let call = 0;
  return async (offset: number) => {
    let end = Math.min(bytes.length, offset + size);
    // like the worker: never split a UTF-8 character
    while (end < bytes.length && (bytes[end]! & 0xc0) === 0x80) end--;
    const chunk = bytes.subarray(offset, end).toString("utf8");
    return {
      ok: true,
      offset,
      next_offset: end < bytes.length ? end : null,
      total_bytes: bytes.length,
      chunk: tamper ? tamper(call++, chunk) : chunk,
      sha256: sha(text)
    };
  };
}

describe("#18 resume --apply-patch pages a large patch", () => {
  it("reassembles pages and verifies sha256; a corrupted page is refused", async () => {
    const text = "diff --git a/x b/x\n" + "+satır\n".repeat(5000);
    const ok = await fetchHandoffPatch(pager(text, 4096));
    assert.equal(ok.text, text);
    assert.ok(ok.chunks > 5);
    await assert.rejects(
      fetchHandoffPatch(pager(text, 4096, (i, c) => (i === 2 ? c.replace("+", "-") : c))),
      /doğrulanamadı/
    );
  });

  it("trunkmates resume --apply-patch applies a patch that was not inlined", async () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), "ab-resume-page-"));
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "ab-resume-home-"));
    const git = (...a: string[]) => execFileSync("git", a, { cwd: repo, encoding: "utf8" });
    git("init", "-q");
    // the fixture writes and expects LF; the machine's core.autocrlf (Git for Windows: true) must not decide
    git("config", "core.autocrlf", "false");
    fs.writeFileSync(path.join(repo, "a.txt"), Array.from({ length: 3000 }, (_, i) => `satır ${i}`).join("\n") + "\n");
    git("add", ".");
    git("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "init");
    fs.writeFileSync(path.join(repo, "a.txt"), Array.from({ length: 3000 }, (_, i) => `değişti ${i}`).join("\n") + "\n");
    const patch = git("diff");
    git("checkout", "--", "a.txt");
    assert.ok(Buffer.byteLength(patch) > 50_000);

    const page = pager(patch, 16 * 1024);
    const gets: string[] = [];
    const server = http.createServer(async (req, res) => {
      res.setHeader("Content-Type", "application/json");
      const u = new URL(req.url ?? "/", "http://x");
      if (req.method === "POST" && u.pathname === "/api/demo/resume") {
        req.resume();
        res.end(
          JSON.stringify({
            task: { task_id: "t1" },
            inline_patch: null,
            patch_info: { inline: false, total_bytes: Buffer.byteLength(patch), chunk_route: "/api/demo/handoff/t1/patch?offset=0" }
          })
        );
        return;
      }
      if (req.method === "GET" && u.pathname === "/api/demo/handoff/t1/patch") {
        gets.push(u.search);
        res.end(JSON.stringify(await page(Number(u.searchParams.get("offset") ?? 0))));
        return;
      }
      res.statusCode = 404;
      res.end("{}");
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    fs.writeFileSync(path.join(repo, ".agent-brain.json"), JSON.stringify({ projectId: "demo", workerUrl: url, defaultBranch: "main", lanes: [{ id: "core", paths: ["**"], testCommand: "true" }] }));
    try {
      const out = await new Promise<{ status: number | null; out: string }>((resolve, reject) => {
        const child = spawn(process.execPath, [CLI_BIN, "resume", "t1", "--apply-patch"], {
          cwd: repo,
          env: { PATH: process.env.PATH, AGENT_BRAIN_LANG: "tr", HOME: home, USERPROFILE: home, BRAIN_API_KEY: "abk_test", AGENT_BRAIN_URL: url },
          stdio: ["ignore", "pipe", "pipe"]
        });
        let o = "";
        child.stdout.on("data", (c) => (o += String(c)));
        child.stderr.on("data", (c) => (o += String(c)));
        child.on("error", reject);
        child.on("close", (status) => resolve({ status, out: o }));
      });
      assert.equal(out.status, 0, out.out);
      assert.ok(gets.length > 2, `pages: ${gets.length}`);
      assert.match(out.out, /sha256 [0-9a-f]{12} doğrulandı/);
      assert.ok(fs.readFileSync(path.join(repo, "a.txt"), "utf8").startsWith("değişti 0\n"));
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });
});
