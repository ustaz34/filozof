import { plural, say } from "@agent-brain/shared";
import crypto from "node:crypto";
import fs from "node:fs";
import readline from "node:readline";
import type { BrainClient, BackupRow } from "./client.js";

/** A page of an import: rows and bytes well under the worker's body limit. */
const IMPORT_ROWS = 500;
const IMPORT_BYTES = 4 * 1024 * 1024;

/** Writes the whole project as JSON lines. The file appears under its name only when it is complete. */
export async function exportProject(client: BrainClient, projectId: string, file: string): Promise<{ rows: number; missing: string[] }> {
  const part = `${file}.part`;
  const missing: string[] = [];
  let rows = 0;
  const fd = fs.openSync(part, "w", 0o600);
  try {
    let cursor: string | undefined;
    do {
      const page = await client.exportPage(cursor);
      if (cursor === undefined) {
        fs.writeSync(fd, JSON.stringify({ agent_brain_backup: 1, project_id: projectId, schema_version: page.schema_version, exported_at: new Date().toISOString() }) + "\n");
      }
      for (const row of page.rows) {
        if (row.t === "~r2" && row.r.data === null) missing.push(String(row.r.key));
        fs.writeSync(fd, JSON.stringify(row) + "\n");
        rows++;
      }
      cursor = page.next_cursor ?? undefined;
    } while (cursor);
    fs.writeSync(fd, JSON.stringify({ end: true, rows }) + "\n");
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(part, file);
  return { rows, missing };
}

/** Lines of a backup, checked from its first to its last before anything is sent. */
async function readBackup(file: string, onRow: (line: string) => Promise<void> | void): Promise<{ from: string; rows: number }> {
  let from: string | null = null;
  let end: number | null = null;
  let rows = 0;
  for await (const line of readline.createInterface({ input: fs.createReadStream(file, "utf8"), crlfDelay: Infinity })) {
    if (!line) continue;
    if (from === null) {
      const head = JSON.parse(line) as { agent_brain_backup?: number; project_id?: string };
      if (head.agent_brain_backup !== 1) throw new Error(say("Bu dosya bir Trunkmates yedeği değil.", "This file is not a Trunkmates backup."));
      from = head.project_id ?? "?";
    } else if (line.startsWith('{"end":true')) {
      end = (JSON.parse(line) as { rows: number }).rows;
    } else {
      rows++;
      await onRow(line);
    }
  }
  if (from === null || end !== rows) throw new Error(say(
    `Yedek dosyası eksik: ${end ?? "?"} kayıt olmalıydı, ${rows} kayıt var. Hiçbir şey alınmadı.`,
    `The backup file is incomplete: it should have ${plural(end ?? "?", "record")} and has ${rows}. Nothing was imported.`
  ));
  return { from, rows };
}

export async function importProject(client: BrainClient, file: string): Promise<{ from: string; imported: number; skipped: number }> {
  const hash = crypto.createHash("sha256");
  await readBackup(file, (line) => void hash.update(line));
  // The same file gives the same id: an import that was cut off can be run again.
  const import_id = hash.digest("hex").slice(0, 32);
  let imported = 0;
  let skipped = 0;
  let rows: BackupRow[] = [];
  let bytes = 0;
  const send = async (done?: boolean) => {
    const res = await client.importPage({ import_id, rows, done });
    imported += res.imported;
    skipped += res.skipped;
    rows = [];
    bytes = 0;
  };
  const { from } = await readBackup(file, async (line) => {
    if (rows.length > 0 && (rows.length >= IMPORT_ROWS || bytes + line.length > IMPORT_BYTES)) await send();
    rows.push(JSON.parse(line) as BackupRow);
    bytes += line.length;
  });
  await send(true);
  return { from, imported, skipped };
}
