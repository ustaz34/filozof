import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { foldForSearch, rankMemoriesLexically } from "../src/memory/vector.js";

describe("brain-b: memory / vectors / graph / contracts / immunity / evolution", () => {
  it("#42 folds Turkish İ/ı/diacritics for lexical search", async () => {
    expect(foldForSearch("KULLANICI GİRİŞİ")).toBe("kullanici girisi");
    expect(foldForSearch("Kullanıcı girişi")).toBe("kullanici girisi");
    expect(foldForSearch("ISSUE")).toBe("issue");
    expect(foldForSearch("ÇĞÖŞÜ çğöşü")).toBe("cgosu cgosu");
    // NFD input (e + combining acute) and NFKC compatibility forms
    expect(foldForSearch("cafe\u0301 ＡＢＣ")).toBe("cafe abc");

    const stub = env.PROJECT_BRAIN.getByName("tr-fold-proj");
    await stub.memorySave({
      projectId: "tr-fold-proj",
      category: "architecture",
      content: "Kullanıcı girişi Supabase üzerinden yapılır"
    });
    const hits = await stub.memorySearch({ projectId: "tr-fold-proj", query: "KULLANICI GİRİŞİ" });
    expect(hits.map((h) => h.content)).toContain("Kullanıcı girişi Supabase üzerinden yapılır");
    const hits2 = await stub.memorySearch({ projectId: "tr-fold-proj", query: "kullanici girisi" });
    expect(hits2).toHaveLength(1);

    const ranked = rankMemoriesLexically(
      [
        {
          id: "m1", category: "pitfall", scope: "global", content: "İŞLEM KUYRUĞU kilitlenir",
          status: "active", superseded_by: null, created_by: null, related_files_json: null,
          staleness_status: "fresh", stale_reason: null, created_at: 1
        }
      ],
      "işlem kuyruğu",
      5
    );
    expect(ranked).toHaveLength(1);
  });
});
