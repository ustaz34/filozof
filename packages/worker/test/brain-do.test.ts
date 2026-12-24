import {
  AGENT_BRAIN_RULE_END,
  AGENT_BRAIN_RULE_START,
  AgentBrainConfigSchema,
  DEFAULT_LANDING_TOKEN_TTL_SECONDS,
  MAX_RAW_PATCH_BYTES,
  MAX_VERBATIM_TURN_BYTES,
  classifyChangedFiles,
  detectSensitiveMemoryContent,
  isLocalMemoryOrRuleFile,
  parseMemoryCandidatesFromMarkdown,
  upsertManagedRuleBlock
} from "@agent-brain/shared";
import { env, exports } from "cloudflare:workers";
import { evictDurableObject, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { ProjectBrainDO } from "../src/brain-do.js";
import { peekEvents } from "../src/brain/inbox.js";
import type { Env } from "../src/env.js";
import { searchVectorMatches } from "../src/memory/vector.js";

const API_HEADERS = {
  Authorization: "Bearer test-brain-secret-key",
  "Content-Type": "application/json"
};

const sha = async (t: string) => Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(t))), (b) => b.toString(16).padStart(2, "0")).join("");

describe("Trunkmates Worker & ProjectBrainDO", () => {
  it("enforces Bearer auth on MCP, Hooks, and REST API while keeping /health public", async () => {
    const health = await exports.default.fetch("http://example.com/health");
    expect(health.status).toBe(200);
    const healthJson = await health.json<{ ok: boolean }>();
    expect(healthJson.ok).toBe(true);

    const unauthHook = await exports.default.fetch(
      "http://example.com/hooks/auth-proj/pre-edit",
      { method: "POST", body: JSON.stringify({ file_path: "src/a.ts" }) }
    );
    expect(unauthHook.status).toBe(401);

    const wrongToken = await exports.default.fetch(
      "http://example.com/api/auth-proj/radar",
      { headers: { Authorization: "Bearer wrong-key" } }
    );
    expect(wrongToken.status).toBe(401);

    const okRadar = await exports.default.fetch(
      "http://example.com/api/auth-proj/radar",
      { headers: { Authorization: "Bearer test-brain-secret-key" } }
    );
    expect(okRadar.status).toBe(200);
  });

  it("handles optimistic radar (advisory allows with note) vs breaking_contract (blocks pre-edit)", async () => {
    const stub = env.PROJECT_BRAIN.getByName("radar-proj");

    await stub.registerSession({
      projectId: "radar-proj",
      session_id: "sess-a",
      environment: "local",
      machine_label: "dev-laptop"
    });
    await stub.registerSession({
      projectId: "radar-proj",
      session_id: "sess-b",
      environment: "cloud",
      machine_label: "claude-vm"
    });

    // Session A places an advisory claim on src/auth.ts#login
    const adv = await stub.claimSymbols({
      projectId: "radar-proj",
      session_id: "sess-a",
      file_path: "src/auth.ts",
      symbol_name: "login",
      intent: "Refactor token refresh",
      severity: "advisory"
    });
    expect(adv.conflicts).toHaveLength(0);

    // Session B hits /hooks/radar-proj/pre-edit -> allowed with advisory note
    const preEditAdv = await exports.default.fetch(
      "http://example.com/hooks/radar-proj/pre-edit",
      {
        method: "POST",
        headers: API_HEADERS,
        body: JSON.stringify({
          session_id: "sess-b",
          tool_input: { file_path: "src/auth.ts" }
        })
      }
    );
    expect(preEditAdv.status).toBe(200);
    const advBody = await preEditAdv.json<{ allowed: boolean; advisory_notes: string[] }>();
    expect(advBody.allowed).toBe(true);
    expect(advBody.advisory_notes.length).toBeGreaterThan(0);

    // Session A upgrades claim to breaking_contract
    await stub.claimSymbols({
      projectId: "radar-proj",
      session_id: "sess-a",
      file_path: "src/auth.ts",
      symbol_name: "login",
      intent: "Breaking return type change",
      severity: "breaking_contract"
    });

    // Session B is now blocked
    const preEditBlock = await exports.default.fetch(
      "http://example.com/hooks/radar-proj/pre-edit",
      {
        method: "POST",
        headers: API_HEADERS,
        body: JSON.stringify({
          session_id: "sess-b",
          file_path: "src/auth.ts"
        })
      }
    );
    const blockBody = await preEditBlock.json<{
      allowed: boolean;
      decision: string;
      blocking_claims: unknown[];
    }>();
    expect(blockBody.allowed).toBe(false);
    expect(blockBody.decision).toBe("block");
    expect(blockBody.blocking_claims).toHaveLength(1);
  });

  it("handles parallel lane landing tokens, waiting queue promotion, and core invalidation", async () => {
    const stub = env.PROJECT_BRAIN.getByName("landing-proj");

    await stub.configureProject({
      projectId: "landing-proj",
      config: {
        projectId: "landing-proj",
        defaultBranch: "main",
        lanes: [
          {
            id: "mobile",
            paths: ["apps/mobile/**"],
            testCommand: "pnpm test:mobile",
            mode: "parallel",
            invalidatesAllLanes: false
          },
          {
            id: "web",
            paths: ["apps/web/**"],
            testCommand: "pnpm test:web",
            mode: "parallel",
            invalidatesAllLanes: false
          },
          {
            id: "core",
            paths: ["packages/shared/**"],
            testCommand: "pnpm typecheck",
            mode: "serial",
            invalidatesAllLanes: true
          }
        ],
        hotAppendOnlyFiles: [],
        leaseTtlSeconds: 900,
        landingTokenTtlSeconds: 60
      }
    });

    // Mobile acquires token at base_sha = sha_0
    const tMobile = await stub.acquireLandingToken({
      projectId: "landing-proj",
      session_id: "sess-mobile",
      lane_id: "mobile",
      base_sha: "sha_0",
      changed_files: ["apps/mobile/App.tsx"]
    });
    expect(tMobile.status).toBe("token_granted");
    expect(tMobile.reverify_required).toBe(false);

    // Web tries concurrently while mobile holds the 30s push window -> queued ('waiting')
    const tWeb = await stub.acquireLandingToken({
      projectId: "landing-proj",
      session_id: "sess-web",
      lane_id: "web",
      base_sha: "sha_0",
      changed_files: ["apps/web/index.tsx"]
    });
    expect(tWeb.status).toBe("waiting");

    // Mobile completes landing -> sha_1; Web (disjoint lane/files) is auto-promoted!
    const doneMobile = await stub.completeLanding({
      projectId: "landing-proj",
      queue_id: tMobile.queue_id,
      landed_sha: "sha_1",
      status: "landed"
    });
    expect(doneMobile.entry.status).toBe("landed");
    expect(doneMobile.promoted_next?.id).toBe(tWeb.queue_id);
    expect(doneMobile.promoted_next?.status).toBe("token_granted");

    // Web completes landing -> sha_2
    await stub.completeLanding({
      projectId: "landing-proj",
      queue_id: tWeb.queue_id,
      landed_sha: "sha_2",
      status: "landed"
    });

    // Core lands at sha_2 -> sha_3 (invalidatesAllLanes = true)
    const tCore = await stub.acquireLandingToken({
      projectId: "landing-proj",
      session_id: "sess-core",
      lane_id: "core",
      base_sha: "sha_2",
      changed_files: ["packages/shared/types.ts"]
    });
    expect(tCore.status).toBe("token_granted");
    await stub.completeLanding({
      projectId: "landing-proj",
      queue_id: tCore.queue_id,
      landed_sha: "sha_3",
      status: "landed"
    });

    // Another mobile agent still based on sha_2 tries to land -> MUST reverify!
    const tStaleMobile = await stub.acquireLandingToken({
      projectId: "landing-proj",
      session_id: "sess-mobile-2",
      lane_id: "mobile",
      base_sha: "sha_2",
      changed_files: ["apps/mobile/Home.tsx"]
    });
    expect(tStaleMobile.status).toBe("reverify_required");
    expect(tStaleMobile.reverify_required).toBe(true);
  });

  it("cleans expired claims, stuck landing tokens, and stale sessions via alarm()", async () => {
    const stub = env.PROJECT_BRAIN.getByName("alarm-proj");

    await stub.registerSession({
      projectId: "alarm-proj",
      session_id: "sess-old",
      environment: "local"
    });
    await stub.claimSymbols({
      projectId: "alarm-proj",
      session_id: "sess-old",
      file_path: "src/expired.ts",
      symbol_name: "fn",
      intent: "old work"
    });
    const stuckToken = await stub.acquireLandingToken({
      projectId: "alarm-proj",
      session_id: "sess-old",
      lane_id: "web",
      base_sha: "sha_a",
      changed_files: ["apps/web/a.ts"]
    });
    const waitingEntry = await stub.acquireLandingToken({
      projectId: "alarm-proj",
      session_id: "sess-next",
      lane_id: "mobile",
      base_sha: "sha_a",
      changed_files: ["apps/mobile/b.ts"]
    });
    expect(waitingEntry.status).toBe("waiting");

    // Backdate timestamps directly in SQLite and trigger alarm immediately
    const past = Date.now() - 3_600_000;
    await runInDurableObject(stub, async (_instance: ProjectBrainDO, state) => {
      state.storage.sql.exec("UPDATE symbol_claims SET expires_at = ?", past);
      state.storage.sql.exec(
        "UPDATE landing_queue SET token_expires_at = ? WHERE id = ?",
        past,
        stuckToken.queue_id
      );
      state.storage.sql.exec(
        "UPDATE sessions SET last_heartbeat = ? WHERE session_id = ?",
        past,
        "sess-old"
      );
      await state.storage.setAlarm(Date.now() + 1000);
    });

    const ran = await runDurableObjectAlarm(stub);
    expect(ran).toBe(true);

    const radar = await stub.getRadar({ projectId: "alarm-proj" });
    expect(radar.active_claims).toHaveLength(0);
    expect(radar.active_sessions.find((s) => s.session_id === "sess-old")).toBeUndefined();

    const promoted = await stub.getLandingEntry(waitingEntry.queue_id);
    expect(promoted?.status).toBe("token_granted");
  });

  it("supports seamless handoff with gzipped SQLite patch fallback, 5-turn verbatim tail, and atomic claim transfer", async () => {
    const stub = env.PROJECT_BRAIN.getByName("handoff-proj");

    await stub.registerSession({
      projectId: "handoff-proj",
      session_id: "sess-1",
      environment: "cloud",
      task_id: "task-42"
    });
    await stub.claimSymbols({
      projectId: "handoff-proj",
      session_id: "sess-1",
      task_id: "task-42",
      file_path: "src/billing.ts",
      symbol_name: "charge",
      intent: "Add idempotency key",
      severity: "breaking_contract"
    });

    // Save handoff + patch (stored in SQLite gzip fallback since R2 is not bound)
    const samplePatch = "diff --git a/src/billing.ts b/src/billing.ts\n+export const idempotent = true;\n";
    const saved = await stub.saveHandoff({
      projectId: "handoff-proj",
      task_id: "task-42",
      session_id: "sess-1",
      snapshot: {
        task_id: "task-42",
        original_goal: "Implement idempotent billing charges",
        current_cursor: {
          phase: "implementation",
          active_file: "src/billing.ts",
          next_immediate_action: "Add retry unit test"
        },
        dead_ends_do_not_repeat: ["Do not use in-memory Map for idempotency keys"],
        files_touched_and_learned: [{ path: "src/billing.ts", note: "Needs DB unique index" }],
        workspace_ref: {
          wip_branch: "wip/task-42",
          base_main_sha: "abc1234"
        },
        updated_at: Date.now()
      },
      patch_text: samplePatch
    });
    expect(saved.patch_ref).toMatch(/^sqlite:patches\//);

    // Record 7 tool turns -> verbatim tail should keep only last 5
    for (let i = 1; i <= 7; i++) {
      await stub.recordToolTurn({
        projectId: "handoff-proj",
        session_id: "sess-1",
        task_id: "task-42",
        tool_name: "Edit",
        summary: `Step ${i}`
      });
    }

    // Resume from another machine/account
    const bundle = await stub.resumeTask({
      projectId: "handoff-proj",
      task_id: "task-42",
      new_session_id: "sess-2",
      environment: "local",
      machine_label: "macbook-m4",
      // sess-1 is still live: resume is a compare-and-set on the owner the caller saw (#29)
      expected_owner_session_id: "sess-1"
    });

    expect(bundle.new_owner_session_id).toBe("sess-2");
    expect(bundle.previous_owner_session_id).toBe("sess-1");
    expect(bundle.transferred_claims).toHaveLength(1);
    expect(bundle.transferred_claims[0]?.session_id).toBe("sess-2");
    expect(bundle.verbatim_tail).toHaveLength(5);
    expect(bundle.verbatim_tail[0]?.summary).toBe("Step 3");
    expect(bundle.verbatim_tail[4]?.summary).toBe("Step 7");
    expect(bundle.inline_patch).toBe(samplePatch);
    expect(bundle.handoff_snapshot?.dead_ends_do_not_repeat).toContain(
      "Do not use in-memory Map for idempotency keys"
    );
  });

  it("enforces memory supersession so superseded rules never appear in active search results", async () => {
    const stub = env.PROJECT_BRAIN.getByName("mem-proj");

    const oldRule = await stub.memorySave({
      projectId: "mem-proj",
      category: "architecture",
      scope: "global",
      content: "Use REST polling every 5 seconds for dashboard updates",
      created_by: "sess-1"
    });

    const newRule = await stub.memorySave({
      projectId: "mem-proj",
      category: "architecture",
      scope: "global",
      content: "Use Durable Object WebSocket Hibernation API for dashboard updates",
      supersedes_id: oldRule.item.id,
      created_by: "sess-2"
    });

    const results = await stub.memorySearch({
      projectId: "mem-proj",
      query: "dashboard updates",
      limit: 5
    });

    expect(results.some((r) => r.id === newRule.item.id)).toBe(true);
    expect(results.some((r) => r.id === oldRule.item.id)).toBe(false);
  });

  it("exposes all 25 tools via Streamable HTTP Remote MCP (/mcp/:projectId)", async () => {
    const res = await exports.default.fetch("http://example.com/mcp/mcp-proj", {
      method: "POST",
      headers: {
        Authorization: "Bearer test-brain-secret-key",
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream"
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/list",
        params: {}
      })
    });

    expect(res.status).toBe(200);
    const text = await res.text();
    const expectedTools = [
      "register_session",
      "claim_symbols",
      "get_radar",
      "post_event",
      "memory_search",
      "memory_save",
      "save_handoff",
      "resume_task",
      "acquire_landing_token",
      "complete_landing",
      "publish_contract",
      "subscribe_contract",
      "get_contracts",
      "get_impact_radius",
      "search_code_map",
      "register_extension",
      "query_extensions",
      "propose_brain_upgrade",
      "report_dead_end",
      "list_dead_ends",
      "ask_agent",
      "reply_agent",
      "publish_skeleton",
      "register_wake_target",
      "wait_for_wake"
    ];
    for (const toolName of expectedTools) {
      expect(text).toContain(toolName);
    }
  });

  it("blocks ?token= query param on /ws and authenticates via first-frame AUTH over WebSocket Hibernation API", async () => {
    // 1. Query string token MUST be rejected with 400 (no log leakage)
    const leakedRes = await exports.default.fetch(
      "http://example.com/ws/ws-proj?token=test-dashboard-secret-token",
      {
        headers: { Upgrade: "websocket" }
      }
    );
    expect(leakedRes.status).toBe(400);

    // 2. Clean URL + first-frame AUTH handshake
    const res = await exports.default.fetch("http://example.com/ws/ws-proj", {
      headers: { Upgrade: "websocket" }
    });
    expect(res.status).toBe(101);
    const socket = res.webSocket;
    expect(socket).toBeDefined();
    socket!.accept();

    const firstMsgPromise = new Promise<string>((resolve) => {
      socket!.addEventListener("message", (ev) => resolve(String(ev.data)), { once: true });
    });
    socket!.send(JSON.stringify({ type: "AUTH", token: "test-dashboard-secret-token" }));

    const parsed = JSON.parse(await firstMsgPromise) as {
      type: string;
      data: { project_id: string };
    };
    expect(parsed.type).toBe("SNAPSHOT");
    expect(parsed.data.project_id).toBe("ws-proj");

    const pongPromise = new Promise<string>((resolve) => {
      socket!.addEventListener("message", (ev) => resolve(String(ev.data)), { once: true });
    });
    socket!.send(JSON.stringify({ type: "PING" }));
    const pong = JSON.parse(await pongPromise) as { type: string };
    expect(pong.type).toBe("PONG");
    socket!.close(1000, "done");

    // 3. Invalid first-frame AUTH closes with 1008
    const badRes = await exports.default.fetch("http://example.com/ws/ws-proj", {
      headers: { Upgrade: "websocket" }
    });
    const badSocket = badRes.webSocket!;
    badSocket.accept();
    const closedCode = new Promise<number>((resolve) => {
      badSocket.addEventListener("close", (ev) => resolve(ev.code), { once: true });
    });
    badSocket.send(JSON.stringify({ type: "AUTH", token: "wrong-token" }));
    expect(await closedCode).toBe(1008);
  });

  it("skips read-only tools in PostToolUse and caps verbatim_tail raw_output at 3 KB UTF-8", async () => {
    const stub = env.PROJECT_BRAIN.getByName("post-tool-proj");
    await stub.registerSession({
      projectId: "post-tool-proj",
      session_id: "sess-pt",
      environment: "local",
      task_id: "task-pt"
    });

    // Read-only tools must be skipped without writing to verbatim_tail_json
    for (const roTool of ["Read", "Grep", "Glob"]) {
      const r = await exports.default.fetch("http://example.com/hooks/post-tool-proj/post-tool", {
        method: "POST",
        headers: API_HEADERS,
        body: JSON.stringify({
          session_id: "sess-pt",
          task_id: "task-pt",
          tool_name: roTool,
          raw_output: "giant file contents"
        })
      });
      expect(r.status).toBe(200);
      const body = await r.json<{ skipped?: boolean; reason?: string }>();
      expect(body.skipped).toBe(true);
      expect(body.reason).toBe("read_only_tool");
    }

    // Mutating tool with 10 KB multi-byte Turkish output must be truncated to <= 3 KB UTF-8
    const hugeTurkish = "şğüöçıİ".repeat(1200);
    const editRes = await exports.default.fetch(
      "http://example.com/hooks/post-tool-proj/post-tool",
      {
        method: "POST",
        headers: API_HEADERS,
        body: JSON.stringify({
          session_id: "sess-pt",
          task_id: "task-pt",
          tool_name: "Edit",
          tool_input: { file_path: "src/app.ts" },
          raw_output: hugeTurkish
        })
      }
    );
    expect(editRes.status).toBe(200);

    const resumed = await stub.resumeTask({
      projectId: "post-tool-proj",
      task_id: "task-pt",
      new_session_id: "sess-pt-2",
      expected_owner_session_id: "sess-pt"
    });
    expect(resumed.verbatim_tail).toHaveLength(1);
    const storedOut = resumed.verbatim_tail[0]!.raw_output!;
    expect(new TextEncoder().encode(storedOut).byteLength).toBeLessThanOrEqual(
      MAX_VERBATIM_TURN_BYTES
    );
    expect(storedOut.endsWith("…[truncated]")).toBe(true);
  });

  it("returns all active breaking_contract and advisory claims on a file when checkPreEdit omits symbol_name", async () => {
    const stub = env.PROJECT_BRAIN.getByName("preedit-multi-proj");
    await stub.claimSymbols({
      projectId: "preedit-multi-proj",
      session_id: "sess-owner-1",
      file_path: "src/payments.ts",
      symbol_name: "refund",
      intent: "Add logging",
      severity: "advisory"
    });
    await stub.claimSymbols({
      projectId: "preedit-multi-proj",
      session_id: "sess-owner-2",
      file_path: "src/payments.ts",
      symbol_name: "charge",
      intent: "Change signature",
      severity: "breaking_contract"
    });

    const decision = await stub.checkPreEdit({
      projectId: "preedit-multi-proj",
      session_id: "sess-other",
      file_path: "src/payments.ts"
      // symbol_name intentionally omitted (as in Claude Code Edit/Write hook)
    });
    expect(decision.allowed).toBe(false);
    expect(decision.blocking_claims).toHaveLength(1);
    expect(decision.blocking_claims[0]?.symbol_name).toBe("charge");
    expect(decision.advisory_notes.some((n) => n.includes("src/payments.ts#refund"))).toBe(true);
  });

  it("enforces patch size cap in savePatchArtifact to protect SQLite BLOB & Free Tier CPU", async () => {
    const oversizedPatch = "a".repeat(MAX_RAW_PATCH_BYTES + 1024);

    const res = await exports.default.fetch("http://example.com/api/patch-cap-proj/handoff", {
      method: "POST",
      headers: API_HEADERS,
      body: JSON.stringify({
        task_id: "task-big",
        snapshot: {
          task_id: "task-big",
          original_goal: "Oversized patch test",
          current_cursor: {
            phase: "implementation",
            next_immediate_action: "Skip binary diff"
          },
          dead_ends_do_not_repeat: [],
          files_touched_and_learned: [],
          workspace_ref: { base_main_sha: "abc1234" },
          updated_at: Date.now()
        },
        patch_text: oversizedPatch
      })
    });
    expect(res.status).toBe(400);
    const body = await res.json<{ ok: boolean; error: string }>();
    expect(body.ok).toBe(false);
    expect(body.error).toMatch(/Patch boyutu üst sınırı aşıyor/);
  });

  it("passes filter: { projectId, status: 'active' } to Vectorize in searchVectorMatches", async () => {
    let capturedOptions: unknown = null;
    const mockEnv = {
      PROJECT_BRAIN: env.PROJECT_BRAIN,
      AI: {
        async run() {
          return { data: [[0.1, 0.2, 0.3]] };
        }
      } as unknown as Ai,
      MEMORY_INDEX: {
        async query(_vec: number[], opts: unknown) {
          capturedOptions = opts;
          return { matches: [{ id: "iso-proj:mem_1", score: 0.92, metadata: { memoryId: "mem_1" } }] };
        }
      } as unknown as VectorizeIndex
    } satisfies Env;

    const results = await searchVectorMatches(mockEnv, "iso-proj", "auth rules", 5);
    expect(results).toEqual([{ memoryId: "mem_1", score: 0.92 }]);
    expect(capturedOptions).toMatchObject({
      filter: { projectId: "iso-proj", status: "active" }
    });
  });

  it("enforces >=60s landing token TTL, strictest multi-lane classification, and external push reverify protection", async () => {
    expect(DEFAULT_LANDING_TOKEN_TTL_SECONDS).toBeGreaterThanOrEqual(60);

    const cfg = {
      projectId: "ext-push-proj",
      defaultBranch: "main",
      lanes: [
        {
          id: "web",
          paths: ["apps/web/**"],
          testCommand: "pnpm test:web",
          mode: "parallel" as const,
          invalidatesAllLanes: false
        },
        {
          id: "core",
          paths: ["packages/shared/**"],
          testCommand: "pnpm typecheck",
          mode: "serial" as const,
          invalidatesAllLanes: true
        }
      ],
      hotAppendOnlyFiles: [],
      leaseTtlSeconds: 900,
      landingTokenTtlSeconds: 60
    };

    // Multi-lane commit picks strictest lane ('core') AND runs ALL affected lane testCommands
    const classified = classifyChangedFiles(cfg, [
      "apps/web/page.tsx",
      "packages/shared/types.ts"
    ]);
    expect(classified.primaryLane.id).toBe("core");
    expect(classified.invalidatesAllLanes).toBe(true);
    expect(classified.testCommands).toEqual(
      expect.arrayContaining(["pnpm test:web", "pnpm typecheck"])
    );

    const stub = env.PROJECT_BRAIN.getByName("ext-push-proj");
    await stub.configureProject({ projectId: "ext-push-proj", config: cfg });

    // Land initial commit via DO: sha_0 -> sha_1
    const t1 = await stub.acquireLandingToken({
      projectId: "ext-push-proj",
      session_id: "sess-1",
      lane_id: "web",
      base_sha: "sha_0",
      changed_files: ["apps/web/a.tsx"]
    });
    expect(t1.status).toBe("token_granted");
    await stub.completeLanding({
      projectId: "ext-push-proj",
      queue_id: t1.queue_id,
      landed_sha: "sha_1",
      status: "landed"
    });

    // External push outside CLI moved origin/main to 'sha_external' while DO still has 'sha_1'
    const extPushCheck = await stub.acquireLandingToken({
      projectId: "ext-push-proj",
      session_id: "sess-2",
      lane_id: "web",
      base_sha: "sha_1",
      origin_main_sha: "sha_external",
      changed_files: ["apps/web/b.tsx"]
    });
    expect(extPushCheck.status).toBe("reverify_required");
    expect(extPushCheck.reverify_required).toBe(true);
    expect(extPushCheck.reason).toContain("Dış push tespit edildi");

    // Unknown base_sha not in DO history also triggers fail-safe reverify_required
    const unknownBaseCheck = await stub.acquireLandingToken({
      projectId: "ext-push-proj",
      session_id: "sess-3",
      lane_id: "web",
      base_sha: "sha_completely_unknown",
      changed_files: ["apps/web/c.tsx"]
    });
    expect(unknownBaseCheck.status).toBe("reverify_required");
    expect(unknownBaseCheck.reverify_required).toBe(true);
  });

  it("supports contract-first publish/subscribe, automatic PreToolUse/PostToolUse diff injection, and dependency-gated landing", async () => {
    const stub = env.PROJECT_BRAIN.getByName("contract-proj");

    // Register backend (owner) and frontend (subscriber) sessions & tasks
    await stub.registerSession({
      projectId: "contract-proj",
      session_id: "sess-be",
      environment: "cloud",
      task_id: "task-be"
    });
    await stub.registerSession({
      projectId: "contract-proj",
      session_id: "sess-fe",
      environment: "local",
      task_id: "task-fe"
    });

    // Ensure owner task exists in tasks table
    await stub.setTaskDependencies({
      projectId: "contract-proj",
      task_id: "task-be",
      depends_on: [],
      title: "Backend Auth API"
    });

    // 1. Publish contract v1
    const v1 = await stub.publishContract({
      projectId: "contract-proj",
      contract_id: "api.auth.v1",
      owner_task_id: "task-be",
      spec_json: JSON.stringify({ endpoint: "POST /auth/login", returns: "{ token: string }" }),
      status: "proposed",
      session_id: "sess-be"
    });
    expect(v1.contract.version).toBe(1);
    expect(v1.contract.status).toBe("proposed");

    // 2. Frontend subscribes (and registers contract as a landing dependency)
    const sub = await stub.subscribeContract({
      projectId: "contract-proj",
      contract_id: "api.auth.v1",
      task_id: "task-fe",
      add_dependency: true
    });
    expect(sub.ok).toBe(true);
    if (!sub.ok) throw new Error(sub.error);
    expect(sub.contract.version).toBe(1);
    expect(sub.subscription.seen_version).toBe(1);

    // Also verify get_contracts filter
    const listForFe = await stub.getContracts({
      projectId: "contract-proj",
      task_id: "task-fe"
    });
    expect(listForFe).toHaveLength(1);
    expect(listForFe[0]?.contract_id).toBe("api.auth.v1");

    // 3. Backend updates contract -> v2 (locked) -> CONTRACT_UPDATED event fired for task-fe
    const v2 = await stub.publishContract({
      projectId: "contract-proj",
      contract_id: "api.auth.v1",
      owner_task_id: "task-be",
      spec_json: JSON.stringify({
        endpoint: "POST /auth/login",
        returns: "{ accessToken: string, refreshToken: string }"
      }),
      status: "locked",
      session_id: "sess-be"
    });
    expect(v2.contract.version).toBe(2);
    expect(v2.notified_tasks).toEqual(["task-fe"]);

    // 4. PreToolUse automatically injects v1 -> v2 contract update into additionalContext and updates seen_version
    const preEdit1 = await exports.default.fetch(
      "http://example.com/hooks/contract-proj/pre-edit",
      {
        method: "POST",
        headers: API_HEADERS,
        body: JSON.stringify({
          session_id: "sess-fe",
          tool_input: { file_path: "apps/web/login.tsx" }
        })
      }
    );
    expect(preEdit1.status).toBe(200);
    const preBody1 = await preEdit1.json<{
      additionalContext?: string;
      contract_updates?: Array<{ current_version: number }>;
    }>();
    expect(preBody1.contract_updates).toHaveLength(1);
    expect(preBody1.additionalContext).toContain("api.auth.v1 v1 -> v2");
    expect(preBody1.additionalContext).toContain("refreshToken");

    // Calling PreToolUse again should NOT re-inject since seen_version is now 2
    const preEdit2 = await exports.default.fetch(
      "http://example.com/hooks/contract-proj/pre-edit",
      {
        method: "POST",
        headers: API_HEADERS,
        body: JSON.stringify({
          session_id: "sess-fe",
          tool_input: { file_path: "apps/web/login.tsx" }
        })
      }
    );
    const preBody2 = await preEdit2.json<{ contract_updates?: unknown[] }>();
    expect(preBody2.contract_updates).toHaveLength(0);

    // 5. Backend publishes v3 -> PostToolUse injects v2 -> v3 into additionalContext
    await stub.publishContract({
      projectId: "contract-proj",
      contract_id: "api.auth.v1",
      owner_task_id: "task-be",
      spec_json: JSON.stringify({
        endpoint: "POST /auth/login",
        returns: "{ accessToken: string, refreshToken: string, expiresIn: number }"
      }),
      status: "locked",
      session_id: "sess-be"
    });

    const postTool = await exports.default.fetch(
      "http://example.com/hooks/contract-proj/post-tool",
      {
        method: "POST",
        headers: API_HEADERS,
        body: JSON.stringify({
          session_id: "sess-fe",
          tool_name: "Edit",
          tool_input: { file_path: "apps/web/login.tsx" }
        })
      }
    );
    const postBody = await postTool.json<{
      additionalContext?: string;
      contract_updates?: Array<{ current_version: number }>;
    }>();
    expect(postBody.contract_updates).toHaveLength(1);
    expect(postBody.additionalContext).toContain("api.auth.v1 v2 -> v3");
    expect(postBody.additionalContext).toContain("expiresIn");

    // 6. Dependency-Gated Landing: Frontend tries to land before api.auth.v1 is landed -> waiting_dependency!
    const blockedLand = await stub.acquireLandingToken({
      projectId: "contract-proj",
      session_id: "sess-fe",
      task_id: "task-fe",
      lane_id: "web",
      base_sha: "sha_init",
      changed_files: ["apps/web/login.tsx"]
    });
    expect(blockedLand.status).toBe("waiting_dependency");
    expect(blockedLand.missing).toEqual([
      { id: "api.auth.v1", kind: "contract", current_status: "locked" }
    ]);

    // 7. Backend lands task-be -> api.auth.v1 becomes 'landed', task-fe becomes 'ready_to_land' + DEPENDENCY_READY event
    const beToken = await stub.acquireLandingToken({
      projectId: "contract-proj",
      session_id: "sess-be",
      task_id: "task-be",
      lane_id: "api",
      base_sha: "sha_init",
      changed_files: ["apps/api/auth.ts"]
    });
    expect(beToken.status).toBe("token_granted");

    await stub.completeLanding({
      projectId: "contract-proj",
      queue_id: beToken.queue_id,
      landed_sha: "sha_be_landed",
      status: "landed"
    });

    const snap = await stub.getDashboardSnapshot("contract-proj");
    const landedContract = snap.contracts.find((c) => c.contract_id === "api.auth.v1");
    expect(landedContract?.status).toBe("landed");

    const feTask = snap.tasks.find((t) => t.task_id === "task-fe");
    expect(feTask?.status).toBe("ready_to_land");

    const readyEvent = snap.events.find(
      (e) => e.event_type === "DEPENDENCY_READY" && e.target_scope === "task-fe"
    );
    expect(readyEvent).toBeDefined();

    // 8. Now Frontend acquires Landing Token -> succeeds!
    const feToken = await stub.acquireLandingToken({
      projectId: "contract-proj",
      session_id: "sess-fe",
      task_id: "task-fe",
      lane_id: "web",
      base_sha: "sha_be_landed",
      changed_files: ["apps/web/login.tsx"]
    });
    expect(feToken.status).toBe("token_granted");
  });

  it("persists WebSocket AUTH state across real DO hibernation/eviction via serializeAttachment()", async () => {
    const stub = env.PROJECT_BRAIN.getByName("ws-hibernate-proj");

    const res = await exports.default.fetch("http://example.com/ws/ws-hibernate-proj", {
      headers: { Upgrade: "websocket" }
    });
    expect(res.status).toBe(101);
    const socket = res.webSocket!;
    socket.accept();

    const snapPromise = new Promise<string>((resolve) => {
      socket.addEventListener("message", (ev) => resolve(String(ev.data)), { once: true });
    });
    socket.send(JSON.stringify({ type: "AUTH", token: "test-dashboard-secret-token" }));
    const snapMsg = JSON.parse(await snapPromise) as { type: string };
    expect(snapMsg.type).toBe("SNAPSHOT");

    // Force DO eviction/hibernation while keeping hibernatable WebSockets open
    await evictDurableObject(stub);

    // 1. Authenticated PING still receives PONG after wake-up without re-authenticating
    const pongPromise = new Promise<string>((resolve) => {
      socket.addEventListener("message", (ev) => resolve(String(ev.data)), { once: true });
    });
    socket.send(JSON.stringify({ type: "PING" }));
    const pongMsg = JSON.parse(await pongPromise) as { type: string };
    expect(pongMsg.type).toBe("PONG");

    // 2. Broadcast from DO after eviction still reaches the authenticated socket via deserializeAttachment()
    const eventPromise = new Promise<string>((resolve) => {
      socket.addEventListener("message", (ev) => resolve(String(ev.data)), { once: true });
    });
    await stub.postEvent({
      projectId: "ws-hibernate-proj",
      from_session: "sess-wake",
      event_type: "INFO",
      summary: "Post-hibernation broadcast works"
    });
    const eventMsg = JSON.parse(await eventPromise) as { type: string; data: { summary: string } };
    expect(eventMsg.type).toBe("EVENT");
    expect(eventMsg.data.summary).toBe("Post-hibernation broadcast works");

    socket.close(1000, "done");
  });

  it("converges cleanly without infinite reverify loop on first land and after external push + rebase", async () => {
    const stub = env.PROJECT_BRAIN.getByName("reverify-converge-proj");

    // Case 1: Very first land when latest_main_sha is null & base_sha matches origin_main_sha -> immediate token
    const firstLand = await stub.acquireLandingToken({
      projectId: "reverify-converge-proj",
      session_id: "sess-init",
      lane_id: "web",
      base_sha: "sha_root",
      origin_main_sha: "sha_root",
      changed_files: ["apps/web/init.tsx"]
    });
    expect(firstLand.status).toBe("token_granted");
    expect(firstLand.reverify_required).toBe(false);

    await stub.completeLanding({
      projectId: "reverify-converge-proj",
      queue_id: firstLand.queue_id,
      landed_sha: "sha_1",
      status: "landed"
    });

    // Case 2: External push outside CLI moves origin/main to 'sha_ext' while DO still has 'sha_1'
    // Attempt 1: Agent is still on 'sha_1' -> MUST require reverify
    const attempt1 = await stub.acquireLandingToken({
      projectId: "reverify-converge-proj",
      session_id: "sess-2",
      lane_id: "web",
      base_sha: "sha_1",
      origin_main_sha: "sha_ext",
      changed_files: ["apps/web/feature.tsx"]
    });
    expect(attempt1.status).toBe("reverify_required");
    expect(attempt1.reverify_required).toBe(true);

    // Attempt 2: Agent rebased onto 'sha_ext' and re-ran tests (base_sha === origin_main_sha === 'sha_ext')
    // MUST grant token instead of looping infinitely in reverify_required!
    const attempt2 = await stub.acquireLandingToken({
      projectId: "reverify-converge-proj",
      session_id: "sess-2",
      lane_id: "web",
      base_sha: "sha_ext",
      origin_main_sha: "sha_ext",
      changed_files: ["apps/web/feature.tsx"]
    });
    expect(attempt2.status).toBe("token_granted");
    expect(attempt2.reverify_required).toBe(false);

    await stub.completeLanding({
      projectId: "reverify-converge-proj",
      queue_id: attempt2.queue_id,
      landed_sha: "sha_after_ext",
      status: "landed"
    });

    const radar = await stub.getRadar({ projectId: "reverify-converge-proj" });
    expect(radar.latest_main_sha).toBe("sha_after_ext");
  });

  it("blocks direct (A -> B -> A) and contract-mediated circular dependencies with HTTP 400", async () => {
    // 1. Direct task cycle: task-b depends on task-a -> OK
    const r1 = await exports.default.fetch(
      "http://example.com/api/cycle-proj/tasks/task-b/dependencies",
      {
        method: "PUT",
        headers: API_HEADERS,
        body: JSON.stringify({ depends_on: ["task-a"] })
      }
    );
    expect(r1.status).toBe(200);

    // task-a depending on task-b -> 400 circular dependency
    const r2 = await exports.default.fetch(
      "http://example.com/api/cycle-proj/tasks/task-a/dependencies",
      {
        method: "PUT",
        headers: API_HEADERS,
        body: JSON.stringify({ depends_on: ["task-b"] })
      }
    );
    expect(r2.status).toBe(400);
    const b2 = await r2.json<{ ok: boolean; error: string }>();
    expect(b2.error).toMatch(/Döngüsel bağımlılık tespit edildi/);

    // 2. Contract-mediated cycle via subscribe_contract(add_dependency: true)
    const stub = env.PROJECT_BRAIN.getByName("cycle-proj");
    await stub.publishContract({
      projectId: "cycle-proj",
      contract_id: "contract.from.b",
      owner_task_id: "task-b",
      spec_json: '{"ok":true}'
    });

    // task-a subscribing to contract owned by task-b with add_dependency: true creates task-a -> task-b -> task-a!
    const r3 = await exports.default.fetch(
      "http://example.com/api/cycle-proj/contracts/subscribe",
      {
        method: "POST",
        headers: API_HEADERS,
        body: JSON.stringify({
          contract_id: "contract.from.b",
          task_id: "task-a",
          add_dependency: true
        })
      }
    );
    expect(r3.status).toBe(400);
    const b3 = await r3.json<{ ok: boolean; error: string }>();
    expect(b3.error).toMatch(/Döngüsel bağımlılık tespit edildi/);

    // Ensure failed subscribe did not leave a partial subscriber row
    const contracts = await stub.getContracts({ projectId: "cycle-proj" });
    const cB = contracts.find((c) => c.contract_id === "contract.from.b");
    expect(cB?.subscribers).toHaveLength(0);
  });

  it("resolves task_id from session_id in hooks and enforces UTF-8 byte cap on injected contract spec_json", async () => {
    const stub = env.PROJECT_BRAIN.getByName("hook-cap-proj");
    await stub.registerSession({
      projectId: "hook-cap-proj",
      session_id: "sess-only",
      environment: "local",
      task_id: "task-resolved-from-session"
    });

    await stub.publishContract({
      projectId: "hook-cap-proj",
      contract_id: "api.huge.v1",
      owner_task_id: "task-owner",
      spec_json: JSON.stringify({ info: "v1" })
    });
    await stub.subscribeContract({
      projectId: "hook-cap-proj",
      contract_id: "api.huge.v1",
      task_id: "task-resolved-from-session"
    });

    // Publish huge 6 KB multi-byte Turkish spec as v2
    const hugeSpec = JSON.stringify({ aciklama: "şğüöçıİ".repeat(600) });
    await stub.publishContract({
      projectId: "hook-cap-proj",
      contract_id: "api.huge.v1",
      owner_task_id: "task-owner",
      spec_json: hugeSpec
    });

    // Call pre-edit WITHOUT task_id in body (only session_id)
    const res = await exports.default.fetch("http://example.com/hooks/hook-cap-proj/pre-edit", {
      method: "POST",
      headers: API_HEADERS,
      body: JSON.stringify({
        session_id: "sess-only",
        tool_input: { file_path: "src/client.ts" }
      })
    });
    expect(res.status).toBe(200);
    const body = await res.json<{
      additionalContext?: string;
      contract_updates?: Array<{ contract_id: string; current_version: number }>;
    }>();
    expect(body.contract_updates).toHaveLength(1);
    expect(body.contract_updates?.[0]?.contract_id).toBe("api.huge.v1");
    expect(body.additionalContext).toBeDefined();
    expect(new TextEncoder().encode(body.additionalContext!).byteLength).toBeLessThanOrEqual(6144);
    expect(body.additionalContext).toMatch(/…\[kırpıldı: \d+ bayt atlandı\]…/);
  });

  it("applies memoryPolicy defaults and updates managed CLAUDE.md rule blocks idempotently", () => {
    const parsed = AgentBrainConfigSchema.parse({
      projectId: "policy-test",
      lanes: [{ id: "app", paths: ["src/**"], testCommand: "pnpm test", mode: "parallel" }]
    });
    expect(parsed.memoryPolicy).toEqual({
      managedRuleFiles: ["CLAUDE.md"],
      nudgeOnLocalMemoryWrite: true,
      autoInjectSessionRule: true,
      sessionTasks: true
    });

    // 1. Creates block on empty file
    const first = upsertManagedRuleBlock("", "Rule body v1");
    expect(first).toContain(AGENT_BRAIN_RULE_START);
    expect(first).toContain("Rule body v1");
    expect(first).toContain(AGENT_BRAIN_RULE_END);

    // 2. Preserves existing user content outside markers and updates only inside markers
    const withUserNotes = `# My Project Rules\n\nKeep tests fast.\n\n${first}\n## Footer\nDo not touch.\n`;
    const updated = upsertManagedRuleBlock(withUserNotes, "Rule body v2");
    expect(updated).toContain("# My Project Rules");
    expect(updated).toContain("Keep tests fast.");
    expect(updated).toContain("Rule body v2");
    expect(updated).not.toContain("Rule body v1");
    expect(updated).toContain("## Footer\nDo not touch.");

    // 3. Re-running with same body is strictly idempotent
    expect(upsertManagedRuleBlock(updated, "Rule body v2")).toBe(updated);
  });

  it("splits markdown into memory candidates and rejects secrets, tokens, and local user paths", () => {
    const md = [
      "## Architecture",
      "- Always use SQLite Durable Objects for per-project coordination.",
      "- OpenAI key is sk-proj-1234567890abcdef",
      "- GitHub token ghp_1234567890abcdef1234",
      "- Brain key abk_abcdef1234567890 and abd_abcdef1234567890",
      "- Header Authorization: Bearer supersecretvalue123",
      "- JWT eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0",
      "- Contains -----BEGIN RSA PRIVATE KEY----- block",
      "- Windows path C:\\Users\\alice\\project\\secret.txt",
      "- Mac path /Users/alice/dev/app and Linux /home/bob/work/",
      "## Pitfalls",
      "- Never call blockConcurrencyWhile across external fetch calls."
    ].join("\n");

    const candidates = parseMemoryCandidatesFromMarkdown(md, "MEMORY.md");
    const clean = candidates.filter((c) => c.rejectedReason === null);
    const rejected = candidates.filter((c) => c.rejectedReason !== null);

    expect(clean).toHaveLength(2);
    expect(clean[0]?.category).toBe("architecture");
    expect(clean[1]?.category).toBe("pitfall");
    expect(rejected).toHaveLength(8);
    expect(detectSensitiveMemoryContent("Safe shared rule about Drizzle ORM")).toBeNull();
    expect(isLocalMemoryOrRuleFile("MEMORY.md")).toBe(true);
    expect(isLocalMemoryOrRuleFile(".claude/memory/arch.md")).toBe(true);
    expect(isLocalMemoryOrRuleFile("docs/CLAUDE.md")).toBe(true);
    expect(isLocalMemoryOrRuleFile("src/index.ts")).toBe(false);
    // Windows backslash path normalization checks
    expect(isLocalMemoryOrRuleFile(".claude\\memory\\notes.md")).toBe(true);
    expect(isLocalMemoryOrRuleFile("C:\\repo\\.claude\\memory\\arch.md")).toBe(true);
    expect(isLocalMemoryOrRuleFile("apps\\web\\MEMORY.md")).toBe(true);
    expect(isLocalMemoryOrRuleFile("docs\\CLAUDE.md")).toBe(true);
    expect(isLocalMemoryOrRuleFile("src\\index.ts")).toBe(false);
  });

  it("injects SessionStart memory rule and non-blocking PreToolUse local-memory nudge according to memoryPolicy", async () => {
    const stub = env.PROJECT_BRAIN.getByName("policy-hook-proj");

    // Default (enabled): SessionStart includes memory protocol & PreToolUse nudges on MEMORY.md / CLAUDE.md
    const ss1 = await exports.default.fetch(
      "http://example.com/hooks/policy-hook-proj/session-start",
      {
        method: "POST",
        headers: API_HEADERS,
        body: JSON.stringify({ session_id: "sess-p1", environment: "local" })
      }
    );
    const ss1Body = await ss1.json<{ additionalContext: string }>();
    expect(ss1Body.additionalContext).toContain("memory_search");
    expect(ss1Body.additionalContext).toContain("memory_save");

    for (const targetFile of ["MEMORY.md", ".claude/memory/notes.md", "CLAUDE.md"]) {
      const pe = await exports.default.fetch(
        "http://example.com/hooks/policy-hook-proj/pre-edit",
        {
          method: "POST",
          headers: API_HEADERS,
          body: JSON.stringify({
            session_id: "sess-p1",
            tool_input: { file_path: targetFile }
          })
        }
      );
      const peBody = await pe.json<{
        allowed: boolean;
        advisory_notes: string[];
        additionalContext?: string;
      }>();
      expect(peBody.allowed).toBe(true);
      expect(peBody.additionalContext).toContain("memory_save");
    }

    // Disable both flags via config -> neither reminder should be injected
    await stub.configureProject({
      projectId: "policy-hook-proj",
      config: {
        projectId: "policy-hook-proj",
        defaultBranch: "main",
        lanes: [{ id: "app", paths: ["src/**"], testCommand: "pnpm test", mode: "parallel", invalidatesAllLanes: false }],
        hotAppendOnlyFiles: [],
        leaseTtlSeconds: 900,
        landingTokenTtlSeconds: 60,
        memoryPolicy: {
          managedRuleFiles: ["CLAUDE.md"],
          nudgeOnLocalMemoryWrite: false,
          autoInjectSessionRule: false
        }
      }
    });

    const ss2 = await exports.default.fetch(
      "http://example.com/hooks/policy-hook-proj/session-start",
      {
        method: "POST",
        headers: API_HEADERS,
        body: JSON.stringify({ session_id: "sess-p1", environment: "local" })
      }
    );
    const ss2Body = await ss2.json<{ additionalContext: string }>();
    expect(ss2Body.additionalContext).not.toContain("Ortak Hafıza Protokolü");

    const peOff = await exports.default.fetch(
      "http://example.com/hooks/policy-hook-proj/pre-edit",
      {
        method: "POST",
        headers: API_HEADERS,
        body: JSON.stringify({
          session_id: "sess-p1",
          tool_input: { file_path: "MEMORY.md" }
        })
      }
    );
    const peOffBody = await peOff.json<{ allowed: boolean; advisory_notes: string[] }>();
    expect(peOffBody.allowed).toBe(true);
    expect(peOffBody.advisory_notes).toHaveLength(0);
  });

  it("syncs code graph incrementally, computes 1-2 hop impact radius, triggers PreToolUse [ETKİ RADARI] and Memory Decay", async () => {
    const stub = env.PROJECT_BRAIN.getByName("graph-decay-proj");

    // Save a memory tied to src/auth.ts
    await stub.memorySave({
      projectId: "graph-decay-proj",
      category: "architecture",
      scope: "global",
      content: "Auth tokens are issued in src/auth.ts with 15m TTL",
      related_files: ["src/auth.ts"],
      created_by: "sess-1"
    });

    // Sync code graph: src/auth.ts -> table:users <- src/profile.ts -> src/ui.tsx
    // Known to the map before the change: a file it sees for the first time says nothing about the memory.
    await stub.syncCodeGraph({ projectId: "graph-decay-proj", nodes: [{ node_id: "file:src/auth.ts", node_type: "file", path_or_name: "src/auth.ts", content_hash: "hash_v0" }], edges: [] });
    const sync1 = await stub.syncCodeGraph({
      projectId: "graph-decay-proj",
      nodes: [
        {
          node_id: "file:src/auth.ts",
          node_type: "file",
          path_or_name: "src/auth.ts",
          content_hash: "hash_v1",
          summary: "exports(issueToken) | tables(users)",
          exports: ["issueToken"]
        },
        {
          node_id: "file:src/profile.ts",
          node_type: "file",
          path_or_name: "src/profile.ts",
          content_hash: "hash_p1",
          summary: "exports(loadProfile) | tables(users)",
          exports: ["loadProfile"]
        },
        {
          node_id: "file:src/ui.tsx",
          node_type: "file",
          path_or_name: "src/ui.tsx",
          content_hash: "hash_u1",
          summary: "exports(ProfileScreen)",
          exports: ["ProfileScreen"]
        },
        { node_id: "table:users", node_type: "table", path_or_name: "users" }
      ],
      edges: [
        { from_node: "file:src/auth.ts", to_node: "table:users", edge_type: "touches_table" },
        { from_node: "file:src/profile.ts", to_node: "table:users", edge_type: "touches_table" },
        { from_node: "file:src/ui.tsx", to_node: "file:src/profile.ts", edge_type: "imports" }
      ]
    });
    expect(sync1.upserted_nodes).toBe(4);
    expect(sync1.stale_memories_marked).toBe(1);

    // Re-syncing identical content_hash skips unchanged nodes
    const sync2 = await stub.syncCodeGraph({
      projectId: "graph-decay-proj",
      nodes: [
        {
          node_id: "file:src/auth.ts",
          node_type: "file",
          path_or_name: "src/auth.ts",
          content_hash: "hash_v1",
          summary: "exports(issueToken)"
        }
      ],
      edges: []
    });
    expect(sync2.skipped_unchanged).toBe(1);

    // Verify Memory Decay flag appears in memory_search
    const mems = await stub.memorySearch({
      projectId: "graph-decay-proj",
      query: "Auth tokens",
      limit: 5
    });
    expect(mems[0]?.staleness_status).toBe("stale_review_needed");
    expect(mems[0]?.stale_reason).toContain("src/auth.ts");

    // Verify 2-hop impact radius & code_map search
    const impact = await stub.getImpactRadius({
      projectId: "graph-decay-proj",
      file_path: "src/auth.ts",
      depth: 2
    });
    expect(impact.shared_tables).toContain("users");
    expect(impact.transitive_neighbors).toContain("src/profile.ts");

    const mapResults = await stub.searchCodeMap({
      projectId: "graph-decay-proj",
      query: "issueToken",
      limit: 5
    });
    expect(mapResults.some((r) => r.path_or_name === "src/auth.ts")).toBe(true);

    // PreToolUse injects [ETKİ RADARI] non-blockingly
    const pe = await exports.default.fetch("http://example.com/hooks/graph-decay-proj/pre-edit", {
      method: "POST",
      headers: API_HEADERS,
      body: JSON.stringify({
        session_id: "sess-radar",
        tool_input: { file_path: "src/auth.ts" }
      })
    });
    const peBody = await pe.json<{ allowed: boolean; additionalContext?: string }>();
    expect(peBody.allowed).toBe(true);
    expect(peBody.additionalContext).toContain("[ETKİ RADARI: src/auth.ts]");
    expect(peBody.additionalContext).toContain("users");
  });

  it("supports Fleet Immunity (dead-ends on 1-hop neighbors), ask_agent/reply_agent Q&A, and MCP _brain_alerts piggyback", async () => {
    const stub = env.PROJECT_BRAIN.getByName("fleet-comms-proj");

    await stub.registerSession({
      projectId: "fleet-comms-proj",
      session_id: "sess-a",
      environment: "local",
      task_id: "task-a"
    });
    await stub.registerSession({
      projectId: "fleet-comms-proj",
      session_id: "sess-b",
      environment: "cloud",
      task_id: "task-b"
    });

    // Link src/db.ts <-> src/service.ts in code graph
    await stub.syncCodeGraph({
      projectId: "fleet-comms-proj",
      nodes: [
        { node_id: "file:src/db.ts", node_type: "file", path_or_name: "src/db.ts", content_hash: "h1" },
        { node_id: "file:src/service.ts", node_type: "file", path_or_name: "src/service.ts", content_hash: "h2" }
      ],
      edges: [{ from_node: "file:src/service.ts", to_node: "file:src/db.ts", edge_type: "imports" }]
    });

    // Session A reports dead-end on src/db.ts
    await stub.reportDeadEnd({
      projectId: "fleet-comms-proj",
      task_id: "task-a",
      session_id: "sess-a",
      scope_paths: ["src/db.ts"],
      symptom: "SQLite busy lock",
      tried_approach: "Nested async transaction",
      why_failed: "DO SQLite requires synchronous statements without await between writes"
    });

    // Task A asks Task B a question
    const msg = await stub.askAgent({
      projectId: "fleet-comms-proj",
      from_task_id: "task-a",
      to_task_id: "task-b",
      question: "Should status enum include archived?",
      session_id: "sess-a"
    });
    expect(msg.status).toBe("open");

    // Session B edits 1-hop neighbor src/service.ts -> receives BOTH [BAĞIŞIKLIK UYARISI] and [GELEN SORU]!
    const peB = await exports.default.fetch("http://example.com/hooks/fleet-comms-proj/pre-edit", {
      method: "POST",
      headers: API_HEADERS,
      body: JSON.stringify({
        session_id: "sess-b",
        tool_input: { file_path: "src/service.ts" }
      })
    });
    const peBBody = await peB.json<{ additionalContext?: string }>();
    expect(peBBody.additionalContext).toContain("[BAĞIŞIKLIK UYARISI");
    expect(peBBody.additionalContext).toContain("SQLite busy lock");
    expect(peBBody.additionalContext).toContain("[GELEN SORU");
    expect(peBBody.additionalContext).toContain("Should status enum include archived?");

    // Session B replies -> Task A gets the answer via MCP piggyback `_brain_alerts` on its next MCP tool call!
    const rep = await stub.replyAgent({
      projectId: "fleet-comms-proj",
      message_id: msg.id,
      answer: "Yes, add 'archived' to status enum.",
      session_id: "sess-b"
    });
    expect(rep.ok).toBe(true);

    const mcpCall = await exports.default.fetch("http://example.com/mcp/fleet-comms-proj", {
      method: "POST",
      headers: {
        ...API_HEADERS,
        Accept: "application/json, text/event-stream",
        "X-Session-Id": "sess-a"
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "get_radar", arguments: {} }
      })
    });
    expect(mcpCall.status).toBe(200);
    const mcpText = await mcpCall.text();
    expect(mcpText).toContain("_brain_alerts");
    expect(mcpText).toContain("Yes, add 'archived' to status enum.");
  });

  it("supports override_reason escape hatch, two-tier self-evolution, and publish_skeleton", async () => {
    const stub = env.PROJECT_BRAIN.getByName("evo-proj");

    // 1. Escape hatch on breaking_contract pre-edit
    await stub.claimSymbols({
      projectId: "evo-proj",
      session_id: "sess-lock",
      file_path: "src/core.ts",
      symbol_name: "init",
      intent: "Breaking refactor",
      severity: "breaking_contract"
    });
    const overridden = await stub.checkPreEdit({
      projectId: "evo-proj",
      session_id: "sess-hotfix",
      file_path: "src/core.ts",
      override_reason: "Acil güvenlik hotfix'i — sess-lock ile koordine edildi"
    });
    expect(overridden.allowed).toBe(true);
    expect(overridden.overridden).toBe(true);

    // 2. Self-Evolution Tier 1 (dynamic_extensions) & Tier 2 (upgrade_proposals)
    await stub.registerExtension({
      projectId: "evo-proj",
      key: "playbook.db-migration",
      kind: "playbook",
      schema_or_body: "Always add rollback SQL in migration comments",
      created_by_task: "task-1"
    });
    // Agent-written playbooks wait for human review before other agents see them
    const pendingExts = await stub.queryExtensions({ projectId: "evo-proj", kind: "playbook" });
    expect(pendingExts).toHaveLength(0);
    await stub.reviewExtension({
      projectId: "evo-proj",
      key: "playbook.db-migration",
      review_status: "approved",
      body_sha256: await sha("Always add rollback SQL in migration comments")
    });
    const exts = await stub.queryExtensions({ projectId: "evo-proj", kind: "playbook" });
    expect(exts).toHaveLength(1);
    expect(exts[0]?.key).toBe("playbook.db-migration");
    expect(exts[0]?.review_status).toBe("approved");

    const prop = await stub.proposeBrainUpgrade({
      projectId: "evo-proj",
      title: "Add GraphQL schema parser to indexer",
      friction_evidence: "3 agents missed GraphQL type changes",
      proposed_change: "Parse .graphql files in packages/cli/src/indexer.ts",
      acceptance_criteria: "Unit test verifies .graphql nodes and edges"
    });
    expect(prop.status).toBe("proposed");

    // 3. Publish Skeleton marks contract skeleton_landed = 1
    await stub.registerSession({ projectId: "evo-proj", session_id: "sess-fe", environment: "local", task_id: "task-orders-fe" });
    await stub.publishContract({
      projectId: "evo-proj",
      contract_id: "api.orders.v1",
      owner_task_id: "task-orders-be",
      spec_json: '{"createOrder":"Order"}'
    });
    await stub.subscribeContract({
      projectId: "evo-proj",
      contract_id: "api.orders.v1",
      task_id: "task-orders-fe"
    });
    const skel = await stub.markContractSkeletonLanded({
      projectId: "evo-proj",
      contract_id: "api.orders.v1",
      skeleton_sha: "sha_skel_1234",
      files: ["packages/shared/src/orders.ts"]
    });
    expect(skel.ok).toBe(true);
    if (skel.ok) {
      expect(skel.contract.skeleton_landed).toBe(1);
      expect(skel.notified_tasks).toEqual(["task-orders-fe"]);
    }
    // "notified" means the subscriber's session is shown it, not only that it is on the radar.
    const got = await runInDurableObject(stub, async (_i: ProjectBrainDO, state) => peekEvents(state.storage.sql, "sess-fe", ["task-orders-fe"]));
    expect(got.map((e) => e.event_type)).toContain("SKELETON_LANDED");
  });

  it("supports claude_routine wake target registration, graceful missing-token skip, and wait_for_wake MCP tool", async () => {
    const stub = env.PROJECT_BRAIN.getByName("routine-proj");
    await stub.registerSession({
      projectId: "routine-proj",
      session_id: "sess-cloud-b",
      agent_name: "claude-cloud",
      environment: "cloud",
      task_id: "task-cloud-b"
    });

    const target = await stub.registerWakeTarget({
      projectId: "routine-proj",
      target_id: "routine-b",
      task_id: "task-cloud-b",
      kind: "claude_routine",
      endpoint_url: "https://api.anthropic.com/v1/claude_code/routines/trig_test123/fire",
      secret_header_env: "CLAUDE_ROUTINE_UNSET_SECRET",
      events: ["DEPENDENCY_READY", "AGENT_QUESTION"]
    });
    expect(target.kind).toBe("claude_routine");
    expect(target.secret_header_env).toBe("CLAUDE_ROUTINE_UNSET_SECRET");

    // Dispatch wake when secret is not configured -> skips gracefully and records CLAUDE_ROUTINE_SKIPPED
    const wakeRes = await stub.dispatchWake({
      projectId: "routine-proj",
      event_type: "DEPENDENCY_READY",
      task_id: "task-cloud-b",
      summary: "Dependency landed"
    });
    expect(wakeRes.routines_fired).toBe(0);
    const snap = await stub.getDashboardSnapshot();
    expect(snap.events.some((e) => e.summary.includes("CLAUDE_ROUTINE_SKIPPED"))).toBe(true);

    // Queue an incoming question for task-cloud-b and verify wait_for_wake returns immediately with woke=true
    await stub.askAgent({
      projectId: "routine-proj",
      from_task_id: "task-a",
      to_task_id: "task-cloud-b",
      question: "Schema ready?"
    });

    const mcpRes = await exports.default.fetch("http://example.com/mcp/routine-proj", {
      method: "POST",
      headers: {
        Authorization: "Bearer test-brain-secret-key",
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "X-Session-Id": "sess-cloud-b"
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 99,
        method: "tools/call",
        params: {
          name: "wait_for_wake",
          arguments: { task_id: "task-cloud-b", session_id: "sess-cloud-b", timeout_sec: 2 }
        }
      })
    });
    expect(mcpRes.status).toBe(200);
    const mcpBody = await mcpRes.text();
    expect(mcpBody).toContain("woke");
    expect(mcpBody).toContain("Schema ready?");
  });
});
