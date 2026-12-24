import { strict as assert } from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileNameWords, glossarySummaryAddition, glossaryTermsForPath, loadGlossary, splitIdentifierWords } from "./glossary.js";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "ab-gloss-"));

describe("project glossary (document expansion, no model call)", () => {
  it("splits separators and camelCase", () => {
    assert.deepEqual(splitIdentifierWords("src/pages/ProjectRoom.tsx"), ["src", "pages", "project", "room", "tsx"]);
    assert.deepEqual(splitIdentifierWords("delete-account/HTMLParser"), ["delete", "account", "html", "parser"]);
    assert.equal(fileNameWords("src/store/authStore.ts"), "auth store");
    assert.equal(fileNameWords("src/lib/odeme.ts"), "");
  });

  it("matches word sets and path fragments, never parts of words", () => {
    const dir = tmp();
    fs.writeFileSync(path.join(dir, ".agent-brain-glossary.json"), JSON.stringify({
      entries: [
        { terms: ["emanet"], code: ["escrow"] },
        { terms: ["finans motoru"], code: ["shared/v3/engine"] },
        { terms: ["hesap silme"], code: ["delete-account"] },
        { terms: ["mağaza"], code: ["shop"] }
      ]
    }));
    const r = loadGlossary(dir);
    assert.ok(r.ok && r.glossary);
    const g = r.ok ? r.glossary : null;
    assert.deepEqual(glossaryTermsForPath("supabase/functions/escrow-transition/index.ts", g), ["emanet"]);
    assert.deepEqual(glossaryTermsForPath("shared/v3/engine.ts", g), ["finans motoru"]);
    assert.deepEqual(glossaryTermsForPath("supabase/functions/delete-account/index.ts", g), ["hesap silme"]);
    assert.deepEqual(glossaryTermsForPath("src/shopping/x.ts", g), []); // "shop" is not a word of "shopping"
    assert.equal(glossarySummaryAddition("src/pages/ProjectRoom.tsx", g), "ad(project room)");
  });

  it("missing file is fine, a malformed one is reported", () => {
    assert.deepEqual(loadGlossary(tmp()), { ok: true, glossary: null });
    const dir = tmp();
    fs.writeFileSync(path.join(dir, ".agent-brain-glossary.json"), "{ bozuk");
    const r = loadGlossary(dir);
    assert.equal(r.ok, false);
    const dir2 = tmp();
    fs.writeFileSync(path.join(dir2, ".agent-brain-glossary.json"), JSON.stringify({ entries: [{ terms: [], code: ["x"] }] }));
    assert.equal(loadGlossary(dir2).ok, false);
  });
});
