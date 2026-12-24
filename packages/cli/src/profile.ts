import { say } from "@agent-brain/shared";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export interface GlobalAgentBrainProfile {
  defaultWorkerUrl: string;
  defaultClaudeRoutineUrl?: string;
  /** Other brains of this user (`trunkmates trust`): the key may be sent there, too. */
  trustedWorkerUrls?: string[];
  updatedAt: string;
}

/** Why no brain can have this address, or null. */
export function unusableWorkerReason(workerUrl: string): string | null {
  if (!URL.canParse(workerUrl)) return say(`Worker adresi geçersiz: '${workerUrl}'.`, `Invalid Worker address: '${workerUrl}'.`);
  const url = new URL(workerUrl);
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (url.protocol === "https:" || (local && url.protocol === "http:")) return null;
  return say(
    `Worker adresi https değil (${workerUrl}); anahtar şifresiz gönderilmez.`,
    `The Worker address is not https (${workerUrl}); the key is not sent unencrypted.`
  );
}

const giveAddress = () => say("trunkmates init --url https://<doğru-adres>", "trunkmates init --url https://<right-address>");

/**
 * Why BRAIN_API_KEY must not go to this address, or null. The key opens every project of the brain, and
 * `.agent-brain.json` comes with the repository: a cloned repository must not choose where it goes. The
 * hook scripts apply the same rule (untrustedReason). An address on this machine is no exception: another
 * user or a container of the repository may listen there.
 */
export function untrustedWorkerReason(workerUrl: string, homeDir: string = os.homedir()): string | null {
  const unusable = unusableWorkerReason(workerUrl);
  if (unusable) return unusable;
  const url = new URL(workerUrl);
  const own = readGlobalProfile(homeDir);
  if (!own) {
    if (process.env.CLAUDE_CODE_REMOTE === "true") return null; // the key was given to that one environment
    return say(
      `Bu bilgisayarda hangi beynin senin olduğu kayıtlı değil; anahtar ${url.origin} adresine gönderilmedi. Adres doğruysa bir kez 'trunkmates trust ${url.origin}' çalıştır; yanlışsa: ${giveAddress()}`,
      `This computer does not know which brain is yours; the key was not sent to ${url.origin}. If the address is right, run 'trunkmates trust ${url.origin}' once; if it is wrong: ${giveAddress()}`
    );
  }
  const known = [own.defaultWorkerUrl, ...(own.trustedWorkerUrls ?? [])];
  if (known.some((k) => URL.canParse(k) && new URL(k).origin === url.origin)) return null;
  return (
    say(
      `Bu deponun .agent-brain.json dosyası anahtarını ${url.origin} adresine göndermek istiyor, ama senin beynin ${new URL(own.defaultWorkerUrl).origin}. ` +
    `Anahtar gönderilmedi. Adres gerçekten seninse bir kez 'trunkmates trust ${url.origin}' çalıştır; dosyadaki adres yanlışsa: ${giveAddress()}`,
      `The .agent-brain.json of this repository wants to send your key to ${url.origin}, but your brain is ${new URL(own.defaultWorkerUrl).origin}. The key was not sent. If that address really is yours, run 'trunkmates trust ${url.origin}' once; if the address in the file is wrong: ${giveAddress()}`
    )
  );
}

/** In one step: a half-written file would read as "no brain of my own". */
function saveProfile(profile: GlobalAgentBrainProfile, homeDir: string): void {
  const file = getGlobalConfigPath(homeDir);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(profile, null, 2) + "\n", "utf8");
  fs.renameSync(tmp, file);
}

/** Records a brain of this user: the first one becomes the default. */
export function trustWorkerUrl(workerUrl: string, homeDir: string = os.homedir()): string {
  const unusable = unusableWorkerReason(workerUrl);
  if (unusable) throw new Error(`${unusable} ${say("Kaydedilmedi.", "It was not saved.")}`);
  const origin = new URL(workerUrl).origin;
  const own = readGlobalProfile(homeDir);
  saveProfile(
    own
      ? { ...own, trustedWorkerUrls: [...new Set([...(own.trustedWorkerUrls ?? []), origin])] }
      : { defaultWorkerUrl: origin, updatedAt: new Date().toISOString() },
    homeDir
  );
  return origin;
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
      if (Array.isArray(parsed.trustedWorkerUrls)) {
        profile.trustedWorkerUrls = parsed.trustedWorkerUrls.filter((u): u is string => typeof u === "string");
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
        throw new Error(say("defaultClaudeRoutineUrl yalnızca https olabilir.", "defaultClaudeRoutineUrl must be https."));
      }
      normalizedRoutineUrl = parsedRoutine.toString();
    } else {
      normalizedRoutineUrl = undefined;
    }
  }

  const cfgPath = getGlobalConfigPath(homeDir);
  const profile: GlobalAgentBrainProfile = {
    defaultWorkerUrl: normalizedUrl,
    ...(normalizedRoutineUrl ? { defaultClaudeRoutineUrl: normalizedRoutineUrl } : {}),
    ...(existing?.trustedWorkerUrls?.length ? { trustedWorkerUrls: existing.trustedWorkerUrls } : {}),
    updatedAt: new Date().toISOString()
  };
  saveProfile(profile, homeDir);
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
/** Reads the key from the private file at start; the key itself is not written into fish's configuration. */
const FISH_LOADER = `# Trunkmates: BRAIN_API_KEY from ~/.agent-brain/env
if test -r ~/.agent-brain/env
    set -gx BRAIN_API_KEY (string replace -r '^export BRAIN_API_KEY="(.*)"$' '$1' < ~/.agent-brain/env)
end
`;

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
        windowsHide: true,
        env: { ...process.env, AGENT_BRAIN_SETUP_KEY: apiKey }
      }
    );
    if (res.status !== 0) {
      throw new Error(
        say(
          `Windows kullanıcı ortam değişkeni yazılamadı: ${(res.stderr ?? res.stdout ?? "").trim()}`,
          `The Windows user environment variable could not be written: ${(res.stderr ?? res.stdout ?? "").trim()}`
        )
      );
    }
    return {
      target: "Windows User Environment (HKCU\\Environment\\BRAIN_API_KEY)",
      plaintext: true,
      protection: say("şifresiz; bu Windows kullanıcısıyla çalışan her program okuyabilir", "unencrypted; every program that runs as this Windows user can read it")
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
  if (/fish$/.test(shell)) {
    // fish reads neither .bashrc nor `export NAME="…"` files; conf.d is loaded by every fish.
    const fishPath = path.join(homeDir, ".config", "fish", "conf.d", "agent-brain.fish");
    fs.mkdirSync(path.dirname(fishPath), { recursive: true });
    fs.writeFileSync(fishPath, FISH_LOADER, "utf8");
    return { target: envPath, plaintext: true, protection: say(
      "şifresiz; dosya izni 600 (yalnız siz ve root okuyabilir)",
      "unencrypted; file mode 600 (only you and root can read it)"
    ), rcPath: fishPath };
  }
  // macOS opens login shells: bash reads .bash_profile there, and never .bashrc on its own.
  const rcFile = shell.includes("zsh") ? ".zshrc" : platform === "darwin" ? ".bash_profile" : ".bashrc";
  const rcPath = path.join(homeDir, rcFile);
  const existing = fs.existsSync(rcPath) ? fs.readFileSync(rcPath, "utf8") : "";
  const next = upsertShellEnvSource(existing);
  if (next !== existing) fs.writeFileSync(rcPath, next, "utf8");
  return {
    target: envPath,
    plaintext: true,
    protection: say("şifresiz; dosya izni 600 (yalnız siz ve root okuyabilir)", "unencrypted; file mode 600 (only you and root can read it)"),
    rcPath
  };
}
