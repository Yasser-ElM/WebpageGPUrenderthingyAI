export interface WorkerInfo {
  id: string;
  model: string;
  inflight: number;
  maxConcurrent: number;
  /** EWMA of time-to-first-token in ms (lower is faster) */
  latencyMs: number;
  lastSeen: number;
}

export const HEARTBEAT_TIMEOUT_MS = 15_000;

/** Score = expected wait. Fewer in-flight jobs and lower latency win. */
export function score(w: WorkerInfo): number {
  return (w.inflight + 1) * w.latencyMs;
}

export function isHealthy(w: WorkerInfo, now: number): boolean {
  return now - w.lastSeen <= HEARTBEAT_TIMEOUT_MS;
}

/** Pick the healthiest, least-loaded worker for a model. Returns undefined if none is free. */
export function pickWorker<T extends WorkerInfo>(workers: Iterable<T>, model: string, now = Date.now(), exclude?: ReadonlySet<string>): T | undefined {
  let best: T | undefined;
  for (const w of workers) {
    if (w.model !== model) continue;
    if (exclude?.has(w.id)) continue; // a worker that already failed this job
    if (!isHealthy(w, now)) continue;
    if (w.inflight >= w.maxConcurrent) continue;
    if (!best || score(w) < score(best)) best = w;
  }
  return best;
}

export function updateLatency(w: WorkerInfo, sampleMs: number, alpha = 0.3): void {
  w.latencyMs = alpha * sampleMs + (1 - alpha) * w.latencyMs;
}
