// Client side of the landing protocol: acquire -> wait in queue -> hold the token (renewing it)
// during fetch/rebase/push -> complete. Every path that gives up releases the queue entry.
//
// Worker contract (packages/worker):
//   POST /api/:projectId/landing/acquire  {session_id, task_id?, lane_id, base_sha, origin_main_sha?, changed_files, override_reason?}
//   GET  /api/:projectId/landing/:queueId
//   POST /api/:projectId/landing/renew    {queue_id, session_id}            -> {ok, expires_at} | 409 (not holder / expired)
//   POST /api/:projectId/landing/abort    {queue_id, session_id, reason?}   -> {ok}
//   POST /api/:projectId/landing/complete {queue_id, landed_sha?, status}
import { say } from "@agent-brain/shared";

import { randomUUID } from "node:crypto";
import type { AcquireLandingResult, LandingQueueEntry } from "@agent-brain/shared";
import { AgentBrainApiError } from "./client.js";
import fs from "node:fs";
import path from "node:path";
import { GitCommandError, type LandingGitHooks, fetchRebaseAndPushMain, taskOfWipBranch, tryRunGit } from "./git.js";

export interface LandingApi {
  acquireLandingToken(input: {
    session_id: string;
    task_id?: string;
    lane_id: string;
    base_sha: string;
    origin_main_sha?: string;
    changed_files: string[];
    imports?: string[] | null;
    override_reason?: string;
    attempt_id?: string;
  }): Promise<AcquireLandingResult>;
  getLandingEntry(queueId: string): Promise<{ ok: true; entry: LandingQueueEntry }>;
  checkLanding(input: { queue_id: string; base_sha: string; onto_sha: string; changed_files: string[] }): Promise<{ ok: true; reverify_required: boolean; reason?: string }>;
  renewLanding(input: { queue_id: string; session_id: string }): Promise<{ ok: boolean; expires_at: number }>;
  abortLanding(input: { queue_id: string; session_id: string; reason?: string }): Promise<{ ok: boolean }>;
  completeLanding(input: {
    queue_id: string;
    landed_sha?: string;
    status: "landed" | "aborted";
    session_id?: string;
    onto_sha?: string;
    override_reason?: string;
  }): Promise<{ entry: LandingQueueEntry; promoted_next: LandingQueueEntry | null }>;
}

/** `wip/<task>` (what `trunkmates worktree` / `handoff` create) -> `<task>`. */
export function deriveTaskIdFromBranch(branch: string | null | undefined): string | undefined {
  return branch ? taskOfWipBranch(branch) : undefined;
}

export class LandingTokenLostError extends Error {
  constructor(queueId: string, reason: string) {
    super(say(
      `İniş jetonu artık bu oturumda değil (queue=${queueId}): ${reason}. Push yapılmadı.`,
      `This session no longer holds the landing token (queue=${queueId}): ${reason}. Nothing was pushed.`
    ));
    this.name = "LandingTokenLostError";
  }
}

/** The commit HEAD was rebased onto was neither tested nor compared with this work by the server. */
export class MainMovedError extends Error {
  constructor(ontoSha: string, reason?: string) {
    super(reason ?? say(
      `main testten sonra ilerledi (${ontoSha.slice(0, 8)}) ve aradaki commit'ler bu işle kıyaslanmadı`,
      `main moved on after the test (${ontoSha.slice(0, 8)}) and the commits in between were not compared with this work`
    ));
    this.name = "MainMovedError";
  }
}

// --- Pushed, but not recorded yet ------------------------------------------------------------------

export interface PushedLanding {
  queue_id: string;
  session_id: string;
  landed_sha: string;
  onto_sha?: string;
  pushed_at: number;
}

const PENDING_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

function pendingFile(cwd: string): string | null {
  const common = tryRunGit(["rev-parse", "--path-format=absolute", "--git-common-dir"], cwd);
  return common ? path.join(common, "agent-brain-pushed.json") : null;
}

function readPending(cwd: string): PushedLanding[] {
  const file = pendingFile(cwd);
  if (!file || !fs.existsSync(file)) return [];
  try {
    const list = JSON.parse(fs.readFileSync(file, "utf8")) as PushedLanding[];
    return Array.isArray(list) ? list.filter((p) => p.queue_id && p.landed_sha && p.pushed_at > Date.now() - PENDING_MAX_AGE_MS) : [];
  } catch {
    return [];
  }
}

function writePending(cwd: string, change: (list: PushedLanding[]) => PushedLanding[]): void {
  const file = pendingFile(cwd);
  if (!file) return;
  const list = change(readPending(cwd));
  if (list.length === 0) return fs.rmSync(file, { force: true });
  const part = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(part, JSON.stringify(list));
  fs.renameSync(part, file);
}

/** Records a pushed commit. The push is a fact: a token that ran out meanwhile does not undo it. */
async function recordPushed(api: Pick<LandingApi, "completeLanding">, p: PushedLanding): Promise<void> {
  const body = { queue_id: p.queue_id, landed_sha: p.landed_sha, status: "landed" as const, session_id: p.session_id, onto_sha: p.onto_sha };
  try {
    await api.completeLanding(body);
  } catch (err) {
    // "already_landed" means: closed with another commit (the same one is answered with ok).
    if (!(err instanceof AgentBrainApiError && err.status === 409) || err.code === "already_landed") throw err;
    await api.completeLanding({ ...body, override_reason: say(
      "push yapıldı; jeton kayıttan önce doldu",
      "the push went through; the token expired before it was recorded"
    ) });
  }
}

const contains = (cwd: string, ref: string, sha: string): boolean => tryRunGit(["merge-base", "--is-ancestor", sha, ref], cwd) !== null;

/** Finishes the records of earlier landings whose push went through but whose completion did not. */
export async function flushPushedLandings(
  api: Pick<LandingApi, "completeLanding">,
  cwd: string,
  defaultBranch: string,
  log: (msg: string) => void = (m) => console.log(m)
): Promise<void> {
  const pending = readPending(cwd);
  // The run that wrote them may have died during the push, before git moved its own copy of the branch.
  if (pending.length > 0) tryRunGit(["fetch", "origin", defaultBranch], cwd);
  for (const p of pending) {
    const done = () => writePending(cwd, (l) => l.filter((x) => x.queue_id !== p.queue_id));
    if (!contains(cwd, `origin/${defaultBranch}`, p.landed_sha)) continue;
    try {
      await recordPushed(api, p);
      done();
      log(say(
        `[trunkmates] Önceki inişin eksik kaydı tamamlandı (${p.landed_sha.slice(0, 8)}).`,
        `[trunkmates] The missing record of the previous landing was completed (${p.landed_sha.slice(0, 8)}).`
      ));
    } catch (err) {
      // An answer that stays the same must not stop every later landing. A wrong key can be put right.
      if (err instanceof AgentBrainApiError && !isTransient(err) && err.status !== 401 && err.status !== 403) {
        done();
        log(say(
          `[trunkmates] Uyarı: ${p.landed_sha.slice(0, 8)} main'de ama kaydı açılamadı: ${err.message}`,
          `[trunkmates] Warning: ${p.landed_sha.slice(0, 8)} is on main but could not be recorded: ${err.message}`
        ));
      } else throw new Error(say(
        `Önceki iniş main'de (${p.landed_sha.slice(0, 8)}) ama sunucuya hâlâ kaydedilemiyor: ${err instanceof Error ? err.message : String(err)}`,
        `The previous landing is on main (${p.landed_sha.slice(0, 8)}) but still cannot be recorded on the server: ${err instanceof Error ? err.message : String(err)}`
      ));
    }
  }
}

/** The brain did not answer, or not with a decision: the same request may get one a moment later. */
export function isTransient(err: unknown): boolean {
  return !(err instanceof AgentBrainApiError) || err.status === null || err.status >= 500 || err.status === 429 || err.status === 408;
}

/** Repeats a request that is safe to repeat; about 45 s in all, less than a token lives. */
export async function persistently<T>(request: () => Promise<T>, sleep: (ms: number) => Promise<void> = defaultSleep, giveUp: () => boolean = () => false): Promise<T> {
  for (let i = 0; ; i++) {
    try {
      return await request();
    } catch (err) {
      if (!isTransient(err) || i >= 6 || giveUp()) throw err;
      await sleep(Math.min(1000 * 2 ** i, 10_000));
    }
  }
}

/**
 * Renews the landing token every `intervalMs` while git works, and re-checks it right before push.
 * A refusal (409, 404) marks the token as lost; ensureValid() then throws. A renewal that got no answer
 * is tried again: the token is still ours until its time is up.
 */
export class LandingTokenKeeper {
  private timer: ReturnType<typeof setInterval> | null = null;
  private lostReason: string | null = null;
  private failure: string | null = null;
  private inFlight: Promise<void> | null = null;
  /** By this machine's clock, counted from before the last renewal that worked was sent. */
  private aliveUntil: number;
  public renewCount = 0;
  public expiresAt: number | null = null;

  constructor(
    private readonly api: Pick<LandingApi, "renewLanding">,
    private readonly queueId: string,
    private readonly sessionId: string,
    private readonly intervalMs: number,
    private readonly ttlMs: number,
    private readonly sleep: (ms: number) => Promise<void> = defaultSleep
  ) {
    this.aliveUntil = Date.now() + ttlMs;
  }

  private renewOnce(): Promise<void> {
    if (this.inFlight) return this.inFlight;
    this.inFlight = (async () => {
      const sent = Date.now();
      try {
        const res = await this.api.renewLanding({ queue_id: this.queueId, session_id: this.sessionId });
        this.renewCount++;
        if (!res.ok) {
          this.lostReason = say("sunucu yenilemeyi reddetti (ok=false)", "the server refused to renew it (ok=false)");
        } else {
          this.expiresAt = res.expires_at;
          this.aliveUntil = sent + this.ttlMs;
          this.failure = null;
        }
      } catch (err) {
        const text = say(
          `yenileme başarısız: ${err instanceof Error ? err.message : String(err)}`,
          `renewing failed: ${err instanceof Error ? err.message : String(err)}`
        );
        if (err instanceof AgentBrainApiError && err.status === 409) this.lostReason = say(
          "jeton süresi dolmuş ya da başka oturuma geçmiş (409)",
          "the token expired or went to another session (409)"
        );
        else if (!isTransient(err) || Date.now() >= this.aliveUntil) this.lostReason = text;
        else this.failure = text;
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
    for (let i = 0; !this.lostReason; i++) {
      await this.renewOnce();
      if (this.lostReason || !this.failure) break;
      if (i >= 6) this.lostReason = this.failure;
      else await this.sleep(Math.min(1000 * 2 ** i, 10_000));
    }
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
  /** Files the changed ones import; null when this cannot be known. */
  imports?: string[] | null;
  overrideReason?: string;
  /** The commit `changedFiles` and the tests are about; a different HEAD is refused. */
  expectedHead?: string;
  /** Token TTL in seconds (config.landingTokenTtlSeconds); renew every third of it. */
  tokenTtlSeconds: number;
  pollMs?: number;
  maxWaitMs?: number;
  log?: (msg: string) => void;
  sleep?: (ms: number) => Promise<void>;
  /** Replaces fetch+rebase+push of the current branch (publish-skeleton pushes an isolated commit). */
  push?: (hooks: LandingGitHooks) => Promise<{ landedSha: string }>;
  /**
   * Tests the rebased tree while the token is held, so nothing can land in between. For work that keeps
   * losing the race: everybody else waits for the length of this test.
   */
  verifyWhileHolding?: (ontoSha: string) => Promise<void>;
  /** Registered so a Ctrl+C can release the queue entry. */
  onQueueEntry?: (release: ((reason: string) => Promise<void>) | null) => void;
}

/** Longer than a lane test held under the token usually takes; waiting costs one small request per poll. */
export const DEFAULT_WAIT_MS = 30 * 60_000;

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
  const maxWaitMs = input.maxWaitMs ?? DEFAULT_WAIT_MS;

  // Names this run: a repeated request gets the same entry, another run of this session its own.
  const attemptId = randomUUID();
  const acquire = () =>
    persistently(
      () =>
        input.api.acquireLandingToken({
          attempt_id: attemptId,
          session_id: input.sessionId,
          task_id: input.taskId,
          lane_id: input.laneId,
          base_sha: input.baseSha,
          origin_main_sha: input.originMainSha,
          changed_files: input.changedFiles,
          imports: input.imports,
          override_reason: input.overrideReason
        }),
      sleep
    );
  let ticket = await acquire();

  let released = false;
  let pushed = false;
  const release = async (reason: string) => {
    if (released || pushed) return;
    released = true;
    try {
      await input.api.abortLanding({ queue_id: ticket.queue_id, session_id: input.sessionId, reason });
      log(say(
        `[trunkmates] İniş kuyruğu kaydı bırakıldı (${ticket.queue_id}): ${reason}`,
        `[trunkmates] The landing queue entry was dropped (${ticket.queue_id}): ${reason}`
      ));
    } catch (err) {
      log(
        say(
          `[trunkmates] Uyarı: kuyruk kaydı bırakılamadı (${ticket.queue_id}): ${err instanceof Error ? err.message : String(err)}`,
          `[trunkmates] Warning: the queue entry could not be dropped (${ticket.queue_id}): ${err instanceof Error ? err.message : String(err)}`
        )
      );
    }
  };
  input.onQueueEntry?.(release);

  let keeper: LandingTokenKeeper | null = null;
  let record: PushedLanding | null = null;
  try {
    const waitStarted = Date.now();
    while (ticket.status === "waiting" && Date.now() - waitStarted < maxWaitMs) {
      log(say(`[trunkmates] İniş kuyruğunda bekleniyor (${ticket.queue_id})...`, `[trunkmates] Waiting in the landing queue (${ticket.queue_id})...`));
      await sleep(pollMs);
      const polled = await persistently(() => input.api.getLandingEntry(ticket.queue_id), sleep);
      ticket = {
        ...ticket,
        status: polled.entry.status,
        // The reason in the ticket is the one for waiting.
        ...(polled.entry.status === "reverify_required" ? { reason: say(
          "beklerken main'e inen bir iş bu işle kesişiyor",
          "something that landed on main while waiting overlaps with this work"
        ) } : {}),
        token_expires_at: polled.entry.token_expires_at,
        reverify_required: polled.entry.status === "reverify_required"
      };
      // Our place ran out while the brain could not be reached: queue again, the tests are still good.
      if (ticket.status === "aborted") ticket = await acquire();
    }

    if (ticket.status === "waiting") {
      throw new Error(
        say(
          `İniş kuyruğunda ${Math.round(maxWaitMs / 1000)} sn beklendi, sıra gelmedi; kayıt bırakılıyor (--wait-seconds ile süreyi uzatın).`,
          `Waited ${Math.round(maxWaitMs / 1000)} s in the landing queue and the turn did not come; the entry is being dropped (--wait-seconds waits longer).`
        )
      );
    }

    if (ticket.status === "waiting_dependency") {
      const missingText = (ticket.missing ?? []).map((m) => `${m.kind}:${m.id} (${m.current_status})`).join(", ");
      throw new Error(
        say(
          `Bağımlılık kapısı nedeniyle iniş durduruldu (status=waiting_dependency). Henüz main'e inmemiş bağımlılıklar: ${missingText || ticket.reason || "bilinmiyor"}`,
          `The dependency gate stopped the landing (status=waiting_dependency). Dependencies that have not landed on main: ${missingText || ticket.reason || "unknown"}`
        )
      );
    }

    if (ticket.reverify_required || ticket.status === "reverify_required") {
      await release(say("yeniden doğrulama gerekiyor", "verification is needed again"));
      return { kind: "reverify", reason: ticket.reason ?? say("main güncellendi", "main moved on") };
    }

    if (ticket.status !== "token_granted") {
      throw new Error(say(
        `Landing Token alınamadı (status=${ticket.status}): ${ticket.reason ?? ""}`,
        `No landing token (status=${ticket.status}): ${ticket.reason ?? ""}`
      ));
    }

    const intervalMs = Math.max(2_000, Math.floor((input.tokenTtlSeconds * 1000) / 3));
    keeper = new LandingTokenKeeper(input.api, ticket.queue_id, input.sessionId, intervalMs, input.tokenTtlSeconds * 1000, sleep);
    keeper.start();
    const activeKeeper = keeper;
    const queueId = ticket.queue_id;
    const hooks: LandingGitHooks = {
      expectedHead: input.expectedHead,
      allowRemoved: Boolean(input.overrideReason),
      beforePush: async (onto, landingSha) => {
        if (input.verifyWhileHolding) {
          await input.verifyWhileHolding(onto);
        } else if (onto !== input.baseSha) {
          // The rebased tree holds commits the tests did not see. The server says whether each of them is
          // a landing it recorded and none of them touches this work.
          let verdict: { reverify_required: boolean; reason?: string };
          try {
            verdict = await persistently(() => input.api.checkLanding({ queue_id: queueId, base_sha: input.baseSha, onto_sha: onto, changed_files: input.changedFiles }), sleep);
          } catch (err) {
            // A worker without this route cannot tell: not measured is not green.
            if (!(err instanceof AgentBrainApiError && err.status === 404)) throw err;
            throw new MainMovedError(onto);
          }
          if (verdict.reverify_required) throw new MainMovedError(onto, verdict.reason);
        }
        await activeKeeper.ensureValid();
        // Written before the push: a run killed right after it leaves no other trace that main moved.
        const intent: PushedLanding = { queue_id: queueId, session_id: input.sessionId, landed_sha: landingSha, onto_sha: onto, pushed_at: Date.now() };
        record = intent;
        writePending(input.cwd, (l) => [...l.filter((x) => x.queue_id !== queueId), intent]);
      }
    };
    const { landedSha } = input.push
      ? await input.push(hooks)
      : await fetchRebaseAndPushMain(input.defaultBranch, input.cwd, hooks);
    pushed = true;
    keeper.stop();
    const landed: PushedLanding = record ?? { queue_id: queueId, session_id: input.sessionId, landed_sha: landedSha, pushed_at: Date.now() };
    // A run that died before its push left a note as well. Its commit came to main just now, with this landing.
    const onto = landed.onto_sha;
    if (onto) writePending(input.cwd, (l) => l.filter((x) => x.queue_id === queueId || contains(input.cwd, onto, x.landed_sha) || !contains(input.cwd, landedSha, x.landed_sha)));

    // The commit is on main now. Never mark this entry aborted; retry the completion a few times.
    let lastErr: unknown = null;
    for (let i = 0; i < 3; i++) {
      try {
        await recordPushed(input.api, landed);
        writePending(input.cwd, (l) => l.filter((x) => x.queue_id !== queueId));
        lastErr = null;
        break;
      } catch (err) {
        lastErr = err;
        await sleep(1000 * (i + 1));
      }
    }
    if (lastErr) {
      throw new Error(
        say(
          `Push yapıldı (${landedSha}) ama sunucuya 'landed' bildirilemedi: ${lastErr instanceof Error ? lastErr.message : String(lastErr)}. Yeniden push gerekmez; 'trunkmates land' bir sonraki çalıştırmada yalnız kaydı tamamlar.`,
          `The push went through (${landedSha}) but the server could not be told 'landed': ${lastErr instanceof Error ? lastErr.message : String(lastErr)}. No need to push again; the next 'trunkmates land' only completes the record.`
        )
      );
    }
    return { kind: "landed", landedSha, queueId: ticket.queue_id };
  } catch (err) {
    const tried = record as PushedLanding | null;
    if (tried && !pushed) {
      // The connection may drop after the server took the push: main decides, not git's exit code.
      const fetched = tryRunGit(["fetch", "origin", input.defaultBranch], input.cwd) !== null;
      const onMain = contains(input.cwd, `origin/${input.defaultBranch}`, tried.landed_sha);
      if (onMain || !fetched) {
        pushed = true; // the entry stays; the next run records it, or drops the note
        throw new Error(
          say(
            `Push hata verdi ama ${onMain ? `commit main'de (${tried.landed_sha.slice(0, 8)})` : "main'e bakılamadığı için sonucu bilinmiyor"}. 'trunkmates land' bir sonraki çalıştırmada kaydı tamamlar. Git: ${err instanceof Error ? err.message : String(err)}`,
            `The push reported an error, but ${onMain ? `the commit is on main (${tried.landed_sha.slice(0, 8)})` : "main could not be read, so the outcome is unknown"}. The next 'trunkmates land' completes the record. Git: ${err instanceof Error ? err.message : String(err)}`
          )
        );
      }
      writePending(input.cwd, (l) => l.filter((x) => x.queue_id !== tried.queue_id));
    }
    await release(err instanceof Error ? err.message.split("\n")[0]!.slice(0, 200) : say("hata", "error"));
    if (err instanceof MainMovedError) return { kind: "reverify", reason: err.message };
    // Somebody pushed between our fetch and our push, or while our push hook ran: then the server finds its
    // branch moved. Every other "[remote rejected]" is a rule, not a race.
    if (!input.push && err instanceof GitCommandError && /\[rejected\]|\[remote rejected\].*(incorrect old value|cannot lock ref|failed to update ref)/.test(err.stderr)) {
      return { kind: "reverify", reason: say("push sırasında main'e başka commit girdi", "another commit got onto main during the push") };
    }
    throw err;
  } finally {
    keeper?.stop();
    input.onQueueEntry?.(null);
  }
}
