import assert from "node:assert/strict";
import { it } from "node:test";
import { formatUsage } from "./usage-report.js";

const base = { since: "2026-01-01", counted_since: "2025-12-01", sessions: 4, landings: 2, memories_saved: 3, memories_retired: 1, tools: ["ask_agent", "memory_search", "wait_for_wake"], uses: {} };

it("says what was used, what never was, and since when it is known", () => {
  const text = formatUsage({ ...base, uses: { "note:lessons": 12, "mcp:ask_agent": 1, "mcp:memory_search": 30 } }, "tr");
  assert.match(text, /^ {6}12 {2}dosyanın eski dersi gösterildi$/m);
  assert.match(text, /30 {2}memory_search\n +1 {2}ask_agent/);
  assert.match(text, /Hiç çağrılmayan araçlar:\n +wait_for_wake$/);
  assert.match(text, /Hiç gerekmeyenler:[^]*aynı hatada dönen ajan uyarıldı/);
  assert.doesNotMatch(text, /Sayım/);
  assert.match(formatUsage({ ...base, counted_since: "2026-01-03" }, "tr"), /Sayım 2026-01-03 günü başladı/);
  const none = formatUsage({ ...base, counted_since: null }, "en");
  assert.match(none, /Counting has not begun/);
  assert.doesNotMatch(none, /[ğşıİ]/);
});
