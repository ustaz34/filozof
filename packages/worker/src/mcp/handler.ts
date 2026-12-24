import { ERROR_ID } from "../brain/errors.js";
import { ScopePathSchema } from "../brain/path-scope.js";
import {
  agentContentNotice,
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
  defuseAgentText, sanitizeAgentText,
  plural,
  say
} from "@agent-brain/shared";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { createMcpHandler } from "agents/mcp";
import { z } from "zod";
import type { ProjectBrainDO } from "../brain-do.js";
import { brainOf } from "../language.js";
import type { Env } from "../env.js";
import { pathPlacer } from "../repo-path.js";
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

const sessionRequired = () =>
  say(
    "session_id gerekli: SessionStart hook bağlamında verilen session_id değerini bu araca `session_id` olarak geçin (resume_task için `new_session_id`). Ortak bir varsayılan oturum kullanılmaz; aksi halde ajanlar birbirinin kilitlerini ve uyarılarını karıştırır.",
    "session_id is required: pass the session_id from the SessionStart hook's context to this tool as `session_id` (`new_session_id` for resume_task). There is no shared default session; with one, agents would mix up each other's locks and warnings."
  );

function jsonResult(value: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(defused(value), null, 2) }] };
}

function errorResult(text: string) {
  return { isError: true, content: [{ type: "text" as const, text }] };
}

/**
 * Every result goes through this, so a new tool cannot forget it: agents' text in any field may not
 * pass for a host or system line. Exact text matters in VERBATIM_KEYS; those are left as they are.
 */
const trustMark = () => ({ trust: AGENT_CONTENT_TRUST, notice: agentContentNotice() });

/** Exact text matters in these (a patch is applied, a contract is compared): marked, never rewritten. */
const VERBATIM_KEYS = new Set(["inline_patch", "spec_json"]);

/** A result with other agents' text: marked as data, and nothing in it can pass for a host or system line. */
function marked(value: object): Record<string, unknown> {
  return { _trust: trustMark(), ...(defused(value) as Record<string, unknown>) };
}

function defused(value: unknown): unknown {
  const walk = (v: unknown): unknown => {
    if (typeof v === "string") return defuseAgentText(v);
    if (Array.isArray(v)) return v.map(walk);
    if (!v || typeof v !== "object") return v;
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, VERBATIM_KEYS.has(k) ? x : walk(x)]));
  };
  return walk(value);
}

/** Every string in agent-written alert data is flattened/sanitized before an agent reads it (#34). */
function sanitizeDeep(value: unknown, maxBytes?: number): unknown {
  if (typeof value === "string") return sanitizeAgentText(value, { maxBytes });
  if (Array.isArray(value)) return value.map((v) => sanitizeDeep(v, maxBytes));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, sanitizeDeep(v, maxBytes)]));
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
  // The two long texts are cut first, to a share that leaves room for the rest: both can be paged.
  const summary = out.session_summary as { text: string; next_offset: number | null } | undefined;
  if (summary && summary.text.length > budget * 0.35) {
    const keep = Math.floor(budget * 0.35);
    out.session_summary = { ...summary, text: summary.text.slice(0, keep), next_offset: keep };
    trimmed.push(say(
      'session_summary (devamı: read_task_text kind="session_summary" offset=next_offset)',
      "session_summary (the rest: read_task_text kind=\"session_summary\" offset=next_offset)"
    ));
  }
  const taskRow = out.task as Record<string, unknown> | undefined;
  if (size() > budget && typeof taskRow?.pinned_goal === "string" && taskRow.pinned_goal.length > budget * 0.25) {
    out.task = { ...taskRow, pinned_goal: taskRow.pinned_goal.slice(0, Math.floor(budget * 0.25)) };
    trimmed.push(say('task.pinned_goal (tamamı: read_task_text kind="pinned_goal")', "task.pinned_goal (all of it: read_task_text kind=\"pinned_goal\")"));
  }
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
    snap.last_test_output = say(
      "…[MCP çıktı sınırı nedeniyle çıkarıldı; REST GET /api/:projectId/handoff/:task_id ile okuyun]…",
      "…[left out because of the MCP output limit; read it with REST GET /api/:projectId/handoff/:task_id]…"
    );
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

const ALERT_FIELD_MAX_BYTES = 12_000;

async function jsonContentWithAlerts(
  stub: DurableObjectStub<ProjectBrainDO>,
  projectId: string,
  sessionId: string | null,
  payload: unknown,
  opts: { compact?: boolean } = {}
) {
  // Alerts are consumed (marked seen) per caller session only (#2). A task id in the arguments says
  // what the call is about, not who is calling: it must not take that task's messages.
  const alerts = sessionId ? await stub.consumeBrainAlerts({ projectId, session_id: sessionId }) : null;
  const markedAlerts = alerts
    ? {
        trust: AGENT_CONTENT_TRUST,
        notice: agentContentNotice(),
        // One huge field must not push the tool's own result out; get_message returns a cut message whole.
        ...(sanitizeDeep(alerts, ALERT_FIELD_MAX_BYTES) as Record<string, unknown>)
      }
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
  headerSessionId: string | null,
  /** Told the name of every tool: once when it is registered, and on each call. */
  onTool: { registered?: (name: string) => void; called?: (name: string) => void } = {}
): McpServer {
  const place = pathPlacer(stub, projectId);
  const server = new McpServer({
    name: `agent-brain-${projectId}`,
    version: PROTOCOL_VERSION
  });
  const register = server.registerTool.bind(server) as (name: string, config: unknown, run: (...args: unknown[]) => unknown) => unknown;
  server.registerTool = ((name: string, config: unknown, run: (...args: unknown[]) => unknown) => {
    onTool.registered?.(name);
    return register(name, config, (...args) => {
      onTool.called?.(name);
      return run(...args);
    });
  }) as unknown as typeof server.registerTool;

  const sessionFor = (argSessionId?: string): string | null =>
    argSessionId?.trim() || headerSessionId?.trim() || null;
  const respond = (
    payload: unknown,
    sessionId?: string | null,
    opts: { compact?: boolean } = {}
  ) => jsonContentWithAlerts(stub, projectId, sessionId ?? headerSessionId, defused(payload), opts);

  // 1. register_session
  server.registerTool(
    "register_session",
    {
      description:
        say(
          "Oturumu kaydeder; güncel radarı ve son kritik kararları döner. Claude Code kancaları (trunkmates init) bunu oturum açılışında kendiliğinden yapar: elle yalnız kancasız bir ortamda ya da oturumu bir göreve bağlamak için çağır.",
          "Registers the session; returns the current radar and the latest critical decisions. The Claude Code hooks (trunkmates init) do this by themselves when a session opens: call it only where there are no hooks, or to tie the session to a task."
        ),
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
      if (!sid) return errorResult(sessionRequired());
      const result = await stub.registerSession({
        projectId,
        session_id: sid,
        environment: args.environment,
        machine_label: args.machine_label,
        branch: args.branch,
        task_id: args.task_id
      });
      // No `_brain_alerts` here: programs (hooks, scripts) register sessions and drop the answer, and
      // the messages in it with it. The session-start hook and every later call deliver them.
      return { content: [{ type: "text" as const, text: JSON.stringify(result, null, 2) }] };
    }
  );

  // 2. claim_symbols
  server.registerTool(
    "claim_symbols",
    {
      description:
        say(
          "Dosya ve sembol (fonksiyon/sınıf) üzerindeki çalışma niyetini kaydeder; çakışan başka oturum varsa radar/kontrat uyarısını döner.",
          "Records what you are about to work on in a file and symbol (function/class); returns the radar/contract warning if another session overlaps."
        ),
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
      if (!sid) return errorResult(sessionRequired());
      const result = await stub.claimSymbols({
        projectId,
        session_id: sid,
        task_id: args.task_id,
        file_path: args.file_path && (await place(args.file_path)),
        symbol_name: args.symbol_name,
        intent: args.intent,
        severity: args.severity
      });
      return respond(marked(result), sid);
    }
  );

  // 3. get_radar
  server.registerTool(
    "get_radar",
    {
      description:
        say(
          "Aktif oturumları, dokunulan sembolleri, iniş kuyruğunu, şu an çalışılmayan açık görevleri (open_tasks; resume_task ile devralınır; owner_silent_sec varsa sahibi kapanmadı, looks_done varsa işi inmiş) ve son INTERFACE_CHANGED / kritik olayları özetler.",
          "Sums up the active sessions, the symbols being touched, the landing queue, the open tasks nobody is working on (open_tasks; resume_task takes one over; owner_silent_sec: its owner is not closed, looks_done: its work has landed) and the latest INTERFACE_CHANGED / critical events."
        ),
      inputSchema: z.object({
        scope: z.string().optional()
      })
    },
    async ({ scope }) => {
      const radar = await stub.getRadar({ projectId, scope });
      return respond(marked(radar));
    }
  );

  // 4. post_event
  server.registerTool(
    "post_event",
    {
      description:
        say(
          "Bir olayı panoya yazar. target_scope bir oturum ya da görev kimliğiyse o oturuma sonraki adımında gösterilir; 'all' yalnız radarda durur, kimseye iletilmez. " +
        "Boştaki oturumu yalnız DEPENDENCY_READY ve WAKE_TASK uyandırır. Yanıt istiyorsan ask_agent kullan. Ana dala inen arayüz değişikliğini trunkmates land etkilenen oturumlara kendisi bildirir.",
          "Writes an event to the board. If target_scope is a session or task id, that session sees it at its next step; 'all' only stays on the radar and is delivered to nobody. Only DEPENDENCY_READY and WAKE_TASK wake an idle session. Use ask_agent if you want an answer. trunkmates land itself tells the sessions affected by an interface change that landed on the main branch."
        ),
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
      if (!sid) return errorResult(sessionRequired());
      const event = await stub.postEvent({
        projectId,
        from_session: sid,
        event_type: args.event_type,
        target_scope: args.target_scope,
        summary: args.summary,
        payload: args.payload
      });
      const note = await stub.scopeNote({ projectId, target_scope: args.target_scope });
      return respond({ ...event, ...(note ? { note } : {}) }, sid);
    }
  );

  // 5. memory_search
  server.registerTool(
    "memory_search",
    {
      description:
        say(
          "Workers AI + Vectorize ve SQLite üzerinden yalnızca status='active' olan uzun süreli ortak hafıza kayıtlarını (bayatlık uyarısıyla birlikte) arar. score yalnız bu sonuçlar arasındaki sıradır (en iyisi hep 1), ilgililik garantisi değildir. Yeni kaydın anlamla bulunması birkaç dakika sürebilir. older_copies: neredeyse aynısını söyleyen eski kayıtlar; söyledikleri bu kayıtta varsa her biri için review_memory(id, still_valid=false, replaced_by=<bu kaydın id'si>) çağır.",
          "Searches the long-term shared memory (only records with status='active', with a staleness warning) through Workers AI + Vectorize and SQLite. score is only the order among these results (the best one is always 1), not a promise that it is relevant. It can take a few minutes until a new record is found by meaning. older_copies: older records that say almost the same; if this record covers what they say, call review_memory(id, still_valid=false, replaced_by=<id of this record>) for each."
        ),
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
        _trust: trustMark(),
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
        say(
          "Yeni mimari karar, kontrat, kural veya tuzak ekler; related_files verilirse ilgili dosyalar değiştiğinde otomatik bayatlık (decay) takibi yapılır. Yanıtta similar gelirse o kayıtlar neredeyse aynı şeyi söylüyor: artık geçerli olmayanı review_memory(id, still_valid=false, replaced_by=<yeni id>) ile emekliye ayır.",
          "Adds an architecture decision, contract, rule or pitfall; with related_files it is marked stale by itself when those files change. If the answer has similar, those records say almost the same thing: retire the one that no longer holds with review_memory(id, still_valid=false, replaced_by=<new id>)."
        ),
      inputSchema: z.object({
        category: MemoryCategorySchema,
        scope: z.string().default("global"),
        content: z.string().min(1),
        supersedes_id: z.string().optional(),
        related_files: z.array(z.string().max(300)).max(100).optional(),
        solves_error: z.string().regex(ERROR_ID).optional().describe(say(
          "Yinelenen hata notundaki err_… kimliği: bu kayıt o hatanın çözümüdür ve hata yeniden çıkınca gösterilir.",
          "The err_… id in the note about a recurring error: this record is the fix for that error and is shown when it comes up again."
        )),
        session_id: z.string().optional()
      })
    },
    async (args) => {
      const sid = sessionFor(args.session_id);
      if (!sid) return errorResult(sessionRequired());
      const saved = await stub.memorySave({
        projectId,
        category: args.category,
        scope: args.scope,
        content: args.content,
        supersedes_id: args.supersedes_id,
        related_files: args.related_files && (await Promise.all(args.related_files.map(place))),
        solves_error: args.solves_error,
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
        say(
          "Hesap veya makine değişiminde sıfır bağlam kaybı için güncel HandoffSnapshot (ve opsiyonel git diff patch) kaydını yazar.",
          "Saves the current HandoffSnapshot (and optionally a git diff patch), so that nothing is lost when the account or machine changes."
        ),
      inputSchema: z.object({
        task_id: z.string().min(1),
        snapshot: HandoffSnapshotSchema,
        title: z.string().optional(),
        lane_id: z.string().optional(),
        depends_on: z.array(z.string()).optional(),
        patch_text: z.string().optional(),
        status: z
          .enum(["in_progress", "paused", "landed"])
          .optional()
          .describe(say(
            "landed: iş bütünüyle bitti (ana görevi olan oturum görevi iniş yapınca kendiliğinden kapanmaz). Bitmiş bir görevi yeniden açmak için in_progress.",
            "landed: the work is completely done (a session task with a main goal does not close by itself when it lands). in_progress reopens a finished task."
          )),
        takeover: z.boolean().optional().describe(say(
          "Görev başka bir canlı oturumdayken bilerek üzerine yaz (herkese duyurulur).",
          "Overwrite on purpose while the task is with another live session (everybody is told)."
        )),
        takeover_reason: z.string().optional(),
        session_id: z.string().optional()
      })
    },
    async (args) => {
      const sid = sessionFor(args.session_id);
      if (!sid) return errorResult(sessionRequired());
      const result = await stub.saveHandoff({
        projectId,
        task_id: args.task_id,
        session_id: sid,
        title: args.title,
        lane_id: args.lane_id,
        depends_on: args.depends_on,
        snapshot: args.snapshot,
        patch_text: args.patch_text,
        status: args.status,
        takeover: args.takeover,
        takeover_reason: args.takeover_reason
      });
      return respond(result, sid);
    }
  );

  // 7b. pin_goal / read_task_text: the session's main goal and long task texts
  server.registerTool(
    "pin_goal",
    {
      description:
        say(
          "Kullanıcının bu oturumdan istediği asıl işi görevin sabit ana görevi olarak yazar (öncekinin yerine geçer). Bağlam sıkıştırılınca ve oturum sürdürülünce otomatik geri gelir, resume_task ile yeni oturuma geçer. Sırlar ve kişisel yollar yazarken maskelenir.",
          "Writes the main job the user gave this session as the pinned goal of the task (it replaces the earlier one). It comes back by itself after a compaction and when the session is resumed, and moves to the new session with resume_task. Secrets and personal paths are masked when it is written."
        ),
      inputSchema: z.object({
        goal: z.string().min(1),
        task_id: z.string().min(1).optional().describe(say(
          "Verilmezse oturumun kendi görevi (yoksa açılır).",
          "Without it, the session's own task (opened if there is none)."
        )),
        session_id: z.string().optional()
      })
    },
    async (args) => {
      const sid = sessionFor(args.session_id);
      if (!sid) return errorResult(sessionRequired());
      const res = await stub.setPinnedGoal({ projectId, task_id: args.task_id, goal: args.goal, session_id: sid });
      return res.ok ? respond(res, sid) : errorResult(res.error);
    }
  );

  server.registerTool(
    "read_task_text",
    {
      description:
        say(
          "Bir görevin uzun metnini sayfa sayfa okur: pinned_goal (sabit ana görev) ya da session_summary (oturumun son sıkıştırma özeti). next_offset null olana kadar o değerle yeniden çağır.",
          "Reads a long text of a task page by page: pinned_goal (the main goal) or session_summary (the session's last compaction summary). Call again with next_offset until it is null."
        ),
      inputSchema: z.object({
        task_id: z.string().min(1),
        kind: z.enum(["pinned_goal", "session_summary"]),
        offset: z.number().int().min(0).optional()
      })
    },
    async (args) => {
      const page = await stub.readTaskText({ projectId, task_id: args.task_id, kind: args.kind, offset: args.offset });
      if (!page) return errorResult(say(`'${args.task_id}' görevinde ${args.kind} kaydı yok.`, `Task '${args.task_id}' has no ${args.kind}.`));
      return jsonResult({ trust: AGENT_CONTENT_TRUST, notice: agentContentNotice(), ...page });
    }
  );

  // 8. resume_task
  server.registerTool(
    "resume_task",
    {
      description:
        say(
          "Görev sahipliğini ve aktif sembol bildirimlerini atomik olarak yeni oturuma devralır; HandoffSnapshot, sabit ana görev, önceki oturumun son sıkıştırma özeti, son ham turlar ve kritik olayları döner. Önceki sahibe haber gider. Sahibi canlı bir görev için takeover=true gerekir; nedenini takeover_reason ile yaz. Yama yanıta sığmadıysa (patch_info.inline=false) get_handoff_patch_chunk ile parça parça okunur. work_backups doluysa önceki oturumun origin'e gitmemiş kodu yedekte duruyor: 'trunkmates recover <task_id>' onu yeni bir çalışma kopyasına açar.",
          "Moves the task and its active symbol claims to the new session in one step; returns the HandoffSnapshot, the pinned goal, the last compaction summary of the previous session, the last raw turns and the critical events. The previous owner is told. A task whose owner is live needs takeover=true; say why in takeover_reason. If the patch did not fit in the answer (patch_info.inline=false), read it in parts with get_handoff_patch_chunk. If work_backups is not empty, the previous session's code that never reached origin is in a backup: 'trunkmates recover <task_id>' opens it in a new work tree."
        ),
      inputSchema: z.object({
        task_id: z.string().min(1),
        new_session_id: z.string().optional(),
        environment: SessionEnvironmentSchema.optional(),
        machine_label: z.string().optional(),
        takeover: z.boolean().optional(),
        takeover_reason: z.string().max(500).optional()
      })
    },
    async (args) => {
      const sid = sessionFor(args.new_session_id);
      if (!sid) return errorResult(sessionRequired());
      const bundle = await stub.resumeTask({
        projectId,
        task_id: args.task_id,
        new_session_id: sid,
        environment: args.environment,
        machine_label: args.machine_label,
        takeover: args.takeover,
        takeover_reason: args.takeover_reason
      });
      // #18: compact JSON within Claude Code's MCP output limit; a large patch is paged with
      // get_handoff_patch_chunk (patch_info.inline=false).
      return respond(marked(fitResumeBundle(bundle as unknown as Record<string, unknown>)), sid, {
        compact: true
      });
    }
  );

  // 9. acquire_landing_token
  server.registerTool(
    "acquire_landing_token",
    {
      description:
        say(
          "Düşük seviyeli araç: iniş için `trunkmates land` komutunu kullan; testleri koşar, jetonu alır, tazeler, push eder ve kaydeder. Bu araç yalnız kısa ömürlü iniş jetonunu ister; çekirdek güncellemesi veya bağımlılık kapısı varsa bildirir (override_reason ile kayıtlı kaçış kapısı desteklenir).",
          "Low-level tool: to land, use the `trunkmates land` command; it runs the tests, takes and renews the token, pushes and records. This tool only asks for the short-lived landing token; it reports a core update or a dependency gate (override_reason is the recorded escape hatch)."
        ),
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
      if (!sid) return errorResult(sessionRequired());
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
      return respond(res, sid);
    }
  );

  // 10. complete_landing
  server.registerTool(
    "complete_landing",
    {
      description:
        say(
          "Kendi inişini kapatır ('landed' veya 'aborted'), yeni main SHA'sını kaydeder, LANDED olayını yayınlar, bağımlı görevleri açar ve ilgili hafızaları decay işaretler.",
          "Closes your own landing ('landed' or 'aborted'), records the new main SHA, publishes the LANDED event, opens the tasks that depend on it and marks the related memories as stale."
        ),
      inputSchema: z.object({
        queue_id: z.string().min(1),
        landed_sha: z.string().optional(),
        status: z.enum(["landed", "aborted"]),
        session_id: z.string().optional()
      })
    },
    async (args) => {
      // Queue ids are on the radar: without the caller, any agent could end another one's landing.
      const sid = sessionFor(args.session_id);
      if (!sid) return errorResult(sessionRequired());
      const res = await stub.completeLandingChecked({
        projectId,
        queue_id: args.queue_id,
        landed_sha: args.landed_sha,
        status: args.status,
        session_id: sid
      });
      if (!res.ok) return errorResult(res.error);
      return respond(res, sid);
    }
  );

  // 11. publish_contract
  server.registerTool(
    "publish_contract",
    {
      description:
        say(
          "Sözleşme öncelikli paralel geliştirme için sözleşmeyi v1 olarak yayınlar (varsa sürümü artırır ve abone olan tüm görevlere yüksek öncelikli CONTRACT_UPDATED olayı yazar).",
          "Publishes a contract as v1 for contract-first parallel work (if it exists, raises the version and writes a high-priority CONTRACT_UPDATED event to every subscribed task)."
        ),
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
          .describe(say(
            "Okuduğunuz sürüm; sözleşme bu arada değiştiyse yazım version_conflict ile reddedilir.",
            "The version you read; if the contract has changed since, the write is refused with version_conflict."
          )),
        takeover_reason: z
          .string()
          .optional()
          .describe(say(
            "Başka bir görevin sahip olduğu sözleşmeyi devralırken zorunlu gerekçe (herkese kaydedilir).",
            "Required when you take over a contract another task owns (recorded for everybody)."
          )),
        session_id: z.string().optional()
      })
    },
    async (args) => {
      const sid = sessionFor(args.session_id);
      if (!sid) return errorResult(sessionRequired());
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
      return respond(res, sid);
    }
  );

  // 12. subscribe_contract
  server.registerTool(
    "subscribe_contract",
    {
      description:
        say(
          "Görevi bir sözleşmeye abone eder, güncel spec_json içeriğini döner ve opsiyonel olarak görevin depends_on_json bağımlılık listesine ekler.",
          "Subscribes the task to a contract, returns its current spec_json and optionally adds it to the task's dependency list (depends_on_json)."
        ),
      inputSchema: z.object({
        contract_id: z.string().min(1),
        task_id: z.string().min(1),
        add_dependency: z.boolean().optional(),
        session_id: z.string().optional()
      })
    },
    async (args) => {
      const sid = sessionFor(args.session_id);
      const res = await stub.subscribeContract({
        projectId,
        session_id: sid ?? undefined,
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
      return respond(marked(res), undefined);
    }
  );

  // 13. get_contracts
  server.registerTool(
    "get_contracts",
    {
      description: say(
        "Aktif sözleşmeleri, sürümlerini, durumlarını ve abonelerini listeler.",
        "Lists the active contracts with their versions, statuses and subscribers."
      ),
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
      return respond(marked({ count: contracts.length, contracts }));
    }
  );

  // 14. get_impact_radius (v0.2.0)
  server.registerTool(
    "get_impact_radius",
    {
      description:
        say(
          "Verilen dosyanın DO SQLite kod grafı üzerindeki 1-2 hop etki komşularını (dosyalar, ortak SQL tabloları, uç noktalar ve iş akışları) döner.",
          "Returns the neighbours a change in this file can affect, 1-2 hops away in the code graph (files, shared SQL tables, endpoints and workflows)."
        ),
      inputSchema: z.object({
        file_path: z.string().min(1),
        depth: z.number().int().min(1).max(2).optional()
      })
    },
    async (args) => {
      const impact = await stub.getImpactRadius({
        projectId,
        file_path: args.file_path && (await place(args.file_path)),
        depth: args.depth
      });
      return respond(marked(impact));
    }
  );

  // 15. search_code_map (v0.2.0)
  server.registerTool(
    "search_code_map",
    {
      description:
        say(
          "Vectorize code_map ve DO SQLite kod grafı üzerinden semantik olarak dosya özet kartlarını ve export sembollerini arar.",
          "Searches file summary cards and exported symbols by meaning, through the Vectorize code_map and the SQLite code graph."
        ),
      inputSchema: z.object({
        query: z.string().min(1),
        limit: z.number().int().min(1).max(25).optional()
      })
    },
    async (args) => {
      const res = await stub.searchCodeMapWithMode({ projectId, query: args.query, limit: args.limit });
      const pending = res.vector_coverage.pending;
      return respond({
        count: res.items.length,
        // Half an index looks like "no such file": say how much of it is still missing.
        ...(pending > 0 ? { note: say(
          `${pending} dosyanın anlam dizini henüz hazır değil; bulunamayan bir dosya "yok" demek değildir.`,
          `The meaning index is not ready yet for ${plural(pending, "file")}; a file that is not found does not mean there is "none".`
        ) } : {}),
        items: res.items.map((i) => ({ ...i, search_mode: res.search_mode, ...(res.search_reason ? { search_reason: res.search_reason } : {}) }))
      });
    }
  );

  // 16. register_extension (v0.2.0 — Self-Evolution Tier 1)
  server.registerTool(
    "register_extension",
    {
      description:
        say(
          "Kod deploy etmeden çalışma zamanında yeni koordinasyon protokolü, playbook veya paylaşımlı kv_state uzantısı tanımlar. protocol/playbook kayıtları (ve her değişiklikleri) bir insan panoda onaylayana kadar diğer ajanlara gösterilmez (review_status: pending); kv_state hemen geçerlidir.",
          "Defines a new coordination protocol, playbook or shared kv_state extension at run time, without a deploy. protocol/playbook records (and each change to them) are not shown to other agents until a person approves them on the dashboard (review_status: pending); kv_state is valid at once."
        ),
      inputSchema: z.object({
        key: z.string().min(1),
        kind: ExtensionKindSchema,
        schema_or_body: z.string().min(1),
        created_by_task: z.string().optional()
      })
    },
    async (args) => {
      const ext = await stub.registerExtension({ projectId, ...args });
      return respond(ext);
    }
  );

  // 17. query_extensions (v0.2.0 — Self-Evolution Tier 1)
  server.registerTool(
    "query_extensions",
    {
      description:
        say(
          "Çalışma zamanında kayıtlı dinamik uzantıları (protocol/playbook/kv_state) listeler. Yalnızca bir insanın panoda onayladığı protocol/playbook kayıtları döner; onay bekleyenler gösterilmez.",
          "Lists the dynamic extensions registered at run time (protocol/playbook/kv_state). Only protocol/playbook records that a person approved on the dashboard are returned; the ones waiting for approval are not."
        ),
      inputSchema: z.object({
        kind: ExtensionKindSchema.optional(),
        key_prefix: z.string().optional()
      })
    },
    async (args) => {
      const items = await stub.queryExtensions({ projectId, ...args, include_unreviewed: false });
      return respond({
        _trust: trustMark(),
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
        say(
          "Trunkmates çekirdeği için yapılandırılmış kod iyileştirme önerisi kaydeder (canlıya doğrudan kod basmaz; PR/test kapısından geçmek üzere panoda listelenir).",
          "Records a structured proposal to improve the code of Trunkmates itself (it deploys nothing; it is listed on the dashboard to go through the PR/test gate)."
        ),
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
        say(
          "Denenip başarısız olan bir yaklaşımı filo çapında bağışıklık uyarısı olarak yayınlar; aynı veya komşu dosyalarda çalışan ajanlara otomatik iletilir.",
          "Publishes an approach that was tried and failed as a warning to every session; agents working in the same or neighbouring files get it by themselves."
        ),
      inputSchema: z.object({
        scope_paths: z.array(ScopePathSchema).max(100).min(1),
        symptom: z.string().min(1),
        tried_approach: z.string().min(1),
        why_failed: z.string().min(1),
        task_id: z.string().optional(),
        session_id: z.string().optional()
      })
    },
    async (args) => {
      const sid = sessionFor(args.session_id);
      if (!sid) return errorResult(sessionRequired());
      const rec = await stub.reportDeadEnd({
        projectId,
        task_id: args.task_id,
        session_id: sid,
        scope_paths: args.scope_paths && (await Promise.all(args.scope_paths.map(place))),
        symptom: args.symptom,
        tried_approach: args.tried_approach,
        why_failed: args.why_failed
      });
      return respond(rec, sid);
    }
  );

  // 20. list_dead_ends (v0.2.0 — Fleet Immunity)
  server.registerTool(
    "list_dead_ends",
    {
      description: say("Aktif veya çözülmüş filo çapı elenen yol (dead-end) kayıtlarını listeler.", "Lists the active or resolved dead ends of every session."),
      inputSchema: z.object({
        status: DeadEndStatusSchema.optional(),
        file_path: z.string().optional()
      })
    },
    async (args) => {
      const items = await stub.listDeadEnds({ projectId, ...args, file_path: args.file_path && (await place(args.file_path)) });
      return respond({
        _trust: trustMark(),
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
        say(
          "Başka bir ajana doğrudan kısa soru gönderir. Hedef bir GÖREV (to_task_id) ya da TEK BİR OTURUM (to_session_id; oturum kimliklerini list_sessions verir, göreve bağlı olmayan oturumlara ulaşmanın yolu budur) olur; ikisi birlikte verilmez. " +
        "from_task_id isteğe bağlıdır (görevsiz oturum yalnız session_id ile sorar). Soru hedefin bir sonraki hook veya MCP adımında iletilir; hedefte uyandırıcı kuruluysa (trunkmates init) boştaki oturum uyandırılır. Yanıt gönderen oturuma aynı yoldan gelir. " +
        "Yanıt gerekmiyorsa reply_needed=false ver: bir kez gösterilir, hatırlatılmaz. Dönen target.note hedefin kapalı ya da devredilmiş olduğunu söyler.",
          "Sends another agent a short question. The recipient is a TASK (to_task_id) or ONE SESSION (to_session_id; list_sessions gives the ids, and this is how to reach a session without a task); not both. from_task_id is optional (a session without a task asks with session_id alone). The question arrives at the recipient's next hook or MCP step; an idle session is woken if it has the waker (trunkmates init). The answer comes back to the sending session the same way. If you need no answer, pass reply_needed=false: it is shown once, without a reminder. target.note in the result says when the recipient is closed or was handed over."
        ),
      inputSchema: z.object({
        from_task_id: z.string().min(1).optional(),
        to_task_id: z.string().min(1).optional(),
        to_session_id: z.string().min(1).optional(),
        question: z.string().trim().min(1),
        reply_needed: z.boolean().default(true),
        session_id: z.string().optional()
      })
    },
    async (args) => {
      const sid = sessionFor(args.session_id);
      if (!sid) return errorResult(sessionRequired());
      const res = await stub.askAgentChecked({
        projectId,
        from_task_id: args.from_task_id,
        to_task_id: args.to_task_id,
        to_session_id: args.to_session_id,
        question: args.question,
        reply_needed: args.reply_needed,
        session_id: sid
      });
      if (!res.ok) return errorResult(res.error);
      // Flat record as before, plus where it went (a session target says whether it is idle).
      return respond({ ...res.message, target: res.target }, sid);
    }
  );

  // 21b. list_sessions: who can be written to
  server.registerTool(
    "list_sessions",
    {
      description:
        say(
          "Kayıtlı oturumları (session_id, görev, makine, dal, durum, son sinyalin yaşı) listeler: ask_agent(to_session_id) için kime yazılacağını buradan bul. " +
        "'idle' oturum kullanıcısını bekliyor (mesaj bir sonraki adımında teslim edilir), 'closed' oturum kapandı (yeniden açılana kadar görmez), 'handed_off' oturumun işi başka oturumda (ona yazılan mesaj devralana gider). Alt ajan oturumları varsayılan olarak gizlidir.",
          "Lists the known sessions (session_id, task, machine, branch, status, age of the last signal): look here for whom to write to with ask_agent(to_session_id). An 'idle' session is waiting for its user (it gets the message at its next step), a 'closed' one has ended (it sees nothing until it is opened again), the work of a 'handed_off' one is with another session (a message to it goes to whoever took over). Subagent sessions are hidden by default."
        ),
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
        _trust: trustMark(),
        ...(sanitizeDeep(res) as Record<string, unknown>)
      });
    }
  );

  // 22. reply_agent (v0.2.0 — Inter-Agent Q&A)
  server.registerTool(
    "reply_agent",
    {
      description: say(
        "Gelen bir ajan sorusunu yanıtlar ve yanıtı soran görevin bağlamına iletir.",
        "Answers a question from an agent and puts the answer into the context of the task that asked."
      ),
      inputSchema: z.object({
        message_id: z.string().min(1),
        answer: z.string().min(1),
        session_id: z.string().optional()
      })
    },
    async (args) => {
      const sid = sessionFor(args.session_id);
      if (!sid) return errorResult(sessionRequired());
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

  // 22b. get_message: the full text of a shortened message, or what is still open
  server.registerTool(
    "get_message",
    {
      description:
        say(
          "Bir ajan mesajını tam metniyle döner (message_id). message_id verilmezse bu oturuma sorulan ve bu oturumun sorduğu yanıtsız soruları listeler; hiçbir şeyi okundu saymaz.",
          "Returns one agent message in full (message_id). Without message_id it lists the unanswered questions to and from this session; it marks nothing as read."
        ),
      inputSchema: z.object({ message_id: z.string().min(1).optional(), session_id: z.string().optional() })
    },
    async (args) => {
      const sid = sessionFor(args.session_id);
      if (!sid) return errorResult(sessionRequired());
      const messages = await stub.getMessages({ projectId, session_id: sid, message_id: args.message_id });
      if (args.message_id && messages.length === 0) {
        return errorResult(say(
          `Mesaj bulunamadı ya da bu oturuma ait değil: '${args.message_id}'`,
          `Message not found, or it does not belong to this session: '${args.message_id}'`
        ));
      }
      const text = JSON.stringify(
        { trust: AGENT_CONTENT_TRUST, notice: agentContentNotice(), count: messages.length, messages: sanitizeDeep(messages) },
        null,
        2
      );
      return { content: [{ type: "text" as const, text }] };
    }
  );

  // 23. publish_skeleton (v0.2.0 — Auto Skeleton Landing)
  server.registerTool(
    "publish_skeleton",
    {
      description:
        say(
          "Sözleşmeye ait tip/arayüz iskelet dosyalarının main dalına indiğini işaretler (skeleton_landed=true) ve abonelere bildirir.",
          "Marks that the type/interface skeleton files of a contract landed on the main branch (skeleton_landed=true) and tells the subscribers."
        ),
      inputSchema: z.object({
        contract_id: z.string().min(1),
        skeleton_sha: z.string().min(1),
        files: z.array(z.string().min(1)).min(1),
        session_id: z.string().optional()
      })
    },
    async (args) => {
      const sid = sessionFor(args.session_id);
      if (!sid) return errorResult(sessionRequired());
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
        say(
          "Olay güdümlü uyandırma hedefi kaydeder: Claude Code Routines (/fire), imzalı webhook veya daemon_ws.",
          "Registers a target for event-driven wake-ups: Claude Code Routines (/fire), a signed webhook or daemon_ws."
        ),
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
      return respond(target);
    }
  );

  // 25. wait_for_wake (v0.2.1 — Long-Poll Wake for Open Cloud Sessions)
  server.registerTool(
    "wait_for_wake",
    {
      description:
        say(
          "Bu oturuma gelen soru, yanıt, olay, sözleşme güncellemesi ya da çıkmaz uyarısını okur; yoksa en çok 25 sn bekler. Kancası olan oturuma bunlar zaten her adımda gösterilir: beklemek için döngüye sokma, turu bitir (uyandırıcı kuruluysa oturum uyandırılır).",
          "Reads a question, answer, event, contract update or dead-end warning for this session; if there is none, waits up to 25 s. A session with hooks is shown these at every step anyway: do not loop on it to wait, end the turn (a session with the waker is woken)."
        ),
      inputSchema: z.object({
        task_id: z.string().optional(),
        session_id: z.string().optional(),
        timeout_sec: z.number().int().min(1).max(25).optional()
      })
    },
    async (args) => {
      const sid = sessionFor(args.session_id);
      if (!sid && !args.task_id) return errorResult(sessionRequired());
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
                    notice: agentContentNotice(),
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
                    hint: say("Bekleyen yeni olay yok; tekrar çağırabilir veya handoff yapabilirsiniz.", "No new event is waiting; call again or hand off.")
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
        say(
          "Bu oturumun kendi sembol bildirimlerini (kilitlerini) bırakır: hepsini, bir dosyayı veya bir dosya#sembolü. Başka oturumun kilidi için override_claim kullanın.",
          "Lets go of this session's own symbol claims (locks): all of them, one file or one file#symbol. For another session's lock use override_claim."
        ),
      inputSchema: z.object({
        session_id: z.string().optional(),
        file_path: z.string().optional(),
        symbol_name: z.string().optional()
      })
    },
    async (args) => {
      const sid = sessionFor(args.session_id);
      if (!sid) return errorResult(sessionRequired());
      const res = await stub.releaseClaims({
        projectId,
        session_id: sid,
        file_path: args.file_path && (await place(args.file_path)),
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
        say(
          "Başka oturumun kırıcı (breaking_contract) kilidini gerekçe yazarak geçer; OVERRIDE_USED olarak kaydedilir, sahibine bildirilir ve bu oturum o dosyayı bir kira süresi boyunca düzenleyebilir.",
          "Passes another session's breaking (breaking_contract) lock with a reason; it is recorded as OVERRIDE_USED, the owner is told, and this session may edit that file for one lease period."
        ),
      inputSchema: z.object({
        session_id: z.string().optional(),
        file_path: z.string().min(1),
        symbol_name: z.string().optional(),
        reason: z.string().min(1)
      })
    },
    async (args) => {
      const sid = sessionFor(args.session_id);
      if (!sid) return errorResult(sessionRequired());
      const res = await stub.overrideClaim({
        projectId,
        session_id: sid,
        file_path: args.file_path && (await place(args.file_path)),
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
        say(
          "resume_task patch_info.inline=false döndüğünde görev yamasını parça parça okur (varsayılan 16 KB, en çok 24 KB). next_offset null olana kadar çağırın; parçaları birleştirip sha256 ile doğrulayın.",
          "Reads the task's patch in parts when resume_task returned patch_info.inline=false (16 KB by default, at most 24 KB). Call until next_offset is null; join the parts and check them with sha256."
        ),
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
        say(
          "Bir elenen yol (dead-end) kaydını çözüldü olarak işaretler; artık ajanlara uyarı olarak gönderilmez. resolution ne değiştiğini söyler.",
          "Marks a dead end as resolved; agents are no longer warned about it. resolution says what changed."
        ),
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
      if (!rec) return errorResult(say(`Dead-end bulunamadı: '${args.id}'`, `Dead end not found: '${args.id}'`));
      return respond(rec, sid);
    }
  );

  // 30. review_memory (#39)
  server.registerTool(
    "review_memory",
    {
      description:
        say(
          "Bir hafıza kaydını gözden geçirir: still_valid=true bayatlık işaretini (stale_review_needed) kaldırır, false kaydı emekliye ayırır (silinmez, aramada çıkmaz).",
          "Reviews a memory: still_valid=true clears the staleness mark (stale_review_needed), false retires the record (it is not deleted, but no longer comes up in searches)."
        ),
      inputSchema: z.object({
        id: z.string().min(1),
        still_valid: z.boolean(),
        replaced_by: z.string().optional().describe(say(
          "still_valid=false iken: aynı bilgiyi artık taşıyan etkin kaydın id'si.",
          "With still_valid=false: the id of the active record that now holds the same knowledge."
        )),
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
        replaced_by: args.replaced_by,
        reviewed_by: sid ?? undefined
      });
      if (!item) return errorResult(say(`Hafıza kaydı bulunamadı: '${args.id}'`, `Memory not found: '${args.id}'`));
      if ("rejected" in item) return errorResult(item.error);
      return respond(item, sid);
    }
  );

  return server;
}

/** The names of all tools, from the registrations themselves. */
export function mcpToolNames(stub: DurableObjectStub<ProjectBrainDO>, projectId: string): string[] {
  const names: string[] = [];
  buildProjectMcpServer(stub, projectId, null, { registered: (name) => names.push(name) });
  return names;
}

export async function handleMcpRequest(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  projectId: string
): Promise<Response> {
  const stub = brainOf(env, projectId);
  // #2: identity comes from the tool's session_id argument or an explicit X-Session-Id header.
  // Mcp-Session-Id is the MCP transport session, not the agent; there is no shared default.
  const headerSession = request.headers.get("X-Session-Id")?.trim() || null;

  const server = buildProjectMcpServer(stub, projectId, headerSession, {
    // A count is never worth a failed call.
    called: (name) => ctx.waitUntil(stub.countUse(projectId, { [`mcp:${name}`]: 1 }).catch(() => undefined))
  });
  const handler = createMcpHandler(server, {
    route: `/mcp/${projectId}`
  });

  return handler(request, env, ctx);
}
