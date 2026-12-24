import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { formatChannelNotification, handleChannelRpcMessage } from "./channel.js";
import { detectProjectLanes, inferProjectSlug } from "./detect.js";
import { scanProjectCodeGraph } from "./indexer.js";
import { ExistingConfigError, isAgentBrainHook, mergeClaudeSettings, mergeMcpJson } from "./claude-config.js";
import {
  getGlobalConfigPath,
  readGlobalProfile,
  upsertShellEnvExport,
  writeGlobalProfile
} from "./profile.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI_BIN = path.resolve(__dirname, "index.js");

function makeTmpDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function runCliAsync(
  args: string[],
  options: { cwd: string; env: NodeJS.ProcessEnv }
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI_BIN, ...args], {
      cwd: options.cwd,
      env: options.env,
      stdio: ["ignore", "pipe", "pipe"]
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += String(chunk);
    });
    child.stderr.on("data", (chunk) => {
      stderr += String(chunk);
    });
    child.on("error", reject);
    child.on("close", (code) => resolve({ status: code, stdout, stderr }));
  });
}

describe("Trunkmates CLI — Global Profile, Lane Detection, Zero-Flag Init & Doctor", () => {
  it("stores ONLY defaultWorkerUrl in ~/.agent-brain/config.json and updates shell rc idempotently", () => {
    const fakeHome = makeTmpDir("ab-home-");
    try {
      const { path: cfgPath } = writeGlobalProfile(
        "https://agent-brain-worker.demo.workers.dev/",
        fakeHome
      );
      assert.equal(cfgPath, getGlobalConfigPath(fakeHome));

      const raw = fs.readFileSync(cfgPath, "utf8");
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      assert.equal(parsed.defaultWorkerUrl, "https://agent-brain-worker.demo.workers.dev");
      assert.equal("BRAIN_API_KEY" in parsed, false);
      assert.equal("apiKey" in parsed, false);

      const loaded = readGlobalProfile(fakeHome);
      assert.equal(loaded?.defaultWorkerUrl, "https://agent-brain-worker.demo.workers.dev");

      const rc1 = upsertShellEnvExport("# existing\nexport FOO=1\n", "abk_test_key_123");
      assert.ok(rc1.includes("export FOO=1"));
      assert.ok(rc1.includes('export BRAIN_API_KEY="abk_test_key_123"'));

      const rc2 = upsertShellEnvExport(rc1, "abk_test_key_456");
      assert.ok(rc2.includes('export BRAIN_API_KEY="abk_test_key_456"'));
      assert.ok(!rc2.includes("abk_test_key_123"));
      assert.equal(upsertShellEnvExport(rc2, "abk_test_key_456"), rc2);
    } finally {
      fs.rmSync(fakeHome, { recursive: true, force: true });
    }
  });

  it("infers project slug from package.json name or directory basename", () => {
    const dir1 = makeTmpDir("ab-slug-1-");
    const dir2 = makeTmpDir("ab-slug-2-");
    try {
      fs.writeFileSync(path.join(dir1, "package.json"), JSON.stringify({ name: "@acme/My Super App" }));
      assert.equal(inferProjectSlug(dir1), "my-super-app");

      assert.equal(inferProjectSlug(dir2), path.basename(dir2).toLowerCase());
    } finally {
      fs.rmSync(dir1, { recursive: true, force: true });
      fs.rmSync(dir2, { recursive: true, force: true });
    }
  });

  it("detects Expo/mobile, Web, Supabase functions/migrations, Prisma, and shared lanes automatically", () => {
    const monoDir = makeTmpDir("ab-mono-");
    const prismaDir = makeTmpDir("ab-prisma-");
    try {
      fs.mkdirSync(path.join(monoDir, "apps", "mobile"), { recursive: true });
      fs.mkdirSync(path.join(monoDir, "apps", "web"), { recursive: true });
      fs.mkdirSync(path.join(monoDir, "supabase", "functions"), { recursive: true });
      fs.mkdirSync(path.join(monoDir, "supabase", "migrations"), { recursive: true });
      fs.mkdirSync(path.join(monoDir, "packages", "shared"), { recursive: true });
      fs.writeFileSync(path.join(monoDir, "pnpm-lock.yaml"), "");

      const monoLanes = detectProjectLanes(monoDir);
      assert.deepEqual(
        monoLanes.map((l) => `${l.id}:${l.mode}`),
        ["mobile:parallel", "web:parallel", "functions:parallel-per-subdir", "core:serial"]
      );
      const coreLane = monoLanes.find((l) => l.id === "core")!;
      assert.equal(coreLane.invalidatesAllLanes, true);
      assert.ok(coreLane.paths.includes("supabase/migrations/**"));
      assert.ok(coreLane.paths.includes("packages/shared/**"));

      fs.mkdirSync(path.join(prismaDir, "prisma", "migrations"), { recursive: true });
      fs.writeFileSync(path.join(prismaDir, "vite.config.ts"), "");
      const prismaLanes = detectProjectLanes(prismaDir);
      assert.deepEqual(
        prismaLanes.map((l) => l.id),
        ["web", "core"]
      );
      assert.ok(prismaLanes.find((l) => l.id === "core")!.paths.includes("prisma/**"));
    } finally {
      fs.rmSync(monoDir, { recursive: true, force: true });
      fs.rmSync(prismaDir, { recursive: true, force: true });
    }
  });

  it("runs zero-flag init using global profile URL, auto-detects lanes, prints Allowed Domain, and passes doctor", async () => {
    const fakeHome = makeTmpDir("ab-e2e-home-");
    const repoDir = makeTmpDir("ab-e2e-repo-");

    // Start lightweight mock Trunkmates Worker server
    const registeredWakeTargets: Array<Record<string, unknown>> = [];
    const server = http.createServer((req, res) => {
      res.setHeader("Content-Type", "application/json");
      if (req.url === "/health") {
        res.end(JSON.stringify({ ok: true, service: "agent-brain-worker", version: "1.0.0" }));
        return;
      }
      if (req.headers.authorization !== "Bearer abk_mock_valid_token") {
        res.statusCode = 401;
        res.end(JSON.stringify({ ok: false, error: "Unauthorized" }));
        return;
      }
      if (req.method === "PUT" && req.url?.endsWith("/config")) {
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      if (req.method === "POST" && req.url?.endsWith("/wake/targets")) {
        let body = "";
        req.on("data", (c) => (body += c));
        req.on("end", () => {
          const parsed = JSON.parse(body) as Record<string, unknown>;
          registeredWakeTargets.push(parsed);
          res.end(
            JSON.stringify({
              target_id: parsed.target_id ?? "default_claude_routine",
              kind: parsed.kind,
              endpoint_url: parsed.endpoint_url,
              active: 1,
              created_at: Date.now()
            })
          );
        });
        return;
      }
      if (req.method === "GET" && req.url?.endsWith("/radar")) {
        res.end(
          JSON.stringify({
            project_id: "demo-cli-app",
            latest_main_sha: null,
            active_sessions: [],
            active_claims: [],
            recent_events: [],
            landing_queue: [],
            generated_at: Date.now()
          })
        );
        return;
      }
      res.statusCode = 404;
      res.end(JSON.stringify({ ok: false, error: "Not found" }));
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;
    const mockUrl = `http://127.0.0.1:${port}`;

    try {
      // Write global profile in fake home (including optional defaultClaudeRoutineUrl)
      const routineUrl = "https://api.anthropic.com/v1/claude_code/routines/trig_auto/fire";
      writeGlobalProfile(mockUrl, fakeHome, { defaultClaudeRoutineUrl: routineUrl });

      // Prepare sample repo
      fs.writeFileSync(path.join(repoDir, "package.json"), JSON.stringify({ name: "@org/demo-cli-app" }));
      fs.mkdirSync(path.join(repoDir, "apps", "web"), { recursive: true });
      fs.mkdirSync(path.join(repoDir, "supabase", "functions"), { recursive: true });

      // Mevcut Claude ayarları: init bunları SİLMEMELİ
      fs.writeFileSync(
        path.join(repoDir, ".mcp.json"),
        JSON.stringify({ mcpServers: { supabase: { type: "http", url: "https://mcp.supabase.test/mcp" } } })
      );
      fs.mkdirSync(path.join(repoDir, ".claude"), { recursive: true });
      fs.writeFileSync(
        path.join(repoDir, ".claude", "settings.json"),
        JSON.stringify({
          enabledPlugins: { "superpowers@claude-plugins-official": true },
          permissions: { deny: ["Bash(git push --force:*)"] },
          hooks: {
            SessionStart: [{ matcher: "startup", hooks: [{ type: "command", command: "node mevcut-kanca.mjs" }] }],
            UserPromptSubmit: [{ hooks: [{ type: "command", command: "node wiki-oneri.mjs" }] }]
          }
        })
      );

      const env = {
        ...process.env,
        HOME: fakeHome,
        USERPROFILE: fakeHome,
        BRAIN_API_KEY: "abk_mock_valid_token",
        AGENT_BRAIN_URL: ""
      };
      delete (env as Record<string, string | undefined>).AGENT_BRAIN_URL;

      // 1. Zero-flag `trunkmates init --yes --skip-migrate`
      const initRes = await runCliAsync(["init", "--yes", "--skip-migrate"], {
        cwd: repoDir,
        env
      });
      assert.equal(initRes.status, 0, initRes.stderr || initRes.stdout);
      assert.ok(initRes.stdout.includes("Claude Code Cloud Allowed Domain: 127.0.0.1"));
      assert.equal(registeredWakeTargets.length, 1);
      assert.equal(registeredWakeTargets[0]?.kind, "claude_routine");
      assert.equal(registeredWakeTargets[0]?.endpoint_url, routineUrl);
      assert.equal(registeredWakeTargets[0]?.secret_header_env, "CLAUDE_ROUTINE_TOKEN");

      const generatedCfg = JSON.parse(
        fs.readFileSync(path.join(repoDir, ".agent-brain.json"), "utf8")
      ) as { projectId: string; workerUrl: string; lanes: Array<{ id: string }> };
      assert.equal(generatedCfg.projectId, "demo-cli-app");
      assert.equal(generatedCfg.workerUrl, mockUrl);
      assert.deepEqual(
        generatedCfg.lanes.map((l) => l.id),
        ["web", "functions", "core"]
      );
      assert.ok(fs.existsSync(path.join(repoDir, "CLAUDE.md")));

      const readSettings = () =>
        JSON.parse(fs.readFileSync(path.join(repoDir, ".claude", "settings.json"), "utf8")) as {
          enabledPlugins: Record<string, boolean>;
          permissions: { deny: string[] };
          hooks: Record<string, Array<{ hooks: Array<{ type: string; url?: string; command?: string; args?: string[]; timeout?: number }> }>>;
        };
      const mcpAfter = JSON.parse(fs.readFileSync(path.join(repoDir, ".mcp.json"), "utf8")) as {
        mcpServers: Record<string, { url: string }>;
      };
      assert.equal(mcpAfter.mcpServers.supabase?.url, "https://mcp.supabase.test/mcp");
      assert.equal(mcpAfter.mcpServers["agent-brain"]?.url, `${mockUrl}/mcp/demo-cli-app`);
      const settingsAfter = readSettings();
      assert.equal(settingsAfter.enabledPlugins["superpowers@claude-plugins-official"], true);
      assert.deepEqual(settingsAfter.permissions.deny, ["Bash(git push --force:*)"]);
      assert.equal(settingsAfter.hooks.UserPromptSubmit?.[0]?.hooks[0]?.command, "node wiki-oneri.mjs");
      const sessionStartHooks = settingsAfter.hooks.SessionStart!.flatMap((g) => g.hooks);
      assert.ok(sessionStartHooks.some((h) => h.command === "node mevcut-kanca.mjs"));
      // SessionStart accepts only command/mcp_tool hooks (https://code.claude.com/docs/en/hooks#sessionstart)
      const isOurs = (h: { args?: string[] }) => (h.args ?? []).some((a) => a.endsWith(".claude/hooks/agent-brain-hook.mjs"));
      assert.equal(sessionStartHooks.filter((h) => h.type === "command" && isOurs(h) && h.args?.[1] === "session-start").length, 1);
      assert.ok(fs.existsSync(path.join(repoDir, ".claude", "hooks", "agent-brain-hook.mjs")));

      // init ikinci kez: Trunkmates kancaları çoğalmaz, kullanıcı kancaları kalır
      const initAgain = await runCliAsync(["init", "--yes", "--skip-migrate"], { cwd: repoDir, env });
      assert.equal(initAgain.status, 0, initAgain.stderr || initAgain.stdout);
      const settingsAgain = readSettings();
      for (const [event, count] of [["SessionStart", 1], ["PreToolUse", 4], ["PostToolUse", 3], ["Stop", 1], ["SessionEnd", 1]] as const) {
        const hooksOfEvent = settingsAgain.hooks[event]!.flatMap((g) => g.hooks);
        assert.equal(hooksOfEvent.filter((h) => isOurs(h)).length, count, `${event} kancası çoğaldı`);
        assert.equal(hooksOfEvent.filter((h) => h.type === "http").length, 0, `${event}: eski HTTP kancası kaldı`);
        assert.ok(hooksOfEvent.filter((h) => isOurs(h)).every((h) => typeof h.timeout === "number"));
      }
      assert.ok(settingsAgain.hooks.SessionStart!.flatMap((g) => g.hooks).some((h) => h.command === "node mevcut-kanca.mjs"));
      // Uyandırıcı (Stop + asyncRewake): betik yazılır, kanca tektir ve ikinci init'te çoğalmaz
      assert.ok(fs.existsSync(path.join(repoDir, ".claude", "hooks", "agent-brain-wake.mjs")));
      const wakers = settingsAgain.hooks.Stop!.flatMap((g) => g.hooks).filter((h) => (h as { asyncRewake?: boolean }).asyncRewake === true);
      assert.equal(wakers.length, 1, "uyandırıcı kancası çoğaldı ya da yok");
      assert.deepEqual((wakers[0] as { args?: string[] }).args, ["${CLAUDE_PROJECT_DIR}/.claude/hooks/agent-brain-wake.mjs"]);

      // 2. `trunkmates doctor` passes all critical checks
      const docOk = await runCliAsync(["doctor"], {
        cwd: repoDir,
        env
      });
      assert.equal(docOk.status, 0, docOk.stderr || docOk.stdout);
      assert.ok(docOk.stdout.includes("[PASS]"));
      assert.ok(docOk.stdout.includes("Claude Routine"));
      assert.match(docOk.stdout, /\[PASS\][^\n]*Uyandırıcı: SessionStart \+ Stop, asyncRewake kurulu/);

      // uyandırıcı kancası elle silinirse doctor uyarır (kritik değil: çıkış 0), init geri getirir
      const settingsFile = path.join(repoDir, ".claude", "settings.json");
      const withoutWaker = JSON.parse(fs.readFileSync(settingsFile, "utf8")) as { hooks: Record<string, Array<{ hooks: Array<Record<string, unknown>> }>> };
      withoutWaker.hooks.Stop = withoutWaker.hooks.Stop!.map((g) => ({ ...g, hooks: g.hooks.filter((h) => h.asyncRewake !== true) })).filter((g) => g.hooks.length > 0);
      fs.writeFileSync(settingsFile, JSON.stringify(withoutWaker));
      const docNoWaker = await runCliAsync(["doctor"], { cwd: repoDir, env });
      assert.equal(docNoWaker.status, 0, docNoWaker.stderr || docNoWaker.stdout);
      assert.match(docNoWaker.stdout, /\[WARN\][^\n]*Uyandırıcı: Stop kancasında asyncRewake uyandırıcısı yok/);
      const initThird = await runCliAsync(["init", "--yes", "--skip-migrate"], { cwd: repoDir, env });
      assert.equal(initThird.status, 0, initThird.stderr || initThird.stdout);
      assert.equal(readSettings().hooks.Stop!.flatMap((g) => g.hooks).filter((h) => (h as { asyncRewake?: boolean }).asyncRewake === true).length, 1);

      // 3. `trunkmates doctor` fails with exit 1 when BRAIN_API_KEY is missing
      const envNoKey = { ...env };
      delete (envNoKey as Record<string, string | undefined>).BRAIN_API_KEY;
      const docFail = await runCliAsync(["doctor"], {
        cwd: repoDir,
        env: envNoKey
      });
      assert.equal(docFail.status, 1);
      assert.ok(docFail.stdout.includes("[FAIL]"));
    } finally {
      server.closeAllConnections();
      server.close();
      fs.rmSync(fakeHome, { recursive: true, force: true });
      fs.rmSync(repoDir, { recursive: true, force: true });
    }
  });

  it("scans TS/SQL files incrementally for imports, exports, Supabase tables, endpoints, flows, and deletions", () => {
    const dir = makeTmpDir("ab-idx-");
    try {
      fs.mkdirSync(path.join(dir, "src"), { recursive: true });
      fs.mkdirSync(path.join(dir, "supabase", "migrations"), { recursive: true });

      fs.writeFileSync(
        path.join(dir, "src", "types.ts"),
        "export interface User { id: string; }\nexport const ROLE = 'member';\n"
      );
      fs.writeFileSync(
        path.join(dir, "src", "auth.ts"),
        `import { User } from "./types.js";
export async function getUser(supabase: any): Promise<User> {
  await supabase.functions.invoke("verify-session");
  return supabase.from("users").select("*");
}
`
      );
      fs.writeFileSync(
        path.join(dir, "supabase", "migrations", "001.sql"),
        "CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY);\n"
      );

      const scan1 = scanProjectCodeGraph({
        cwd: dir,
        config: {
          projectId: "idx-test",
          defaultBranch: "main",
          lanes: [{ id: "app", paths: ["src/**"], testCommand: "pnpm test", mode: "parallel", invalidatesAllLanes: false }],
          hotAppendOnlyFiles: [],
          leaseTtlSeconds: 900,
          landingTokenTtlSeconds: 60,
          memoryPolicy: {
            managedRuleFiles: ["CLAUDE.md"],
            nudgeOnLocalMemoryWrite: true,
            autoInjectSessionRule: true,
            sessionTasks: true
          },
          flows: [{ id: "auth-flow", paths: ["src/auth.ts"] }],
          requiredEnv: []
        },
        full: true
      });

      assert.equal(scan1.changed_files, 3);
      assert.ok(scan1.nodes.some((n) => n.node_id === "table:users"));
      assert.ok(scan1.nodes.some((n) => n.node_id === "endpoint:functions/verify-session"));
      assert.ok(scan1.nodes.some((n) => n.node_id === "flow:auth-flow"));
      assert.ok(
        scan1.edges.some(
          (e) =>
            e.from_node === "file:src/auth.ts" &&
            e.to_node === "file:src/types.ts" &&
            e.edge_type === "imports"
        )
      );

      // Incremental scan with unchanged files -> 0 changed files
      const scan2 = scanProjectCodeGraph({
        cwd: dir,
        config: null,
        full: false,
        previousCache: scan1.next_cache
      });
      assert.equal(scan2.changed_files, 0);
      assert.equal(scan2.deleted_paths.length, 0);

      // Delete src/types.ts -> incremental scan reports deleted_paths
      fs.rmSync(path.join(dir, "src", "types.ts"));
      const scan3 = scanProjectCodeGraph({
        cwd: dir,
        config: null,
        full: false,
        previousCache: scan2.next_cache
      });
      assert.deepEqual(scan3.deleted_paths, ["src/types.ts"]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("handles Claude Code Channels MCP handshake and formats WAKE/EVENT notifications", () => {
    const initRaw = handleChannelRpcMessage(
      JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} })
    );
    assert.ok(initRaw);
    const initObj = JSON.parse(initRaw) as {
      result: { capabilities: { experimental: Record<string, unknown> } };
    };
    assert.ok("claude/channel" in initObj.result.capabilities.experimental);

    const wakeNotif = formatChannelNotification(
      {
        type: "WAKE",
        data: {
          event_type: "DEPENDENCY_READY",
          task_id: "task-fe",
          summary: "Backend landed"
        }
      },
      { projectId: "demo", taskFilter: "task-fe" }
    );
    assert.ok(wakeNotif);
    assert.equal(wakeNotif.method, "notifications/claude/channel");
    assert.equal(wakeNotif.params.meta.event_type, "DEPENDENCY_READY");
    assert.match(wakeNotif.params.content, /Backend landed/);

    // Different task filtered out
    const filtered = formatChannelNotification(
      {
        type: "WAKE",
        data: { event_type: "DEPENDENCY_READY", task_id: "other-task", summary: "Ignored" }
      },
      { projectId: "demo", taskFilter: "task-fe" }
    );
    assert.equal(filtered, null);
  });
});

describe("trunkmates init — mevcut Claude ayarlarını korur", () => {
  const ourHook = (event: string, url = "https://brain.test") => ({
    type: "http",
    url: `${url}/hooks/demo/${event}`,
    headers: { Authorization: "Bearer ${BRAIN_API_KEY}" },
    allowedEnvVars: ["BRAIN_API_KEY"]
  });

  it("mergeMcpJson diğer sunucuları ve üst düzey alanları korur, agent-brain girdisini günceller", () => {
    const merged = mergeMcpJson(
      { mcpServers: { a: { url: "x" }, "agent-brain": { url: "eski" } }, baska: 1 },
      { type: "http", url: "yeni" }
    ) as { mcpServers: Record<string, { url: string }>; baska: number };
    assert.equal(merged.mcpServers.a?.url, "x");
    assert.equal(merged.mcpServers["agent-brain"]?.url, "yeni");
    assert.equal(merged.baska, 1);
    assert.deepEqual(Object.keys(mergeMcpJson(null, { url: "y" }).mcpServers as object), ["agent-brain"]);
  });

  it("mergeClaudeSettings boş HTTP izin listesi yazmaz; var olan boş listeyi (hepsini engelle) yalnız istenince kaldırır", () => {
    const ours = { hooks: { Stop: [{ hooks: [{ type: "command", command: "node" }] }] } };
    const fresh = mergeClaudeSettings({ model: "x" }, ours);
    assert.ok(!("allowedHttpHookUrls" in fresh) && !("httpHookAllowedEnvVars" in fresh));
    const blocked = { allowedHttpHookUrls: [], httpHookAllowedEnvVars: [] };
    assert.deepEqual(mergeClaudeSettings(blocked, ours).allowedHttpHookUrls, []);
    const healed = mergeClaudeSettings(blocked, ours, { openHttpHooks: true });
    assert.ok(!("allowedHttpHookUrls" in healed) && !("httpHookAllowedEnvVars" in healed));
    // a list the user filled, or emptied on its own, is theirs
    assert.deepEqual(mergeClaudeSettings({ allowedHttpHookUrls: [], httpHookAllowedEnvVars: ["A"] }, ours, { openHttpHooks: true }).allowedHttpHookUrls, []);
  });

  it("mergeClaudeSettings eski Trunkmates kancasını (başka URL'de olsa da) değiştirir, karışık gruptaki kullanıcı kancasını bırakır", () => {
    const merged = mergeClaudeSettings(
      {
        allowedHttpHookUrls: ["https://baska.test/*"],
        hooks: {
          SessionStart: [
            { hooks: [{ type: "command", command: "kendi" }, ourHook("session-start", "https://eski.test")] }
          ],
          Stop: [{ hooks: [ourHook("stop", "https://eski.test")] }]
        }
      },
      {
        allowedHttpHookUrls: ["https://brain.test/hooks/*"],
        httpHookAllowedEnvVars: ["BRAIN_API_KEY"],
        hooks: {
          SessionStart: [{ hooks: [ourHook("session-start")] }],
          Stop: [{ hooks: [ourHook("stop")] }]
        }
      }
    ) as {
      allowedHttpHookUrls: string[];
      hooks: Record<string, Array<{ hooks: Array<{ type: string; url?: string; command?: string }> }>>;
    };
    assert.deepEqual(merged.allowedHttpHookUrls, ["https://baska.test/*", "https://brain.test/hooks/*"]);
    assert.equal(merged.hooks.SessionStart!.length, 2);
    assert.deepEqual(merged.hooks.SessionStart![0]!.hooks, [{ type: "command", command: "kendi" }]);
    assert.equal(merged.hooks.SessionStart![1]!.hooks[0]!.url, "https://brain.test/hooks/demo/session-start");
    assert.equal(merged.hooks.Stop!.length, 1);
    assert.equal(merged.hooks.Stop![0]!.hooks[0]!.url, "https://brain.test/hooks/demo/stop");
  });

  it("yalnız Trunkmates'in kendi HTTP kancalarını tanır", () => {
    assert.equal(isAgentBrainHook(ourHook("pre-edit")), true);
    assert.equal(isAgentBrainHook({ type: "command", command: "x /hooks/a/stop" }), false);
    assert.equal(isAgentBrainHook({ type: "http", url: "https://baska.test/hooks/a/stop" }), false);
    assert.equal(isAgentBrainHook({ type: "http", url: "https://brain.test/webhook", headers: { Authorization: "Bearer ${BRAIN_API_KEY}" } }), false);
  });

  it("bozuk settings.json varsa init hiçbir dosyaya yazmadan durur", async () => {
    const fakeHome = makeTmpDir("ab-bozuk-home-");
    const repoDir = makeTmpDir("ab-bozuk-repo-");
    try {
      fs.writeFileSync(path.join(repoDir, "package.json"), JSON.stringify({ name: "bozuk" }));
      fs.mkdirSync(path.join(repoDir, ".claude"));
      const bozuk = '{ "hooks": { "SessionStart": [ ';
      fs.writeFileSync(path.join(repoDir, ".claude", "settings.json"), bozuk);
      const env = { ...process.env, HOME: fakeHome, USERPROFILE: fakeHome };
      delete (env as Record<string, string | undefined>).BRAIN_API_KEY;
      const res = await runCliAsync(["init", "--yes", "--skip-migrate", "--url", "https://brain.test"], { cwd: repoDir, env });
      assert.notEqual(res.status, 0);
      assert.ok((res.stderr + res.stdout).includes("üzerine yazılmadı"), res.stderr + res.stdout);
      assert.equal(fs.readFileSync(path.join(repoDir, ".claude", "settings.json"), "utf8"), bozuk);
      assert.equal(fs.existsSync(path.join(repoDir, ".mcp.json")), false);
      assert.equal(fs.existsSync(path.join(repoDir, ".agent-brain.json")), false);
      assert.ok(new ExistingConfigError("x", "y").message.includes("x"));
    } finally {
      fs.rmSync(fakeHome, { recursive: true, force: true });
      fs.rmSync(repoDir, { recursive: true, force: true });
    }
  });
});
