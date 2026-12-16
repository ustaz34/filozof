import readline from "node:readline";
import { PROTOCOL_VERSION } from "@agent-brain/shared";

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
    const targetTask = typeof frame.data.task_id === "string" ? frame.data.task_id : undefined;
    if (opts.taskFilter && targetTask && targetTask !== opts.taskFilter) {
      return null;
    }
    const eventType = String(frame.data.event_type ?? "WAKE");
    const summary = String(frame.data.summary ?? "");
    const meta: Record<string, string> = {
      source: "agent-brain",
      project_id: opts.projectId,
      event_type: eventType
    };
    if (targetTask) meta.task_id = targetTask;
    return {
      jsonrpc: "2.0",
      method: "notifications/claude/channel",
      params: {
        content: `[AGENTBRAIN WAKE:${eventType}]${targetTask ? ` (task=${targetTask})` : ""} ${summary}`,
        meta
      }
    };
  }

  if (frame.type === "EVENT") {
    const eventType = String(frame.data.event_type ?? "");
    if (!FORWARDED_EVENT_TYPES.has(eventType)) return null;
    const targetTask = typeof frame.data.task_id === "string" ? frame.data.task_id : undefined;
    if (opts.taskFilter && targetTask && targetTask !== opts.taskFilter) {
      return null;
    }
    const summary = String(frame.data.summary ?? "");
    const meta: Record<string, string> = {
      source: "agent-brain",
      project_id: opts.projectId,
      event_type: eventType
    };
    if (targetTask) meta.task_id = targetTask;
    return {
      jsonrpc: "2.0",
      method: "notifications/claude/channel",
      params: {
        content: `[AGENTBRAIN EVENT:${eventType}]${targetTask ? ` (task=${targetTask})` : ""} ${summary}`,
        meta
      }
    };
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
          "AgentBrain canlı koordinasyon kanalı. Gelen olaylar diğer paralel ajanlardan gelen gerçek zamanlı sözleşme güncellemeleri, sorular/yanıtlar, bağımlılık bildirimleri ve bağışıklık uyarılarıdır."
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
        `[agent-brain channel] Bağlandı: ${opts.wsUrl} (proje=${opts.projectId}, görev=${opts.taskFilter ?? "tümü"})\n`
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
        `[agent-brain channel] WebSocket kapandı; ${delayMs}ms sonra yeniden bağlanılıyor...\n`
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
