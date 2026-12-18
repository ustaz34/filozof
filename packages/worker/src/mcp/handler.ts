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
  WakeTargetKindSchema,
  capHandoffSnapshot,
  sanitizeAgentText
} from "@agent-brain/shared";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { createMcpHandler } from "agents/mcp";
import { z } from "zod";
import type { ProjectBrainDO } from "../brain-do.js";
import type { Env } from "../env.js";
import { PATCH_CHUNK_DEFAULT_BYTES } from "../brain/handoff.js";

/** get_handoff_patch_chunk: default 16 KB, at most 24 KB per call (#18). */
const MCP_PATCH_CHUNK_MAX_BYTES = 24 * 1024;
/**
 * Claude Code moves an MCP text result over 50,000 characters to a file and caps results at
 * 25,000 tokens by default (https://code.claude.com/docs/en/mcp#mcp-output-limits-and-warnings).
 * resume_task stays below this many characters (token ratio of JSON is not documented, so the
 * budget leaves room below both limits).
 */
export const MCP_RESUME_TEXT_BUDGET = 40_000;

const SESSION_REQUIRED_MESSAGE =
  "session_id gerekli: SessionStart hook bağlamında verilen session_id değerini bu araca `session_id` olarak geçin (resume_task için `new_session_id`). Ortak bir varsayılan oturum kullanılmaz; aksi halde ajanlar birbirinin kilitlerini ve uyarılarını karıştırır.";

function errorResult(text: string) {
  return { isError: true, content: [{ type: "text" as const, text }] };
}

/** Every string in agent-written alert data is flattened/sanitized before an agent reads it (#34). */
function sanitizeDeep(value: unknown): unknown {
  if (typeof value === "string") return sanitizeAgentText(value);
  if (Array.isArray(value)) return value.map(sanitizeDeep);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, sanitizeDeep(v)]));
  }
  return value;
}

/**
 * #18: the resume bundle as compact JSON within MCP_RESUME_TEXT_BUDGET. Trims, in order: old
 * critical events, raw outputs of the verbatim tail, the inline patch (then paged with
 * get_handoff_patch_chunk), older tail turns, and finally the test output in the snapshot.
 */
export function fitResumeBundle(bundle: Record<string, unknown>, budget = MCP_RESUME_TEXT_BUDGET): Record<string, unknown> {
  const out: Record<string, unknown> = { ...bundle };
  // The task row repeats the snapshot and the tail as raw JSON strings; they are returned parsed.
  if (out.task && typeof out.task === "object") {
    const { handoff_snapshot_json: _s, verbatim_tail_json: _t, ...task } = out.task as Record<string, unknown>;
    out.task = task;
  }
  if (out.handoff_snapshot && typeof out.handoff_snapshot === "object") {
    out.handoff_snapshot = capHandoffSnapshot(out.handoff_snapshot as Parameters<typeof capHandoffSnapshot>[0]);
  }
  const size = () => JSON.stringify(out).length;
  const trimmed: string[] = [];
  if (size() <= budget) return out;
  if (Array.isArray(out.critical_events) && out.critical_events.length > 5) {
    out.critical_events = out.critical_events.slice(0, 5);
    trimmed.push("critical_events");
  }
  if (size() > budget && Array.isArray(out.verbatim_tail)) {
    out.verbatim_tail = (out.verbatim_tail as Array<Record<string, unknown>>).map((t) => {
      const { raw_output: _drop, ...rest } = t;
      return rest;
    });
    trimmed.push("verbatim_tail.raw_output");
  }
  if (size() > budget && typeof out.inline_patch === "string") {
    out.inline_patch = null;
    const info = (out.patch_info && typeof out.patch_info === "object" ? out.patch_info : {}) as Record<string, unknown>;
    out.patch_info = { ...info, inline: false };
    trimmed.push("inline_patch");
  }
  while (size() > budget && Array.isArray(out.verbatim_tail) && out.verbatim_tail.length > 0) {
    out.verbatim_tail = (out.verbatim_tail as unknown[]).slice(1);
    if (!trimmed.includes("verbatim_tail")) trimmed.push("verbatim_tail");
  }
  if (size() > budget && out.handoff_snapshot && typeof out.handoff_snapshot === "object") {
    const snap = { ...(out.handoff_snapshot as Record<string, unknown>) };
    snap.last_test_output = "…[MCP çıktı sınırı nedeniyle çıkarıldı; REST GET /api/:projectId/handoff/:task_id ile okuyun]…";
    out.handoff_snapshot = snap;
    trimmed.push("handoff_snapshot.last_test_output");
  }
  if (size() > budget && Array.isArray(out.transferred_claims) && out.transferred_claims.length > 10) {
    out.transferred_claims = out.transferred_claims.slice(0, 10);
    trimmed.push("transferred_claims");
  }
  out._trimmed_for_mcp_output_limit = trimmed;
  return out;
}

async function jsonContentWithAlerts(
  stub: DurableObjectStub<ProjectBrainDO>,
  projectId: string,
  sessionId: string | null,
  payload: unknown,
  taskId?: string,
  opts: { compact?: boolean } = {}
) {
  // Alerts are consumed (marked seen) per identity: never for an unknown caller (#2).
  const alerts =
    sessionId || taskId
      ? await stub.consumeBrainAlerts({
          projectId,
          session_id: sessionId ?? undefined,
          task_id: taskId
        })
      : null;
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
        text: opts.compact ? JSON.stringify(finalPayload) : JSON.stringify(finalPayload, null, 2)
      }
    ]
  };
}

export function buildProjectMcpServer(
  stub: DurableObjectStub<ProjectBrainDO>,
  projectId: string,
  /** Only an explicit X-Session-Id header; never the MCP transport id or a shared default (#2). */
  headerSessionId: string | null
): McpServer {
  const server = new McpServer({
    name: `agent-brain-${projectId}`,
    version: PROTOCOL_VERSION
  });

  const sessionFor = (argSessionId?: string): string | null =>
    argSessionId?.trim() || headerSessionId?.trim() || null;
  const respond = (
    payload: unknown,
    sessionId?: string | null,
    taskId?: string,
    opts: { compact?: boolean } = {}
  ) => jsonContentWithAlerts(stub, projectId, sessionId ?? headerSessionId, payload, taskId, opts);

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
      const sid = sessionFor(args.session_id);
      if (!sid) return errorResult(SESSION_REQUIRED_MESSAGE);
      const result = await stub.registerSession({
        projectId,
        session_id: sid,
        environment: args.environment,
        machine_label: args.machine_label,
        branch: args.branch,
        task_id: args.task_id
      });
      return respond(result, sid, args.task_id);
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
      const sid = sessionFor(args.session_id);
      if (!sid) return errorResult(SESSION_REQUIRED_MESSAGE);
      const result = await stub.claimSymbols({
        projectId,
        session_id: sid,
        task_id: args.task_id,
        file_path: args.file_path,
        symbol_name: args.symbol_name,
        intent: args.intent,
        severity: args.severity
      });
      return respond(result, sid, args.task_id);
    }
  );

  // 3. get_radar
  server.registerTool(
    "get_radar",
    {
      description:
        "Aktif oturumları, dokunulan sembolleri, iniş kuyruğunu, sahipsiz açık görevleri (open_tasks; resume_task ile devralınır) ve son INTERFACE_CHANGED / kritik olayları özetler.",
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
      const sid = sessionFor(args.session_id);
      if (!sid) return errorResult(SESSION_REQUIRED_MESSAGE);
      const event = await stub.postEvent({
        projectId,
        from_session: sid,
        event_type: args.event_type,
        target_scope: args.target_scope,
        summary: args.summary,
        payload: args.payload
      });
      return respond(event, sid);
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
      const sid = sessionFor(args.session_id);
      if (!sid) return errorResult(SESSION_REQUIRED_MESSAGE);
      const saved = await stub.memorySave({
        projectId,
        category: args.category,
        scope: args.scope,
        content: args.content,
        supersedes_id: args.supersedes_id,
        related_files: args.related_files,
        created_by: sid
      });
      if (!saved.ok) {
        return errorResult(JSON.stringify(saved));
      }
      return respond(saved, sid);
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
      const sid = sessionFor(args.session_id);
      if (!sid) return errorResult(SESSION_REQUIRED_MESSAGE);
      const result = await stub.saveHandoff({
        projectId,
        task_id: args.task_id,
        session_id: sid,
        title: args.title,
        lane_id: args.lane_id,
        depends_on: args.depends_on,
        snapshot: args.snapshot,
        patch_text: args.patch_text
      });
      return respond(result, sid, args.task_id);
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
      const sid = sessionFor(args.new_session_id);
      if (!sid) return errorResult(SESSION_REQUIRED_MESSAGE);
      const bundle = await stub.resumeTask({
        projectId,
        task_id: args.task_id,
        new_session_id: sid,
        environment: args.environment,
        machine_label: args.machine_label
      });
      // #18: compact JSON within Claude Code's MCP output limit; a large patch is paged with
      // get_handoff_patch_chunk (patch_info.inline=false).
      return respond(fitResumeBundle(bundle as unknown as Record<string, unknown>), sid, args.task_id, {
        compact: true
      });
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
      const sid = sessionFor(args.session_id);
      if (!sid) return errorResult(SESSION_REQUIRED_MESSAGE);
      const res = await stub.acquireLandingToken({
        projectId,
        session_id: sid,
        task_id: args.task_id,
        lane_id: args.lane_id,
        base_sha: args.base_sha,
        origin_main_sha: args.origin_main_sha,
        changed_files: args.changed_files,
        override_reason: args.override_reason
      });
      return respond(res, sid, args.task_id);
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
        expected_version: z
          .number()
          .int()
          .min(1)
          .optional()
          .describe("Okuduğunuz sürüm; sözleşme bu arada değiştiyse yazım version_conflict ile reddedilir."),
        takeover_reason: z
          .string()
          .optional()
          .describe("Başka bir görevin sahip olduğu sözleşmeyi devralırken zorunlu gerekçe (herkese kaydedilir)."),
        session_id: z.string().optional()
      })
    },
    async (args) => {
      const sid = sessionFor(args.session_id);
      if (!sid) return errorResult(SESSION_REQUIRED_MESSAGE);
      const res = await stub.publishContract({
        projectId,
        contract_id: args.contract_id,
        owner_task_id: args.owner_task_id,
        spec_json: args.spec_json,
        status: args.status,
        session_id: sid,
        expected_version: args.expected_version,
        takeover_reason: args.takeover_reason
      });
      if (!res.ok) {
        return errorResult(JSON.stringify(res));
      }
      return respond(res, sid, args.owner_task_id);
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
        created_by: args.created_by ?? headerSessionId ?? "mcp"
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
      const sid = sessionFor(args.session_id);
      if (!sid) return errorResult(SESSION_REQUIRED_MESSAGE);
      const rec = await stub.reportDeadEnd({
        projectId,
        task_id: args.task_id,
        session_id: sid,
        scope_paths: args.scope_paths,
        symptom: args.symptom,
        tried_approach: args.tried_approach,
        why_failed: args.why_failed
      });
      return respond(rec, sid, args.task_id);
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

  // 21. ask_agent (v0.2.0 — Inter-Agent Q&A; v0.3: to_session_id, task-less sender)
  server.registerTool(
    "ask_agent",
    {
      description:
        "Başka bir ajana doğrudan kısa soru gönderir. Hedef bir GÖREV (to_task_id) ya da TEK BİR OTURUM (to_session_id; oturum kimliklerini list_sessions verir, göreve bağlı olmayan oturumlara ulaşmanın yolu budur) olur; ikisi birlikte verilmez. " +
        "from_task_id isteğe bağlıdır (görevsiz oturum yalnız session_id ile sorar). Soru hedefin bir sonraki hook veya MCP adımında iletilir; hedefte uyandırıcı kuruluysa (agent-brain init) boştaki oturum uyandırılır. Yanıt gönderen oturuma aynı yoldan gelir.",
      inputSchema: z.object({
        from_task_id: z.string().min(1).optional(),
        to_task_id: z.string().min(1).optional(),
        to_session_id: z.string().min(1).optional(),
        question: z.string().min(1),
        session_id: z.string().optional()
      })
    },
    async (args) => {
      const sid = sessionFor(args.session_id);
      if (!sid) return errorResult(SESSION_REQUIRED_MESSAGE);
      const res = await stub.askAgentChecked({
        projectId,
        from_task_id: args.from_task_id,
        to_task_id: args.to_task_id,
        to_session_id: args.to_session_id,
        question: args.question,
        session_id: sid
      });
      if (!res.ok) return errorResult(res.error);
      // Flat record as before, plus where it went (a session target says whether it is idle).
      return respond({ ...res.message, target: res.target }, sid, args.from_task_id);
    }
  );

  // 21b. list_sessions: who can be written to
  server.registerTool(
    "list_sessions",
    {
      description:
        "Kayıtlı oturumları (session_id, görev, makine, dal, durum, son sinyalin yaşı) listeler: ask_agent(to_session_id) için kime yazılacağını buradan bul. " +
        "'idle' oturum boşta ya da kapalıdır; yine de yazılabilir (mesaj bir sonraki adımında teslim edilir). Alt ajan oturumları varsayılan olarak gizlidir.",
      inputSchema: z.object({
        status: z.enum(["active", "idle", "all"]).default("all"),
        include_subagents: z.boolean().default(false),
        limit: z.number().int().min(1).max(100).default(30)
      })
    },
    async (args) => {
      const res = await stub.listSessions({ projectId, ...args });
      // machine_label / branch / task_id are agent-written: sanitized and marked as untrusted data.
      return respond({
        _trust: { trust: AGENT_CONTENT_TRUST, notice: AGENT_CONTENT_NOTICE },
        ...(sanitizeDeep(res) as Record<string, unknown>)
      });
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
      const sid = sessionFor(args.session_id);
      if (!sid) return errorResult(SESSION_REQUIRED_MESSAGE);
      const res = await stub.replyAgent({
        projectId,
        message_id: args.message_id,
        answer: args.answer,
        session_id: sid
      });
      if (!res.ok) {
        return {
          isError: true,
          content: [{ type: "text" as const, text: res.error }]
        };
      }
      return respond(res, sid);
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
      const sid = sessionFor(args.session_id);
      if (!sid) return errorResult(SESSION_REQUIRED_MESSAGE);
      const res = await stub.markContractSkeletonLanded({
        projectId,
        contract_id: args.contract_id,
        skeleton_sha: args.skeleton_sha,
        files: args.files,
        session_id: sid
      });
      if (!res.ok) {
        return {
          isError: true,
          content: [{ type: "text" as const, text: res.error }]
        };
      }
      return respond(res, sid);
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
      return respond(target, headerSessionId, args.task_id);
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
      const sid = sessionFor(args.session_id);
      if (!sid && !args.task_id) return errorResult(SESSION_REQUIRED_MESSAGE);
      const timeoutMs = (args.timeout_sec ?? 15) * 1000;
      const startedAt = Date.now();

      while (true) {
        const alerts = await stub.consumeBrainAlerts({
          projectId,
          session_id: sid ?? undefined,
          task_id: args.task_id
        });
        if (alerts) {
          // #34: alert text is written by other agents: sanitized and marked as untrusted data.
          return {
            content: [
              {
                type: "text" as const,
                text: JSON.stringify(
                  {
                    woke: true,
                    waited_ms: Date.now() - startedAt,
                    trust: AGENT_CONTENT_TRUST,
                    notice: AGENT_CONTENT_NOTICE,
                    alerts: sanitizeDeep(alerts)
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

  // 26. release_claims (#22)
  server.registerTool(
    "release_claims",
    {
      description:
        "Bu oturumun kendi sembol bildirimlerini (kilitlerini) bırakır: hepsini, bir dosyayı veya bir dosya#sembolü. Başka oturumun kilidi için override_claim kullanın.",
      inputSchema: z.object({
        session_id: z.string().optional(),
        file_path: z.string().optional(),
        symbol_name: z.string().optional()
      })
    },
    async (args) => {
      const sid = sessionFor(args.session_id);
      if (!sid) return errorResult(SESSION_REQUIRED_MESSAGE);
      const res = await stub.releaseClaims({
        projectId,
        session_id: sid,
        file_path: args.file_path,
        symbol_name: args.symbol_name
      });
      return respond(res, sid);
    }
  );

  // 27. override_claim (#22)
  server.registerTool(
    "override_claim",
    {
      description:
        "Başka oturumun kırıcı (breaking_contract) kilidini gerekçe yazarak geçer; OVERRIDE_USED olarak herkese kaydedilir ve bu oturum o dosyayı bir kira süresi boyunca düzenleyebilir.",
      inputSchema: z.object({
        session_id: z.string().optional(),
        file_path: z.string().min(1),
        symbol_name: z.string().optional(),
        reason: z.string().min(1)
      })
    },
    async (args) => {
      const sid = sessionFor(args.session_id);
      if (!sid) return errorResult(SESSION_REQUIRED_MESSAGE);
      const res = await stub.overrideClaim({
        projectId,
        session_id: sid,
        file_path: args.file_path,
        symbol_name: args.symbol_name,
        reason: args.reason
      });
      if (!res.ok) return errorResult(JSON.stringify(res));
      return respond(res, sid);
    }
  );

  // 28. get_handoff_patch_chunk (#18)
  server.registerTool(
    "get_handoff_patch_chunk",
    {
      description:
        "resume_task patch_info.inline=false döndüğünde görev yamasını parça parça okur (varsayılan 16 KB, en çok 24 KB). next_offset null olana kadar çağırın; parçaları birleştirip sha256 ile doğrulayın.",
      inputSchema: z.object({
        task_id: z.string().min(1),
        offset: z.number().int().min(0).optional(),
        limit: z.number().int().min(1024).max(MCP_PATCH_CHUNK_MAX_BYTES).optional()
      })
    },
    async (args) => {
      const res = await stub.getHandoffPatchChunk({
        projectId,
        task_id: args.task_id,
        offset: args.offset,
        limit: Math.min(args.limit ?? PATCH_CHUNK_DEFAULT_BYTES, MCP_PATCH_CHUNK_MAX_BYTES)
      });
      if (!res.ok) return errorResult(JSON.stringify(res));
      return { content: [{ type: "text" as const, text: JSON.stringify(res) }] };
    }
  );

  // 29. resolve_dead_end (#41)
  server.registerTool(
    "resolve_dead_end",
    {
      description:
        "Bir elenen yol (dead-end) kaydını çözüldü olarak işaretler; artık ajanlara uyarı olarak gönderilmez. resolution ne değiştiğini söyler.",
      inputSchema: z.object({
        id: z.string().min(1),
        resolution: z.string().min(1),
        session_id: z.string().optional()
      })
    },
    async (args) => {
      const sid = sessionFor(args.session_id);
      const rec = await stub.resolveDeadEnd({
        projectId,
        id: args.id,
        resolution: args.resolution,
        resolved_by: sid ?? undefined
      });
      if (!rec) return errorResult(`Dead-end bulunamadı: '${args.id}'`);
      return respond(rec, sid);
    }
  );

  // 30. review_memory (#39)
  server.registerTool(
    "review_memory",
    {
      description:
        "Bayat (stale_review_needed) bir hafıza kaydını gözden geçirir: still_valid=true bayatlık işaretini kaldırır, false kaydı emekliye ayırır.",
      inputSchema: z.object({
        id: z.string().min(1),
        still_valid: z.boolean(),
        note: z.string().optional(),
        session_id: z.string().optional()
      })
    },
    async (args) => {
      const sid = sessionFor(args.session_id);
      const item = await stub.reviewMemoryItem({
        projectId,
        id: args.id,
        still_valid: args.still_valid,
        note: args.note,
        reviewed_by: sid ?? undefined
      });
      if (!item) return errorResult(`Hafıza kaydı bulunamadı: '${args.id}'`);
      return respond(item, sid);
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
  // #2: identity comes from the tool's session_id argument or an explicit X-Session-Id header.
  // Mcp-Session-Id is the MCP transport session, not the agent; there is no shared default.
  const headerSession = request.headers.get("X-Session-Id")?.trim() || null;

  const server = buildProjectMcpServer(stub, projectId, headerSession);
  const handler = createMcpHandler(server, {
    route: `/mcp/${projectId}`
  });

  return handler(request, env, ctx);
}
