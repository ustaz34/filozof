export const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder();

export function truncateUtf8Bytes(text: string, maxBytes: number): string {
  const bytes = utf8Encoder.encode(text);
  if (bytes.byteLength <= maxBytes) {
    return text;
  }
  const suffix = utf8Encoder.encode("…[truncated]");
  const sliceLen = Math.max(0, maxBytes - suffix.byteLength);
  let end = sliceLen;
  // Avoid splitting a multi-byte UTF-8 sequence (continuation bytes start with 10xxxxxx)
  while (end > 0 && (bytes[end]! & 0xc0) === 0x80) {
    end--;
  }
  return utf8Decoder.decode(bytes.subarray(0, end)) + "…[truncated]";
}

export interface WsAttachment {
  authenticated: boolean;
  projectId?: string;
  /** Authenticated with DASHBOARD_TOKEN (human reviewer), not BRAIN_API_KEY (#32). */
  human?: boolean;
}

export async function gzipCompress(text: string): Promise<Uint8Array> {
  const stream = new Blob([text]).stream().pipeThrough(new CompressionStream("gzip"));
  const ab = await new Response(stream).arrayBuffer();
  return new Uint8Array(ab);
}

export async function gzipDecompress(bytes: ArrayBuffer | Uint8Array): Promise<string> {
  const input = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const stream = new Blob([input]).stream().pipeThrough(new DecompressionStream("gzip"));
  return new Response(stream).text();
}
