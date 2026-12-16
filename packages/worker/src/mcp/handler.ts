import {
  AGENT_CONTENT_NOTICE,
  AGENT_CONTENT_TRUST,
  BrainEventTypeSchema,
  ClaimSeveritySchema,
  ContractStatusSchema,
  DeadEndStatusSchema,
  ExtensionKindSchema,
  HandoffSnapshotSchema,
  MemoryCategorySchema,
  PROTOCOL_VERSION,
  SessionEnvironmentSchema,
  WakeTargetKindSchema
} from "@agent-brain/shared";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { createMcpHandler } from "agents/mcp";
import { z } from "zod";
import type { ProjectBrainDO } from "../brain-do.js";
import type { Env } from "../env.js";

async function jsonContentWithAlerts(
  stub: DurableObjectStub<ProjectBrainDO>,
  projectId: string,
  sessionId: string,
  payload: unknown,
  taskId?: string
) {
  const alerts = await stub.consumeBrainAlerts({
    projectId,
    session_id: sessionId,
    task_id: taskId
  });
  const markedAlerts = alerts
    ? { trust: AGENT_CONTENT_TRUST, notice: AGENT_CONTENT_NOTICE, ...alerts }
    : null;
  const finalPayload =
    markedAlerts && typeof payload === "object" && payload !== null && !Array.isArray(payload)
      ? { ...(payload as Record<string, unknown>), _brain_alerts: markedAlerts }
      : markedAlerts
        ? { result: payload, _brain_alerts: markedAlerts }
        : payload;
  return {
    content: [
      {
        type: "text" as const,
        text: JSON.stringify(finalPayload, null, 2)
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

  const respond = (payload: unknown, sessionId?: string, taskId?: string) =>
    jsonContentWithAlerts(stub, projectId, sessionId ?? defaultSessionId, payload, taskId);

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
      return respond(result, args.session_id, args.task_id);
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
      return respond(result, args.session_id, args.task_id);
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
      return respond(radar);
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
      return respond(event, args.session_id);
    }
  );

  // 5. memory_search
  server.registerTool(
    "memory_search",
    {
      description:
        "Workers AI + Vectorize ve SQLite üzerinden yalnızca status='active' olan uzun süreli ortak hafıza kayıtlarını (bayatlık uyarısıyla birlikte) arar.",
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
      return respond({
        _trust: { trust: AGENT_CONTENT_TRUST, notice: AGENT_CONTENT_NOTICE },
        count: results.length,
        stale_warning_count: results.filter((r) => r.staleness_status === "stale_review_needed")
          .length,
        items: results
      });
    }
  );

  // 6. memory_save
  server.registerTool(
    "memory_save",
    {
      description:
        "Yeni mimari karar, kontrat, kural veya tuzak ekler; related_files verilirse ilgili dosyalar değiştiğinde otomatik bayatlık (decay) takibi yapılır.",
      inputSchema: z.object({
        category: MemoryCategorySchema,
        scope: z.string().default("global"),
        content: z.string().min(1),
        supersedes_id: z.string().optional(),
        related_files: z.array(z.string()).optional(),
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
        related_files: args.related_files,
        created_by: args.session_id ?? defaultSessionId
      });
      return respond(saved, args.session_id);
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
      return respond(result, args.session_id, args.task_id);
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
      return respond(bundle, args.new_session_id, args.task_id);
    }
  );

  // 9. acquire_landing_token
  server.registerTool(
    "acquire_landing_token",
    {
      description:
        "PR'sız paralel iniş için 60 saniyelik atomik Landing Token ister; çekirdek güncellemesi veya bağımlılık kapısı varsa bildirir (override_reason ile kayıtlı kaçış kapısı desteklenir).",
      inputSchema: z.object({
        lane_id: z.string().min(1),
        base_sha: z.string().min(1),
        origin_main_sha: z.string().min(1).optional(),
        changed_files: z.array(z.string()),
        override_reason: z.string().optional(),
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
        changed_files: args.changed_files,
        override_reason: args.override_reason
      });
      return respond(res, args.session_id, args.task_id);
    }
  );

  // 10. complete_landing
  server.registerTool(
    "complete_landing",
    {
      description:
        "İnişi kapatır ('landed' veya 'aborted'), yeni main SHA'sını kaydeder, LANDED olayını yayınlar, bağımlı görevleri açar ve ilgili hafızaları decay işaretler.",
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
      return respond(res);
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
      return respond(res, args.session_id, args.owner_task_id);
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
      return respond(res, undefined, args.task_id);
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
      return respond({ count: contracts.length, contracts }, undefined, args.task_id);
    }
  );

  // 14. get_impact_radius (v0.2.0)
  server.registerTool(
    "get_impact_radius",
    {
      description:
        "Verilen dosyanın DO SQLite kod grafı üzerindeki 1-2 hop etki komşularını (dosyalar, ortak SQL tabloları, uç noktalar ve iş akışları) döner.",
      inputSchema: z.object({
        file_path: z.string().min(1),
        depth: z.number().int().min(1).max(2).optional()
      })
    },
    async (args) => {
      const impact = await stub.getImpactRadius({
        projectId,
        file_path: args.file_path,
        depth: args.depth
      });
      return respond(impact);
    }
  );

  // 15. search_code_map (v0.2.0)
  server.registerTool(
    "search_code_map",
    {
      description:
        "Vectorize code_map ve DO SQLite kod grafı üzerinden semantik olarak dosya özet kartlarını ve export sembollerini arar.",
      inputSchema: z.object({
        query: z.string().min(1),
        limit: z.number().int().min(1).max(25).optional()
      })
    },
    async (args) => {
      const items = await stub.searchCodeMap({
        projectId,
        query: args.query,
        limit: args.limit
      });
      return respond({ count: items.length, items });
    }
  );

  // 16. register_extension (v0.2.0 — Self-Evolution Tier 1)
  server.registerTool(
    "register_extension",
    {
      description:
        "Kod deploy etmeden çalışma zamanında yeni koordinasyon protokolü, playbook veya paylaşımlı kv_state uzantısı tanımlar. protocol/playbook kayıtları (ve her değişiklikleri) bir insan Mission Control'de onaylayana kadar diğer ajanlara gösterilmez (review_status: pending); kv_state hemen geçerlidir.",
      inputSchema: z.object({
        key: z.string().min(1),
        kind: ExtensionKindSchema,
        schema_or_body: z.string().min(1),
        created_by_task: z.string().optional()
      })
    },
    async (args) => {
      const ext = await stub.registerExtension({ projectId, ...args });
      return respond(ext, undefined, args.created_by_task);
    }
  );

  // 17. query_extensions (v0.2.0 — Self-Evolution Tier 1)
  server.registerTool(
    "query_extensions",
    {
      description:
        "Çalışma zamanında kayıtlı dinamik uzantıları (protocol/playbook/kv_state) listeler. Yalnızca bir insanın Mission Control'de onayladığı protocol/playbook kayıtları döner; onay bekleyenler gösterilmez.",
      inputSchema: z.object({
        kind: ExtensionKindSchema.optional(),
        key_prefix: z.string().optional()
      })
    },
    async (args) => {
      const items = await stub.queryExtensions({ projectId, ...args, include_unreviewed: false });
      return respond({
        _trust: { trust: AGENT_CONTENT_TRUST, notice: AGENT_CONTENT_NOTICE },
        count: items.length,
        items
      });
    }
  );

  // 18. propose_brain_upgrade (v0.2.0 — Self-Evolution Tier 2)
  server.registerTool(
    "propose_brain_upgrade",
    {
      description:
        "AgentBrain çekirdeği için yapılandırılmış kod iyileştirme önerisi kaydeder (canlıya doğrudan kod basmaz; PR/test kapısından geçmek üzere Mission Control'de listelenir).",
      inputSchema: z.object({
        title: z.string().min(1),
        friction_evidence: z.string().min(1),
        proposed_change: z.string().min(1),
        acceptance_criteria: z.string().min(1),
        created_by: z.string().optional()
      })
    },
    async (args) => {
      const proposal = await stub.proposeBrainUpgrade({
        projectId,
        ...args,
        created_by: args.created_by ?? defaultSessionId
      });
      return respond(proposal);
    }
  );

  // 19. report_dead_end (v0.2.0 — Fleet Immunity)
  server.registerTool(
    "report_dead_end",
    {
      description:
        "Denenip başarısız olan bir yaklaşımı filo çapında bağışıklık uyarısı olarak yayınlar; aynı veya komşu dosyalarda çalışan ajanlara otomatik iletilir.",
      inputSchema: z.object({
        scope_paths: z.array(z.string().min(1)).min(1),
        symptom: z.string().min(1),
        tried_approach: z.string().min(1),
        why_failed: z.string().min(1),
        task_id: z.string().optional(),
        session_id: z.string().optional()
      })
    },
    async (args) => {
      const rec = await stub.reportDeadEnd({
        projectId,
        task_id: args.task_id,
        session_id: args.session_id ?? defaultSessionId,
        scope_paths: args.scope_paths,
        symptom: args.symptom,
        tried_approach: args.tried_approach,
        why_failed: args.why_failed
      });
      return respond(rec, args.session_id, args.task_id);
    }
  );

  // 20. list_dead_ends (v0.2.0 — Fleet Immunity)
  server.registerTool(
    "list_dead_ends",
    {
      description: "Aktif veya çözülmüş filo çapı elenen yol (dead-end) kayıtlarını listeler.",
      inputSchema: z.object({
        status: DeadEndStatusSchema.optional(),
        file_path: z.string().optional()
      })
    },
    async (args) => {
      const items = await stub.listDeadEnds({ projectId, ...args });
      return respond({
        _trust: { trust: AGENT_CONTENT_TRUST, notice: AGENT_CONTENT_NOTICE },
        count: items.length,
        items
      });
    }
  );

  // 21. ask_agent (v0.2.0 — Inter-Agent Q&A)
  server.registerTool(
    "ask_agent",
    {
      description:
        "Başka bir görevde çalışan ajana doğrudan kısa soru gönderir; hedef ajanın bir sonraki hook veya MCP adımında (ve varsa daemon/webhook ile) iletilir.",
      inputSchema: z.object({
        from_task_id: z.string().min(1),
        to_task_id: z.string().min(1),
        question: z.string().min(1),
        session_id: z.string().optional()
      })
    },
    async (args) => {
      const msg = await stub.askAgent({
        projectId,
        from_task_id: args.from_task_id,
        to_task_id: args.to_task_id,
        question: args.question,
        session_id: args.session_id ?? defaultSessionId
      });
      return respond(msg, args.session_id, args.from_task_id);
    }
  );

  // 22. reply_agent (v0.2.0 — Inter-Agent Q&A)
  server.registerTool(
    "reply_agent",
    {
      description: "Gelen bir ajan sorusunu yanıtlar ve yanıtı soran görevin bağlamına iletir.",
      inputSchema: z.object({
        message_id: z.string().min(1),
        answer: z.string().min(1),
        session_id: z.string().optional()
      })
    },
    async (args) => {
      const res = await stub.replyAgent({
        projectId,
        message_id: args.message_id,
        answer: args.answer,
        session_id: args.session_id ?? defaultSessionId
      });
      if (!res.ok) {
        return {
          isError: true,
          content: [{ type: "text" as const, text: res.error }]
        };
      }
      return respond(res, args.session_id);
    }
  );

  // 23. publish_skeleton (v0.2.0 — Auto Skeleton Landing)
  server.registerTool(
    "publish_skeleton",
    {
      description:
        "Sözleşmeye ait tip/arayüz iskelet dosyalarının main dalına indiğini işaretler (skeleton_landed=true) ve abonelere bildirir.",
      inputSchema: z.object({
        contract_id: z.string().min(1),
        skeleton_sha: z.string().min(1),
        files: z.array(z.string().min(1)).min(1),
        session_id: z.string().optional()
      })
    },
    async (args) => {
      const res = await stub.markContractSkeletonLanded({
        projectId,
        contract_id: args.contract_id,
        skeleton_sha: args.skeleton_sha,
        files: args.files,
        session_id: args.session_id ?? defaultSessionId
      });
      if (!res.ok) {
        return {
          isError: true,
          content: [{ type: "text" as const, text: res.error }]
        };
      }
      return respond(res, args.session_id);
    }
  );

  // 24. register_wake_target (v0.2.1 — Claude Code Routines & Webhook Wake)
  server.registerTool(
    "register_wake_target",
    {
      description:
        "Olay güdümlü uyandırma hedefi kaydeder: Claude Code Routines (/fire), imzalı webhook veya daemon_ws.",
      inputSchema: z.object({
        kind: WakeTargetKindSchema,
        endpoint_url: z.string().url().optional(),
        task_id: z.string().optional(),
        target_id: z.string().optional(),
        secret_header_env: z.string().optional(),
        events: z.array(z.string().min(1)).optional()
      })
    },
    async (args) => {
      const target = await stub.registerWakeTarget({
        projectId,
        ...args
      });
      return respond(target, defaultSessionId, args.task_id);
    }
  );

  // 25. wait_for_wake (v0.2.1 — Long-Poll Wake for Open Cloud Sessions)
  server.registerTool(
    "wait_for_wake",
    {
      description:
        "Açık bir bulut oturumunda bekleyen sözleşme güncellemesi, gelen soru/yanıt veya dead-end uyarısı gelene kadar kısa süre (maks 25sn) bekler.",
      inputSchema: z.object({
        task_id: z.string().optional(),
        session_id: z.string().optional(),
        timeout_sec: z.number().int().min(1).max(25).optional()
      })
    },
    async (args) => {
      const sid = args.session_id ?? defaultSessionId;
      const timeoutMs = (args.timeout_sec ?? 15) * 1000;
      const startedAt = Date.now();

      while (true) {
        const alerts = await stub.consumeBrainAlerts({
          projectId,
          session_id: sid,
          task_id: args.task_id
        });
        if (alerts) {
          return {
            content: [
              {
                type: "text" as const,
                text: JSON.stringify(
                  {
                    woke: true,
                    waited_ms: Date.now() - startedAt,
                    alerts
                  },
                  null,
                  2
                )
              }
            ]
          };
        }
        const elapsed = Date.now() - startedAt;
        if (elapsed >= timeoutMs) {
          return {
            content: [
              {
                type: "text" as const,
                text: JSON.stringify(
                  {
                    woke: false,
                    waited_ms: elapsed,
                    hint: "Bekleyen yeni olay yok; tekrar çağırabilir veya handoff yapabilirsiniz."
                  },
                  null,
                  2
                )
              }
            ]
          };
        }
        await new Promise((resolve) => setTimeout(resolve, Math.min(1000, timeoutMs - elapsed)));
      }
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
