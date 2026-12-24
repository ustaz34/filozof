/**
 * Sensitive-content detector (#31): secrets, tokens, connection strings, personal data
 * (Turkish TCKN, phone numbers) and machine-specific home paths.
 *
 * Rule set modelled on gitleaks' provider rules (https://github.com/gitleaks/gitleaks,
 * config/gitleaks.toml): provider prefixes where a provider has one, keyword + entropy
 * context where it does not. Every rule is linear (no nested quantifiers) so it is safe to
 * run on untrusted text inside a Worker request.
 *
 * Findings never contain the matched secret itself, only the rule, a label for people and the
 * character range, so they are safe to log or return to the caller.
 */

import { say } from "./lang.js";

export interface SensitiveFinding {
  /** Stable rule id, e.g. "stripe-secret-key". */
  ruleId: string;
  /** What it is, for a person (shown to agents / users). */
  label: string;
  /** Character offsets of the sensitive value inside the scanned text. */
  start: number;
  end: number;
}

interface SensitiveRule {
  id: string;
  label: () => string;
  /** Must have the `g` flag. */
  regex: RegExp;
  /** Capture group holding the sensitive value (default: whole match). */
  group?: number;
  /** Extra check on the sensitive value; return false to drop the hit. */
  validate?: (value: string, match: RegExpExecArray) => boolean;
  /** For a value longer than its match: where it ends, given the end of the match. */
  end?: (text: string, from: number) => number;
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

/** Scripts that write no spaces between words: a whole sentence there looks like one long word. */
const UNSPACED_LETTER =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/gu;

function isUnspacedSentence(value: string): boolean {
  return (value.match(UNSPACED_LETTER)?.length ?? 0) > value.length / 2;
}

/** Heuristic: does an assigned value look like a real secret rather than a placeholder or code? */
function looksLikeSecretValue(raw: string): boolean {
  const v = raw.replace(/^["'`]+|(?<!["'`,;])["'`,;]+$/g, "");
  if (v.length < 8) return false;
  if (PLACEHOLDER_VALUE.test(v) || PLACEHOLDER_WORDS.test(v) || CODE_REFERENCE.test(v)) return false;
  const hasDigit = /\d/.test(v);
  const hasLetter = /[A-Za-z]/.test(v) || (/\p{L}/u.test(v) && !isUnspacedSentence(v));
  const hasUpper = /[A-Z]/.test(v);
  const hasLower = /[a-z]/.test(v);
  if (hasDigit && hasLetter) return true;
  if (v.length >= 20 && hasUpper && hasLower) return true;
  return shannonEntropy(v) >= 4;
}

function hasLetterAndDigit(v: string): boolean {
  return /\d/.test(v) && /[A-Za-z]/.test(v);
}

const PRIVATE_KEY_MAX_CHARS = 64 * 1024;

/**
 * Where the key that starts before `from` ends. The BEGIN line alone is no secret, the lines after it
 * are. Cut text may hold no END line: then the key ends with its last encoded line, so a sentence that
 * only mentions the BEGIN line keeps what follows it.
 */
function privateKeyEnd(text: string, from: number): number {
  const next = /-----(BEGIN|END)[ A-Z0-9]{0,40}PRIVATE KEY(?: BLOCK)?-----/g;
  next.lastIndex = from;
  const m = next.exec(text);
  if (m && m[1] === "END" && m.index - from <= PRIVATE_KEY_MAX_CHARS) return m.index + m[0].length;
  // Line breaks may be real or escaped, with quotes, diff marks or line numbers around them.
  const line =
    /(?:\\[nrt]|[^A-Za-z0-9+/=]){1,40}(?:\d{1,6}(?:\\t|[^A-Za-z0-9+/=]){1,8})?(?:(?:Proc-Type|DEK-Info|Version|Comment|Hash|Charset):[^\n\\]{0,200}|[A-Za-z0-9+/]{16,}={0,2})/y;
  let end = from;
  for (;;) {
    line.lastIndex = end;
    if (!line.test(text)) break;
    end = line.lastIndex;
  }
  if (end === from) return from;
  const tail = /(?:\\[nr]|[\r\n]){1,4}[A-Za-z0-9+/]{1,15}={0,2}(?![A-Za-z0-9+/=])/y;
  tail.lastIndex = end;
  return tail.test(text) ? tail.lastIndex : end;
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
 * Env/config names that hold secrets. Includes Turkish words
 * (ANAHTAR "key", SIFRE/PAROLA "password", TUZ "salt", GIZLI "secret").
 */
const SECRET_NAME =
  "[A-Za-z0-9_]{0,80}(?:SECRET|PASSWORD|PASSWD|PWD|TOKEN|API_?KEY|PRIVATE_?KEY|ACCESS_?KEY|SIGNING_?KEY|SERVICE_?ROLE|HMAC|SALT|CREDENTIAL|DSN|DATABASE_URL|DB_URL|CONNECTION_STRING|AUTH_?KEY|_KEY|ANAHTAR|SIFRE|PAROLA|TUZ|GIZLI)[A-Za-z0-9_]{0,80}";

/**
 * The word, and at most which password it is: `password_hint` or `password_min_length` name something about one.
 * One digit a step: `\d+` inside the repeated group could split a long number in exponentially many ways.
 */
const PASSWORD_NAME =
  /(?:password|passwd|pwd|şifre(?:si|m|niz)?|sifre(?:si)?|parola(?:sı|si|m|nız)?)(?:[_-]?(?:confirm(?:ation)?|again|repeat|value|plain|text|new|old|current|hash|\d))*$/iu;
const ENV_SECRET_NAME = new RegExp(`^${SECRET_NAME}$`);

/** Is a value under a quoted name a secret? The vaguer the name, the more random the value has to look. */
function isNamedSecret(name: string, value: string): boolean {
  // A translated label is no secret, but an ASCII run inside it can be one.
  if (isUnspacedSentence(value)) return (value.match(/[\x21-\x7e]{8,}/g) ?? []).some((run) => isNamedSecret(name, run));
  if (PASSWORD_NAME.test(name) || ENV_SECRET_NAME.test(name)) return looksLikeSecretValue(value);
  if (!/(?:token|secret)$/i.test(name) || !looksLikeSecretValue(value)) return false;
  return (value.length >= 16 && /\d/.test(value) && /[a-z]/.test(value) && /[A-Z]/.test(value)) || /^[0-9a-f]{32,}$/i.test(value);
}

const RULES: SensitiveRule[] = [
  {
    id: "private-key",
    label: () => say("Özel anahtar (PRIVATE KEY)", "Private key (PRIVATE KEY)"),
    regex: /-----BEGIN[ A-Z0-9]{0,40}PRIVATE KEY(?: BLOCK)?-----/g,
    end: privateKeyEnd
  },
  {
    id: "anthropic-api-key",
    label: () => say("Anthropic API anahtarı (sk-ant-)", "Anthropic API key (sk-ant-)"),
    regex: /\bsk-ant-[A-Za-z0-9_-]{8,}/g
  },
  {
    id: "openai-api-key",
    label: () => say("API anahtarı (sk-)", "API key (sk-)"),
    regex: /\bsk-(?:proj-|svcacct-|admin-|None-)?[A-Za-z0-9_-]{8,}/g,
    validate: (v) => hasLetterAndDigit(v.slice(3))
  },
  {
    id: "stripe-secret-key",
    label: () => say("Stripe gizli anahtarı (sk_live/rk_live)", "Stripe secret key (sk_live/rk_live)"),
    regex: /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{10,}/g
  },
  {
    id: "stripe-webhook-secret",
    label: () => say("Stripe webhook sırrı (whsec_)", "Stripe webhook secret (whsec_)"),
    regex: /\bwhsec_[A-Za-z0-9+/=]{16,}/g
  },
  {
    id: "supabase-secret-key",
    label: () => say("Supabase gizli anahtarı (sb_secret_)", "Supabase secret key (sb_secret_)"),
    regex: /\bsb_secret_[A-Za-z0-9_-]{16,}/g
  },
  {
    id: "jwt",
    label: () => say("JWT token (eyJ...; Supabase service_role/anon dahil)", "JWT token (eyJ...; Supabase service_role/anon included)"),
    regex: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{6,}(?:\.[A-Za-z0-9_-]*)?/g
  },
  {
    id: "aws-access-key-id",
    label: () => say("AWS erişim anahtarı (AKIA...)", "AWS access key (AKIA...)"),
    regex: /\b(?:AKIA|ASIA|ABIA|ACCA|A3T[A-Z0-9])[A-Z2-7]{16}\b/g
  },
  {
    id: "aws-secret-access-key",
    label: () => say("AWS gizli erişim anahtarı", "AWS secret access key"),
    regex: /aws[A-Za-z0-9_ .-]{0,30}?(?:secret|key)[A-Za-z0-9_ .-]{0,20}?["'`]?\s{0,40}[:=\s]\s{0,40}["'`]?([A-Za-z0-9/+]{40})(?![A-Za-z0-9/+=])/gi,
    group: 1,
    validate: (v) => hasLetterAndDigit(v)
  },
  {
    id: "google-api-key",
    label: () => say("Google API anahtarı (AIza...)", "Google API key (AIza...)"),
    regex: /\bAIza[0-9A-Za-z_-]{30,}/g
  },
  {
    id: "google-oauth-secret",
    label: () => say("Google OAuth istemci sırrı (GOCSPX-)", "Google OAuth client secret (GOCSPX-)"),
    regex: /\bGOCSPX-[A-Za-z0-9_-]{20,}/g
  },
  {
    id: "slack-token",
    label: () => "Slack token (xox*)",
    regex: /\bxox[abposre]-[A-Za-z0-9-]{10,}/g
  },
  {
    id: "slack-app-token",
    label: () => say("Slack uygulama token'ı (xapp-)", "Slack app token (xapp-)"),
    regex: /\bxapp-\d-[A-Za-z0-9-]{10,}/g
  },
  {
    id: "slack-webhook",
    label: () => say("Slack webhook adresi", "Slack webhook address"),
    regex: /hooks\.slack\.com\/(?:services|workflows|triggers)\/[A-Za-z0-9/_-]{20,}/g
  },
  {
    id: "github-token",
    label: () => "GitHub token (ghp_/gho_/github_pat_)",
    regex: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{8,}|\bgithub_pat_[A-Za-z0-9_]{8,}/g
  },
  {
    id: "npm-token",
    label: () => "npm token (npm_)",
    regex: /\bnpm_[A-Za-z0-9]{36}\b/g
  },
  {
    id: "agent-brain-key",
    label: () => say("Trunkmates anahtarı (abk_/abd_)", "Trunkmates key (abk_/abd_)"),
    regex: /\b(?:abk|abd)_[A-Za-z0-9_-]{8,}/g
  },
  {
    id: "cloudflare-api-token",
    label: () => say("Cloudflare API token'ı", "Cloudflare API token"),
    regex: /(?:cloudflare|\bcf)[A-Za-z0-9_ .-]{0,30}?(?:token|key|secret)[A-Za-z0-9_ .-]{0,10}?["'`]?\s*[:=]\s*["'`]?([A-Za-z0-9_-]{37,45})(?![A-Za-z0-9_-])/gi,
    group: 1,
    validate: (v) => hasLetterAndDigit(v)
  },
  {
    id: "iyzico-key",
    label: () => say("iyzico API/gizli anahtarı", "iyzico API/secret key"),
    regex: /\b(?:sandbox-)[A-Za-z0-9]{16,}\b|\biyzi(?:co)?[A-Za-z0-9_ .-]{0,20}?(?:api|secret)[ _-]?key["'`]?\s{0,40}[:=\s]\s{0,40}["'`]?([A-Za-z0-9-]{16,})/gi,
    validate: (v) => hasLetterAndDigit(v)
  },
  {
    id: "camel-secret-assignment",
    label: () => say("Kod içinde atanmış gizli değer (apiKey/secretKey/password)", "Secret assigned in code (apiKey/secretKey/password)"),
    regex: /\b(?:api[_-]?key|secret[_-]?key|client[_-]?secret|access[_-]?token|auth[_-]?token|refresh[_-]?token|private[_-]?key|service[_-]?role[_-]?key)\b["'`]?\s{0,40}[:=]?\s{0,40}["'`]?([A-Za-z0-9_\-+/=.]{12,})/gi,
    group: 1,
    validate: (v) => looksLikeSecretValue(v) && hasLetterAndDigit(v)
  },
  {
    id: "connection-string-password",
    label: () => say("Parolalı bağlantı adresi (postgres://kullanıcı:parola@...)", "Connection string with a password (postgres://user:password@...)"),
    regex: /\b[a-z][a-z0-9+.-]{1,20}:\/\/[^\s:/@"'`]+:([^\s@/"'`]+)@[^\s/"'`]+/gi,
    group: 1,
    validate: (v) => !PLACEHOLDER_VALUE.test(v) && !PLACEHOLDER_WORDS.test(v) && !/^\$\{?[A-Za-z_]/.test(v)
  },
  {
    id: "env-secret-assignment",
    label: () => say("Gizli ortam değişkeni değeri (KEY=değer)", "Value of a secret environment variable (KEY=value)"),
    regex: new RegExp(
      `(?:^|[\\s;'"\`(])(?:export\\s+|set\\s+)?(${SECRET_NAME})\\s*[:=]\\s*["'\`]?([^\\s"'\`#;,]+)`,
      "gim"
    ),
    group: 2,
    validate: (v, m) => /[A-Z]/.test(m[1] ?? "") && m[1] === (m[1] ?? "").toUpperCase() && looksLikeSecretValue(v)
  },
  {
    id: "env-high-entropy-assignment",
    label: () => say("Yüksek entropili ortam değişkeni değeri (KEY=değer)", "High-entropy environment variable value (KEY=value)"),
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
    label: () => say("Parola / şifre değeri", "Password"),
    regex: /(?:şifre(?:si|m|niz)?|sifre(?:si)?|parola(?:sı|si)?|password|passwd|pwd)\s*[:=]\s*["'`]?(\S{6,})/giu,
    group: 1,
    validate: (v) => looksLikeSecretValue(v.replace(/(?<!["'`,;.])["'`,;.]+$/, ""))
  },
  {
    id: "quoted-secret-assignment",
    label: () => say("Tırnaklı adla verilmiş gizli değer (\"password\": \"...\")", "Secret under a quoted name (\"password\": \"...\")"),
    // JSON, Python settings and JS objects quote the name too. The value is then one word in quotes: a
    // sentence is a label. Not after `?`: that is the first half of a choice. Up to four spaces stand
    // before a closing quote where scanSensitiveContent reads escaped JSON.
    regex: /(?<!\?\s{0,8})["'`]([\p{L}\d_-]{2,80})\s{0,4}["'`]\s{0,20}[:=]\s{0,20}["'`]([^\s"'`]{8,400})\s{0,4}["'`]/gu,
    group: 2,
    validate: (v, m) => isNamedSecret(m[1] ?? "", v)
  },
  {
    id: "bearer-token",
    label: () => "Bearer token",
    regex: /\bBearer\s+([A-Za-z0-9._~+/=-]{8,})/gi,
    group: 1,
    validate: (v) => /\d/.test(v) || v.length >= 24
  },
  {
    id: "tckn",
    label: () => say("T.C. kimlik numarası", "Turkish national identity number"),
    regex: /(?<![\w.,-])([1-9]\d{10})(?![\w])/g,
    group: 1,
    validate: (v) => isValidTckn(v)
  },
  {
    id: "phone-international",
    label: () => say("Telefon numarası", "Phone number"),
    regex: /(?<![\w+])\+\d[\d ().-]{8,18}\d(?![\w])/g,
    validate: (v) => {
      const n = digitCount(v);
      return n >= 10 && n <= 15;
    }
  },
  {
    id: "phone-tr",
    label: () => say("Telefon numarası", "Phone number"),
    regex: /(?<![\w+.-])(?:0\s?\(?5\d{2}\)?[\s.-]?\d{3}[\s.-]?\d{2}[\s.-]?\d{2}|0\s?\(?[2-4]\d{2}\)?[\s-]\d{3}[\s-]?\d{2}[\s-]?\d{2}|5\d{2}[\s-]\d{3}[\s-]\d{2}[\s-]\d{2})(?![\w])/g
  },
  {
    id: "windows-user-path",
    label: () => say("Yerel Windows kullanıcı yolu", "Path of a local Windows user"),
    regex: /[A-Za-z]:[\\/]+(?:Users|Documents and Settings)[\\/]+[^\\/\s"'`]+/gi
  },
  {
    id: "wsl-user-path",
    label: () => say("Yerel WSL kullanıcı yolu", "Path of a local WSL user"),
    regex: /\/mnt\/[a-z]\/(?:Users|Documents and Settings)\/[^/\s"'`]+/gi
  },
  {
    id: "posix-user-path",
    label: () => say("Yerel macOS/Linux kullanıcı yolu", "Path of a local macOS/Linux user"),
    regex: /(?:^|[\s"'`(=:,])(\/(?:Users|home)\/[A-Za-z0-9._-]+\/|\/root(?:\/|(?=[\s"'`),]|$)))/g,
    group: 1
  }
];

/**
 * Scans `text` and returns every sensitive finding (sorted by position, overlapping hits kept).
 *
 * Tool output usually arrives as JSON, where a line break is the two characters `\\n`: every line but
 * the first would then start with a letter that belongs to no line, and the rules that look at what
 * stands before a value would miss it. Such text is read a second time with the escapes as line
 * breaks and plain quotes (same length, so the positions stay valid).
 */
export function scanSensitiveContent(text: string): SensitiveFinding[] {
  if (typeof text !== "string" || text.length === 0) return [];
  const findings = scanOnce(text);
  if (/\\[nrt"']/.test(text)) {
    const seen = new Set(findings.map((f) => `${f.ruleId}:${f.start}:${f.end}`));
    const plain = text.replace(/(?<!\\)\\+[nrt]/g, (e) => "\n".repeat(e.length)).replace(/(?<!\\)\\+(?=["'])/g, (e) => " ".repeat(e.length));
    for (const f of scanOnce(plain)) {
      if (!seen.has(`${f.ruleId}:${f.start}:${f.end}`)) findings.push(f);
    }
  }
  findings.sort((a, b) => a.start - b.start || b.end - a.end);
  return findings;
}

function scanOnce(text: string): SensitiveFinding[] {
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
      const end = rule.end ? rule.end(text, start + value.length) : start + value.length;
      findings.push({ ruleId: rule.id, label: rule.label(), start, end });
      if (rule.end) rule.regex.lastIndex = end;
    }
  }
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
const PATH_RULES = new Set(["windows-user-path", "wsl-user-path", "posix-user-path"]);

/**
 * For text one agent writes to another (messages, events, handoffs): secrets and personal data are
 * replaced, file paths stay. A path is often the point of the message.
 */
export function redactSecrets(text: string): string {
  return replaceFindings(text, scanSensitiveContent(text).filter((f) => !PATH_RULES.has(f.ruleId)));
}

/** Not a credential: personal data and machine paths, which source code holds for good reasons. */
const NOT_CREDENTIALS = new Set([...PATH_RULES, "tckn", "phone-international", "phone-tr"]);

/** This many different phone or identity numbers in one file are a list of people. */
const LIST_OF_PEOPLE = 10;

/**
 * Credentials in the lines a patch adds: where they stand, never their value. `unasked`: the patch is sent
 * without anybody being asked, so the lines it takes out or only passes by count too, and a list of people.
 */
export function secretsInPatch(patch: string, unasked = false): Array<{ file: string; label: string; personal?: true }> {
  const out = new Map<string, { file: string; label: string; personal?: true }>();
  let file = "";
  let lines: string[] = [];
  const flush = () => {
    const text = lines.join("\n");
    const people = new Set<string>();
    for (const f of scanSensitiveContent(text)) {
      if (!NOT_CREDENTIALS.has(f.ruleId)) out.set(`${file}|${f.ruleId}`, { file, label: f.label });
      else if (!PATH_RULES.has(f.ruleId)) people.add(text.slice(f.start, f.end).replace(/\D/g, ""));
    }
    if (unasked && people.size >= LIST_OF_PEOPLE) out.set(`${file}|people`, { file, label: say(
      `${people.size} telefon ya da kimlik numarası`,
      `${people.size} phone or identity numbers`
    ), personal: true });
    lines = [];
  };
  let inHunk = false; // "+++ " is a header only before the first hunk
  for (const line of patch.split("\n")) {
    if (line.startsWith("diff --git ")) {
      flush();
      inHunk = false;
      file = line.replace(/^diff --git .* b\//, "").replace(/"$/, "");
    } else if (line.startsWith("@@")) inHunk = true;
    else if (line.startsWith("+") && (inHunk || !line.startsWith("+++ "))) lines.push(line.slice(1));
    else if (unasked && inHunk && /^[- ]/.test(line)) lines.push(line.slice(1));
  }
  flush();
  return [...out.values()];
}

/** redactSecrets on every string inside a value. */
export function redactSecretsDeep<T>(value: T): T {
  if (typeof value === "string") return redactSecrets(value) as T;
  if (Array.isArray(value)) return value.map((v) => redactSecretsDeep(v)) as T;
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, redactSecretsDeep(v)])) as T;
  }
  return value;
}

export function redactSensitiveContent(text: string): { text: string; findings: SensitiveFinding[] } {
  const findings = scanSensitiveContent(text);
  return { text: replaceFindings(text, findings), findings };
}

function replaceFindings(text: string, findings: SensitiveFinding[]): string {
  if (findings.length === 0) return text;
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
    out += say(text.slice(pos, f.start) + `[GİZLENDİ:${f.ruleId}]`, `${text.slice(pos, f.start)}[REDACTED:${f.ruleId}]`);
    pos = f.end;
  }
  return out + text.slice(pos);
}
