/** In-memory metrics for the coordinator: counters, latency histograms, rolling error rate. */

const BUCKETS_MS = [50, 100, 250, 500, 1000, 2500, 5000, 10_000, 30_000, 60_000, 120_000];

export class Histogram {
  private counts = new Array<number>(BUCKETS_MS.length + 1).fill(0);
  private ring: number[] = [];
  sum = 0; count = 0;
  constructor(private ringSize = 1000) {}
  observe(ms: number): void {
    if (!isFinite(ms) || ms < 0) return;
    this.sum += ms; this.count++;
    let i = BUCKETS_MS.findIndex((b) => ms <= b); if (i < 0) i = BUCKETS_MS.length;
    this.counts[i]++;
    this.ring.push(ms); if (this.ring.length > this.ringSize) this.ring.shift();
  }
  /** The newest n samples, as far back as the ring goes. */
  latest(n: number): number[] { return n > 0 ? this.ring.slice(-n) : []; }
  /** Quantile over the most recent samples (nearest-rank). Returns null with no samples. */
  quantile(q: number): number | null {
    if (!this.ring.length) return null;
    const s = [...this.ring].sort((a, b) => a - b);
    return s[Math.min(s.length - 1, Math.max(0, Math.ceil(q * s.length) - 1))];
  }
  summary() {
    const r = (v: number | null) => (v === null ? null : Math.round(v));
    return { count: this.count, avg: this.count ? Math.round(this.sum / this.count) : null, p50: r(this.quantile(0.5)), p95: r(this.quantile(0.95)), p99: r(this.quantile(0.99)) };
  }
  /** Cumulative buckets in Prometheus style. */
  buckets(): { le: string; count: number }[] {
    let acc = 0;
    return [...BUCKETS_MS.map((b, i) => ({ le: String(b / 1000), count: (acc += this.counts[i]) })), { le: "+Inf", count: this.count }];
  }
}

/** Errors the service is responsible for (as opposed to bad input or rate limiting). */
export const SERVICE_ERROR_CODES: ReadonlySet<string> = new Set(["worker_error", "timeout", "worker_lost", "no_workers", "busy"]);

/** What a room measured since its last report, so the directory can add it to the site-wide totals. */
export interface MetricsDelta { counters: Record<string, number>; errors: Record<string, number>; completed: number; queueWait: number[]; ttft: number[]; e2e: number[] }
const emptyDelta = (): MetricsDelta => ({ counters: {}, errors: {}, completed: 0, queueWait: [], ttft: [], e2e: [] });

export class Metrics {
  readonly startedAt: number;
  counters: Record<string, number> = {};
  errorsByCode: Record<string, number> = {};
  queueWait = new Histogram(); ttft = new Histogram(); e2e = new Histogram();
  /** per-10s buckets of [ok, serviceError] for the rolling window */
  private win = new Map<number, [number, number]>();
  constructor(private now: () => number = Date.now, private windowMs = 300_000, private bucketMs = 10_000) { this.startedAt = now(); }

  inc(name: string, by = 1): void { this.counters[name] = (this.counters[name] ?? 0) + by; }
  private bucket(): [number, number] {
    const t = this.now(), k = Math.floor(t / this.bucketMs);
    let b = this.win.get(k); if (!b) { b = [0, 0]; this.win.set(k, b); }
    for (const old of this.win.keys()) if (old * this.bucketMs < t - this.windowMs) this.win.delete(old);
    return b;
  }
  recordSuccess(): void { this.inc("chat_completed"); this.bucket()[0]++; }
  recordError(code: string): void {
    this.errorsByCode[code] = (this.errorsByCode[code] ?? 0) + 1;
    if (SERVICE_ERROR_CODES.has(code)) { this.inc("chat_service_errors"); this.bucket()[1]++; } else this.inc("chat_client_errors");
  }
  /** Everything recorded since the last call. */
  drain(): MetricsDelta {
    const d = emptyDelta(), was = this.sent;
    // Success and error counters are rebuilt by recordSuccess and recordError in merge().
    for (const [k, v] of Object.entries(this.counters)) if (!["chat_completed", "chat_service_errors", "chat_client_errors"].includes(k) && v > (was.counters[k] ?? 0)) d.counters[k] = v - (was.counters[k] ?? 0);
    for (const [k, v] of Object.entries(this.errorsByCode)) if (v > (was.errors[k] ?? 0)) d.errors[k] = v - (was.errors[k] ?? 0);
    d.completed = (this.counters.chat_completed ?? 0) - was.completed;
    for (const h of ["queueWait", "ttft", "e2e"] as const) d[h] = this[h].latest(this[h].count - was[h]);
    this.sent = { counters: { ...this.counters }, errors: { ...this.errorsByCode }, completed: this.counters.chat_completed ?? 0, queueWait: this.queueWait.count, ttft: this.ttft.count, e2e: this.e2e.count };
    return d;
  }
  private sent = { counters: {} as Record<string, number>, errors: {} as Record<string, number>, completed: 0, queueWait: 0, ttft: 0, e2e: 0 };
  merge(d: MetricsDelta): void {
    for (const [k, v] of Object.entries(d.counters)) this.inc(k, v);
    for (const [k, v] of Object.entries(d.errors)) for (let i = 0; i < v; i++) this.recordError(k);
    for (let i = 0; i < d.completed; i++) this.recordSuccess();
    for (const h of ["queueWait", "ttft", "e2e"] as const) for (const ms of d[h]) this[h].observe(ms);
  }
  /** Service-side error rate over the rolling window, or null when there was no traffic. */
  windowStats() {
    this.bucket();
    let ok = 0, err = 0; for (const [o, e] of this.win.values()) { ok += o; err += e; }
    return { windowSeconds: this.windowMs / 1000, ok, errors: err, errorRate: ok + err ? err / (ok + err) : null };
  }
}

/** The request, error and latency part of a status snapshot. */
export function summarize(m: Metrics) {
  const c = m.counters;
  return {
    requests: { total: c.chat_requests ?? 0, completed: c.chat_completed ?? 0, serviceErrors: c.chat_service_errors ?? 0, clientErrors: c.chat_client_errors ?? 0, failovers: c.failovers ?? 0, cancelled: c.chat_cancelled ?? 0 },
    errorsByCode: { ...m.errorsByCode },
    window: m.windowStats(),
    latencyMs: { queueWait: m.queueWait.summary(), timeToFirstToken: m.ttft.summary(), request: m.e2e.summary() },
  };
}

/** Render Prometheus text exposition format. */
export function toPrometheus(m: Metrics, gauges: Record<string, number>): string {
  const L: string[] = [];
  for (const [k, v] of Object.entries(gauges)) { L.push(`# TYPE gpushare_${k} gauge`, `gpushare_${k} ${v}`); }
  for (const [k, v] of Object.entries(m.counters)) { L.push(`# TYPE gpushare_${k}_total counter`, `gpushare_${k}_total ${v}`); }
  L.push("# TYPE gpushare_errors_total counter");
  for (const [c, v] of Object.entries(m.errorsByCode)) L.push(`gpushare_errors_total{code="${c}"} ${v}`);
  for (const [name, h] of [["queue_wait", m.queueWait], ["ttft", m.ttft], ["request", m.e2e]] as const) {
    L.push(`# TYPE gpushare_${name}_seconds histogram`);
    for (const b of h.buckets()) L.push(`gpushare_${name}_seconds_bucket{le="${b.le}"} ${b.count}`);
    L.push(`gpushare_${name}_seconds_sum ${h.sum / 1000}`, `gpushare_${name}_seconds_count ${h.count}`);
  }
  return L.join("\n") + "\n";
}
