// Live-feed helpers for Mission Control (#49): reconnect with capped exponential backoff and
// coalesce bursts of STATE_CHANGED/EVENT messages into one snapshot refresh.

/** Delay before reconnect attempt `attempt` (0-based): 1s, 2s, 4s ... capped, with ±20% jitter. */
export function backoffDelayMs(attempt, { baseMs = 1000, maxMs = 30000, random = Math.random } = {}) {
  const exp = Math.min(maxMs, baseMs * 2 ** Math.max(0, attempt));
  const jitter = exp * 0.2 * (random() * 2 - 1);
  return Math.max(baseMs / 2, Math.round(exp + jitter));
}

/**
 * Close codes after which reconnecting is pointless until the user changes something:
 * 1008 = policy violation (bad/missing token or AUTH timeout), 1003 = unsupported data.
 */
export function shouldReconnect(closeCode) {
  return closeCode !== 1008 && closeCode !== 1003;
}

/**
 * Returns `trigger()`: calls `run` once `waitMs` after the last trigger, never two runs at the
 * same time; a trigger during a run schedules exactly one more run afterwards.
 */
export function createCoalescedRunner(run, { waitMs = 400, setTimer = setTimeout, clearTimer = clearTimeout } = {}) {
  let timer = null;
  let running = false;
  let again = false;

  const fire = async () => {
    timer = null;
    if (running) {
      again = true;
      return;
    }
    running = true;
    try {
      await run();
    } catch {
      // the caller's run() reports its own errors
    } finally {
      running = false;
      if (again) {
        again = false;
        trigger();
      }
    }
  };

  function trigger() {
    if (timer !== null) clearTimer(timer);
    timer = setTimer(fire, waitMs);
  }
  return trigger;
}
