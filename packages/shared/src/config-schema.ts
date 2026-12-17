import { z } from "zod";
import {
  DEFAULT_LANDING_TOKEN_TTL_SECONDS,
  DEFAULT_LEASE_TTL_SECONDS
} from "./types.js";

export const LaneModeSchema = z.enum(["parallel", "parallel-per-subdir", "serial"]);
export type LaneMode = z.infer<typeof LaneModeSchema>;

export const LaneConfigSchema = z.object({
  id: z.string().min(1).max(64),
  paths: z.array(z.string().min(1)).min(1),
  testCommand: z.string().min(1),
  mode: LaneModeSchema.default("parallel"),
  invalidatesAllLanes: z.boolean().optional().default(false)
});
export type LaneConfig = z.infer<typeof LaneConfigSchema>;

export const FlowConfigSchema = z.object({
  id: z.string().min(1).max(64),
  description: z.string().optional(),
  paths: z.array(z.string().min(1)).min(1)
});
export type FlowConfig = z.infer<typeof FlowConfigSchema>;

export const MemoryPolicySchema = z.object({
  managedRuleFiles: z.array(z.string().min(1)).default(["CLAUDE.md"]),
  nudgeOnLocalMemoryWrite: z.boolean().default(true),
  autoInjectSessionRule: z.boolean().default(true)
});
export type MemoryPolicy = z.infer<typeof MemoryPolicySchema>;

export const AgentBrainConfigSchema = z.object({
  projectId: z
    .string()
    .min(1)
    .max(128)
    .regex(/^[a-zA-Z0-9._-]+$/, "projectId may only contain letters, digits, '.', '_', and '-'"),
  defaultBranch: z.string().min(1).default("main"),
  workerUrl: z.string().url().optional(),
  lanes: z.array(LaneConfigSchema).min(1),
  hotAppendOnlyFiles: z.array(z.string()).optional().default([]),
  leaseTtlSeconds: z.number().int().min(30).max(86_400).default(DEFAULT_LEASE_TTL_SECONDS),
  landingTokenTtlSeconds: z
    .number()
    .int()
    .min(60)
    .max(600)
    .default(DEFAULT_LANDING_TOKEN_TTL_SECONDS),
  memoryPolicy: MemoryPolicySchema.optional().default({
    managedRuleFiles: ["CLAUDE.md"],
    nudgeOnLocalMemoryWrite: true,
    autoInjectSessionRule: true
  }),
  flows: z.array(FlowConfigSchema).optional().default([])
});

export type AgentBrainConfig = z.infer<typeof AgentBrainConfigSchema>;

/**
 * Normalizes an already repo-relative path: `\` -> `/`, leading `./` removed, trimmed.
 *
 * Behaviour change (#1): absolute inputs are NOT turned into fake relative paths any more.
 * Before, `/home/user/repo/src/a.ts` became `home/user/repo/src/a.ts`, which silently never
 * matched anything. Now POSIX absolute paths keep their leading `/` (and Windows paths keep
 * their drive / UNC prefix), so they can never collide with a repo-relative key. Callers that
 * receive paths from Claude Code (hooks, MCP arguments) must convert them with
 * `toRepoRelativePath` (paths.ts) first.
 */
export function normalizeRepoPath(filePath: string): string {
  let out = filePath.trim().replace(/\\/g, "/");
  while (out.startsWith("./")) {
    out = out.slice(2);
  }
  return out;
}

/** Glob patterns are always repo-anchored: a leading `/` or `./` is dropped. */
function normalizeGlobPattern(pattern: string): string {
  let out = normalizeRepoPath(pattern);
  while (out.startsWith("/")) {
    out = out.slice(1);
  }
  return out;
}

/**
 * Lightweight, linear-safe glob matcher designed for <1ms Worker CPU budget.
 * Supports `**`, `*`, `?`, and exact file/folder paths.
 */
export function matchGlob(pattern: string, rawPath: string): boolean {
  const normPattern = normalizeGlobPattern(pattern);
  const normPath = normalizeRepoPath(rawPath);

  if (normPattern === "**" || normPattern === "**/*") {
    return normPath.length > 0;
  }
  if (!normPattern.includes("*") && !normPattern.includes("?")) {
    return normPath === normPattern;
  }

  let regexStr = "^";
  for (let i = 0; i < normPattern.length; i++) {
    const ch = normPattern[i]!;
    if (ch === "*") {
      const next = normPattern[i + 1];
      const afterNext = normPattern[i + 2];
      if (next === "*") {
        if (afterNext === "/") {
          regexStr += "(?:.*/)?";
          i += 2;
        } else {
          regexStr += ".*";
          i += 1;
        }
      } else {
        regexStr += "[^/]*";
      }
    } else if (ch === "?") {
      regexStr += "[^/]";
    } else if ("+.^$|()[]{}\\".includes(ch)) {
      regexStr += "\\" + ch;
    } else {
      regexStr += ch;
    }
  }
  regexStr += "$";

  return new RegExp(regexStr).test(normPath);
}

export interface LaneClassification {
  primaryLane: LaneConfig;
  matchedLanes: LaneConfig[];
  effectiveLockKey: string;
  testCommands: string[];
  hotAppendOnlyMatches: string[];
  unmatchedFiles: string[];
  invalidatesAllLanes: boolean;
}

function extractSubdirLockKey(lane: LaneConfig, matchedFiles: string[]): string {
  const subdirs = new Set<string>();
  for (const file of matchedFiles) {
    const norm = normalizeRepoPath(file);
    let subdir = norm.split("/")[0] ?? "root";
    for (const pat of lane.paths) {
      const normPat = normalizeRepoPath(pat);
      const wildcardIdx = normPat.indexOf("*");
      const basePrefix =
        wildcardIdx >= 0 ? normPat.slice(0, wildcardIdx).replace(/\/$/, "") : normPat;
      if (basePrefix && norm.startsWith(basePrefix + "/")) {
        const rest = norm.slice(basePrefix.length + 1);
        const firstSeg = rest.split("/")[0];
        if (firstSeg) {
          subdir = `${basePrefix}/${firstSeg}`;
          break;
        }
      }
    }
    subdirs.add(subdir);
  }
  if (subdirs.size === 1) {
    return `${lane.id}:${Array.from(subdirs)[0]}`;
  }
  return `${lane.id}:*`;
}

export function classifyChangedFiles(
  config: AgentBrainConfig,
  changedFiles: string[]
): LaneClassification {
  const normalizedFiles = changedFiles.map(normalizeRepoPath).filter(Boolean);
  const laneHits = new Map<string, { lane: LaneConfig; files: string[] }>();
  const unmatchedFiles: string[] = [];

  for (const file of normalizedFiles) {
    let matchedAny = false;
    for (const lane of config.lanes) {
      if (lane.paths.some((p) => matchGlob(p, file))) {
        matchedAny = true;
        const existing = laneHits.get(lane.id);
        if (existing) {
          existing.files.push(file);
        } else {
          laneHits.set(lane.id, { lane, files: [file] });
        }
      }
    }
    if (!matchedAny) {
      unmatchedFiles.push(file);
    }
  }

  const hotAppendOnlyMatches = normalizedFiles.filter((file) =>
    (config.hotAppendOnlyFiles ?? []).some((pat) => matchGlob(pat, file))
  );

  // Fallback lane if files didn't match explicit lanes: prefer a core/serial lane, else last lane
  const fallbackLane =
    config.lanes.find((l) => l.invalidatesAllLanes || l.mode === "serial") ??
    config.lanes[config.lanes.length - 1]!;

  if (laneHits.size === 0) {
    return {
      primaryLane: fallbackLane,
      matchedLanes: [fallbackLane],
      effectiveLockKey: fallbackLane.mode === "serial" ? "__GLOBAL_SERIAL__" : fallbackLane.id,
      testCommands: [fallbackLane.testCommand],
      hotAppendOnlyMatches,
      unmatchedFiles,
      invalidatesAllLanes: Boolean(fallbackLane.invalidatesAllLanes)
    };
  }

  const matchedEntries = Array.from(laneHits.values());
  // If unmatched files exist alongside matched files, include fallback core/serial lane for safety
  if (unmatchedFiles.length > 0 && !laneHits.has(fallbackLane.id)) {
    matchedEntries.push({ lane: fallbackLane, files: unmatchedFiles });
  }

  const matchedLanes = matchedEntries.map((e) => e.lane);
  const invalidatingLane = matchedLanes.find((l) => l.invalidatesAllLanes);
  const serialLane = matchedLanes.find((l) => l.mode === "serial");
  const primaryLane = invalidatingLane ?? serialLane ?? matchedLanes[0]!;

  let effectiveLockKey = primaryLane.id;
  if (primaryLane.invalidatesAllLanes || primaryLane.mode === "serial") {
    effectiveLockKey = "__GLOBAL_SERIAL__";
  } else if (matchedLanes.length > 1) {
    effectiveLockKey = matchedLanes
      .map((l) => l.id)
      .sort()
      .join("+");
  } else if (primaryLane.mode === "parallel-per-subdir") {
    const filesForLane = laneHits.get(primaryLane.id)?.files ?? normalizedFiles;
    effectiveLockKey = extractSubdirLockKey(primaryLane, filesForLane);
  }

  const testCommands = Array.from(new Set(matchedLanes.map((l) => l.testCommand)));

  return {
    primaryLane,
    matchedLanes,
    effectiveLockKey,
    testCommands,
    hotAppendOnlyMatches,
    unmatchedFiles,
    invalidatesAllLanes: matchedLanes.some((l) => Boolean(l.invalidatesAllLanes))
  };
}
