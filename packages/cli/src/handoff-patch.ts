import crypto from "node:crypto";

/** One page of GET /api/:projectId/handoff/:task_id/patch (worker getHandoffPatchChunk). */
export interface HandoffPatchChunkResponse {
  ok: boolean;
  offset?: number;
  next_offset?: number | null;
  total_bytes?: number;
  chunk?: string;
  done?: boolean;
  sha256?: string;
  error?: string;
}

/**
 * #18: reassembles a handoff patch that resume returned with patch_info.inline=false by paging
 * the patch route until next_offset is null, then checks the SHA-256 of the whole text against
 * the worker's. Throws (and applies nothing) on a gap, a stuck offset or a digest mismatch.
 */
export async function fetchHandoffPatch(
  fetchChunk: (offset: number) => Promise<HandoffPatchChunkResponse>,
  opts: { maxChunks?: number } = {}
): Promise<{ text: string; sha256: string; chunks: number }> {
  const maxChunks = opts.maxChunks ?? 10_000;
  const parts: string[] = [];
  let offset = 0;
  let expectedSha = "";
  let total = -1;
  for (let i = 0; i < maxChunks; i++) {
    const page = await fetchChunk(offset);
    if (!page.ok || typeof page.chunk !== "string") {
      throw new Error(`Yama parçası alınamadı (offset ${offset}): ${page.error ?? "bilinmeyen hata"}`);
    }
    if (page.offset !== undefined && page.offset !== offset) {
      throw new Error(`Yama parçası beklenen konumda değil (istenen ${offset}, gelen ${page.offset}).`);
    }
    if (expectedSha && page.sha256 && page.sha256 !== expectedSha) {
      throw new Error("Yama sayfalanırken sunucudaki yama değişti; resume komutunu yeniden çalıştırın.");
    }
    expectedSha = page.sha256 ?? expectedSha;
    total = page.total_bytes ?? total;
    parts.push(page.chunk);
    const next = page.next_offset ?? null;
    if (next === null) {
      const text = parts.join("");
      const sha = crypto.createHash("sha256").update(text, "utf8").digest("hex");
      if (expectedSha && sha !== expectedSha) {
        throw new Error(`Yama doğrulanamadı: sha256 ${sha} != ${expectedSha}. Hiçbir şey uygulanmadı.`);
      }
      if (total >= 0 && Buffer.byteLength(text, "utf8") !== total) {
        throw new Error(`Yama eksik: ${Buffer.byteLength(text, "utf8")} / ${total} byte. Hiçbir şey uygulanmadı.`);
      }
      return { text, sha256: sha, chunks: i + 1 };
    }
    if (next <= offset) {
      throw new Error(`Yama sayfalaması ilerlemiyor (offset ${offset} -> ${next}).`);
    }
    offset = next;
  }
  throw new Error(`Yama ${maxChunks} parçada bitmedi.`);
}
