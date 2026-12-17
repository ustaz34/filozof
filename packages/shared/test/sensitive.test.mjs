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
  "password-assignment": [j("admin şifresi: ", "Loop2026!", "Gizli"), j("password=", "hunter2", "hunter2X")],
  "bearer-token": [j("Header Authorization: Bearer ", "supersecret", "value123")],
  tckn: ["TCKN 10000000146", "kimlik no: 10000000146."],
  "phone-international": ["Müşteri telefonu +90 532 123 45 67", "call +1 (415) 555-0132"],
  "phone-tr": ["ara 0532 123 45 67", "0 (212) 555 12 34", "532-123-45-67"],
  "windows-user-path": ["C:\\Users\\alice\\project\\secret.txt", "C:/Users/Talha/proj"],
  "wsl-user-path": ["see /mnt/c/Users/talha/Desktop/x"],
  "posix-user-path": ["repo is at /root/hadiii/src", "Mac path /Users/alice/dev/app", "Linux /home/bob/work/", "cd /root"]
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
