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

function validateProjectId(raw: string | undefined): string | null {
  if (!raw) return null;
  const decoded = decodeURIComponent(raw).trim();
  return /^[a-zA-Z0-9._-]{1,128}$/.test(decoded) ? decoded : null;
}

async function handleRestApi(
  request: Request,
  env: Env,
  projectId: string,
  subPath: string
): Promise<Response> {
  const stub = env.PROJECT_BRAIN.getByName(projectId);
  const url = new URL(request.url);

  // Human-only routes: reviewing agent-written protocols/playbooks. Agents hold BRAIN_API_KEY,
  // so these accept DASHBOARD_TOKEN alone; otherwise an agent could approve its own playbook.
  const isHumanReviewRoute =
    (request.method === "PATCH" && /^extensions\/[^/]+\/review$/.test(subPath)) ||
    (request.method === "GET" && subPath === "extensions" && url.searchParams.get("include_unreviewed") === "1");
  if (isHumanReviewRoute) {
    const token = extractBearerToken(request) ?? request.headers.get("X-Dashboard-Token");
    const humanAuthorized = await verifyDashboardTokenValue(token, env.DASHBOARD_TOKEN, undefined);
    if (!humanAuthorized) {
      return jsonResponse(
        { ok: false, error: "This route requires DASHBOARD_TOKEN (human review); BRAIN_API_KEY is not accepted." },
        403
      );
    }
  }

  // Dashboard + CLI read/memory management endpoints accept DASHBOARD_TOKEN or BRAIN_API_KEY
  const isDashboardEligible =
    subPath === "snapshot" ||
    subPath === "radar" ||
    subPath === "events" ||
    subPath === "contracts" ||
    subPath.startsWith("upgrades") ||
    subPath.startsWith("memory");

  const authorized = isHumanReviewRoute
    ? true // already verified against DASHBOARD_TOKEN above
    : isDashboardEligible
    ? await verifyDashboardAuth(request, env.DASHBOARD_TOKEN, env.BRAIN_API_KEY)
    : await verifyBrainApiKey(request, env.BRAIN_API_KEY);

  if (!authorized) {
    return jsonResponse({ ok: false, error: "Unauthorized" }, 401);
  }

  try {
    if (request.method === "GET" && subPath === "snapshot") {
      // Unreviewed protocol/playbook bodies only for DASHBOARD_TOKEN, not BRAIN_API_KEY (#32)
      const human = await verifyDashboardTokenValue(
        extractBearerToken(request) ?? request.headers.get("X-Dashboard-Token"),
        env.DASHBOARD_TOKEN,
        undefined
      );
      return jsonResponse(await stub.getDashboardSnapshot(projectId, { include_unreviewed: human }));
    }

    if (request.method === "GET" && subPath === "radar") {
      const scope = url.searchParams.get("scope") ?? undefined;
      return jsonResponse(await stub.getRadar({ projectId, scope }));
    }

    if (request.method === "PUT" && subPath === "config") {
      const raw = await request.json();
      const parsed = AgentBrainConfigSchema.parse(raw);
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
      const retention = RetentionPolicyPatchSchema.strict().parse(await request.json());
      return jsonResponse(await stub.setRetentionPolicy({ projectId, retention }));
    }

    if (request.method === "POST" && subPath === "maintenance/prune") {
      return jsonResponse({ ok: true, report: await stub.pruneStorage({ force: true }) });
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
        .parse(await request.json());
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
        .parse(await request.json());
      return jsonResponse(await stub.recordTurnEnd({ projectId, ...body }));
    }

    if (request.method === "POST" && subPath === "sessions/end") {
      const body = z
        .object({ session_id: z.string().min(1), reason: z.string().max(200).optional() })
        .parse(await request.json());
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
        .parse(await request.json());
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
        .parse(await request.json());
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
        .parse(await request.json());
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
        .parse(await request.json());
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
        .parse(await request.json().catch(() => ({})));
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
        .parse(await request.json());
      const saved = await stub.memorySave({ projectId, ...body });
      return jsonResponse(saved, saved.ok ? 200 : saved.code === "sensitive_content" ? 422 : 409);
    }

    if (request.method === "PATCH" && subPath.startsWith("memory/")) {
      const memoryId = subPath.slice("memory/".length);
      const body = z
        .object({
          content: z.string().min(1).optional(),
          category: MemoryCategorySchema.optional(),
          scope: z.string().optional(),
          status: z.enum(["active", "superseded"]).optional()
        })
        .parse(await request.json());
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
      const memoryId = decodeURIComponent(subPath.slice("memory/".length, -"/review".length));
      const body = z
        .object({
          still_valid: z.boolean(),
          note: z.string().max(2000).optional(),
          reviewed_by: z.string().optional()
        })
        .parse(await request.json());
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
        .parse(await request.json());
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
        .parse(await request.json());
      const res = await stub.subscribeContract({ projectId, ...body });
      return jsonResponse(res, res.ok ? 200 : 400);
    }

    if (request.method === "PUT" && subPath.startsWith("tasks/") && subPath.endsWith("/dependencies")) {
      const taskId = subPath.slice("tasks/".length, -"/dependencies".length);
      const body = z
        .object({
          depends_on: z.array(z.string()),
          title: z.string().optional()
        })
        .parse(await request.json());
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
          patch_text: z.string().optional()
        })
        .parse(await request.json());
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
        task_id: decodeURIComponent(patchRoute[1]!),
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
        .parse(await request.json());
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
        .parse(await request.json());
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
          task_id: z.string().optional()
        })
        .parse(await request.json());
      return jsonResponse(await stub.syncCodeGraph({ projectId, ...body }));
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
        .parse(await request.json());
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
        .parse(await request.json());
      return jsonResponse(await stub.reportDeadEnd({ projectId, ...body }));
    }

    if (request.method === "POST" && /^dead-ends\/[^/]+\/resolve$/.test(subPath)) {
      const deadEndId = decodeURIComponent(subPath.slice("dead-ends/".length, -"/resolve".length));
      const body = z
        .object({ resolution: z.string().trim().min(1).max(2000), resolved_by: z.string().optional() })
        .parse(await request.json());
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
          from_task_id: z.string().min(1),
          to_task_id: z.string().min(1),
          question: z.string().min(1),
          session_id: z.string().optional()
        })
        .parse(await request.json());
      return jsonResponse(await stub.askAgent({ projectId, ...body }));
    }

    if (request.method === "POST" && subPath === "messages/reply") {
      const body = z
        .object({
          message_id: z.string().min(1),
          answer: z.string().min(1),
          session_id: z.string().optional()
        })
        .parse(await request.json());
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
        .parse(await request.json());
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
      const key = decodeURIComponent(subPath.slice("extensions/".length, -"/review".length));
      const body = z
        .object({ review_status: ExtensionReviewStatusSchema })
        .parse(await request.json());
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
        .parse(await request.json());
      return jsonResponse(await stub.proposeBrainUpgrade({ projectId, ...body }));
    }

    if (request.method === "PATCH" && subPath.startsWith("upgrades/")) {
      const id = subPath.slice("upgrades/".length);
      const body = z
        .object({ status: UpgradeProposalStatusSchema })
        .parse(await request.json());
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
        .parse(await request.json());
      return jsonResponse(await stub.acquireLandingToken({ projectId, ...body }));
    }

    if (request.method === "GET" && subPath.startsWith("landing/")) {
      const queueId = subPath.slice("landing/".length);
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
        .parse(await request.json());
      const res = await stub.completeLandingChecked({ projectId, ...body });
      // 409: caller is not the current, unexpired token holder (or entry already landed)
      return jsonResponse(res, res.ok ? 200 : 409);
    }

    if (request.method === "POST" && subPath === "landing/renew") {
      const body = z
        .object({ queue_id: z.string().min(1), session_id: z.string().min(1) })
        .parse(await request.json());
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
        .parse(await request.json());
      const res = await stub.abortLanding({ projectId, ...body });
      return jsonResponse(res, res.ok ? 200 : res.code === "not_found" ? 404 : 409);
    }

    return jsonResponse({ ok: false, error: `Unknown API route: ${subPath}` }, 404);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(
      JSON.stringify({
        level: "error",
        route: `/api/${projectId}/${subPath}`,
        error: message
      })
    );
    return jsonResponse({ ok: false, error: message }, 400);
  }
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    const url = new URL(request.url);
    const segments = url.pathname.split("/").filter(Boolean);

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
      const isUpgrade = request.headers.get("Upgrade")?.toLowerCase() === "websocket";
      const headerAuthorized = await verifyDashboardAuth(
        request,
        env.DASHBOARD_TOKEN,
        env.BRAIN_API_KEY
      );
      if (!isUpgrade && !headerAuthorized) {
        return jsonResponse({ ok: false, error: "Unauthorized WebSocket" }, 401);
      }
      const stub = env.PROJECT_BRAIN.getByName(projectId);
      const forwardUrl = new URL(request.url);
      forwardUrl.searchParams.set("projectId", projectId);
      const forwardHeaders = new Headers(request.headers);
      forwardHeaders.set("X-Brain-Ws-Authenticated", headerAuthorized ? "1" : "0");
      return stub.fetch(new Request(forwardUrl.toString(), { headers: forwardHeaders }));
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
          hooks: "/hooks/:projectId/{session-start|pre-edit|post-tool|stop}",
          ws: "/ws/:projectId",
          api: "/api/:projectId/*"
        }
      },
      200
    );
  }
} satisfies ExportedHandler<Env>;
