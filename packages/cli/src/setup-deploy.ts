import { say } from "@agent-brain/shared";
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { withoutR2 } from "./claude-config.js";
import { noWindow, runShellCommand } from "./git.js";
import { ownRepoDir } from "./project-guards.js";

/** What wrangler gave as the reason, without colours, banner and log path. */
function reasonOf(output: string): string {
  const lines = output.replace(/\u001b\[[0-9;]*m/g, "").split(/\r?\n/).map((l) => l.trim());
  const from = lines.findIndex((l) => l.includes("[ERROR]"));
  return lines.slice(Math.max(from, 0)).filter((l) => l && !/Logs were written/.test(l)).slice(0, 5).join("\n  ") || say("(çıktı yok)", "(no output)");
}

/**
 * Creates or updates the brain's Worker. It may already serve other machines and people, so the keys it has
 * are kept; they are made only where they are missing. Nothing is changed before that is known.
 */
export async function deployBrain(cwd: string, input: { apiKey: string; newKey: boolean }): Promise<{ apiKey: string; workerUrl: string | null; isNew: boolean }> {
  const home = ownRepoDir(cwd);
  const workerDir = path.join(home, "packages", "worker");
  const wrangler = (args: string[], stdin?: string) => {
    const r = spawnSync("npx", ["wrangler", ...args], { ...noWindow, cwd: workerDir, encoding: "utf8", shell: true, ...(stdin === undefined ? {} : { input: stdin }) });
    return { ok: r.status === 0, out: r.stdout ?? "", all: `${r.stdout ?? ""}\n${r.stderr ?? ""}` };
  };

  const listed = wrangler(["secret", "list"]);
  let has: string[] = [];
  if (listed.ok) has = [...listed.out.matchAll(/"name"\s*:\s*"([^"]+)"/g)].map((m) => m[1]!);
  else if (!/Worker .* not found/i.test(listed.all)) {
    throw new Error(say(
      `Cloudflare hesabına bakılamadı; hiçbir şey değiştirilmedi. Giriş yapmadıysanız: npx wrangler login\n  ${reasonOf(listed.all)}`,
      `The Cloudflare account could not be read; nothing was changed. If you are not signed in: npx wrangler login\n  ${reasonOf(listed.all)}`
    ));
  }
  if (has.includes("BRAIN_API_KEY") && !input.apiKey) {
    throw new Error(
      say(
        "Bu hesaptaki beynin zaten bir anahtarı var, ama bu terminalde BRAIN_API_KEY tanımlı değil. Yenisi üretilseydi öteki bilgisayarların bağlantısı kesilirdi; hiçbir şey değiştirilmedi.\n" +
        "  Anahtar sizde: trunkmates setup --deploy --api-key <BRAIN_API_KEY>\n" +
        "  Anahtar kayıp: aynı komuta yeni bir değer verin ve onu bütün bilgisayarlara yazın",
        "The brain in this account already has a key, but BRAIN_API_KEY is not set in this terminal. A new key would cut off your other computers; nothing was changed.\n  You have the key: trunkmates setup --deploy --api-key <BRAIN_API_KEY>\n  The key is lost: give the same command a new value and set it on every computer"
      )
    );
  }

  // Tolerates what already exists. Memory and code-map vectors share one index; every query filters on `kind`.
  // Vectors upserted before that metadata index existed are not filterable until re-upserted
  // (https://developers.cloudflare.com/vectorize/reference/metadata-filtering/), so on an
  // existing index run it, then POST /api/<projectId>/memory/reindex-vectors.
  const vectorize = (args: string[]) => spawnSync("npx", ["wrangler", "vectorize", ...args], { ...noWindow, cwd: workerDir, stdio: "inherit", shell: true });
  vectorize(["create", "agent-brain-memory", "--dimensions=1024", "--metric=cosine"]);
  for (const name of ["projectId", "status", "kind"]) vectorize(["create-metadata-index", "agent-brain-memory", `--property-name=${name}`, "--type=string"]);

  // R2 is optional: without the bucket the deploy fails, without the binding patches go to SQLite.
  if (!wrangler(["r2", "bucket", "info", "agent-brain-artifacts"]).ok) {
    const created = wrangler(["r2", "bucket", "create", "agent-brain-artifacts"]);
    // 10042: the account has no R2 subscription (https://developers.cloudflare.com/r2/api/error-codes/).
    if (!created.ok && !/\b10042\b|enable R2/i.test(created.all)) {
      throw new Error(say(
        `R2 kovası oluşturulamadı; Worker yayınlanmadı. Yeniden deneyin.\n  ${reasonOf(created.all)}`,
        `The R2 bucket could not be created; the Worker was not deployed. Try again.\n  ${reasonOf(created.all)}`
      ));
    }
    const configFile = path.join(workerDir, "wrangler.jsonc");
    const text = created.ok || !fs.existsSync(configFile) ? "" : fs.readFileSync(configFile, "utf8");
    if (withoutR2(text) !== text) {
      fs.writeFileSync(configFile, withoutR2(text), "utf8");
      console.log(say(
        "[trunkmates] Bu hesapta R2 açık değil: wrangler.jsonc'deki r2_buckets bloğu çıkarıldı, yamalar SQLite'ta saklanacak. R2'yi sonra açarsanız bloğu git'ten geri alın.",
        "[trunkmates] R2 is not enabled in this account: the r2_buckets block was taken out of wrangler.jsonc, and patches are kept in SQLite. If you enable R2 later, bring the block back from git."
      ));
    }
  }

  // Output is streamed live; only the tail is kept (enough to find the workers.dev URL).
  const deployed = await runShellCommand("pnpm run deploy", home);
  if (!deployed.ok) throw new Error(say(`Cloudflare deploy başarısız oldu (exit=${deployed.exitCode}).`, `The Cloudflare deploy failed (exit=${deployed.exitCode}).`));

  // Via stdin, never as an argument.
  const put = (name: string, value: string) => {
    const r = wrangler(["secret", "put", name], `${value}\n`);
    if (!r.ok) throw new Error(say(`Secret yüklenemedi (${name}): ${reasonOf(r.all)}`, `The secret could not be stored (${name}): ${reasonOf(r.all)}`));
    console.log(say(`[trunkmates] Cloudflare Secret yüklendi: ${name}`, `[trunkmates] Cloudflare secret stored: ${name}`));
  };
  const apiKey = input.apiKey || `abk_${crypto.randomBytes(24).toString("hex")}`;
  if (input.newKey || !has.includes("BRAIN_API_KEY")) put("BRAIN_API_KEY", apiKey);
  if (has.includes("DASHBOARD_TOKEN")) {
    console.log(say(
      "[trunkmates] DASHBOARD_TOKEN değişmedi. Kaybettiyseniz yenisini siz yazın: packages/worker içinde 'npx wrangler secret put DASHBOARD_TOKEN'.",
      "[trunkmates] DASHBOARD_TOKEN did not change. If you lost it, set a new one yourself: 'npx wrangler secret put DASHBOARD_TOKEN' in packages/worker."
    ));
  } else {
    const token = `abd_${crypto.randomBytes(24).toString("hex")}`;
    put("DASHBOARD_TOKEN", token);
    // #32: admin routes (config change, approvals, retention, prune, reindex) and the dashboard's
    // approval buttons accept DASHBOARD_TOKEN only; it is not stored anywhere locally.
    console.log(
      say(
        `[trunkmates] DASHBOARD_TOKEN (pano ve yönetici uçları için; parola yöneticinize kaydedin, bir daha gösterilmez, ajanlara vermeyin): ${token}`,
        `[trunkmates] DASHBOARD_TOKEN (for the dashboard and the admin endpoints; save it in your password manager, it is not shown again, do not give it to agents): ${token}`
      )
    );
  }
  return { apiKey, workerUrl: /https:\/\/[a-zA-Z0-9._-]+\.workers\.dev/.exec(deployed.output)?.[0] ?? null, isNew: !listed.ok };
}
