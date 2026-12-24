/**
 * Operator-tunable coordination settings, read from Worker vars/secrets (wrangler `vars`).
 * Every value has a safe default and is clamped, so a typo can never disable a safeguard.
 */
export function envNumber(
  env: Record<string, unknown>,
  name: string,
  fallback: number,
  min: number,
  max: number
): number {
  const raw = env[name];
  const parsed = typeof raw === "number" ? raw : typeof raw === "string" ? Number(raw.trim()) : NaN;
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

const SECOND = 1000;

/** Landing queue liveness (#20/#21). */
export function landingWaitLeaseMs(env: Record<string, unknown>): number {
  // A waiting entry dies this long after its last poll/renew. The CLI polls every ~1.5 s.
  return envNumber(env, "LANDING_WAIT_LEASE_SECONDS", 30, 10, 600) * SECOND;
}

export function landingPromoteFreshnessMs(env: Record<string, unknown>): number {
  // Only entries seen this recently are handed a token, so a token is never given to a
  // client that already gave up but whose lease has not run out yet.
  return envNumber(env, "LANDING_PROMOTE_FRESHNESS_SECONDS", 15, 5, 300) * SECOND;
}

/** Wake delivery (#29). */
export function wakeCooldownMs(env: Record<string, unknown>): number {
  return envNumber(env, "WAKE_COOLDOWN_SECONDS", 30, 0, 3600) * SECOND;
}

export function wakeMaxAttempts(env: Record<string, unknown>): number {
  return envNumber(env, "WAKE_MAX_ATTEMPTS", 8, 1, 50);
}

/**
 * Idle-session waker, first poll of a session only: messages created within this long BEFORE the
 * waker started still count (the turn that just ended may have been asked something after its
 * last tool step); anything older is backlog the waker ignores (hooks still deliver it).
 */
export function wakeBacklogGraceMs(env: Record<string, unknown>): number {
  return envNumber(env, "WAKE_BACKLOG_GRACE_SECONDS", 120, 0, 3600) * SECOND;
}
