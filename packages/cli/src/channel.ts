import readline from "node:readline";
import {
  PROTOCOL_VERSION,
  sanitizeAgentText,
  sanitizeChannelMeta,
  wrapAgentContent,
  say
} from "@agent-brain/shared";

export interface ChannelNotificationParams {
  content: string;
  meta: Record<string, string>;
}

const FORWARDED_EVENT_TYPES = new Set([
  "DEPENDENCY_READY",
  "AGENT_QUESTION",
  "AGENT_REPLY",
  "CONTRACT_UPDATED",
  "SKELETON_LANDED",
  "DEAD_END_REPORTED",
  "WAKE_TASK",
  "CLAUDE_ROUTINE_FIRED"
]);

/** Max UTF-8 bytes of agent-written summary text forwarded into one channel notification. */
export const CHANNEL_SUMMARY_MAX_BYTES = 2048;

function buildChannelNotification(
  kind: "WAKE" | "EVENT",
  eventType: string,
  targetTask: string | undefined,
  rawSummary: unknown,
  projectId: string
): { jsonrpc: "2.0"; method: "notifications/claude/channel"; params: ChannelNotificationParams } {
  // #34: the summary (and the task id) were written by another agent: sanitized, capped and
  // wrapped as untrusted data; meta values become <channel> tag attributes, so they are
  // sanitized with sanitizeChannelMeta.
  const safeType = eventType.replace(/[^A-Z0-9_]/gi, "").slice(0, 40) || kind;
  const safeTask = targetTask ? sanitizeAgentText(targetTask, { maxBytes: 128 }) : undefined;
  const summary = sanitizeAgentText(String(rawSummary ?? ""), { maxBytes: CHANNEL_SUMMARY_MAX_BYTES });
  const header = `[TRUNKMATES ${kind}:${safeType}]${safeTask ? ` (task=${safeTask})` : ""}`;
  const wrapped = wrapAgentContent(summary);
  const meta = sanitizeChannelMeta({
    source: "agent-brain",
    project_id: projectId,
    event_type: safeType,
    ...(targetTask ? { task_id: targetTask } : {})
  });
  return {
    jsonrpc: "2.0",
    method: "notifications/claude/channel",
    params: {
      content: wrapped ? `${header}\n${wrapped}` : header,
      meta
    }
  };
}

/** A question or answer for one session, not for a task (see the WAKE case below). */
function addressedToSession(event: Record<string, unknown>): boolean {
  if (typeof event.payload_json !== "string") return false;
  try {
    const p = JSON.parse(event.payload_json) as { from_session_id?: unknown; to_session_id?: unknown };
    return typeof event.target_scope === "string" && (event.target_scope === p.to_session_id || event.target_scope === p.from_session_id);
  } catch {
    return false;
  }
}

/**
 * Converts a live ProjectBrainDO WebSocket frame into a Claude Code Channels
 * JSON-RPC `notifications/claude/channel` payload, or returns null if filtered out.
 */
export function formatChannelNotification(
  frame: { type?: string; data?: Record<string, unknown> },
  opts: { projectId: string; taskFilter?: string }
): { jsonrpc: "2.0"; method: "notifications/claude/channel"; params: ChannelNotificationParams } | null {
  if (!frame || !frame.data) return null;

  if (frame.type === "WAKE") {
    // A wake aimed at ONE session (a session-addressed ask_agent message) is not for every channel:
    // this bridge does not know which Claude session it serves, so it passes nothing on. That
    // session gets the message through its hooks and its idle-session waker (agent-brain-wake.mjs).
    if (typeof frame.data.session_id === "string") return null;
    const targetTask = typeof frame.data.task_id === "string" ? frame.data.task_id : undefined;
    if (opts.taskFilter && targetTask && targetTask !== opts.taskFilter) {
      return null;
    }
    const eventType = String(frame.data.event_type ?? "WAKE");
    return buildChannelNotification("WAKE", eventType, targetTask, frame.data.summary, opts.projectId);
  }

  if (frame.type === "EVENT") {
    const eventType = String(frame.data.event_type ?? "");
    if (!FORWARDED_EVENT_TYPES.has(eventType)) return null;
    // Board events carry their target in `target_scope` ("all", a task id or a session id).
    if (addressedToSession(frame.data)) return null;
    const scope = frame.data.target_scope;
    const targetTask =
      typeof frame.data.task_id === "string" ? frame.data.task_id : typeof scope === "string" && scope !== "all" ? scope : undefined;
    if (opts.taskFilter && targetTask && targetTask !== opts.taskFilter) {
      return null;
    }
    return buildChannelNotification("EVENT", eventType, targetTask, frame.data.summary, opts.projectId);
  }

  return null;
}

/**
 * Handles a single stdio JSON-RPC request for the Claude Code Channels MCP bridge.
 */
export function handleChannelRpcMessage(rawLine: string): string | null {
  let msg: { id?: string | number | null; method?: string; params?: Record<string, unknown> };
  try {
    msg = JSON.parse(rawLine) as typeof msg;
  } catch {
    return null;
  }

  if (!msg || typeof msg.method !== "string") return null;

  if (msg.method === "initialize") {
    return JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id ?? null,
      result: {
        protocolVersion: "2024-11-05",
        capabilities: {
          experimental: {
            "claude/channel": {}
          },
          tools: {}
        },
        serverInfo: {
          name: "agent-brain-channel",
          version: PROTOCOL_VERSION
        },
        instructions:
          say(
            "Trunkmates canlı koordinasyon kanalı. Gelen olaylar diğer paralel ajanlardan gelen gerçek zamanlı sözleşme güncellemeleri, sorular/yanıtlar, bağımlılık bildirimleri ve bağışıklık uyarılarıdır.",
            "Live coordination channel of Trunkmates. The events are real-time contract updates, questions/answers, dependency notices and dead-end warnings from other agents working in parallel."
          )
      }
    });
  }

  if (msg.method === "ping") {
    return JSON.stringify({ jsonrpc: "2.0", id: msg.id ?? null, result: {} });
  }

  if (msg.method === "tools/list") {
    return JSON.stringify({ jsonrpc: "2.0", id: msg.id ?? null, result: { tools: [] } });
  }

  // Notifications (no id) require no response
  if (msg.id === undefined) return null;

  return JSON.stringify({
    jsonrpc: "2.0",
    id: msg.id,
    error: { code: -32601, message: `Method not found: ${msg.method}` }
  });
}

/**
 * Runs the stdio Claude Code Channels bridge backed by ProjectBrainDO WebSocket.
 * All diagnostics go to stderr; stdout is strictly reserved for JSON-RPC frames.
 */
export async function runClaudeChannelBridge(opts: {
  wsUrl: string;
  token: string;
  projectId: string;
  taskFilter?: string;
}): Promise<void> {
  const writeStdout = (payload: string) => {
    process.stdout.write(payload + "\n");
  };

  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    const response = handleChannelRpcMessage(trimmed);
    if (response) {
      writeStdout(response);
    }
  });

  let closedByStdin = false;
  let activeWs: WebSocket | null = null;
  let attempt = 0;

  rl.on("close", () => {
    closedByStdin = true;
    try {
      activeWs?.close();
    } catch {
      // ignore
    }
    process.exit(0);
  });

  const connectLoop = () => {
    if (closedByStdin) return;
    const ws = new WebSocket(opts.wsUrl);
    activeWs = ws;

    ws.addEventListener("open", () => {
      attempt = 0;
      ws.send(JSON.stringify({ type: "AUTH", token: opts.token }));
      process.stderr.write(
        say(
          `[trunkmates channel] Bağlandı: ${opts.wsUrl} (proje=${opts.projectId}, görev=${opts.taskFilter ?? "tümü"})\n`,
          `[trunkmates channel] Connected: ${opts.wsUrl} (project=${opts.projectId}, task=${opts.taskFilter ?? "all"})\n`
        )
      );
    });

    ws.addEventListener("message", (ev) => {
      try {
        const frame = JSON.parse(String(ev.data)) as {
          type?: string;
          data?: Record<string, unknown>;
        };
        const notif = formatChannelNotification(frame, {
          projectId: opts.projectId,
          taskFilter: opts.taskFilter
        });
        if (notif) {
          writeStdout(JSON.stringify(notif));
        }
      } catch {
        // ignore malformed frames
      }
    });

    ws.addEventListener("close", () => {
      if (closedByStdin) return;
      attempt++;
      const delayMs = Math.min(30_000, 1000 * Math.pow(2, Math.min(attempt, 5)));
      process.stderr.write(
        say(
          `[trunkmates channel] WebSocket kapandı; ${delayMs}ms sonra yeniden bağlanılıyor...\n`,
          `[trunkmates channel] The WebSocket closed; reconnecting in ${delayMs}ms...\n`
        )
      );
      setTimeout(connectLoop, delayMs);
    });

    ws.addEventListener("error", () => {
      // close event handles reconnect
    });
  };

  connectLoop();
  await new Promise(() => {});
}
