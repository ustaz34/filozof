// Client side of the landing protocol: acquire -> wait in queue -> hold the token (renewing it)
// during fetch/rebase/push -> complete. Every path that gives up releases the queue entry.
//
// Worker contract (packages/worker):
//   POST /api/:projectId/landing/acquire  {session_id, task_id?, lane_id, base_sha, origin_main_sha?, changed_files, override_reason?}
//   GET  /api/:projectId/landing/:queueId
//   POST /api/:projectId/landing/renew    {queue_id, session_id}            -> {ok, expires_at} | 409 (not holder / expired)
//   POST /api/:projectId/landing/abort    {queue_id, session_id, reason?}   -> {ok}
//   POST /api/:projectId/landing/complete {queue_id, landed_sha?, status}

import type { AcquireLandingResult, LandingQueueEntry } from "@agent-brain/shared";
import { AgentBrainApiError } from "./client.js";
import { type LandingGitHooks, fetchRebaseAndPushMain } from "./git.js";

export interface LandingApi {
  acquireLandingToken(input: {
    session_id: string;
    task_id?: string;
    lane_id: string;
    base_sha: string;
    origin_main_sha?: string;
    changed_files: string[];
    override_reason?: string;
  }): Promise<AcquireLandingResult>;
  getLandingEntry(queueId: string): Promise<{ ok: true; entry: LandingQueueEntry }>;
  renewLanding(input: { queue_id: string; session_id: string }): Promise<{ ok: boolean; expires_at: number }>;
  abortLanding(input: { queue_id: string; session_id: string; reason?: string }): Promise<{ ok: boolean }>;
  completeLanding(input: {
    queue_id: string;
    landed_sha?: string;
    status: "landed" | "aborted";
  }): Promise<{ entry: LandingQueueEntry; promoted_next: LandingQueueEntry | null }>;
}

/** `wip/<task>` (what `agent-brain worktree` / `handoff` create) -> `<task>`. */
export function deriveTaskIdFromBranch(branch: string | null | undefined): string | undefined {
  if (!branch) return undefined;
  const m = /^wip\/(.+)$/.exec(branch.trim());
  return m && m[1] ? m[1] : undefined;
}

export class LandingTokenLostError extends Error {
  constructor(queueId: string, reason: string) {
    super(`İniş jetonu artık bu oturumda değil (queue=${queueId}): ${reason}. Push yapılmadı.`);
    this.name = "LandingTokenLostError";
  }
}

/**
 * Renews the landing token every `intervalMs` while git works, and re-checks it right before push.
 * A 409 (or any failed renew) marks the token as lost; ensureValid() then throws.
 */
export class LandingTokenKeeper {
  private timer: ReturnType<typeof setInterval> | null = null;
  private lostReason: string | null = null;
  private inFlight: Promise<void> | null = null;
  public renewCount = 0;
  public expiresAt: number | null = null;

  constructor(
    private readonly api: Pick<LandingApi, "renewLanding">,
    private readonly queueId: string,
    private readonly sessionId: string,
    private readonly intervalMs: number
  ) {}

  private renewOnce(): Promise<void> {
    if (this.inFlight) return this.inFlight;
    this.inFlight = (async () => {
      try {
        const res = await this.api.renewLanding({ queue_id: this.queueId, session_id: this.sessionId });
        this.renewCount++;
        if (!res.ok) {
          this.lostReason = "sunucu yenilemeyi reddetti (ok=false)";
        } else {
          this.expiresAt = res.expires_at;
        }
      } catch (err) {
        this.lostReason =
          err instanceof AgentBrainApiError && err.status === 409
            ? "jeton süresi dolmuş ya da başka oturuma geçmiş (409)"
            : `yenileme başarısız: ${err instanceof Error ? err.message : String(err)}`;
      } finally {
        this.inFlight = null;
      }
    })();
    return this.inFlight;
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.renewOnce();
    }, this.intervalMs);
  }

  /** Renews now and throws LandingTokenLostError if the token is (or was) lost. Call right before push. */
  async ensureValid(): Promise<void> {
    if (this.inFlight) await this.inFlight;
    if (!this.lostReason) await this.renewOnce();
    if (this.lostReason) throw new LandingTokenLostError(this.queueId, this.lostReason);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}

export type LandingAttemptResult =
  | { kind: "landed"; landedSha: string; queueId: string }
  | { kind: "reverify"; reason: string }
  | { kind: "dry-run" };

export interface LandingAttemptInput {
  api: LandingApi;
  cwd: string;
  defaultBranch: string;
  sessionId: string;
  taskId?: string;
  laneId: string;
  baseSha: string;
  originMainSha?: string;
  changedFiles: string[];
  overrideReason?: string;
  /** Token TTL in seconds (config.landingTokenTtlSeconds); renew every third of it. */
  tokenTtlSeconds: number;
  pollMs?: number;
  maxWaitMs?: number;
  log?: (msg: string) => void;
  sleep?: (ms: number) => Promise<void>;
  /** Replaces fetch+rebase+push of the current branch (publish-skeleton pushes an isolated commit). */
  push?: (hooks: LandingGitHooks) => Promise<{ landedSha: string }>;
  /** Registered so a Ctrl+C can release the queue entry. */
  onQueueEntry?: (release: ((reason: string) => Promise<void>) | null) => void;
}

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * One landing attempt. Guarantees: a queue entry we stop waiting for, or fail to land with, is
 * aborted (finally); the token is renewed during git work and verified right before push; a
 * pushed commit is never reported as aborted.
 */
export async function attemptLanding(input: LandingAttemptInput): Promise<LandingAttemptResult> {
  const log = input.log ?? ((m: string) => console.log(m));
  const sleep = input.sleep ?? defaultSleep;
  const pollMs = input.pollMs ?? 1500;
  const maxWaitMs = input.maxWaitMs ?? 5 * 60_000;

  let ticket = await input.api.acquireLandingToken({
    session_id: input.sessionId,
    task_id: input.taskId,
    lane_id: input.laneId,
    base_sha: input.baseSha,
    origin_main_sha: input.originMainSha,
    changed_files: input.changedFiles,
    override_reason: input.overrideReason
  });

  let released = false;
  let pushed = false;
  const release = async (reason: string) => {
    if (released || pushed) return;
    released = true;
    try {
      await input.api.abortLanding({ queue_id: ticket.queue_id, session_id: input.sessionId, reason });
      log(`[agent-brain] İniş kuyruğu kaydı bırakıldı (${ticket.queue_id}): ${reason}`);
    } catch (err) {
      log(
        `[agent-brain] Uyarı: kuyruk kaydı bırakılamadı (${ticket.queue_id}): ${err instanceof Error ? err.message : String(err)}`
      );
    }
  };
  input.onQueueEntry?.(release);

  let keeper: LandingTokenKeeper | null = null;
  try {
    const waitStarted = Date.now();
    while (ticket.status === "waiting" && Date.now() - waitStarted < maxWaitMs) {
      log(`[agent-brain] İniş kuyruğunda bekleniyor (${ticket.queue_id})...`);
      await sleep(pollMs);
      const polled = await input.api.getLandingEntry(ticket.queue_id);
      ticket = {
        ...ticket,
        status: polled.entry.status,
        token_expires_at: polled.entry.token_expires_at,
        reverify_required: polled.entry.status === "reverify_required"
      };
    }

    if (ticket.status === "waiting") {
      throw new Error(
        `İniş kuyruğunda ${Math.round(maxWaitMs / 1000)} sn beklendi, sıra gelmedi; kayıt bırakılıyor (--wait-seconds ile süreyi uzatın).`
      );
    }

    if (ticket.status === "waiting_dependency") {
      const missingText = (ticket.missing ?? []).map((m) => `${m.kind}:${m.id} (${m.current_status})`).join(", ");
      throw new Error(
        `Bağımlılık kapısı nedeniyle iniş durduruldu (status=waiting_dependency). Henüz main'e inmemiş bağımlılıklar: ${missingText || ticket.reason || "bilinmiyor"}`
      );
    }

    if (ticket.reverify_required || ticket.status === "reverify_required") {
      await release("yeniden doğrulama gerekiyor");
      return { kind: "reverify", reason: ticket.reason ?? "main güncellendi" };
    }

    if (ticket.status !== "token_granted") {
      throw new Error(`Landing Token alınamadı (status=${ticket.status}): ${ticket.reason ?? ""}`);
    }

    const intervalMs = Math.max(2_000, Math.floor((input.tokenTtlSeconds * 1000) / 3));
    keeper = new LandingTokenKeeper(input.api, ticket.queue_id, input.sessionId, intervalMs);
    keeper.start();
    const activeKeeper = keeper;
    const hooks: LandingGitHooks = {
      beforePush: async () => {
        await activeKeeper.ensureValid();
      }
    };
    const { landedSha } = input.push
      ? await input.push(hooks)
      : await fetchRebaseAndPushMain(input.defaultBranch, input.cwd, hooks);
    pushed = true;
    keeper.stop();

    // The commit is on main now. Never mark this entry aborted; retry the completion a few times.
    let lastErr: unknown = null;
    for (let i = 0; i < 3; i++) {
      try {
        await input.api.completeLanding({ queue_id: ticket.queue_id, landed_sha: landedSha, status: "landed" });
        lastErr = null;
        break;
      } catch (err) {
        lastErr = err;
        await sleep(1000 * (i + 1));
      }
    }
    if (lastErr) {
      throw new Error(
        `Push yapıldı (${landedSha}) ama sunucuya 'landed' bildirilemedi: ${lastErr instanceof Error ? lastErr.message : String(lastErr)}`
      );
    }
    return { kind: "landed", landedSha, queueId: ticket.queue_id };
  } catch (err) {
    await release(err instanceof Error ? err.message.split("\n")[0]!.slice(0, 200) : "hata");
    throw err;
  } finally {
    keeper?.stop();
    input.onQueueEntry?.(null);
  }
}
