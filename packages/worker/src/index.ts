import {
  AgentBrainConfigSchema,
  BrainEventTypeSchema,
  ClaimSeveritySchema,
  CodeEdgeTypeSchema,
  CodeNodeTypeSchema,
  ContractStatusSchema,
  DeadEndStatusSchema,
  ExtensionKindSchema,
  ExtensionReviewStatusSchema,
  HandoffSnapshotSchema,
  MemoryCategorySchema,
  PROTOCOL_VERSION,
  SessionEnvironmentSchema,
  UpgradeProposalStatusSchema,
  WakeTargetKindSchema
} from "@agent-brain/shared";
import { z } from "zod";
import { ProjectBrainDO } from "./brain-do.js";
import type { Env } from "./env.js";
import { handleHookRequest } from "./hooks/handler.js";
import { RetentionPolicyPatchSchema } from "./brain/retention.js";
import { handleMcpRequest } from "./mcp/handler.js";
import {
  checkWakeSecretEnvName,
  checkWebhookUrl,
  parseAllowedWebhookHosts
} from "./security/webhook-policy.js";
import {
  extractBearerToken,
  verifyBrainApiKey,
  verifyDashboardAuth,
  verifyDashboardTokenValue
} from "./security/auth.js";
import {
  classifyError,
  decodeParam,
  isProjectAllowed,
  readJson,
  validateProjectId
} from "./security/request-policy.js";

export { ProjectBrainDO };

const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
  "Access-Control-Allow-Headers":
    "Content-Type, Authorization, X-Dashboard-Token, X-Session-Id, Mcp-Session-Id, Mcp-Protocol-Version"
};

function withCors(response: Response): Response {
  const headers = new Headers(response.headers);
  for (const [k, v] of Object.entries(CORS_HEADERS)) {
    if (!headers.has(k)) {
      headers.set(k, v);
    }
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
    ...(response.webSocket ? { webSocket: response.webSocket } : {})
  });
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      ...CORS_HEADERS
    }
  });
}

/**
 * Per-request bounds for POST graph/sync (#17). Embedding is deferred to the DO alarm queue, so a
 * request only does SQLite writes; these caps keep one request's CPU bounded. A 500-file chunk
 * (~1,500 edges on Loop: 47k edges / 15k files) is far below them.
 */
const GRAPH_SYNC_MAX_NODES = 2000;
const GRAPH_SYNC_MAX_EDGES = 20000;

function errorToResponse(err: unknown, route: string): Response {
  const result = classifyError(err);
  if (result.log) {
    const e = err as { name?: string; message?: string; stack?: string } | null;
    console.error(
      JSON.stringify({
        level: "error",
        route,
        request_id: result.requestId,
        name: e?.name,
        error: e?.message ?? String(err),
        stack: e?.stack
      })
    );
  }
  return jsonResponse(result.body, result.status);
}

/** Canonical JSON (sorted keys) so two equal configs compare equal regardless of key order. */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    return `{${Object.keys(obj)
      .filter((k) => obj[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

/**
 * Route authorization classes (#32):
 * - "human": DASHBOARD_TOKEN only. BRAIN_API_KEY (held by every agent) gets 403, so an agent
 *   cannot approve its own playbook/upgrade, change retention, prune or re-embed everything.
 * - "config": PUT config. DASHBOARD_TOKEN always; BRAIN_API_KEY only to bootstrap (no config
 *   stored yet) or to re-send the identical config (`agent-brain land` syncs before landing).
 * - "dashboard": DASHBOARD_TOKEN or BRAIN_API_KEY (read views and memory management).
 * - "agent": BRAIN_API_KEY (coordination routes used by CLI / hooks).
 */
type RouteAuthClass = "human" | "config" | "dashboard" | "agent";

function classifyRoute(method: string, subPath: string, url: URL): RouteAuthClass {
  if (
    (method === "PATCH" && /^extensions\/[^/]+\/review$/.test(subPath)) ||
    (method === "GET" && subPath === "extensions" && url.searchParams.get("include_unreviewed") === "1") ||
    (method === "PATCH" && /^upgrades\/[^/]+$/.test(subPath)) ||
    (method === "PUT" && subPath === "retention") ||
    (method === "POST" && subPath === "maintenance/prune") ||
    (method === "POST" && subPath === "memory/reindex-vectors")
  ) {
    return "human";
  }
  if (method === "PUT" && subPath === "config") return "config";
  if (
    // Read-only settings: the human admin reads what they are about to change.
    (method === "GET" && (subPath === "retention" || subPath === "config")) ||
    subPath === "snapshot" ||
    subPath === "radar" ||
    // Session list is a read view like the radar; POST sessions (register) stays an agent route.
    (method === "GET" && subPath === "sessions") ||
    subPath === "events" ||
    subPath === "contracts" ||
    subPath.startsWith("upgrades") ||
    subPath.startsWith("memory")
  ) {
    return "dashboard";
  }
  return "agent";
}

async function handleRestApi(
  request: Request,
  env: Env,
  projectId: string,
  subPath: string
): Promise<Response> {
  const stub = env.PROJECT_BRAIN.getByName(projectId);
  const url = new URL(request.url);

  const presented = extractBearerToken(request) ?? request.headers.get("X-Dashboard-Token");
  const isHuman = await verifyDashboardTokenValue(presented, env.DASHBOARD_TOKEN, undefined);
  const isAgent = await verifyBrainApiKey(request, env.BRAIN_API_KEY);
  const authClass = classifyRoute(request.method, subPath, url);

  if (authClass === "human" && !isHuman) {
    return jsonResponse(
      {
        ok: false,
        code: "admin_required",
        error: isAgent && !isHuman
          ? "Bu uç yalnız DASHBOARD_TOKEN (insan onayı) kabul eder; ajan anahtarı (BRAIN_API_KEY) reddedildi."
          : "Unauthorized"
      },
      isAgent ? 403 : 401
    );
  }
  if ((authClass === "agent" && !isAgent) || ((authClass === "dashboard" || authClass === "config") && !isHuman && !isAgent)) {
    return jsonResponse({ ok: false, error: "Unauthorized" }, 401);
  }

  try {
    if (request.method === "GET" && subPath === "snapshot") {
      // Unreviewed protocol/playbook bodies only for DASHBOARD_TOKEN, not BRAIN_API_KEY (#32)
      return jsonResponse(await stub.getDashboardSnapshot(projectId, { include_unreviewed: isHuman }));
    }

    if (request.method === "GET" && subPath === "radar") {
      const scope = url.searchParams.get("scope") ?? undefined;
      return jsonResponse(await stub.getRadar({ projectId, scope }));
    }

    if (request.method === "PUT" && subPath === "config") {
      const raw = await readJson(request);
      const parsed = AgentBrainConfigSchema.parse(raw);
      if (!isHuman) {
        // Agent key (#32): first-time bootstrap or an unchanged config only.
        const current = await stub.getProjectConfig(projectId);
        if (current && canonicalJson(current) !== canonicalJson(parsed)) {
          return jsonResponse(
            {
              ok: false,
              code: "admin_required",
              error:
                "Proje ayarını (şeritler, süreler) değiştirmek DASHBOARD_TOKEN ister; ajan anahtarı yalnız ilk kurulumda ya da ayar aynıyken kabul edilir. Sahibi şunu çalıştırmalı: BRAIN_API_KEY=<DASHBOARD_TOKEN> agent-brain config-sync"
            },
            403
          );
        }
        if (current) {
          return jsonResponse({ ok: true, config: current, unchanged: true });
        }
      }
      return jsonResponse(await stub.configureProject({ projectId, config: parsed }));
    }

    if (request.method === "GET" && subPath === "config") {
      return jsonResponse({ config: await stub.getProjectConfig(projectId) });
    }

    // #48: storage retention policy and an on-demand prune run.
    if (request.method === "GET" && subPath === "retention") {
      return jsonResponse({ ok: true, retention: await stub.getRetentionPolicy() });
    }

    if (request.method === "PUT" && subPath === "retention") {
      // Validated here as well, so a bad body is a 400 without an error crossing the DO RPC.
      const retention = RetentionPolicyPatchSchema.strict().parse(await readJson(request));
      return jsonResponse(await stub.setRetentionPolicy({ projectId, retention }));
    }

    if (request.method === "POST" && subPath === "maintenance/prune") {
      return jsonResponse({ ok: true, report: await stub.pruneStorage({ force: true }) });
    }

    if (request.method === "GET" && subPath === "sessions") {
      const status = url.searchParams.get("status") ?? "all";
      const limit = Number(url.searchParams.get("limit") ?? "30");
      return jsonResponse(
        await stub.listSessions({
          projectId,
          status: z.enum(["active", "idle", "all"]).parse(status),
          include_subagents: url.searchParams.get("include_subagents") === "1",
          limit: Number.isFinite(limit) ? limit : 30
        })
      );
    }

    if (request.method === "POST" && subPath === "sessions") {
      const body = z
        .object({
          session_id: z.string().optional(),
          environment: SessionEnvironmentSchema.default("local"),
          machine_label: z.string().optional(),
          branch: z.string().optional(),
          task_id: z.string().optional()
        })
        .parse(await readJson(request));
      return jsonResponse(await stub.registerSession({ projectId, ...body }));
    }

    // #23: per-turn heartbeat (Claude Code Stop) vs. real session end (SessionEnd).
    if (request.method === "POST" && subPath === "sessions/turn-end") {
      const body = z
        .object({
          session_id: z.string().min(1),
          task_id: z.string().optional(),
          summary: z.string().optional(),
          raw_output: z.string().optional()
        })
        .parse(await readJson(request));
      return jsonResponse(await stub.recordTurnEnd({ projectId, ...body }));
    }

    if (request.method === "POST" && subPath === "sessions/end") {
      const body = z
        .object({ session_id: z.string().min(1), reason: z.string().max(200).optional() })
        .parse(await readJson(request));
      return jsonResponse(await stub.endSession({ projectId, ...body }));
    }

    // #22: release own claims / logged override of someone else's blocking claim.
    if (request.method === "POST" && subPath === "claims/release") {
      const body = z
        .object({
          session_id: z.string().min(1),
          file_path: z.string().min(1).optional(),
          symbol_name: z.string().optional()
        })
        .parse(await readJson(request));
      return jsonResponse(await stub.releaseClaims({ projectId, ...body }));
    }

    if (request.method === "POST" && subPath === "claims/override") {
      const body = z
        .object({
          session_id: z.string().min(1),
          file_path: z.string().min(1),
          symbol_name: z.string().optional(),
          reason: z.string().min(1).max(500)
        })
        .parse(await readJson(request));
      const res = await stub.overrideClaim({ projectId, ...body });
      return jsonResponse(res, res.ok ? 200 : 409);
    }

    if (request.method === "POST" && subPath === "claims") {
      const body = z
        .object({
          session_id: z.string().min(1),
          task_id: z.string().optional(),
          file_path: z.string().min(1),
          symbol_name: z.string().optional(),
          intent: z.string().min(1),
          severity: ClaimSeveritySchema.optional()
        })
        .parse(await readJson(request));
      return jsonResponse(await stub.claimSymbols({ projectId, ...body }));
    }

    if (request.method === "POST" && subPath === "events") {
      const body = z
        .object({
          from_session: z.string().default("dashboard"),
          event_type: BrainEventTypeSchema,
          target_scope: z.string().optional(),
          summary: z.string().min(1),
          payload: z.record(z.string(), z.unknown()).optional()
        })
        .parse(await readJson(request));
      return jsonResponse(await stub.postEvent({ projectId, ...body }));
    }

    if (request.method === "GET" && subPath === "memory/search") {
      const q = url.searchParams.get("q") ?? "";
      const limit = Number(url.searchParams.get("limit") ?? "10");
      const scope = url.searchParams.get("scope") ?? undefined;
      const res = await stub.memorySearchWithMode({
        projectId,
        query: q,
        limit: Number.isFinite(limit) ? limit : 10,
        scope
      });
      return jsonResponse(res);
    }

    if (request.method === "POST" && subPath === "memory/reindex-vectors") {
      const body = z
        .object({ include_skipped: z.boolean().optional() })
        .parse(await readJson(request, {}));
      return jsonResponse(await stub.reindexVectors({ projectId, ...body }));
    }

    if (request.method === "POST" && subPath === "memory") {
      const body = z
        .object({
          category: MemoryCategorySchema,
          scope: z.string().optional(),
          content: z.string().min(1),
          supersedes_id: z.string().optional(),
          related_files: z.array(z.string()).optional(),
          created_by: z.string().optional()
        })
        .parse(await readJson(request));
      const saved = await stub.memorySave({ projectId, ...body });
      return jsonResponse(saved, saved.ok ? 200 : saved.code === "sensitive_content" ? 422 : 409);
    }

    if (request.method === "PATCH" && subPath.startsWith("memory/")) {
      const memoryId = decodeParam(subPath.slice("memory/".length));
      const body = z
        .object({
          content: z.string().min(1).optional(),
          category: MemoryCategorySchema.optional(),
          scope: z.string().optional(),
          status: z.enum(["active", "superseded"]).optional()
        })
        .parse(await readJson(request));
      const updated = await stub.updateMemoryItem({
        projectId,
        id: memoryId,
        ...body
      });
      if (!updated) {
        return jsonResponse({ ok: false, error: "Memory item not found" }, 404);
      }
      if ("rejected" in updated) {
        return jsonResponse({ ok: false, code: "sensitive_content", error: updated.error }, 422);
      }
      return jsonResponse({ ok: true, item: updated });
    }

    if (request.method === "POST" && /^memory\/[^/]+\/review$/.test(subPath)) {
      const memoryId = decodeParam(subPath.slice("memory/".length, -"/review".length));
      const body = z
        .object({
          still_valid: z.boolean(),
          note: z.string().max(2000).optional(),
          reviewed_by: z.string().optional()
        })
        .parse(await readJson(request));
      const reviewed = await stub.reviewMemoryItem({ projectId, id: memoryId, ...body });
      if (!reviewed) {
        return jsonResponse({ ok: false, error: "Memory item not found" }, 404);
      }
      return jsonResponse({ ok: true, item: reviewed });
    }

    if (request.method === "GET" && subPath === "contracts") {
      const status = url.searchParams.get("status") ?? undefined;
      const ownerTaskId = url.searchParams.get("owner_task_id") ?? undefined;
      const taskId = url.searchParams.get("task_id") ?? undefined;
      const contracts = await stub.getContracts({
        projectId,
        status: status ? ContractStatusSchema.parse(status) : undefined,
        owner_task_id: ownerTaskId,
        task_id: taskId
      });
      return jsonResponse({ contracts });
    }

    if (request.method === "POST" && subPath === "contracts") {
      const body = z
        .object({
          contract_id: z.string().min(1),
          owner_task_id: z.string().min(1),
          spec_json: z.string().min(1),
          status: ContractStatusSchema.optional(),
          session_id: z.string().optional(),
          expected_version: z.number().int().nonnegative().optional(),
          takeover_reason: z.string().max(2000).optional()
        })
        .parse(await readJson(request));
      const published = await stub.publishContract({ projectId, ...body });
      return jsonResponse(published, published.ok ? 200 : 409);
    }

    if (request.method === "POST" && subPath === "contracts/subscribe") {
      const body = z
        .object({
          contract_id: z.string().min(1),
          task_id: z.string().min(1),
          add_dependency: z.boolean().optional()
        })
        .parse(await readJson(request));
      const res = await stub.subscribeContract({ projectId, ...body });
      return jsonResponse(res, res.ok ? 200 : 400);
    }

    if (request.method === "PUT" && subPath.startsWith("tasks/") && subPath.endsWith("/goal")) {
      const taskId = decodeParam(subPath.slice("tasks/".length, -"/goal".length));
      const body = z
        .object({ goal: z.string(), session_id: z.string().optional(), title: z.string().optional() })
        .parse(await readJson(request));
      const res = await stub.setPinnedGoal({ projectId, task_id: taskId, ...body });
      return jsonResponse(res, res.ok ? 200 : 400);
    }

    if (request.method === "GET" && /^tasks\/[^/]+$/.test(subPath)) {
      const res = await stub.getTask({ projectId, task_id: decodeParam(subPath.slice("tasks/".length)) });
      return jsonResponse(res ?? { error: "görev bulunamadı" }, res ? 200 : 404);
    }

    if (request.method === "PUT" && subPath.startsWith("tasks/") && subPath.endsWith("/dependencies")) {
      const taskId = decodeParam(subPath.slice("tasks/".length, -"/dependencies".length));
      const body = z
        .object({
          depends_on: z.array(z.string()),
          title: z.string().optional()
        })
        .parse(await readJson(request));
      const res = await stub.setTaskDependencies({ projectId, task_id: taskId, ...body });
      return jsonResponse(res, res.ok ? 200 : 400);
    }

    if (request.method === "POST" && subPath === "handoff") {
      const body = z
        .object({
          task_id: z.string().min(1),
          session_id: z.string().optional(),
          title: z.string().optional(),
          lane_id: z.string().optional(),
          status: z.enum(["queued", "in_progress", "paused", "ready_to_land", "landed"]).optional(),
          depends_on: z.array(z.string()).optional(),
          snapshot: HandoffSnapshotSchema,
          patch_text: z.string().optional(),
          if_absent: z.boolean().optional()
        })
        .parse(await readJson(request));
      return jsonResponse(await stub.saveHandoff({ projectId, ...body }));
    }

    // #18: page a stored handoff patch instead of returning it whole.
    const patchRoute = /^handoff\/([^/]+)\/patch$/.exec(subPath);
    if (request.method === "GET" && patchRoute) {
      const q = z
        .object({
          offset: z.coerce.number().int().min(0).optional(),
          limit: z.coerce.number().int().min(1).optional()
        })
        .parse({
          offset: url.searchParams.get("offset") ?? undefined,
          limit: url.searchParams.get("limit") ?? undefined
        });
      const res = await stub.getHandoffPatchChunk({
        projectId,
        task_id: decodeParam(patchRoute[1]!),
        ...q
      });
      return jsonResponse(res, res.ok ? 200 : 404);
    }

    if (request.method === "POST" && subPath === "resume") {
      const body = z
        .object({
          task_id: z.string().min(1),
          new_session_id: z.string().optional(),
          environment: SessionEnvironmentSchema.optional(),
          machine_label: z.string().optional(),
          expected_owner_session_id: z.string().nullable().optional(),
          takeover: z.boolean().optional(),
          takeover_reason: z.string().max(500).optional(),
          inline_patch_max_bytes: z.number().int().min(0).optional()
        })
        .parse(await readJson(request));
      const res = await stub.resumeTaskChecked({ projectId, ...body });
      // 409: another live session owns the task (or the owner changed since the caller looked)
      return jsonResponse(res.ok ? res.bundle : res, res.ok ? 200 : 409);
    }

    if (request.method === "POST" && subPath === "contracts/skeleton") {
      const body = z
        .object({
          contract_id: z.string().min(1),
          skeleton_sha: z.string().min(1),
          files: z.array(z.string().min(1)).min(1),
          session_id: z.string().optional()
        })
        .parse(await readJson(request));
      const res = await stub.markContractSkeletonLanded({ projectId, ...body });
      return jsonResponse(res, res.ok ? 200 : 400);
    }

    if (request.method === "POST" && subPath === "graph/sync") {
      const body = z
        .object({
          nodes: z.array(
            z.object({
              node_id: z.string().min(1),
              node_type: CodeNodeTypeSchema,
              path_or_name: z.string().min(1),
              content_hash: z.string().nullable().optional(),
              summary: z.string().nullable().optional(),
              exports: z.array(z.string()).optional()
            })
          ).max(GRAPH_SYNC_MAX_NODES, `Tek istekte en fazla ${GRAPH_SYNC_MAX_NODES} düğüm gönderilebilir; CLI kod grafını parçalara bölmeli.`),
          edges: z.array(
            z.object({
              from_node: z.string().min(1),
              to_node: z.string().min(1),
              edge_type: CodeEdgeTypeSchema,
              metadata_json: z.string().nullable().optional()
            })
          ).max(GRAPH_SYNC_MAX_EDGES, `Tek istekte en fazla ${GRAPH_SYNC_MAX_EDGES} kenar gönderilebilir; CLI kod grafını parçalara bölmeli.`),
          deleted_paths: z.array(z.string()).optional(),
          changed_at: z.number().int().positive().optional(),
          session_id: z.string().optional(),
          task_id: z.string().optional(),
          indexer_version: z.string().max(16).optional()
        })
        .parse(await readJson(request));
      // An older CLI writes old-format summaries over newer ones (and re-queues every embedding).
      const gate = await stub.acceptIndexerVersion({ projectId, version: body.indexer_version });
      if (!gate.ok) return jsonResponse(gate, 409);
      const { indexer_version: _iv, ...syncBody } = body;
      return jsonResponse(await stub.syncCodeGraph({ projectId, ...syncBody }));
    }

    if (request.method === "PUT" && subPath === "graph/head") {
      const body = z
        .object({
          sha: z.string().regex(/^[0-9a-f]{7,64}$/i, "sha bir git commit kimliği olmalı"),
          branch: z.string().max(255).optional()
        })
        .parse(await readJson(request));
      return jsonResponse(await stub.setCodeMapHead({ projectId, sha: body.sha.toLowerCase(), branch: body.branch }));
    }

    if (request.method === "GET" && subPath === "graph/impact") {
      const file = url.searchParams.get("file") ?? "";
      const depth = Number(url.searchParams.get("depth") ?? "2");
      const optNum = (name: string): number | undefined => {
        const raw = url.searchParams.get(name);
        const n = raw === null ? NaN : Number(raw);
        return Number.isFinite(n) ? n : undefined;
      };
      return jsonResponse(
        await stub.getImpactRadius({
          projectId,
          file_path: file,
          depth: Number.isFinite(depth) ? depth : 2,
          hub_degree_threshold: optNum("hub_threshold"),
          max_nodes: optNum("max_nodes"),
          max_edges: optNum("max_edges")
        })
      );
    }

    if (request.method === "GET" && subPath === "graph/search") {
      const q = url.searchParams.get("q") ?? "";
      const limit = Number(url.searchParams.get("limit") ?? "8");
      const res = await stub.searchCodeMapWithMode({
        projectId,
        query: q,
        limit: Number.isFinite(limit) ? limit : 8
      });
      return jsonResponse(res);
    }

    if (request.method === "POST" && subPath === "wake/targets") {
      const body = z
        .object({
          target_id: z.string().optional(),
          task_id: z.string().optional(),
          kind: WakeTargetKindSchema,
          endpoint_url: z.string().url().optional(),
          secret_header_env: z.string().optional(),
          events: z.array(z.string()).optional()
        })
        .parse(await readJson(request));
      // Validate here so callers get a clear 400; the DO re-checks the same policy.
      if (body.kind === "webhook") {
        const urlCheck = checkWebhookUrl(
          body.endpoint_url,
          parseAllowedWebhookHosts(env.WAKE_WEBHOOK_ALLOWED_HOSTS)
        );
        if (!urlCheck.ok) {
          return jsonResponse({ ok: false, error: `Webhook hedefi reddedildi: ${urlCheck.reason}` }, 400);
        }
      }
      const secretCheck = checkWakeSecretEnvName(body.secret_header_env);
      if (!secretCheck.ok) {
        return jsonResponse({ ok: false, error: `Webhook hedefi reddedildi: ${secretCheck.reason}` }, 400);
      }
      return jsonResponse(await stub.registerWakeTarget({ projectId, ...body }));
    }

    if (request.method === "GET" && subPath === "wake/targets") {
      return jsonResponse({ targets: await stub.listWakeTargets(projectId) });
    }

    if (request.method === "POST" && subPath === "dead-ends") {
      const body = z
        .object({
          task_id: z.string().optional(),
          session_id: z.string().optional(),
          scope_paths: z.array(z.string().min(1)).min(1),
          symptom: z.string().min(1),
          tried_approach: z.string().min(1),
          why_failed: z.string().min(1)
        })
        .parse(await readJson(request));
      return jsonResponse(await stub.reportDeadEnd({ projectId, ...body }));
    }

    if (request.method === "POST" && /^dead-ends\/[^/]+\/resolve$/.test(subPath)) {
      const deadEndId = decodeParam(subPath.slice("dead-ends/".length, -"/resolve".length));
      const body = z
        .object({ resolution: z.string().trim().min(1).max(2000), resolved_by: z.string().optional() })
        .parse(await readJson(request));
      const resolved = await stub.resolveDeadEnd({ projectId, id: deadEndId, ...body });
      if (!resolved) {
        return jsonResponse({ ok: false, error: "Dead end not found" }, 404);
      }
      return jsonResponse({ ok: true, item: resolved });
    }

    if (request.method === "GET" && subPath === "dead-ends") {
      const status = url.searchParams.get("status") ?? undefined;
      const filePath = url.searchParams.get("file") ?? undefined;
      return jsonResponse({
        items: await stub.listDeadEnds({
          projectId,
          status: status ? DeadEndStatusSchema.parse(status) : undefined,
          file_path: filePath
        })
      });
    }

    if (request.method === "POST" && subPath === "messages/ask") {
      const body = z
        .object({
          from_task_id: z.string().min(1).optional(),
          to_task_id: z.string().min(1).optional(),
          to_session_id: z.string().min(1).optional(),
          question: z.string().min(1),
          session_id: z.string().optional()
        })
        .parse(await readJson(request));
      const res = await stub.askAgentChecked({ projectId, ...body });
      if (!res.ok) return jsonResponse(res, res.code === "unknown_session" ? 404 : 400);
      // The message record as before, plus where it went.
      return jsonResponse({ ...res.message, target: res.target });
    }

    if (request.method === "POST" && subPath === "messages/reply") {
      const body = z
        .object({
          message_id: z.string().min(1),
          answer: z.string().min(1),
          session_id: z.string().optional()
        })
        .parse(await readJson(request));
      const res = await stub.replyAgent({ projectId, ...body });
      return jsonResponse(res, res.ok ? 200 : 400);
    }

    if (request.method === "POST" && subPath === "extensions") {
      const body = z
        .object({
          key: z.string().min(1),
          kind: ExtensionKindSchema,
          schema_or_body: z.string().min(1),
          created_by_task: z.string().optional()
        })
        .parse(await readJson(request));
      const ext = await stub.registerExtension({ projectId, ...body });
      return jsonResponse(ext, ext.ok ? 200 : 409);
    }

    if (request.method === "GET" && subPath === "extensions") {
      const kind = url.searchParams.get("kind") ?? undefined;
      const keyPrefix = url.searchParams.get("prefix") ?? undefined;
      return jsonResponse({
        items: await stub.queryExtensions({
          projectId,
          kind: kind ? ExtensionKindSchema.parse(kind) : undefined,
          key_prefix: keyPrefix,
          // Only reached with DASHBOARD_TOKEN (checked above)
          include_unreviewed: url.searchParams.get("include_unreviewed") === "1"
        })
      });
    }

    if (request.method === "PATCH" && /^extensions\/[^/]+\/review$/.test(subPath)) {
      const key = decodeParam(subPath.slice("extensions/".length, -"/review".length));
      const body = z
        .object({ review_status: ExtensionReviewStatusSchema })
        .parse(await readJson(request));
      const updated = await stub.reviewExtension({ projectId, key, review_status: body.review_status });
      if (!updated) {
        return jsonResponse({ ok: false, error: "Extension not found" }, 404);
      }
      return jsonResponse({ ok: true, item: updated });
    }

    if (request.method === "POST" && subPath === "upgrades") {
      const body = z
        .object({
          title: z.string().min(1),
          friction_evidence: z.string().min(1),
          proposed_change: z.string().min(1),
          acceptance_criteria: z.string().min(1),
          created_by: z.string().optional()
        })
        .parse(await readJson(request));
      return jsonResponse(await stub.proposeBrainUpgrade({ projectId, ...body }));
    }

    if (request.method === "PATCH" && subPath.startsWith("upgrades/")) {
      const id = decodeParam(subPath.slice("upgrades/".length));
      const body = z
        .object({ status: UpgradeProposalStatusSchema })
        .parse(await readJson(request));
      const updated = await stub.updateUpgradeProposalStatus({ projectId, id, status: body.status });
      if (!updated) {
        return jsonResponse({ ok: false, error: "Upgrade proposal not found" }, 404);
      }
      return jsonResponse({ ok: true, proposal: updated });
    }

    if (request.method === "POST" && subPath === "landing/acquire") {
      const body = z
        .object({
          session_id: z.string().min(1),
          task_id: z.string().optional(),
          lane_id: z.string().min(1),
          base_sha: z.string().min(1),
          origin_main_sha: z.string().min(1).optional(),
          changed_files: z.array(z.string()),
          override_reason: z.string().optional()
        })
        .parse(await readJson(request));
      return jsonResponse(await stub.acquireLandingToken({ projectId, ...body }));
    }

    if (request.method === "GET" && subPath.startsWith("landing/")) {
      const queueId = decodeParam(subPath.slice("landing/".length));
      // Polling a waiting entry is its heartbeat (#20); see pollLandingEntry.
      const entry = await stub.pollLandingEntry(queueId);
      if (!entry) {
        return jsonResponse({ ok: false, error: "Queue entry not found" }, 404);
      }
      return jsonResponse({ ok: true, entry });
    }

    if (request.method === "POST" && subPath === "landing/complete") {
      const body = z
        .object({
          queue_id: z.string().min(1),
          landed_sha: z.string().optional(),
          status: z.enum(["landed", "aborted"]),
          session_id: z.string().min(1).optional(),
          onto_sha: z.string().min(1).optional(),
          override_reason: z.string().optional()
        })
        .parse(await readJson(request));
      const res = await stub.completeLandingChecked({ projectId, ...body });
      // 409: caller is not the current, unexpired token holder (or entry already landed)
      return jsonResponse(res, res.ok ? 200 : 409);
    }

    if (request.method === "POST" && subPath === "landing/renew") {
      const body = z
        .object({ queue_id: z.string().min(1), session_id: z.string().min(1) })
        .parse(await readJson(request));
      const res = await stub.renewLanding({ projectId, ...body });
      return jsonResponse(res, res.ok ? 200 : res.code === "not_found" ? 404 : 409);
    }

    if (request.method === "POST" && subPath === "landing/abort") {
      const body = z
        .object({
          queue_id: z.string().min(1),
          session_id: z.string().min(1),
          reason: z.string().max(200).optional()
        })
        .parse(await readJson(request));
      const res = await stub.abortLanding({ projectId, ...body });
      return jsonResponse(res, res.ok ? 200 : res.code === "not_found" ? 404 : 409);
    }

    return jsonResponse({ ok: false, error: `Unknown API route: ${subPath}` }, 404);
  } catch (err) {
    return errorToResponse(err, `${request.method} /api/${projectId}/${subPath}`);
  }
}

/** Default time an unauthenticated /ws connection gets to send its AUTH frame (#35). */
const WS_AUTH_TIMEOUT_DEFAULT_MS = 10_000;
/** An AUTH frame is a small JSON object; anything larger before auth is dropped (#35). */
const WS_AUTH_FRAME_MAX_BYTES = 4096;

function wsAuthTimeoutMs(env: Env): number {
  const n = Number(env.WS_AUTH_TIMEOUT_MS);
  return Number.isFinite(n) && n > 0 ? Math.min(n, 60_000) : WS_AUTH_TIMEOUT_DEFAULT_MS;
}

function forwardWsToDo(
  request: Request,
  env: Env,
  projectId: string,
  human: boolean
): Promise<Response> {
  const forwardUrl = new URL(request.url);
  forwardUrl.searchParams.set("projectId", projectId);
  const headers = new Headers();
  headers.set("Upgrade", "websocket");
  // Set by the Worker only: client-sent values are never copied through.
  headers.set("X-Brain-Ws-Authenticated", "1");
  headers.set("X-Brain-Ws-Human", human ? "1" : "0");
  return env.PROJECT_BRAIN.getByName(projectId).fetch(new Request(forwardUrl.toString(), { headers }));
}

/**
 * /ws/:projectId (#35). The Durable Object is only contacted after authentication, so an
 * unauthenticated caller cannot create a DO (and its SQLite storage) for an arbitrary project
 * name; Cloudflare also advises validating in the Worker so invalid requests are not billed to a
 * DO (https://developers.cloudflare.com/durable-objects/best-practices/websockets/).
 * - Authorization / X-Dashboard-Token header: forwarded straight to the DO.
 * - Browsers cannot set headers on a WebSocket, so the dashboard sends {"type":"AUTH","token"}
 *   as its first frame. The Worker accepts the socket, waits at most WS_AUTH_TIMEOUT_MS for that
 *   frame (closing with 1008 otherwise), then opens the DO socket and relays frames both ways.
 */
async function handleWebSocket(request: Request, env: Env, projectId: string): Promise<Response> {
  const isUpgrade = request.headers.get("Upgrade")?.toLowerCase() === "websocket";
  const presented = extractBearerToken(request) ?? request.headers.get("X-Dashboard-Token");
  const headerAuthorized = await verifyDashboardTokenValue(presented, env.DASHBOARD_TOKEN, env.BRAIN_API_KEY);
  if (!isUpgrade) {
    return jsonResponse(
      { ok: false, error: headerAuthorized ? "Expected a WebSocket upgrade" : "Unauthorized WebSocket" },
      headerAuthorized ? 426 : 401
    );
  }
  if (headerAuthorized) {
    const human = await verifyDashboardTokenValue(presented, env.DASHBOARD_TOKEN, undefined);
    return forwardWsToDo(request, env, projectId, human);
  }

  const pair = new WebSocketPair();
  const [client, server] = Object.values(pair) as [WebSocket, WebSocket];
  server.accept();

  let state: "waiting" | "connecting" | "open" | "closed" = "waiting";
  let upstream: WebSocket | null = null;
  const pending: Array<string | ArrayBuffer> = [];

  const closeBoth = (code: number, reason: string) => {
    if (state === "closed") return;
    state = "closed";
    clearTimeout(timer);
    for (const sock of [server, upstream]) {
      try {
        sock?.close(code, reason);
      } catch {
        // already closed
      }
    }
  };

  const timer = setTimeout(() => {
    if (state === "waiting" || state === "connecting") closeBoth(1008, "Auth timeout");
  }, wsAuthTimeoutMs(env));

  server.addEventListener("message", (event: MessageEvent) => {
    const data = event.data as string | ArrayBuffer;
    if (state === "open") {
      try {
        upstream?.send(data);
      } catch {
        closeBoth(1011, "Upstream error");
      }
      return;
    }
    if (state === "connecting") {
      if (pending.length < 16) pending.push(data);
      return;
    }
    if (state !== "waiting") return;

    const text = typeof data === "string" ? data : new TextDecoder().decode(data);
    if (text.length > WS_AUTH_FRAME_MAX_BYTES) {
      closeBoth(1008, "Unauthorized");
      return;
    }
    let token: string | null = null;
    try {
      const parsed = JSON.parse(text) as { type?: unknown; token?: unknown };
      if (parsed.type === "AUTH" && typeof parsed.token === "string") token = parsed.token;
    } catch {
      token = null;
    }
    state = "connecting";
    void (async () => {
      const ok = await verifyDashboardTokenValue(token, env.DASHBOARD_TOKEN, env.BRAIN_API_KEY);
      if (!ok) {
        closeBoth(1008, "Unauthorized");
        return;
      }
      const human = await verifyDashboardTokenValue(token, env.DASHBOARD_TOKEN, undefined);
      const res = await forwardWsToDo(request, env, projectId, human);
      const ws = res.webSocket;
      if (!ws || state !== "connecting") {
        closeBoth(1011, "Upstream unavailable");
        return;
      }
      upstream = ws;
      ws.accept();
      ws.addEventListener("message", (e: MessageEvent) => {
        try {
          server.send(e.data as string | ArrayBuffer);
        } catch {
          closeBoth(1011, "Client gone");
        }
      });
      ws.addEventListener("close", (e: CloseEvent) => closeBoth(e.code >= 1000 && e.code < 5000 && ![1005, 1006, 1015].includes(e.code) ? e.code : 1011, e.reason || "Upstream closed"));
      ws.addEventListener("error", () => closeBoth(1011, "Upstream error"));
      clearTimeout(timer);
      state = "open";
      for (const m of pending.splice(0)) ws.send(m);
    })().catch(() => closeBoth(1011, "Upstream error"));
  });
  server.addEventListener("close", (e: CloseEvent) => {
    closeBoth(e.code >= 1000 && e.code < 5000 && ![1005, 1006, 1015].includes(e.code) ? e.code : 1000, e.reason || "Client closed");
  });
  server.addEventListener("error", () => closeBoth(1011, "Client error"));

  return new Response(null, { status: 101, webSocket: client });
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    try {
      return await routeRequest(request, env, ctx);
    } catch (err) {
      // Last resort (#49): never leak a raw stack or exception text to the client.
      return errorToResponse(err, `${request.method} ${new URL(request.url).pathname}`);
    }
  }
} satisfies ExportedHandler<Env>;

async function routeRequest(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  {
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    const url = new URL(request.url);
    // Empty segments are dropped, so `/api/p/snapshot/` and `//api/p//snapshot` route like
    // `/api/p/snapshot` (#49 trailing-slash tolerance).
    const segments = url.pathname.split("/").filter(Boolean);
    if (["ws", "mcp", "hooks", "api"].includes(segments[0] ?? "")) {
      const pid = validateProjectId(segments[1]);
      if (pid && !isProjectAllowed(env, pid)) {
        return jsonResponse({ ok: false, error: "Unknown project" }, 404);
      }
    }

    // Public health endpoint
    if (url.pathname === "/health") {
      return jsonResponse({
        ok: true,
        service: "agent-brain-worker",
        version: PROTOCOL_VERSION,
        features: {
          durable_objects_sqlite: true,
          remote_mcp: true,
          http_hooks: true,
          workers_ai: Boolean(env.AI),
          vectorize: Boolean(env.MEMORY_INDEX),
          r2_artifacts: Boolean(env.ARTIFACTS_BUCKET)
        }
      });
    }

    // 1. WebSocket Mission Control feed: /ws/:projectId
    // Never allow `?token=` in query string so secrets never appear in Cloudflare Logs / Traces.
    if (segments[0] === "ws") {
      const projectId = validateProjectId(segments[1]);
      if (!projectId) {
        return jsonResponse({ ok: false, error: "Invalid projectId" }, 400);
      }
      if (url.searchParams.has("token")) {
        return jsonResponse(
          {
            ok: false,
            error: "Query string token is forbidden for security. Use Authorization header or WebSocket AUTH frame."
          },
          400
        );
      }
      return handleWebSocket(request, env, projectId);
    }

    // 2. Streamable HTTP Remote MCP: /mcp/:projectId
    if (segments[0] === "mcp") {
      const projectId = validateProjectId(segments[1]);
      if (!projectId) {
        return jsonResponse({ ok: false, error: "Invalid projectId" }, 400);
      }
      const authorized = await verifyBrainApiKey(request, env.BRAIN_API_KEY);
      if (!authorized) {
        return jsonResponse({ ok: false, error: "Unauthorized MCP request" }, 401);
      }
      const res = await handleMcpRequest(request, env, ctx, projectId);
      return withCors(res);
    }

    // 3. HTTP Hooks: /hooks/:projectId/:hookAction
    if (segments[0] === "hooks") {
      const projectId = validateProjectId(segments[1]);
      const hookAction = segments[2] ?? "";
      if (!projectId || !hookAction) {
        return jsonResponse({ ok: false, error: "Invalid hook path" }, 400);
      }
      const authorized = await verifyBrainApiKey(request, env.BRAIN_API_KEY);
      if (!authorized) {
        return jsonResponse({ ok: false, error: "Unauthorized hook request" }, 401);
      }
      const res = await handleHookRequest(request, env, projectId, hookAction);
      return withCors(res);
    }

    // 4. REST API for CLI & Mission Control UI: /api/:projectId/*
    if (segments[0] === "api") {
      const projectId = validateProjectId(segments[1]);
      const subPath = segments.slice(2).join("/");
      if (!projectId || !subPath) {
        return jsonResponse({ ok: false, error: "Invalid API path" }, 400);
      }
      return handleRestApi(request, env, projectId, subPath);
    }

    // 5. Mission Control Static UI (Cloudflare Workers Assets / Pages)
    if (env.ASSETS) {
      return env.ASSETS.fetch(request);
    }

    return jsonResponse(
      {
        ok: true,
        service: "agent-brain-worker",
        endpoints: {
          health: "/health",
          mcp: "/mcp/:projectId",
          hooks: "/hooks/:projectId/{session-start|pre-edit|post-tool|stop|wake-check}",
          ws: "/ws/:projectId",
          api: "/api/:projectId/*"
        }
      },
      200
    );
  }
}
