// #26: a landing in a shared helper dir (`_shared`, lock key `functions:*`) must force
// re-verification of a function sub-directory landing based before it, and vice versa.
import { AgentBrainConfigSchema } from "@agent-brain/shared";
import { describe, expect, it } from "vitest";
import {
  computeEffectiveLandingRules,
  evaluateReverifyRequirement,
  type LandedCommitRecord
} from "../src/landing/lanes.js";

const cfg = AgentBrainConfigSchema.parse({
  projectId: "shop",
  lanes: [
    { id: "web", paths: ["src/**"], testCommand: "npm run check" },
    { id: "functions", paths: ["supabase/functions/**"], testCommand: "deno", mode: "parallel-per-subdir" }
  ]
});

function commit(sha: string, files: string[]): LandedCommitRecord {
  const rules = computeEffectiveLandingRules(cfg, "functions", files);
  return {
    seq: 1,
    sha,
    parent_base_sha: "base",
    lane_id: "functions",
    lock_key: rules.effectiveLockKey,
    invalidates_all: rules.invalidatesAll ? 1 : 0,
    changed_files_json: JSON.stringify(files),
    session_id: "s",
    created_at: 0
  };
}

function evaluate(files: string[], landed: LandedCommitRecord[]) {
  const rules = computeEffectiveLandingRules(cfg, "functions", files);
  return evaluateReverifyRequirement({
    baseSha: "base",
    latestMainSha: landed[landed.length - 1]!.sha,
    commitsAfterBase: landed,
    baseShaKnownInHistory: true,
    requestedLaneId: "functions",
    effectiveLockKey: rules.effectiveLockKey,
    normalizedFiles: rules.normalizedFiles,
    laneMode: "parallel-per-subdir"
  });
}

describe("parallel-per-subdir shared helper dirs", () => {
  it("_shared landing forces a dependent function to re-verify", () => {
    const landed = [commit("sha_shared", ["supabase/functions/_shared/cors.ts"])];
    expect(landed[0]!.lock_key).toBe("functions:*");
    const r = evaluate(["supabase/functions/foo/index.ts"], landed);
    expect(r.reverifyRequired).toBe(true);
  });

  it("a function landing forces a _shared change to re-verify", () => {
    const landed = [commit("sha_foo", ["supabase/functions/foo/index.ts"])];
    expect(evaluate(["supabase/functions/_shared/cors.ts"], landed).reverifyRequired).toBe(true);
  });

  it("independent function sub-directories still land in parallel", () => {
    const landed = [commit("sha_bar", ["supabase/functions/bar/index.ts"])];
    expect(evaluate(["supabase/functions/foo/index.ts"], landed).reverifyRequired).toBe(false);
  });
});
