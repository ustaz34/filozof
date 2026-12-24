#!/usr/bin/env node
import { diffInterfaces, gitFileReader } from "./api-diff.js";
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline/promises";
import {
  type AgentBrainConfig,
  AGENT_BRAIN_RULES_BODY_EN,
  AGENT_BRAIN_RULE_START,
  AgentBrainConfigSchema,
  DEFAULT_AGENT_BRAIN_RULES_BODY,
  type HandoffPhase,
  type HandoffSnapshot,
  type MemoryMigrationCandidate,
  HOOK_SCRIPT_VERSION,
  classifyChangedFiles,
  memoryCandidatesFromNote,
  redactSecrets,
  removeManagedRuleBlock,
  upsertManagedRuleBlock,
  type Lang,
  asLang,
  lang,
  plural,
  say
} from "@agent-brain/shared";
import { exportProject, importProject } from "./backup.js";
import { runClaudeChannelBridge } from "./channel.js";
import { AgentBrainApiError, BrainClient } from "./client.js";
import { DEFAULT_WAIT_MS, attemptLanding, deriveTaskIdFromBranch, flushPushedLandings, persistently } from "./land.js";
import { checkLaneCommands, detectProjectLanes, lanesNobodyRuns, detectTypecheckCommand, findOnPath, inferProjectSlug } from "./detect.js";
import { ORTAK_BEYIN_DOMAIN_DIR, detectProjectFlows } from "./flows-detect.js";
import {
  applySentChunk,
  buildGraphSyncChunks,
  GRAPH_SYNC_TIMEOUT_MS,
  GraphSyncError,
  type GraphSyncTotals,
  type IndexCacheEntry,
  importsOfFiles,
  initialProgressCache,
  isIndexable,
  scanProjectCodeGraph,
  sendGraphSyncChunks
} from "./indexer.js";
import { removeClaudeSettings, removeMcpJson, withoutR2,
  claudeConfigRoots,
  claudeProjectMemoryDirs,
  collectMarkdownFiles,
  encodeClaudeProjectDir,
  mergeAgentBrainConfig,
  isAgentBrainHook,
  mergeClaudeSettings,
  mergeMcpJson,
  memoryNoteTitle,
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
import { packRecords } from "./affected.js";
import { formatUsage } from "./usage-report.js";
import { recoverWork, runWorkBackup } from "./work-backup.js";
import { startCheckWatch } from "./release-checks.js";
import { laneRun, worktreeSteps } from "./project-guards.js";
import { isPlainName, plainText, resumeText } from "./resume-text.js";
import { deployBrain } from "./setup-deploy.js";
import { needsPerson, speaker, weakenedBy } from "./test-gate.js";
import {
  getRepoRoot,
  GitCommandError,
  WipCommitError,
  applyPatchText,
  buildIsolatedCommit,
  captureHandoffPatch,
  commitAndPushWipBranch,
  createTaskWorktree,
  defaultBranchProblem,
  detectDefaultBranch,
  ensureLocalStateGitignored,
  getBaseMainSha,
  getChangedFilesAgainstBase,
  getCurrentBranch,
  getHeadSha,
  isLocalStateGitignored,
  getOriginMainSha,
  splitNul,
  hasOriginRemote,
  secretsToShare,
  rebaseOrAbort,
  refuseHalfRebase,
  refuseRemoved,
  remoteProblem,
  uncommittedMessage,
  runGit,
  getDirtyPaths,
  runShellCommand,
  tryRunGit,
  uncommittedFiles,
  wipBranchName,
  noWindow
} from "./git.js";
import {
  acquireTestLock,
  dropUnignoredReport,
  runLaneCommand,
  runReportedLane,
  runsTests,
  sweepDeadBaselines,
  untestedLaneFiles
} from "./baseline.js";
import { computeWorkers, fillWorkers, runInterruptCleanups, usesWorkers } from "./resources.js";
import {
  getGlobalConfigPath,
  getKeyEnvFilePath,
  persistBrainApiKeyToOsEnv,
  readGlobalProfile,
  readLocalCredentialsHint,
  trustWorkerUrl,
  untrustedWorkerReason,
  unusableWorkerReason,
  writeGlobalProfile
} from "./profile.js";
import { setLang, userLang } from "./lang.js";
import { KOMUT_BAYRAKLARI, bilinmeyenBayraklar, bilinmeyenBayrakMesaji, parseArgs, yardimIstendi } from "./flags.js";

const DEFAULT_WORKER_URL = "https://agent-brain-worker.<your-subdomain>.workers.dev";

/** Directory the user ran the command in (user-supplied relative paths resolve against it). */
let invocationCwd = process.cwd();

function loadProjectConfig(cwd: string = process.cwd()): AgentBrainConfig {
  const configPath = path.join(cwd, ".agent-brain.json");
  if (!fs.existsSync(configPath)) {
    throw new Error(
      say(
        `.agent-brain.json bulunamadı (${configPath}). Önce 'trunkmates init' çalıştırın.`,
        `.agent-brain.json was not found (${configPath}). Run 'trunkmates init' first.`
      )
    );
  }
  const rawText = fs.readFileSync(configPath, "utf8").replace(/^\uFEFF/, "");
  // People edit this file by hand (lanes[].testCommand): say what is wrong in it, not what the validator saw.
  const unreadable = (why: string) => new Error(say(`.agent-brain.json okunamadı (${configPath}): ${why}`, `.agent-brain.json could not be read (${configPath}): ${why}`));
  let raw: unknown;
  try {
    raw = JSON.parse(rawText);
  } catch (e) {
    throw unreadable(say(`geçerli JSON değil: ${(e as Error).message}`, `not valid JSON: ${(e as Error).message}`));
  }
  const parsed = AgentBrainConfigSchema.safeParse(raw);
  if (!parsed.success) throw unreadable(parsed.error.issues.slice(0, 5).map((i) => `${i.path.join(".") || say("dosya", "file")}: ${i.message}`).join("; "));
  return parsed.data;
}

/**
 * The brain this command talks to. An address given by the user (--url, AGENT_BRAIN_URL) is used as it
 * is; one that comes from the repository must be the user's own (see untrustedWorkerReason).
 */
function resolveWorkerUrl(fromRepo: string | undefined, flags: Record<string, string | boolean>): string {
  const explicit = (typeof flags.url === "string" ? flags.url : undefined) ?? (process.env.AGENT_BRAIN_URL || undefined);
  const url = (explicit ?? fromRepo ?? readGlobalProfile()?.defaultWorkerUrl ?? DEFAULT_WORKER_URL).replace(/\/+$/, "");
  const reason = explicit ? null : untrustedWorkerReason(url);
  if (reason) throw new Error(reason);
  return url;
}

function createClientFromEnv(
  config: AgentBrainConfig,
  flags: Record<string, string | boolean>
): BrainClient {
  const baseUrl = resolveWorkerUrl(config.workerUrl, flags);

  const apiKey =
    (typeof flags["api-key"] === "string" ? flags["api-key"] : undefined) ??
    process.env.BRAIN_API_KEY ??
    "";

  if (!apiKey) {
    throw new Error(
      say(
        "BRAIN_API_KEY ortam değişkeni (veya --api-key parametresi) tanımlı değil. Önce 'trunkmates setup' çalıştırın.",
        "The environment variable BRAIN_API_KEY (or the --api-key flag) is not set. Run 'trunkmates setup' first."
      )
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
    (process.env.AGENT_BRAIN_URL || undefined) ??
    existingProfile?.defaultWorkerUrl ??
    localHint?.workerUrl ??
    "";

  let apiKey =
    (typeof flags["api-key"] === "string" ? flags["api-key"].trim() : undefined) ??
    process.env.BRAIN_API_KEY ??
    localHint?.brainApiKey ??
    "";

  if (doDeploy) {
    console.log(say(
      "[trunkmates] --deploy akışı başlatılıyor (Vectorize + Secrets + Worker deploy)...",
      "[trunkmates] Starting --deploy (Vectorize + secrets + Worker)..."
    ));
    const deployed = await deployBrain(cwd, { apiKey, newKey: typeof flags["api-key"] === "string" });
    apiKey = deployed.apiKey;
    // The address this machine remembers may be of another account's brain; an own domain of this one is kept.
    const asked = typeof flags.url === "string" || Boolean(process.env.AGENT_BRAIN_URL);
    if (deployed.workerUrl && !asked && (deployed.isNew || !workerUrl || /\.workers\.dev\/*$/.test(workerUrl))) workerUrl = deployed.workerUrl;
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
      const uAns = await rl.question(`Trunkmates Worker URL [${defaultUrlHint}]: `);
      workerUrl = (uAns.trim() || workerUrl || DEFAULT_WORKER_URL).replace(/\/+$/, "");

      const keyHint = apiKey ? say("(mevcut/önerilen değer korunacak)", "(the current/suggested value is kept)") : say("(zorunlu)", "(required)");
      const kAns = await rl.question(`BRAIN_API_KEY ${keyHint}: `);
      if (kAns.trim()) {
        apiKey = kAns.trim();
      }

      const routineHint = routineUrl ? `[${routineUrl}]` : say("(opsiyonel, geçmek için Enter)", "(optional, Enter to skip)");
      const rAns = await rl.question(`Claude Code Routine /fire URL ${routineHint}: `);
      if (rAns.trim()) {
        routineUrl = rAns.trim();
      }

      if (routineUrl && !routineToken) {
        const rtAns = await rl.question(
          say(
            "CLAUDE_ROUTINE_TOKEN (sk-ant-oat01-..., Cloudflare Secret olarak yüklenecek; geçmek için Enter): ",
            "CLAUDE_ROUTINE_TOKEN (sk-ant-oat01-..., stored as a Cloudflare secret; Enter to skip):"
          )
        );
        if (rtAns.trim()) {
          routineToken = rtAns.trim();
        }
      }
    } finally {
      rl.close();
    }
  }

  const unusable = workerUrl && !workerUrl.includes("<your-subdomain>") ? unusableWorkerReason(workerUrl) : null;
  if (unusable) throw new Error(say(`${unusable} Hiçbir şey kaydedilmedi.`, `${unusable} Nothing was saved.`));
  if (!workerUrl || workerUrl.includes("<your-subdomain>")) {
    throw new Error(
      say(
        "Geçerli bir Worker URL gerekli. Kullanım: trunkmates setup --url https://agent-brain-worker.<alt-alan-adi>.workers.dev --api-key <key>",
        "A valid Worker URL is required. Usage: trunkmates setup --url https://agent-brain-worker.<your-subdomain>.workers.dev --api-key <key>"
      )
    );
  }

  const savedProfile = writeGlobalProfile(
    workerUrl,
    undefined,
    routineUrl ? { defaultClaudeRoutineUrl: routineUrl } : undefined
  );
  console.log(say(`[trunkmates] Global profil kaydedildi: ${savedProfile.path}`, `[trunkmates] Global profile saved: ${savedProfile.path}`));
  console.log(`  defaultWorkerUrl: ${savedProfile.profile.defaultWorkerUrl}`);
  if (savedProfile.profile.defaultClaudeRoutineUrl) {
    console.log(`  defaultClaudeRoutineUrl: ${savedProfile.profile.defaultClaudeRoutineUrl}`);
  }

  if (routineToken) {
    const workerDir = path.join(cwd, "packages", "worker");
    if (fs.existsSync(path.join(workerDir, "wrangler.jsonc"))) {
      const secRes = spawnSync("npx", ["wrangler", "secret", "put", "CLAUDE_ROUTINE_TOKEN"], {
        ...noWindow,
        cwd: workerDir,
        input: `${routineToken}\n`,
        encoding: "utf8",
        shell: true
      });
      if (secRes.status === 0) {
        console.log(say("[trunkmates] Cloudflare Secret yüklendi: CLAUDE_ROUTINE_TOKEN", "[trunkmates] Cloudflare secret stored: CLAUDE_ROUTINE_TOKEN"));
      } else {
        console.warn(
          say(
            `[trunkmates] Uyarı: CLAUDE_ROUTINE_TOKEN yüklenemedi: ${(secRes.stderr ?? "").trim()}`,
            `[trunkmates] Warning: CLAUDE_ROUTINE_TOKEN could not be stored: ${(secRes.stderr ?? "").trim()}`
          )
        );
      }
    } else {
      console.log(
        say(
          "[trunkmates] İpucu: Worker klasöründe 'wrangler secret put CLAUDE_ROUTINE_TOKEN' çalıştırarak routine token'ını Cloudflare'e yükleyin.",
          "[trunkmates] Tip: run 'wrangler secret put CLAUDE_ROUTINE_TOKEN' in the Worker folder to store the routine token in Cloudflare."
        )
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
            ? say("Windows kullanıcı ortam değişkenine", "to your Windows user environment")
            : say(
              `${getKeyEnvFilePath()} dosyasına (izin 600; ${(process.env.SHELL ?? "").includes("zsh") ? "~/.zshrc" : "~/.bashrc"} yalnız bu dosyayı yükler)`,
              `to ${getKeyEnvFilePath()} (mode 600; ${(process.env.SHELL ?? "").includes("zsh") ? "~/.zshrc" : "~/.bashrc"} only loads that file)`
            );
        const ans = await rl.question(
          say(
            `BRAIN_API_KEY ${where} ŞİFRESİZ (düz metin) olarak kalıcı yazılsın mı? [E/h]: `,
            `Write BRAIN_API_KEY ${where} permanently, UNENCRYPTED (plain text)? [Y/n]:`
          )
        );
        if (["h", "hayir", say("hayır", "no"), "n", "no"].includes(ans.trim().toLowerCase())) {
          shouldPersistEnv = false;
        }
      } finally {
        rl.close();
      }
    }

    if (!shouldPersistEnv) {
      console.log(say(
        "[trunkmates] BRAIN_API_KEY diske yazılmadı; yalnız bu işlem boyunca geçerli. Yeni terminallerde kendiniz tanımlayın.",
        "[trunkmates] BRAIN_API_KEY was not written to disk; it is valid only while this command runs. Set it yourself in new terminals."
      ));
    } else {
      const persisted = persistBrainApiKeyToOsEnv(apiKey);
      console.log(
        say(
          `[trunkmates] BRAIN_API_KEY DÜZ METİN olarak kaydedildi: ${persisted.target} (${persisted.protection}).${persisted.rcPath ? ` ${persisted.rcPath} yalnız bu dosyayı yükler; anahtarın kendisi orada yok.` : ""}`,
          `[trunkmates] BRAIN_API_KEY was saved in PLAIN TEXT: ${persisted.target} (${persisted.protection}).${persisted.rcPath ? ` ${persisted.rcPath} only loads that file; the key itself is not in it.` : ""}`
        )
      );
      console.log(
        say(
          "[trunkmates] Diske yazılmasını istemiyorsanız: 'trunkmates setup --no-persist-key' ve BRAIN_API_KEY'i kendi gizli yöneticinizden ortam değişkeni olarak verin.",
          "[trunkmates] If you do not want it on disk: 'trunkmates setup --no-persist-key', and set BRAIN_API_KEY as an environment variable from your own secret manager."
        )
      );
      if (process.platform === "win32") {
        console.log(say(
          "[trunkmates] Not: Yeni açılacak terminallerde BRAIN_API_KEY otomatik yüklenecektir.",
          "[trunkmates] Note: new terminals load BRAIN_API_KEY by themselves."
        ));
      }
    }
  } else {
    console.log(
      say(
        "[trunkmates] Uyarı: BRAIN_API_KEY girilmedi; ortam değişkeni güncellenmedi.",
        "[trunkmates] Warning: no BRAIN_API_KEY was entered; the environment variable was not updated."
      )
    );
  }

  const allowedDomain = new URL(savedProfile.profile.defaultWorkerUrl).hostname;
  console.log(say(
    `[trunkmates] Hazır! Artık herhangi bir projede sadece 'trunkmates init' çalıştırabilirsiniz.`,
    "[trunkmates] Ready! From now on 'trunkmates init' is all you need in a project."
  ));
  console.log(`Claude Code Cloud Allowed Domain: ${allowedDomain}`);
}

function defaultSessionId(flags: Record<string, string | boolean>): string {
  if (typeof flags.session === "string" && flags.session.trim()) {
    return flags.session.trim();
  }
  return callerSessionId(flags) ?? `cli_${os.hostname()}_${process.pid}`;
}

/** The Claude Code session this command runs in (its Bash tool sets CLAUDE_CODE_SESSION_ID); null in a plain terminal. */
function callerSessionId(flags: Record<string, string | boolean>): string | null {
  if (typeof flags.session === "string" && flags.session.trim()) return flags.session.trim();
  return process.env.AGENT_BRAIN_SESSION_ID?.trim() || process.env.CLAUDE_CODE_SESSION_ID?.trim() || null;
}

async function cmdInit(flags: Record<string, string | boolean>): Promise<void> {
  const cwd = process.cwd();
  if (flags.lang !== undefined) {
    const said = asLang(flags.lang);
    if (!said) throw new Error(say("--lang yalnız tr ya da en alır. Hiçbir dosya yazılmadı.", "--lang takes tr or en only. No file was written."));
    setLang(said);
  }
  if (flags.remove) return removeSetup(cwd);
  assertSetupInside(cwd);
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
  let defaultBranch = typeof flags.branch === "string" ? flags.branch : (existingStr("defaultBranch") ?? detectDefaultBranch(cwd));
  let workerUrl =
    (typeof flags.url === "string" ? flags.url.trim() : undefined) ??
    existingStr("workerUrl") ??
    (process.env.AGENT_BRAIN_URL || undefined) ??
    globalProfile?.defaultWorkerUrl ??
    DEFAULT_WORKER_URL;
  workerUrl = workerUrl.replace(/\/+$/, "");
  // From the repository's own file: only the user's brain. What the user types or passes is their choice.
  // .mcp.json will send the key there as soon as there is one, so it is checked without a key, too.
  if (typeof flags.url !== "string" && workerUrl !== DEFAULT_WORKER_URL && existingStr("workerUrl")) {
    const reason = process.env.AGENT_BRAIN_URL?.replace(/\/+$/, "") === workerUrl ? null : untrustedWorkerReason(workerUrl);
    if (reason) throw new Error(reason);
  }

  if (!nonInteractive && process.stdin.isTTY) {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    try {
      const pAns = await rl.question(say(`Proje kimliği (projectId) [${projectId}]: `, `Project id (projectId) [${projectId}]:`));
      if (pAns.trim()) projectId = pAns.trim();

      const bAns = await rl.question(say(`Varsayılan dal (defaultBranch) [${defaultBranch}]: `, `Main branch (defaultBranch) [${defaultBranch}]:`));
      if (bAns.trim()) defaultBranch = bAns.trim();

      const uAns = await rl.question(`Trunkmates Worker URL [${workerUrl}]: `);
      if (uAns.trim()) workerUrl = uAns.trim().replace(/\/+$/, "");
    } finally {
      rl.close();
    }
  }

  if (workerUrl.includes("<your-subdomain>")) {
    throw new Error(
      say(
        "Bu bilgisayarda kayıtlı bir beyin (Worker adresi) yok. Hiçbir dosya yazılmadı.\n" +
        "  Yeni bir beyin kurmak ya da var olanı kaydetmek için: trunkmates setup\n" +
        "  Adresi biliyorsanız: trunkmates init --url https://<worker-adresi>",
        "This computer knows no brain (Worker address) yet. No file was written.\n  To create a brain or save an existing one: trunkmates setup\n  If you know the address: trunkmates init --url https://<worker-address>"
      )
    );
  }

  const initKey = (typeof flags["api-key"] === "string" ? flags["api-key"] : undefined) ?? process.env.BRAIN_API_KEY;
  if (!existingConfig && typeof flags.project !== "string" && initKey && !workerUrl.includes("<your-subdomain>")) {
    // The name was guessed from package.json or the folder; two repositories called "app" would share one brain.
    const taken = await new BrainClient({ baseUrl: workerUrl, projectId, apiKey: initKey }).getConfig().then((r) => Boolean(r?.config), () => false);
    if (taken) {
      throw new Error(
        say(
          `Beyinde '${projectId}' adında bir proje zaten var. Hiçbir dosya yazılmadı.\n` +
          `  Bu depo o projeyse (ör. dosyalar henüz commit'lenmemiş): trunkmates init --project ${projectId}\n` +
          `  Başka bir projeyse kendine ait bir ad verin: trunkmates init --project <ad>`,
          `The brain already has a project named '${projectId}'. No file was written.\n  If this repository is that project (e.g. the files are not committed yet): trunkmates init --project ${projectId}\n  If it is another project, give it a name of its own: trunkmates init --project <name>`
        )
      );
    }
  } else if (!existingConfig && typeof flags.project !== "string" && !initKey) {
    console.warn(say(
      `[trunkmates] Uyarı: BRAIN_API_KEY yok, '${projectId}' adının beyinde başka bir projede kullanılıp kullanılmadığına bakılamadı. Aynı adlı iki depo aynı hafızayı paylaşır; emin değilseniz --project <ad> verin.`,
      `[trunkmates] Warning: there is no BRAIN_API_KEY, so nobody checked whether the brain already uses the name '${projectId}' for another project. Two repositories with one name share one memory; if you are not sure, pass --project <name>.`
    ));
  }

  const detectedLanes = detectProjectLanes(cwd);
  const detectedFlows = detectProjectFlows(cwd);
  const language = projectLang(cwd, existingConfig, flags.lang);
  for (const w of detectedFlows.warnings) console.warn(say(`[trunkmates] Uyarı (akış): ${w}`, `[trunkmates] Warning (flow): ${w}`));
  const merged = mergeAgentBrainConfig(existingConfig, {
    projectId,
    defaultBranch,
    workerUrl,
    detectedLanes,
    redetectLanes: Boolean(flags["redetect-lanes"]),
    detectedFlows: detectedFlows.flows,
    redetectFlows: Boolean(flags["redetect-flows"]),
    language
  });
  if (merged.addedFlows.length > 0) {
    const from = detectedFlows.source === "ortak-beyin" ? say(
      `Ortak Beyin alan dosyalarından (${ORTAK_BEYIN_DOMAIN_DIR})`,
      `from the Ortak Beyin area files (${ORTAK_BEYIN_DOMAIN_DIR})`
    ) : say(
      "özellik klasörlerinden",
      "from the feature folders"
    );
    console.log(say(
      `[trunkmates] ${merged.addedFlows.length} akış ${from} eklendi: ${merged.addedFlows.join(", ")}`,
      `[trunkmates] Added ${plural(merged.addedFlows.length, "flow")} ${from}: ${merged.addedFlows.join(", ")}`
    ));
  }
  if (merged.suggestedFlows.length > 0) {
    console.log(
      say(
        `[trunkmates] Tespit edilen ama yapılandırmada olmayan akışlar: ${merged.suggestedFlows.join(", ")} (yerine yazmak için: trunkmates init --redetect-flows).`,
        `[trunkmates] Flows that were detected but are not in the settings: ${merged.suggestedFlows.join(", ")} (to replace the list: trunkmates init --redetect-flows).`
      )
    );
  }
  const config: AgentBrainConfig = merged.config;
  if (existingConfig) {
    console.log(
      say(
        `[trunkmates] Mevcut .agent-brain.json korundu (birleştirildi; elle tanımlı şeritler aynen kaldı: ${merged.keptLanes.join(", ") || "yok"}).${merged.suggestedLanes.length ? ` Tespit edilen ama yapılandırmada olmayan şeritler: ${merged.suggestedLanes.join(", ")} (eklemek için: trunkmates init --redetect-lanes).` : ""}`,
        `[trunkmates] Your .agent-brain.json was kept (merged; the lanes you wrote stay as they are: ${merged.keptLanes.join(", ") || "none"}).${merged.suggestedLanes.length ? ` Lanes that were detected but are not in the settings: ${merged.suggestedLanes.join(", ")} (to add them: trunkmates init --redetect-lanes).` : ""}`
      )
    );
  }
  const laneWarnings = checkLaneCommands(cwd, config.lanes);
  for (const w of laneWarnings) console.warn(say(`[trunkmates] Uyarı: ${w}`, `[trunkmates] Warning: ${w}`));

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
  const mergedSettings = mergeClaudeSettings(existingSettings, claudeSettings, { openHttpHooks: Boolean(flags["open-http-hooks"]) });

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
    const targetPath = insideRepo(cwd, relRuleFile);
    if (!targetPath) {
      console.warn(say(
        `[trunkmates] Uyarı: managedRuleFiles '${relRuleFile}' deponun dışını gösteriyor; yazılmadı.`,
        `[trunkmates] Warning: managedRuleFiles '${relRuleFile}' points outside the repository; it was not written.`
      ));
      continue;
    }
    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    const existing = fs.existsSync(targetPath)
      ? fs.readFileSync(targetPath, "utf8").replace(/^\uFEFF/, "")
      : "";
    const nextContent = upsertManagedRuleBlock(existing, language === "tr" ? DEFAULT_AGENT_BRAIN_RULES_BODY : AGENT_BRAIN_RULES_BODY_EN);
    fs.writeFileSync(targetPath, nextContent, "utf8");
    updatedRuleFiles.push(targetPath);
  }

  // .agent-brain-local/ (index önbelleği, credentials.json) asla commit'lenmesin; land'i kirletmesin.
  const gitignoreRes = ensureLocalStateGitignored(cwd);

  console.log(say("[trunkmates] Dosyalar oluşturuldu / güncellendi:", "[trunkmates] Files created or updated:"));
  console.log(
    `  - ${gitignoreRes.path} (${gitignoreRes.changed ? say(".agent-brain-local/ eklendi", ".agent-brain-local/ was added") : say(".agent-brain-local/ zaten var", ".agent-brain-local/ was already there")})`
  );
  console.log(`  - ${agentBrainPath} (${config.lanes.map((l) => `${l.id}:${l.mode}`).join(", ")})`);
  console.log(`  - ${path.join(cwd, ".mcp.json")}`);
  console.log(`  - ${path.join(claudeDir, "settings.json")}`);
  console.log(say(`  - ${hookScriptPath} (Claude Code kancaları)`, `  - ${hookScriptPath} (Claude Code hooks)`));
  console.log(say(
    `  - ${path.join(cwd, WAKE_SCRIPT_REL_PATH)} (boştaki oturumu mesaj gelince uyandırır; kapatmak için AGENT_BRAIN_WAKE=0)`,
    `  - ${path.join(cwd, WAKE_SCRIPT_REL_PATH)} (wakes an idle session when a message arrives; AGENT_BRAIN_WAKE=0 turns it off)`
  ));
  for (const rf of updatedRuleFiles) {
    console.log(say(`  - ${rf} (yönetilen Trunkmates kural bloğu)`, `  - ${rf} (the rule block Trunkmates manages)`));
  }

  const notShared = unsharedSetup(cwd, config.defaultBranch);
  if (notShared.length > 0) {
    console.log(
      say(
        `[trunkmates] Şimdi bu dosyaları commit'leyip ${hasOriginRemote(cwd) ? `'origin/${config.defaultBranch}' dalına itin` : "itin"}: yeni worktree'ler, bulut oturumları ve ekip arkadaşları kurulumu oradan alır. Anahtar içermezler.`,
        `[trunkmates] Now commit these files and ${hasOriginRemote(cwd) ? `push them to 'origin/${config.defaultBranch}'` : "push them"}: new work trees, cloud sessions and team mates get the setup from there. They contain no key.`
      )
    );
    for (const n of notShared) console.log(`  - ${n}`);
  }

  const apiKey = initKey;
  if (apiKey && !workerUrl.includes("<your-subdomain>")) {
    const client = new BrainClient({ baseUrl: workerUrl, projectId, apiKey });
    let configSynced = true;
    try {
      await client.syncConfig(config);
    } catch (err) {
      if (!(err instanceof AgentBrainApiError)) throw err;
      if (err.status === null) {
        throw new Error(say(
          `${err.message}\n  Dosyalar yazıldı, beyne bağlanılamadı. Adres yanlışsa: trunkmates init --url https://<doğru-adres>. Doğruysa bağlantı gelince: trunkmates config-sync`,
          `${err.message}\n  The files were written, but the brain could not be reached. If the address is wrong: trunkmates init --url https://<right-address>. If it is right, once you are online: trunkmates config-sync`
        ));
      }
      if (err.status === 401) {
        throw new Error(say(
          `BRAIN_API_KEY bu beynin anahtarı değil (${workerUrl}).\n  Dosyalar yazıldı, beyne bağlanılamadı. Doğru anahtarla: trunkmates setup --url ${workerUrl} --api-key <BRAIN_API_KEY>, sonra yeni terminalde trunkmates config-sync. Adres yanlışsa: trunkmates init --url https://<doğru-adres>`,
          `BRAIN_API_KEY is not the key of this brain (${workerUrl}).\n  The files were written, but the brain did not let us in. With the right key: trunkmates setup --url ${workerUrl} --api-key <BRAIN_API_KEY>, then trunkmates config-sync in a new terminal. If the address is wrong: trunkmates init --url https://<right-address>`
        ));
      }
      if (err.status !== 403) throw err;
      configSynced = false;
      console.warn(
        say(
          "[trunkmates] Uyarı: .agent-brain.json yerelde yazıldı ama Worker'daki ayar değiştirilemedi: ajan anahtarı mevcut ayarı değiştiremez (DASHBOARD_TOKEN gerekir). Proje sahibi: BRAIN_API_KEY=<DASHBOARD_TOKEN> trunkmates config-sync",
          "[trunkmates] Warning: .agent-brain.json was written here, but the settings in the Worker could not be changed: the agent key may not change existing settings (that needs DASHBOARD_TOKEN). The project owner: BRAIN_API_KEY=<DASHBOARD_TOKEN> trunkmates config-sync"
        )
      );
    }
    if (configSynced) console.log(say(
      `[trunkmates] Yapılandırma Worker'a senkronize edildi (${workerUrl}).`,
      `[trunkmates] The settings were sent to the Worker (${workerUrl}).`
    ));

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
          say(
            `[trunkmates] Bulut uyandırma (Claude Code Routine) otomatik kaydedildi: ${routineUrl}`,
            `[trunkmates] Cloud wake-up (Claude Code Routine) was registered: ${routineUrl}`
          )
        );
      } catch (err) {
        console.warn(
          say(
            `[trunkmates] Uyarı: Varsayılan Claude Code Routine kaydedilemedi: ${err instanceof Error ? err.message : String(err)}`,
            `[trunkmates] Warning: the default Claude Code Routine could not be registered: ${err instanceof Error ? err.message : String(err)}`
          )
        );
      }
    }
  } else {
    console.log(
      say(
        "[trunkmates] İpucu: 'trunkmates setup' veya BRAIN_API_KEY sonrası 'trunkmates config-sync' ile şerit kurallarını Durable Object'e gönderebilirsiniz.",
        "[trunkmates] Tip: after 'trunkmates setup' or once BRAIN_API_KEY is set, 'trunkmates config-sync' sends the lane rules to the Durable Object."
      )
    );
  }

  // Offer local Claude memory migration if local memory files exist
  if (!skipMigrate) {
    const localMemFiles = discoverLocalMemoryFiles(cwd);
    if (localMemFiles.length > 0) {
      if (nonInteractive && apiKey && !workerUrl.includes("<your-subdomain>")) {
        console.log(
          say(
            `[trunkmates] ${localMemFiles.length} yerel hafıza dosyası bulundu; otomatik taşınıyor (--yes)...`,
            `[trunkmates] Found ${plural(localMemFiles.length, "local memory file")}; moving to the shared memory (--yes)...`
          )
        );
        await cmdMigrateMemory({ ...flags, yes: true });
      } else if (!nonInteractive && process.stdin.isTTY) {
        const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
        try {
          const ans = await rl.question(
            say(
              `Bu projeye ait ${localMemFiles.length} yerel hafıza dosyası bulundu. Ortak hafızaya şimdi taşınsın mı? [e/H]: `,
              `Found ${plural(localMemFiles.length, "local memory file")} of this project. Move to the shared memory now? [y/N]:`
            )
          );
          if (["e", "evet", "y", "yes"].includes(ans.trim().toLowerCase())) {
            await cmdMigrateMemory(flags);
          }
        } finally {
          rl.close();
        }
      } else {
        console.log(
          say(
            `[trunkmates] İpucu: ${localMemFiles.length} yerel hafıza dosyası bulundu; 'trunkmates migrate-memory --dry-run' ile önizleyebilirsiniz.`,
            `[trunkmates] Tip: found ${plural(localMemFiles.length, "local memory file")}; 'trunkmates migrate-memory --dry-run' shows what would move.`
          )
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

/** Setup files a fresh clone or worktree of this repository would not have. */
function unsharedSetup(cwd: string, defaultBranch: string): string[] {
  if (!tryRunGit(["rev-parse", "--git-dir"], cwd)) return [];
  const all = [".agent-brain.json", ".mcp.json", ".claude/settings.json", HOOK_SCRIPT_REL_PATH, WAKE_SCRIPT_REL_PATH];
  const files = all.filter((f) => fs.existsSync(path.join(cwd, f)));
  const missing = all.filter((f) => !files.includes(f)).map((f) => say(
    `${f}: dosya yok; yeniden yazmak için: trunkmates init`,
    `${f}: the file is missing; to write it again: trunkmates init`
  ));
  if (files.length === 0) return missing;
  const ignored = new Set(splitNul(tryRunGit(["ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--", ...files], cwd) ?? ""));
  const open = new Set(splitNul(tryRunGit(["ls-files", "-z", "--others", "--modified", "--exclude-standard", "--", ...files], cwd) ?? ""));
  const here = missing.concat(files.flatMap((f) => (ignored.has(f) ? [say(
    `${f}: .gitignore yüzünden depoya girmiyor; ${ignoreFix(cwd, f)}`,
    `${f}: .gitignore keeps it out of the repository; ${ignoreFix(cwd, f)}`
  )] : open.has(f) ? [say(
    `${f}: commit'lenmemiş`,
    `${f}: not committed`
  )] : [])));
  if (here.length > 0) return here;
  const main = `origin/${defaultBranch}`;
  const there = (f: string) => tryRunGit(["cat-file", "-e", `${main}:./${f}`], cwd) !== null;
  if (tryRunGit(["rev-parse", "--verify", "-q", main], cwd) === null || files.every(there)) return [];
  return [say(
    `commit'lenmiş ama '${main}' dalında yok (yeni worktree ve bulut oturumu kurulumsuz başlar); ana dala itin`,
    `committed, but not on the '${main}' branch (a new work tree or cloud session starts without the setup); push it to the main branch`
  )];
}

/** git does not look into an ignored folder, so an exception for a file in it has no effect. */
function ignoreFix(cwd: string, file: string): string {
  const top = file.split("/")[0]!;
  const whole = top !== file && tryRunGit(["check-ignore", "-q", "--no-index", top], cwd) !== null;
  return whole ? say(
    `.gitignore'da klasörün satırını '${top}/*' yapıp altına '!${top}/settings.json' ve '!${top}/hooks/' ekleyin`,
    `in .gitignore, change the line of that folder to '${top}/*' and add '!${top}/settings.json' and '!${top}/hooks/' below it`
  ) : say(
    `istisna ekleyin (!${file})`,
    `add an exception (!${file})`
  );
}

/** --lang, else what the project speaks: its setting, before 0.4 only its rule block; else the user's. */
function projectLang(cwd: string, config: Record<string, unknown> | null, flag: string | boolean | undefined): Lang {
  const said = asLang(flag) ?? asLang(config?.language);
  if (said) return said;
  const rules = (config?.memoryPolicy as { managedRuleFiles?: unknown } | undefined)?.managedRuleFiles;
  for (const f of Array.isArray(rules) ? rules : ["CLAUDE.md"]) {
    const file = typeof f === "string" ? insideRepo(cwd, f) : null;
    const text = file && fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
    const start = text.indexOf(AGENT_BRAIN_RULE_START);
    if (start >= 0) return text.includes("Ortak Protokolü", start) ? "tr" : "en";
  }
  return userLang();
}

/** `init --remove`: takes out what init put in, and nothing the user wrote. The brain itself stays. */
/** The file a repo-relative path names, or null when it (or a link on the way) leads out of the repository. */
function insideRepo(cwd: string, rel: string): string | null {
  const file = path.resolve(cwd, rel);
  // lstat: a link whose target is missing is still a link that a write would follow.
  const there = (p: string) => fs.lstatSync(p, { throwIfNoEntry: false }) !== undefined;
  let known = file;
  while (!there(known) && path.dirname(known) !== known) known = path.dirname(known);
  try {
    const fromRoot = path.relative(fs.realpathSync.native(cwd), path.join(fs.realpathSync.native(known), path.relative(known, file)));
    return !fromRoot || fromRoot.split(path.sep)[0] === ".." || path.isAbsolute(fromRoot) ? null : file;
  } catch {
    return null; // a link to nowhere, or in a circle
  }
}

/** Everything init and init --remove write; a link among them that leads elsewhere stops both before the first write. */
function assertSetupInside(cwd: string): void {
  const files = [".agent-brain.json", ".mcp.json", ".gitignore", ".claude/settings.json", HOOK_SCRIPT_REL_PATH, WAKE_SCRIPT_REL_PATH];
  const out = files.filter((f) => !insideRepo(cwd, f));
  if (out.length > 0) throw new Error(say(
    `Bağlantı (symlink) deponun dışına gidiyor, hiçbir şey yazılmadı: ${out.join(", ")}`,
    `A link (symlink) leads outside the repository, nothing was written: ${out.join(", ")}`
  ));
}

function removeSetup(cwd: string): void {
  assertSetupInside(cwd);
  const done: string[] = [];
  const configPath = path.join(cwd, ".agent-brain.json");
  const config = readExistingJsonObject(configPath);
  const settingsPath = path.join(cwd, ".claude", "settings.json");
  const mcpPath = path.join(cwd, ".mcp.json");
  // Both are read before anything is written: a broken file stops the whole removal.
  const settings = readExistingJsonObject(settingsPath);
  const mcp = readExistingJsonObject(mcpPath);
  const save = (file: string, value: Record<string, unknown>) => {
    if (Object.keys(value).length === 0) fs.rmSync(file);
    else fs.writeFileSync(file, JSON.stringify(value, null, 2) + "\n", "utf8");
    done.push(path.relative(cwd, file));
  };
  const policy = config?.memoryPolicy as { managedRuleFiles?: unknown } | undefined;
  const ruleFiles = Array.isArray(policy?.managedRuleFiles) ? policy.managedRuleFiles.filter((f): f is string => typeof f === "string") : ["CLAUDE.md"];
  if (settings) {
    const next = removeClaudeSettings(settings);
    if (JSON.stringify(next) !== JSON.stringify(settings)) save(settingsPath, next);
  }
  if (mcp) {
    const next = removeMcpJson(mcp);
    if (JSON.stringify(next) !== JSON.stringify(mcp)) save(mcpPath, next);
  }
  for (const rel of ruleFiles) {
    const file = insideRepo(cwd, rel);
    if (!file || !fs.existsSync(file)) continue;
    const text = fs.readFileSync(file, "utf8");
    const next = removeManagedRuleBlock(text);
    if (next === text) continue;
    if (next.trim()) fs.writeFileSync(file, next, "utf8");
    else fs.rmSync(file);
    done.push(rel);
  }
  for (const rel of [HOOK_SCRIPT_REL_PATH, WAKE_SCRIPT_REL_PATH, ".agent-brain.json"]) {
    const file = path.join(cwd, rel);
    if (!fs.existsSync(file)) continue;
    fs.rmSync(file);
    done.push(rel);
  }
  console.log(done.length > 0 ? say(`[trunkmates] Kaldırıldı ya da temizlendi: ${done.join(", ")}`, `[trunkmates] Removed or cleaned: ${done.join(", ")}`) : say(
    "[trunkmates] Bu depoda kaldırılacak Trunkmates kurulumu yok.",
    "[trunkmates] There is no Trunkmates setup to remove in this repository."
  ));
  if (done.length > 0) {
    console.log(say(
      "[trunkmates] Açık Claude Code oturumlarını yeniden başlatın ve değişikliği commit'leyin. .agent-brain-local/ klasörü yerel önbellektir, silebilirsiniz; .gitignore satırı, öteki kopyalardaki önbellek commit'lenmesin diye kalır.",
      "[trunkmates] Restart the open Claude Code sessions and commit the change. .agent-brain-local/ is a local cache, you can delete it; the .gitignore line stays so that the cache in other work trees is not committed."
    ));
    if (typeof config?.projectId === "string") {
      console.log(say(
        `[trunkmates] Beyindeki kayıtlar duruyor. Onları da silmek için bu dosyaları kaldırmadan ÖNCE 'trunkmates delete project --confirm ${config.projectId}' (DASHBOARD_TOKEN) gerekir; şimdi istiyorsanız .agent-brain.json'ı git'ten geri alıp çalıştırın.`,
        `[trunkmates] The records in the brain stay. To delete those too, run 'trunkmates delete project --confirm ${config.projectId}' (DASHBOARD_TOKEN) BEFORE you remove these files; if you want that now, bring .agent-brain.json back from git and run it.`
      ));
    }
  }
}

async function cmdWorktree(
  positionals: string[],
  flags: Record<string, string | boolean>
): Promise<void> {
  const taskId = positionals[0];
  if (!taskId) {
    throw new Error(say("Kullanım: trunkmates worktree <task-id> [--base main]", "Usage: trunkmates worktree <task-id> [--base main]"));
  }
  let baseBranch = typeof flags.base === "string" ? flags.base : detectDefaultBranch();
  try {
    const cfg = loadProjectConfig();
    if (typeof flags.base !== "string") baseBranch = cfg.defaultBranch;
  } catch {
    // Allow running worktree even before init
  }

  const { worktreePath, branchName } = createTaskWorktree(taskId, baseBranch);
  console.log(say(`[trunkmates] İzole worktree hazır:`, "[trunkmates] The work tree is ready:"));
  console.log(`  ${say("Dal      ", "Branch   ")}: ${branchName}`);
  console.log(`  ${say("Dizin    ", "Folder   ")}: ${worktreePath}`);
  for (const step of worktreeSteps(worktreePath)) console.log(say(`  Önce     : ${step}`, `  First    : ${step}`));
  if (fs.existsSync(path.join(process.cwd(), ".agent-brain.json"))) {
    for (const n of unsharedSetup(process.cwd(), baseBranch)) console.log(say(`  Dikkat   : Trunkmates kurulumu: ${n}`, `  Note     : Trunkmates setup: ${n}`));
  }
}

async function cmdStatus(flags: Record<string, string | boolean>): Promise<void> {
  const config = loadProjectConfig();
  const client = createClientFromEnv(config, flags);
  const scope = typeof flags.scope === "string" ? flags.scope : undefined;
  const radar = await client.getRadar(scope);
  const print = (text: string) => console.log(plainText(text));

  print(`\n=== TRUNKMATES RADAR [${radar.project_id}] ===`);
  print(`Main SHA : ${radar.latest_main_sha ?? say("(henüz kayıt yok)", "(nothing recorded yet)")}`);

  print(`\n[${say("AKTİF OTURUMLAR", "ACTIVE SESSIONS")}: ${radar.active_sessions.length}]`);
  for (const s of radar.active_sessions) {
    print(
      `  - ${s.session_id} (${s.environment}/${s.machine_label ?? "?"}) branch=${s.branch ?? "-"} task=${s.task_id ?? "-"}`
    );
  }

  print(`\n[${say("SEMBOL RADARI", "SYMBOL RADAR")}: ${radar.active_claims.length}]`);
  for (const c of radar.active_claims) {
    print(
      `  - [${c.severity.toUpperCase()}] ${c.file_path}#${c.symbol_name} by ${c.session_id} -> ${c.intent}`
    );
  }

  print(`\n[${say("İNİŞ KUYRUĞU", "LANDING QUEUE")}: ${radar.landing_queue.length}]`);
  for (const q of radar.landing_queue) {
    print(
      `  - ${q.id} lane=${q.lane_id} status=${q.status} session=${q.session_id} base=${q.base_sha.slice(0, 8)}`
    );
  }

  print(`\n[${say("SON OLAYLAR", "LATEST EVENTS")}: ${radar.recent_events.length}]`);
  for (const e of radar.recent_events.slice(0, 8)) {
    print(`  - [${e.event_type}] (${e.from_session} -> ${e.target_scope}) ${e.summary}`);
  }
  print("");
}

async function cmdHandoff(
  positionals: string[],
  flags: Record<string, string | boolean>
): Promise<void> {
  const taskId = positionals[0];
  if (!taskId) {
    throw new Error(
      say(
        "Kullanım: trunkmates handoff <task-id> [--goal <hedef>] [--next <adım>] [--profile <dir>]",
        "Usage: trunkmates handoff <task-id> [--goal <goal>] [--next <step>] [--profile <dir>]"
      )
    );
  }

  const config = loadProjectConfig();
  const client = createClientFromEnv(config, flags);
  const cwd = process.cwd();
  const branchProblem = defaultBranchProblem(config.defaultBranch, cwd);
  if (branchProblem) console.warn(say(
    `[trunkmates] Uyarı: ${branchProblem} Yama yalnız commit'lenmemiş değişiklikleri taşıyor.`,
    `[trunkmates] Warning: ${branchProblem} The patch only carries the uncommitted changes.`
  ));
  const baseSha = getBaseMainSha(config.defaultBranch, cwd);
  const changedFiles = getChangedFilesAgainstBase(config.defaultBranch, cwd);
  const classification = classifyChangedFiles(config, changedFiles);
  // Binary-safe patch of everything since base (untracked included); throws instead of saving an empty patch.
  const captured = captureHandoffPatch(baseSha, cwd);
  if (captured.skipped.length > 0) {
    console.log(say(`[trunkmates] Yamaya ALINMAYAN dosyalar (${captured.skipped.length}):`, `[trunkmates] Files that are NOT in the patch (${captured.skipped.length}):`));
    for (const s of captured.skipped) console.log(`  - ${s.path}: ${s.reason}`);
  }

  // The patch goes to the brain and the WIP branch to the remote: a key in either is a key given away.
  const { found: secrets, unread } = flags["allow-secrets"] ? { found: [], unread: [] } : secretsToShare(captured, baseSha, cwd, flags["no-commit"] || flags["no-push"] ? null : wipBranchName(taskId));
  if (unread.length > 0) console.warn(say(
    `[trunkmates] Uyarı: anahtar taraması için çok büyük, bakılmadı: ${unread.join(", ")}`,
    `[trunkmates] Warning: too large to search for keys, not looked at: ${unread.join(", ")}`
  ));
  if (secrets.length > 0) {
    throw new Error(
      say(
        `Gönderilecek değişikliklerde anahtar ya da şifreye benzeyen değer var; devir kaydedilmedi, dal itilmedi:\n` +
        secrets.map((s) => `  - ${s.file}: ${s.label}`).join("\n") +
        `\nDeğeri dosyadan çıkarın ya da dosyayı .gitignore'a ekleyin; bir commit'te kaldıysa o commit'i düzeltin (git commit --amend / rebase -i). Gerçek bir sır değilse (ör. test verisi): --allow-secrets`,
        `The changes to be sent have values that look like a key or a password; the handoff was not saved and the branch was not pushed:\n${secrets.map((s) => `  - ${s.file}: ${s.label}`).join("\n")}\nTake the value out of the file or add the file to .gitignore; if it is in a commit, fix that commit (git commit --amend / rebase -i). If it is not a real secret (e.g. test data): --allow-secrets`
      )
    );
  }

  const doCommit = !flags["no-commit"];
  // The handoff records the branch the WIP commit WILL be on; it is saved before any commit/hook runs.
  const wipBranch = doCommit ? wipBranchName(taskId) : getCurrentBranch(cwd);

  // What is not given on the command line stays as the last handoff had it: a bare `handoff` must not
  // replace a goal, a next step or dead ends somebody wrote with a stock sentence.
  const before = await client.getTask(taskId);
  const prev = before?.handoff_snapshot ?? null;
  const phase = (typeof flags.phase === "string" ? flags.phase : (prev?.current_cursor.phase ?? "implementation")) as HandoffPhase;
  const originalGoal =
    typeof flags.goal === "string" ? flags.goal : (prev?.original_goal ?? say(`Görev ${taskId} üzerinde devam eden çalışma`, `Work in progress on task ${taskId}`));
  const nextAction =
    typeof flags.next === "string"
      ? flags.next
      : (prev?.current_cursor.next_immediate_action ?? say(
        "Kaydedilen diff ve test çıktısını inceleyip kalan adımları tamamla.",
        "Look at the saved diff and test output and finish the remaining steps."
      ));
  const deadEnds = Array.from(
    new Set([...(prev?.dead_ends_do_not_repeat ?? []), ...(typeof flags["dead-end"] === "string" ? [flags["dead-end"]] : [])])
  );
  const kept = [
    typeof flags.goal !== "string" && prev ? say("hedef (--goal)", "the goal (--goal)") : "",
    typeof flags.next !== "string" && prev ? say("sıradaki adım (--next)", "the next step (--next)") : ""
  ].filter(Boolean);
  if (kept.length > 0) console.log(say(`[trunkmates] Önceki devirden korundu: ${kept.join(", ")}`, `[trunkmates] Kept from the earlier handoff: ${kept.join(", ")}`));

  const snapshot: HandoffSnapshot = {
    task_id: taskId,
    original_goal: originalGoal,
    current_cursor: {
      phase,
      active_file: changedFiles[0],
      next_immediate_action: nextAction
    },
    dead_ends_do_not_repeat: deadEnds,
    files_touched_and_learned: [
      ...(prev?.files_touched_and_learned ?? []),
      ...changedFiles
        .filter((f) => !prev?.files_touched_and_learned.some((p) => p.path === f))
        .map((f) => ({ path: f, note: say(`Şerit: ${classification.primaryLane.id}`, `Lane: ${classification.primaryLane.id}`) }))
    ],
    workspace_ref: {
      wip_branch: wipBranch,
      base_main_sha: baseSha
    },
    updated_at: Date.now()
  };

  // 1. Save to the server FIRST: a failing pre-commit hook must not lose the handoff.
  const saved = await client.saveHandoff({
    task_id: taskId,
    // Without a real session the task keeps its owner: this process ends in a moment and cannot own it.
    session_id: callerSessionId(flags) ?? undefined,
    takeover: Boolean(flags.takeover) || undefined,
    lane_id: classification.primaryLane.id,
    status: "paused",
    snapshot,
    patch_text: captured.patch.length > 0 ? captured.patch : flags["clear-patch"] ? "" : undefined
  });
  if (captured.patch.length === 0 && saved.patch_ref) {
    console.log(
      say(
        "[trunkmates] Uyarı: burada kaydedilecek değişiklik yok; görevde ESKİ bir yama duruyor ve devralan oturum onu görür. Artık geçersizse: trunkmates handoff " +
        `${taskId} --clear-patch`,
        `[trunkmates] Warning: there is no change to save here; the task holds an OLD patch, and the session that takes it over will see it. If it no longer applies: trunkmates handoff ${taskId} --clear-patch`
      )
    );
  }

  console.log(say(
    `[trunkmates] Handoff kaydedildi: task=${saved.task.task_id} (${captured.files.length} dosya yamada)`,
    `[trunkmates] Handoff saved: task=${saved.task.task_id} (${plural(captured.files.length, "file")} in the patch)`
  ));
  if (saved.patch_ref) {
    console.log(say(`[trunkmates] Patch deposu: ${saved.patch_ref}`, `[trunkmates] The patch is stored at: ${saved.patch_ref}`));
  }

  // 2. Then (optionally) the WIP commit: only tracked changes + untracked non-ignored files.
  if (doCommit) {
    const from = getCurrentBranch(cwd);
    try {
      const wip = commitAndPushWipBranch(taskId, cwd, !flags["no-push"]);
      console.log(
        say(
          `[trunkmates] WIP dalı: ${wip.branchName} (commit=${wip.committed}, push=${wip.pushed}, ${wip.files.length} dosya)`,
          `[trunkmates] WIP branch: ${wip.branchName} (commit=${wip.committed}, push=${wip.pushed}, ${plural(wip.files.length, "file")})`
        )
      );
      for (const f of wip.files) console.log(`  + ${f}`);
    } catch (err) {
      if (err instanceof WipCommitError) {
        console.error(
          say(
            `[trunkmates] Devir sunucuya kaydedildi, ama ${err.message}\n` +
            `Değişiklikler çalışma dizininde ve sunucudaki yamada duruyor. Kancayı düzeltip tekrar deneyin ya da --no-commit kullanın.`,
            `[trunkmates] The handoff is on the server, but ${err.message}\nThe changes are in the work tree and in the patch on the server. Fix the hook and try again, or use --no-commit.`
          )
        );
        process.exitCode = 1;
      } else {
        console.error(
          say(
            `[trunkmates] Devir sunucuya kaydedildi, ama WIP dalı oluşturulamadı/itilemedi: ${err instanceof Error ? err.message : String(err)}`,
            `[trunkmates] The handoff is on the server, but the WIP branch could not be made or pushed: ${err instanceof Error ? err.message : String(err)}`
          )
        );
        process.exitCode = 1;
      }
    }
    // Whoever works on in this folder would put their own work on top of the half done one.
    const at = getCurrentBranch(cwd);
    if (at !== from) console.log(say(
      `[trunkmates] Bu klasör artık ${at} dalında. Burada başka bir işe geçmeden önce: git checkout ${from === "HEAD" ? "-" : from}`,
      `[trunkmates] This folder is now on the branch ${at}. Before you go on to other work here: git checkout ${from === "HEAD" ? "-" : from}`
    ));
  }

  if (typeof flags.profile === "string" && flags.profile.trim()) {
    const profileDir = path.resolve(invocationCwd, flags.profile.trim());
    const prompt = say(
      `Trunkmates MCP üzerinden resume_task(task_id="${taskId}") aracını çağır ve tam kaldığımız yerden devam et.`,
      `Call resume_task(task_id="${taskId}") through the Trunkmates MCP and go on exactly where we stopped.`
    );
    console.log(say(
      `[trunkmates] Hedef profil başlatılıyor (CLAUDE_CONFIG_DIR=${profileDir})...`,
      `[trunkmates] Starting the target profile (CLAUDE_CONFIG_DIR=${profileDir})...`
    ));
    const spawned = spawnSync("claude", [prompt], {
      ...noWindow,
      cwd,
      stdio: "inherit",
      env: { ...process.env, CLAUDE_CONFIG_DIR: profileDir }
    });
    if (spawned.error) {
      console.log(
        say(
          `[trunkmates] 'claude' komutu otomatik başlatılamadı (${spawned.error.message}). Yeni oturumda şu komutu çalıştırın:\n  CLAUDE_CONFIG_DIR="${profileDir}" claude "${prompt}"`,
          `[trunkmates] The 'claude' command could not be started (${spawned.error.message}). Run this in a new session:\n  CLAUDE_CONFIG_DIR="${profileDir}" claude "${prompt}"`
        )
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
    throw new Error(say("Kullanım: trunkmates resume <task-id> [--apply-patch] [--json]", "Usage: trunkmates resume <task-id> [--apply-patch] [--json]"));
  }
  const config = loadProjectConfig();
  const client = createClientFromEnv(config, flags);
  const cwd = process.cwd();

  const session = callerSessionId(flags);
  const bundle = await client.resumeTask({
    task_id: taskId,
    ...(session
      ? { new_session_id: session, ...(flags.takeover ? { takeover: true, takeover_reason: "trunkmates resume --takeover" } : {}) }
      : { peek: true }),
    environment: "local",
    machine_label: os.hostname()
  });
  if (!session) {
    console.error(
      say(
        `[trunkmates] Bu komut bir Claude oturumunda çalışmıyor: görev yalnız okundu, sahibi değişmedi. Devralmak için Claude oturumunda resume_task(task_id="${taskId}") çağırın.`,
        `[trunkmates] This command does not run inside a Claude session: the task was only read, its owner did not change. To take it over, call resume_task(task_id="${taskId}") in a Claude session.`
      )
    );
  }

  const patchInfo = (bundle as { patch_info?: { inline?: boolean; total_bytes?: number } }).patch_info;
  if (flags["apply-patch"] && bundle.inline_patch) {
    applyPatchText(bundle.inline_patch, cwd);
    console.log(say("[trunkmates] Kayıtlı patch yerel çalışma dizinine uygulandı.", "[trunkmates] The saved patch was applied to this work tree."));
  } else if (flags["apply-patch"] && patchInfo && patchInfo.inline === false) {
    // #18: the patch was too large to inline; page it and verify sha256 before applying.
    const full = await fetchHandoffPatch((offset) => client.getHandoffPatchChunk(taskId, offset));
    applyPatchText(full.text, cwd);
    console.log(
      say(
        `[trunkmates] Kayıtlı patch ${full.chunks} parçada indirildi (sha256 ${full.sha256.slice(0, 12)} doğrulandı) ve uygulandı.`,
        `[trunkmates] The saved patch was read in ${plural(full.chunks, "part")} (sha256 ${full.sha256.slice(0, 12)} verified) and applied.`
      )
    );
  }

  // An agent reads the whole record; a person at a terminal gets the part that matters.
  console.log(process.stdout.isTTY && !flags.json ? resumeText(bundle) : JSON.stringify(bundle, null, 2));
}

/** Work somebody handed over half done must not land under another task before anybody took it up. */
async function refuseHandedOver(client: BrainClient, defaultBranch: string, cwd: string, named: string | null): Promise<void> {
  const subjects = tryRunGit(["log", "--format=%s", `${getBaseMainSha(defaultBranch, cwd)}..HEAD`], cwd) ?? "";
  const tasks = new Set([...subjects.matchAll(/^wip\((.+)\): handoff snapshot\r?$/gm)].map((m) => m[1]!));
  for (const task of tasks) {
    if (task === named) continue;
    const known = await persistently(() => client.getTask(task));
    if (known && known.task.status !== "paused") continue;
    throw new Error(
      say(
        `Bu dalda '${task}' görevinin yarım bırakılmış işi var (devir anında alınan commit) ve görevi devralan olmadı; inerse yarım iş '${defaultBranch}' dalına girer.\n` +
        `  - O iş bittiyse: trunkmates land --task ${task}\n` +
        `  - Sürdürülecekse: resume_task(task_id="${task}")\n` +
        `  - Bu dalda başka bir iş yaptıysanız onu kendi dalına alın: git checkout -b <dal> ${hasOriginRemote(cwd) ? "origin/" : ""}${defaultBranch}, sonra git cherry-pick <commit>`,
        `This branch has unfinished work of task '${task}' (the commit made at the handoff), and nobody has taken the task over; landing would put half-done work on '${defaultBranch}'.\n  - If that work is finished: trunkmates land --task ${task}\n  - If it goes on: resume_task(task_id="${task}")\n  - If you did other work on this branch, put it on a branch of its own: git checkout -b <branch> ${hasOriginRemote(cwd) ? "origin/" : ""}${defaultBranch}, then git cherry-pick <commit>`
      )
    );
  }
}

/** The branch and the folder a task had are of no more use once it is on main; nobody else would say so. */
function leftBehind(cwd: string, defaultBranch: string): string | null {
  const branch = getCurrentBranch(cwd);
  if (!branch.startsWith("wip/") || !isPlainName(branch)) return null;
  const at = (what: string) => tryRunGit(["rev-parse", "--path-format=absolute", what], cwd);
  const root = getRepoRoot(cwd);
  const copy = at("--git-dir") !== at("--git-common-dir");
  const linked = copy && fs.lstatSync(path.join(root, "node_modules"), { throwIfNoEntry: false })?.isSymbolicLink();
  const steps = [
    // First: a branch that was rebased is "not merged" into its own copy on the remote.
    ...(tryRunGit(["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${branch}`], cwd) ? [`git push origin --delete ${branch}`] : []),
    ...(copy ? [`git worktree remove "${root}"`] : [`git checkout ${defaultBranch}`]),
    ...(copy ? [] : ["git pull"]),
    `git branch -d ${branch}`
  ];
  return (
    say(
      `Bu görevin dalı${copy ? " ve klasörü" : ""} artık gerekmiyorsa${copy ? " (deponun ana klasöründe, güncel main ile)" : ""}:\n${steps.map((s) => `  ${s}`).join("\n")}` +
    (linked ? "\n  Önce node_modules bağını kaldırın: klasör silinirken bağlı olduğu yerin içi de silinebilir." : ""),
      `If the branch${copy ? " and folder" : ""} of this task is no longer needed${copy ? " (from the repository's main folder, with an up-to-date main)" : ""}:\n${steps.map((s) => `  ${s}`).join("\n")}${(linked ? "\n  Remove the node_modules link first: deleting the folder can also empty the place it links to." : "")}`
    )
  );
}

async function cmdLand(flags: Record<string, string | boolean>): Promise<void> {
  const config = loadProjectConfig();
  const client = createClientFromEnv(config, flags);
  const cwd = process.cwd();
  const sessionId = defaultSessionId(flags);
  refuseHalfRebase(cwd);
  const branchProblem = remoteProblem(cwd) ?? defaultBranchProblem(config.defaultBranch, cwd);
  if (branchProblem) throw new Error(branchProblem);
  // #8: without --task, the task comes from the `wip/<task>` branch (trunkmates worktree/handoff).
  const taskId =
    typeof flags.task === "string" ? flags.task : deriveTaskIdFromBranch(getCurrentBranch(cwd));
  const dryRun = Boolean(flags["dry-run"]);
  const landStartedAt = Date.now();
  const landChunkFiles = typeof flags["chunk-files"] === "string" ? Number(flags["chunk-files"]) : undefined;
  if (landChunkFiles !== undefined && (!Number.isFinite(landChunkFiles) || landChunkFiles < 1)) {
    throw new Error(say("--chunk-files pozitif bir sayı olmalı.", "--chunk-files must be a positive number."));
  }
  const waitSeconds =
    typeof flags["wait-seconds"] === "string" && Number(flags["wait-seconds"]) > 0
      ? Number(flags["wait-seconds"])
      : DEFAULT_WAIT_MS / 1000;
  if (taskId) {
    console.log(say(
      `[trunkmates] Görev: ${taskId}${typeof flags.task === "string" ? "" : " (daldan türetildi)"}`,
      `[trunkmates] Task: ${taskId}${typeof flags.task === "string" ? "" : " (from the branch name)"}`
    ));
  } else {
    console.log(say(
      "[trunkmates] Uyarı: görev kimliği yok (--task verilmedi, dal wip/<görev> değil); iniş göreve bağlanmayacak.",
      "[trunkmates] Warning: no task id (--task was not given and the branch is not wip/<task>); the landing will not be tied to a task."
    ));
  }

  // Sync latest local `.agent-brain.json` rules so DO evaluates exact lanes. Since #32 the worker
  // accepts BRAIN_API_KEY here only for an unchanged config (or the first one): a changed config
  // needs DASHBOARD_TOKEN, so land goes on with the rules already on the worker.
  try {
    let tries = 0;
    await persistently(() => client.syncConfig(config), undefined, () => ++tries >= 3);
  } catch (err) {
    if (!(err instanceof AgentBrainApiError && err.status === 403)) throw err;
    console.warn(
      say(
        "[trunkmates] Uyarı: yerel .agent-brain.json Worker'dakinden farklı ve ajan anahtarı ayarı değiştiremez (DASHBOARD_TOKEN gerekir). Test komutları bu kopyadaki dosyadan, sıra ve kilit kuralları Worker'daki ayardan alınır. Proje sahibi: BRAIN_API_KEY=<DASHBOARD_TOKEN> trunkmates config-sync",
        "[trunkmates] Warning: this .agent-brain.json differs from the one in the Worker, and the agent key may not change the settings (that needs DASHBOARD_TOKEN). The test commands come from the file in this work tree, the queue and lock rules from the Worker. The project owner: BRAIN_API_KEY=<DASHBOARD_TOKEN> trunkmates config-sync"
      )
    );
  }

  // Ctrl+C while queued/holding the token: release the entry so nobody waits on a dead one.
  let releaseCurrent: ((reason: string) => Promise<void>) | null = null;
  const onSigint = () => {
    // The test tree and the throwaway worktree (with its link to the real node_modules) go first.
    runInterruptCleanups();
    const rel = releaseCurrent;
    void (rel ? rel(say("kullanıcı iptal etti (SIGINT)", "cancelled by the user (SIGINT)")) : Promise.resolve()).finally(() => process.exit(130));
  };
  process.once("SIGINT", onSigint);
  process.once("SIGTERM", onSigint);

  try {
    if (!dryRun) await flushPushedLandings(client, cwd, config.defaultBranch);
    getOriginMainSha(config.defaultBranch, cwd, true);
    await refuseHandedOver(client, config.defaultBranch, cwd, typeof flags.task === "string" ? flags.task : null);
    const overrideReason = typeof flags["override-reason"] === "string" ? flags["override-reason"] : undefined;
    // Twice the test runs first and the token is asked for afterwards, so nobody waits for it. Work that
    // lost the race both times gets the token first and tests while holding it.
    const freeAttempts = 2;
    const maxAttempts = 12;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const holdWhileTesting = attempt > freeAttempts;
      if (!overrideReason) refuseRemoved(config.defaultBranch, cwd);
      const baseSha = getBaseMainSha(config.defaultBranch, cwd);
      const head = getHeadSha(cwd);
      const changedFiles = getChangedFilesAgainstBase(config.defaultBranch, cwd);
      if (changedFiles.length === 0) {
        console.log(say("[trunkmates] Değişen dosya yok, iniş atlandı.", "[trunkmates] No changed files, nothing to land."));
        return;
      }

      const weakened = weakenedBy(cwd, config.defaultBranch, config);
      const waits = needsPerson(speaker(callerSessionId(flags)), weakened, Boolean(flags["accept-test-change"]));
      if (waits) throw new Error(waits);

      const classification = classifyChangedFiles(config, changedFiles);
      console.log(
        say(
          `[trunkmates] Deneme ${attempt}${holdWhileTesting ? " (main sürekli ilerliyor: jeton önce alınır, test jeton elde iken koşar)" : ""} | Şerit: ${classification.primaryLane.id} (kilit: ${classification.effectiveLockKey}) | ${changedFiles.length} dosya`,
          `[trunkmates] Attempt ${attempt}${holdWhileTesting ? " (main keeps moving: the token comes first, the test runs while holding it)" : ""} | Lane: ${classification.primaryLane.id} (lock: ${classification.effectiveLockKey}) | ${plural(changedFiles.length, "file")}`
        )
      );

      if (attempt === 1) for (const w of untestedParts(config, changedFiles, cwd)) console.warn(say(`[trunkmates] Uyarı: ${w}`, `[trunkmates] Warning: ${w}`));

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
            say(
              `[ETKİ RADARI] Akışlar: [${Array.from(flowSet).join(", ") || "-"}] | Tablolar: [${Array.from(tableSet).join(", ") || "-"}] | 1-hop Komşular: ${neighborSet.size}`,
              `[IMPACT RADAR] Flows: [${Array.from(flowSet).join(", ") || "-"}] | Tables: [${Array.from(tableSet).join(", ") || "-"}] | 1-hop neighbours: ${neighborSet.size}`
            )
          );
        }
      } catch {
        // Non-fatal; never block landing if graph is empty
      }

      // 1. Run lane test command(s) without holding the Landing Token (output streams live)
      // Checked before a long test run, not only after it: a dirty tree can never land.
      const dirty = getDirtyPaths(cwd);
      if (dirty.length > 0 && !dryRun) throw new Error(uncommittedMessage(dirty, cwd));
      const swept = sweepDeadBaselines(cwd);
      if (swept > 0) console.log(say(
        `[trunkmates] Yarıda kalmış ${swept} geçici taban worktree'si temizlendi.`,
        `[trunkmates] Cleaned up ${plural(swept, "temporary baseline work tree")} left from an interrupted run.`
      ));
      const recorded = new Map<string, NonNullable<(typeof classification.matchedLanes)[number]["testReport"]>>();
      const red = (message: string): Error => {
        const behind = Number(tryRunGit(["rev-list", "--count", `HEAD..origin/${config.defaultBranch}`], cwd) ?? 0);
        return new Error(behind > 0 ? say(
          `${message}\nBu dal origin/${config.defaultBranch} dalının ${behind} commit gerisinde; hata orada düzelmiş olabilir. Önce: git rebase origin/${config.defaultBranch}`,
          `${message}\nThis branch is ${plural(behind, "commit")} behind origin/${config.defaultBranch}; the error may be fixed there. First: git rebase origin/${config.defaultBranch}`
        ) : message);
      };
      const runLaneTests = async (testBase: string): Promise<void> => {
        for (const cmd of classification.testCommands) {
          // A lane with `testReport` is judged against the base commit: only new failures block.
          const { report, timeoutMinutes, limits } = laneRun(classification.matchedLanes, cmd);
          const timeoutMs = timeoutMinutes * 60_000;
          const releaseLock = report || usesWorkers(cmd) ? await acquireTestLock(cwd) : () => {};
          try {
            if (report) {
              const verdict = await runReportedLane({
                cwd,
                baseSha: testBase,
                command: cmd,
                report,
                limits,
                timeoutMs,
                fresh: Boolean(flags["fresh-baseline"]),
                allTests: Boolean(flags["all-tests"]),
                records: { load: (key) => client.getTestRecords(key) }
              });
              if (report.affectedOnly && report.shareRecords !== false) recorded.set(cmd, report);
              if (!verdict.ok) throw red(verdict.message);
              console.log(verdict.message);
              continue;
            }
            // Measured after the lock: another landing's test run no longer holds the memory.
            const filled = fillWorkers(cmd, computeWorkers(limits));
            console.log(say(`[trunkmates] Şerit testi çalıştırılıyor: ${filled}`, `[trunkmates] Running the lane test: ${filled}`));
            const { result: res } = await runLaneCommand(filled, cwd, { timeoutMs });
            if (!res.ok) {
              throw red(
                say(
                  `Şerit testi başarısız oldu (exit=${res.exitCode}${res.signal ? `, sinyal=${res.signal}` : ""}${res.timedOut ? `, süre sınırı ${timeoutMs / 60_000} dk aşıldı` : ""}): ${filled}`,
                  `The lane test failed (exit=${res.exitCode}${res.signal ? `, signal=${res.signal}` : ""}${res.timedOut ? `, over the time limit of ${timeoutMs / 60_000} min` : ""}): ${filled}`
                )
              );
            }
            console.log(say(`[trunkmates] Şerit testi geçti: ${filled}`, `[trunkmates] The lane test passed: ${filled}`));
          } finally {
            if (report) dropUnignoredReport(cwd, report);
            releaseLock();
          }
        }
        // Also while the token is held: what was tested must be what is pushed.
        const made = getDirtyPaths(cwd);
        if (made.length > 0 && !dryRun) {
          throw new Error(
            say(
              `Testler geçti ama koşarken çalışma kopyasında dosya oluştu ya da değişti (${made.slice(0, 10).join(", ")}${made.length > 10 ? ", …" : ""}). Üretilen dosyaysa .gitignore'a ekleyin; güncellenen bir kilit ya da snapshot dosyasıysa commit edin. Sonra yeniden çalıştırın.`,
              `The tests passed, but files appeared or changed in the work tree while they ran (${made.slice(0, 10).join(", ")}${made.length > 10 ? ", …" : ""}). Add generated files to .gitignore; commit an updated lock or snapshot file. Then run this again.`
            )
          );
        }
      };
      if (!holdWhileTesting) {
        await runLaneTests(baseSha);
        if (getHeadSha(cwd) !== head) throw new Error(say(
          "Test koşarken dal değişti; koşulan kod inecek kod değil. Yeniden çalıştırın.",
          "The branch changed while the test ran; the code that was tested is not the code that would land. Run this again."
        ));
      }

      if (dryRun) {
        console.log(say("[trunkmates] --dry-run aktif; Landing Token ve push adımı atlandı.", "[trunkmates] --dry-run: the landing token and the push were skipped."));
        return;
      }

      // 2+3. Acquire token, wait, rebase + push while renewing it; any give-up releases the entry.
      const originMainSha = getOriginMainSha(config.defaultBranch, cwd, true) ?? undefined;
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
        imports: importsOfFiles(cwd, changedFiles),
        overrideReason,
        tokenTtlSeconds: config.landingTokenTtlSeconds,
        maxWaitMs: waitSeconds * 1000,
        expectedHead: head,
        verifyWhileHolding: holdWhileTesting ? runLaneTests : undefined,
        onQueueEntry: (rel) => {
          releaseCurrent = rel;
        }
      });

      if (result.kind === "reverify") {
        console.warn(
          say(
            `[trunkmates] Yeniden doğrulama gerekiyor: ${result.reason}. Güncel main üzerine rebase yapılıp yeniden deneniyor...`,
            `[trunkmates] Verification is needed again: ${result.reason}. Rebasing on the current main and trying again...`
          )
        );
        if (hasOriginRemote(cwd)) {
          runGit(["fetch", "origin", config.defaultBranch], cwd);
          if (!overrideReason) refuseRemoved(config.defaultBranch, cwd);
          await rebaseOrAbort(`origin/${config.defaultBranch}`, cwd);
        }
        continue;
      }
      if (result.kind !== "landed") return;

      console.log(
        say(
          `[trunkmates] BAŞARILI! '${classification.primaryLane.id}' şeridi '${config.defaultBranch}' dalına indi (${result.landedSha.slice(0, 8)})${taskId ? `, görev=${taskId}` : ""}.`,
          `[trunkmates] DONE! Lane '${classification.primaryLane.id}' landed on '${config.defaultBranch}' (${result.landedSha.slice(0, 8)})${taskId ? `, task=${taskId}` : ""}.`
        )
      );
      // Before the map is updated: a deleted file still has its importers there.
      await reportInterfaceChanges(client, cwd, { before: baseSha, after: result.landedSha, files: changedFiles, sessionId });
      await reportNotLive(client, cwd, result.landedSha, changedFiles);
      const watching = startCheckWatch(
        cwd,
        { sha: result.landedSha, sessionId, taskId: taskId ?? undefined, baseUrl: client.baseUrl, projectId: config.projectId },
        client.apiKey
      );
      if (watching) console.log(`[trunkmates] ${watching}`);
      const rest = leftBehind(cwd, config.defaultBranch);
      if (rest) console.log(`[trunkmates] ${rest}`);
      for (const [cmd, report] of recorded) {
        try {
          const packed = packRecords(cwd, cmd, report, result.landedSha);
          if (packed) await client.putTestRecords({ ...packed, session_id: sessionId });
        } catch (err) {
          console.log(say(
            `[trunkmates] Test kaydı paylaşılamadı (iniş etkilenmez): ${err instanceof Error ? err.message : String(err)}`,
            `[trunkmates] The test record could not be shared (the landing is not affected): ${err instanceof Error ? err.message : String(err)}`
          ));
        }
      }
      // Automatically trigger incremental code graph index update for landed files
      try {
        const scanned = scanProjectCodeGraph({
          cwd,
          config,
          full: true,
          onlyFiles: changedFiles
        });
        if (scanned.nodes.length > 0 || scanned.edges.length > 0 || scanned.deleted_paths.length > 0) {
          // #17: same chunked, retrying sender as `trunkmates index`, so a big landing (many files,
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
            say(
              `[trunkmates] Artımlı kod grafı güncellendi (${syncRes.chunks_sent} parça): ${syncRes.upserted_nodes} düğüm, ${syncRes.upserted_edges} kenar.`,
              `[trunkmates] The code graph was updated (${plural(syncRes.chunks_sent, "part")}): ${plural(syncRes.upserted_nodes, "node")}, ${plural(syncRes.upserted_edges, "edge")}.`
            )
          );
        }
      } catch (err) {
        // Non-fatal after successful landing; `trunkmates index` resends what is missing.
        const msg = err instanceof Error ? err.message : String(err);
        console.warn(say(
          `[trunkmates] Uyarı: iniş sonrası kod grafı gönderilemedi (${msg}); 'trunkmates index' ile tamamlayın.`,
          `[trunkmates] Warning: the code graph could not be sent after the landing (${msg}); 'trunkmates index' completes it.`
        ));
      }
      return;
    }

    throw new Error(say(`İniş ${maxAttempts} deneme sonunda tamamlanamadı.`, `The landing did not get through in ${plural(maxAttempts, "attempt")}.`));
  } finally {
    process.removeListener("SIGINT", onSigint);
    process.removeListener("SIGTERM", onSigint);
  }
}

async function cmdConfigSync(flags: Record<string, string | boolean>): Promise<void> {
  const config = loadProjectConfig();
  const client = createClientFromEnv(config, flags);
  await client.syncConfig(config);
  console.log(say(
    `[trunkmates] '${config.projectId}' yapılandırması Durable Object'e senkronize edildi.`,
    `[trunkmates] The settings of '${config.projectId}' were sent to the Durable Object.`
  ));
}

/** These commands read or delete everything: the worker takes only DASHBOARD_TOKEN for them. */
function ownerClient(flags: Record<string, string | boolean>): { client: BrainClient; projectId: string } {
  const token = process.env.DASHBOARD_TOKEN?.trim();
  if (!token) throw new Error(say(
    "Bu komut proje sahibinin anahtarını ister: DASHBOARD_TOKEN ortam değişkeni tanımlı değil.",
    "This command needs the project owner's key: the environment variable DASHBOARD_TOKEN is not set."
  ));
  const config = loadProjectConfig();
  return { client: createClientFromEnv(config, { ...flags, "api-key": token }), projectId: config.projectId };
}

async function cmdExport(positionals: string[], flags: Record<string, string | boolean>): Promise<void> {
  const { client, projectId } = ownerClient(flags);
  const file = path.resolve(invocationCwd, positionals[0] ?? `agent-brain-${projectId}-${new Date().toISOString().slice(0, 10)}.jsonl`);
  const res = await exportProject(client, projectId, file);
  console.log(say(
    `[trunkmates] '${projectId}' yedeği yazıldı: ${file} (${res.rows} kayıt). İçinde ajan mesajları ve devir yamaları var; dosyayı depoya koymayın.`,
    `[trunkmates] The backup of '${projectId}' was written: ${file} (${plural(res.rows, "record")}). It contains agent messages and handoff patches; keep it out of the repository.`
  ));
  if (res.missing.length > 0) console.log(say(
    `[trunkmates] Uyarı: ${res.missing.length} yamanın dosyası depoda bulunamadı: ${res.missing.join(", ")}`,
    `[trunkmates] Warning: files not found in storage for ${plural(res.missing.length, "patch", "patches")}: ${res.missing.join(", ")}`
  ));
}

async function cmdImport(positionals: string[], flags: Record<string, string | boolean>): Promise<void> {
  if (!positionals[0]) throw new Error(say("Kullanım: trunkmates import <yedek.jsonl>", "Usage: trunkmates import <backup.jsonl>"));
  const { client, projectId } = ownerClient(flags);
  const res = await importProject(client, path.resolve(invocationCwd, positionals[0]));
  console.log(say(
    `[trunkmates] '${res.from}' yedeği '${projectId}' projesine alındı: ${res.imported} kayıt${res.skipped ? `, ${res.skipped} kayıt atlandı` : ""}. Kod haritası için: trunkmates index --full`,
    `[trunkmates] The backup of '${res.from}' was imported into the project '${projectId}': ${plural(res.imported, "record")}${res.skipped ? `, ${plural(res.skipped, "record")} skipped` : ""}. For the code map: trunkmates index --full`
  ));
}

async function cmdRestore(flags: Record<string, string | boolean>): Promise<void> {
  const { client, projectId } = ownerClient(flags);
  const at = typeof flags.at === "string" ? Date.parse(flags.at) : NaN;
  const bookmark = typeof flags.bookmark === "string" ? flags.bookmark : undefined;
  if (!bookmark && Number.isNaN(at)) throw new Error(say(
    "Kullanım: trunkmates restore --at <2026-01-31T14:00:00Z> | --bookmark <işaret>  [--confirm <proje>]",
    "Usage: trunkmates restore --at <2026-01-31T14:00:00Z> | --bookmark <mark>  [--confirm <project>]"
  ));
  requireConfirm(flags, projectId, say(
    `'${projectId}' beyni ${bookmark ? "verilen işarete" : new Date(at).toISOString() + " anına"} döner; sonrasında yazılan her şey geri alınır.`,
    `The brain of '${projectId}' goes back ${bookmark ? "to the given mark" : `to ${new Date(at).toISOString()}`}; everything written after that is undone.`
  ));
  const res = await client.restoreProject(bookmark ? { bookmark } : { at });
  console.log(say(
    `[trunkmates] Geri dönüldü. Vazgeçmek için: trunkmates restore --bookmark ${res.undo_bookmark} --confirm ${projectId}`,
    `[trunkmates] Restored. To undo it: trunkmates restore --bookmark ${res.undo_bookmark} --confirm ${projectId}`
  ));
}

async function cmdDelete(positionals: string[], flags: Record<string, string | boolean>): Promise<void> {
  const [kind, id] = positionals;
  if (!kind || (kind !== "project" && !id)) throw new Error(say(
    "Kullanım: trunkmates delete <memory|task|message|answer|dead-end|contract|extension|event|session|wake-target> <kimlik>  ya da  trunkmates delete project --confirm <proje>",
    "Usage: trunkmates delete <memory|task|message|answer|dead-end|contract|extension|event|session|wake-target> <id>  or  trunkmates delete project --confirm <project>"
  ));
  const { client, projectId } = ownerClient(flags);
  if (kind !== "project") {
    await client.deleteRecord(kind, id!);
    console.log(say(`[trunkmates] Silindi: ${kind} '${id}'.`, `[trunkmates] Deleted: ${kind} '${id}'.`));
    return;
  }
  requireConfirm(flags, projectId, say(
    `'${projectId}' projesinin bütün hafızası, görevleri, yamaları ve arama dizini SİLİNİR ve geri gelmez. Önce yedek alın: trunkmates export`,
    `Every memory, task and patch of the project '${projectId}' and its search index will be DELETED and cannot come back. Make a backup first: trunkmates export`
  ));
  let vectors = 0;
  let files = 0;
  for (;;) {
    const step = await client.deleteProjectStep();
    vectors += step.vectors;
    files += step.files;
    if (step.done) break;
  }
  console.log(say(
    `[trunkmates] '${projectId}' silindi (${vectors} arama kaydı, ${files} yama dosyası). Kancalar kurulu kaldıkça yeni oturumlar projeyi boş olarak yeniden açar; bırakıyorsanız .claude/settings.json'daki Trunkmates kancalarını da kaldırın.`,
    `[trunkmates] '${projectId}' was deleted (${plural(vectors, "search entry", "search entries")}, ${plural(files, "patch file")}). While the hooks are installed, new sessions open the project again, empty; if you are leaving, also take the Trunkmates hooks out of .claude/settings.json.`
  ));
}

function requireConfirm(flags: Record<string, string | boolean>, projectId: string, what: string): void {
  if (flags.confirm !== projectId) throw new Error(say(
    `${what}\nHiçbir şey yapılmadı. Onaylamak için: --confirm ${projectId}`,
    `${what}\nNothing was done. To confirm: --confirm ${projectId}`
  ));
}

function discoverLocalMemoryFiles(cwd: string, explicitFrom?: string, extraConfigDirs: string[] = []): string[] {
  if (explicitFrom) {
    const resolved = path.resolve(invocationCwd, explicitFrom);
    if (!fs.existsSync(resolved)) {
      throw new Error(say(`Belirtilen kaynak bulunamadı: ${resolved}`, `The given source was not found: ${resolved}`));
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
        say(
          `[trunkmates] Taşınacak yerel Markdown hafıza dosyası bulunamadı (aranan: ${roots.map((r) => path.join(r, "projects", encodeClaudeProjectDir(path.resolve(cwd)), "memory")).join(", ")}, .claude/memory, MEMORY.md). Özel bir yol için --from <yol>, Ortak Beyin için --from-beyin <beyin.db> kullanabilirsiniz.`,
          `[trunkmates] No local Markdown memory files to move were found (looked in: ${roots.map((r) => path.join(r, "projects", encodeClaudeProjectDir(path.resolve(cwd)), "memory")).join(", ")}, .claude/memory, MEMORY.md). Use --from <path> for another place, or --from-beyin <beyin.db> for Ortak Beyin.`
        )
      );
      return;
    }
    const baseDir = fromPath ? path.resolve(invocationCwd, fromPath) : null;
    for (const file of files) {
      const raw = fs.readFileSync(file, "utf8");
      const label = baseDir && fs.statSync(baseDir).isDirectory() ? path.relative(baseDir, file) : path.basename(file);
      allCandidates.push(...memoryCandidatesFromNote(prepareMemoryMarkdown(raw, file), label, memoryNoteTitle(raw)));
    }
    sourceLabel = say(`${files.length} dosya`, `${plural(files.length, "file")}`);
  }
  if (allCandidates.length === 0) {
    console.log(say(`[trunkmates] Taşınacak hafıza adayı bulunamadı (${sourceLabel}).`, `[trunkmates] No memory to move was found (${sourceLabel}).`));
    return;
  }

  const accepted = allCandidates.filter((c) => c.rejectedReason === null);
  const rejected = allCandidates.filter((c) => c.rejectedReason !== null);

  console.log(say(`\n=== TRUNKMATES MEMORY MIGRATION ÖNİZLEME (${sourceLabel}) ===`, `\n=== TRUNKMATES MEMORY MIGRATION PREVIEW (${sourceLabel}) ===`));
  console.log(say(`  Toplam aday : ${allCandidates.length}`, `  Found       : ${allCandidates.length}`));
  console.log(say(`  Temiz aday  : ${accepted.length}`, `  Accepted    : ${accepted.length}`));
  console.log(say(`  Reddedilen  : ${rejected.length} (secret/token/yerel yol koruması)\n`, `  Refused     : ${rejected.length} (secret/token/local path protection)\n`));

  if (rejected.length > 0) {
    console.log(say("[REDDEDİLEN ADAYLAR — YÜKLENMEYECEK]", "[REFUSED — WILL NOT BE UPLOADED]"));
    for (const r of rejected) {
      console.log(`  - [${say("RED", "REFUSED")}: ${r.rejectedReason}] (${r.source}) ${r.content.slice(0, 70)}...`);
    }
    console.log("");
  }

  if (accepted.length === 0) {
    console.log(say("[trunkmates] Yüklenecek temiz hafıza adayı kalmadı.", "[trunkmates] No clean memory is left to upload."));
    return;
  }

  console.log(say("[YÜKLENECEK ADAYLAR]", "[TO BE UPLOADED]"));
  for (const [idx, item] of accepted.entries()) {
    console.log(`  ${idx + 1}. [${item.category}] (${item.source}) ${item.content}`);
  }
  console.log("");

  if (dryRun) {
    console.log(say("[trunkmates] --dry-run aktif; sunucuya hiçbir kayıt gönderilmedi.", "[trunkmates] --dry-run: nothing was sent to the server."));
    return;
  }

  if (!autoYes && process.stdin.isTTY) {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    try {
      const ans = await rl.question(
        say(
          `${accepted.length} kayıt '${config.projectId}' ortak hafızasına yüklensin mi? [e/H]: `,
          `Upload ${plural(accepted.length, "record")} to the shared memory of '${config.projectId}'? [y/N]:`
        )
      );
      if (!["e", "evet", "y", "yes"].includes(ans.trim().toLowerCase())) {
        console.log(say("[trunkmates] İşlem iptal edildi.", "[trunkmates] Cancelled."));
        return;
      }
    } finally {
      rl.close();
    }
  }

  const client = createClientFromEnv(config, flags);
  let uploaded = 0;
  let skippedDuplicates = 0;
  let absorbed = 0;

  for (const item of accepted) {
    // The brain knows every record; it answers with the one that is there instead of writing it twice.
    const saved = await client.saveMemory({
      category: item.category,
      scope: item.scope,
      content: item.content.trim(),
      created_by: "migrate-memory"
    });
    if (saved.already_saved) skippedDuplicates++;
    else uploaded++;
    absorbed += saved.absorbed?.length ?? 0;
  }

  console.log(
    say(
      `[trunkmates] Tamamlandı: ${uploaded} yeni kayıt yüklendi, ${skippedDuplicates} mükerrer kayıt atlandı, ${rejected.length} hassas aday reddedildi${absorbed > 0 ? `, yeni kayıtların içinde aynen bulunan ${absorbed} eski parça emekliye ayrıldı` : ""}.`,
      `[trunkmates] Done: ${plural(uploaded, "new record")} uploaded, ${plural(skippedDuplicates, "duplicate")} skipped, ${rejected.length} sensitive ones refused${absorbed > 0 ? `, ${plural(absorbed, "old piece")} retired because the new records hold the same text` : ""}.`
    )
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
  if (!Number.isFinite(maxAgeRaw) || maxAgeRaw <= 0) throw new Error(say("--max-age-days pozitif bir sayı olmalı", "--max-age-days must be a positive number"));
  const dbPath = resolveBeyinDbPath(path.resolve(invocationCwd, from));
  const tasks = orderByDependencies(await readBeyinTasks(dbPath, { maxAgeDays: maxAgeRaw }));

  console.log(say(`\n=== ORTAK BEYİN → TRUNKMATES GÖREV AKTARIMI ÖNİZLEME (${dbPath}) ===`, `\n=== ORTAK BEYIN → TRUNKMATES TASK MIGRATION PREVIEW (${dbPath}) ===`));
  if (tasks.length === 0) {
    console.log(say(
      "[trunkmates] Aktarılacak yarım iş bulunamadı (açık görev, açık parça ya da bitmemiş ana görev yok).",
      "[trunkmates] No unfinished work to move was found (no open task, open part or unfinished main goal)."
    ));
    return;
  }
  for (const [i, t] of tasks.entries()) {
    const deps = t.depends_on.length ? ` ← ${say("bekler", "waits for")}: ${t.depends_on.join(", ")}` : "";
    const red = t.redacted.length ? ` [${say("gizlendi", "hidden")}: ${t.redacted.join(", ")}]` : "";
    console.log(`  ${i + 1}. ${t.task_id} [${t.status}] ${t.title}${deps}${red}`);
  }
  console.log(
    say(
      `\n  Toplam ${tasks.length} görev. Var olan görevlere dokunulmaz (aynı task_id atlanır); hassas değerler yüklenmeden gizlenir.`,
      `\n  ${plural(tasks.length, "task")} in total. Existing tasks are left alone (the same task_id is skipped); sensitive values are masked before the upload.`
    )
  );
  if (dryRun) {
    console.log(say("[trunkmates] --dry-run aktif; sunucuya hiçbir görev gönderilmedi.", "[trunkmates] --dry-run: no task was sent to the server."));
    return;
  }
  if (!autoYes) {
    if (!process.stdin.isTTY) {
      console.log(say(
        "[trunkmates] Onay için etkileşimli terminal gerekiyor; otomatik çalıştırmada --yes verin.",
        "[trunkmates] Confirming needs an interactive terminal; pass --yes in an automatic run."
      ));
      return;
    }
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    try {
      const ans = await rl.question(say(
        `${tasks.length} görev '${config.projectId}' beynine aktarılsın mı? [e/H]: `,
        `Move ${plural(tasks.length, "task")} to the brain of '${config.projectId}'? [y/N]:`
      ));
      if (!["e", "evet", "y", "yes"].includes(ans.trim().toLowerCase())) {
        console.log(say("[trunkmates] İşlem iptal edildi.", "[trunkmates] Cancelled."));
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
        current_cursor: { phase: "planning", next_immediate_action: t.next_action || say("Görevi incele ve devam et.", "Look at the task and go on.") },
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
    say(
      `[trunkmates] Tamamlandı: ${created} görev aktarıldı, ${skipped} görev zaten vardı (dokunulmadı). Ajanlar bunları oturum açılışında "sahipsiz açık görevler" olarak görür ve resume_task ile devralır.`,
      `[trunkmates] Done: ${plural(created, "task")} moved, ${skipped} were already there (left alone). Agents see them as "open tasks nobody is working on" when a session opens and take them over with resume_task.`
    )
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

/** Tells the sessions whose open work uses an interface these commits changed. Never fails the caller. */
async function reportInterfaceChanges(
  client: ReturnType<typeof createClientFromEnv>,
  cwd: string,
  range: { before: string; after: string; files: string[]; sessionId?: string }
): Promise<void> {
  try {
    const read = gitFileReader(cwd, range.before, range.after, range.files);
    const changes = diffInterfaces(range.files, read);
    if (range.sessionId && changes.length === 0) return;
    const { notified } = await client.reportInterfaceChanges({
      session_id: range.sessionId,
      sha: range.after,
      ...(range.sessionId ? {} : { shas: (tryRunGit(["rev-list", "--max-count=1000", `${range.before}..${range.after}`], cwd) ?? "").split("\n").filter(Boolean) }),
      changed_files: range.files.slice(0, 5000),
      changes
    });
    if (notified.length > 0) console.log(say(
      `[trunkmates] Değişen arayüzü kullanan ${notified.length} oturuma haber verildi.`,
      `[trunkmates] Told ${plural(notified.length, "session")} using the changed interface.`
    ));
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.warn(say(
      `[trunkmates] Uyarı: arayüz değişikliği öteki oturumlara bildirilemedi: ${msg}`,
      `[trunkmates] Warning: the interface change could not be reported to the other sessions: ${msg}`
    ));
  }
}

async function reportNotLive(client: ReturnType<typeof createClientFromEnv>, cwd: string, sha: string, files: string[]): Promise<void> {
  try {
    const root = getRepoRoot(cwd);
    const gone = new Set<string>();
    for (const f of files) {
      const m = /^(.*?supabase\/functions\/([^/]+))\//.exec(f);
      if (m && !fs.existsSync(path.join(root, m[1]!))) gone.add(`edge:${m[2]}`);
    }
    const { pending } = await client.landedNotLive({ sha, gone: [...gone].slice(0, 500) });
    if (pending.length === 0) return;
    const some = pending.slice(0, 15).map((p) => p.resource).join(", ");
    console.log(say(
      `[trunkmates] Main'de ama henüz yayında değil (${pending.length}): ${some}${pending.length > 15 ? " …" : ""}. Canlıda eski hâli çalışıyor; yayınlanınca bu kayıt kendiliğinden kapanır.`,
      `[trunkmates] On main but not deployed yet (${pending.length}): ${some}${pending.length > 15 ? " …" : ""}. The old version is still live; this entry closes by itself after a deploy.`
    ));
  } catch (err) {
    console.log(say(
      `[trunkmates] Yayın bekleyenler okunamadı (iniş etkilenmez): ${err instanceof Error ? err.message : String(err)}`,
      `[trunkmates] What waits for a deploy could not be read (the landing is not affected): ${err instanceof Error ? err.message : String(err)}`
    ));
  }
}

/**
 * Tells the brain the code map now matches `tip` (see RadarSummary.code_map_sha). Only when the
 * checkout was exactly the default-branch tip before the scan and still is: a feature branch must not
 * become "main". `open` are the files the scan took from the commit because their text here is not
 * committed; one that came since was read from the disk, and the next run sends it again.
 */
async function recordCodeMapHead(
  client: ReturnType<typeof createClientFromEnv>,
  defaultBranch: string,
  cwd: string,
  tip: { sha: string; branch: string } | null,
  open: Map<string, string | null>
): Promise<void> {
  if (!tip) return;
  const now = defaultBranchTip(defaultBranch, cwd);
  if (!now || now.sha !== tip.sha) return;
  if ([...uncommittedFiles(cwd).keys()].some((f) => !open.has(f))) {
    console.log(say(
      "[trunkmates] Dizinleme sürerken bir dosya değişti; harita işareti ilerletilmedi, sonraki çalıştırma tamamlar.",
      "[trunkmates] A file changed during indexing; the mark of the code map was not moved, the next run completes it."
    ));
    return;
  }
  try {
    await client.setCodeMapHead({ sha: tip.sha, branch: tip.branch });
  } catch (err) {
    // Older workers lack the route; the map itself is synced, only the marker is missing.
    console.warn(say(
      `[trunkmates] Dizin commit'i kaydedilemedi: ${err instanceof Error ? err.message : String(err)}`,
      `[trunkmates] The commit of the index could not be saved: ${err instanceof Error ? err.message : String(err)}`
    ));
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
  let tip = defaultBranchTip(config.defaultBranch, cwd);
  if (flags["since-brain"] && !full && !onlyFiles) {
    const radar = await client.getRadar();
    const since = radar.code_map_sha ?? null;
    const head = tryRunGit(["rev-parse", "HEAD"], cwd);
    if (since && head && since === head) {
      console.log(say(`[trunkmates] Kod haritası güncel (${head.slice(0, 8)}).`, `[trunkmates] The code map is up to date (${head.slice(0, 8)}).`));
      return;
    }
    const has = (sha: string) => tryRunGit(["cat-file", "-e", `${sha}^{commit}`], cwd) !== null;
    if (since && !has(since)) {
      // Another machine recorded a commit this clone has not seen: this clone may simply be behind.
      tryRunGit(["fetch", "--quiet", "origin", config.defaultBranch], cwd);
      tip = defaultBranchTip(config.defaultBranch, cwd);
    }
    const known = since ? tryRunGit(["merge-base", "--is-ancestor", since, "HEAD"], cwd) !== null : false;
    if (since && !known && !tip) {
      // Sending this checkout would put older (or unlanded) text over newer.
      const behind = has(since) && tryRunGit(["merge-base", "--is-ancestor", "HEAD", since], cwd) !== null;
      console.log(
        behind
          ? say(
            `[trunkmates] Kod haritası (${since.slice(0, 8)}) bu klondan yeni; bir şey gönderilmedi. Önce 'git pull' ile güncelleyin.`,
            `[trunkmates] The code map (${since.slice(0, 8)}) is newer than this clone; nothing was sent. Update first with 'git pull'.`
          )
          : say(
            `[trunkmates] Bu dal kod haritasının commit'ini (${since.slice(0, 8)}) içermiyor; bir şey gönderilmedi. '${config.defaultBranch}' dalını birleştirip yeniden deneyin.`,
            `[trunkmates] This branch does not contain the commit of the code map (${since.slice(0, 8)}); nothing was sent. Merge the '${config.defaultBranch}' branch and try again.`
          )
      );
      return;
    }
    if (since && known) {
      const inRange = (tryRunGit(["-c", "core.quotepath=off", "diff", "--name-only", "--no-renames", since, "HEAD"], cwd) ?? "")
        .split(/\r?\n/)
        .map((f) => f.trim())
        .filter(Boolean);
      const changed = inRange.filter((f) => isIndexable(f));
      // Commits that came around `land`. Only the default branch itself: a feature branch is not everybody's.
      if (tip && head === tip.sha && inRange.length > 0) await reportInterfaceChanges(client, cwd, { before: since, after: tip.sha, files: inRange });
      console.log(
        say(
          `[trunkmates] Kod haritası ${since.slice(0, 8)} → ${head?.slice(0, 8)}: ${changed.length} dizinlenebilir dosya değişmiş.`,
          `[trunkmates] Code map ${since.slice(0, 8)} → ${head?.slice(0, 8)}: ${plural(changed.length, "indexable file")} changed.`
        )
      );
      if (changed.length === 0) {
        await recordCodeMapHead(client, config.defaultBranch, cwd, tip, uncommittedFiles(cwd));
        return;
      }
      onlyFiles = changed;
      // The cache knows what this clone sent, not what another one wrote over it since.
      for (const f of changed) delete prevCache[f];
    } else {
      if (since) prevCache = {};
      console.log(
        since
          ? say(
            `[trunkmates] Son dizin commit'i (${since.slice(0, 8)}) '${config.defaultBranch}' geçmişinde yok (geçmiş yeniden yazılmış); bütün dosyalar içerik özetiyle kıyaslanıyor.`,
            `[trunkmates] The last indexed commit (${since.slice(0, 8)}) is not in the history of '${config.defaultBranch}' (the history was rewritten); every file is compared by its content hash.`
          )
          : say(
            "[trunkmates] Beyinde kayıtlı dizin commit'i yok; değişmiş dosyalar içerik özetiyle bulunuyor.",
            "[trunkmates] The brain has no indexed commit; changed files are found by their content hash."
          )
      );
    }
  }

  // The map of the default branch is what was committed there, not what somebody is writing on it.
  const open = tip ? uncommittedFiles(cwd) : new Map<string, string | null>();
  const scanned = scanProjectCodeGraph({
    cwd,
    config,
    full,
    onlyFiles,
    previousCache: prevCache,
    instead: open
  });

  if (scanned.large_files.length > 0 || scanned.truncated_files.length > 0) {
    const sample = scanned.truncated_files.slice(0, 5).join(", ");
    console.log(
      say(
        `[trunkmates] Büyük dosyalar: ${scanned.large_files.length} dosya 512 KB'tan büyük ve dizine alındı; ${scanned.truncated_files.length} dosya 4 MB sınırını aştı, yalnız ilk 4 MB işlendi${sample ? ` (${sample}${scanned.truncated_files.length > 5 ? ", ..." : ""})` : ""}.`,
        `[trunkmates] Large files: indexed although over 512 KB: ${plural(scanned.large_files.length, "file")}; over the limit of 4 MB, so only the first 4 MB were read: ${plural(scanned.truncated_files.length, "file")}${sample ? ` (${sample}${scanned.truncated_files.length > 5 ? ", ..." : ""})` : ""}.`
      )
    );
  }

  if (scanned.skipped_types.length > 0) {
    console.log(
      say(
        `[trunkmates] Kod haritasına alınmayan türler: ${scanned.skipped_types.slice(0, 8).map(([ext, n]) => `${ext} ${n}`).join(", ")}${scanned.skipped_types.length > 8 ? ", …" : ""}`,
        `[trunkmates] Kinds that are not in the code map: ${scanned.skipped_types.slice(0, 8).map(([ext, n]) => `${ext} ${n}`).join(", ")}${scanned.skipped_types.length > 8 ? ", …" : ""}`
      )
    );
  }

  // The local cache knows only what this clone sent. A full run on the default branch also removes files
  // the brain still has from elsewhere (deleted while no cache was looking).
  if (full && !onlyFiles && tip && tryRunGit(["rev-parse", "HEAD"], cwd) === tip.sha) {
    try {
      const known = new Set([...scanned.known_paths, ...scanned.deleted_paths]);
      const gone = (await client.listCodeMapFiles()).files.filter((f) => !known.has(f));
      scanned.deleted_paths.push(...gone);
      if (gone.length > 0) console.log(say(
        `[trunkmates] Depoda artık olmayan ${gone.length} dosya haritadan silinecek.`,
        `[trunkmates] Taking ${plural(gone.length, "file")} no longer in the repository out of the map.`
      ));
    } catch (err) {
      console.warn(say(
        `[trunkmates] Uyarı: haritadaki dosya listesi okunamadı, silinmiş dosyalar temizlenmedi: ${err instanceof Error ? err.message : String(err)}`,
        `[trunkmates] Warning: the list of files in the map could not be read, deleted files were not cleaned up: ${err instanceof Error ? err.message : String(err)}`
      ));
    }
  }

  if (scanned.nodes.length === 0 && scanned.deleted_paths.length === 0) {
    console.log(
      say(
        `[trunkmates] Değişen dosya yok (${scanned.scanned_files} dosya tarandı). Tam tarama için --full kullanın.`,
        `[trunkmates] No changed files (${plural(scanned.scanned_files, "file")} scanned). Use --full for a full scan.`
      )
    );
    if (!onlyFiles || flags["since-brain"]) await recordCodeMapHead(client, config.defaultBranch, cwd, tip, open);
    return;
  }

  // #17: whole files per chunk, retries with backoff, per-request timeout; the cache records
  // only chunks the worker accepted, so an interrupted run resumes with the unsent files.
  const chunkFiles = typeof flags["chunk-files"] === "string" ? Number(flags["chunk-files"]) : undefined;
  if (chunkFiles !== undefined && (!Number.isFinite(chunkFiles) || chunkFiles < 1)) {
    throw new Error(say("--chunk-files pozitif bir sayı olmalı.", "--chunk-files must be a positive number."));
  }
  const chunks = buildGraphSyncChunks(scanned, { maxFiles: chunkFiles });
  const rows = estimateRowsWritten(scanned.nodes.length, scanned.edges.length);
  if (rows > FREE_PLAN_ROWS_PER_DAY / 2) {
    console.log(
      say(
        `[trunkmates] Beyne en çok yaklaşık ${rows.toLocaleString("tr-TR")} satır yazılacak. Cloudflare ücretsiz planında günlük sınır ${FREE_PLAN_ROWS_PER_DAY.toLocaleString("tr-TR")} satırdır; dolarsa komut durur, 00:00 UTC'den sonra 'trunkmates index' kaldığı yerden sürer. Workers Paid planında sorun olmaz.`,
        `[trunkmates] At most about ${rows.toLocaleString("tr-TR")} rows will be written to the brain. Cloudflare's free plan allows ${FREE_PLAN_ROWS_PER_DAY.toLocaleString("tr-TR")} rows a day; if that runs out the command stops, and after 00:00 UTC 'trunkmates index' goes on where it stopped. On Workers Paid this is not a problem.`
      )
    );
  }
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
      say(
        `[trunkmates] ${scanned.changed_files} değişen dosya ${chunks.length} parçada gönderilecek.`,
        `[trunkmates] ${plural(scanned.changed_files, "changed file")} will be sent in ${plural(chunks.length, "part")}.`
      )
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
            console.log(say(`[trunkmates] Parça ${index + 1}/${chunks.length} gönderildi.`, `[trunkmates] Part ${index + 1}/${chunks.length} sent.`));
          }
        },
        onRetry: (index, attempt, delayMs, err) => {
          const msg = err instanceof Error ? err.message : String(err);
          console.warn(
            say(
              `[trunkmates] Parça ${index + 1}/${chunks.length} başarısız (${attempt}. deneme), ${Math.round(delayMs / 1000)} sn sonra yeniden denenecek: ${msg}`,
              `[trunkmates] Part ${index + 1}/${chunks.length} failed (attempt ${attempt}), trying again in ${Math.round(delayMs / 1000)} s: ${msg}`
            )
          );
        }
      }
    );
  } catch (err) {
    writeCache(true);
    if (err instanceof GraphSyncError) {
      throw new Error(
        say(
          `${err.message}\n[trunkmates] ${err.totals.chunks_sent}/${err.totals.chunks_total} parça kaydedildi; 'trunkmates index' yeniden çalıştırılınca kalan dosyalardan devam eder.`,
          `${err.message}\n[trunkmates] Saved ${err.totals.chunks_sent}/${plural(err.totals.chunks_total, "part")}; run 'trunkmates index' again and it goes on with the rest.`
        )
      );
    }
    throw err;
  }
  writeCache(true);

  if (res.implements_dropped) {
    console.warn(
      say(
        "[trunkmates] Uyarı: worker 'implements' kenar türünü tanımıyor (eski sürüm); bu kenarlar gönderilmedi. Worker güncellenince 'trunkmates index' bu dosyaları yeniden gönderir.",
        "[trunkmates] Warning: the Worker does not know the edge type 'implements' (old version); those edges were not sent. Once the Worker is updated, 'trunkmates index' sends these files again."
      )
    );
  }
  if (!hasFilesFlag(flags) || flags["since-brain"]) await recordCodeMapHead(client, config.defaultBranch, cwd, tip, open);
  console.log(
    say(
      `[trunkmates] Kod grafı senkronize edildi (${res.chunks_sent} parça${res.retries ? `, ${res.retries} yeniden deneme` : ""}): ${res.upserted_nodes} düğüm, ${res.skipped_unchanged} değişmemiş, ${res.upserted_edges} kenar, ${res.deleted_nodes} silinen, ${res.stale_memories_marked} bayat hafıza, ${res.vector_indexed} code_map vektörü.`,
      `[trunkmates] The code graph was synced (${plural(res.chunks_sent, "part")}${res.retries ? `, ${plural(res.retries, "retry", "retries")}` : ""}): ${plural(res.upserted_nodes, "node")}, ${res.skipped_unchanged} unchanged, ${plural(res.upserted_edges, "edge")}, ${res.deleted_nodes} deleted, ${res.stale_memories_marked} stale memories, ${res.vector_indexed} code_map vectors.`
    )
  );
}

async function cmdPublishSkeleton(
  positionals: string[],
  flags: Record<string, string | boolean>
): Promise<void> {
  const contractId = positionals[0];
  const rawFiles = positionals.slice(1);
  if (!contractId || rawFiles.length === 0) {
    throw new Error(say("Kullanım: trunkmates publish-skeleton <contract-id> <dosya1> [dosya2...]", "Usage: trunkmates publish-skeleton <contract-id> <file1> [file2...]"));
  }

  const cwd = process.cwd();
  const config = loadProjectConfig(cwd);
  const client = createClientFromEnv(config, flags);

  // Paths are given relative to where the user typed the command; store them repo-relative.
  const files = rawFiles.map((f) => {
    const abs = path.resolve(fs.realpathSync.native(invocationCwd), f);
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
      throw new Error(say(`İskelet dosyası bulunamadı: ${f}`, `Skeleton file not found: ${f}`));
    }
    const rel = path.relative(fs.realpathSync.native(cwd), abs).split(path.sep).join("/");
    if (rel.startsWith("../") || path.isAbsolute(rel)) {
      throw new Error(say(`İskelet dosyası depo dışında: ${f}`, `The skeleton file is outside the repository: ${f}`));
    }
    return rel;
  });

  // Asked before anything is pushed: a commit on main cannot be taken back because the name was wrong.
  if (!flags["no-push"] && !(await client.getContracts()).contracts.some((c) => c.contract_id === contractId)) {
    throw new Error(say(
      `'${contractId}' adında yayınlanmış bir sözleşme yok; hiçbir şey push edilmedi. Önce publish_contract ile yayınlayın.`,
      `There is no published contract named '${contractId}'; nothing was pushed. Publish it first with publish_contract.`
    ));
  }

  // Run typecheck before landing skeleton files
  const typecheckCmd = typeof flags.typecheck === "string" ? flags.typecheck : detectTypecheckCommand(cwd);
  if (!typecheckCmd) console.log(say(
    "[trunkmates] Bu projede tip kontrolü komutu bulunamadı; atlandı (vermek için: --typecheck <komut>).",
    "[trunkmates] No type check command was found in this project; skipped (to give one: --typecheck <command>)."
  ));
  if (typecheckCmd && !flags["skip-typecheck"]) {
    console.log(say(`[trunkmates] İskelet tip kontrolü çalıştırılıyor: ${typecheckCmd}`, `[trunkmates] Running the type check of the skeleton: ${typecheckCmd}`));
    const tc = await runShellCommand(typecheckCmd, cwd);
    if (!tc.ok) {
      throw new Error(say(`İskelet tip kontrolü başarısız oldu (exit=${tc.exitCode}).`, `The type check of the skeleton failed (exit=${tc.exitCode}).`));
    }
  }

  if (!hasOriginRemote(cwd)) {
    throw new Error(say(
      "publish-skeleton için 'origin' uzak deposu gerekli (iskelet origin/main üzerine ayrı commit olarak iner).",
      "publish-skeleton needs a remote named 'origin' (the skeleton lands as a commit of its own on origin/main)."
    ));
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
        say(
          `[trunkmates] İskelet commit'i ${isolated.commitSha ? isolated.commitSha.slice(0, 8) : "(değişiklik yok, zaten main'de)"} ← origin/${config.defaultBranch} ${isolated.upstreamSha.slice(0, 8)} | dosyalar: ${files.join(", ")}`,
          `[trunkmates] Skeleton commit ${isolated.commitSha ? isolated.commitSha.slice(0, 8) : "(no change, already on main)"} ← origin/${config.defaultBranch} ${isolated.upstreamSha.slice(0, 8)} | files: ${files.join(", ")}`
        )
      );
      if (flags["no-push"]) {
        console.log(say(
          "[trunkmates] --no-push: commit oluşturuldu ama itilmedi, sunucu bilgilendirilmedi.",
          "[trunkmates] --no-push: the commit was made but not pushed, and the server was not told."
        ));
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
            imports: importsOfFiles(cwd, files),
            tokenTtlSeconds: config.landingTokenTtlSeconds,
            push: (hooks) => isolated.push(hooks)
          });
        } catch (err) {
          // main moved between fetch and push: rebuild on the new tip and try again
          if (err instanceof GitCommandError && /rejected|fetch first|non-fast-forward/i.test(err.stderr) && attempt < maxAttempts) {
            console.warn(say(
              "[trunkmates] main ilerlemiş; iskelet commit'i yeni uç üzerine yeniden kuruluyor...",
              "[trunkmates] main moved on; building the skeleton commit again on its new tip..."
            ));
            continue;
          }
          throw err;
        }
        if (result.kind === "reverify") {
          console.warn(say(
            `[trunkmates] Yeniden doğrulama: ${result.reason}; iskelet yeniden kuruluyor...`,
            `[trunkmates] Verifying again: ${result.reason}; building the skeleton again...`
          ));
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
        say(
          `[trunkmates] İskelet '${res.contract.contract_id}' main'e indi (${landedSha.slice(0, 8)}). Bildirilen aboneler: ${res.notified_tasks.join(", ") || "yok"}`,
          `[trunkmates] Skeleton '${res.contract.contract_id}' landed on main (${landedSha.slice(0, 8)}). Subscribers told: ${res.notified_tasks.join(", ") || "none"}`
        )
      );
      return;
    } finally {
      isolated.cleanup();
    }
  }
  throw new Error(say(`İskelet ${maxAttempts} denemede main'e indirilemedi.`, `The skeleton did not get onto main in ${plural(maxAttempts, "attempt")}.`));
}

async function cmdDaemon(flags: Record<string, string | boolean>): Promise<void> {
  const cwd = process.cwd();
  const config = loadProjectConfig(cwd);
  const client = createClientFromEnv(config, flags);
  const taskId = typeof flags.task === "string" ? flags.task : undefined;

  const globalProfile = readGlobalProfile();
  const baseUrl = resolveWorkerUrl(config.workerUrl, flags);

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
    say(
      `[trunkmates daemon] Canlı uyandırma dinleyicisi başlatıldı (${wsUrl}, görev=${taskId ?? "tümü"})...`,
      `[trunkmates daemon] Listening for live wake-ups (${wsUrl}, task=${taskId ?? "all"})...`
    )
  );

  let attempt = 0;
  const connectLoop = () => {
    const ws = new WebSocket(wsUrl);
    ws.addEventListener("open", () => {
      attempt = 0;
      ws.send(JSON.stringify({ type: "AUTH", token }));
      console.log(say("[trunkmates daemon] WebSocket bağlantısı kuruldu (AUTH gönderildi).", "[trunkmates daemon] WebSocket connected (AUTH sent)."));
    });
    ws.addEventListener("message", (ev) => {
      try {
        const msg = JSON.parse(String(ev.data)) as { type?: string; data?: Record<string, unknown> };
        if (msg.type === "WAKE" && msg.data) {
          const targetTask = msg.data.task_id;
          if (!taskId || !targetTask || targetTask === taskId) {
            console.log(
              say(
                `\n[WAKE] [${String(msg.data.event_type)}] görev=${String(targetTask ?? "all")} -> ${String(msg.data.summary ?? "")}`,
                `\n[WAKE] [${String(msg.data.event_type)}] task=${String(targetTask ?? "all")} -> ${String(msg.data.summary ?? "")}`
              )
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
      console.warn(say(
        `[trunkmates daemon] Bağlantı koptu; ${delayMs}ms sonra yeniden bağlanılıyor...`,
        `[trunkmates daemon] The connection dropped; reconnecting in ${delayMs}ms...`
      ));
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
  const baseUrl = resolveWorkerUrl(config.workerUrl, flags);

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
  // Here --url is the address to wake, not the brain's: the key must not go there.
  const { url: _endpoint, ...brainFlags } = flags;
  const client = createClientFromEnv(config, brainFlags);

  const kindRaw = typeof flags.kind === "string" ? flags.kind : "claude_routine";
  if (kindRaw !== "claude_routine" && kindRaw !== "webhook" && kindRaw !== "daemon_ws") {
    throw new Error(say(
      "Geçersiz --kind değeri. Kullanılabilir: claude_routine, webhook, daemon_ws",
      "Invalid --kind. Possible values: claude_routine, webhook, daemon_ws"
    ));
  }

  const endpointUrl = typeof flags.url === "string" ? flags.url : undefined;
  if ((kindRaw === "claude_routine" || kindRaw === "webhook") && !endpointUrl) {
    throw new Error(
      say(
        `--kind ${kindRaw} için --url zorunludur (örn. https://api.anthropic.com/v1/claude_code/routines/<routine_id>/fire).`,
        `--kind ${kindRaw} needs --url (e.g. https://api.anthropic.com/v1/claude_code/routines/<routine_id>/fire).`
      )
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

  console.log(say(
    `[trunkmates] Uyandırma hedefi kaydedildi: ${rec.target_id} (kind=${rec.kind})`,
    `[trunkmates] Wake-up target registered: ${rec.target_id} (kind=${rec.kind})`
  ));
  if (rec.endpoint_url) {
    console.log(`  endpoint: ${rec.endpoint_url}`);
  }
  if (kindRaw === "claude_routine") {
    console.log(
      say(
        `  not: Cloudflare Worker'da 'wrangler secret put ${secretEnv}' ile Claude Routine Bearer token'ını (sk-ant-oat01-...) tanımlayın.`,
        `  note: in the Cloudflare Worker, set the bearer token of the Claude Routine (sk-ant-oat01-...) with 'wrangler secret put ${secretEnv}'.`
      )
    );
  }
}

/** Durable Objects free plan: https://developers.cloudflare.com/durable-objects/platform/pricing/ */
const FREE_PLAN_ROWS_PER_DAY = 100_000;

/** Upper bound (every file new): measured in worker/test/storage-cost.test.ts, indexes and search text included. */
function estimateRowsWritten(nodes: number, edges: number): number {
  return nodes * 10 + edges * 3;
}

/** `index` as the session-start hook runs it: nobody watches, so the outcome is left for the next session. */
async function runAutoIndex(run: () => Promise<void>): Promise<void> {
  const dir = path.join(process.cwd(), ".agent-brain-local");
  const done = (value: { ok: boolean; error?: string }) => {
    try {
      fs.writeFileSync(path.join(dir, "auto-index.json"), JSON.stringify({ ...value, at: new Date().toISOString() }));
      fs.rmSync(path.join(dir, "auto-index.lock"), { force: true });
    } catch {
      // the folder is gone: nothing to leave
    }
  };
  try {
    await run();
    done({ ok: true });
  } catch (err) {
    done({ ok: false, error: redactSecrets(err instanceof Error ? err.message : String(err)).slice(0, 500) });
    throw err;
  }
}

/** Files that land tested by the command of another part, though the project has a test for them. */
function untestedParts(config: AgentBrainConfig, files: string[], cwd: string): string[] {
  return lanesNobodyRuns(config, files, cwd).map(
    ({ lane, files: own }) =>
      say(
        `${own.length} dosya hiçbir şeride uymuyor (${own.slice(0, 3).join(", ")}${own.length > 3 ? ", …" : ""}); oysa projede onların testi var ve inişte koşmuyor: ${lane.testCommand}. ` +
      `Şeridi eklemek için: trunkmates init --redetect-lanes`,
        `No lane matches ${plural(own.length, "file")} (${own.slice(0, 3).join(", ")}${own.length > 3 ? ", …" : ""}), although the project has tests for them that do not run when landing: ${lane.testCommand}. To add the lane: trunkmates init --redetect-lanes`
      )
  );
}

/** The top-level directories with the most of these files: `scripts/ 12, tests/ 3`. */
function topDirs(files: string[]): string {
  const dirs = new Map<string, number>();
  for (const f of files) {
    const dir = f.includes("/") ? `${f.split("/")[0]}/` : f;
    dirs.set(dir, (dirs.get(dir) ?? 0) + 1);
  }
  return [...dirs].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([d, n]) => `${d} ${n}`).join(", ");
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

  console.log("\n=== TRUNKMATES DOCTOR ===");

  // 1. BRAIN_API_KEY env var
  const apiKey =
    (typeof flags["api-key"] === "string" ? flags["api-key"] : undefined) ??
    process.env.BRAIN_API_KEY ??
    "";
  if (apiKey) {
    pass("BRAIN_API_KEY", say(`tanımlı (uzunluk: ${apiKey.length} karakter)`, `set (length: ${plural(apiKey.length, "character")})`));
  } else {
    fail("BRAIN_API_KEY", say("tanımlı değil ('trunkmates setup' çalıştırın)", "not set (run 'trunkmates setup')"));
  }

  // 2. Global profile (~/.agent-brain/config.json)
  const globalProfile = readGlobalProfile();
  if (globalProfile?.defaultWorkerUrl) {
    pass("Global Config", `${getGlobalConfigPath()} -> ${globalProfile.defaultWorkerUrl}`);
    if (globalProfile.defaultClaudeRoutineUrl) {
      pass(say("Claude Routine (Bulut Uyandırma)", "Claude Routine (cloud wake-up)"), globalProfile.defaultClaudeRoutineUrl);
    }
  } else {
    warn("Global Config", say(
      `${getGlobalConfigPath()} bulunamadı ('trunkmates setup' önerilir)`,
      `${getGlobalConfigPath()} was not found ('trunkmates setup' is recommended)`
    ));
  }

  // 3. Project .agent-brain.json
  let projectConfig: AgentBrainConfig | null = null;
  try {
    projectConfig = loadProjectConfig(cwd);
    pass(
      ".agent-brain.json",
      say(
        `projectId=${projectConfig.projectId}, şeritler=[${projectConfig.lanes.map((l) => l.id).join(", ")}]`,
        `projectId=${projectConfig.projectId}, lanes=[${projectConfig.lanes.map((l) => l.id).join(", ")}]`
      )
    );
  } catch (err) {
    // No file: not a set up repository. A file nobody can read: every hook and command of it is off.
    (fs.existsSync(path.join(cwd, ".agent-brain.json")) ? fail : warn)(".agent-brain.json", err instanceof Error ? err.message : String(err));
  }

  let effectiveUrl = "";
  try {
    effectiveUrl = resolveWorkerUrl(projectConfig?.workerUrl, flags);
  } catch (err) {
    fail(say("Worker adresi", "Worker address"), err instanceof Error ? err.message : String(err));
  }

  // 4. Live /health check
  if (!effectiveUrl || effectiveUrl.includes("<your-subdomain>")) {
    fail(say("Canlı /health", "Live /health"), say("geçerli Worker URL bulunamadı", "no valid Worker URL was found"));
  } else {
    try {
      const healthRes = await fetch(`${effectiveUrl.replace(/\/+$/, "")}/health`);
      if (healthRes.ok) {
        const body = (await healthRes.json()) as { ok?: boolean; version?: string };
        if (body.ok) {
          pass(say("Canlı /health", "Live /health"), `${effectiveUrl}/health -> 200 OK (v${body.version ?? "?"})`);
        } else {
          fail(say("Canlı /health", "Live /health"), say("yanıt ok=false döndü", "the answer was ok=false"));
        }
      } else {
        fail(say("Canlı /health", "Live /health"), `HTTP ${healthRes.status}`);
      }
    } catch (err) {
      fail(say("Canlı /health", "Live /health"), err instanceof Error ? err.message : String(err));
    }
  }

  // 5. Live Auth check (/api/:projectId/radar)
  if (effectiveUrl && !effectiveUrl.includes("<your-subdomain>") && apiKey) {
    const pid = projectConfig?.projectId ?? "doctor-check";
    try {
      const client = new BrainClient({ baseUrl: effectiveUrl, projectId: pid, apiKey });
      const radar = await client.getRadar();
      pass(say("Canlı Auth (/radar)", "Live auth (/radar)"), say(`200 OK (aktif oturum: ${radar.active_sessions.length})`, `200 OK (active sessions: ${radar.active_sessions.length})`));
      try {
        const { status } = await client.getStatus();
        const mb = status.database_bytes / 1024 / 1024;
        const text = say(
          `${mb.toFixed(1)} MB, ${status.code_files} dosya haritada${status.vectors_pending > 0 ? `, ${status.vectors_pending} dosya anlam aramasını bekliyor` : ""}`,
          `${mb.toFixed(1)} MB, ${plural(status.code_files, "file")} in the map${status.vectors_pending > 0 ? `, ${plural(status.vectors_pending, "file")} waiting for the meaning index` : ""}`
        );
        if (mb > 800) warn("Beyin", say(
          `${text}. Ücretsiz planda nesne başına sınır 1 GB, ücretlide 10 GB`,
          `${text}. The limit per object is 1 GB on the free plan and 10 GB on the paid one`
        ));
        else pass("Beyin", text);
        const e = status.last_error;
        if (e && Date.now() - e.at < 7 * 86_400_000) warn(say("Beyindeki son hata", "Last error in the brain"), `${new Date(e.at).toLocaleString("tr-TR")}, ${e.where}: ${e.message}`);
      } catch (err) {
        // 404: an older worker. Right after a deploy the brain itself may still be on the old code.
        if (!/404/.test(String(err))) warn("Beyin", err instanceof Error ? err.message : String(err));
      }
    } catch (err) {
      fail(say("Canlı Auth (/radar)", "Live auth (/radar)"), err instanceof Error ? err.message : String(err));
    }
  } else {
    fail(say("Canlı Auth (/radar)", "Live auth (/radar)"), say(
      "Worker URL veya BRAIN_API_KEY eksik olduğu için doğrulanamadı",
      "could not be checked because the Worker URL or BRAIN_API_KEY is missing"
    ));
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
        fail(say("Canlı hook (/hooks)", "Live hook (/hooks)"), say(
          `${hookUrl} -> HTTP ${hookRes.status}: anahtar hook ucunda reddedildi`,
          `${hookUrl} -> HTTP ${hookRes.status}: the hook endpoint refused the key`
        ));
      } else if (hookRes.status === 405 || hookRes.ok) {
        pass(say("Canlı hook (/hooks)", "Live hook (/hooks)"), say(
          `${hookUrl} -> erişilebilir, anahtar kabul edildi (HTTP ${hookRes.status})`,
          `${hookUrl} -> reachable, the key was accepted (HTTP ${hookRes.status})`
        ));
      } else {
        warn(say("Canlı hook (/hooks)", "Live hook (/hooks)"), say(`${hookUrl} -> beklenmeyen HTTP ${hookRes.status}`, `${hookUrl} -> unexpected HTTP ${hookRes.status}`));
      }
    } catch (err) {
      fail(say("Canlı hook (/hooks)", "Live hook (/hooks)"), err instanceof Error ? err.message : String(err));
    }
  }

  // 5c. Tools the lanes need (#45): git always, deno for the Supabase functions lane, and every
  // package.json script a lane's testCommand runs.
  const gitBin = findOnPath("git");
  if (gitBin) pass("git", gitBin);
  else fail("git", say("PATH üzerinde bulunamadı (land/handoff/worktree çalışmaz)", "not found on PATH (land/handoff/worktree do not work)"));
  if (projectConfig) {
    const branchProblem = gitBin ? (remoteProblem(cwd) ?? defaultBranchProblem(projectConfig.defaultBranch, cwd)) : null;
    if (branchProblem) fail(say("Ana dal", "Main branch"), branchProblem);
    else pass(say("Ana dal", "Main branch"), projectConfig.defaultBranch);
    const notShared = unsharedSetup(cwd, projectConfig.defaultBranch);
    if (notShared.length > 0) warn(say("Kurulum dosyaları", "Setup files"), notShared.join("; "));
    const needsDeno = projectConfig.lanes.some((l) => l.paths.some((p) => p.startsWith("supabase/functions")));
    if (needsDeno) {
      const denoBin = findOnPath("deno");
      if (denoBin) pass("deno", denoBin);
      else warn("deno", say(
        "PATH üzerinde bulunamadı (functions şeridinin tip kontrolü land sırasında başarısız olur)",
        "not found on PATH (the type check of the functions lane fails when landing)"
      ));
    }
    const laneWarnings = checkLaneCommands(cwd, projectConfig.lanes).filter((w) => !/'deno'/.test(w) || !needsDeno);
    const tracked = splitNul(tryRunGit(["ls-files", "-z"], cwd) ?? "");
    const outside = tracked.length > 0 ? classifyChangedFiles(projectConfig, tracked).unmatchedFiles : [];
    if (outside.length > 0) {
      const fallback = classifyChangedFiles(projectConfig, [outside[0]!]).primaryLane;
      const text = say(
        `${outside.length}/${tracked.length} dosya hiçbir şeride uymuyor (${topDirs(outside)}); inişte yalnız '${fallback.id}' komutuyla sınanırlar: ${fallback.testCommand}`,
        `No lane matches ${outside.length} of ${plural(tracked.length, "file")} (${topDirs(outside)}); landing tests them only with '${fallback.id}': ${fallback.testCommand}`
      );
      if (runsTests(fallback.testCommand, cwd)) pass(say("Şeritsiz dosyalar", "Files without a lane"), text);
      else warn(say("Şeritsiz dosyalar", "Files without a lane"), say(`${text}. Bu komut test koşmuyor görünüyor`, `${text}. That command does not seem to run tests`));
      for (const w of untestedParts(projectConfig, outside, cwd)) warn(say("Koşmayan testler", "Tests that do not run"), w);
    }
    for (const [ids, files] of untestedLaneFiles(projectConfig, tracked, cwd)) {
      warn(
        say("Koşmayan testler", "Tests that do not run"),
        say(
          `${files.length} test dosyası, kendi klasöründeki kod değişince inişte koşmuyor görünüyor (${topDirs(files)}): '${ids}' şeridinin komutu test çalıştırmıyor. ` +
          `.agent-brain.json içinde bu klasörleri testlerini koşan şeride ekleyin ya da şeridin testCommand'ına testleri yazın`,
          `It seems that ${plural(files.length, "test file")} would not run when the code in their own folder lands (${topDirs(files)}): the command of lane '${ids}' runs no tests. In .agent-brain.json, add these folders to the lane that runs their tests, or put the tests into the lane's testCommand`
        )
      );
    }
    if (laneWarnings.length === 0) {
      pass(say("Şerit komutları", "Lane commands"), projectConfig.lanes.map((l) => `${l.id}: ${l.testCommand}`).join(" | "));
    } else {
      for (const w of laneWarnings) warn(say("Şerit komutları", "Lane commands"), w);
    }
  }

  // 6. .claude/settings.json: hooks installed, current and not switched off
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

      if ((parsed as { disableAllHooks?: boolean }).disableAllHooks === true) {
        fail(".claude/settings.json", say(
          "disableAllHooks=true: hiçbir kanca çalışmaz (kilit, radar, mesaj ve devir kapalı)",
          "disableAllHooks=true: no hook runs (locks, radar, messages and handoffs are off)"
        ));
      }
      if (Array.isArray(parsed.allowedHttpHookUrls) && parsed.allowedHttpHookUrls.length === 0) {
        warn(".claude/settings.json", say(
          "allowedHttpHookUrls boş bir liste: bütün HTTP kancaları engelli. Bilerek konduysa bırakın; eski bir init yazdıysa 'trunkmates init --open-http-hooks' kaldırır",
          "allowedHttpHookUrls is an empty list: every HTTP hook is blocked. Leave it if that is on purpose; if an old init wrote it, 'trunkmates init --open-http-hooks' takes it out"
        ));
      }

      const settingsHooks = (parsed as { hooks?: Record<string, Array<{ hooks?: unknown[] }>> }).hooks ?? {};
      const commandEvents = Object.entries(settingsHooks)
        .filter(([, groups]) =>
          Array.isArray(groups) &&
          groups.some((g) => Array.isArray(g?.hooks) && g.hooks.some((h) => isAgentBrainHook(h) && (h as { type?: string }).type === "command"))
        )
        .map(([event]) => event);
      const scriptExists = fs.existsSync(path.join(cwd, HOOK_SCRIPT_REL_PATH));
      const missingEvents = Object.keys(agentBrainHooksConfig()).filter((e) => !commandEvents.includes(e));
      const installed: Array<[string, string]> = [
        [HOOK_SCRIPT_REL_PATH, AGENT_BRAIN_HOOK_SCRIPT],
        [WAKE_SCRIPT_REL_PATH, AGENT_BRAIN_WAKE_SCRIPT]
      ];
      const staleScripts = installed
        .filter(([rel, current]) => {
          const file = path.join(cwd, rel);
          return fs.existsSync(file) && fs.readFileSync(file, "utf8").replace(/\r\n/g, "\n") !== current.replace(/\r\n/g, "\n");
        })
        .map(([rel]) => rel);
      if (commandEvents.length > 0) {
        // Command hooks (current template): no HTTP allow-lists needed; the script must exist.
        if (!scriptExists) {
          fail(".claude/settings.json", say(
            `${HOOK_SCRIPT_REL_PATH} bulunamadı ('trunkmates init' yeniden yazar)`,
            `${HOOK_SCRIPT_REL_PATH} was not found ('trunkmates init' writes it again)`
          ));
        } else if (missingEvents.length > 0) {
          warn(".claude/settings.json", say(
            `Trunkmates kancaları eksik (${missingEvents.join(", ")}); 'trunkmates init' ile güncelleyin`,
            `Trunkmates hooks are missing (${missingEvents.join(", ")}); update them with 'trunkmates init'`
          ));
        } else if (staleScripts.length > 0) {
          warn(".claude/settings.json", say(
            `kurulu kanca betiği bu CLI sürümünden farklı (${staleScripts.join(", ")}); 'trunkmates init' ile güncelleyin`,
            `the installed hook script differs from this CLI version (${staleScripts.join(", ")}); update it with 'trunkmates init'`
          ));
        } else {
          pass(".claude/settings.json", say(`Trunkmates komut kancaları: ${commandEvents.join(", ")}`, `Trunkmates command hooks: ${commandEvents.join(", ")}`));
        }
        // Idle-session waker: Stop and SessionStart command hooks with asyncRewake plus the script.
        const hasWaker = (event: string) => {
          const groups = settingsHooks[event];
          return (
            Array.isArray(groups) &&
            groups.some(
              (g) =>
                Array.isArray(g?.hooks) &&
                g.hooks.some(
                  (h: unknown) =>
                    isAgentBrainHook(h) &&
                    (h as { asyncRewake?: boolean }).asyncRewake === true &&
                    JSON.stringify((h as { args?: unknown }).args ?? []).includes("agent-brain-wake.mjs")
                )
            )
          );
        };
        if (!hasWaker("Stop")) {
          warn(say("Uyandırıcı", "Waker"), say(
            "Stop kancasında asyncRewake uyandırıcısı yok: boştaki oturuma gelen soru bir sonraki araç adımına kadar beklemez; 'trunkmates init' ile ekleyin",
            "the Stop hook has no asyncRewake waker: a question to an idle session waits until its next step; add it with 'trunkmates init'"
          ));
        } else if (!fs.existsSync(path.join(cwd, WAKE_SCRIPT_REL_PATH))) {
          fail(say("Uyandırıcı", "Waker"), say(
            `${WAKE_SCRIPT_REL_PATH} bulunamadı ('trunkmates init' yeniden yazar)`,
            `${WAKE_SCRIPT_REL_PATH} was not found ('trunkmates init' writes it again)`
          ));
        } else if (!hasWaker("SessionStart")) {
          warn(say("Uyandırıcı", "Waker"), say(
            "SessionStart uyandırıcısı yok (eski kurulum): sürdürülen oturum ilk turunu bitirene kadar uyandırılmaz; 'trunkmates init' ile güncelleyin",
            "there is no SessionStart waker (old setup): a resumed session is not woken until it has finished its first turn; update it with 'trunkmates init'"
          ));
        } else if (process.env.AGENT_BRAIN_WAKE === "0") {
          warn(say("Uyandırıcı", "Waker"), say("AGENT_BRAIN_WAKE=0: uyandırıcı bu ortamda kapalı", "AGENT_BRAIN_WAKE=0: the waker is off in this environment"));
        } else {
          pass(say("Uyandırıcı", "Waker"), say(
            "SessionStart + Stop, asyncRewake kurulu (kapatmak için AGENT_BRAIN_WAKE=0)",
            "SessionStart + Stop, asyncRewake installed (AGENT_BRAIN_WAKE=0 turns it off)"
          ));
        }
      } else if (hasUrlMatch && hasEnvAllow) {
        warn(
          ".claude/settings.json",
          say(
            "eski HTTP kancaları: SessionStart HTTP kancası Claude Code'da çalışmaz; 'trunkmates init' ile komut kancalarına geçin",
            "old HTTP hooks: a SessionStart HTTP hook does not work in Claude Code; move to command hooks with 'trunkmates init'"
          )
        );
      } else {
        fail(
          ".claude/settings.json",
          `allowedHttpHookUrls=${JSON.stringify(parsed.allowedHttpHookUrls ?? [])}, httpHookAllowedEnvVars=${JSON.stringify(parsed.httpHookAllowedEnvVars ?? [])}`
        );
      }
    } catch (err) {
      fail(".claude/settings.json", say(
        `JSON okunamadı: ${err instanceof Error ? err.message : String(err)}`,
        `the JSON could not be read: ${err instanceof Error ? err.message : String(err)}`
      ));
    }
  } else {
    warn(".claude/settings.json", say("bulunamadı ('trunkmates init' ile oluşturulabilir)", "not found ('trunkmates init' creates it)"));
  }

  // 7. Git status check
  const gitTop = tryRunGit(["rev-parse", "--show-toplevel"], cwd);
  if (!gitTop) {
    warn(say("Git Durumu", "Git status"), say("bu dizin bir Git deposu değil", "this folder is not a git repository"));
  } else {
    const branch = getCurrentBranch(cwd);
    const hasOrigin = hasOriginRemote(cwd);
    const dirtyLines = (tryRunGit(["status", "--porcelain"], cwd) ?? "")
      .split(/\r?\n/)
      .filter(Boolean).length;
    pass(
      say("Git Durumu", "Git status"),
      say(
        `dal=${branch}, origin=${hasOrigin ? "var" : "yok"}, bekleyen değişiklik=${dirtyLines}`,
        `branch=${branch}, origin=${hasOrigin ? "yes" : "no"}, uncommitted changes=${dirtyLines}`
      )
    );
    if (!hasOrigin) warn("Git origin", say(
      "tanımlı değil: 'trunkmates land' inemez, kod yedeği alınır ama başka makine depoyu bulamaz (git remote add origin <adres>)",
      "not set: 'trunkmates land' cannot land; code is backed up, but another machine cannot find the repository (git remote add origin <address>)"
    ));
  }
  if (gitTop) {
    if (isLocalStateGitignored(cwd)) {
      pass(".agent-brain-local/", say(".gitignore ile yok sayılıyor", "ignored through .gitignore"));
    } else {
      fail(".agent-brain-local/", say(
        "git tarafından yok sayılmıyor (kimlik/önbellek dosyaları commit'lenebilir; 'trunkmates init' ekler)",
        "git does not ignore it (credentials and cache files could be committed; 'trunkmates init' adds it)"
      ));
    }
  }

  console.log("");
  if (failures > 0) {
    console.log(say(
      `${RED}[trunkmates doctor] ${failures} kritik kontrol başarısız.${RESET}`,
      `${RED}[trunkmates doctor] ${plural(failures, "critical check")} failed.${RESET}`
    ));
    process.exitCode = 1;
  } else {
    console.log(say(`${GREEN}[trunkmates doctor] Tüm kritik kontroller geçti!${RESET}`, `${GREEN}[trunkmates doctor] Every critical check passed!${RESET}`));
  }
}

const HELP_TR = `Trunkmates CLI — Çoklu-Ajan Merkezi Beyin ve PR'sız Paralel İniş Aracı

Kullanım:
  trunkmates setup [--url <worker-url>] [--api-key <key>] [--routine-url <url>] [--routine-token <token>] [--deploy] [--no-persist-key] [--yes]
  trunkmates init [--project <id>] [--url <worker-url>] [--routine-url <url>] [--skip-migrate] [--redetect-lanes] [--redetect-flows] [--open-http-hooks] [--branch <dal>] [--lang tr|en] [--yes]
  trunkmates init --remove               (kurulumu bu depodan çıkar; senin ayarlarına dokunmaz)
  trunkmates doctor [--url <worker-url>]
  trunkmates trust <worker-url>          (ikinci bir beynin adresine anahtar gönderilmesine izin ver)
  trunkmates worktree <task-id> [--base <branch>]
  trunkmates status [--scope <path>]
  trunkmates handoff <task-id> [--goal <metin>] [--next <adım>] [--dead-end <not>] [--clear-patch] [--takeover] [--allow-secrets] [--profile <dir>]
  trunkmates resume <task-id> [--apply-patch] [--takeover]
  trunkmates report [--days 7] [--json]       # Hangi uyarı kaç kez işe karıştı, hangi araç hiç kullanılmadı
  trunkmates recover <task-id> [yedek]        # Oturumun origin'e gitmemiş kodunu yedekten yeni bir çalışma kopyasına açar
  trunkmates land [--session <id>] [--task <id>] [--override-reason <metin>] [--dry-run] [--all-tests] [--fresh-baseline] [--accept-test-change] [--chunk-files 25]
  trunkmates index [--full] [--since-brain] [--files a.ts,b.ts] [--chunk-files 25]
  trunkmates publish-skeleton <contract-id> <dosya1> [dosya2...] [--typecheck <komut> | --skip-typecheck] [--no-push]
  trunkmates daemon [--task <id>]
  trunkmates channel [--task <id>]
  trunkmates wake-register --kind <claude_routine|webhook|daemon_ws> --url <endpoint> [--task <id>] [--secret-env <NAME>]
  trunkmates migrate-memory [--from <dosya|klasör>] [--from-beyin [<beyin.db|klasör>]] [--claude-config-dir <dizin>] [--dry-run] [--yes]
  trunkmates migrate-tasks [--from-beyin <beyin.db|klasör>] [--max-age-days 30] [--dry-run] [--yes]
  trunkmates config-sync
  Proje sahibi (DASHBOARD_TOKEN ister):
  trunkmates export [<dosya.jsonl>]      (yedek; kod haritası hariç her şey)
  trunkmates import <dosya.jsonl>        (yalnız boş bir projeye)
  trunkmates restore --at <zaman> | --bookmark <işaret> [--confirm <proje>]   (son 30 gün)
  trunkmates delete <tür> <kimlik>  |  trunkmates delete project --confirm <proje>

Ortam Değişkenleri:
  BRAIN_API_KEY          Worker Bearer API anahtarı (zorunlu)
  DASHBOARD_TOKEN        Proje sahibinin anahtarı (yalnız export/import/restore/delete)
  AGENT_BRAIN_URL        Worker URL (.agent-brain.json içindeki workerUrl değerini ezer)
  AGENT_BRAIN_SESSION_ID Oturum kimliği
  AGENT_BRAIN_LANG       tr | en: iletilerin dili (yoksa .agent-brain.json içindeki language, o da yoksa sistemin dili)
`;

const HELP_EN = `Trunkmates CLI — shared brain for many coding agents, and parallel landing without pull requests

Usage:
  trunkmates setup [--url <worker-url>] [--api-key <key>] [--deploy] [--no-persist-key] [--yes]
                                          once per machine; --deploy also creates your Cloudflare Worker
  trunkmates init [--project <id>] [--branch <branch>] [--url <worker-url>] [--lang tr|en] [--skip-migrate]
                   [--redetect-lanes] [--redetect-flows] [--open-http-hooks] [--yes]
                                          connect this repository
  trunkmates init --remove               take the setup out of this repository; your own settings stay
  trunkmates doctor [--url <worker-url>] check the setup
  trunkmates trust <worker-url>          allow the key to be sent to a second brain of yours
  trunkmates worktree <task-id> [--base <branch>]
  trunkmates status [--scope <path>]
  trunkmates handoff <task-id> [--goal <text>] [--next <step>] [--dead-end <note>] [--clear-patch] [--takeover] [--allow-secrets]
  trunkmates resume <task-id> [--apply-patch] [--takeover]
  trunkmates report [--days 7] [--json]       # What the brain did for the agents, and which tools nobody calls
  trunkmates recover <task-id> [backup]       # Opens a session's work that never reached origin in a new work tree
  trunkmates land [--task <id>] [--session <id>] [--override-reason <text>] [--dry-run] [--all-tests] [--fresh-baseline] [--accept-test-change]
                                          test your lane, then push to the default branch, one at a time
  trunkmates index [--full] [--since-brain] [--files a.ts,b.ts]
  trunkmates publish-skeleton <contract-id> <file> [file...] [--typecheck <command> | --skip-typecheck] [--no-push]
  trunkmates daemon [--task <id>]
  trunkmates channel [--task <id>]
  trunkmates wake-register --kind <claude_routine|webhook|daemon_ws> --url <endpoint> [--task <id>] [--secret-env <NAME>]
  trunkmates migrate-memory [--from <file|folder>] [--claude-config-dir <folder>] [--dry-run] [--yes]
  trunkmates migrate-tasks [--from-beyin <db|folder>] [--max-age-days 30] [--dry-run] [--yes]
  trunkmates config-sync

  Project owner only (needs DASHBOARD_TOKEN):
  trunkmates export [<file.jsonl>]       backup; everything but the code map
  trunkmates import <file.jsonl>         into an empty project only
  trunkmates restore --at <time> | --bookmark <mark> [--confirm <project>]     the last 30 days
  trunkmates delete <kind> <id>  |  trunkmates delete project --confirm <project>

Environment:
  BRAIN_API_KEY           key of your Worker (required)
  DASHBOARD_TOKEN         the owner's key (export/import/restore/delete only)
  AGENT_BRAIN_URL         Worker URL, instead of the one in .agent-brain.json
  AGENT_BRAIN_SESSION_ID  session id
  AGENT_BRAIN_LANG        tr | en: what Trunkmates speaks (else language in .agent-brain.json, else the system's language)
`;

function printHelp(): void {
  console.log(lang() === "tr" ? HELP_TR : HELP_EN);
}

/** Commands that do not operate on a repository (they never change directory). */
const NON_REPO_COMMANDS = new Set(["setup", "help", "--help", "-h"]);

async function main(): Promise<void> {
  const { command, positionals, flags, problems } = parseArgs(process.argv.slice(2));
  if (command === "--version" || command === "-v" || command === "version") {
    // The hook reads the second part: a command older than the hook leaves some of its work undone.
    console.log(`${(JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string }).version} (hook ${HOOK_SCRIPT_VERSION})`);
    return;
  }
  lang(); // settled before the command: `init --remove` deletes the file that says it
  // Yardım ve bilinmeyen bayrak, komut hiçbir şey yapmadan ÖNCE (land --help gerçek iniş başlatıyordu).
  if (yardimIstendi(command, positionals, flags)) {
    printHelp();
    return;
  }
  const bilinmeyen = bilinmeyenBayraklar(command, flags);
  if (bilinmeyen.length) throw new Error(bilinmeyenBayrakMesaji(command, bilinmeyen));
  if (problems.length) throw new Error(say(
    `${problems.join("; ")}. Hiçbir işlem yapılmadı. Yardım: trunkmates --help`,
    `${problems.join("; ")}. Nothing was done. Help: trunkmates --help`
  ));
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
    case "trust": {
      const target = positionals[0];
      if (!target || !URL.canParse(target)) throw new Error(say("Kullanım: trunkmates trust <worker-url>", "Usage: trunkmates trust <worker-url>"));
      const origin = trustWorkerUrl(target);
      console.log(say(
        `[trunkmates] ${origin} senin beynin olarak kaydedildi; anahtar o adrese de gönderilebilir.`,
        `[trunkmates] ${origin} was saved as a brain of yours; the key may be sent to that address too.`
      ));
      break;
    }
    case "doctor":
      await cmdDoctor(flags);
      break;
    case "worktree":
      await cmdWorktree(positionals, flags);
      break;
    case "status":
      await cmdStatus(flags);
      break;
    case "report": {
      const days = flags.days === undefined ? 7 : Number(flags.days);
      if (!Number.isInteger(days) || days < 1 || days > 90) throw new Error(say("--days 1 ile 90 arasında bir sayı olmalı", "--days must be a number from 1 to 90"));
      const { usage } = await createClientFromEnv(loadProjectConfig(), flags).getUsage(days);
      console.log(flags.json ? JSON.stringify(usage, null, 2) : formatUsage(usage));
      break;
    }
    case "handoff":
      await cmdHandoff(positionals, flags);
      break;
    case "resume":
      await cmdResume(positionals, flags);
      break;
    case "recover": {
      const config = loadProjectConfig();
      await recoverWork(createClientFromEnv(config, flags), process.cwd(), positionals[0], positionals[1]);
      break;
    }
    case "backup-work": {
      const config = loadProjectConfig();
      await runWorkBackup(createClientFromEnv(config, flags), config, callerSessionId(flags), process.cwd());
      break;
    }
    case "land":
      await cmdLand(flags);
      break;
    case "index":
      await (process.env.AGENT_BRAIN_AUTO_INDEX_RUN === "1" ? runAutoIndex(() => cmdIndex(flags)) : cmdIndex(flags));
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
    case "export":
      await cmdExport(positionals, flags);
      break;
    case "import":
      await cmdImport(positionals, flags);
      break;
    case "restore":
      await cmdRestore(flags);
      break;
    case "delete":
      await cmdDelete(positionals, flags);
      break;
    default:
      throw new Error(say(
        `Bilinmeyen komut: '${command}'. Komutlar: ${Object.keys(KOMUT_BAYRAKLARI).join(", ")}. Yardım: trunkmates --help`,
        `Unknown command: '${command}'. Commands: ${Object.keys(KOMUT_BAYRAKLARI).join(", ")}. Help: trunkmates --help`
      ));
  }
}

main().catch((err) => {
  console.error(plainText(`[trunkmates] ${say("HATA", "ERROR")}: ${err instanceof Error ? err.message : String(err)}`));
  process.exitCode = 1;
});
