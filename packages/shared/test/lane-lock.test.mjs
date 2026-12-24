// #26 parallel-per-subdir must not give shared helper dirs (Supabase `_shared`) their own lock.
import { test } from "node:test";
import assert from "node:assert/strict";
import { AgentBrainConfigSchema, classifyChangedFiles, lockKeysConflict, GLOBAL_SERIAL_LOCK_KEY } from "../dist/index.js";

function cfg(fnLane = {}) {
  return AgentBrainConfigSchema.parse({
    projectId: "shop",
    lanes: [
      { id: "web", paths: ["src/**"], testCommand: "npm run check" },
      { id: "functions", paths: ["supabase/functions/**"], testCommand: "deno", mode: "parallel-per-subdir", ...fnLane },
      { id: "core", paths: ["supabase/migrations/**", "shared/**"], testCommand: "t", mode: "serial", invalidatesAllLanes: true }
    ]
  });
}

test("ordinary function sub-directories keep their own lock", () => {
  assert.equal(classifyChangedFiles(cfg(), ["supabase/functions/foo/index.ts"]).effectiveLockKey, "functions:supabase/functions/foo");
  assert.equal(
    classifyChangedFiles(cfg(), ["supabase/functions/foo/index.ts", "supabase/functions/bar/index.ts"]).effectiveLockKey,
    "functions:*"
  );
});

test("a change in _shared locks the whole lane by default", () => {
  const c = classifyChangedFiles(cfg(), ["supabase/functions/_shared/cors.ts"]);
  assert.equal(c.effectiveLockKey, "functions:*");
  assert.equal(c.invalidatesAllLanes, false);
  assert.equal(classifyChangedFiles(cfg(), ["supabase/functions/_shared/cors.ts", "supabase/functions/foo/index.ts"]).effectiveLockKey, "functions:*");
  assert.ok(lockKeysConflict("functions:*", "functions:supabase/functions/foo"));
});

test("a file directly in the lane base dir (deno.json) locks the whole lane", () => {
  assert.equal(classifyChangedFiles(cfg(), ["supabase/functions/deno.json"]).effectiveLockKey, "functions:*");
});

test("sharedSubdirs is configurable and sharedSubdirLock=global serializes everything", () => {
  const custom = cfg({ sharedSubdirs: ["_shared", "_lib", "supabase/functions/common/**"] });
  assert.equal(classifyChangedFiles(custom, ["supabase/functions/_lib/x.ts"]).effectiveLockKey, "functions:*");
  assert.equal(classifyChangedFiles(custom, ["supabase/functions/common/x.ts"]).effectiveLockKey, "functions:*");
  assert.equal(classifyChangedFiles(custom, ["supabase/functions/foo/x.ts"]).effectiveLockKey, "functions:supabase/functions/foo");
  const none = cfg({ sharedSubdirs: [] });
  assert.equal(classifyChangedFiles(none, ["supabase/functions/_shared/x.ts"]).effectiveLockKey, "functions:supabase/functions/_shared");
  const global = cfg({ sharedSubdirLock: "global" });
  const g = classifyChangedFiles(global, ["supabase/functions/_shared/cors.ts"]);
  assert.equal(g.effectiveLockKey, GLOBAL_SERIAL_LOCK_KEY);
  assert.equal(g.invalidatesAllLanes, true);
});

test("wildcard in the middle of a lane pattern still yields the right sub-directory", () => {
  const c = AgentBrainConfigSchema.parse({
    projectId: "p",
    lanes: [{ id: "pay", paths: ["supabase/functions/iyzico-*/**", "supabase/functions/_shared/**"], testCommand: "t", mode: "parallel-per-subdir" }]
  });
  assert.equal(classifyChangedFiles(c, ["supabase/functions/iyzico-pay/index.ts"]).effectiveLockKey, "pay:supabase/functions/iyzico-pay");
  assert.equal(classifyChangedFiles(c, ["supabase/functions/_shared/iyzico.ts"]).effectiveLockKey, "pay:*");
});

test("lockKeysConflict", () => {
  assert.ok(lockKeysConflict("a:x", "a:x"));
  assert.ok(!lockKeysConflict("a:x", "a:y"));
  assert.ok(lockKeysConflict("a:*", "a:y"));
  assert.ok(lockKeysConflict("a:y", "a:*"));
  assert.ok(lockKeysConflict("a", "a:y"));
  assert.ok(lockKeysConflict("a+b", "b:z"));
  assert.ok(!lockKeysConflict("a+b", "c:z"));
  assert.ok(!lockKeysConflict("a:*", "b:*"));
  assert.ok(lockKeysConflict(GLOBAL_SERIAL_LOCK_KEY, "b:z"));
  assert.ok(lockKeysConflict("b", GLOBAL_SERIAL_LOCK_KEY));
});
