import { say } from "@agent-brain/shared";
import { z } from "zod";
import type { Env } from "../env.js";

/** An error with an HTTP status whose message is safe to show to the caller (#49). */
export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly code?: string
  ) {
    super(message);
    this.name = "HttpError";
  }
}

/** decodeURIComponent that turns a malformed `%` escape into a 400 instead of an uncaught URIError (#49). */
export function decodeParam(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    throw new HttpError(400, say("Yol parametresi geçersiz yüzde (%) kodlaması içeriyor.", "A path parameter has an invalid percent (%) encoding."), "bad_path_encoding");
  }
}

/** Largest request bodies: a hook sends one step, MCP one call (a patch at most), the API a page or a patch. */
const MAX_BODY_BYTES: Record<string, number> = { hooks: 2 * 1024 * 1024, mcp: 8 * 1024 * 1024, api: 32 * 1024 * 1024 };

/** The request, refused with 413 when its body is larger than its route ever needs. */
export async function limitBody(request: Request, area: string): Promise<Request> {
  const max = MAX_BODY_BYTES[area];
  if (!max || !request.body) return request;
  const tooLarge = () => new HttpError(413, say(
    `İstek gövdesi çok büyük (en çok ${max / 1024 / 1024} MB).`,
    `The request body is too large (at most ${max / 1024 / 1024} MB).`
  ), "body_too_large");
  const declared = request.headers.get("Content-Length");
  if (declared !== null) {
    if (Number(declared) > max) throw tooLarge();
    return request;
  }
  // Sent without a length: counted while it is read, and no further than the limit.
  const parts: Uint8Array[] = [];
  let seen = 0;
  const reader = (request.body as ReadableStream<Uint8Array>).getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    seen += value.byteLength;
    if (seen > max) {
      await reader.cancel().catch(() => {});
      throw tooLarge();
    }
    parts.push(value);
  }
  return new Request(request.url, { method: request.method, headers: request.headers, body: new Blob(parts) });
}

/** Request body as JSON; a missing/malformed body is a 400 with a plain message (#49). */
export async function readJson(request: Request, fallback?: unknown): Promise<unknown> {
  const text = await request.text();
  if (!text.trim()) {
    if (fallback !== undefined) return fallback;
    throw new HttpError(400, say("İstek gövdesi boş; JSON bekleniyordu.", "The request body is empty; JSON was expected."), "invalid_json");
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new HttpError(400, say("İstek gövdesi geçerli JSON değil.", "The request body is not valid JSON."), "invalid_json");
  }
}

export function validateProjectId(raw: string | undefined): string | null {
  if (!raw) return null;
  let decoded: string;
  try {
    decoded = decodeURIComponent(raw).trim();
  } catch {
    return null; // malformed % escape (#49)
  }
  return /^[a-zA-Z0-9._-]{1,128}$/.test(decoded) ? decoded : null;
}

/**
 * Optional project allowlist (#35). With one shared BRAIN_API_KEY every key holder can name any
 * project; `BRAIN_ALLOWED_PROJECTS` limits which project ids get a Durable Object at all.
 */
export function isProjectAllowed(env: Env, projectId: string): boolean {
  const raw = typeof env.BRAIN_ALLOWED_PROJECTS === "string" ? env.BRAIN_ALLOWED_PROJECTS : "";
  const allowed = raw
    .split(",")
    .map((p) => p.trim())
    .filter(Boolean);
  return allowed.length === 0 || allowed.includes(projectId);
}

/** Zod issues as one readable line ("path: message; ..."), without the raw JSON dump (#49). */
export function formatZodIssues(issues: ReadonlyArray<{ path?: ReadonlyArray<PropertyKey>; message?: string }>): string {
  return issues
    .slice(0, 10)
    .map((i) => {
      const where = (i.path ?? []).map(String).join(".");
      return where ? `${where}: ${i.message ?? say("geçersiz", "invalid")}` : (i.message ?? say("geçersiz", "invalid"));
    })
    .join("; ");
}

// Errors from a Durable Object RPC keep `name` and `message`, not their class or stack
// (https://developers.cloudflare.com/workers/runtime-apis/rpc/error-handling/), so they are
// classified by name. DO methods throw plain `Error` with a Turkish message for bad input
// (unknown task, missing landed_sha, dependency cycle...): that is a 400. Anything else, or a
// plain Error that is really a storage/runtime failure, is a 500 with a generic message (#49).
const INTERNAL_ERROR_MESSAGE =
  /SQLITE|constraint failed|no such (table|column)|syntax error|internal error|Network connection lost|Durable Object/i;

export interface ClassifiedError {
  status: number;
  body: { ok: false; code: string; error: string };
  /** true: an unexpected failure; log details server-side, never return them. */
  log: boolean;
  requestId?: string;
}

export function classifyError(err: unknown): ClassifiedError {
  const e = typeof err === "object" && err !== null ? (err as Error & Record<string, unknown>) : null;
  const name = typeof e?.name === "string" ? e.name : "";
  const message = typeof e?.message === "string" ? e.message : String(err);

  if (err instanceof HttpError) {
    return { status: err.status, body: { ok: false, code: err.code ?? "bad_request", error: err.message }, log: false };
  }
  if (err instanceof z.ZodError) {
    return {
      status: 400,
      body: { ok: false, code: "validation_error", error: say(`Geçersiz istek: ${formatZodIssues(err.issues)}`, `Invalid request: ${formatZodIssues(err.issues)}`) },
      log: false
    };
  }
  if (name === "ZodError") {
    // Thrown inside the DO: the message is the JSON issue list.
    let detail = say("alanlar şemaya uymuyor", "the fields do not match the schema");
    try {
      const issues = JSON.parse(message) as unknown;
      if (Array.isArray(issues)) detail = formatZodIssues(issues as Array<{ path?: PropertyKey[]; message?: string }>);
    } catch {
      // keep generic detail
    }
    return { status: 400, body: { ok: false, code: "validation_error", error: say(`Geçersiz istek: ${detail}`, `Invalid request: ${detail}`) }, log: false };
  }
  const unavailable = Boolean(e?.overloaded || e?.retryable);
  if (name === "Error" && !unavailable && !INTERNAL_ERROR_MESSAGE.test(message)) {
    return { status: 400, body: { ok: false, code: "bad_request", error: message.slice(0, 1000) }, log: false };
  }
  const requestId = crypto.randomUUID();
  return {
    status: unavailable ? 503 : 500,
    body: {
      ok: false,
      code: unavailable ? "unavailable" : "internal_error",
      error: unavailable
        ? say(
          `Sunucu geçici olarak meşgul; biraz sonra tekrar deneyin (istek: ${requestId}).`,
          `The server is busy for a moment; try again shortly (request: ${requestId}).`
        )
        : say(
          `Beklenmeyen sunucu hatası; ayrıntı Worker günlüğünde (istek: ${requestId}).`,
          `Unexpected server error; the details are in the Worker log (request: ${requestId}).`
        )
    },
    log: true,
    requestId
  };
}
