/**
 * Sensitive-content detector (#31): secrets, tokens, connection strings, personal data
 * (Turkish TCKN, phone numbers) and machine-specific home paths.
 *
 * Rule set modelled on gitleaks' provider rules (https://github.com/gitleaks/gitleaks,
 * config/gitleaks.toml): provider prefixes where a provider has one, keyword + entropy
 * context where it does not. Every rule is linear (no nested quantifiers) so it is safe to
 * run on untrusted text inside a Worker request.
 *
 * Findings never contain the matched secret itself, only the rule, a Turkish label and the
 * character range, so they are safe to log or return to the caller.
 */

export interface SensitiveFinding {
  /** Stable rule id, e.g. "stripe-secret-key". */
  ruleId: string;
  /** Turkish, human-readable label (shown to agents / users). */
  label: string;
  /** Character offsets of the sensitive value inside the scanned text. */
  start: number;
  end: number;
}

interface SensitiveRule {
  id: string;
  label: string;
  /** Must have the `g` flag. */
  regex: RegExp;
  /** Capture group holding the sensitive value (default: whole match). */
  group?: number;
  /** Extra check on the sensitive value; return false to drop the hit. */
  validate?: (value: string, match: RegExpExecArray) => boolean;
}

/** Shannon entropy in bits per character. */
export function shannonEntropy(value: string): number {
  if (!value) return 0;
  const counts = new Map<string, number>();
  for (const ch of value) counts.set(ch, (counts.get(ch) ?? 0) + 1);
  let len = 0;
  for (const n of counts.values()) len += n;
  let h = 0;
  for (const n of counts.values()) {
    const p = n / len;
    h -= p * Math.log2(p);
  }
  return h;
}

const PLACEHOLDER_VALUE =
  /^(?:\*+|x{3,}|X{3,}|\.{3,}|-+|_+|<[^>]*>|\[[^\]]*\]|\{\{[^}]*\}\}|\$\{?[A-Za-z_][A-Za-z0-9_]*\}?|%[A-Za-z_]+%|null|none|undefined|true|false|changeme|change[-_]?me|example|placeholder|redacted|gizli|password|passwd|pass|postgres|secret|test|dummy|todo)$/i;
const PLACEHOLDER_WORDS = /(?:your[-_ ]?|example|placeholder|changeme|xxxx|dummy|ornek|örnek|buraya|<|>|\.\.\.)/i;
const CODE_REFERENCE = /^(?:process\.env|Deno\.env|import\.meta\.env|env\.|os\.environ|getenv|secrets\.)|\(|^[A-Z][A-Z0-9_]*$/;

/** Heuristic: does an assigned value look like a real secret rather than a placeholder or code? */
function looksLikeSecretValue(raw: string): boolean {
  const v = raw.replace(/^["'`]+|["'`,;]+$/g, "");
  if (v.length < 8) return false;
  if (PLACEHOLDER_VALUE.test(v) || PLACEHOLDER_WORDS.test(v) || CODE_REFERENCE.test(v)) return false;
  const hasDigit = /\d/.test(v);
  const hasLetter = /[A-Za-z]/.test(v);
  const hasUpper = /[A-Z]/.test(v);
  const hasLower = /[a-z]/.test(v);
  if (hasDigit && hasLetter) return true;
  if (v.length >= 20 && hasUpper && hasLower) return true;
  return shannonEntropy(v) >= 4;
}

function hasLetterAndDigit(v: string): boolean {
  return /\d/.test(v) && /[A-Za-z]/.test(v);
}

/** Turkish national id (T.C. Kimlik No): 11 digits, first != 0, two checksum digits. */
export function isValidTckn(value: string): boolean {
  if (!/^[1-9]\d{10}$/.test(value)) return false;
  const d = Array.from(value, (c) => c.charCodeAt(0) - 48);
  const odd = d[0]! + d[2]! + d[4]! + d[6]! + d[8]!;
  const even = d[1]! + d[3]! + d[5]! + d[7]!;
  const d10 = (((odd * 7 - even) % 10) + 10) % 10;
  if (d10 !== d[9]) return false;
  const d11 = d.slice(0, 10).reduce((a, b) => a + b, 0) % 10;
  return d11 === d[10];
}

function digitCount(v: string): number {
  return v.replace(/\D/g, "").length;
}

/**
 * Env/config names that hold secrets. Includes Turkish words used in Loop
 * (ANAHTAR "key", SIFRE/PAROLA "password", TUZ "salt", GIZLI "secret").
 */
const SECRET_NAME =
  "[A-Za-z0-9_]*(?:SECRET|PASSWORD|PASSWD|PWD|TOKEN|API_?KEY|PRIVATE_?KEY|ACCESS_?KEY|SIGNING_?KEY|SERVICE_?ROLE(?:_?KEY)?|HMAC(?:_?KEY)?|SALT|CREDENTIALS?|DSN|DATABASE_URL|DB_URL|CONNECTION_STRING|AUTH_?KEY|_KEY|ANAHTAR[A-Z]*|SIFRE[A-Z]*|PAROLA[A-Z]*|TUZ[UA]?|GIZLI[A-Z]*)[A-Za-z0-9_]*";

const RULES: SensitiveRule[] = [
  {
    id: "private-key",
    label: "Özel anahtar (PRIVATE KEY)",
    regex: /-----BEGIN[ A-Z0-9]{0,40}PRIVATE KEY(?: BLOCK)?-----/g
  },
  {
    id: "anthropic-api-key",
    label: "Anthropic API anahtarı (sk-ant-)",
    regex: /\bsk-ant-[A-Za-z0-9_-]{8,}/g
  },
  {
    id: "openai-api-key",
    label: "API anahtarı (sk-)",
    regex: /\bsk-(?:proj-|svcacct-|admin-|None-)?[A-Za-z0-9_-]{8,}/g,
    validate: (v) => hasLetterAndDigit(v.slice(3))
  },
  {
    id: "stripe-secret-key",
    label: "Stripe gizli anahtarı (sk_live/rk_live)",
    regex: /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{10,}/g
  },
  {
    id: "stripe-webhook-secret",
    label: "Stripe webhook sırrı (whsec_)",
    regex: /\bwhsec_[A-Za-z0-9+/=]{16,}/g
  },
  {
    id: "supabase-secret-key",
    label: "Supabase gizli anahtarı (sb_secret_)",
    regex: /\bsb_secret_[A-Za-z0-9_-]{16,}/g
  },
  {
    id: "jwt",
    label: "JWT token (eyJ...; Supabase service_role/anon dahil)",
    regex: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{6,}(?:\.[A-Za-z0-9_-]*)?/g
  },
  {
    id: "aws-access-key-id",
    label: "AWS erişim anahtarı (AKIA...)",
    regex: /\b(?:AKIA|ASIA|ABIA|ACCA|A3T[A-Z0-9])[A-Z2-7]{16}\b/g
  },
  {
    id: "aws-secret-access-key",
    label: "AWS gizli erişim anahtarı",
    regex: /aws[A-Za-z0-9_ .-]{0,30}?(?:secret|key)[A-Za-z0-9_ .-]{0,20}?["'`]?\s*[:=\s]\s*["'`]?([A-Za-z0-9/+]{40})(?![A-Za-z0-9/+=])/gi,
    group: 1,
    validate: (v) => hasLetterAndDigit(v)
  },
  {
    id: "google-api-key",
    label: "Google API anahtarı (AIza...)",
    regex: /\bAIza[0-9A-Za-z_-]{30,}/g
  },
  {
    id: "google-oauth-secret",
    label: "Google OAuth istemci sırrı (GOCSPX-)",
    regex: /\bGOCSPX-[A-Za-z0-9_-]{20,}/g
  },
  {
    id: "slack-token",
    label: "Slack token (xox*)",
    regex: /\bxox[abposre]-[A-Za-z0-9-]{10,}/g
  },
  {
    id: "slack-app-token",
    label: "Slack uygulama token'ı (xapp-)",
    regex: /\bxapp-\d-[A-Za-z0-9-]{10,}/g
  },
  {
    id: "slack-webhook",
    label: "Slack webhook adresi",
    regex: /hooks\.slack\.com\/(?:services|workflows|triggers)\/[A-Za-z0-9/_-]{20,}/g
  },
  {
    id: "github-token",
    label: "GitHub token (ghp_/gho_/github_pat_)",
    regex: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{8,}|\bgithub_pat_[A-Za-z0-9_]{8,}/g
  },
  {
    id: "npm-token",
    label: "npm token (npm_)",
    regex: /\bnpm_[A-Za-z0-9]{36}\b/g
  },
  {
    id: "agent-brain-key",
    label: "AgentBrain anahtarı (abk_/abd_)",
    regex: /\b(?:abk|abd)_[A-Za-z0-9_-]{8,}/g
  },
  {
    id: "cloudflare-api-token",
    label: "Cloudflare API token'ı",
    regex: /(?:cloudflare|\bcf)[A-Za-z0-9_ .-]{0,30}?(?:token|key|secret)[A-Za-z0-9_ .-]{0,10}?["'`]?\s*[:=]\s*["'`]?([A-Za-z0-9_-]{37,45})(?![A-Za-z0-9_-])/gi,
    group: 1,
    validate: (v) => hasLetterAndDigit(v)
  },
  {
    id: "iyzico-key",
    label: "iyzico API/gizli anahtarı",
    regex: /\b(?:sandbox-)[A-Za-z0-9]{16,}\b|\biyzi(?:co)?[A-Za-z0-9_ .-]{0,20}?(?:api|secret)[ _-]?key["'`]?\s*[:=\s]\s*["'`]?([A-Za-z0-9-]{16,})/gi,
    validate: (v) => hasLetterAndDigit(v)
  },
  {
    id: "camel-secret-assignment",
    label: "Kod içinde atanmış gizli değer (apiKey/secretKey/password)",
    regex: /\b(?:api[_-]?key|secret[_-]?key|client[_-]?secret|access[_-]?token|auth[_-]?token|refresh[_-]?token|private[_-]?key|service[_-]?role[_-]?key)\b["'`]?\s*[:=]?\s*["'`]?([A-Za-z0-9_\-+/=.]{12,})/gi,
    group: 1,
    validate: (v) => looksLikeSecretValue(v) && hasLetterAndDigit(v)
  },
  {
    id: "connection-string-password",
    label: "Parolalı bağlantı adresi (postgres://kullanıcı:parola@...)",
    regex: /\b[a-z][a-z0-9+.-]{1,20}:\/\/[^\s:/@"'`]+:([^\s@/"'`]+)@[^\s/"'`]+/gi,
    group: 1,
    validate: (v) => !PLACEHOLDER_VALUE.test(v) && !PLACEHOLDER_WORDS.test(v) && !/^\$\{?[A-Za-z_]/.test(v)
  },
  {
    id: "env-secret-assignment",
    label: "Gizli ortam değişkeni değeri (KEY=değer)",
    regex: new RegExp(
      `(?:^|[\\s;'"\`(])(?:export\\s+|set\\s+)?(${SECRET_NAME})\\s*[:=]\\s*["'\`]?([^\\s"'\`#;,]+)`,
      "gim"
    ),
    group: 2,
    validate: (v, m) => /[A-Z]/.test(m[1] ?? "") && m[1] === (m[1] ?? "").toUpperCase() && looksLikeSecretValue(v)
  },
  {
    id: "env-high-entropy-assignment",
    label: "Yüksek entropili ortam değişkeni değeri (KEY=değer)",
    regex: /(?:^|[\s;'"`(])(?:export\s+)?[A-Z][A-Z0-9_]{2,}\s*=\s*["'`]?([A-Za-z0-9_+/=-]{20,})(?![A-Za-z0-9_+/=-])/gm,
    group: 1,
    validate: (v) =>
      hasLetterAndDigit(v) &&
      !/^[0-9a-f]+$/i.test(v) &&
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v) &&
      shannonEntropy(v) >= 4
  },
  {
    id: "password-assignment",
    label: "Parola / şifre değeri",
    regex: /(?:şifre(?:si|m|niz)?|sifre(?:si)?|parola(?:sı|si)?|password|passwd|pwd)\s*[:=]\s*["'`]?(\S{6,})/giu,
    group: 1,
    validate: (v) => looksLikeSecretValue(v.replace(/["'`,;.]+$/, ""))
  },
  {
    id: "bearer-token",
    label: "Bearer token",
    regex: /\bBearer\s+([A-Za-z0-9._~+/=-]{8,})/gi,
    group: 1,
    validate: (v) => /\d/.test(v) || v.length >= 24
  },
  {
    id: "tckn",
    label: "T.C. kimlik numarası",
    regex: /(?<![\w.,-])([1-9]\d{10})(?![\w])/g,
    group: 1,
    validate: (v) => isValidTckn(v)
  },
  {
    id: "phone-international",
    label: "Telefon numarası",
    regex: /(?<![\w+])\+\d[\d ().-]{8,18}\d(?![\w])/g,
    validate: (v) => {
      const n = digitCount(v);
      return n >= 10 && n <= 15;
    }
  },
  {
    id: "phone-tr",
    label: "Telefon numarası",
    regex: /(?<![\w+.-])(?:0\s?\(?5\d{2}\)?[\s.-]?\d{3}[\s.-]?\d{2}[\s.-]?\d{2}|0\s?\(?[2-4]\d{2}\)?[\s-]\d{3}[\s-]?\d{2}[\s-]?\d{2}|5\d{2}[\s-]\d{3}[\s-]\d{2}[\s-]\d{2})(?![\w])/g
  },
  {
    id: "windows-user-path",
    label: "Yerel Windows kullanıcı yolu",
    regex: /[A-Za-z]:[\\/]+(?:Users|Documents and Settings)[\\/]+[^\\/\s"'`]+/gi
  },
  {
    id: "wsl-user-path",
    label: "Yerel WSL kullanıcı yolu",
    regex: /\/mnt\/[a-z]\/(?:Users|Documents and Settings)\/[^/\s"'`]+/gi
  },
  {
    id: "posix-user-path",
    label: "Yerel macOS/Linux kullanıcı yolu",
    regex: /(?:^|[\s"'`(=:,])(\/(?:Users|home)\/[A-Za-z0-9._-]+\/|\/root(?:\/|(?=[\s"'`),]|$)))/g,
    group: 1
  }
];

/** Scans `text` and returns every sensitive finding (sorted by position, overlapping hits kept). */
export function scanSensitiveContent(text: string): SensitiveFinding[] {
  if (typeof text !== "string" || text.length === 0) return [];
  const findings: SensitiveFinding[] = [];
  for (const rule of RULES) {
    rule.regex.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = rule.regex.exec(text)) !== null) {
      if (m[0].length === 0) {
        rule.regex.lastIndex++;
        continue;
      }
      const groupIdx = rule.group !== undefined && m[rule.group] !== undefined ? rule.group : 0;
      const value = m[groupIdx]!;
      if (rule.validate && !rule.validate(value, m)) continue;
      const offsetInMatch = groupIdx === 0 ? 0 : m[0].lastIndexOf(value);
      const start = m.index + Math.max(0, offsetInMatch);
      findings.push({ ruleId: rule.id, label: rule.label, start, end: start + value.length });
    }
  }
  findings.sort((a, b) => a.start - b.start || b.end - a.end);
  return findings;
}

/**
 * Returns a Turkish rejection reason (the first rule that fired, in rule order) when `text`
 * holds a secret, token, credential, personal data or a machine-specific home path; else null.
 * This is the function `memory_save` (worker) and `migrate-memory` (CLI) should call.
 */
export function detectSensitiveContent(text: string): string | null {
  if (typeof text !== "string" || text.length === 0) return null;
  const findings = scanSensitiveContent(text);
  if (findings.length === 0) return null;
  const order = new Map(RULES.map((r, i) => [r.id, i]));
  findings.sort((a, b) => (order.get(a.ruleId) ?? 0) - (order.get(b.ruleId) ?? 0));
  return findings[0]!.label;
}

/**
 * Replaces every sensitive value with `[GİZLENDİ:<rule-id>]`. Useful before storing raw tool
 * output (handoff verbatim tail, dashboard events).
 */
export function redactSensitiveContent(text: string): { text: string; findings: SensitiveFinding[] } {
  const findings = scanSensitiveContent(text);
  if (findings.length === 0) return { text, findings };
  // merge overlapping ranges, keep the first rule id for the label
  const merged: SensitiveFinding[] = [];
  for (const f of findings) {
    const last = merged[merged.length - 1];
    if (last && f.start < last.end) {
      last.end = Math.max(last.end, f.end);
    } else {
      merged.push({ ...f });
    }
  }
  let out = "";
  let pos = 0;
  for (const f of merged) {
    out += text.slice(pos, f.start) + `[GİZLENDİ:${f.ruleId}]`;
    pos = f.end;
  }
  out += text.slice(pos);
  return { text: out, findings };
}
