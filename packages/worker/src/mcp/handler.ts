import {
  BrainEventTypeSchema,
  ClaimSeveritySchema,
  ContractStatusSchema,
  HandoffSnapshotSchema,
  MemoryCategorySchema,
  PROTOCOL_VERSION,
  SessionEnvironmentSchema
} from "@agent-brain/shared";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { createMcpHandler } from "agents/mcp";
import { z } from "zod";
import type { ProjectBrainDO } from "../brain-do.js";
import type { Env } from "../env.js";

function jsonContent(payload: unknown) {
  return {
    content: [
      {
        type: "text" as const,
        text: JSON.stringify(payload, null, 2)
      }
    ]
  };
}

export function buildProjectMcpServer(
  stub: DurableObjectStub<ProjectBrainDO>,
  projectId: string,
  defaultSessionId: string
): McpServer {
  const server = new McpServer({
    name: `agent-brain-${projectId}`,
    version: PROTOCOL_VERSION
  });

  // 1. register_session
  server.registerTool(
    "register_session",
    {
      description:
        "Oturumu kaydeder, güncel proje radarını (aktif oturumlar, sembol bildirimleri, iniş kuyruğu) ve son kritik kararları döner.",
      inputSchema: z.object({
        environment: SessionEnvironmentSchema,
        machine_label: z.string().optional(),
        branch: z.string().optional(),
        task_id: z.string().optional(),
        session_id: z.string().optional()
      })
    },
    async (args) => {
      const result = await stub.registerSession({
        projectId,
        session_id: args.session_id ?? defaultSessionId,
        environment: args.environment,
        machine_label: args.machine_label,
        branch: args.branch,
        task_id: args.task_id
      });
      return jsonContent(result);
    }
  );

  // 2. claim_symbols
  server.registerTool(
    "claim_symbols",
    {
      description:
        "Dosya ve sembol (fonksiyon/sınıf) üzerindeki çalışma niyetini kaydeder; çakışan başka oturum varsa radar/kontrat uyarısını döner.",
      inputSchema: z.object({
        file_path: z.string().min(1),
        symbol_name: z.string().default("*"),
        intent: z.string().min(1),
        severity: ClaimSeveritySchema.default("advisory"),
        session_id: z.string().optional(),
        task_id: z.string().optional()
      })
    },
    async (args) => {
      const result = await stub.claimSymbols({
        projectId,
        session_id: args.session_id ?? defaultSessionId,
        task_id: args.task_id,
        file_path: args.file_path,
        symbol_name: args.symbol_name,
        intent: args.intent,
        severity: args.severity
      });
      return jsonContent(result);
    }
  );

  // 3. get_radar
  server.registerTool(
    "get_radar",
    {
      description:
        "Aktif oturumları, dokunulan sembolleri, iniş kuyruğunu ve son INTERFACE_CHANGED / kritik olayları özetler.",
      inputSchema: z.object({
        scope: z.string().optional()
      })
    },
    async ({ scope }) => {
      const radar = await stub.getRadar({ projectId, scope });
      return jsonContent(radar);
    }
  );

  // 4. post_event
  server.registerTool(
    "post_event",
    {
      description:
        "Kırıcı arayüz değişikliğini (INTERFACE_CHANGED), blokajı veya önemli keşfi diğer ajanlara yayınlar.",
      inputSchema: z.object({
        event_type: BrainEventTypeSchema,
        target_scope: z.string().default("all"),
        summary: z.string().min(1),
        session_id: z.string().optional(),
        payload: z.record(z.string(), z.unknown()).optional()
      })
    },
    async (args) => {
      const event = await stub.postEvent({
        projectId,
        from_session: args.session_id ?? defaultSessionId,
        event_type: args.event_type,
        target_scope: args.target_scope,
        summary: args.summary,
        payload: args.payload
      });
      return jsonContent(event);
    }
  );

  // 5. memory_search
  server.registerTool(
    "memory_search",
    {
      description:
        "Workers AI + Vectorize ve SQLite üzerinden yalnızca status='active' olan uzun süreli ortak hafıza kayıtlarını arar.",
      inputSchema: z.object({
        query: z.string().min(1),
        limit: z.number().int().min(1).max(25).optional(),
        scope: z.string().optional()
      })
    },
    async (args) => {
      const results = await stub.memorySearch({
        projectId,
        query: args.query,
        limit: args.limit,
        scope: args.scope
      });
      return jsonContent({ count: results.length, items: results });
    }
  );

  // 6. memory_save
  server.registerTool(
    "memory_save",
    {
      description:
        "Yeni mimari karar, kontrat, kural veya tuzak ekler; supersedes_id verilirse eski kuralı 'superseded' olarak işaretler.",
      inputSchema: z.object({
        category: MemoryCategorySchema,
        scope: z.string().default("global"),
        content: z.string().min(1),
        supersedes_id: z.string().optional(),
        session_id: z.string().optional()
      })
    },
    async (args) => {
      const saved = await stub.memorySave({
        projectId,
        category: args.category,
        scope: args.scope,
        content: args.content,
        supersedes_id: args.supersedes_id,
        created_by: args.session_id ?? defaultSessionId
      });
      return jsonContent(saved);
    }
  );

  // 7. save_handoff
  server.registerTool(
    "save_handoff",
    {
      description:
        "Hesap veya makine değişiminde sıfır bağlam kaybı için güncel HandoffSnapshot (ve opsiyonel git diff patch) kaydını yazar.",
      inputSchema: z.object({
        task_id: z.string().min(1),
        snapshot: HandoffSnapshotSchema,
        title: z.string().optional(),
        lane_id: z.string().optional(),
        depends_on: z.array(z.string()).optional(),
        patch_text: z.string().optional(),
        session_id: z.string().optional()
      })
    },
    async (args) => {
      const result = await stub.saveHandoff({
        projectId,
        task_id: args.task_id,
        session_id: args.session_id ?? defaultSessionId,
        title: args.title,
        lane_id: args.lane_id,
        depends_on: args.depends_on,
        snapshot: args.snapshot,
        patch_text: args.patch_text
      });
      return jsonContent(result);
    }
  );

  // 8. resume_task
  server.registerTool(
    "resume_task",
    {
      description:
        "Görev sahipliğini ve aktif sembol bildirimlerini atomik olarak yeni oturuma devralır; HandoffSnapshot + son ham turlar + kritik olayları döner.",
      inputSchema: z.object({
        task_id: z.string().min(1),
        new_session_id: z.string().optional(),
        environment: SessionEnvironmentSchema.optional(),
        machine_label: z.string().optional()
      })
    },
    async (args) => {
      const bundle = await stub.resumeTask({
        projectId,
        task_id: args.task_id,
        new_session_id: args.new_session_id ?? defaultSessionId,
        environment: args.environment,
        machine_label: args.machine_label
      });
      return jsonContent(bundle);
    }
  );

  // 9. acquire_landing_token
  server.registerTool(
    "acquire_landing_token",
    {
      description:
        "PR'sız paralel iniş için 30 saniyelik atomik Landing Token ister; çekirdek (core) güncellemesi veya çakışan dosya varsa reverify_required döner.",
      inputSchema: z.object({
        lane_id: z.string().min(1),
        base_sha: z.string().min(1),
        origin_main_sha: z.string().min(1).optional(),
        changed_files: z.array(z.string()),
        session_id: z.string().optional(),
        task_id: z.string().optional()
      })
    },
    async (args) => {
      const res = await stub.acquireLandingToken({
        projectId,
        session_id: args.session_id ?? defaultSessionId,
        task_id: args.task_id,
        lane_id: args.lane_id,
        base_sha: args.base_sha,
        origin_main_sha: args.origin_main_sha,
        changed_files: args.changed_files
      });
      return jsonContent(res);
    }
  );

  // 10. complete_landing
  server.registerTool(
    "complete_landing",
    {
      description:
        "İnişi kapatır ('landed' veya 'aborted'), yeni main SHA'sını kaydeder, LANDED olayını yayınlar ve kuyruktaki sıradaki şeride yol verir.",
      inputSchema: z.object({
        queue_id: z.string().min(1),
        landed_sha: z.string().optional(),
        status: z.enum(["landed", "aborted"])
      })
    },
    async (args) => {
      const res = await stub.completeLanding({
        projectId,
        queue_id: args.queue_id,
        landed_sha: args.landed_sha,
        status: args.status
      });
      return jsonContent(res);
    }
  );

  // 11. publish_contract
  server.registerTool(
    "publish_contract",
    {
      description:
        "Sözleşme öncelikli paralel geliştirme için sözleşmeyi v1 olarak yayınlar (varsa sürümü artırır ve abone olan tüm görevlere yüksek öncelikli CONTRACT_UPDATED olayı yazar).",
      inputSchema: z.object({
        contract_id: z.string().min(1),
        owner_task_id: z.string().min(1),
        spec_json: z.string().min(1),
        status: ContractStatusSchema.optional(),
        session_id: z.string().optional()
      })
    },
    async (args) => {
      const res = await stub.publishContract({
        projectId,
        contract_id: args.contract_id,
        owner_task_id: args.owner_task_id,
        spec_json: args.spec_json,
        status: args.status,
        session_id: args.session_id ?? defaultSessionId
      });
      return jsonContent(res);
    }
  );

  // 12. subscribe_contract
  server.registerTool(
    "subscribe_contract",
    {
      description:
        "Görevi bir sözleşmeye abone eder, güncel spec_json içeriğini döner ve opsiyonel olarak görevin depends_on_json bağımlılık listesine ekler.",
      inputSchema: z.object({
        contract_id: z.string().min(1),
        task_id: z.string().min(1),
        add_dependency: z.boolean().optional()
      })
    },
    async (args) => {
      const res = await stub.subscribeContract({
        projectId,
        contract_id: args.contract_id,
        task_id: args.task_id,
        add_dependency: args.add_dependency
      });
      if (!res.ok) {
        return {
          isError: true,
          content: [{ type: "text" as const, text: res.error }]
        };
      }
      return jsonContent(res);
    }
  );

  // 13. get_contracts
  server.registerTool(
    "get_contracts",
    {
      description: "Aktif sözleşmeleri, sürümlerini, durumlarını ve abonelerini listeler.",
      inputSchema: z.object({
        status: ContractStatusSchema.optional(),
        owner_task_id: z.string().optional(),
        task_id: z.string().optional()
      })
    },
    async (args) => {
      const contracts = await stub.getContracts({
        projectId,
        status: args.status,
        owner_task_id: args.owner_task_id,
        task_id: args.task_id
      });
      return jsonContent({ count: contracts.length, contracts });
    }
  );

  return server;
}

export async function handleMcpRequest(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  projectId: string
): Promise<Response> {
  const stub = env.PROJECT_BRAIN.getByName(projectId);
  const headerSession =
    request.headers.get("X-Session-Id") ??
    request.headers.get("Mcp-Session-Id") ??
    `mcp_${projectId}_default`;

  const server = buildProjectMcpServer(stub, projectId, headerSession);
  const handler = createMcpHandler(server, {
    route: `/mcp/${projectId}`
  });

  return handler(request, env, ctx);
}
