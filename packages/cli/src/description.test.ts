import { strict as assert } from "node:assert";
import { describe, it } from "node:test";
import { DESCRIPTION_MAX_CHARS, extractFileDescription } from "./indexer.js";

describe("extractFileDescription (code node summaries carry what the file is for)", () => {
  it("takes the header JSDoc of a TS file and skips directives", () => {
    const src = `// @ts-nocheck\n// eslint-disable-next-line\n/**\n * Emanet durumunu yalnız bu kapı değiştirir.\n * @param x yok sayılır\n */\nexport const a = 1;\n`;
    assert.equal(extractFileDescription("supabase/functions/escrow-transition/index.ts", src), 
      "Emanet durumunu yalnız bu kapı değiştirir."
    );
  });

  it("joins up to three useful blocks and drops separator rules", () => {
    const src = `import x from "y";\n// ── Bölüm ──────\n// Hesap silme talebini kaydeder ve olayı doğurur.\nconst a = 1;\n/* İkinci açıklama bloğu burada duruyor. */\n`;
    assert.equal(extractFileDescription("a.ts", src), 
      "Bölüm Hesap silme talebini kaydeder ve olayı doğurur. · İkinci açıklama bloğu burada duruyor."
    );
  });

  it("reads -- comments in SQL, # in shell, heading + paragraph in Markdown", () => {
    assert.equal(extractFileDescription("m.sql", "-- Komisyon kilidi göçü: oran gönderimde donar\nCREATE TABLE t();"), 
      "Komisyon kilidi göçü: oran gönderimde donar"
    );
    assert.equal(extractFileDescription("k.sh", "#!/bin/sh\n# Worktree güvenli silme sarmalayıcısı\necho"), 
      "Worktree güvenli silme sarmalayıcısı"
    );
    assert.equal(extractFileDescription("d.md", "---\nx: 1\n---\n# Alan sözleşmesi\n\nHer alanın sicil biçimi burada.\n\n## Alt"), 
      "Alan sözleşmesi — Her alanın sicil biçimi burada."
    );
  });

  it("returns empty when there is nothing meaningful and caps long text", () => {
    assert.equal(extractFileDescription("a.ts", "export const a = 1;\n// ok\n"), "");
    const long = `/** ${"uzun açıklama ".repeat(100)} */`;
    assert.ok(extractFileDescription("a.ts", long).length <= DESCRIPTION_MAX_CHARS);
  });
});

describe("JSON data files", () => {
  it("uses the description field and skips lockfiles", async () => {
    const { isIndexable } = await import("./indexer.js");
    assert.equal(
      extractFileDescription("scripts/is-sicili/sicil.json", '{"_aciklama": "Cron işlerinin tek sicili", "isler": []}'),
      "Cron işlerinin tek sicili"
    );
    assert.equal(extractFileDescription("package.json", '{"name": "x", "version": "1"}'), "");
    assert.equal(isIndexable("package-lock.json"), false);
    assert.equal(isIndexable("apps/web/pnpm-lock.json"), false);
    assert.equal(isIndexable("scripts/is-sicili/sicil.json"), true);
  });
});
