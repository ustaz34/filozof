// How many test workers this machine can carry right now, and cleanup that also runs on Ctrl+C.
import { say } from "@agent-brain/shared";
import os from "node:os";

const MB = 1024 * 1024;
export const DEFAULT_MEMORY_PER_WORKER_MB = 1024;

/** Memory new processes can use, container limits included (cgroup limits are invisible to os.freemem). */
export function availableMemoryBytes(): number {
  const p = process as unknown as { availableMemory?: () => number };
  const measured = typeof p.availableMemory === "function" ? p.availableMemory() : os.freemem();
  // macOS counts reclaimable cache as used, so "free" is far below what is usable there.
  return process.platform === "darwin" ? Math.max(measured, os.totalmem() / 2) : measured;
}

export interface WorkerLimits {
  memoryPerWorkerMb?: number;
  maxWorkers?: number;
}

export function computeWorkers(
  limits: WorkerLimits = {},
  machine: { availableBytes: number; cpus: number } = {
    availableBytes: availableMemoryBytes(),
    cpus: os.availableParallelism?.() ?? os.cpus().length
  }
): number {
  const perWorker = (limits.memoryPerWorkerMb ?? DEFAULT_MEMORY_PER_WORKER_MB) * MB;
  const byMemory = Math.floor((machine.availableBytes * 0.8) / perWorker);
  return Math.max(1, Math.min(byMemory, machine.cpus - 1, limits.maxWorkers ?? Infinity));
}

export const usesWorkers = (command: string): boolean => command.includes("{workers}");
export const fillWorkers = (command: string, workers: number): string => command.replaceAll("{workers}", String(workers));

type Cleanup = () => void;
const cleanups = new Set<Cleanup>();

/** Registers work that must happen even when the process is interrupted; returns the unregister. */
export function onInterrupt(fn: Cleanup): () => void {
  cleanups.add(fn);
  return () => cleanups.delete(fn);
}

/** Runs and clears every registered cleanup, newest first. One failing does not stop the others. */
export function runInterruptCleanups(): void {
  for (const fn of [...cleanups].reverse()) {
    cleanups.delete(fn);
    try {
      fn();
    } catch (err) {
      console.warn(say(
        `[trunkmates] Uyarı: temizlik yapılamadı: ${err instanceof Error ? err.message : String(err)}`,
        `[trunkmates] Warning: cleaning up failed: ${err instanceof Error ? err.message : String(err)}`
      ));
    }
  }
}

export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}
