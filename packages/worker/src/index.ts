import {
  AgentBrainConfigSchema,
  BrainEventTypeSchema,
  ClaimSeveritySchema,
  ContractStatusSchema,
  HandoffSnapshotSchema,
  MemoryCategorySchema,
  PROTOCOL_VERSION,
  SessionEnvironmentSchema
} from "@agent-brain/shared";
import { z } from "zod";
import { ProjectBrainDO } from "./brain-do.js";
import type { Env } from "./env.js";
import { handleHookRequest } from "./hooks/handler.js";
import { handleMcpRequest } from "./mcp/handler.js";
import { verifyBrainApiKey, verifyDashboardAuth } from "./security/auth.js";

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

  // Dashboard + CLI read/memory management endpoints accept DASHBOARD_TOKEN or BRAIN_API_KEY
  const isDashboardEligible =
    subPath === "snapshot" ||
    subPath === "radar" ||
    subPath === "events" ||
    subPath === "contracts" ||
    subPath.startsWith("memory");

  const authorized = isDashboardEligible
    ? await verifyDashboardAuth(request, env.DASHBOARD_TOKEN, env.BRAIN_API_KEY)
    : await verifyBrainApiKey(request, env.BRAIN_API_KEY);

  if (!authorized) {
    return jsonResponse({ ok: false, error: "Unauthorized" }, 401);
  }

  try {
    if (request.method === "GET" && subPath === "snapshot") {
      return jsonResponse(await stub.getDashboardSnapshot(projectId));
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
      const items = await stub.memorySearch({
        projectId,
        query: q,
        limit: Number.isFinite(limit) ? limit : 10,
        scope
      });
      return jsonResponse({ items });
    }

    if (request.method === "POST" && subPath === "memory") {
      const body = z
        .object({
          category: MemoryCategorySchema,
          scope: z.string().optional(),
          content: z.string().min(1),
          supersedes_id: z.string().optional(),
          created_by: z.string().optional()
        })
        .parse(await request.json());
      return jsonResponse(await stub.memorySave({ projectId, ...body }));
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
      return jsonResponse({ ok: true, item: updated });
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
          session_id: z.string().optional()
        })
        .parse(await request.json());
      return jsonResponse(await stub.publishContract({ projectId, ...body }));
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

    if (request.method === "POST" && subPath === "resume") {
      const body = z
        .object({
          task_id: z.string().min(1),
          new_session_id: z.string().optional(),
          environment: SessionEnvironmentSchema.optional(),
          machine_label: z.string().optional()
        })
        .parse(await request.json());
      return jsonResponse(await stub.resumeTask({ projectId, ...body }));
    }

    if (request.method === "POST" && subPath === "landing/acquire") {
      const body = z
        .object({
          session_id: z.string().min(1),
          task_id: z.string().optional(),
          lane_id: z.string().min(1),
          base_sha: z.string().min(1),
          origin_main_sha: z.string().min(1).optional(),
          changed_files: z.array(z.string())
        })
        .parse(await request.json());
      return jsonResponse(await stub.acquireLandingToken({ projectId, ...body }));
    }

    if (request.method === "GET" && subPath.startsWith("landing/")) {
      const queueId = subPath.slice("landing/".length);
      const entry = await stub.getLandingEntry(queueId);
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
          status: z.enum(["landed", "aborted"])
        })
        .parse(await request.json());
      return jsonResponse(await stub.completeLanding({ projectId, ...body }));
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
