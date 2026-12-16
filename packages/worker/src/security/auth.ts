const encoder = new TextEncoder();

/**
 * Timing-safe token verification using SHA-256 digests and Web Crypto subtle.timingSafeEqual
 * so token length and byte values do not leak timing information.
 */
export async function timingSafeTokenEquals(
  provided: string | null | undefined,
  expected: string | null | undefined
): Promise<boolean> {
  if (!provided || !expected) {
    return false;
  }
  const [hashA, hashB] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(provided)),
    crypto.subtle.digest("SHA-256", encoder.encode(expected))
  ]);

  const subtle = crypto.subtle as SubtleCrypto & {
    timingSafeEqual?: (a: ArrayBuffer, b: ArrayBuffer) => boolean;
  };
  if (typeof subtle.timingSafeEqual === "function") {
    return subtle.timingSafeEqual(hashA, hashB);
  }

  const viewA = new Uint8Array(hashA);
  const viewB = new Uint8Array(hashB);
  let diff = 0;
  for (let i = 0; i < viewA.length; i++) {
    diff |= (viewA[i] ?? 0) ^ (viewB[i] ?? 0);
  }
  return diff === 0;
}

export function extractBearerToken(request: Request): string | null {
  const authHeader = request.headers.get("Authorization");
  if (authHeader && /^Bearer\s+/i.test(authHeader)) {
    return authHeader.replace(/^Bearer\s+/i, "").trim();
  }
  return null;
}

export async function verifyBrainApiKey(
  request: Request,
  expectedApiKey: string | undefined
): Promise<boolean> {
  if (!expectedApiKey) {
    return false;
  }
  const token = extractBearerToken(request);
  return timingSafeTokenEquals(token, expectedApiKey);
}

export async function verifyDashboardAuth(
  request: Request,
  dashboardToken: string | undefined,
  brainApiKey: string | undefined
): Promise<boolean> {
  // Never read tokens from URL query parameters so secrets cannot leak into Workers Logs / Traces.
  const token =
    extractBearerToken(request) ??
    request.headers.get("X-Dashboard-Token");

  return verifyDashboardTokenValue(token, dashboardToken, brainApiKey);
}

export async function verifyDashboardTokenValue(
  token: string | null | undefined,
  dashboardToken: string | undefined,
  brainApiKey: string | undefined
): Promise<boolean> {
  if (!token) {
    return false;
  }
  if (dashboardToken && (await timingSafeTokenEquals(token, dashboardToken))) {
    return true;
  }
  if (brainApiKey && (await timingSafeTokenEquals(token, brainApiKey))) {
    return true;
  }
  return false;
}
