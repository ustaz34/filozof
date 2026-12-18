#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline/promises";
import {
  type AgentBrainConfig,
  AgentBrainConfigSchema,
  DEFAULT_AGENT_BRAIN_RULES_BODY,
  type HandoffPhase,
  type HandoffSnapshot,
  type MemoryMigrationCandidate,
  classifyChangedFiles,
  parseMemoryCandidatesFromMarkdown,
  upsertManagedRuleBlock
} from "@agent-brain/shared";
import { runClaudeChannelBridge } from "./channel.js";
import { AgentBrainApiError, BrainClient } from "./client.js";
import { attemptLanding, deriveTaskIdFromBranch } from "./land.js";
import { checkLaneCommands, detectProjectLanes, detectTypecheckCommand, findOnPath, inferProjectSlug } from "./detect.js";
import { ORTAK_BEYIN_DOMAIN_DIR, detectProjectFlows } from "./flows-detect.js";
import {
  applySentChunk,
  buildGraphSyncChunks,
  GRAPH_SYNC_TIMEOUT_MS,
  GraphSyncError,
  type GraphSyncTotals,
  type IndexCacheEntry,
  initialProgressCache,
  isIndexable,
  scanProjectCodeGraph,
  sendGraphSyncChunks
} from "./indexer.js";
import {
  claudeConfigRoots,
  claudeProjectMemoryDirs,
  collectMarkdownFiles,
  encodeClaudeProjectDir,
  mergeAgentBrainConfig,
  isAgentBrainHook,
  mergeClaudeSettings,
  mergeMcpJson,
  prepareMemoryMarkdown,
  readExistingJsonObject
} from "./claude-config.js";
import { fetchHandoffPatch } from "./handoff-patch.js";
import { AGENT_BRAIN_HOOK_SCRIPT, HOOK_SCRIPT_REL_PATH, agentBrainHooksConfig } from "./hook-script.js";
import { AGENT_BRAIN_WAKE_SCRIPT, WAKE_SCRIPT_REL_PATH } from "./wake-script.js";
import {
  type BeyinTaskCandidate,
  defaultBeyinDir,
  readBeyinCandidates,
  readBeyinTasks,
  resolveBeyinDbPath
} from "./beyin-import.js";
import {
  GitCommandError,
  WipCommitError,
  applyPatchText,
  buildIsolatedCommit,
  captureHandoffPatch,
  commitAndPushWipBranch,
  createTaskWorktree,
  ensureLocalStateGitignored,
  getBaseMainSha,
  getChangedFilesAgainstBase,
  getCurrentBranch,
  isLocalStateGitignored,
  getOriginMainSha,
  hasOriginRemote,
  rebaseOrAbort,
  runGit,
  runShellCommand,
  tryRunGit,
  wipBranchName
} from "./git.js";
import { judgeFailedLane, removeStaleReport } from "./baseline.js";
import {
  getGlobalConfigPath,
  getKeyEnvFilePath,
  persistBrainApiKeyToOsEnv,
  readGlobalProfile,
  readLocalCredentialsHint,
  writeGlobalProfile
} from "./profile.js";
import { bilinmeyenBayraklar, bilinmeyenBayrakMesaji, yardimIstendi } from "./flags.js";

const DEFAULT_WORKER_URL = "https://agent-brain-worker.<your-subdomain>.workers.dev";

/** Directory the user ran the command in (user-supplied relative paths resolve against it). */
let invocationCwd = process.cwd();

function parseArgs(argv: string[]): {
  command: string;
  positionals: string[];
  flags: Record<string, string | boolean>;
} {
  const command = argv[0] ?? "help";
  const positionals: string[] = [];
  const flags: Record<string, string | boolean> = {};

  for (let i = 1; i < argv.length; i++) {
    const token = argv[i]!;
    if (token.startsWith("--")) {
      const eqIdx = token.indexOf("=");
      if (eqIdx > 2) {
        flags[token.slice(2, eqIdx)] = token.slice(eqIdx + 1);
      } else {
        const key = token.slice(2);
        const next = argv[i + 1];
        if (next && !next.startsWith("--")) {
          flags[key] = next;
          i++;
        } else {
          flags[key] = true;
        }
      }
    } else {
      positionals.push(token);
    }
  }

  return { command, positionals, flags };
}

function loadProjectConfig(cwd: string = process.cwd()): AgentBrainConfig {
  const configPath = path.join(cwd, ".agent-brain.json");
  if (!fs.existsSync(configPath)) {
    throw new Error(
      `.agent-brain.json bulunamadı (${configPath}). Önce 'agent-brain init' çalıştırın.`
    );
  }
  const rawText = fs.readFileSync(configPath, "utf8").replace(/^\uFEFF/, "");
  const raw = JSON.parse(rawText) as unknown;
  return AgentBrainConfigSchema.parse(raw);
}

function createClientFromEnv(
  config: AgentBrainConfig,
  flags: Record<string, string | boolean>
): BrainClient {
  const globalProfile = readGlobalProfile();
  const baseUrl =
    (typeof flags.url === "string" ? flags.url : undefined) ??
    process.env.AGENT_BRAIN_URL ??
    config.workerUrl ??
    globalProfile?.defaultWorkerUrl ??
    DEFAULT_WORKER_URL;

  const apiKey =
    (typeof flags["api-key"] === "string" ? flags["api-key"] : undefined) ??
    process.env.BRAIN_API_KEY ??
    "";

  if (!apiKey) {
    throw new Error(
      "BRAIN_API_KEY ortam değişkeni (veya --api-key parametresi) tanımlı değil. Önce 'agent-brain setup' çalıştırın."
    );
  }

  return new BrainClient({
    baseUrl,
    projectId: config.projectId,
    apiKey
  });
}

async function cmdSetup(flags: Record<string, string | boolean>): Promise<void> {
  const cwd = process.cwd();
  const nonInteractive = Boolean(flags.yes || flags.y);
  const doDeploy = Boolean(flags.deploy);

  const existingProfile = readGlobalProfile();
  const localHint = readLocalCredentialsHint(cwd);

  let workerUrl =
    (typeof flags.url === "string" ? flags.url.trim() : undefined) ??
    process.env.AGENT_BRAIN_URL ??
    existingProfile?.defaultWorkerUrl ??
    localHint?.workerUrl ??
    "";

  let apiKey =
    (typeof flags["api-key"] === "string" ? flags["api-key"].trim() : undefined) ??
    process.env.BRAIN_API_KEY ??
    localHint?.brainApiKey ??
    "";

  if (doDeploy) {
    console.log("[agent-brain] --deploy akışı başlatılıyor (Vectorize + Secrets + Worker deploy)...");
    const workerDir = fs.existsSync(path.join(cwd, "packages", "worker", "wrangler.jsonc"))
      ? path.join(cwd, "packages", "worker")
      : cwd;

    // 1. Vectorize index & metadata indexes (tolerate already existing)
    for (const args of [
      ["wrangler", "vectorize", "create", "agent-brain-memory", "--dimensions=1024", "--metric=cosine"],
      ["wrangler", "vectorize", "create-metadata-index", "agent-brain-memory", "--property-name=projectId", "--type=string"],
      ["wrangler", "vectorize", "create-metadata-index", "agent-brain-memory", "--property-name=status", "--type=string"],
      // Memory and code-map vectors share one index; every query filters on `kind`. Vectors
      // upserted before this metadata index existed are not filterable until re-upserted
      // (https://developers.cloudflare.com/vectorize/reference/metadata-filtering/), so on an
      // existing index run it, then POST /api/<projectId>/memory/reindex-vectors.
      ["wrangler", "vectorize", "create-metadata-index", "agent-brain-memory", "--property-name=kind", "--type=string"]
    ]) {
      spawnSync("npx", args, { cwd: workerDir, stdio: "inherit", shell: true });
    }

    // 2. Generate fresh keys if not supplied
    if (!apiKey) {
      apiKey = `abk_${crypto.randomBytes(24).toString("hex")}`;
    }
    const dashboardToken = `abd_${crypto.randomBytes(24).toString("hex")}`;

    // 3. Deploy Worker + Dashboard
    const deployCmd = fs.existsSync(path.join(cwd, "packages", "worker", "wrangler.jsonc"))
      ? "pnpm run deploy"
      : "npx wrangler deploy";
    // Output is streamed live; only the tail is kept (enough to find the workers.dev URL).
    const deployRes = await runShellCommand(deployCmd, cwd);
    if (!deployRes.ok) {
      throw new Error(`Cloudflare deploy başarısız oldu (exit=${deployRes.exitCode}).`);
    }

    const urlMatch = /https:\/\/[a-zA-Z0-9._-]+\.workers\.dev/.exec(deployRes.output);
    if (urlMatch && !workerUrl) {
      workerUrl = urlMatch[0];
    }

    // 4. Upload secrets via stdin (never CLI args)
    for (const [secretName, secretVal] of [
      ["BRAIN_API_KEY", apiKey],
      ["DASHBOARD_TOKEN", dashboardToken]
    ] as const) {
      const secRes = spawnSync("npx", ["wrangler", "secret", "put", secretName], {
        cwd: workerDir,
        input: `${secretVal}\n`,
        encoding: "utf8",
        shell: true
      });
      if (secRes.status !== 0) {
        throw new Error(`Secret yüklenemedi (${secretName}): ${(secRes.stderr ?? "").trim()}`);
      }
      console.log(`[agent-brain] Cloudflare Secret yüklendi: ${secretName}`);
    }
    // #32: admin routes (config change, approvals, retention, prune, reindex) and the dashboard's
    // approval buttons accept DASHBOARD_TOKEN only; it is not stored anywhere locally.
    console.log(
      `[agent-brain] DASHBOARD_TOKEN (Mission Control ve yönetici uçları için; parola yöneticinize kaydedin, bir daha gösterilmez, ajanlara vermeyin): ${dashboardToken}`
    );
  }

  let routineUrl =
    (typeof flags["routine-url"] === "string" ? flags["routine-url"].trim() : undefined) ??
    existingProfile?.defaultClaudeRoutineUrl;
  let routineToken =
    typeof flags["routine-token"] === "string" ? flags["routine-token"].trim() : undefined;

  if (!nonInteractive && process.stdin.isTTY) {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    try {
      const defaultUrlHint = workerUrl || DEFAULT_WORKER_URL;
      const uAns = await rl.question(`AgentBrain Worker URL [${defaultUrlHint}]: `);
      workerUrl = (uAns.trim() || workerUrl || DEFAULT_WORKER_URL).replace(/\/+$/, "");

      const keyHint = apiKey ? "(mevcut/önerilen değer korunacak)" : "(zorunlu)";
      const kAns = await rl.question(`BRAIN_API_KEY ${keyHint}: `);
      if (kAns.trim()) {
        apiKey = kAns.trim();
      }

      const routineHint = routineUrl ? `[${routineUrl}]` : "(opsiyonel, geçmek için Enter)";
      const rAns = await rl.question(`Claude Code Routine /fire URL ${routineHint}: `);
      if (rAns.trim()) {
        routineUrl = rAns.trim();
      }

      if (routineUrl && !routineToken) {
        const rtAns = await rl.question(
          "CLAUDE_ROUTINE_TOKEN (sk-ant-oat01-..., Cloudflare Secret olarak yüklenecek; geçmek için Enter): "
        );
        if (rtAns.trim()) {
          routineToken = rtAns.trim();
        }
      }
    } finally {
      rl.close();
    }
  }

  if (!workerUrl || workerUrl.includes("<your-subdomain>")) {
    throw new Error(
      "Geçerli bir Worker URL gerekli. Kullanım: agent-brain setup --url https://agent-brain-worker.<alt-alan-adi>.workers.dev --api-key <key>"
    );
  }

  const savedProfile = writeGlobalProfile(
    workerUrl,
    undefined,
    routineUrl ? { defaultClaudeRoutineUrl: routineUrl } : undefined
  );
  console.log(`[agent-brain] Global profil kaydedildi: ${savedProfile.path}`);
  console.log(`  defaultWorkerUrl: ${savedProfile.profile.defaultWorkerUrl}`);
  if (savedProfile.profile.defaultClaudeRoutineUrl) {
    console.log(`  defaultClaudeRoutineUrl: ${savedProfile.profile.defaultClaudeRoutineUrl}`);
  }

  if (routineToken) {
    const workerDir = path.join(cwd, "packages", "worker");
    if (fs.existsSync(path.join(workerDir, "wrangler.jsonc"))) {
      const secRes = spawnSync("npx", ["wrangler", "secret", "put", "CLAUDE_ROUTINE_TOKEN"], {
        cwd: workerDir,
        input: `${routineToken}\n`,
        encoding: "utf8",
        shell: true
      });
      if (secRes.status === 0) {
        console.log("[agent-brain] Cloudflare Secret yüklendi: CLAUDE_ROUTINE_TOKEN");
      } else {
        console.warn(
          `[agent-brain] Uyarı: CLAUDE_ROUTINE_TOKEN yüklenemedi: ${(secRes.stderr ?? "").trim()}`
        );
      }
    } else {
      console.log(
        "[agent-brain] İpucu: Worker klasöründe 'wrangler secret put CLAUDE_ROUTINE_TOKEN' çalıştırarak routine token'ını Cloudflare'e yükleyin."
      );
    }
  }

  if (apiKey) {
    let shouldPersistEnv = !flags["no-persist-key"];
    if (shouldPersistEnv && !nonInteractive && process.stdin.isTTY) {
      const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
      try {
        const where =
          process.platform === "win32"
            ? "Windows kullanıcı ortam değişkenine"
            : `${getKeyEnvFilePath()} dosyasına (izin 600; ${(process.env.SHELL ?? "").includes("zsh") ? "~/.zshrc" : "~/.bashrc"} yalnız bu dosyayı yükler)`;
        const ans = await rl.question(
          `BRAIN_API_KEY ${where} ŞİFRESİZ (düz metin) olarak kalıcı yazılsın mı? [E/h]: `
        );
        if (["h", "hayir", "hayır", "n", "no"].includes(ans.trim().toLowerCase())) {
          shouldPersistEnv = false;
        }
      } finally {
        rl.close();
      }
    }

    if (!shouldPersistEnv) {
      console.log("[agent-brain] BRAIN_API_KEY diske yazılmadı; yalnız bu işlem boyunca geçerli. Yeni terminallerde kendiniz tanımlayın.");
    } else {
      const persisted = persistBrainApiKeyToOsEnv(apiKey);
      console.log(
        `[agent-brain] BRAIN_API_KEY DÜZ METİN olarak kaydedildi: ${persisted.target} (${persisted.protection}).${persisted.rcPath ? ` ${persisted.rcPath} yalnız bu dosyayı yükler; anahtarın kendisi orada yok.` : ""}`
      );
      console.log(
        "[agent-brain] Diske yazılmasını istemiyorsanız: 'agent-brain setup --no-persist-key' ve BRAIN_API_KEY'i kendi gizli yöneticinizden ortam değişkeni olarak verin."
      );
      if (process.platform === "win32") {
        console.log("[agent-brain] Not: Yeni açılacak terminallerde BRAIN_API_KEY otomatik yüklenecektir.");
      }
    }
  } else {
    console.log(
      "[agent-brain] Uyarı: BRAIN_API_KEY girilmedi; ortam değişkeni güncellenmedi."
    );
  }

  const allowedDomain = new URL(savedProfile.profile.defaultWorkerUrl).hostname;
  console.log(`[agent-brain] Hazır! Artık herhangi bir projede sadece 'agent-brain init' çalıştırabilirsiniz.`);
  console.log(`Claude Code Cloud Allowed Domain: ${allowedDomain}`);
}

function defaultSessionId(flags: Record<string, string | boolean>): string {
  if (typeof flags.session === "string" && flags.session.trim()) {
    return flags.session.trim();
  }
  return process.env.AGENT_BRAIN_SESSION_ID ?? `cli_${os.hostname()}_${process.pid}`;
}

async function cmdInit(flags: Record<string, string | boolean>): Promise<void> {
  const cwd = process.cwd();
  const nonInteractive = Boolean(flags.yes || flags.y);
  const skipMigrate = Boolean(flags["skip-migrate"]);
  const globalProfile = readGlobalProfile();

  const agentBrainPath = path.join(cwd, ".agent-brain.json");
  // #19: an existing .agent-brain.json is merged, not overwritten. It is read BEFORE any write
  // (a corrupt file aborts init with nothing touched) and its values are the defaults; flags win.
  const existingConfig = readExistingJsonObject(agentBrainPath);
  const existingStr = (key: string): string | undefined => {
    const v = existingConfig?.[key];
    return typeof v === "string" && v.trim() ? v.trim() : undefined;
  };

  let projectId =
    typeof flags.project === "string" && flags.project.trim()
      ? flags.project.trim()
      : (existingStr("projectId") ?? inferProjectSlug(cwd));
  let defaultBranch = typeof flags.branch === "string" ? flags.branch : (existingStr("defaultBranch") ?? "main");
  let workerUrl =
    (typeof flags.url === "string" ? flags.url.trim() : undefined) ??
    existingStr("workerUrl") ??
    process.env.AGENT_BRAIN_URL ??
    globalProfile?.defaultWorkerUrl ??
    DEFAULT_WORKER_URL;
  workerUrl = workerUrl.replace(/\/+$/, "");

  if (!nonInteractive && process.stdin.isTTY) {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    try {
      const pAns = await rl.question(`Proje kimliği (projectId) [${projectId}]: `);
      if (pAns.trim()) projectId = pAns.trim();

      const bAns = await rl.question(`Varsayılan dal (defaultBranch) [${defaultBranch}]: `);
      if (bAns.trim()) defaultBranch = bAns.trim();

      const uAns = await rl.question(`AgentBrain Worker URL [${workerUrl}]: `);
      if (uAns.trim()) workerUrl = uAns.trim().replace(/\/+$/, "");
    } finally {
      rl.close();
    }
  }

  const detectedLanes = detectProjectLanes(cwd);
  const detectedFlows = detectProjectFlows(cwd);
  for (const w of detectedFlows.warnings) console.warn(`[agent-brain] Uyarı (akış): ${w}`);
  const merged = mergeAgentBrainConfig(existingConfig, {
    projectId,
    defaultBranch,
    workerUrl,
    detectedLanes,
    redetectLanes: Boolean(flags["redetect-lanes"]),
    detectedFlows: detectedFlows.flows,
    redetectFlows: Boolean(flags["redetect-flows"])
  });
  if (merged.addedFlows.length > 0) {
    const from = detectedFlows.source === "ortak-beyin" ? `Ortak Beyin alan dosyalarından (${ORTAK_BEYIN_DOMAIN_DIR})` : "özellik klasörlerinden";
    console.log(`[agent-brain] ${merged.addedFlows.length} akış ${from} eklendi: ${merged.addedFlows.join(", ")}`);
  }
  if (merged.suggestedFlows.length > 0) {
    console.log(
      `[agent-brain] Tespit edilen ama yapılandırmada olmayan akışlar: ${merged.suggestedFlows.join(", ")} (yerine yazmak için: agent-brain init --redetect-flows).`
    );
  }
  const config: AgentBrainConfig = merged.config;
  if (existingConfig) {
    console.log(
      `[agent-brain] Mevcut .agent-brain.json korundu (birleştirildi; elle tanımlı şeritler aynen kaldı: ${merged.keptLanes.join(", ") || "yok"}).${merged.suggestedLanes.length ? ` Tespit edilen ama yapılandırmada olmayan şeritler: ${merged.suggestedLanes.join(", ")} (eklemek için: agent-brain init --redetect-lanes).` : ""}`
    );
  }
  const laneWarnings = checkLaneCommands(cwd, config.lanes);
  for (const w of laneWarnings) console.warn(`[agent-brain] Uyarı: ${w}`);

  const mcpJson = {
    mcpServers: {
      "agent-brain": {
        type: "http",
        url: `${workerUrl}/mcp/${projectId}`,
        headers: {
          Authorization: "Bearer ${BRAIN_API_KEY}"
        }
      }
    }
  };
  const mcpPath = path.join(cwd, ".mcp.json");
  const claudeSettingsPath = path.join(cwd, ".claude", "settings.json");
  // Mevcut dosyalar yazmadan ÖNCE okunur: biri bozuksa hiçbir dosyaya dokunulmaz.
  const existingMcp = readExistingJsonObject(mcpPath);
  const existingSettings = readExistingJsonObject(claudeSettingsPath);
  const mergedMcp = mergeMcpJson(existingMcp, mcpJson.mcpServers["agent-brain"]);

  const claudeDir = path.join(cwd, ".claude");
  fs.mkdirSync(claudeDir, { recursive: true });
  // #2 #23 #36 #37 #38: command hooks running .claude/hooks/agent-brain-hook.mjs (see hook-script.ts
  // for why HTTP hooks cannot do SessionStart, machine name/branch or a visible fail-open warning).
  const claudeSettings = {
    hooks: agentBrainHooksConfig()
  };
  const mergedSettings = mergeClaudeSettings(existingSettings, claudeSettings);

  fs.writeFileSync(agentBrainPath, JSON.stringify(config, null, 2) + "\n", "utf8");
  fs.writeFileSync(mcpPath, JSON.stringify(mergedMcp, null, 2) + "\n", "utf8");
  const hookScriptPath = path.join(cwd, HOOK_SCRIPT_REL_PATH);
  fs.mkdirSync(path.dirname(hookScriptPath), { recursive: true });
  fs.writeFileSync(hookScriptPath, AGENT_BRAIN_HOOK_SCRIPT, "utf8");
  // Idle-session waker (Stop + asyncRewake): see wake-script.ts.
  fs.writeFileSync(path.join(cwd, WAKE_SCRIPT_REL_PATH), AGENT_BRAIN_WAKE_SCRIPT, "utf8");
  fs.writeFileSync(
    claudeSettingsPath,
    JSON.stringify(mergedSettings, null, 2) + "\n",
    "utf8"
  );

  // Idempotently create/update managed rule files (e.g. CLAUDE.md) without touching user content
  const updatedRuleFiles: string[] = [];
  for (const relRuleFile of config.memoryPolicy.managedRuleFiles) {
    const targetPath = path.resolve(cwd, relRuleFile);
    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    const existing = fs.existsSync(targetPath)
      ? fs.readFileSync(targetPath, "utf8").replace(/^\uFEFF/, "")
      : "";
    const nextContent = upsertManagedRuleBlock(existing, DEFAULT_AGENT_BRAIN_RULES_BODY);
    fs.writeFileSync(targetPath, nextContent, "utf8");
    updatedRuleFiles.push(targetPath);
  }

  // .agent-brain-local/ (index önbelleği, credentials.json) asla commit'lenmesin; land'i kirletmesin.
  const gitignoreRes = ensureLocalStateGitignored(cwd);

  console.log("[agent-brain] Dosyalar oluşturuldu / güncellendi:");
  console.log(
    `  - ${gitignoreRes.path} (${gitignoreRes.changed ? ".agent-brain-local/ eklendi" : ".agent-brain-local/ zaten var"})`
  );
  console.log(`  - ${agentBrainPath} (${config.lanes.map((l) => `${l.id}:${l.mode}`).join(", ")})`);
  console.log(`  - ${path.join(cwd, ".mcp.json")}`);
  console.log(`  - ${path.join(claudeDir, "settings.json")}`);
  console.log(`  - ${path.join(cwd, WAKE_SCRIPT_REL_PATH)} (boştaki oturumu mesaj gelince uyandırır; kapatmak için AGENT_BRAIN_WAKE=0)`);
  for (const rf of updatedRuleFiles) {
    console.log(`  - ${rf} (yönetilen AgentBrain kural bloğu)`);
  }

  const apiKey =
    (typeof flags["api-key"] === "string" ? flags["api-key"] : undefined) ??
    process.env.BRAIN_API_KEY;
  if (apiKey && !workerUrl.includes("<your-subdomain>")) {
    const client = new BrainClient({ baseUrl: workerUrl, projectId, apiKey });
    let configSynced = true;
    try {
      await client.syncConfig(config);
    } catch (err) {
      if (!(err instanceof AgentBrainApiError && err.status === 403)) throw err;
      configSynced = false;
      console.warn(
        "[agent-brain] Uyarı: .agent-brain.json yerelde yazıldı ama Worker'daki ayar değiştirilemedi: ajan anahtarı mevcut ayarı değiştiremez (DASHBOARD_TOKEN gerekir). Proje sahibi: BRAIN_API_KEY=<DASHBOARD_TOKEN> agent-brain config-sync"
      );
    }
    if (configSynced) console.log(`[agent-brain] Yapılandırma Worker'a senkronize edildi (${workerUrl}).`);

    const routineUrl =
      (typeof flags["routine-url"] === "string" ? flags["routine-url"].trim() : undefined) ??
      globalProfile?.defaultClaudeRoutineUrl;
    if (routineUrl) {
      try {
        await client.registerWakeTarget({
          target_id: "default_claude_routine",
          kind: "claude_routine",
          endpoint_url: routineUrl,
          secret_header_env: "CLAUDE_ROUTINE_TOKEN"
        });
        console.log(
          `[agent-brain] Bulut uyandırma (Claude Code Routine) otomatik kaydedildi: ${routineUrl}`
        );
      } catch (err) {
        console.warn(
          `[agent-brain] Uyarı: Varsayılan Claude Code Routine kaydedilemedi: ${err instanceof Error ? err.message : String(err)}`
        );
      }
    }
  } else {
    console.log(
      "[agent-brain] İpucu: 'agent-brain setup' veya BRAIN_API_KEY sonrası 'agent-brain config-sync' ile şerit kurallarını Durable Object'e gönderebilirsiniz."
    );
  }

  // Offer local Claude memory migration if local memory files exist
  if (!skipMigrate) {
    const localMemFiles = discoverLocalMemoryFiles(cwd);
    if (localMemFiles.length > 0) {
      if (nonInteractive && apiKey && !workerUrl.includes("<your-subdomain>")) {
        console.log(
          `[agent-brain] ${localMemFiles.length} yerel hafıza dosyası bulundu; otomatik taşınıyor (--yes)...`
        );
        await cmdMigrateMemory({ ...flags, yes: true });
      } else if (!nonInteractive && process.stdin.isTTY) {
        const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
        try {
          const ans = await rl.question(
            `Bu projeye ait ${localMemFiles.length} yerel hafıza dosyası bulundu. Ortak hafızaya şimdi taşınsın mı? [e/H]: `
          );
          if (["e", "evet", "y", "yes"].includes(ans.trim().toLowerCase())) {
            await cmdMigrateMemory(flags);
          }
        } finally {
          rl.close();
        }
      } else {
        console.log(
          `[agent-brain] İpucu: ${localMemFiles.length} yerel hafıza dosyası bulundu; 'agent-brain migrate-memory --dry-run' ile önizleyebilirsiniz.`
        );
      }
    }
  }

  // Print one-line Claude Code Cloud Allowed Domain summary
  try {
    const allowedDomain = new URL(workerUrl).hostname;
    console.log(`Claude Code Cloud Allowed Domain: ${allowedDomain}`);
  } catch {
    console.log(`Claude Code Cloud Allowed Domain: ${workerUrl}`);
  }
}

async function cmdWorktree(
  positionals: string[],
  flags: Record<string, string | boolean>
): Promise<void> {
  const taskId = positionals[0];
  if (!taskId) {
    throw new Error("Kullanım: agent-brain worktree <task-id> [--base main]");
  }
  let baseBranch = typeof flags.base === "string" ? flags.base : "main";
  try {
    const cfg = loadProjectConfig();
    if (typeof flags.base !== "string") baseBranch = cfg.defaultBranch;
  } catch {
    // Allow running worktree even before init
  }

  const { worktreePath, branchName } = createTaskWorktree(taskId, baseBranch);
  console.log(`[agent-brain] İzole worktree hazır:`);
  console.log(`  Dal      : ${branchName}`);
  console.log(`  Dizin    : ${worktreePath}`);
}

async function cmdStatus(flags: Record<string, string | boolean>): Promise<void> {
  const config = loadProjectConfig();
  const client = createClientFromEnv(config, flags);
  const scope = typeof flags.scope === "string" ? flags.scope : undefined;
  const radar = await client.getRadar(scope);

  console.log(`\n=== AGENTBRAIN RADAR [${radar.project_id}] ===`);
  console.log(`Main SHA : ${radar.latest_main_sha ?? "(henüz kayıt yok)"}`);

  console.log(`\n[AKTİF OTURUMLAR: ${radar.active_sessions.length}]`);
  for (const s of radar.active_sessions) {
    console.log(
      `  - ${s.session_id} (${s.environment}/${s.machine_label ?? "?"}) branch=${s.branch ?? "-"} task=${s.task_id ?? "-"}`
    );
  }

  console.log(`\n[SEMBOL RADARI: ${radar.active_claims.length}]`);
  for (const c of radar.active_claims) {
    console.log(
      `  - [${c.severity.toUpperCase()}] ${c.file_path}#${c.symbol_name} by ${c.session_id} -> ${c.intent}`
    );
  }

  console.log(`\n[İNİŞ KUYRUĞU: ${radar.landing_queue.length}]`);
  for (const q of radar.landing_queue) {
    console.log(
      `  - ${q.id} lane=${q.lane_id} status=${q.status} session=${q.session_id} base=${q.base_sha.slice(0, 8)}`
    );
  }

  console.log(`\n[SON OLAYLAR: ${radar.recent_events.length}]`);
  for (const e of radar.recent_events.slice(0, 8)) {
    console.log(`  - [${e.event_type}] (${e.from_session} -> ${e.target_scope}) ${e.summary}`);
  }
  console.log("");
}

async function cmdHandoff(
  positionals: string[],
  flags: Record<string, string | boolean>
): Promise<void> {
  const taskId = positionals[0];
  if (!taskId) {
    throw new Error(
      "Kullanım: agent-brain handoff <task-id> [--goal <hedef>] [--next <adım>] [--profile <dir>]"
    );
  }

  const config = loadProjectConfig();
  const client = createClientFromEnv(config, flags);
  const cwd = process.cwd();
  const baseSha = getBaseMainSha(config.defaultBranch, cwd);
  const changedFiles = getChangedFilesAgainstBase(config.defaultBranch, cwd);
  const classification = classifyChangedFiles(config, changedFiles);
  // Binary-safe patch of everything since base (untracked included); throws instead of saving an empty patch.
  const captured = captureHandoffPatch(baseSha, cwd);
  if (captured.skipped.length > 0) {
    console.log(`[agent-brain] Yamaya ALINMAYAN dosyalar (${captured.skipped.length}):`);
    for (const s of captured.skipped) console.log(`  - ${s.path}: ${s.reason}`);
  }

  const doCommit = !flags["no-commit"];
  // The handoff records the branch the WIP commit WILL be on; it is saved before any commit/hook runs.
  const wipBranch = doCommit ? wipBranchName(taskId) : getCurrentBranch(cwd);

  const phase = (
    typeof flags.phase === "string" ? flags.phase : "implementation"
  ) as HandoffPhase;
  const originalGoal =
    typeof flags.goal === "string" ? flags.goal : `Görev ${taskId} üzerinde devam eden çalışma`;
  const nextAction =
    typeof flags.next === "string"
      ? flags.next
      : "Kaydedilen diff ve test çıktısını inceleyip kalan adımları tamamla.";
  const deadEnds =
    typeof flags["dead-end"] === "string" ? [flags["dead-end"]] : [];

  const snapshot: HandoffSnapshot = {
    task_id: taskId,
    original_goal: originalGoal,
    current_cursor: {
      phase,
      active_file: changedFiles[0],
      next_immediate_action: nextAction
    },
    dead_ends_do_not_repeat: deadEnds,
    files_touched_and_learned: changedFiles.map((f) => ({
      path: f,
      note: `Şerit: ${classification.primaryLane.id}`
    })),
    workspace_ref: {
      wip_branch: wipBranch,
      base_main_sha: baseSha
    },
    updated_at: Date.now()
  };

  // 1. Save to the server FIRST: a failing pre-commit hook must not lose the handoff.
  const saved = await client.saveHandoff({
    task_id: taskId,
    session_id: defaultSessionId(flags),
    lane_id: classification.primaryLane.id,
    status: "paused",
    snapshot,
    patch_text: captured.patch.length > 0 ? captured.patch : undefined
  });

  console.log(`[agent-brain] Handoff kaydedildi: task=${saved.task.task_id} (${captured.files.length} dosya yamada)`);
  if (saved.patch_ref) {
    console.log(`[agent-brain] Patch deposu: ${saved.patch_ref}`);
  }

  // 2. Then (optionally) the WIP commit: only tracked changes + untracked non-ignored files.
  if (doCommit) {
    try {
      const wip = commitAndPushWipBranch(taskId, cwd, !flags["no-push"]);
      console.log(
        `[agent-brain] WIP dalı: ${wip.branchName} (commit=${wip.committed}, push=${wip.pushed}, ${wip.files.length} dosya)`
      );
      for (const f of wip.files) console.log(`  + ${f}`);
    } catch (err) {
      if (err instanceof WipCommitError) {
        console.error(
          `[agent-brain] Devir sunucuya kaydedildi, ama ${err.message}\n` +
            `Değişiklikler çalışma dizininde ve sunucudaki yamada duruyor. Kancayı düzeltip tekrar deneyin ya da --no-commit kullanın.`
        );
        process.exitCode = 1;
      } else {
        console.error(
          `[agent-brain] Devir sunucuya kaydedildi, ama WIP dalı oluşturulamadı/itilemedi: ${err instanceof Error ? err.message : String(err)}`
        );
        process.exitCode = 1;
      }
    }
  }

  if (typeof flags.profile === "string" && flags.profile.trim()) {
    const profileDir = path.resolve(invocationCwd, flags.profile.trim());
    const prompt = `AgentBrain MCP üzerinden resume_task(task_id="${taskId}") aracını çağır ve tam kaldığımız yerden devam et.`;
    console.log(`[agent-brain] Hedef profil başlatılıyor (CLAUDE_CONFIG_DIR=${profileDir})...`);
    const spawned = spawnSync("claude", [prompt], {
      cwd,
      stdio: "inherit",
      env: { ...process.env, CLAUDE_CONFIG_DIR: profileDir }
    });
    if (spawned.error) {
      console.log(
        `[agent-brain] 'claude' komutu otomatik başlatılamadı (${spawned.error.message}). Yeni oturumda şu komutu çalıştırın:\n  CLAUDE_CONFIG_DIR="${profileDir}" claude "${prompt}"`
      );
    }
  }
}

async function cmdResume(
  positionals: string[],
  flags: Record<string, string | boolean>
): Promise<void> {
  const taskId = positionals[0];
  if (!taskId) {
    throw new Error("Kullanım: agent-brain resume <task-id> [--apply-patch]");
  }
  const config = loadProjectConfig();
  const client = createClientFromEnv(config, flags);
  const cwd = process.cwd();

  const bundle = await client.resumeTask({
    task_id: taskId,
    new_session_id: defaultSessionId(flags),
    environment: "local",
    machine_label: os.hostname()
  });

  const patchInfo = (bundle as { patch_info?: { inline?: boolean; total_bytes?: number } }).patch_info;
  if (flags["apply-patch"] && bundle.inline_patch) {
    applyPatchText(bundle.inline_patch, cwd);
    console.log("[agent-brain] Kayıtlı patch yerel çalışma dizinine uygulandı.");
  } else if (flags["apply-patch"] && patchInfo && patchInfo.inline === false) {
    // #18: the patch was too large to inline; page it and verify sha256 before applying.
    const full = await fetchHandoffPatch((offset) => client.getHandoffPatchChunk(taskId, offset));
    applyPatchText(full.text, cwd);
    console.log(
      `[agent-brain] Kayıtlı patch ${full.chunks} parçada indirildi (sha256 ${full.sha256.slice(0, 12)} doğrulandı) ve uygulandı.`
    );
  }

  console.log(JSON.stringify(bundle, null, 2));
}

async function cmdLand(flags: Record<string, string | boolean>): Promise<void> {
  const config = loadProjectConfig();
  const client = createClientFromEnv(config, flags);
  const cwd = process.cwd();
  const sessionId = defaultSessionId(flags);
  // #8: without --task, the task comes from the `wip/<task>` branch (agent-brain worktree/handoff).
  const taskId =
    typeof flags.task === "string" ? flags.task : deriveTaskIdFromBranch(getCurrentBranch(cwd));
  const dryRun = Boolean(flags["dry-run"]);
  const landStartedAt = Date.now();
  const landChunkFiles = typeof flags["chunk-files"] === "string" ? Number(flags["chunk-files"]) : undefined;
  if (landChunkFiles !== undefined && (!Number.isFinite(landChunkFiles) || landChunkFiles < 1)) {
    throw new Error("--chunk-files pozitif bir sayı olmalı.");
  }
  const waitSeconds =
    typeof flags["wait-seconds"] === "string" && Number(flags["wait-seconds"]) > 0
      ? Number(flags["wait-seconds"])
      : 300;
  if (taskId) {
    console.log(`[agent-brain] Görev: ${taskId}${typeof flags.task === "string" ? "" : " (daldan türetildi)"}`);
  } else {
    console.log("[agent-brain] Uyarı: görev kimliği yok (--task verilmedi, dal wip/<görev> değil); iniş göreve bağlanmayacak.");
  }

  // Sync latest local `.agent-brain.json` rules so DO evaluates exact lanes. Since #32 the worker
  // accepts BRAIN_API_KEY here only for an unchanged config (or the first one): a changed config
  // needs DASHBOARD_TOKEN, so land goes on with the rules already on the worker.
  try {
    await client.syncConfig(config);
  } catch (err) {
    if (!(err instanceof AgentBrainApiError && err.status === 403)) throw err;
    console.warn(
      "[agent-brain] Uyarı: yerel .agent-brain.json Worker'dakinden farklı ve ajan anahtarı ayarı değiştiremez (DASHBOARD_TOKEN gerekir). İniş Worker'daki şerit kurallarıyla sürüyor. Proje sahibi: BRAIN_API_KEY=<DASHBOARD_TOKEN> agent-brain config-sync"
    );
  }

  // Ctrl+C while queued/holding the token: release the entry so nobody waits on a dead one.
  let releaseCurrent: ((reason: string) => Promise<void>) | null = null;
  const onSigint = () => {
    const rel = releaseCurrent;
    void (rel ? rel("kullanıcı iptal etti (SIGINT)") : Promise.resolve()).finally(() => process.exit(130));
  };
  process.once("SIGINT", onSigint);

  try {
    const maxAttempts = 3;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const baseSha = getBaseMainSha(config.defaultBranch, cwd);
      const changedFiles = getChangedFilesAgainstBase(config.defaultBranch, cwd);
      if (changedFiles.length === 0) {
        console.log("[agent-brain] Değişen dosya yok, iniş atlandı.");
        return;
      }

      const classification = classifyChangedFiles(config, changedFiles);
      console.log(
        `[agent-brain] Deneme ${attempt}/${maxAttempts} | Şerit: ${classification.primaryLane.id} (kilit: ${classification.effectiveLockKey}) | ${changedFiles.length} dosya`
      );

      // Print compact Impact Radar summary for changed files (critical flows / shared tables / neighbors)
      try {
        const flowSet = new Set<string>();
        const tableSet = new Set<string>();
        const neighborSet = new Set<string>();
        for (const f of changedFiles.slice(0, 5)) {
          const impact = await client.getImpactRadius(f, 2);
          for (const fl of impact.flows) flowSet.add(fl);
          for (const t of impact.shared_tables) tableSet.add(t);
          for (const nb of impact.direct_neighbors) neighborSet.add(nb);
        }
        if (flowSet.size > 0 || tableSet.size > 0 || neighborSet.size > 0) {
          console.log(
            `[ETKİ RADARI] Akışlar: [${Array.from(flowSet).join(", ") || "-"}] | Tablolar: [${Array.from(tableSet).join(", ") || "-"}] | 1-hop Komşular: ${neighborSet.size}`
          );
        }
      } catch {
        // Non-fatal; never block landing if graph is empty
      }

      // 1. Run lane test command(s) without holding the Landing Token (output streams live)
      for (const cmd of classification.testCommands) {
        // A lane with `testReport` is judged against the base commit: only new failures block.
        const report = classification.matchedLanes.find((l) => l.testCommand === cmd && l.testReport)?.testReport;
        if (report) removeStaleReport(cwd, report);
        console.log(`[agent-brain] Şerit testi çalıştırılıyor: ${cmd}`);
        const res = await runShellCommand(cmd, cwd);
        if (!res.ok) {
          if (!report || res.signal) {
            throw new Error(
              `Şerit testi başarısız oldu (exit=${res.exitCode}${res.signal ? `, sinyal=${res.signal}` : ""}): ${cmd}`
            );
          }
          const verdict = await judgeFailedLane({ cwd, baseSha, command: cmd, exitCode: res.exitCode, report });
          if (!verdict.ok) throw new Error(verdict.message);
          console.log(verdict.message);
          continue;
        }
        console.log(`[agent-brain] Şerit testi geçti: ${cmd}`);
      }

      if (dryRun) {
        console.log("[agent-brain] --dry-run aktif; Landing Token ve push adımı atlandı.");
        return;
      }

      // 2+3. Acquire token, wait, rebase + push while renewing it; any give-up releases the entry.
      const originMainSha = getOriginMainSha(config.defaultBranch, cwd, true) ?? undefined;
      const overrideReason =
        typeof flags["override-reason"] === "string" ? flags["override-reason"] : undefined;
      const result = await attemptLanding({
        api: client,
        cwd,
        defaultBranch: config.defaultBranch,
        sessionId,
        taskId,
        laneId: classification.primaryLane.id,
        baseSha,
        originMainSha,
        changedFiles,
        overrideReason,
        tokenTtlSeconds: config.landingTokenTtlSeconds,
        maxWaitMs: waitSeconds * 1000,
        onQueueEntry: (rel) => {
          releaseCurrent = rel;
        }
      });

      if (result.kind === "reverify") {
        console.warn(
          `[agent-brain] Yeniden doğrulama gerekiyor: ${result.reason}. Güncel main üzerine rebase yapılıp test tekrarlanıyor...`
        );
        if (hasOriginRemote(cwd)) {
          runGit(["fetch", "origin", config.defaultBranch], cwd);
          await rebaseOrAbort(`origin/${config.defaultBranch}`, cwd);
        }
        continue;
      }
      if (result.kind !== "landed") return;

      console.log(
        `[agent-brain] BAŞARILI! '${classification.primaryLane.id}' şeridi '${config.defaultBranch}' dalına indi (${result.landedSha.slice(0, 8)})${taskId ? `, görev=${taskId}` : ""}.`
      );
      // Automatically trigger incremental code graph index update for landed files
      try {
        const scanned = scanProjectCodeGraph({
          cwd,
          config,
          full: true,
          onlyFiles: changedFiles
        });
        if (scanned.nodes.length > 0 || scanned.edges.length > 0 || scanned.deleted_paths.length > 0) {
          // #17: same chunked, retrying sender as `agent-brain index`, so a big landing (many files,
          // a regenerated types file) is not one oversized request. session/task/changed_at let
          // the worker keep the lander's own memories fresh (#39).
          const chunks = buildGraphSyncChunks(scanned, { maxFiles: landChunkFiles });
          const syncRes = await sendGraphSyncChunks(
            chunks,
            (body) =>
              client.syncCodeGraph(
                { ...body, session_id: sessionId, task_id: taskId ?? undefined, changed_at: landStartedAt },
                { timeoutMs: GRAPH_SYNC_TIMEOUT_MS }
              ),
            { maxAttempts: 3 }
          );
          console.log(
            `[agent-brain] Artımlı kod grafı güncellendi (${syncRes.chunks_sent} parça): ${syncRes.upserted_nodes} düğüm, ${syncRes.upserted_edges} kenar.`
          );
        }
      } catch (err) {
        // Non-fatal after successful landing; `agent-brain index` resends what is missing.
        const msg = err instanceof Error ? err.message : String(err);
        console.warn(`[agent-brain] Uyarı: iniş sonrası kod grafı gönderilemedi (${msg}); 'agent-brain index' ile tamamlayın.`);
      }
      return;
    }

    throw new Error(`İniş ${maxAttempts} deneme sonunda tamamlanamadı.`);
  } finally {
    process.removeListener("SIGINT", onSigint);
  }
}

async function cmdConfigSync(flags: Record<string, string | boolean>): Promise<void> {
  const config = loadProjectConfig();
  const client = createClientFromEnv(config, flags);
  await client.syncConfig(config);
  console.log(`[agent-brain] '${config.projectId}' yapılandırması Durable Object'e senkronize edildi.`);
}

function discoverLocalMemoryFiles(cwd: string, explicitFrom?: string, extraConfigDirs: string[] = []): string[] {
  if (explicitFrom) {
    const resolved = path.resolve(invocationCwd, explicitFrom);
    if (!fs.existsSync(resolved)) {
      throw new Error(`Belirtilen kaynak bulunamadı: ${resolved}`);
    }
    return collectMarkdownFiles(resolved);
  }

  // #43: Claude Code's own folder for this repo (CLAUDE_CODE_REMOTE_MEMORY_DIR / CLAUDE_CONFIG_DIR / ~/.claude).
  const found = new Set<string>();
  const roots = claudeConfigRoots(process.env, extraConfigDirs.map((d) => path.resolve(invocationCwd, d)));
  for (const memDir of claudeProjectMemoryDirs(cwd, roots)) {
    for (const f of collectMarkdownFiles(memDir)) found.add(f);
  }
  for (const localCandidate of [path.join(cwd, ".claude", "memory"), path.join(cwd, "MEMORY.md")]) {
    for (const f of collectMarkdownFiles(localCandidate)) found.add(f);
  }
  return Array.from(found);
}

async function cmdMigrateMemory(flags: Record<string, string | boolean>): Promise<void> {
  const cwd = process.cwd();
  const config = loadProjectConfig(cwd);
  const dryRun = Boolean(flags["dry-run"]);
  const autoYes = Boolean(flags.yes || flags.y);
  const fromPath = typeof flags.from === "string" ? flags.from : undefined;
  const fromBeyin =
    typeof flags["from-beyin"] === "string" ? flags["from-beyin"] : flags["from-beyin"] === true ? defaultBeyinDir() : undefined;
  const extraConfigDirs = typeof flags["claude-config-dir"] === "string" ? [flags["claude-config-dir"]] : [];

  const allCandidates: MemoryMigrationCandidate[] = [];
  let sourceLabel: string;
  if (fromBeyin) {
    const dbPath = resolveBeyinDbPath(path.resolve(invocationCwd, fromBeyin));
    allCandidates.push(...(await readBeyinCandidates(dbPath)));
    sourceLabel = `Ortak Beyin: ${dbPath}`;
  } else {
    const files = discoverLocalMemoryFiles(cwd, fromPath, extraConfigDirs);
    if (files.length === 0) {
      const roots = claudeConfigRoots(process.env, extraConfigDirs);
      console.log(
        `[agent-brain] Taşınacak yerel Markdown hafıza dosyası bulunamadı (aranan: ${roots.map((r) => path.join(r, "projects", encodeClaudeProjectDir(path.resolve(cwd)), "memory")).join(", ")}, .claude/memory, MEMORY.md). Özel bir yol için --from <yol>, Ortak Beyin için --from-beyin <beyin.db> kullanabilirsiniz.`
      );
      return;
    }
    const baseDir = fromPath ? path.resolve(invocationCwd, fromPath) : null;
    for (const file of files) {
      const raw = fs.readFileSync(file, "utf8");
      const label = baseDir && fs.statSync(baseDir).isDirectory() ? path.relative(baseDir, file) : path.basename(file);
      allCandidates.push(...parseMemoryCandidatesFromMarkdown(prepareMemoryMarkdown(raw, file), label));
    }
    sourceLabel = `${files.length} dosya`;
  }
  if (allCandidates.length === 0) {
    console.log(`[agent-brain] Taşınacak hafıza adayı bulunamadı (${sourceLabel}).`);
    return;
  }

  const accepted = allCandidates.filter((c) => c.rejectedReason === null);
  const rejected = allCandidates.filter((c) => c.rejectedReason !== null);

  console.log(`\n=== AGENTBRAIN MEMORY MIGRATION ÖNİZLEME (${sourceLabel}) ===`);
  console.log(`  Toplam aday : ${allCandidates.length}`);
  console.log(`  Temiz aday  : ${accepted.length}`);
  console.log(`  Reddedilen  : ${rejected.length} (secret/token/yerel yol koruması)\n`);

  if (rejected.length > 0) {
    console.log("[REDDEDİLEN ADAYLAR — YÜKLENMEYECEK]");
    for (const r of rejected) {
      console.log(`  - [RED: ${r.rejectedReason}] (${r.source}) ${r.content.slice(0, 70)}...`);
    }
    console.log("");
  }

  if (accepted.length === 0) {
    console.log("[agent-brain] Yüklenecek temiz hafıza adayı kalmadı.");
    return;
  }

  console.log("[YÜKLENECEK ADAYLAR]");
  for (const [idx, item] of accepted.entries()) {
    console.log(`  ${idx + 1}. [${item.category}] (${item.source}) ${item.content}`);
  }
  console.log("");

  if (dryRun) {
    console.log("[agent-brain] --dry-run aktif; sunucuya hiçbir kayıt gönderilmedi.");
    return;
  }

  if (!autoYes && process.stdin.isTTY) {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    try {
      const ans = await rl.question(
        `${accepted.length} kayıt '${config.projectId}' ortak hafızasına yüklensin mi? [e/H]: `
      );
      if (!["e", "evet", "y", "yes"].includes(ans.trim().toLowerCase())) {
        console.log("[agent-brain] İşlem iptal edildi.");
        return;
      }
    } finally {
      rl.close();
    }
  }

  const client = createClientFromEnv(config, flags);
  const snap = await client.getSnapshot();
  const existingActiveSet = new Set(
    (snap.memories ?? [])
      .filter((m) => m.status === "active")
      .map((m) => m.content.trim())
  );

  let uploaded = 0;
  let skippedDuplicates = 0;

  for (const item of accepted) {
    const normalized = item.content.trim();
    if (existingActiveSet.has(normalized)) {
      skippedDuplicates++;
      continue;
    }
    await client.saveMemory({
      category: item.category,
      scope: item.scope,
      content: normalized,
      created_by: "migrate-memory"
    });
    existingActiveSet.add(normalized);
    uploaded++;
  }

  console.log(
    `[agent-brain] Tamamlandı: ${uploaded} yeni kayıt yüklendi, ${skippedDuplicates} mükerrer kayıt atlandı, ${rejected.length} hassas aday reddedildi.`
  );
}

/** Order so that every task comes after the tasks it depends on (parts before their gorev). */
function orderByDependencies(tasks: BeyinTaskCandidate[]): BeyinTaskCandidate[] {
  const byId = new Map(tasks.map((t) => [t.task_id, t]));
  const done = new Set<string>();
  const out: BeyinTaskCandidate[] = [];
  const visit = (t: BeyinTaskCandidate, stack: Set<string>) => {
    if (done.has(t.task_id) || stack.has(t.task_id)) return;
    stack.add(t.task_id);
    for (const d of t.depends_on) {
      const dep = byId.get(d);
      if (dep) visit(dep, stack);
    }
    stack.delete(t.task_id);
    done.add(t.task_id);
    out.push(t);
  };
  for (const t of tasks) visit(t, new Set());
  return out;
}

async function cmdMigrateTasks(flags: Record<string, string | boolean>): Promise<void> {
  const cwd = process.cwd();
  const config = loadProjectConfig(cwd);
  const dryRun = Boolean(flags["dry-run"]);
  const autoYes = Boolean(flags.yes || flags.y);
  const from = typeof flags["from-beyin"] === "string" ? flags["from-beyin"] : defaultBeyinDir();
  const maxAgeRaw = typeof flags["max-age-days"] === "string" ? Number(flags["max-age-days"]) : 30;
  if (!Number.isFinite(maxAgeRaw) || maxAgeRaw <= 0) throw new Error("--max-age-days pozitif bir sayı olmalı");
  const dbPath = resolveBeyinDbPath(path.resolve(invocationCwd, from));
  const tasks = orderByDependencies(await readBeyinTasks(dbPath, { maxAgeDays: maxAgeRaw }));

  console.log(`\n=== ORTAK BEYİN → AGENTBRAIN GÖREV AKTARIMI ÖNİZLEME (${dbPath}) ===`);
  if (tasks.length === 0) {
    console.log("[agent-brain] Aktarılacak yarım iş bulunamadı (açık görev, açık parça ya da bitmemiş ana görev yok).");
    return;
  }
  for (const [i, t] of tasks.entries()) {
    const deps = t.depends_on.length ? ` ← bekler: ${t.depends_on.join(", ")}` : "";
    const red = t.redacted.length ? ` [gizlendi: ${t.redacted.join(", ")}]` : "";
    console.log(`  ${i + 1}. ${t.task_id} [${t.status}] ${t.title}${deps}${red}`);
  }
  console.log(
    `\n  Toplam ${tasks.length} görev. Var olan görevlere dokunulmaz (aynı task_id atlanır); hassas değerler yüklenmeden gizlenir.`
  );
  if (dryRun) {
    console.log("[agent-brain] --dry-run aktif; sunucuya hiçbir görev gönderilmedi.");
    return;
  }
  if (!autoYes) {
    if (!process.stdin.isTTY) {
      console.log("[agent-brain] Onay için etkileşimli terminal gerekiyor; otomatik çalıştırmada --yes verin.");
      return;
    }
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    try {
      const ans = await rl.question(`${tasks.length} görev '${config.projectId}' beynine aktarılsın mı? [e/H]: `);
      if (!["e", "evet", "y", "yes"].includes(ans.trim().toLowerCase())) {
        console.log("[agent-brain] İşlem iptal edildi.");
        return;
      }
    } finally {
      rl.close();
    }
  }

  let baseSha = "unknown";
  try {
    baseSha = getBaseMainSha(config.defaultBranch, cwd);
  } catch {
    baseSha = tryRunGit(["rev-parse", "HEAD"], cwd) ?? "unknown";
  }
  const client = createClientFromEnv(config, flags);
  let created = 0;
  let skipped = 0;
  const now = Date.now();
  for (const t of tasks) {
    const res = await client.saveHandoff({
      task_id: t.task_id,
      title: t.title,
      status: t.status,
      depends_on: t.depends_on,
      if_absent: true,
      snapshot: {
        task_id: t.task_id,
        original_goal: t.goal || t.title,
        current_cursor: { phase: "planning", next_immediate_action: t.next_action || "Görevi incele ve devam et." },
        dead_ends_do_not_repeat: [],
        files_touched_and_learned: [],
        workspace_ref: { base_main_sha: baseSha || "unknown" },
        updated_at: now
      }
    });
    if (res.skipped) skipped++;
    else created++;
  }
  console.log(
    `[agent-brain] Tamamlandı: ${created} görev aktarıldı, ${skipped} görev zaten vardı (dokunulmadı). Ajanlar bunları oturum açılışında "sahipsiz açık görevler" olarak görür ve resume_task ile devralır.`
  );
}

function hasFilesFlag(flags: Record<string, string | boolean>): boolean {
  return typeof flags.files === "string";
}

/** The default branch tip, when HEAD is exactly that commit (else null). origin/<branch> first. */
function defaultBranchTip(defaultBranch: string, cwd: string): { sha: string; branch: string } | null {
  const head = tryRunGit(["rev-parse", "HEAD"], cwd);
  if (!head) return null;
  for (const ref of [`origin/${defaultBranch}`, defaultBranch]) {
    const sha = tryRunGit(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], cwd);
    if (sha) return sha === head ? { sha, branch: defaultBranch } : null;
  }
  return null;
}

/**
 * Tells the brain the code map now matches `tip` (see RadarSummary.code_map_sha). Only when the
 * checkout is exactly the default-branch tip (captured before the scan) and no tracked file has
 * uncommitted changes: a feature branch or a dirty tree must not become "main".
 */
async function recordCodeMapHead(
  client: ReturnType<typeof createClientFromEnv>,
  defaultBranch: string,
  cwd: string,
  tip: { sha: string; branch: string } | null
): Promise<void> {
  if (!tip) return;
  const now = defaultBranchTip(defaultBranch, cwd);
  if (!now || now.sha !== tip.sha) return;
  const dirty = tryRunGit(["status", "--porcelain", "--untracked-files=no"], cwd);
  if (dirty === null || dirty !== "") return;
  try {
    await client.setCodeMapHead({ sha: tip.sha, branch: tip.branch });
  } catch (err) {
    // Older workers lack the route; the map itself is synced, only the marker is missing.
    console.warn(`[agent-brain] Dizin commit'i kaydedilemedi: ${err instanceof Error ? err.message : String(err)}`);
  }
}

async function cmdIndex(flags: Record<string, string | boolean>): Promise<void> {
  const cwd = process.cwd();
  const config = loadProjectConfig(cwd);
  const client = createClientFromEnv(config, flags);
  const full = Boolean(flags.full);

  const cacheDir = path.join(cwd, ".agent-brain-local");
  const cachePath = path.join(cacheDir, "index-cache.json");
  let prevCache: Record<string, IndexCacheEntry | string> = {};
  if (!full && fs.existsSync(cachePath)) {
    try {
      prevCache = JSON.parse(fs.readFileSync(cachePath, "utf8")) as Record<string, IndexCacheEntry | string>;
    } catch {
      prevCache = {};
    }
  }

  let onlyFiles =
    typeof flags.files === "string"
      ? flags.files
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean)
      : undefined;

  // Code map freshness without CI: the brain remembers which default-branch commit the map
  // matches (code_map_sha); --since-brain indexes only the files git says changed since then.
  const tip = defaultBranchTip(config.defaultBranch, cwd);
  if (flags["since-brain"] && !full && !onlyFiles) {
    const radar = await client.getRadar();
    const since = radar.code_map_sha ?? null;
    const head = tryRunGit(["rev-parse", "HEAD"], cwd);
    if (since && head && since === head) {
      console.log(`[agent-brain] Kod haritası güncel (${head.slice(0, 8)}).`);
      return;
    }
    const known = since ? tryRunGit(["merge-base", "--is-ancestor", since, "HEAD"], cwd) !== null : false;
    if (since && known) {
      const changed = (tryRunGit(["-c", "core.quotepath=off", "diff", "--name-only", "--no-renames", since, "HEAD"], cwd) ?? "")
        .split(/\r?\n/)
        .map((f) => f.trim())
        .filter((f) => f && isIndexable(f));
      console.log(
        `[agent-brain] Kod haritası ${since.slice(0, 8)} → ${head?.slice(0, 8)}: ${changed.length} dizinlenebilir dosya değişmiş.`
      );
      if (changed.length === 0) {
        await recordCodeMapHead(client, config.defaultBranch, cwd, tip);
        return;
      }
      onlyFiles = changed;
    } else {
      console.log(
        since
          ? `[agent-brain] Son dizin commit'i (${since.slice(0, 8)}) bu klonda yok; değişmiş dosyalar içerik özetiyle bulunuyor.`
          : "[agent-brain] Beyinde kayıtlı dizin commit'i yok; değişmiş dosyalar içerik özetiyle bulunuyor."
      );
    }
  }

  const scanned = scanProjectCodeGraph({
    cwd,
    config,
    full,
    onlyFiles,
    previousCache: prevCache
  });

  if (scanned.large_files.length > 0 || scanned.truncated_files.length > 0) {
    const sample = scanned.truncated_files.slice(0, 5).join(", ");
    console.log(
      `[agent-brain] Büyük dosyalar: ${scanned.large_files.length} dosya 512 KB'tan büyük ve dizine alındı; ${scanned.truncated_files.length} dosya 4 MB sınırını aştı, yalnız ilk 4 MB işlendi${sample ? ` (${sample}${scanned.truncated_files.length > 5 ? ", ..." : ""})` : ""}.`
    );
  }

  if (scanned.nodes.length === 0 && scanned.deleted_paths.length === 0) {
    console.log(
      `[agent-brain] Değişen dosya yok (${scanned.scanned_files} dosya tarandı). Tam tarama için --full kullanın.`
    );
    if (!onlyFiles || flags["since-brain"]) await recordCodeMapHead(client, config.defaultBranch, cwd, tip);
    return;
  }

  // #17: whole files per chunk, retries with backoff, per-request timeout; the cache records
  // only chunks the worker accepted, so an interrupted run resumes with the unsent files.
  const chunkFiles = typeof flags["chunk-files"] === "string" ? Number(flags["chunk-files"]) : undefined;
  if (chunkFiles !== undefined && (!Number.isFinite(chunkFiles) || chunkFiles < 1)) {
    throw new Error("--chunk-files pozitif bir sayı olmalı.");
  }
  const chunks = buildGraphSyncChunks(scanned, { maxFiles: chunkFiles });
  const progress = initialProgressCache(prevCache, scanned);
  let lastWrite = 0;
  const writeCache = (force: boolean) => {
    if (!force && Date.now() - lastWrite < 5000) return;
    fs.mkdirSync(cacheDir, { recursive: true });
    const tmp = `${cachePath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(progress) + "\n", "utf8");
    fs.renameSync(tmp, cachePath);
    lastWrite = Date.now();
  };
  if (chunks.length > 1) {
    console.log(
      `[agent-brain] ${scanned.changed_files} değişen dosya ${chunks.length} parçada gönderilecek.`
    );
  }

  let res: GraphSyncTotals;
  try {
    res = await sendGraphSyncChunks(
      chunks,
      (body) => client.syncCodeGraph(body, { timeoutMs: GRAPH_SYNC_TIMEOUT_MS }),
      {
        onChunkDone: (chunk, index, info) => {
          applySentChunk(progress, chunk, scanned.next_cache, info);
          writeCache(index === chunks.length - 1);
          if (chunks.length > 1 && ((index + 1) % 20 === 0 || index === chunks.length - 1)) {
            console.log(`[agent-brain] Parça ${index + 1}/${chunks.length} gönderildi.`);
          }
        },
        onRetry: (index, attempt, delayMs, err) => {
          const msg = err instanceof Error ? err.message : String(err);
          console.warn(
            `[agent-brain] Parça ${index + 1}/${chunks.length} başarısız (${attempt}. deneme), ${Math.round(delayMs / 1000)} sn sonra yeniden denenecek: ${msg}`
          );
        }
      }
    );
  } catch (err) {
    writeCache(true);
    if (err instanceof GraphSyncError) {
      throw new Error(
        `${err.message}\n[agent-brain] ${err.totals.chunks_sent}/${err.totals.chunks_total} parça kaydedildi; 'agent-brain index' yeniden çalıştırılınca kalan dosyalardan devam eder.`
      );
    }
    throw err;
  }
  writeCache(true);

  if (res.implements_dropped) {
    console.warn(
      "[agent-brain] Uyarı: worker 'implements' kenar türünü tanımıyor (eski sürüm); bu kenarlar gönderilmedi. Worker güncellenince 'agent-brain index' bu dosyaları yeniden gönderir."
    );
  }
  if (!hasFilesFlag(flags) || flags["since-brain"]) await recordCodeMapHead(client, config.defaultBranch, cwd, tip);
  console.log(
    `[agent-brain] Kod grafı senkronize edildi (${res.chunks_sent} parça${res.retries ? `, ${res.retries} yeniden deneme` : ""}): ${res.upserted_nodes} düğüm, ${res.skipped_unchanged} değişmemiş, ${res.upserted_edges} kenar, ${res.deleted_nodes} silinen, ${res.stale_memories_marked} bayat hafıza, ${res.vector_indexed} code_map vektörü.`
  );
}

async function cmdPublishSkeleton(
  positionals: string[],
  flags: Record<string, string | boolean>
): Promise<void> {
  const contractId = positionals[0];
  const rawFiles = positionals.slice(1);
  if (!contractId || rawFiles.length === 0) {
    throw new Error("Kullanım: agent-brain publish-skeleton <contract-id> <dosya1> [dosya2...]");
  }

  const cwd = process.cwd();
  const config = loadProjectConfig(cwd);
  const client = createClientFromEnv(config, flags);

  // Paths are given relative to where the user typed the command; store them repo-relative.
  const files = rawFiles.map((f) => {
    const abs = path.resolve(invocationCwd, f);
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
      throw new Error(`İskelet dosyası bulunamadı: ${f}`);
    }
    const rel = path.relative(cwd, abs).split(path.sep).join("/");
    if (rel.startsWith("../") || path.isAbsolute(rel)) {
      throw new Error(`İskelet dosyası depo dışında: ${f}`);
    }
    return rel;
  });

  // Run typecheck before landing skeleton files
  const typecheckCmd =
    typeof flags.typecheck === "string" ? flags.typecheck : detectTypecheckCommand(cwd);
  if (!flags["skip-typecheck"]) {
    console.log(`[agent-brain] İskelet tip kontrolü çalıştırılıyor: ${typecheckCmd}`);
    const tc = await runShellCommand(typecheckCmd, cwd);
    if (!tc.ok) {
      throw new Error(`İskelet tip kontrolü başarısız oldu (exit=${tc.exitCode}).`);
    }
  }

  if (!hasOriginRemote(cwd)) {
    throw new Error("publish-skeleton için 'origin' uzak deposu gerekli (iskelet origin/main üzerine ayrı commit olarak iner).");
  }

  const message = `chore(skeleton): publish contract ${contractId} types`;
  const sessionId = defaultSessionId(flags);
  const classification = classifyChangedFiles(config, files);
  const maxAttempts = 3;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    // Build the commit on top of the freshest origin/<default>, with ONLY the named files,
    // in a temporary worktree: the rest of the current branch is never pushed.
    runGit(["fetch", "origin", config.defaultBranch], cwd);
    const isolated = buildIsolatedCommit(cwd, `origin/${config.defaultBranch}`, files, message);
    try {
      console.log(
        `[agent-brain] İskelet commit'i ${isolated.commitSha ? isolated.commitSha.slice(0, 8) : "(değişiklik yok, zaten main'de)"} ← origin/${config.defaultBranch} ${isolated.upstreamSha.slice(0, 8)} | dosyalar: ${files.join(", ")}`
      );
      if (flags["no-push"]) {
        console.log("[agent-brain] --no-push: commit oluşturuldu ama itilmedi, sunucu bilgilendirilmedi.");
        return;
      }

      let landedSha: string;
      if (!isolated.commitSha) {
        landedSha = isolated.upstreamSha;
      } else {
        let result: Awaited<ReturnType<typeof attemptLanding>>;
        try {
          result = await attemptLanding({
            api: client,
            cwd,
            defaultBranch: config.defaultBranch,
            sessionId,
            laneId: classification.primaryLane.id,
            baseSha: isolated.upstreamSha,
            originMainSha: isolated.upstreamSha,
            changedFiles: files,
            tokenTtlSeconds: config.landingTokenTtlSeconds,
            push: (hooks) => isolated.push(hooks)
          });
        } catch (err) {
          // main moved between fetch and push: rebuild on the new tip and try again
          if (err instanceof GitCommandError && /rejected|fetch first|non-fast-forward/i.test(err.stderr) && attempt < maxAttempts) {
            console.warn("[agent-brain] main ilerlemiş; iskelet commit'i yeni uç üzerine yeniden kuruluyor...");
            continue;
          }
          throw err;
        }
        if (result.kind === "reverify") {
          console.warn(`[agent-brain] Yeniden doğrulama: ${result.reason}; iskelet yeniden kuruluyor...`);
          continue;
        }
        if (result.kind !== "landed") return;
        landedSha = result.landedSha;
      }

      const res = await client.markContractSkeletonLanded({
        contract_id: contractId,
        skeleton_sha: landedSha,
        files,
        session_id: sessionId
      });
      console.log(
        `[agent-brain] İskelet '${res.contract.contract_id}' main'e indi (${landedSha.slice(0, 8)}). Bildirilen aboneler: ${res.notified_tasks.join(", ") || "yok"}`
      );
      return;
    } finally {
      isolated.cleanup();
    }
  }
  throw new Error(`İskelet ${maxAttempts} denemede main'e indirilemedi.`);
}

async function cmdDaemon(flags: Record<string, string | boolean>): Promise<void> {
  const cwd = process.cwd();
  const config = loadProjectConfig(cwd);
  const client = createClientFromEnv(config, flags);
  const taskId = typeof flags.task === "string" ? flags.task : undefined;

  const globalProfile = readGlobalProfile();
  const baseUrl = (
    (typeof flags.url === "string" ? flags.url : undefined) ??
    process.env.AGENT_BRAIN_URL ??
    config.workerUrl ??
    globalProfile?.defaultWorkerUrl ??
    DEFAULT_WORKER_URL
  ).replace(/\/+$/, "");

  const token =
    (typeof flags["api-key"] === "string" ? flags["api-key"] : undefined) ??
    process.env.BRAIN_API_KEY ??
    "";

  await client.registerWakeTarget({
    target_id: `daemon_${os.hostname()}_${taskId ?? "all"}`,
    task_id: taskId,
    kind: "daemon_ws",
    events: ["DEPENDENCY_READY", "AGENT_QUESTION", "AGENT_REPLY", "WAKE_TASK"]
  });

  const wsUrl =
    baseUrl.replace(/^http:/, "ws:").replace(/^https:/, "wss:") +
    `/ws/${encodeURIComponent(config.projectId)}`;

  console.log(
    `[agent-brain daemon] Canlı uyandırma dinleyicisi başlatıldı (${wsUrl}, görev=${taskId ?? "tümü"})...`
  );

  let attempt = 0;
  const connectLoop = () => {
    const ws = new WebSocket(wsUrl);
    ws.addEventListener("open", () => {
      attempt = 0;
      ws.send(JSON.stringify({ type: "AUTH", token }));
      console.log("[agent-brain daemon] WebSocket bağlantısı kuruldu (AUTH gönderildi).");
    });
    ws.addEventListener("message", (ev) => {
      try {
        const msg = JSON.parse(String(ev.data)) as { type?: string; data?: Record<string, unknown> };
        if (msg.type === "WAKE" && msg.data) {
          const targetTask = msg.data.task_id;
          if (!taskId || !targetTask || targetTask === taskId) {
            console.log(
              `\n[WAKE] [${String(msg.data.event_type)}] görev=${String(targetTask ?? "all")} -> ${String(msg.data.summary ?? "")}`
            );
          }
        } else if (msg.type === "EVENT" && msg.data) {
          console.log(
            `[EVENT] [${String(msg.data.event_type)}] ${String(msg.data.summary ?? "")}`
          );
        }
      } catch {
        // ignore malformed frames
      }
    });
    ws.addEventListener("close", () => {
      attempt++;
      const delayMs = Math.min(30_000, 1000 * Math.pow(2, Math.min(attempt, 5)));
      console.warn(`[agent-brain daemon] Bağlantı koptu; ${delayMs}ms sonra yeniden bağlanılıyor...`);
      setTimeout(connectLoop, delayMs);
    });
    ws.addEventListener("error", () => {
      // close event handles reconnect
    });
  };

  connectLoop();
  // Keep daemon alive
  await new Promise(() => {});
}

async function cmdChannel(flags: Record<string, string | boolean>): Promise<void> {
  const cwd = process.cwd();
  const config = loadProjectConfig(cwd);
  const taskId = typeof flags.task === "string" ? flags.task : undefined;
  const globalProfile = readGlobalProfile();
  const baseUrl = (
    (typeof flags.url === "string" ? flags.url : undefined) ??
    process.env.AGENT_BRAIN_URL ??
    config.workerUrl ??
    globalProfile?.defaultWorkerUrl ??
    DEFAULT_WORKER_URL
  ).replace(/\/+$/, "");

  const token =
    (typeof flags["api-key"] === "string" ? flags["api-key"] : undefined) ??
    process.env.BRAIN_API_KEY ??
    "";

  const wsUrl =
    baseUrl.replace(/^http:/, "ws:").replace(/^https:/, "wss:") +
    `/ws/${encodeURIComponent(config.projectId)}`;

  await runClaudeChannelBridge({
    wsUrl,
    token,
    projectId: config.projectId,
    taskFilter: taskId
  });
}

async function cmdWakeRegister(flags: Record<string, string | boolean>): Promise<void> {
  const cwd = process.cwd();
  const config = loadProjectConfig(cwd);
  const client = createClientFromEnv(config, flags);

  const kindRaw = typeof flags.kind === "string" ? flags.kind : "claude_routine";
  if (kindRaw !== "claude_routine" && kindRaw !== "webhook" && kindRaw !== "daemon_ws") {
    throw new Error("Geçersiz --kind değeri. Kullanılabilir: claude_routine, webhook, daemon_ws");
  }

  const endpointUrl = typeof flags.url === "string" ? flags.url : undefined;
  if ((kindRaw === "claude_routine" || kindRaw === "webhook") && !endpointUrl) {
    throw new Error(
      `--kind ${kindRaw} için --url zorunludur (örn. https://api.anthropic.com/v1/claude_code/routines/<routine_id>/fire).`
    );
  }

  const taskId = typeof flags.task === "string" ? flags.task : undefined;
  const targetId = typeof flags.id === "string" ? flags.id : undefined;
  const secretEnv =
    typeof flags["secret-env"] === "string"
      ? flags["secret-env"]
      : kindRaw === "claude_routine"
        ? "CLAUDE_ROUTINE_TOKEN"
        : "WAKE_WEBHOOK_SECRET";
  const events =
    typeof flags.events === "string"
      ? flags.events
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean)
      : undefined;

  const rec = await client.registerWakeTarget({
    target_id: targetId,
    task_id: taskId,
    kind: kindRaw,
    endpoint_url: endpointUrl,
    secret_header_env: secretEnv,
    events
  });

  console.log(`[agent-brain] Uyandırma hedefi kaydedildi: ${rec.target_id} (kind=${rec.kind})`);
  if (rec.endpoint_url) {
    console.log(`  endpoint: ${rec.endpoint_url}`);
  }
  if (kindRaw === "claude_routine") {
    console.log(
      `  not: Cloudflare Worker'da 'wrangler secret put ${secretEnv}' ile Claude Routine Bearer token'ını (sk-ant-oat01-...) tanımlayın.`
    );
  }
}

async function cmdDoctor(flags: Record<string, string | boolean>): Promise<void> {
  const cwd = process.cwd();
  const GREEN = "\x1b[32m";
  const RED = "\x1b[31m";
  const YELLOW = "\x1b[33m";
  const RESET = "\x1b[0m";

  let failures = 0;
  const pass = (label: string, detail: string) =>
    console.log(`${GREEN}[PASS]${RESET} ${label}: ${detail}`);
  const fail = (label: string, detail: string) => {
    failures++;
    console.log(`${RED}[FAIL]${RESET} ${label}: ${detail}`);
  };
  const warn = (label: string, detail: string) =>
    console.log(`${YELLOW}[WARN]${RESET} ${label}: ${detail}`);

  console.log("\n=== AGENTBRAIN DOCTOR ===");

  // 1. BRAIN_API_KEY env var
  const apiKey =
    (typeof flags["api-key"] === "string" ? flags["api-key"] : undefined) ??
    process.env.BRAIN_API_KEY ??
    "";
  if (apiKey) {
    pass("BRAIN_API_KEY", `tanımlı (uzunluk: ${apiKey.length} karakter)`);
  } else {
    fail("BRAIN_API_KEY", "tanımlı değil ('agent-brain setup' çalıştırın)");
  }

  // 2. Global profile (~/.agent-brain/config.json)
  const globalProfile = readGlobalProfile();
  if (globalProfile?.defaultWorkerUrl) {
    pass("Global Config", `${getGlobalConfigPath()} -> ${globalProfile.defaultWorkerUrl}`);
    if (globalProfile.defaultClaudeRoutineUrl) {
      pass("Claude Routine (Bulut Uyandırma)", globalProfile.defaultClaudeRoutineUrl);
    }
  } else {
    warn("Global Config", `${getGlobalConfigPath()} bulunamadı ('agent-brain setup' önerilir)`);
  }

  // 3. Project .agent-brain.json
  let projectConfig: AgentBrainConfig | null = null;
  try {
    projectConfig = loadProjectConfig(cwd);
    pass(
      ".agent-brain.json",
      `projectId=${projectConfig.projectId}, şeritler=[${projectConfig.lanes.map((l) => l.id).join(", ")}]`
    );
  } catch (err) {
    warn(".agent-brain.json", err instanceof Error ? err.message : String(err));
  }

  const effectiveUrl =
    (typeof flags.url === "string" ? flags.url : undefined) ??
    process.env.AGENT_BRAIN_URL ??
    projectConfig?.workerUrl ??
    globalProfile?.defaultWorkerUrl ??
    "";

  // 4. Live /health check
  if (!effectiveUrl || effectiveUrl.includes("<your-subdomain>")) {
    fail("Canlı /health", "geçerli Worker URL bulunamadı");
  } else {
    try {
      const healthRes = await fetch(`${effectiveUrl.replace(/\/+$/, "")}/health`);
      if (healthRes.ok) {
        const body = (await healthRes.json()) as { ok?: boolean; version?: string };
        if (body.ok) {
          pass("Canlı /health", `${effectiveUrl}/health -> 200 OK (v${body.version ?? "?"})`);
        } else {
          fail("Canlı /health", "yanıt ok=false döndü");
        }
      } else {
        fail("Canlı /health", `HTTP ${healthRes.status}`);
      }
    } catch (err) {
      fail("Canlı /health", err instanceof Error ? err.message : String(err));
    }
  }

  // 5. Live Auth check (/api/:projectId/radar)
  if (effectiveUrl && !effectiveUrl.includes("<your-subdomain>") && apiKey) {
    const pid = projectConfig?.projectId ?? "doctor-check";
    try {
      const client = new BrainClient({ baseUrl: effectiveUrl, projectId: pid, apiKey });
      const radar = await client.getRadar();
      pass("Canlı Auth (/radar)", `200 OK (aktif oturum: ${radar.active_sessions.length})`);
    } catch (err) {
      fail("Canlı Auth (/radar)", err instanceof Error ? err.message : String(err));
    }
  } else {
    fail("Canlı Auth (/radar)", "Worker URL veya BRAIN_API_KEY eksik olduğu için doğrulanamadı");
  }

  // 5b. Authenticated hook probe (#45): the exact path Claude Code's HTTP hooks call. A GET is used
  // so nothing is recorded: the worker checks the Bearer key first (401 when wrong) and only then
  // rejects the method (405), so 405 proves "reachable + key accepted" with no side effects.
  if (effectiveUrl && !effectiveUrl.includes("<your-subdomain>") && apiKey) {
    const pid = projectConfig?.projectId ?? "doctor-check";
    const hookUrl = `${effectiveUrl.replace(/\/+$/, "")}/hooks/${pid}/session-start`;
    try {
      const hookRes = await fetch(hookUrl, { method: "GET", headers: { Authorization: `Bearer ${apiKey}` } });
      if (hookRes.status === 401 || hookRes.status === 403) {
        fail("Canlı hook (/hooks)", `${hookUrl} -> HTTP ${hookRes.status}: anahtar hook ucunda reddedildi`);
      } else if (hookRes.status === 405 || hookRes.ok) {
        pass("Canlı hook (/hooks)", `${hookUrl} -> erişilebilir, anahtar kabul edildi (HTTP ${hookRes.status})`);
      } else {
        warn("Canlı hook (/hooks)", `${hookUrl} -> beklenmeyen HTTP ${hookRes.status}`);
      }
    } catch (err) {
      fail("Canlı hook (/hooks)", err instanceof Error ? err.message : String(err));
    }
  }

  // 5c. Tools the lanes need (#45): git always, deno for the Supabase functions lane, and every
  // package.json script a lane's testCommand runs.
  const gitBin = findOnPath("git");
  if (gitBin) pass("git", gitBin);
  else fail("git", "PATH üzerinde bulunamadı (land/handoff/worktree çalışmaz)");
  if (projectConfig) {
    const needsDeno = projectConfig.lanes.some((l) => l.paths.some((p) => p.startsWith("supabase/functions")));
    if (needsDeno) {
      const denoBin = findOnPath("deno");
      if (denoBin) pass("deno", denoBin);
      else warn("deno", "PATH üzerinde bulunamadı (functions şeridinin tip kontrolü land sırasında başarısız olur)");
    }
    const laneWarnings = checkLaneCommands(cwd, projectConfig.lanes).filter((w) => !/'deno'/.test(w) || !needsDeno);
    if (laneWarnings.length === 0) {
      pass("Şerit komutları", projectConfig.lanes.map((l) => `${l.id}: ${l.testCommand}`).join(" | "));
    } else {
      for (const w of laneWarnings) warn("Şerit komutları", w);
    }
  }

  // 6. .claude/settings.json allowedHttpHookUrls match
  const claudeSettingsPath = path.join(cwd, ".claude", "settings.json");
  if (fs.existsSync(claudeSettingsPath)) {
    try {
      const raw = fs.readFileSync(claudeSettingsPath, "utf8").replace(/^\uFEFF/, "");
      const parsed = JSON.parse(raw) as {
        allowedHttpHookUrls?: string[];
        httpHookAllowedEnvVars?: string[];
      };
      const expectedHookPrefix = effectiveUrl
        ? `${effectiveUrl.replace(/\/+$/, "")}/hooks/*`
        : "";
      const hasUrlMatch =
        expectedHookPrefix.length > 0 &&
        Array.isArray(parsed.allowedHttpHookUrls) &&
        parsed.allowedHttpHookUrls.some(
          (u) => u === expectedHookPrefix || u.startsWith(effectiveUrl.replace(/\/+$/, ""))
        );
      const hasEnvAllow =
        Array.isArray(parsed.httpHookAllowedEnvVars) &&
        parsed.httpHookAllowedEnvVars.includes("BRAIN_API_KEY");

      const settingsHooks = (parsed as { hooks?: Record<string, Array<{ hooks?: unknown[] }>> }).hooks ?? {};
      const commandEvents = Object.entries(settingsHooks)
        .filter(([, groups]) =>
          Array.isArray(groups) &&
          groups.some((g) => Array.isArray(g?.hooks) && g.hooks.some((h) => isAgentBrainHook(h) && (h as { type?: string }).type === "command"))
        )
        .map(([event]) => event);
      const scriptExists = fs.existsSync(path.join(cwd, HOOK_SCRIPT_REL_PATH));
      if (commandEvents.length > 0) {
        // Command hooks (current template): no HTTP allow-lists needed; the script must exist.
        if (!scriptExists) {
          fail(".claude/settings.json", `${HOOK_SCRIPT_REL_PATH} bulunamadı ('agent-brain init' yeniden yazar)`);
        } else if (!commandEvents.includes("SessionStart") || !commandEvents.includes("SessionEnd")) {
          warn(".claude/settings.json", `AgentBrain kancaları eksik (${commandEvents.join(", ")}); 'agent-brain init' ile güncelleyin`);
        } else {
          pass(".claude/settings.json", `AgentBrain komut kancaları: ${commandEvents.join(", ")}`);
        }
        // Idle-session waker: a Stop command hook with asyncRewake plus its script.
        const stopGroups = Array.isArray(settingsHooks.Stop) ? settingsHooks.Stop : [];
        const wakeHookInstalled = stopGroups.some(
          (g) =>
            Array.isArray(g?.hooks) &&
            g.hooks.some(
              (h) =>
                isAgentBrainHook(h) &&
                (h as { asyncRewake?: boolean }).asyncRewake === true &&
                JSON.stringify((h as { args?: unknown }).args ?? []).includes("agent-brain-wake.mjs")
            )
        );
        if (!wakeHookInstalled) {
          warn("Uyandırıcı", "Stop kancasında asyncRewake uyandırıcısı yok: boştaki oturuma gelen soru bir sonraki araç adımına kadar beklemez; 'agent-brain init' ile ekleyin");
        } else if (!fs.existsSync(path.join(cwd, WAKE_SCRIPT_REL_PATH))) {
          fail("Uyandırıcı", `${WAKE_SCRIPT_REL_PATH} bulunamadı ('agent-brain init' yeniden yazar)`);
        } else if (process.env.AGENT_BRAIN_WAKE === "0") {
          warn("Uyandırıcı", "AGENT_BRAIN_WAKE=0: uyandırıcı bu ortamda kapalı");
        } else {
          pass("Uyandırıcı", "Stop + asyncRewake kurulu (kapatmak için AGENT_BRAIN_WAKE=0)");
        }
      } else if (hasUrlMatch && hasEnvAllow) {
        warn(
          ".claude/settings.json",
          "eski HTTP kancaları: SessionStart HTTP kancası Claude Code'da çalışmaz; 'agent-brain init' ile komut kancalarına geçin"
        );
      } else {
        fail(
          ".claude/settings.json",
          `allowedHttpHookUrls=${JSON.stringify(parsed.allowedHttpHookUrls ?? [])}, httpHookAllowedEnvVars=${JSON.stringify(parsed.httpHookAllowedEnvVars ?? [])}`
        );
      }
    } catch (err) {
      fail(".claude/settings.json", `JSON okunamadı: ${err instanceof Error ? err.message : String(err)}`);
    }
  } else {
    warn(".claude/settings.json", "bulunamadı ('agent-brain init' ile oluşturulabilir)");
  }

  // 7. Git status check
  const gitTop = tryRunGit(["rev-parse", "--show-toplevel"], cwd);
  if (!gitTop) {
    warn("Git Durumu", "bu dizin bir Git deposu değil");
  } else {
    const branch = getCurrentBranch(cwd);
    const hasOrigin = hasOriginRemote(cwd);
    const dirtyLines = (tryRunGit(["status", "--porcelain"], cwd) ?? "")
      .split(/\r?\n/)
      .filter(Boolean).length;
    pass(
      "Git Durumu",
      `dal=${branch}, origin=${hasOrigin ? "var" : "yok"}, bekleyen değişiklik=${dirtyLines}`
    );
  }
  if (gitTop) {
    if (isLocalStateGitignored(cwd)) {
      pass(".agent-brain-local/", ".gitignore ile yok sayılıyor");
    } else {
      fail(".agent-brain-local/", "git tarafından yok sayılmıyor (kimlik/önbellek dosyaları commit'lenebilir; 'agent-brain init' ekler)");
    }
  }

  console.log("");
  if (failures > 0) {
    console.log(`${RED}[agent-brain doctor] ${failures} kritik kontrol başarısız.${RESET}`);
    process.exitCode = 1;
  } else {
    console.log(`${GREEN}[agent-brain doctor] Tüm kritik kontroller geçti!${RESET}`);
  }
}

function printHelp(): void {
  console.log(`AgentBrain CLI — Çoklu-Ajan Merkezi Beyin ve PR'sız Paralel İniş Aracı

Kullanım:
  agent-brain setup [--url <worker-url>] [--api-key <key>] [--routine-url <url>] [--routine-token <token>] [--deploy] [--no-persist-key] [--yes]
  agent-brain init [--project <id>] [--url <worker-url>] [--routine-url <url>] [--skip-migrate] [--redetect-lanes] [--redetect-flows] [--yes]
  agent-brain doctor [--url <worker-url>]
  agent-brain worktree <task-id> [--base <branch>]
  agent-brain status [--scope <path>]
  agent-brain handoff <task-id> [--goal <metin>] [--next <adım>] [--profile <dir>]
  agent-brain resume <task-id> [--apply-patch]
  agent-brain land [--session <id>] [--task <id>] [--override-reason <metin>] [--dry-run] [--chunk-files 25]
  agent-brain index [--full] [--since-brain] [--files a.ts,b.ts] [--chunk-files 25]
  agent-brain publish-skeleton <contract-id> <dosya1> [dosya2...]
  agent-brain daemon [--task <id>]
  agent-brain channel [--task <id>]
  agent-brain wake-register --kind <claude_routine|webhook|daemon_ws> --url <endpoint> [--task <id>] [--secret-env <NAME>]
  agent-brain migrate-memory [--from <dosya|klasör>] [--from-beyin [<beyin.db|klasör>]] [--claude-config-dir <dizin>] [--dry-run] [--yes]
  agent-brain migrate-tasks [--from-beyin <beyin.db|klasör>] [--max-age-days 30] [--dry-run] [--yes]
  agent-brain config-sync

Ortam Değişkenleri:
  BRAIN_API_KEY          Worker Bearer API anahtarı (zorunlu)
  AGENT_BRAIN_URL        Worker URL (.agent-brain.json içindeki workerUrl değerini ezer)
  AGENT_BRAIN_SESSION_ID Oturum kimliği
`);
}

/** Commands that do not operate on a repository (they never change directory). */
const NON_REPO_COMMANDS = new Set(["setup", "help", "--help", "-h"]);

async function main(): Promise<void> {
  const { command, positionals, flags } = parseArgs(process.argv.slice(2));
  // Yardım ve bilinmeyen bayrak, komut hiçbir şey yapmadan ÖNCE (land --help gerçek iniş başlatıyordu).
  if (yardimIstendi(command, positionals, flags)) {
    printHelp();
    return;
  }
  const bilinmeyen = bilinmeyenBayraklar(command, flags);
  if (bilinmeyen.length) throw new Error(bilinmeyenBayrakMesaji(command, bilinmeyen));
  // #44: every repo command works from the repository root (`git rev-parse --show-toplevel`),
  // whatever subdirectory it was started in. Outside git the current directory is used.
  invocationCwd = process.cwd();
  if (!NON_REPO_COMMANDS.has(command)) {
    const root = tryRunGit(["rev-parse", "--show-toplevel"], invocationCwd);
    if (root && path.resolve(root) !== path.resolve(invocationCwd)) {
      process.chdir(root);
    }
  }
  switch (command) {
    case "setup":
      await cmdSetup(flags);
      break;
    case "init":
      await cmdInit(flags);
      break;
    case "doctor":
      await cmdDoctor(flags);
      break;
    case "worktree":
      await cmdWorktree(positionals, flags);
      break;
    case "status":
      await cmdStatus(flags);
      break;
    case "handoff":
      await cmdHandoff(positionals, flags);
      break;
    case "resume":
      await cmdResume(positionals, flags);
      break;
    case "land":
      await cmdLand(flags);
      break;
    case "index":
      await cmdIndex(flags);
      break;
    case "publish-skeleton":
      await cmdPublishSkeleton(positionals, flags);
      break;
    case "daemon":
      await cmdDaemon(flags);
      break;
    case "channel":
      await cmdChannel(flags);
      break;
    case "wake-register":
      await cmdWakeRegister(flags);
      break;
    case "migrate-memory":
      await cmdMigrateMemory(flags);
      break;
    case "migrate-tasks":
      await cmdMigrateTasks(flags);
      break;
    case "config-sync":
      await cmdConfigSync(flags);
      break;
    default:
      printHelp();
      break;
  }
}

main().catch((err) => {
  console.error(`[agent-brain] HATA: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
});
