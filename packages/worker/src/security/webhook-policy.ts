/**
 * Outbound wake-up webhook policy.
 *
 * Wake events carry task ids, summaries and payloads written by agents. Without a limit,
 * anyone holding BRAIN_API_KEY (every agent) could register any URL and have the Worker
 * stream project activity to it. Webhooks are therefore only sent to hosts the operator
 * listed in the WAKE_WEBHOOK_ALLOWED_HOSTS secret/var, over https, on the default port.
 */

/** HMAC / routine secret env names must start with WAKE_ or CLAUDE_ROUTINE_, so BRAIN_API_KEY / DASHBOARD_TOKEN can never be read. */
import { say } from "@agent-brain/shared";
export const WAKE_SECRET_ENV_PATTERN = /^(?:WAKE|CLAUDE_ROUTINE)_[A-Z0-9_]{1,64}$/;

export const CLAUDE_ROUTINE_PATH_PATTERN = /^\/v1\/claude_code\/routines\/[a-zA-Z0-9_-]+\/fire$/;

export function checkClaudeRoutineUrl(rawUrl: string | null | undefined): WebhookUrlCheck {
  if (!rawUrl) {
    return { ok: false, reason: say("claude_routine hedefi için endpoint_url zorunludur", "a claude_routine target needs endpoint_url") };
  }
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return { ok: false, reason: say("endpoint_url geçerli bir adres değil", "endpoint_url is not a valid address") };
  }
  if (url.protocol !== "https:") {
    return { ok: false, reason: say("claude_routine endpoint_url yalnızca https olabilir", "a claude_routine endpoint_url must be https") };
  }
  if (url.username || url.password || (url.port && url.port !== "443")) {
    return { ok: false, reason: say(
      "claude_routine endpoint_url özel port veya kimlik bilgisi içeremez",
      "a claude_routine endpoint_url cannot have a port or credentials"
    ) };
  }
  if (url.hostname.toLowerCase().replace(/\.$/, "") !== "api.anthropic.com") {
    return { ok: false, reason: say("claude_routine endpoint_url yalnızca api.anthropic.com olabilir", "a claude_routine endpoint_url must be api.anthropic.com") };
  }
  if (!CLAUDE_ROUTINE_PATH_PATTERN.test(url.pathname)) {
    return {
      ok: false,
      reason: say(
        "claude_routine yolu '/v1/claude_code/routines/<routine_id>/fire' biçiminde olmalıdır",
        "a claude_routine path must look like '/v1/claude_code/routines/<routine_id>/fire'"
      )
    };
  }
  return { ok: true, url: url.toString() };
}

export const WAKE_WEBHOOK_TIMEOUT_MS = 5000;

/**
 * Parses a comma/space separated host list. Entries are exact hostnames (`hooks.example.com`)
 * or a leading wildcard for subdomains only (`*.example.com`, which does not match `example.com`).
 */
export function parseAllowedWebhookHosts(raw: unknown): string[] {
  if (typeof raw !== "string") return [];
  return raw
    .split(/[\s,]+/)
    .map((h) => h.trim().toLowerCase().replace(/\.$/, ""))
    .filter((h) => h.length > 0 && /^(\*\.)?[a-z0-9.-]+$/.test(h));
}

function isIpLiteral(hostname: string): boolean {
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(hostname) || hostname.startsWith("[") || hostname.includes(":");
}

function hostMatches(hostname: string, allowed: string[]): boolean {
  for (const entry of allowed) {
    if (entry.startsWith("*.")) {
      const suffix = entry.slice(1); // ".example.com"
      if (hostname.endsWith(suffix) && hostname.length > suffix.length) return true;
    } else if (hostname === entry) {
      return true;
    }
  }
  return false;
}

export type WebhookUrlCheck = { ok: true; url: string } | { ok: false; reason: string };

export function checkWebhookUrl(rawUrl: string | null | undefined, allowedHosts: string[]): WebhookUrlCheck {
  if (!rawUrl) {
    return { ok: false, reason: say("webhook hedefi için endpoint_url zorunludur", "a webhook target needs endpoint_url") };
  }
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return { ok: false, reason: say("endpoint_url geçerli bir adres değil", "endpoint_url is not a valid address") };
  }
  if (url.protocol !== "https:") {
    return { ok: false, reason: say("endpoint_url yalnızca https olabilir", "endpoint_url must be https") };
  }
  if (url.username || url.password) {
    return { ok: false, reason: say("endpoint_url kullanıcı adı/parola içeremez", "endpoint_url cannot have a user name or password") };
  }
  if (url.port && url.port !== "443") {
    return { ok: false, reason: say("endpoint_url yalnızca varsayılan https portunu (443) kullanabilir", "endpoint_url can only use the default https port (443)") };
  }
  const hostname = url.hostname.toLowerCase().replace(/\.$/, "");
  if (isIpLiteral(hostname)) {
    return { ok: false, reason: say("endpoint_url IP adresi olamaz; izinli bir alan adı kullanın", "endpoint_url cannot be an IP address; use an allowed domain") };
  }
  if (allowedHosts.length === 0) {
    return {
      ok: false,
      reason:
        say(
          "WAKE_WEBHOOK_ALLOWED_HOSTS tanımlı değil; webhook uyandırması kapalı (ör. wrangler secret put WAKE_WEBHOOK_ALLOWED_HOSTS → hooks.ornek.com)",
          "WAKE_WEBHOOK_ALLOWED_HOSTS is not set; webhook wake-ups are off (e.g. wrangler secret put WAKE_WEBHOOK_ALLOWED_HOSTS → hooks.example.com)"
        )
    };
  }
  if (!hostMatches(hostname, allowedHosts)) {
    return { ok: false, reason: say(`'${hostname}' WAKE_WEBHOOK_ALLOWED_HOSTS listesinde değil`, `'${hostname}' is not in WAKE_WEBHOOK_ALLOWED_HOSTS`) };
  }
  return { ok: true, url: url.toString() };
}

export function checkWakeSecretEnvName(name: string | null | undefined): { ok: true } | { ok: false; reason: string } {
  if (name === null || name === undefined || name.trim() === "") return { ok: true };
  if (!WAKE_SECRET_ENV_PATTERN.test(name.trim())) {
    return {
      ok: false,
      reason: say(
        "secret_header_env 'WAKE_' ile başlamalı ve yalnızca A-Z, 0-9, _ içermeli (BRAIN_API_KEY gibi anahtarlar imza için kullanılamaz)",
        "secret_header_env must start with 'WAKE_' and contain only A-Z, 0-9 and _ (keys such as BRAIN_API_KEY cannot be used to sign)"
      )
    };
  }
  return { ok: true };
}
