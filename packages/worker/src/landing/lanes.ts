import {
  type AgentBrainConfig,
  type MissingDependency,
  classifyChangedFiles,
  lockKeysConflict,
  normalizeRepoPath
} from "@agent-brain/shared";

export type LandedCommitRecord = {
  seq: number;
  sha: string;
  parent_base_sha: string;
  lane_id: string;
  lock_key: string;
  invalidates_all: number;
  changed_files_json: string;
  session_id: string;
  created_at: number;
};

export interface ReverifyEvaluation {
  reverifyRequired: boolean;
  reason?: string;
  effectiveLockKey: string;
  invalidatesAll: boolean;
}

export function computeEffectiveLandingRules(
  config: AgentBrainConfig | null,
  requestedLaneId: string,
  changedFiles: string[]
): { effectiveLockKey: string; invalidatesAll: boolean; normalizedFiles: string[] } {
  const normalizedFiles = changedFiles.map(normalizeRepoPath).filter(Boolean);

  if (config) {
    const classified = classifyChangedFiles(config, normalizedFiles);
    const explicitLane = config.lanes.find((l) => l.id === requestedLaneId);
    const invalidatesAll =
      classified.invalidatesAllLanes || Boolean(explicitLane?.invalidatesAllLanes);
    const isSerial =
      invalidatesAll ||
      classified.primaryLane.mode === "serial" ||
      explicitLane?.mode === "serial";
    const effectiveLockKey = isSerial ? "__GLOBAL_SERIAL__" : classified.effectiveLockKey;
    return {
      effectiveLockKey,
      invalidatesAll,
      normalizedFiles
    };
  }

  // Fallback heuristics when `.agent-brain.json` has not been pushed to DO yet
  const isCore = requestedLaneId === "core" || requestedLaneId === "global";
  return {
    effectiveLockKey: isCore ? "__GLOBAL_SERIAL__" : requestedLaneId,
    invalidatesAll: isCore,
    normalizedFiles
  };
}

/**
 * Evaluates whether commits landed on `main` after `baseSha` require the caller
 * to rebase and re-run lane tests before receiving a Landing Token.
 */
export function evaluateReverifyRequirement(params: {
  baseSha: string;
  latestMainSha: string | null;
  originMainSha?: string | null;
  commitsAfterBase: LandedCommitRecord[];
  baseShaKnownInHistory: boolean;
  requestedLaneId: string;
  effectiveLockKey: string;
  normalizedFiles: string[];
  laneMode?: "parallel" | "parallel-per-subdir" | "serial";
}): ReverifyEvaluation {
  const {
    baseSha,
    latestMainSha,
    originMainSha,
    commitsAfterBase,
    baseShaKnownInHistory,
    requestedLaneId,
    effectiveLockKey,
    normalizedFiles,
    laneMode
  } = params;

  // 1. Caller provided current origin/main SHA:
  if (originMainSha) {
    // If agent has already rebased & re-tested onto current origin/main (baseSha === originMainSha),
    // there are zero unverified commits on origin/main — prevents infinite reverify loops after external pushes.
    if (baseSha === originMainSha) {
      return {
        reverifyRequired: false,
        effectiveLockKey,
        invalidatesAll: effectiveLockKey === "__GLOBAL_SERIAL__"
      };
    }

    // External push detected (origin/main diverged from DO's latest_main_sha) AND agent is still behind origin/main
    if (latestMainSha && originMainSha !== latestMainSha) {
      return {
        reverifyRequired: true,
        reason: `Dış push tespit edildi: origin/main (${originMainSha.slice(0, 8)}) DO kaydından (${latestMainSha.slice(0, 8)}) farklı ve çalışma tabanınız (${baseSha.slice(0, 8)}) geride. Güncel main üzerine rebase yapıp testleri tekrarlayın.`,
        effectiveLockKey,
        invalidatesAll: effectiveLockKey === "__GLOBAL_SERIAL__"
      };
    }

    // First land (latestMainSha === null) but agent's baseSha is behind origin/main
    if (!latestMainSha) {
      return {
        reverifyRequired: true,
        reason: `base_sha (${baseSha.slice(0, 8)}) güncel origin/main (${originMainSha.slice(0, 8)}) ile eşleşmiyor.`,
        effectiveLockKey,
        invalidatesAll: effectiveLockKey === "__GLOBAL_SERIAL__"
      };
    }
  }

  if (!latestMainSha || baseSha === latestMainSha) {
    return {
      reverifyRequired: false,
      effectiveLockKey,
      invalidatesAll: effectiveLockKey === "__GLOBAL_SERIAL__"
    };
  }

  // Fail-safe when base_sha is not found in DO's landed_commits history (external push or unrecorded history)
  if (!baseShaKnownInHistory) {
    return {
      reverifyRequired: true,
      reason: `base_sha (${baseSha.slice(0, 8)}) DO iniş geçmişinde bulunamadı (CLI dışı push veya eski taban); güncel main (${latestMainSha.slice(0, 8)}) üzerinde yeniden doğrulama gerekiyor.`,
      effectiveLockKey,
      invalidatesAll: effectiveLockKey === "__GLOBAL_SERIAL__"
    };
  }

  const fileSet = new Set(normalizedFiles);

  for (const commit of commitsAfterBase) {
    if (commit.invalidates_all === 1) {
      return {
        reverifyRequired: true,
        reason: `base_sha sonrasında tüm şeritleri geçersiz kılan '${commit.lane_id}' şeridi (${commit.sha.slice(0, 8)}) indi.`,
        effectiveLockKey,
        invalidatesAll: effectiveLockKey === "__GLOBAL_SERIAL__"
      };
    }

    if (laneMode === "serial" && commit.lane_id === requestedLaneId) {
      return {
        reverifyRequired: true,
        reason: `Seri moddaki '${requestedLaneId}' şeridine yeni bir commit (${commit.sha.slice(0, 8)}) indi.`,
        effectiveLockKey,
        invalidatesAll: effectiveLockKey === "__GLOBAL_SERIAL__"
      };
    }

    // lane:* (shared helper dir / several sub-dirs) overlaps every lane:<subdir> key (#26)
    if (laneMode === "parallel-per-subdir" && lockKeysConflict(commit.lock_key, effectiveLockKey)) {
      return {
        reverifyRequired: true,
        reason: `Aynı alt dizin şeridine ('${effectiveLockKey}') yeni bir commit (${commit.sha.slice(0, 8)}) indi.`,
        effectiveLockKey,
        invalidatesAll: effectiveLockKey === "__GLOBAL_SERIAL__"
      };
    }

    let commitFiles: string[] = [];
    try {
      commitFiles = JSON.parse(commit.changed_files_json) as string[];
    } catch {
      commitFiles = [];
    }

    const overlapping = commitFiles.map(normalizeRepoPath).filter((f) => fileSet.has(f));
    if (overlapping.length > 0) {
      return {
        reverifyRequired: true,
        reason: `base_sha sonrasında aynı dosya(lar) değişti (${overlapping.slice(0, 3).join(", ")}) [commit ${commit.sha.slice(0, 8)}].`,
        effectiveLockKey,
        invalidatesAll: effectiveLockKey === "__GLOBAL_SERIAL__"
      };
    }
  }

  return {
    reverifyRequired: false,
    effectiveLockKey,
    invalidatesAll: effectiveLockKey === "__GLOBAL_SERIAL__"
  };
}

/**
 * Checks whether all dependencies (task_id or contract_id) in a task's `depends_on_json`
 * have reached the `'landed'` state before allowing a Landing Token to be granted.
 */
export function evaluateMissingDependencies(params: {
  dependsOn: string[];
  taskStatusById: Map<string, string>;
  contractStatusById: Map<string, string>;
}): MissingDependency[] {
  const { dependsOn, taskStatusById, contractStatusById } = params;
  const missing: MissingDependency[] = [];

  for (const rawId of dependsOn) {
    const depId = rawId.trim();
    if (!depId) continue;

    if (contractStatusById.has(depId)) {
      const status = contractStatusById.get(depId)!;
      if (status !== "landed") {
        missing.push({ id: depId, kind: "contract", current_status: status });
      }
      continue;
    }

    if (taskStatusById.has(depId)) {
      const status = taskStatusById.get(depId)!;
      if (status !== "landed") {
        missing.push({ id: depId, kind: "task", current_status: status });
      }
      continue;
    }

    // Referenced dependency has not even been registered/published yet -> fail-safe block
    missing.push({ id: depId, kind: "task", current_status: "not_found" });
  }

  return missing;
}

/**
 * Detects direct or transitive dependency cycles (including contract-mediated cycles:
 * e.g. task-A -> contract-B (owned by task-B) -> task-B -> task-A).
 * Returns the cycle path if a cycle would be created, or null if acyclic.
 */
export function detectDependencyCycle(params: {
  taskId: string;
  proposedDeps: string[];
  taskDepsById: Map<string, string[]>;
  contractOwnerById: Map<string, string>;
}): string[] | null {
  const { taskId, proposedDeps, taskDepsById, contractOwnerById } = params;

  const resolveTargetTask = (depId: string): string => {
    return contractOwnerById.get(depId) ?? depId;
  };

  const getNextTasks = (currentTask: string): string[] => {
    const rawDeps =
      currentTask === taskId ? proposedDeps : (taskDepsById.get(currentTask) ?? []);
    return rawDeps.map((d) => resolveTargetTask(d.trim())).filter(Boolean);
  };

  // DFS from taskId following proposed edges; if we can reach taskId again, we have a cycle.
  const visited = new Set<string>();
  const path: string[] = [taskId];

  const dfs = (node: string): string[] | null => {
    for (const next of getNextTasks(node)) {
      if (next === taskId) {
        return [...path, taskId];
      }
      if (visited.has(next)) {
        continue;
      }
      visited.add(next);
      path.push(next);
      const found = dfs(next);
      if (found) return found;
      path.pop();
    }
    return null;
  };

  return dfs(taskId);
}
