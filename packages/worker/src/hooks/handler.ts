import {
  type ContractUpdateNotice,
  type SessionEnvironment,
  isLocalMemoryOrRuleFile
} from "@agent-brain/shared";
import type { ProjectBrainDO } from "../brain-do.js";
import type { Env } from "../env.js";

const hookUtf8Encoder = new TextEncoder();
const hookUtf8Decoder = new TextDecoder();
const MAX_CONTRACT_SPEC_BYTES = 1536; // 1.5 KB UTF-8 cap per contract spec
const MAX_CONTRACT_CONTEXT_TOTAL_BYTES = 3072; // 3 KB UTF-8 total cap per hook response

function truncateUtf8(text: string, maxBytes: number): string {
  const bytes = hookUtf8Encoder.encode(text);
  if (bytes.byteLength <= maxBytes) return text;
  const suffix = hookUtf8Encoder.encode("…[truncated]");
  let end = Math.max(0, maxBytes - suffix.byteLength);
  while (end > 0 && (bytes[end]! & 0xc0) === 0x80) {
    end--;
  }
  return hookUtf8Decoder.decode(bytes.subarray(0, end)) + "…[truncated]";
}

function formatContractUpdateContext(updates: ContractUpdateNotice[]): string {
  if (updates.length === 0) return "";
  const formatted = updates
    .map((u) => {
      const preview = truncateUtf8(u.spec_json, MAX_CONTRACT_SPEC_BYTES);
      return `[SÖZLEŞME GÜNCELLENDİ: ${u.contract_id} v${u.previous_seen_version} -> v${u.current_version} (${u.status}, sahip: ${u.owner_task_id})]\nGüncel spec_json: ${preview}`;
    })
    .join("\n\n");
  return truncateUtf8(formatted, MAX_CONTRACT_CONTEXT_TOTAL_BYTES);
}

interface HookPayload {
  session_id?: string;
  task_id?: string;
  environment?: SessionEnvironment;
  machine_label?: string;
  branch?: string;
  file_path?: string;
  symbol_name?: string;
  tool_name?: string;
  summary?: string;
  raw_output?: string;
  tool_input?: {
    file_path?: string;
    path?: string;
    target_file?: string;
    symbol_name?: string;
    command?: string;
  };
  tool_response?: unknown;
}

async function parseHookBody(request: Request): Promise<HookPayload> {
  try {
    const text = await request.text();
    if (!text) return {};
    return JSON.parse(text) as HookPayload;
  } catch {
    return {};
  }
}

const READ_ONLY_TOOLS = new Set([
  "read",
  "grep",
  "glob",
  "ls",
  "listdir",
  "list_dir",
  "viewfile",
  "view_file",
  "find_by_name",
  "grep_search",
  "websearch",
  "webfetch",
  "read_file"
]);

function isReadOnlyTool(toolName: string | undefined): boolean {
  if (!toolName) return false;
  return READ_ONLY_TOOLS.has(toolName.trim().toLowerCase());
}

function extractFilePath(body: HookPayload): string | null {
  return (
    body.file_path ??
    body.tool_input?.file_path ??
    body.tool_input?.path ??
    body.tool_input?.target_file ??
    null
  );
}

export async function handleHookRequest(
  request: Request,
  env: Env,
  projectId: string,
  hookAction: string
): Promise<Response> {
  if (request.method !== "POST") {
    return Response.json({ ok: false, error: "Method Not Allowed" }, { status: 405 });
  }

  const stub = env.PROJECT_BRAIN.getByName(projectId);
  const body = await parseHookBody(request);
  const sessionId =
    body.session_id ??
    request.headers.get("X-Session-Id") ??
    `hook_${projectId}_default`;

  // 1. POST /hooks/:projectId/session-start
  if (hookAction === "session-start") {
    const reg = await stub.registerSession({
      projectId,
      session_id: sessionId,
      environment: body.environment === "cloud" ? "cloud" : "local",
      machine_label: body.machine_label,
      branch: body.branch,
      task_id: body.task_id
    });

    const cfg = await stub.getProjectConfig(projectId);
    const autoInjectSessionRule = cfg?.memoryPolicy?.autoInjectSessionRule ?? true;

    const contextLines: string[] = [
      `[AgentBrain Ortak Radar — Proje: ${projectId}, Oturum: ${reg.session.session_id}]`
    ];
    if (autoInjectSessionRule) {
      contextLines.push(
        "Ortak Hafıza Protokolü: Göreve başlamadan önce memory_search ile mimari kararları kontrol et; proje genelini ilgilendiren yeni öğrenimleri yerel dosya yerine memory_save (eski kuralı güncelliyorsan supersedes_id) ile kaydet."
      );
    }
    if (reg.radar.latest_main_sha) {
      contextLines.push(`Son main SHA: ${reg.radar.latest_main_sha.slice(0, 8)}`);
    }
    const otherSessions = reg.radar.active_sessions.filter(
      (s) => s.session_id !== reg.session.session_id
    );
    if (otherSessions.length > 0) {
      contextLines.push(
        `Aktif diğer ajanlar (${otherSessions.length}): ${otherSessions
          .slice(0, 5)
          .map((s) => `${s.session_id}${s.branch ? `@${s.branch}` : ""}`)
          .join(", ")}`
      );
    }
    if (reg.radar.active_claims.length > 0) {
      contextLines.push(
        `Aktif sembol çalışmaları: ${reg.radar.active_claims
          .slice(0, 6)
          .map((c) => `${c.file_path}#${c.symbol_name} [${c.severity}] (${c.intent})`)
          .join("; ")}`
      );
    }
    const interfaceChanges = reg.radar.recent_events.filter(
      (e) => e.event_type === "INTERFACE_CHANGED" || e.event_type === "BLOCKED"
    );
    if (interfaceChanges.length > 0) {
      contextLines.push(
        `Kritik bildirimler: ${interfaceChanges
          .slice(0, 4)
          .map((e) => `[${e.event_type}] ${e.summary}`)
          .join(" | ")}`
      );
    }

    const additionalContext = contextLines.join("\n");
    return Response.json({
      ok: true,
      session_id: reg.session.session_id,
      radar: reg.radar,
      recent_decisions: reg.recent_decisions,
      additionalContext,
      hookSpecificOutput: {
        hookEventName: "SessionStart",
        additionalContext
      }
    });
  }

  // 2. POST /hooks/:projectId/pre-edit
  if (hookAction === "pre-edit") {
    const contractUpdates = await stub.consumeUnseenContractUpdates({
      projectId,
      session_id: sessionId,
      task_id: body.task_id
    });
    const contractContext = formatContractUpdateContext(contractUpdates);

    const filePath = extractFilePath(body);
    if (!filePath) {
      return Response.json({
        ok: true,
        allowed: true,
        blocking_claims: [],
        advisory_notes: [],
        contract_updates: contractUpdates,
        ...(contractContext
          ? {
              additionalContext: contractContext,
              hookSpecificOutput: {
                hookEventName: "PreToolUse",
                permissionDecision: "allow",
                additionalContext: contractContext
              }
            }
          : {})
      });
    }

    const decision = await stub.checkPreEdit({
      projectId,
      session_id: sessionId,
      file_path: filePath,
      symbol_name: body.symbol_name ?? body.tool_input?.symbol_name
    });

    const cfg = await stub.getProjectConfig(projectId);
    const nudgeOnLocalMemory = cfg?.memoryPolicy?.nudgeOnLocalMemoryWrite ?? true;
    const advisoryNotes = [...decision.advisory_notes];
    if (nudgeOnLocalMemory && isLocalMemoryOrRuleFile(filePath)) {
      advisoryNotes.push(
        "Proje genelini ilgilendiren öğrenimleri yerel dosya yerine `memory_save` MCP aracına kaydet."
      );
    }

    if (!decision.allowed) {
      const reason = decision.blocking_claims
        .map(
          (c) =>
            `Dosya '${c.file_path}#${c.symbol_name}' üzerinde '${c.session_id}' oturumunun kırıcı kontrat (breaking_contract) kilidi var: "${c.intent}"`
        )
        .join(" | ");

      return Response.json({
        ok: false,
        allowed: false,
        decision: "block",
        reason,
        blocking_claims: decision.blocking_claims,
        advisory_notes: advisoryNotes,
        contract_updates: contractUpdates,
        ...(contractContext ? { additionalContext: contractContext } : {}),
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "deny",
          permissionDecisionReason: contractContext ? `${reason}\n\n${contractContext}` : reason
        }
      });
    }

    const combinedContextParts = [...advisoryNotes];
    if (contractContext) {
      combinedContextParts.push(contractContext);
    }
    const additionalContext =
      combinedContextParts.length > 0 ? combinedContextParts.join("\n") : undefined;

    return Response.json({
      ok: true,
      allowed: true,
      hot_append_only: decision.hot_append_only,
      blocking_claims: [],
      advisory_notes: advisoryNotes,
      contract_updates: contractUpdates,
      ...(additionalContext
        ? {
            additionalContext,
            hookSpecificOutput: {
              hookEventName: "PreToolUse",
              permissionDecision: "allow",
              additionalContext
            }
          }
        : {})
    });
  }

  // 3. POST /hooks/:projectId/post-tool
  if (hookAction === "post-tool") {
    const contractUpdates = await stub.consumeUnseenContractUpdates({
      projectId,
      session_id: sessionId,
      task_id: body.task_id
    });
    const contractContext = formatContractUpdateContext(contractUpdates);

    if (isReadOnlyTool(body.tool_name)) {
      return Response.json({
        ok: true,
        skipped: true,
        reason: "read_only_tool",
        contract_updates: contractUpdates,
        ...(contractContext
          ? {
              additionalContext: contractContext,
              hookSpecificOutput: {
                hookEventName: "PostToolUse",
                additionalContext: contractContext
              }
            }
          : {})
      });
    }

    const filePath = extractFilePath(body);
    const summary =
      body.summary ??
      (body.tool_name
        ? `${body.tool_name}${filePath ? ` (${filePath})` : ""} çalıştırıldı`
        : "Araç adımı tamamlandı");
    const rawOutput =
      body.raw_output ??
      (body.tool_response !== undefined
        ? typeof body.tool_response === "string"
          ? body.tool_response
          : JSON.stringify(body.tool_response)
        : undefined);

    const res = await stub.recordToolTurn({
      projectId,
      session_id: sessionId,
      task_id: body.task_id,
      tool_name: body.tool_name,
      summary,
      raw_output: rawOutput,
      mark_stopped: false
    });

    return Response.json({
      ...res,
      contract_updates: contractUpdates,
      ...(contractContext
        ? {
            additionalContext: contractContext,
            hookSpecificOutput: {
              hookEventName: "PostToolUse",
              additionalContext: contractContext
            }
          }
        : {})
    });
  }

  // 4. POST /hooks/:projectId/stop
  if (hookAction === "stop") {
    const summary = body.summary ?? "Oturum duraklatıldı / tamamlandı";
    const res = await stub.recordToolTurn({
      projectId,
      session_id: sessionId,
      task_id: body.task_id,
      tool_name: "Stop",
      summary,
      raw_output: body.raw_output,
      mark_stopped: true
    });
    return Response.json(res);
  }

  return Response.json(
    { ok: false, error: `Bilinmeyen hook uç noktası: '${hookAction}'` },
    { status: 404 }
  );
}
