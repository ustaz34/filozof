/**
 * Outbound wake-up webhook policy.
 *
 * Wake events carry task ids, summaries and payloads written by agents. Without a limit,
 * anyone holding BRAIN_API_KEY (every agent) could register any URL and have the Worker
 * stream project activity to it. Webhooks are therefore only sent to hosts the operator
 * listed in the WAKE_WEBHOOK_ALLOWED_HOSTS secret/var, over https, on the default port.
 */

/** HMAC / routine secret env names must start with WAKE_ or CLAUDE_ROUTINE_, so BRAIN_API_KEY / DASHBOARD_TOKEN can never be read. */
export const WAKE_SECRET_ENV_PATTERN = /^(?:WAKE|CLAUDE_ROUTINE)_[A-Z0-9_]{1,64}$/;

export const CLAUDE_ROUTINE_PATH_PATTERN = /^\/v1\/claude_code\/routines\/[a-zA-Z0-9_-]+\/fire$/;

export function checkClaudeRoutineUrl(rawUrl: string | null | undefined): WebhookUrlCheck {
  if (!rawUrl) {
    return { ok: false, reason: "claude_routine hedefi için endpoint_url zorunludur" };
  }
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return { ok: false, reason: "endpoint_url geçerli bir adres değil" };
  }
  if (url.protocol !== "https:") {
    return { ok: false, reason: "claude_routine endpoint_url yalnızca https olabilir" };
  }
  if (url.username || url.password || (url.port && url.port !== "443")) {
    return { ok: false, reason: "claude_routine endpoint_url özel port veya kimlik bilgisi içeremez" };
  }
  if (url.hostname.toLowerCase().replace(/\.$/, "") !== "api.anthropic.com") {
    return { ok: false, reason: "claude_routine endpoint_url yalnızca api.anthropic.com olabilir" };
  }
  if (!CLAUDE_ROUTINE_PATH_PATTERN.test(url.pathname)) {
    return {
      ok: false,
      reason: "claude_routine yolu '/v1/claude_code/routines/<routine_id>/fire' biçiminde olmalıdır"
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
    return { ok: false, reason: "webhook hedefi için endpoint_url zorunludur" };
  }
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return { ok: false, reason: "endpoint_url geçerli bir adres değil" };
  }
  if (url.protocol !== "https:") {
    return { ok: false, reason: "endpoint_url yalnızca https olabilir" };
  }
  if (url.username || url.password) {
    return { ok: false, reason: "endpoint_url kullanıcı adı/parola içeremez" };
  }
  if (url.port && url.port !== "443") {
    return { ok: false, reason: "endpoint_url yalnızca varsayılan https portunu (443) kullanabilir" };
  }
  const hostname = url.hostname.toLowerCase().replace(/\.$/, "");
  if (isIpLiteral(hostname)) {
    return { ok: false, reason: "endpoint_url IP adresi olamaz; izinli bir alan adı kullanın" };
  }
  if (allowedHosts.length === 0) {
    return {
      ok: false,
      reason:
        "WAKE_WEBHOOK_ALLOWED_HOSTS tanımlı değil; webhook uyandırması kapalı (ör. wrangler secret put WAKE_WEBHOOK_ALLOWED_HOSTS → hooks.ornek.com)"
    };
  }
  if (!hostMatches(hostname, allowedHosts)) {
    return { ok: false, reason: `'${hostname}' WAKE_WEBHOOK_ALLOWED_HOSTS listesinde değil` };
  }
  return { ok: true, url: url.toString() };
}

export function checkWakeSecretEnvName(name: string | null | undefined): { ok: true } | { ok: false; reason: string } {
  if (name === null || name === undefined || name.trim() === "") return { ok: true };
  if (!WAKE_SECRET_ENV_PATTERN.test(name.trim())) {
    return {
      ok: false,
      reason: "secret_header_env 'WAKE_' ile başlamalı ve yalnızca A-Z, 0-9, _ içermeli (BRAIN_API_KEY gibi anahtarlar imza için kullanılamaz)"
    };
  }
  return { ok: true };
}
