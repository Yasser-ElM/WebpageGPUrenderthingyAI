// Generated from shared/ by `npm run build`. Do not edit.

// shared/balancer.ts
var HEARTBEAT_TIMEOUT_MS = 15e3;
function score(w) {
  return (w.inflight + 1) * w.latencyMs;
}
function isHealthy(w, now) {
  return now - w.lastSeen <= HEARTBEAT_TIMEOUT_MS;
}
function pickWorker(workers, model, now = Date.now(), exclude) {
  let best;
  for (const w of workers) {
    if (w.model !== model) continue;
    if (exclude?.has(w.id)) continue;
    if (!isHealthy(w, now)) continue;
    if (w.inflight >= w.maxConcurrent) continue;
    if (!best || score(w) < score(best)) best = w;
  }
  return best;
}
function updateLatency(w, sampleMs, alpha = 0.3) {
  w.latencyMs = alpha * sampleMs + (1 - alpha) * w.latencyMs;
}

// shared/limits.ts
var LIMITS = {
  maxFrameChars: 16384,
  // any WebSocket message bigger than this closes the connection
  maxMessages: 12,
  // chat turns per request
  maxPromptChars: 2e3,
  // total characters across all turns
  maxOutputTokens: 400,
  // passed to the donor's model; models.ts can raise this, maxOutputChars and jobTimeoutMs per model
  maxOutputChars: 4e3,
  // hard cap enforced by the coordinator
  maxDeltaChars: 2e3,
  perIpPerMin: 12,
  // chat requests per IP per minute
  perConnPerMin: 8,
  // chat requests per connection per minute
  maxInflightPerIp: 2,
  maxWorkersPerIp: 4,
  maxClientsPerIp: 6,
  queueMax: 50,
  queueTimeoutMs: 45e3,
  jobTimeoutMs: 12e4,
  firstTokenTimeoutMs: 3e4,
  // no first token by now = worker is stuck; retry elsewhere
  maxRetries: 1
  // failover attempts per request before a worker fault is shown to the user
};
var LOCKED_LIMITS = { perIpPerMin: 120, perConnPerMin: 20, maxInflightPerIp: 32, maxWorkersPerIp: 40, maxClientsPerIp: 40 };
function cleanName(v, fallback) {
  if (typeof v !== "string") return fallback;
  const s = [...v.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ").replace(/\s+/g, " ").trim()].slice(0, 40).join("").trim();
  return s || fallback;
}
var SlidingWindow = class {
  constructor(max, windowMs) {
    this.max = max;
    this.windowMs = windowMs;
  }
  max;
  windowMs;
  hits = /* @__PURE__ */ new Map();
  /** Returns 0 and records the hit if allowed, otherwise ms until a slot frees. */
  take(key, now) {
    const arr = (this.hits.get(key) ?? []).filter((t) => now - t < this.windowMs);
    if (arr.length >= this.max) {
      this.hits.set(key, arr);
      return this.windowMs - (now - arr[0]);
    }
    arr.push(now);
    this.hits.set(key, arr);
    return 0;
  }
  /** Like take, but records nothing. */
  full(key, now) {
    return (this.hits.get(key) ?? []).filter((t) => now - t < this.windowMs).length >= this.max;
  }
  sweep(now) {
    for (const [k, a] of this.hits) {
      const f = a.filter((t) => now - t < this.windowMs);
      if (f.length) this.hits.set(k, f);
      else this.hits.delete(k);
    }
  }
};
function validateChat(m) {
  const msgs = m?.messages;
  if (!Array.isArray(msgs) || msgs.length === 0 || msgs.length > LIMITS.maxMessages) return { ok: false, message: "invalid messages" };
  const out = [];
  let chars = 0;
  for (const t of msgs) {
    const role = t?.role, content = t?.content;
    if (role !== "user" && role !== "assistant" || typeof content !== "string" || !content.trim()) return { ok: false, message: "invalid message" };
    chars += content.length;
    out.push({ role, content });
  }
  if (chars > LIMITS.maxPromptChars) return { ok: false, message: `prompt too long (max ${LIMITS.maxPromptChars} characters)` };
  if (out[out.length - 1].role !== "user") return { ok: false, message: "last message must be from user" };
  return { ok: true, messages: out };
}

// shared/models.ts
var MODELS = [
  { id: "gemma3-1b-it-q4f16_1-MLC", label: "Gemma 3 1B", tier: "small", ramGB: 4, vramMB: 711, downloadGB: 0.7, about: "Quick and light. Fine for simple chat, weak on facts and reasoning." },
  { id: "Qwen3.5-2B-q4f16_1-MLC", label: "Qwen3.5 2B", tier: "medium", ramGB: 8, vramMB: 2245, downloadGB: 1.1, about: "Best all-rounder for an ordinary laptop." },
  // Thinking uses up most of its output, so it gets a bigger allowance. Prompt and output share a 4,096-token window.
  {
    id: "DeepSeek-R1-Distill-Qwen-7B-q4f16_1-MLC",
    label: "DeepSeek R1 7B",
    tier: "large",
    ramGB: 16,
    vramMB: 5107,
    downloadGB: 4.3,
    about: "Best at maths and logic. Thinks before it answers, so it is slower.",
    thinks: true,
    maxOutputTokens: 2048,
    maxOutputChars: 12e3,
    jobTimeoutMs: 3e5
  },
  { id: "Qwen3.5-4B-q4f16_1-MLC", label: "Qwen3.5 4B", forRooms: true, ramGB: 16, vramMB: 3868, downloadGB: 2.4, about: "A clear step up from 2B. Good when the room has a few decent laptops." },
  { id: "Qwen3.5-9B-q4f16_1-MLC", label: "Qwen3.5 9B", forRooms: true, ramGB: 16, vramMB: 6433, downloadGB: 5.1, about: "The strongest one here. One or two gaming PCs can run it for the whole room." },
  { id: "Qwen2.5-Coder-7B-Instruct-q4f16_1-MLC", label: "Qwen2.5 Coder 7B", forRooms: true, ramGB: 16, vramMB: 5107, downloadGB: 4.3, about: "Made for writing and fixing code. Good for a coding club or class." }
];
var SYSTEM_PROMPT = "You are a helpful assistant. Keep answers concise and plain text.";

// shared/log.ts
var nullLogger = () => {
};

// shared/metrics.ts
var BUCKETS_MS = [50, 100, 250, 500, 1e3, 2500, 5e3, 1e4, 3e4, 6e4, 12e4];
var Histogram = class {
  constructor(ringSize = 1e3) {
    this.ringSize = ringSize;
  }
  ringSize;
  counts = new Array(BUCKETS_MS.length + 1).fill(0);
  ring = [];
  sum = 0;
  count = 0;
  observe(ms) {
    if (!isFinite(ms) || ms < 0) return;
    this.sum += ms;
    this.count++;
    let i = BUCKETS_MS.findIndex((b) => ms <= b);
    if (i < 0) i = BUCKETS_MS.length;
    this.counts[i]++;
    this.ring.push(ms);
    if (this.ring.length > this.ringSize) this.ring.shift();
  }
  /** The newest n samples, as far back as the ring goes. */
  latest(n) {
    return n > 0 ? this.ring.slice(-n) : [];
  }
  /** Quantile over the most recent samples (nearest-rank). Returns null with no samples. */
  quantile(q) {
    if (!this.ring.length) return null;
    const s = [...this.ring].sort((a, b) => a - b);
    return s[Math.min(s.length - 1, Math.max(0, Math.ceil(q * s.length) - 1))];
  }
  summary() {
    const r = (v) => v === null ? null : Math.round(v);
    return { count: this.count, avg: this.count ? Math.round(this.sum / this.count) : null, p50: r(this.quantile(0.5)), p95: r(this.quantile(0.95)), p99: r(this.quantile(0.99)) };
  }
  /** Cumulative buckets in Prometheus style. */
  buckets() {
    let acc = 0;
    return [...BUCKETS_MS.map((b, i) => ({ le: String(b / 1e3), count: acc += this.counts[i] })), { le: "+Inf", count: this.count }];
  }
};
var SERVICE_ERROR_CODES = /* @__PURE__ */ new Set(["worker_error", "timeout", "worker_lost", "no_workers", "busy"]);
var emptyDelta = () => ({ counters: {}, errors: {}, completed: 0, queueWait: [], ttft: [], e2e: [] });
var Metrics = class {
  constructor(now = Date.now, windowMs = 3e5, bucketMs = 1e4) {
    this.now = now;
    this.windowMs = windowMs;
    this.bucketMs = bucketMs;
    this.startedAt = now();
  }
  now;
  windowMs;
  bucketMs;
  startedAt;
  counters = {};
  errorsByCode = {};
  queueWait = new Histogram();
  ttft = new Histogram();
  e2e = new Histogram();
  /** per-10s buckets of [ok, serviceError] for the rolling window */
  win = /* @__PURE__ */ new Map();
  inc(name, by = 1) {
    this.counters[name] = (this.counters[name] ?? 0) + by;
  }
  bucket() {
    const t = this.now(), k = Math.floor(t / this.bucketMs);
    let b = this.win.get(k);
    if (!b) {
      b = [0, 0];
      this.win.set(k, b);
    }
    for (const old of this.win.keys()) if (old * this.bucketMs < t - this.windowMs) this.win.delete(old);
    return b;
  }
  recordSuccess() {
    this.inc("chat_completed");
    this.bucket()[0]++;
  }
  recordError(code) {
    this.errorsByCode[code] = (this.errorsByCode[code] ?? 0) + 1;
    if (SERVICE_ERROR_CODES.has(code)) {
      this.inc("chat_service_errors");
      this.bucket()[1]++;
    } else this.inc("chat_client_errors");
  }
  /** Everything recorded since the last call. */
  drain() {
    const d = emptyDelta(), was = this.sent;
    for (const [k, v] of Object.entries(this.counters)) if (!["chat_completed", "chat_service_errors", "chat_client_errors"].includes(k) && v > (was.counters[k] ?? 0)) d.counters[k] = v - (was.counters[k] ?? 0);
    for (const [k, v] of Object.entries(this.errorsByCode)) if (v > (was.errors[k] ?? 0)) d.errors[k] = v - (was.errors[k] ?? 0);
    d.completed = (this.counters.chat_completed ?? 0) - was.completed;
    for (const h of ["queueWait", "ttft", "e2e"]) d[h] = this[h].latest(this[h].count - was[h]);
    this.sent = { counters: { ...this.counters }, errors: { ...this.errorsByCode }, completed: this.counters.chat_completed ?? 0, queueWait: this.queueWait.count, ttft: this.ttft.count, e2e: this.e2e.count };
    return d;
  }
  sent = { counters: {}, errors: {}, completed: 0, queueWait: 0, ttft: 0, e2e: 0 };
  merge(d) {
    for (const [k, v] of Object.entries(d.counters)) this.inc(k, v);
    for (const [k, v] of Object.entries(d.errors)) for (let i = 0; i < v; i++) this.recordError(k);
    for (let i = 0; i < d.completed; i++) this.recordSuccess();
    for (const h of ["queueWait", "ttft", "e2e"]) for (const ms of d[h]) this[h].observe(ms);
  }
  /** Service-side error rate over the rolling window, or null when there was no traffic. */
  windowStats() {
    this.bucket();
    let ok = 0, err = 0;
    for (const [o, e] of this.win.values()) {
      ok += o;
      err += e;
    }
    return { windowSeconds: this.windowMs / 1e3, ok, errors: err, errorRate: ok + err ? err / (ok + err) : null };
  }
};
function summarize(m) {
  const c = m.counters;
  return {
    requests: { total: c.chat_requests ?? 0, completed: c.chat_completed ?? 0, serviceErrors: c.chat_service_errors ?? 0, clientErrors: c.chat_client_errors ?? 0, failovers: c.failovers ?? 0, cancelled: c.chat_cancelled ?? 0 },
    errorsByCode: { ...m.errorsByCode },
    window: m.windowStats(),
    latencyMs: { queueWait: m.queueWait.summary(), timeToFirstToken: m.ttft.summary(), request: m.e2e.summary() }
  };
}
function toPrometheus(m, gauges) {
  const L = [];
  for (const [k, v] of Object.entries(gauges)) {
    L.push(`# TYPE gpushare_${k} gauge`, `gpushare_${k} ${v}`);
  }
  for (const [k, v] of Object.entries(m.counters)) {
    L.push(`# TYPE gpushare_${k}_total counter`, `gpushare_${k}_total ${v}`);
  }
  L.push("# TYPE gpushare_errors_total counter");
  for (const [c, v] of Object.entries(m.errorsByCode)) L.push(`gpushare_errors_total{code="${c}"} ${v}`);
  for (const [name, h] of [["queue_wait", m.queueWait], ["ttft", m.ttft], ["request", m.e2e]]) {
    L.push(`# TYPE gpushare_${name}_seconds histogram`);
    for (const b of h.buckets()) L.push(`gpushare_${name}_seconds_bucket{le="${b.le}"} ${b.count}`);
    L.push(`gpushare_${name}_seconds_sum ${h.sum / 1e3}`, `gpushare_${name}_seconds_count ${h.count}`);
  }
  return L.join("\n") + "\n";
}

// shared/hub.ts
var SLEEPER_MS = 10 * 6e4;
var MAX_SLEEPERS = 20;
var Hub = class {
  constructor(opts = {}) {
    this.opts = opts;
    this.lim = { ...LIMITS, ...opts.limits };
    this.ipLimiter = new SlidingWindow(this.lim.perIpPerMin, 6e4);
    this.connLimiter = new SlidingWindow(this.lim.perConnPerMin, 6e4);
    this.metrics = new Metrics(() => this.now());
    this.log = opts.log ?? nullLogger;
    this.models = opts.model ? MODELS.filter((m) => m.id === opts.model) : MODELS;
  }
  opts;
  workers = /* @__PURE__ */ new Map();
  sleepers = /* @__PURE__ */ new Map();
  // by tab
  clients = /* @__PURE__ */ new Set();
  queue = [];
  jobs = /* @__PURE__ */ new Map();
  lim;
  ipLimiter;
  connLimiter;
  peers = /* @__PURE__ */ new Set();
  sweeper;
  metrics;
  models;
  toldPeople = 0;
  log;
  now() {
    return (this.opts.now ?? Date.now)();
  }
  connect(conn, ip) {
    const peer = { id: crypto.randomUUID().slice(0, 8), conn, ip, role: "new" };
    this.peers.add(peer);
    this.ensureSweeper();
    return {
      message: (raw) => {
        this.handle(peer, raw).catch(() => this.drop(peer, 1011, "internal error"));
      },
      close: () => this.cleanup(peer)
    };
  }
  /** Run one maintenance pass: drop stale workers, expire queued jobs. Called by a timer. */
  sweep() {
    const now = this.now();
    for (const w of [...this.workers.values()]) {
      if (now - w.lastSeen > HEARTBEAT_TIMEOUT_MS) {
        this.log("warn", "worker_heartbeat_timeout", { worker: w.id, silentMs: now - w.lastSeen });
        this.rest(w, "silent");
        this.metrics.inc("worker_heartbeat_timeouts");
        this.drop(w.peer, 1001, "heartbeat timeout");
      }
    }
    for (const [k, s] of this.sleepers) if (now - s.since > SLEEPER_MS) this.sleepers.delete(k);
    for (const j of [...this.queue]) {
      if (now - j.queuedAt > this.lim.queueTimeoutMs) {
        this.queue.splice(this.queue.indexOf(j), 1);
        j.client.job = void 0;
        this.reportError(j, "timeout", "Nobody was free in time. Try again.");
      }
    }
    this.ipLimiter.sweep(now);
    this.connLimiter.sweep(now);
    if (this.clients.size !== this.toldPeople) this.broadcastStats();
    else this.opts.onChange?.();
    if (this.peers.size === 0 && this.sweeper) {
      clearInterval(this.sweeper);
      this.sweeper = void 0;
    }
  }
  stats() {
    const now = this.now();
    return {
      type: "stats",
      queued: this.queue.length,
      people: this.clients.size,
      models: this.models.map((m) => {
        const ws = [...this.workers.values()].filter((w) => w.model === m.id && isHealthy(w, now));
        return { id: m.id, workers: ws.length, busy: ws.filter((w) => w.inflight > 0).length };
      })
    };
  }
  /** Operational snapshot for /api/status. Contains no prompts, replies or IP addresses. */
  status() {
    const now = this.now();
    const ws = [...this.workers.values()];
    const healthy = ws.filter((w) => isHealthy(w, now));
    return {
      ok: true,
      uptimeSeconds: Math.round((now - this.metrics.startedAt) / 1e3),
      workers: {
        connected: ws.length,
        healthy: healthy.length,
        busy: healthy.filter((w) => w.inflight > 0).length,
        byModel: this.models.map((x) => ({ id: x.id, label: x.label, healthy: healthy.filter((w) => w.model === x.id).length })).filter((x) => x.healthy > 0)
      },
      clients: this.clients.size,
      queueDepth: this.queue.length,
      inflight: this.jobs.size,
      ...summarize(this.metrics)
    };
  }
  /** Per-device view, for people in the room. */
  devices() {
    const now = this.now();
    return [
      ...[...this.workers.values()].map((w) => ({ id: w.id, name: w.name, model: w.model, state: !isHealthy(w, now) ? "silent" : w.inflight > 0 ? "busy" : "idle", served: w.served, latencyMs: w.served ? Math.round(w.latencyMs) : null, ...this.opts.inRoom && { member: w.peer.ip } })),
      ...[...this.sleepers.values()].map(({ since: _since, ...s }) => ({ ...s, latencyMs: null }))
    ];
  }
  get connected() {
    return this.peers.size;
  }
  /** Tell everyone why, then disconnect them (room locked, room deleted). */
  closeAll(code, message, extra = {}) {
    for (const p of [...this.peers]) {
      this.send(p, { type: "error", code, message, ...extra });
      this.drop(p, 1008, code);
    }
  }
  prometheus() {
    const s = this.status();
    return toPrometheus(this.metrics, {
      workers_connected: s.workers.connected,
      workers_healthy: s.workers.healthy,
      workers_busy: s.workers.busy,
      clients_connected: s.clients,
      queue_depth: s.queueDepth,
      jobs_inflight: s.inflight,
      uptime_seconds: s.uptimeSeconds
    });
  }
  // ---------- internals ----------
  reportError(job, code, message) {
    this.metrics.recordError(code);
    this.log(code === "bad_request" ? "info" : "warn", "request_failed", { job: job.id, model: job.model, code, attempts: job.attempts, worker: job.worker?.id });
    this.send(job.client.peer, { type: "error", code, message });
  }
  allowed(model) {
    return this.models.some((m) => m.id === model);
  }
  /** Remember why a device stopped, until it comes back or some time passes. */
  rest(w, state) {
    if (this.sleepers.size >= MAX_SLEEPERS) this.sleepers.delete(this.sleepers.keys().next().value);
    this.sleepers.set(w.tab, { id: w.id, name: w.name, model: w.model, served: w.served, since: this.now(), state });
  }
  ensureSweeper() {
    if (!this.sweeper) this.sweeper = setInterval(() => this.sweep(), 5e3);
  }
  send(peer, obj) {
    try {
      peer.conn.send(JSON.stringify(obj));
    } catch {
    }
  }
  drop(peer, code, reason) {
    try {
      peer.conn.close(code, reason);
    } catch {
    }
    this.cleanup(peer);
  }
  broadcastStats() {
    const s = this.stats();
    this.toldPeople = this.clients.size;
    for (const c of this.clients) this.send(c.peer, s);
    this.opts.onChange?.();
  }
  /** A model's own output limits where it has them, otherwise the defaults. */
  outputLimits(model) {
    const m = MODELS.find((x) => x.id === model);
    return { thinks: m?.thinks, maxOutputTokens: m?.maxOutputTokens ?? this.lim.maxOutputTokens, maxOutputChars: m?.maxOutputChars ?? this.lim.maxOutputChars, jobTimeoutMs: m?.jobTimeoutMs ?? this.lim.jobTimeoutMs };
  }
  count(set, ip) {
    let n = 0;
    for (const e of set) if (e.peer.ip === ip) n++;
    return n;
  }
  async handle(peer, raw) {
    if (peer.role === "closed" || peer.role === "verifying") return;
    if (typeof raw !== "string" || raw.length > this.lim.maxFrameChars) return this.drop(peer, 1009, "message too big");
    let m;
    try {
      m = JSON.parse(raw);
    } catch {
      return this.drop(peer, 1003, "bad json");
    }
    if (!m || typeof m.type !== "string") return this.drop(peer, 1003, "bad message");
    if (peer.role === "new") return this.hello(peer, m);
    if (peer.role === "worker") return this.workerMsg(peer, m);
    return this.clientMsg(peer, m);
  }
  async hello(peer, m) {
    if (m.type !== "hello") return this.drop(peer, 1008, "expected hello");
    if (this.opts.authorize) {
      peer.role = "verifying";
      const ok = await this.opts.authorize(typeof m.code === "string" ? m.code : void 0, peer.ip).catch(() => ({ code: "internal", message: "Something went wrong. Try again." }));
      if (peer.role === "closed") return;
      if (ok !== true) {
        this.send(peer, { type: "error", ...ok });
        return this.drop(peer, 1008, ok.code);
      }
      peer.role = "new";
    }
    if (m.role === "worker") {
      if (typeof m.model !== "string" || !this.allowed(m.model)) {
        this.send(peer, { type: "error", code: "bad_model", message: "Unknown model" });
        return this.drop(peer, 1008, "bad model");
      }
      if (this.count(this.workers.values(), peer.ip) >= this.lim.maxWorkersPerIp) {
        this.send(peer, { type: "error", code: "too_many_workers", message: "Too many sharing tabs from your network" });
        return this.drop(peer, 1008, "too many workers");
      }
      const w = { id: peer.id, model: m.model, inflight: 0, maxConcurrent: 1, latencyMs: 1e3, lastSeen: this.now(), peer, name: cleanName(m.name, "Unnamed device"), served: 0, tab: typeof m.tab === "string" ? m.tab.slice(0, 40) : peer.id };
      w.served = this.sleepers.get(w.tab)?.served ?? 0;
      this.sleepers.delete(w.tab);
      peer.role = "worker";
      peer.worker = w;
      this.workers.set(w.id, w);
      this.metrics.inc("workers_registered");
      this.log("info", "worker_joined", { worker: w.id, model: w.model });
      this.send(peer, { type: "registered", id: w.id });
      this.broadcastStats();
      this.dispatch();
    } else if (m.role === "client") {
      if (this.count(this.clients, peer.ip) >= this.lim.maxClientsPerIp) {
        this.send(peer, { type: "error", code: "too_many_clients", message: "Too many chat tabs from your network" });
        return this.drop(peer, 1008, "too many clients");
      }
      if (this.opts.verifyHuman) {
        peer.role = "verifying";
        const ok = await this.opts.verifyHuman(typeof m.turnstile === "string" ? m.turnstile : void 0, peer.ip).catch(() => false);
        if (peer.role === "closed") return;
        if (!ok) {
          this.send(peer, { type: "error", code: "human_check", message: "Human check failed. Reload the page." });
          return this.drop(peer, 1008, "human check");
        }
      }
      const c = { peer };
      peer.role = "client";
      peer.client = c;
      this.clients.add(c);
      this.send(peer, this.stats());
    } else {
      this.drop(peer, 1008, "bad role");
    }
  }
  clientMsg(peer, m) {
    const c = peer.client;
    if (m.type === "cancel") {
      if (c.job) this.cancelJob(c.job, "cancelled");
      return;
    }
    if (m.type === "devices" && this.opts.inRoom) return this.send(peer, { type: "devices", devices: this.devices() });
    if (m.type !== "chat") return;
    this.metrics.inc("chat_requests");
    const err = (code, message, extra = {}) => {
      this.metrics.recordError(code);
      this.log("info", "request_rejected", { peer: peer.id, code });
      this.send(peer, { type: "error", code, message, ...extra });
    };
    if (c.job) return err("busy", "Wait for the current answer to finish.");
    if (typeof m.model !== "string" || !this.allowed(m.model)) return err("bad_model", "Unknown model");
    const v = validateChat(m);
    if (!v.ok) return err("bad_request", v.message);
    const now = this.now();
    const wait = this.ipLimiter.take(peer.ip, now) || this.connLimiter.take(peer.id, now);
    if (wait) return err("rate_limited", "Slow down a little.", { retryAfterMs: wait });
    let inflight = 0;
    for (const cl of this.clients) if (cl.peer.ip === peer.ip && cl.job) inflight++;
    if (inflight >= this.lim.maxInflightPerIp) return err("rate_limited", "Too many requests in progress.");
    if (![...this.workers.values()].some((w) => w.model === m.model && isHealthy(w, now))) return err("no_workers", "Nobody is sharing this model right now.");
    if (this.queue.length >= this.lim.queueMax) return err("busy", "The queue is full. Try again soon.");
    const job = { id: crypto.randomUUID(), client: c, model: m.model, messages: v.messages, queuedAt: now, dispatchedAt: 0, gotFirst: false, chars: 0, attempts: 0, tried: /* @__PURE__ */ new Set(), firstAt: 0 };
    c.job = job;
    this.queue.push(job);
    this.log("info", "job_queued", { job: job.id, model: job.model, queueDepth: this.queue.length });
    this.send(peer, { type: "queued", position: this.queue.length });
    this.dispatch();
  }
  dispatch() {
    const now = this.now();
    for (let i = 0; i < this.queue.length; ) {
      const j = this.queue[i];
      const w = pickWorker(this.workers.values(), j.model, now, j.tried);
      if (!w) {
        i++;
        continue;
      }
      this.queue.splice(i, 1);
      w.inflight++;
      j.worker = w;
      j.dispatchedAt = now;
      j.gotFirst = false;
      j.chars = 0;
      this.jobs.set(j.id, j);
      this.metrics.queueWait.observe(now - j.queuedAt);
      j.timer = setTimeout(() => this.retryOrFail(j, "timeout", "The device answering took too long."), this.lim.firstTokenTimeoutMs);
      this.log("info", "job_dispatched", { job: j.id, worker: w.id, model: j.model, queueWaitMs: now - j.queuedAt, attempt: j.attempts });
      const { thinks, maxOutputTokens } = this.outputLimits(j.model);
      this.send(w.peer, { type: "job", id: j.id, messages: thinks ? j.messages : [{ role: "system", content: SYSTEM_PROMPT }, ...j.messages], maxTokens: maxOutputTokens });
      this.send(j.client.peer, { type: "routed" });
    }
  }
  workerMsg(peer, m) {
    const w = peer.worker;
    w.lastSeen = this.now();
    if (m.type === "heartbeat") return;
    if (m.type === "sleeping") {
      this.rest(w, "asleep");
      this.metrics.inc("workers_slept");
      return this.drop(peer, 1e3, "asleep");
    }
    if (typeof m.id !== "string") return;
    const job = this.jobs.get(m.id);
    if (!job || job.worker !== w) return;
    if (m.type === "delta") {
      if (typeof m.text !== "string") return;
      const text = m.text.slice(0, this.lim.maxDeltaChars);
      if (!job.gotFirst) {
        const t = this.now();
        job.gotFirst = true;
        job.firstAt = t;
        updateLatency(w, t - job.dispatchedAt);
        this.metrics.ttft.observe(t - job.dispatchedAt);
        if (job.timer) clearTimeout(job.timer);
        job.timer = setTimeout(() => this.failJob(job, "timeout", "The device answering took too long."), this.outputLimits(job.model).jobTimeoutMs);
      }
      job.chars += text.length;
      this.send(job.client.peer, { type: "delta", text });
      if (job.chars > this.outputLimits(job.model).maxOutputChars) {
        this.send(w.peer, { type: "cancel", id: job.id });
        this.complete(job, { truncated: true });
      }
    } else if (m.type === "done") {
      const tps = typeof m.tokensPerSec === "number" && isFinite(m.tokensPerSec) ? Math.max(0, Math.min(1e3, m.tokensPerSec)) : void 0;
      this.complete(job, { tokensPerSec: tps, ...m.truncated === true && { truncated: true } });
    } else if (m.type === "error") {
      this.retryOrFail(job, "worker_error", "The device answering hit an error. Try again.");
    }
  }
  /** Detach a running job from its worker without touching the client. */
  release(job) {
    if (job.timer) clearTimeout(job.timer);
    this.jobs.delete(job.id);
    if (job.worker) job.worker.inflight = Math.max(0, job.worker.inflight - 1);
    job.worker = void 0;
  }
  /** Release a running job's resources. Does not notify the client. */
  finish(job) {
    this.release(job);
    job.client.job = void 0;
    this.dispatch();
  }
  complete(job, extra) {
    const now = this.now(), wid = job.worker?.id;
    this.metrics.e2e.observe(now - job.queuedAt);
    this.metrics.recordSuccess();
    if (job.worker) job.worker.served++;
    if (extra.truncated) this.metrics.inc("chat_truncated");
    this.log("info", "job_done", { job: job.id, worker: wid, model: job.model, ttftMs: job.firstAt ? job.firstAt - job.dispatchedAt : null, totalMs: now - job.queuedAt, chars: job.chars, attempts: job.attempts, ...extra });
    this.finish(job);
    this.send(job.client.peer, { type: "done", ...extra });
  }
  failJob(job, code, message) {
    const w = job.worker;
    if (w) this.send(w.peer, { type: "cancel", id: job.id });
    this.finish(job);
    job.worker = w;
    this.reportError(job, code, message);
    job.worker = void 0;
  }
  /** Worker-side fault. Retry (from scratch) on a different donor, up to this.lim.maxRetries; then tell the user. */
  retryOrFail(job, code, message) {
    if (job.attempts >= this.lim.maxRetries) return this.failJob(job, code, message);
    const w = job.worker;
    if (w) {
      this.send(w.peer, { type: "cancel", id: job.id });
      job.tried.add(w.id);
    }
    this.release(job);
    this.requeue(job, code);
    this.dispatch();
  }
  requeue(job, reason) {
    const midStream = job.gotFirst;
    job.attempts++;
    this.queue.unshift(job);
    this.metrics.inc("failovers");
    if (midStream) this.metrics.inc("failovers_mid_stream");
    this.log("warn", "job_failover", { job: job.id, model: job.model, reason, attempt: job.attempts, midStream });
    if (midStream) {
      job.gotFirst = false;
      job.chars = 0;
      this.send(job.client.peer, { type: "restart" });
    }
    this.send(job.client.peer, { type: "queued", position: 1, retry: true });
  }
  cancelJob(job, _why) {
    const qi = this.queue.indexOf(job);
    if (qi >= 0) {
      this.queue.splice(qi, 1);
      job.client.job = void 0;
      this.metrics.inc("chat_cancelled");
      this.send(job.client.peer, { type: "done", cancelled: true });
      return;
    }
    if (job.worker) this.send(job.worker.peer, { type: "cancel", id: job.id });
    this.metrics.inc("chat_cancelled");
    const client = job.client;
    this.finish(job);
    this.send(client.peer, { type: "done", cancelled: true });
  }
  cleanup(peer) {
    if (peer.role === "closed") return;
    const role = peer.role;
    peer.role = "closed";
    this.peers.delete(peer);
    if (role === "worker" && peer.worker) {
      const w = peer.worker;
      this.workers.delete(w.id);
      this.metrics.inc("workers_lost");
      this.log("info", "worker_left", { worker: w.id, model: w.model, inflight: w.inflight });
      for (const j of [...this.jobs.values()]) {
        if (j.worker !== w) continue;
        if (j.timer) clearTimeout(j.timer);
        this.jobs.delete(j.id);
        j.worker = void 0;
        j.tried.add(w.id);
        if (j.attempts < this.lim.maxRetries) this.requeue(j, "worker_lost");
        else {
          j.client.job = void 0;
          this.reportError(j, "worker_lost", "The device answering went offline. Try again.");
        }
      }
      this.broadcastStats();
      this.dispatch();
    } else if (role === "client" && peer.client) {
      const c = peer.client;
      this.clients.delete(c);
      if (c.job) {
        const qi = this.queue.indexOf(c.job);
        if (qi >= 0) this.queue.splice(qi, 1);
        else {
          if (c.job.worker) this.send(c.job.worker.peer, { type: "cancel", id: c.job.id });
          this.finish(c.job);
        }
      }
    }
  }
};

// shared/takeover.ts
var RoomSocket = class {
  constructor(gone) {
    this.gone = gone;
  }
  gone;
  readyState = 0;
  onopen;
  onmessage;
  onclose;
  /** @internal */
  out;
  /** @internal */
  host;
  send(d) {
    if (this.readyState === 1) this.out?.send(d);
  }
  close() {
    this.end();
  }
  /** @internal */
  opened() {
    if (this.readyState === 0) {
      this.readyState = 1;
      this.onopen?.();
    }
  }
  /** @internal */
  end() {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.gone(this);
    this.out?.close();
    this.onclose?.();
  }
};
var READY = "ready";
var PONG = "pong";
var MAX_BACKOFF = 15e3;
var PeerRoom = class {
  constructor(o) {
    this.o = o;
    this.beatMs = o.beatMs ?? 2e3;
    this.silentMs = o.silentMs ?? 8e3;
    const every = o.every ?? ((run, ms) => {
      const t = setInterval(run, ms);
      return () => clearInterval(t);
    });
    this.unclock = every(() => this.tick(), this.beatMs);
    this.dial();
  }
  o;
  roles = { turn: 0, matchmaker: null, backup: null };
  intro;
  introUp = false;
  joined = false;
  backoff = 500;
  retry;
  ties = /* @__PURE__ */ new Map();
  heard = /* @__PURE__ */ new Map();
  // last sign of life from the Matchmaker and Backup
  misses = 0;
  sockets = /* @__PURE__ */ new Set();
  hub;
  sessions = /* @__PURE__ */ new Set();
  can = false;
  stopped = false;
  unclock;
  lastTick = Date.now();
  pingAt = Date.now();
  pingDue = 0;
  beatMs;
  silentMs;
  get isMatchmaker() {
    return this.roles.matchmaker === this.o.id;
  }
  /** Offer to be Matchmaker, or stop offering. Pages do this while they share. */
  setCan(value) {
    this.can = value;
    if (this.joined) this.tell({ type: "can", value });
  }
  open() {
    const s = new RoomSocket((x) => this.sockets.delete(x));
    this.sockets.add(s);
    queueMicrotask(() => this.attach(s));
    return s;
  }
  /** The browser is about to freeze this tab: hand over now, and join again when it wakes. */
  nap() {
    this.tell({ type: "bye" });
  }
  /** Leave for good. Saying goodbye lets the Backup take over at once. */
  stop() {
    if (this.stopped) return;
    this.tell({ type: "bye" });
    this.stopped = true;
    this.unclock();
    clearTimeout(this.retry);
    this.stepDown();
    for (const s of [...this.sockets]) s.end();
    for (const id of [...this.ties.keys()]) this.cut(id);
    this.intro?.close();
  }
  // ---------- the Introducer ----------
  tell(o) {
    if (this.introUp) try {
      this.intro.send(JSON.stringify(o));
    } catch {
    }
  }
  dial() {
    if (this.stopped) return;
    const ws = this.intro = this.o.connect();
    ws.onopen = () => {
      if (ws !== this.intro) return;
      this.introUp = true;
      this.backoff = 500;
      this.pingAt = Date.now();
      this.pingDue = 0;
      if (this.o.hello) this.tell(this.o.hello());
    };
    ws.onmessage = (e) => {
      if (ws === this.intro) this.fromIntro(String(e.data));
    };
    ws.onclose = () => {
      if (ws === this.intro) this.redial();
    };
  }
  redial() {
    const old = this.intro;
    this.intro = void 0;
    this.introUp = this.joined = false;
    try {
      old?.close();
    } catch {
    }
    if (this.stopped) return;
    clearTimeout(this.retry);
    this.retry = setTimeout(() => this.dial(), this.backoff);
    this.backoff = Math.min(this.backoff * 2, MAX_BACKOFF);
  }
  fromIntro(raw) {
    this.pingDue = 0;
    if (raw === PONG) return;
    let m;
    try {
      m = JSON.parse(raw);
    } catch {
      return;
    }
    if (m.type === "error") {
      this.introUp = false;
      for (const s of [...this.sockets]) s.onmessage?.({ data: raw });
      this.stop();
      this.o.onrefused?.(m);
    } else if (m.type === "alive?") this.tell({ type: "alive" });
    else if (m.type === "roles") {
      if (!this.joined) {
        this.joined = true;
        if (this.can) this.tell({ type: "can", value: true });
      }
      this.setRoles({ turn: m.turn, matchmaker: m.matchmaker, backup: m.backup });
    } else if (m.type === "note") this.note(m.from, m.data);
    else if (m.type === "still_there") {
      this.cut(m.who);
      this.tie(m.who);
      this.heard.set(m.who, Date.now());
      if (m.who === this.roles.matchmaker && ++this.misses >= 3) this.o.onblocked?.();
    }
  }
  // ---------- roles ----------
  setRoles(r) {
    if (r.turn < this.roles.turn) return;
    const was = this.roles, me = this.o.id;
    this.roles = r;
    if (was.matchmaker === me && r.matchmaker !== me) this.stepDown();
    if (was.matchmaker !== r.matchmaker) {
      this.misses = 0;
      for (const s of [...this.sockets]) if (s.host && s.host !== r.matchmaker) s.end();
    }
    for (const id of this.heard.keys()) if (!this.watched().includes(id)) this.heard.delete(id);
    for (const id of this.watched()) {
      if (id !== was.matchmaker && id !== was.backup) this.heard.set(id, Date.now());
      this.tie(id);
    }
    if (me !== r.matchmaker && me !== r.backup) {
      for (const id of [...this.ties.keys()]) if (id !== r.matchmaker && id !== r.backup) this.cut(id);
    }
    this.o.onroles?.(r, me);
    this.attachAll();
  }
  /** Who this tab must be connected to and listen for. */
  watched() {
    const { matchmaker: a, backup: b } = this.roles, me = this.o.id;
    return me === a ? [] : [a, b].filter((x) => !!x && x !== me);
  }
  stepDown() {
    for (const end of [...this.sessions]) end();
    this.sessions.clear();
    this.hub = void 0;
  }
  // ---------- direct connections ----------
  tie(id) {
    if (!this.ties.has(id)) this.make(id, true);
  }
  make(id, mine) {
    const on = (f) => (...a) => {
      if (this.ties.get(id) === t) f(...a);
    };
    const t = { open: false, mine, link: void 0 };
    this.ties.set(id, t);
    t.link = this.o.makeLink(mine, {
      onnote: on((data) => this.tell({ type: "note", to: id, data })),
      onopen: on(() => {
        t.open = true;
        this.beat(t);
        this.attachAll();
      }),
      onclose: on(() => {
        this.cut(id);
      }),
      onbeat: on(() => {
        this.heard.set(id, Date.now());
        if (id === this.roles.matchmaker) this.misses = 0;
      }),
      onchannel: on((c) => this.serve(id, c))
    });
    return t;
  }
  cut(id) {
    const t = this.ties.get(id);
    if (!t) return;
    this.ties.delete(id);
    t.link.close();
    for (const s of [...this.sockets]) if (s.host === id) s.end();
  }
  note(from, data) {
    let t = this.ties.get(from);
    if (data?.offer) {
      if (t && t.mine && !t.open && this.o.id < from) return;
      this.cut(from);
      t = this.make(from, false);
    }
    t?.link.note(data);
  }
  // ---------- being the Matchmaker ----------
  serve(from, c) {
    if (!this.isMatchmaker) return c.close();
    this.host(from, c);
    c.send(READY);
  }
  host(from, c) {
    const hub = this.hub ??= this.o.makeHub();
    let s;
    const end = () => {
      if (!s) return;
      const x = s;
      s = void 0;
      this.sessions.delete(end);
      x.close();
      c.close();
    };
    s = hub.connect({ send: (d) => c.send(d), close: () => queueMicrotask(end) }, from);
    this.sessions.add(end);
    c.onmessage = (d) => s?.message(d);
    c.onclose = end;
  }
  // ---------- the pages' sockets ----------
  attachAll() {
    for (const s of [...this.sockets]) this.attach(s);
  }
  attach(s) {
    const mm = this.roles.matchmaker;
    if (s.readyState !== 0 || s.host || !mm) return;
    if (this.isMatchmaker) {
      s.host = mm;
      const c2 = { send: (d) => queueMicrotask(() => {
        if (s.readyState === 1) s.onmessage?.({ data: d });
      }), close: () => s.end() };
      s.out = { send: (d) => queueMicrotask(() => c2.onmessage?.(d)), close: () => queueMicrotask(() => c2.onclose?.()) };
      this.host(mm, c2);
      s.opened();
      return;
    }
    const t = this.ties.get(mm);
    if (!t?.open) return;
    const c = t.link.channel();
    s.host = mm;
    s.out = c;
    c.onmessage = (d) => {
      if (s.readyState === 0) {
        if (d === READY) s.opened();
      } else s.onmessage?.({ data: d });
    };
    c.onclose = () => {
      if (s.readyState !== 0) return s.end();
      s.host = s.out = void 0;
      setTimeout(() => this.attach(s), 200);
    };
  }
  // ---------- signs of life ----------
  beat(t) {
    const { matchmaker, backup } = this.roles, me = this.o.id;
    if (t.open && (me === matchmaker || me === backup)) t.link.beat(String(this.roles.turn));
  }
  tick() {
    const now = Date.now(), asleep = now - this.lastTick > this.silentMs;
    this.lastTick = now;
    if (this.pingDue && now > this.pingDue) {
      this.pingDue = 0;
      this.redial();
    } else if (this.introUp && !this.pingDue && (asleep || now - this.pingAt > 3e4)) {
      this.pingAt = now;
      this.pingDue = now + 3 * this.beatMs;
      try {
        this.intro.send("ping");
      } catch {
      }
    }
    for (const t of this.ties.values()) this.beat(t);
    for (const id of this.watched()) {
      if (asleep) {
        this.heard.set(id, now);
        continue;
      }
      if (now - (this.heard.get(id) ?? now) > this.silentMs) {
        this.heard.set(id, now - this.silentMs / 2);
        this.tell({ type: "silent", who: id });
      }
      this.tie(id);
    }
  }
};
var roomHub = (model) => new Hub({ model, limits: LOCKED_LIMITS, inRoom: true });

// shared/rooms.ts
var ROOM_IDLE_MS = 7 * 24 * 36e5;
var WRONG_CODES_MS = 10 * 6e4;
async function sha256(s) {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)));
  return [...d].map((x) => x.toString(16).padStart(2, "0")).join("");
}
var memberId = async (secret) => (await sha256(secret)).slice(0, 16);
export {
  PeerRoom,
  memberId,
  roomHub
};
