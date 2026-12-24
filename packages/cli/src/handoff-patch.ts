import { plural, say } from "@agent-brain/shared";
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
      throw new Error(say(
        `Yama parçası alınamadı (offset ${offset}): ${page.error ?? "bilinmeyen hata"}`,
        `A part of the patch could not be read (offset ${offset}): ${page.error ?? "unknown error"}`
      ));
    }
    if (page.offset !== undefined && page.offset !== offset) {
      throw new Error(say(
        `Yama parçası beklenen konumda değil (istenen ${offset}, gelen ${page.offset}).`,
        `A part of the patch is not where it was expected (asked for ${offset}, got ${page.offset}).`
      ));
    }
    if (expectedSha && page.sha256 && page.sha256 !== expectedSha) {
      throw new Error(say(
        "Yama sayfalanırken sunucudaki yama değişti; resume komutunu yeniden çalıştırın.",
        "The patch on the server changed while it was being read; run resume again."
      ));
    }
    expectedSha = page.sha256 ?? expectedSha;
    total = page.total_bytes ?? total;
    parts.push(page.chunk);
    const next = page.next_offset ?? null;
    if (next === null) {
      const text = parts.join("");
      const sha = crypto.createHash("sha256").update(text, "utf8").digest("hex");
      if (expectedSha && sha !== expectedSha) {
        throw new Error(say(
          `Yama doğrulanamadı: sha256 ${sha} != ${expectedSha}. Hiçbir şey uygulanmadı.`,
          `The patch could not be verified: sha256 ${sha} != ${expectedSha}. Nothing was applied.`
        ));
      }
      if (total >= 0 && Buffer.byteLength(text, "utf8") !== total) {
        throw new Error(say(
          `Yama eksik: ${Buffer.byteLength(text, "utf8")} / ${total} byte. Hiçbir şey uygulanmadı.`,
          `The patch is incomplete: ${Buffer.byteLength(text, "utf8")} / ${total} bytes. Nothing was applied.`
        ));
      }
      return { text, sha256: sha, chunks: i + 1 };
    }
    if (next <= offset) {
      throw new Error(say(`Yama sayfalaması ilerlemiyor (offset ${offset} -> ${next}).`, `Reading the patch does not move on (offset ${offset} -> ${next}).`));
    }
    offset = next;
  }
  throw new Error(say(`Yama ${maxChunks} parçada bitmedi.`, `The patch did not end after ${plural(maxChunks, "part")}.`));
}
