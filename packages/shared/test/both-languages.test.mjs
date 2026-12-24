// Every sentence stands in the code in Turkish and English: say("…", "…"). One that has only its
// Turkish half is a sentence somebody elsewhere cannot read, so it fails here.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const packages = fileURLToPath(new URL("../../", import.meta.url));

const LETTER = /[çğışöüÇĞİŞÖÜ]/;
/** Turkish words written without a letter of their own. */
const WORD =
  /(?<![\w/.-])(yok|ve|ile|bir|bu|dosya|dosyalar|oturum|hata|yeni|eski|mesaj|kilit|gibi|daha|kez|sonra|ama|veya|kod|komut|gerekli|zorunlu|eklendi|kaydedildi|neden|adres|anahtar|kanca|geçersiz|bilinmeyen|bilinmiyor|yeniden|kadar|opsiyonel|ajan|ders|yedek|soru|cevap|karar|istisna|tamam)(?![\w/.-])/i;
const turkish = (s) => LETTER.test(s) || WORD.test(s);

/** Turkish that is not a sentence to somebody, or that has its English elsewhere. */
const ALLOWED = [
  // Two whole texts, one per language, picked by lang().
  ["cli/src/index.ts", /^Trunkmates CLI — /],
  ["shared/src/memory-policy.ts", /./],
  ["cli/src/usage-report.ts", /./],
  ["dashboard/src/words.js", /./],
  // What the code looks for in text, in either language.
  ["cli/src/index.ts", /^Ortak Protokolü$/],
  ["shared/src/agent-content.ts", /\|/],
  ["shared/src/sensitive-content.ts", /SECRET\|PASSWORD/],
  ["shared/src/text.ts", /^ı$/],
  ["worker/src/brain/usage.ts", /^[A-ZÇĞİÖŞÜ (]+$/],
  ["worker/src/memory/lexical.ts", /./],
  ["cli/src/beyin-import.ts", /./],
  // Part of a key that machines share: it must be the same in every language.
  ["cli/src/junit.ts", /^\(dosya düzeyinde hata\)$/],
  // Comments inside the SQL.
  ["worker/src/db/schema.ts", /^\s*-- 1\. /]
];
const allowed = (file, text) => ALLOWED.some(([f, re]) => file === f && re.test(text));

function* sources() {
  for (const pkg of fs.readdirSync(packages)) {
    const src = path.join(packages, pkg, "src");
    if (!fs.existsSync(src)) continue;
    for (const f of fs.readdirSync(src, { recursive: true })) {
      if (/\.(ts|js)$/.test(f) && !/\.(test|world)\.ts$/.test(f)) yield [`${pkg}/src/${f.replaceAll("\\", "/")}`, fs.readFileSync(path.join(src, f), "utf8")];
    }
  }
}

const isText = (n) => ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n) || ts.isTemplateHead(n) || ts.isTemplateMiddleOrTemplateTail(n);
const isSay = (n) => ts.isCallExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === "say" && n.arguments.length === 2;

/** The hook scripts are text inside a file: they are read as the scripts they become. */
function embedded(sf, source) {
  let found = null;
  const walk = (n) => {
    if (ts.isTaggedTemplateExpression(n) && n.tag.getText(sf) === "String.raw") found ??= n.template;
    else ts.forEachChild(n, walk);
  };
  walk(sf);
  if (!found) return null;
  const from = found.getStart(sf) + 1;
  const blank = (s) => s.replace(/[^\n]/g, " ");
  return blank(source.slice(0, from)) + source.slice(from, found.end - 1).replace(/\$\{[^}]*\}/g, (m) => "0".repeat(m.length));
}

export function findings(file, source) {
  const out = [];
  const scan = (text, script) => {
    const sf = ts.createSourceFile(script ? "script.js" : file, text, ts.ScriptTarget.Latest, true);
    const at = (n) => `${file}:${sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1}`;
    const walk = (n, inFunction, side) => {
      if (ts.isImportDeclaration(n) || ts.isExportDeclaration(n) || ts.isTaggedTemplateExpression(n)) return;
      if (isSay(n)) {
        if (!inFunction && !script) out.push(`${at(n)} say() in a constant of the module: it is filled in before anybody said which language`);
        walk(n.arguments[0], inFunction, "tr");
        walk(n.arguments[1], inFunction, "en");
        return;
      }
      if (isText(n) && turkish(n.text) && side !== "tr" && !allowed(file, n.text)) {
        out.push(`${at(n)} ${side === "en" ? "Turkish in the English half" : "no English"}: ${n.text.trim().slice(0, 80)}`);
      }
      const deeper = inFunction || ts.isFunctionLike(n);
      ts.forEachChild(n, (c) => walk(c, deeper, side));
    };
    walk(sf, false, null);
    return sf;
  };
  const sf = scan(source, false);
  const inner = embedded(sf, source);
  if (inner) scan(inner, true);
  return out;
}

test("the check sees what it is for", () => {
  assert.equal(findings("a.ts", 'const f = () => "Kilit açıldı";').length, 1);
  assert.equal(findings("a.ts", 'const f = () => say("Kilit açıldı", "Kilit açıldı");').length, 1);
  assert.equal(findings("a.ts", 'const NOTE = say("Kilit açıldı", "The lock is open");').length, 1);
  assert.equal(findings("a.ts", 'const f = (n) => say(`${n} dosya`, `${n} files`);').length, 0);
  assert.equal(findings("a.ts", 'export const S = String.raw`function f() { return "oturum yok"; }`;').length, 1);
});

test("every sentence is there in both languages", () => {
  const all = [...sources()].flatMap(([file, source]) => findings(file, source));
  assert.deepEqual(all, []);
});
