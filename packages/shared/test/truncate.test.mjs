// #18 handoff strings are bounded, with visible markers, never splitting a UTF-8 character.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  HANDOFF_LIMITS,
  HandoffSnapshotSchema,
  capHandoffSnapshot,
  truncateUtf8End,
  truncateUtf8Middle,
  utf8ByteLength
} from "../dist/index.js";

const bytes = (s) => Buffer.byteLength(s, "utf8");

test("utf8ByteLength matches Buffer.byteLength", () => {
  for (const s of ["", "abc", "ışık İade", "😀x", "\u0000"]) assert.equal(utf8ByteLength(s), bytes(s));
});

test("truncateUtf8Middle keeps head and tail, adds marker, respects byte cap", () => {
  const lines = Array.from({ length: 50000 }, (_, i) => `ok ${i} - adım geçti ✓`);
  const out = `${lines.join("\n")}\nTOPLAM: 3 başarısız`;
  const cut = truncateUtf8Middle(out, 8192);
  assert.ok(bytes(cut) <= 8192, `${bytes(cut)} bytes`);
  assert.ok(cut.startsWith("ok 0 - "));
  assert.ok(cut.endsWith("TOPLAM: 3 başarısız"), "summary at the end survives");
  assert.match(cut, /…\[kırpıldı: \d+ bayt atlandı\]…/);
  assert.ok(!cut.includes("\uFFFD"));
  assert.equal(Buffer.from(cut, "utf8").toString("utf8"), cut, "valid UTF-8");
  assert.equal(truncateUtf8Middle("kısa", 8192), "kısa");
});

test("truncateUtf8End never splits multi-byte or astral characters", () => {
  for (let max = 0; max < 120; max++) {
    const cut = truncateUtf8End("ğüşıöç😀".repeat(50), max);
    assert.ok(bytes(cut) <= max, `max ${max} got ${bytes(cut)}`);
    assert.ok(!/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(cut), "no lone high surrogate");
  }
});

const base = () =>
  HandoffSnapshotSchema.parse({
    task_id: "t1",
    original_goal: "Ödeme akışını düzelt",
    current_cursor: { phase: "testing", active_file: "src/a.ts", next_immediate_action: "testi çalıştır" },
    dead_ends_do_not_repeat: ["x"],
    files_touched_and_learned: [{ path: "src/a.ts", note: "not" }],
    workspace_ref: { base_main_sha: "a".repeat(40), last_test_output: "PASS" },
    updated_at: 1
  });

test("capHandoffSnapshot leaves small snapshots unchanged", () => {
  const s = base();
  assert.deepEqual(capHandoffSnapshot(s), s);
});

test("capHandoffSnapshot bounds a 5 MB test output and huge lists", () => {
  const s = base();
  s.workspace_ref.last_test_output = "x".repeat(5 * 1024 * 1024) + "\n2 failed";
  s.original_goal = "ğ".repeat(100000);
  s.current_cursor.next_immediate_action = "a".repeat(100000);
  s.dead_ends_do_not_repeat = Array.from({ length: 500 }, (_, i) => `deneme ${i} ` + "z".repeat(5000));
  s.files_touched_and_learned = Array.from({ length: 1000 }, (_, i) => ({ path: `src/f${i}.ts`, note: "n".repeat(5000) }));
  const c = capHandoffSnapshot(s);
  const L = HANDOFF_LIMITS;
  assert.ok(bytes(c.workspace_ref.last_test_output) <= L.last_test_output_bytes);
  assert.ok(c.workspace_ref.last_test_output.endsWith("2 failed"));
  assert.ok(bytes(c.original_goal) <= L.original_goal_bytes);
  assert.match(c.original_goal, /kırpıldı/);
  assert.ok(bytes(c.current_cursor.next_immediate_action) <= L.next_immediate_action_bytes);
  assert.equal(c.dead_ends_do_not_repeat.length, L.dead_ends_max_items);
  assert.match(c.dead_ends_do_not_repeat[0], /481 kayıt daha atlandı/);
  assert.ok(c.dead_ends_do_not_repeat.at(-1).startsWith("deneme 499 "), "newest kept");
  assert.equal(c.files_touched_and_learned.length, L.files_touched_max_items);
  assert.equal(c.files_touched_and_learned.at(-1).path, "src/f999.ts");
  for (const f of c.files_touched_and_learned) assert.ok(bytes(f.note) <= L.file_note_bytes);
  const total = bytes(JSON.stringify(c));
  assert.ok(total < 64 * 1024, `whole snapshot ${total} bytes`);
  HandoffSnapshotSchema.parse(c); // still valid
  assert.deepEqual(capHandoffSnapshot(c), c, "idempotent");
  assert.equal(s.workspace_ref.last_test_output.length > 5e6, true, "input not mutated");
});
