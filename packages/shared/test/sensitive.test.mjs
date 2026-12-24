// #31 sensitive-content detector: real secret formats caught, normal code/prose not flagged.
// All "secrets" below are fabricated, made-up tokens.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  detectSensitiveContent,
  detectSensitiveMemoryContent,
  isValidTckn,
  redactSensitiveContent,
  scanSensitiveContent,
  shannonEntropy
} from "../dist/index.js";

// Every secret-shaped fixture is assembled at runtime (prefix + body) so that no literal in
// this file matches a secret scanner (GitHub push protection, gitleaks). The detector only
// ever sees the joined string.
const j = (...parts) => parts.join("");
const B24 = "AbCdEfGhIjKlMnOpQrStUvWx"; // fake 24-char body
const STRIPE_LIVE = j("sk", "_li", "ve_", "51Hxx", "ABCDEFGHIJKLMNOPQRSTU");
const PG_URL = j("postgres", "://postgres:", "Sup3r", "S3cret", "@db.abcd.supabase.co:5432/postgres");

const POSITIVE = {
  "stripe-secret-key": [j("STRIPE key ", STRIPE_LIVE), j("rk", "_li", "ve_", "51Hxx", "ABCDEFGHIJKLMNOP")],
  "stripe-webhook-secret": [j("wh", "sec_", B24, "12")],
  "supabase-secret-key": [j("SUPABASE secret ", "sb_", "secret_", "AbCdEfGhIjKlMnOpQrStUv")],
  jwt: [
    j("service_role ", "ey", "JhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9", ".", "ey", "Jyb2xlIjoic2VydmljZV9yb2xlIn0", ".", "c2lnbmF0dXJl"),
    j("JWT ", "ey", "JhbGciOiJIUzI1NiJ9", ".", "ey", "JzdWIiOiIxMjM0NTY3ODkwIn0")
  ],
  "aws-access-key-id": [j("aws ", "AK", "IA", "QWERTYZXCVBNMLKJ")],
  "aws-secret-access-key": [j("aws_secret_", "access_key = ", "wJalrXUtnFEMI/K7MDENG/", "bPxRfiCYFAKEFAKEKE")],
  "google-api-key": [j("maps key ", "AI", "za", "SyA1234567890abcdefghijklmnopqrstu")],
  "slack-token": [j("xo", "xb-", "1".repeat(12), "-", "1".repeat(13), "-", B24)],
  "slack-webhook": [j("https://", "hooks.", "slack.com", "/services/", "T0000AAAA/B0000BBBB/", B24)],
  "github-token": [j("gh", "p_", "1234567890abcdef1234"), j("github", "_pat_", "11ABCDEFG0123456789_abcdefghijklmnop")],
  "npm-token": [j("npm token ", "np", "m_", B24, "Yz0123456789")],
  "anthropic-api-key": [j("token ", "sk-", "ant-", "oat01-abcdefghijk")],
  "openai-api-key": [j("OpenAI key is ", "sk-", "proj-", "1234567890abcdef")],
  "agent-brain-key": [j("abk", "_", "abcdef1234567890")],
  "cloudflare-api-token": [j("cloudflare token: ", "Ab3d", "EfGhIjKlMnOpQrStUvWxYz0123456789AbCd")],
  "private-key": ["RSA ", "OPENSSH ", ""].map((kind) => j("-----BEGIN ", kind, "PRIVATE", " KEY-----")),
  "connection-string-password": [
    PG_URL,
    j("mongodb+srv", "://app:", "Xy7p", "Q2mN", "@cluster0.mongodb.net/db")
  ],
  "env-secret-assignment": [
    j("SUPABASE_SERVICE_ROLE_KEY=", "abc123def456", "ghi789jkl012mno345"),
    j("export RESEND_API_KEY=\"", "re_", "Ab12Cd34Ef56Gh78\""),
    j("IYZI_SECRET_KEY=", "Zx81kQpL0a", "B7cD3eF5gH"),
    j("TEKLIF_ILETIM_TUZU=", "k8Jd92", "LmQp0x"),
    j("YAYIN_ADAY_IMZA_ANAHTARI: ", "Qw3rTy", "7uIo9p")
  ],
  "env-high-entropy-assignment": [j("SOME_RANDOM_THING=", "Zk3Lq9Pw2Xr8", "Mn4Bv7Cy1Td6")],
  "iyzico-key": [j("iyzico apiKey ", "sandbox-", "AbCdEf1234567890", " secretKey ", "sandbox-", "ZyXw987654321")],
  "camel-secret-assignment": [j('const cfg = { secretKey: "', "Zx81kQpL0a", 'B7cD3eF5gH" }')],
  "password-assignment": [
    j("admin şifresi: ", "Loop2026!", "Gizli"),
    j("password=", "hunter2", "hunter2X"),
    // Followed by text in a script that writes no spaces; in letters that are not Latin.
    j("password: ", "Kx7mPq", "2vRtを使ってログインしてください"),
    j("password=", "Пароль", "2026!"),
    j("password: ", "Συνθηματικό", "ΜεΠολλάΓράμματα")
  ],
  // The name is quoted too: JSON, Python settings, JS objects, a table in Markdown.
  "quoted-secret-assignment": [
    j('{ "password": "', "Kx7mPq", '2vRt" }'),
    j("DATABASES = {'default': {'PASSWORD': '", "Kx7mPq", "2vRt', 'HOST': 'db'}}"),
    j('{"DB_PASSWORD":"', "Kx7mPq", '2vRt","port":5432}'),
    j('"JWT_SECRET" : "', "k8Jd92", 'LmQp0x"'),
    j("| `SMTP_PASSWORD` = `", "Güçlü", "2026!` |"),
    j('{ "token": "', "a8F3kLm9", 'Qw2Er5Ty7U" }'),
    j('{ "password": "', "Пароль", '2026!" }'),
    j('{ "initial_password": "初期パスワードは', "Kx7mPq", '2vRtです" }'),
    j('{ "initial_password": "初期パスワードは必ず変更してください:', "Kx7mPq", '2vRt" }'),
    j('{ "password": "Kx7密', "mPq2", 'vRt" }'),
    ...["passwordConfirm", "password_confirmation", "admin_şifresi", "password2", "db-password-old", "passwordHash"].map((name) =>
      j(`{ "${name}": "`, "Kx7mPq", '2vRt" }')
    ),
    j('{"output":"{\\"password\\": \\"', "Kx7mPq", '2vRt\\"}"}')
  ],
  "bearer-token": [j("Header Authorization: Bearer ", "supersecret", "value123")],
  tckn: ["TCKN 10000000146", "kimlik no: 10000000146."],
  "phone-international": ["Müşteri telefonu +90 532 123 45 67", "call +1 (415) 555-0132"],
  "phone-tr": ["ara 0532 123 45 67", "0 (212) 555 12 34", "532-123-45-67"],
  "windows-user-path": ["C:\\Users\\alice\\project\\secret.txt", "C:/Users/Bob/proj"],
  "wsl-user-path": ["see /mnt/c/Users/alice/Desktop/x"],
  "posix-user-path": ["repo is at /root/webshop/src", "Mac path /Users/alice/dev/app", "Linux /home/bob/work/", "cd /root"]
};

test("every rule catches its realistic samples", () => {
  for (const [ruleId, samples] of Object.entries(POSITIVE)) {
    for (const sample of samples) {
      const ids = scanSensitiveContent(sample).map((f) => f.ruleId);
      assert.ok(ids.includes(ruleId), `${ruleId} should catch: ${sample} (got ${ids.join(",") || "none"})`);
      assert.notEqual(detectSensitiveMemoryContent(sample), null, sample);
    }
  }
});

const NEGATIVE = [
  "commit da39a3ee5e6b4b0d3255bfef95601890afd80709 landed on main",
  "GIT_SHA=da39a3ee5e6b4b0d3255bfef95601890afd80709",
  "task 3f2b8c1e-9a4d-4e2f-8b7a-1c2d3e4f5a6b bekliyor",
  "REQUEST_ID=3f2b8c1e-9a4d-4e2f-8b7a-1c2d3e4f5a6b",
  "İade akışında şifre sıfırlama e-postası gönderilir; parola en az 8 karakter olmalı.",
  "IŞIK modülü ıslak zemin uyarısı verir, Ğ ve Ü harfleri doğru sıralanır.",
  "src/home/user.ts ve supabase/functions/_shared/cors.ts dosyaları",
  "docs/beyin/alanlar/para.json ile shared/{persona,fit}/** kalıbı",
  "const API_KEY = process.env.API_KEY; const SECRET_KEY = getSecret();",
  "const key = Deno.env.get('IYZI_SECRET_KEY')",
  "SUPABASE_SERVICE_ROLE_KEY=${SUPABASE_SERVICE_ROLE_KEY}",
  "IYZI_API_KEY=your-iyzico-api-key-here",
  "STRIPE_SECRET_KEY=<stripe-secret>",
  "VITE_SUPABASE_URL=https://xyz.supabase.co",
  "IYZI_MERCHANT_ID=123456",
  "risk-assessment-module ve sk-loading-spinner sınıfı",
  "private key asla commit edilmez",
  "Authorization header Bearer authentication kullanır",
  "20260513112646_faz7_01_connection_pool_tuning.sql",
  "v1.2.3 sürümü 2026-12-17 tarihinde, 15000 kayıt, 3.141592653",
  "postgresql://postgres:postgres@localhost:54322/postgres",
  "postgres://user:${DB_PASSWORD}@db/app",
  "toplam 12345678901 bayt",
  "config ~/.agent-brain/config.json",
  "https://api.github.com/users/octocat/repos",
  "Always use SQLite Durable Objects for per-project coordination.",
  "Never call blockConcurrencyWhile across external fetch calls.",
  "Safe shared rule about Drizzle ORM",
  "useEffect(() => { setToken(null) }, [])",
  "function apiKeyFromHeader(req) { return req.headers.get('x-api-key') }",
  "accessToken: string | null",
  '{ "password": "Password", "passwordHint": "Şifreniz en az 8 karakter olmalı" }',
  '{ "reset_password": "以下のリンクから24時間以内にパスワードを再設定してください" }',
  '{ "password": { "type": "string", "minLength": 8 } }',
  'password: "8文字以上の英数字", hint: "รหัสผ่าน8ตัว"',
  '{ "password_required_characters": "abcdefghijklmnopqrstuvwxyz0123456789", "password_reset_url": "/auth/reset2" }',
  '{ "password": "{{password}}", "DB_PASSWORD": "${DB_PASSWORD}", "token": "your-token-goes-here-123" }',
  '{ "token": "colors.primary.500", "secret": "projects/app/secrets/db/versions/2" }',
  'const type = hidden ? "password" : "text"; const id = hidden ? "password" : "text-input-1";',
  '"password"===a.type||"search"===a.type||"tel"===a.type||"url"===b2.inputTypeOf',
  'case "password": return validatePassword2(value);',
  "input[type='password']:focus { outline: none }",
  "Number 05321234567 is not formatted? (0532 is ok but no separators)".replace("05321234567", "item-42")
];

test("normal code, prose, SHAs, UUIDs and repo paths are not flagged", () => {
  for (const sample of NEGATIVE) {
    const hits = scanSensitiveContent(sample);
    assert.deepEqual(hits.map((h) => h.ruleId), [], `false positive on: ${sample}`);
    assert.equal(detectSensitiveContent(sample), null, sample);
  }
});

test("TCKN checksum validation", () => {
  assert.equal(isValidTckn("10000000146"), true);
  assert.equal(isValidTckn("12345678901"), false);
  assert.equal(isValidTckn("01234567890"), false);
  assert.equal(isValidTckn("1000000014"), false);
  assert.equal(detectSensitiveContent("TCKN 12345678901"), null);
});

test("redaction removes the value and keeps the rest", () => {
  const input = j("DATABASE_URL=", PG_URL, " ve ", STRIPE_LIVE);
  const { text, findings } = redactSensitiveContent(input);
  assert.ok(findings.length >= 2);
  assert.ok(!text.includes("Sup3rS3cret"));
  assert.ok(!text.includes(STRIPE_LIVE.slice(0, 13)));
  assert.ok(text.startsWith("DATABASE_URL="));
  assert.ok(text.includes("[GİZLENDİ:"));
  assert.deepEqual(redactSensitiveContent("temiz metin"), { text: "temiz metin", findings: [] });
});

test("findings never contain the secret itself", () => {
  const f = scanSensitiveContent(STRIPE_LIVE);
  assert.equal(JSON.stringify(f).includes("51Hxx"), false);
});

test("entropy helper", () => {
  assert.equal(shannonEntropy(""), 0);
  assert.equal(shannonEntropy("aaaa"), 0);
  assert.ok(shannonEntropy("Zk3Lq9Pw2Xr8Mn4Bv7Cy1Td6") > 4);
});

test("large input stays fast (no catastrophic backtracking)", () => {
  const big =
    ("a".repeat(5000) + " ").repeat(40) + "=".repeat(10000) + "/home/".repeat(2000) + "0".repeat(20000) +
    " " + "A".repeat(20000) + "= " + "ABCD_KEY".repeat(2000) + " password" + " ".repeat(20000) + ":" +
    " postgres://" + "a".repeat(20000) + " +" + "1 ".repeat(10000);
  const t0 = Date.now();
  scanSensitiveContent(big);
  assert.ok(Date.now() - t0 < 2000, `took ${Date.now() - t0} ms`);
});

test("a repeated word, space, quote or backslash costs its length, not its square or cube", () => {
  const runs = [
    ...[["sifre", 1200], ["PAROLA", 1200], ["TOKEN", 20_000]].map(([word, times]) => `export ${word.repeat(times)}é`),
    ...["aws key", "iyzico api key", "api_key"].map((name) => `${name}${" ".repeat(40_000)}é`),
    `password=${"'".repeat(60_000)}é`,
    `password=${"x".repeat(9)}${"'".repeat(60_000)}é`,
    `\\n${"\\".repeat(60_000)}é`
  ];
  for (const text of runs) {
    const started = Date.now();
    scanSensitiveContent(text);
    assert.ok(Date.now() - started < 500, `${JSON.stringify(text.slice(0, 24))} took ${Date.now() - started} ms`);
  }
});

test("a long number inside a quoted name is read once, not in every way it can be split", () => {
  const started = Date.now();
  for (const tail of ["x", "_x", "é"]) detectSensitiveContent(j(`{ "password${"1".repeat(28)}${tail}": "`, "Kx7mPq", '2vRt" }'));
  assert.ok(Date.now() - started < 500, `took ${Date.now() - started} ms`);
});

test("a private key is masked with its body, whole, cut, escaped or numbered", () => {
  const begin = j("-----BEGIN RSA ", "PRIVATE KEY-----");
  const end = j("-----END RSA ", "PRIVATE KEY-----");
  const lines = Array.from({ length: 5 }, (_, i) => `MIIEpAIBAAKCAQEAsecretline${i}+abc/DEF0123456789`);
  const masked = "[GİZLENDİ:private-key]";
  for (const [name, input, want] of [
    ["whole", `a\n${begin}\n${lines.join("\n")}\nab12==\n${end}\nb`, `a\n${masked}\nb`],
    ["encrypted", `a\n${begin}\nProc-Type: 4,ENCRYPTED\nDEK-Info: AES-128-CBC,00AA\n\n${lines.join("\n")}`, `a\n${masked}`],
    ["cut", `a\n${begin}\n${lines.join("\n")}\nab12==\n\nsonra gelen cümle`, `a\n${masked}\n\nsonra gelen cümle`],
    ["escaped", `K="${begin}\\n${lines.join("\\n")}`, `K="${masked}`],
    ["numbered", `1\t${begin}\n${lines.map((l, i) => `${i + 2}\t${l}`).join("\n")}`, `1\t${masked}`],
    ["diff", `+${begin}\n${lines.map((l) => `+${l}`).join("\n")}`, `+${masked}`],
    ["two", `${begin}\n${lines[0]}\n${begin}\n${lines[1]}\n${end} son`, `${masked}\n${masked} son`],
    ["mention", `Metinde ${begin} satırı geçerse maskele, kalan cümle durur.`, `Metinde ${masked} satırı geçerse maskele, kalan cümle durur.`]
  ]) {
    assert.equal(redactSensitiveContent(input).text, want, name);
  }
});
