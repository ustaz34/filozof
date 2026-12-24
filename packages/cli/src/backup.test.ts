import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { secretsInPatch } from "@agent-brain/shared";
import { exportProject, importProject } from "./backup.js";
import type { BackupRow, BrainClient } from "./client.js";

const rowsOf = (n: number): BackupRow[] => Array.from({ length: n }, (_, i) => ({ t: "memory_items", r: { id: `m${i}`, body: "satır\nsonu ğ" } }));

function fakeBrain(rows: BackupRow[], failAfter = Infinity) {
  const got: Array<{ import_id: string; rows: BackupRow[]; done?: boolean }> = [];
  const client = {
    async exportPage(cursor?: string) {
      const at = Number(cursor ?? 0);
      if (at >= failAfter) throw new Error("bağlantı koptu");
      const next = at + 400;
      return { schema_version: 23, rows: rows.slice(at, next), next_cursor: next < rows.length ? String(next) : null };
    },
    async importPage(p: { import_id: string; rows: BackupRow[]; done?: boolean }) {
      got.push(p);
      return { imported: p.rows.length, skipped: 0 };
    }
  } as unknown as BrainClient;
  return { client, got };
}

test("a backup written page by page is read back whole, with one id for one file", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ab-backup-"));
  const file = path.join(dir, "y.jsonl");
  const rows = rowsOf(1001);
  assert.equal((await exportProject(fakeBrain(rows).client, "p1", file)).rows, 1001);
  const a = fakeBrain([]);
  const b = fakeBrain([]);
  assert.deepEqual(await importProject(a.client, file), { from: "p1", imported: 1001, skipped: 0 });
  await importProject(b.client, file);
  assert.deepEqual(a.got.flatMap((p) => p.rows), rows);
  assert.deepEqual(a.got.map((p) => Boolean(p.done)), [false, false, true]);
  assert.equal(new Set([...a.got, ...b.got].map((p) => p.import_id)).size, 1);
});

test("an export that broke off leaves no file, and a cut file is refused before anything is sent", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ab-backup-"));
  const file = path.join(dir, "y.jsonl");
  await assert.rejects(exportProject(fakeBrain(rowsOf(1001), 400).client, "p1", file), /koptu/);
  assert.equal(fs.existsSync(file), false);
  await exportProject(fakeBrain(rowsOf(50)).client, "p1", file);
  const lines = fs.readFileSync(file, "utf8").trimEnd().split("\n");
  for (const cut of [lines.slice(0, 20), [...lines.slice(0, 20), lines.at(-1)!]]) {
    fs.writeFileSync(file, cut.join("\n") + "\n");
    const brain = fakeBrain([]);
    await assert.rejects(importProject(brain.client, file), /eksik/);
    assert.equal(brain.got.length, 0);
  }
});

test("a credential is found in the lines a patch adds, not in those it removes", () => {
  const key = "ghp_" + "a1B2".repeat(9);
  const patch = (sign: string) => `diff --git a/src/x.ts b/src/x.ts\n--- a/src/x.ts\n+++ b/src/x.ts\n@@ -1 +1 @@\n${sign}const t = "${key}";\n+const yol = "C:/Users/dev/x"; const tel = "0532 111 22 33";\n`;
  assert.deepEqual(secretsInPatch(patch("+")).map((s) => s.file), ["src/x.ts"]);
  assert.ok(!JSON.stringify(secretsInPatch(patch("+"))).includes(key));
  assert.deepEqual(secretsInPatch(patch("-")), []);
});
