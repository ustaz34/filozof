import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export interface GlobalAgentBrainProfile {
  defaultWorkerUrl: string;
  defaultClaudeRoutineUrl?: string;
  updatedAt: string;
}

export function getGlobalConfigPath(homeDir: string = os.homedir()): string {
  return path.join(homeDir, ".agent-brain", "config.json");
}

export function readGlobalProfile(homeDir: string = os.homedir()): GlobalAgentBrainProfile | null {
  const cfgPath = getGlobalConfigPath(homeDir);
  if (!fs.existsSync(cfgPath)) {
    return null;
  }
  try {
    const raw = fs.readFileSync(cfgPath, "utf8").replace(/^\uFEFF/, "");
    const parsed = JSON.parse(raw) as Partial<GlobalAgentBrainProfile>;
    if (typeof parsed.defaultWorkerUrl === "string" && parsed.defaultWorkerUrl.trim()) {
      const profile: GlobalAgentBrainProfile = {
        defaultWorkerUrl: parsed.defaultWorkerUrl.trim().replace(/\/+$/, ""),
        updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : new Date().toISOString()
      };
      if (typeof parsed.defaultClaudeRoutineUrl === "string" && parsed.defaultClaudeRoutineUrl.trim()) {
        profile.defaultClaudeRoutineUrl = parsed.defaultClaudeRoutineUrl.trim();
      }
      return profile;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Persists ONLY non-sensitive global settings (`defaultWorkerUrl`, optional `defaultClaudeRoutineUrl`)
 * into `~/.agent-brain/config.json`.
 * Secrets (like `BRAIN_API_KEY` or `CLAUDE_ROUTINE_TOKEN`) are NEVER written to this file.
 */
export function writeGlobalProfile(
  workerUrl: string,
  homeDir: string = os.homedir(),
  options?: { defaultClaudeRoutineUrl?: string }
): { path: string; profile: GlobalAgentBrainProfile } {
  const normalizedUrl = workerUrl.trim().replace(/\/+$/, "");
  new URL(normalizedUrl); // throws if invalid URL

  const existing = readGlobalProfile(homeDir);
  let normalizedRoutineUrl = existing?.defaultClaudeRoutineUrl;
  if (options?.defaultClaudeRoutineUrl !== undefined) {
    const trimmed = options.defaultClaudeRoutineUrl.trim();
    if (trimmed) {
      const parsedRoutine = new URL(trimmed);
      if (parsedRoutine.protocol !== "https:") {
        throw new Error("defaultClaudeRoutineUrl yalnızca https olabilir.");
      }
      normalizedRoutineUrl = parsedRoutine.toString();
    } else {
      normalizedRoutineUrl = undefined;
    }
  }

  const cfgPath = getGlobalConfigPath(homeDir);
  fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
  const profile: GlobalAgentBrainProfile = {
    defaultWorkerUrl: normalizedUrl,
    ...(normalizedRoutineUrl ? { defaultClaudeRoutineUrl: normalizedRoutineUrl } : {}),
    updatedAt: new Date().toISOString()
  };
  fs.writeFileSync(cfgPath, JSON.stringify(profile, null, 2) + "\n", "utf8");
  return { path: cfgPath, profile };
}

export interface LocalCredentialsHint {
  workerUrl?: string;
  brainApiKey?: string;
}

export function readLocalCredentialsHint(cwd: string = process.cwd()): LocalCredentialsHint | null {
  const credPath = path.join(cwd, ".agent-brain-local", "credentials.json");
  if (!fs.existsSync(credPath)) {
    return null;
  }
  try {
    const raw = fs.readFileSync(credPath, "utf8").replace(/^\uFEFF/, "");
    const parsed = JSON.parse(raw) as { workerUrl?: string; BRAIN_API_KEY?: string };
    return {
      workerUrl: typeof parsed.workerUrl === "string" ? parsed.workerUrl : undefined,
      brainApiKey: typeof parsed.BRAIN_API_KEY === "string" ? parsed.BRAIN_API_KEY : undefined
    };
  } catch {
    return null;
  }
}

const SHELL_ENV_START = "# agent-brain:env:start";
const SHELL_ENV_END = "# agent-brain:env:end";

export function upsertShellEnvExport(existingContent: string, apiKey: string): string {
  const escaped = apiKey.replace(/(["\\$`])/g, "\\$1");
  const block = `${SHELL_ENV_START}\nexport BRAIN_API_KEY="${escaped}"\n${SHELL_ENV_END}`;
  const startIdx = existingContent.indexOf(SHELL_ENV_START);
  const endIdx = existingContent.indexOf(SHELL_ENV_END);

  if (startIdx >= 0 && endIdx > startIdx) {
    const merged =
      existingContent.slice(0, startIdx) +
      block +
      existingContent.slice(endIdx + SHELL_ENV_END.length);
    return merged.endsWith("\n") ? merged : `${merged}\n`;
  }

  const trimmed = existingContent.trimEnd();
  if (!trimmed) return `${block}\n`;
  return `${trimmed}\n\n${block}\n`;
}

/** Owner-only file that holds the key on macOS/Linux (sourced by the shell rc file). */
export function getKeyEnvFilePath(homeDir: string = os.homedir()): string {
  return path.join(homeDir, ".agent-brain", "env");
}

/**
 * rc-file block that only SOURCES ~/.agent-brain/env: the key itself is not in .bashrc/.zshrc
 * (those are commonly world-readable, synced as dotfiles or pasted into issues). An older block
 * that exported the key inline is replaced, which removes the key from the rc file.
 */
export function upsertShellEnvSource(existingContent: string): string {
  const block = `${SHELL_ENV_START}\n[ -f "$HOME/.agent-brain/env" ] && . "$HOME/.agent-brain/env"\n${SHELL_ENV_END}`;
  const startIdx = existingContent.indexOf(SHELL_ENV_START);
  const endIdx = existingContent.indexOf(SHELL_ENV_END);
  if (startIdx >= 0 && endIdx > startIdx) {
    const merged = existingContent.slice(0, startIdx) + block + existingContent.slice(endIdx + SHELL_ENV_END.length);
    return merged.endsWith("\n") ? merged : `${merged}\n`;
  }
  const trimmed = existingContent.trimEnd();
  if (!trimmed) return `${block}\n`;
  return `${trimmed}\n\n${block}\n`;
}

export interface PersistedKey {
  /** Where the key is stored. */
  target: string;
  /** Always true: neither the Windows user environment nor the env file is encrypted. */
  plaintext: true;
  /** Who can read it, in plain words (Turkish, shown to the user). */
  protection: string;
  /** rc file that loads the key file (macOS/Linux), if any. */
  rcPath?: string;
}

/**
 * #47: stores BRAIN_API_KEY so new terminals / Claude Code sessions see it, and says truthfully how.
 * The key is stored in PLAIN TEXT in both cases (no OS keychain is used):
 *   - Windows: user environment variable (registry HKCU\Environment), readable by processes of this user.
 *   - macOS/Linux: ~/.agent-brain/env with mode 0600 (dir 0700), enforced with chmod even if the file
 *     existed; the shell rc file only sources it.
 */
export function persistBrainApiKeyToOsEnv(
  apiKey: string,
  options?: { platform?: NodeJS.Platform; homeDir?: string; shellPath?: string }
): PersistedKey {
  const platform = options?.platform ?? process.platform;
  const homeDir = options?.homeDir ?? os.homedir();

  // Make immediately available in current process
  process.env.BRAIN_API_KEY = apiKey;

  if (platform === "win32") {
    // Pass key via child env variable so it never appears in PowerShell CLI arguments
    const res = spawnSync(
      "powershell",
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "[Environment]::SetEnvironmentVariable('BRAIN_API_KEY', $env:AGENT_BRAIN_SETUP_KEY, 'User')"
      ],
      {
        encoding: "utf8",
        env: { ...process.env, AGENT_BRAIN_SETUP_KEY: apiKey }
      }
    );
    if (res.status !== 0) {
      throw new Error(
        `Windows kullanıcı ortam değişkeni yazılamadı: ${(res.stderr ?? res.stdout ?? "").trim()}`
      );
    }
    return {
      target: "Windows User Environment (HKCU\\Environment\\BRAIN_API_KEY)",
      plaintext: true,
      protection: "şifresiz; bu Windows kullanıcısıyla çalışan her program okuyabilir"
    };
  }

  const envPath = getKeyEnvFilePath(homeDir);
  fs.mkdirSync(path.dirname(envPath), { recursive: true, mode: 0o700 });
  fs.chmodSync(path.dirname(envPath), 0o700);
  const escaped = apiKey.replace(/(["\\$`])/g, "\\$1");
  fs.writeFileSync(envPath, `export BRAIN_API_KEY="${escaped}"\n`, { encoding: "utf8", mode: 0o600 });
  // writeFileSync's mode only applies when the file is created; enforce it for an existing file too.
  fs.chmodSync(envPath, 0o600);

  const shell = options?.shellPath ?? process.env.SHELL ?? "";
  const rcFile = shell.includes("zsh") ? ".zshrc" : ".bashrc";
  const rcPath = path.join(homeDir, rcFile);
  const existing = fs.existsSync(rcPath) ? fs.readFileSync(rcPath, "utf8") : "";
  const next = upsertShellEnvSource(existing);
  if (next !== existing) fs.writeFileSync(rcPath, next, "utf8");
  return {
    target: envPath,
    plaintext: true,
    protection: "şifresiz; dosya izni 600 (yalnız siz ve root okuyabilir)",
    rcPath
  };
}
