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

describe("AgentBrain CLI — Global Profile, Lane Detection, Zero-Flag Init & Doctor", () => {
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

    // Start lightweight mock AgentBrain Worker server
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

      const env = {
        ...process.env,
        HOME: fakeHome,
        USERPROFILE: fakeHome,
        BRAIN_API_KEY: "abk_mock_valid_token",
        AGENT_BRAIN_URL: ""
      };
      delete (env as Record<string, string | undefined>).AGENT_BRAIN_URL;

      // 1. Zero-flag `agent-brain init --yes --skip-migrate`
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

      // 2. `agent-brain doctor` passes all critical checks
      const docOk = await runCliAsync(["doctor"], {
        cwd: repoDir,
        env
      });
      assert.equal(docOk.status, 0, docOk.stderr || docOk.stdout);
      assert.ok(docOk.stdout.includes("[PASS]"));
      assert.ok(docOk.stdout.includes("Claude Routine"));

      // 3. `agent-brain doctor` fails with exit 1 when BRAIN_API_KEY is missing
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
            autoInjectSessionRule: true
          },
          flows: [{ id: "auth-flow", paths: ["src/auth.ts"] }]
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
