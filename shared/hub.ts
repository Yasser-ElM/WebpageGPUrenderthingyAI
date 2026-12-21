import { HEARTBEAT_TIMEOUT_MS, isHealthy, pickWorker, updateLatency, type WorkerInfo } from "./balancer.js";
import { LIMITS, SlidingWindow, cleanName, networkOf, validateChat, type ChatTurn, type Limits } from "./limits.js";
import { MODELS, MODEL_IDS, SYSTEM_PROMPT, type ModelInfo } from "./models.js";
import { nullLogger, type LogFn } from "./log.js";
import type { CreditView, Payer, Receipt } from "./accounts.js";
import { spotCheck, type SpotCheck } from "./spotcheck.js";
import { Metrics, toPrometheus } from "./metrics.js";

/** Minimal transport so the same Hub runs under Node (ws) and Cloudflare Durable Objects. */
export interface Conn { send(data: string): void; close(code?: number, reason?: string): void }
export interface Session { message(raw: string): void; close(): void }
export interface HubOptions {
  /** Called for each new chat client. Return false to reject (e.g. failed Turnstile check). */
  verifyHuman?: (token: string | undefined, ip: string) => Promise<boolean>;
  now?: () => number;
  /** Structured event sink. Events carry ids, counts and timings only, never prompt or reply text. */
  log?: LogFn;
  /** Private clusters: checked for donors and chat users alike before they can do anything. */
  authorize?: (key: string | undefined) => Promise<boolean>;
  /** Overrides for LIMITS. Private clusters raise the per-IP caps because a household or classroom shares one IP. */
  limits?: Partial<Limits>;
  /** Public network only: answers cost credits and earn them. */
  credits?: { view(p: Payer): CreditView; charge(p: Payer, cost: number): Receipt | null; refund(p: Payer, r: Receipt): void; earn(helper: Payer, asker: Payer, amount: number): number; blocked(account: string): boolean; verdict(account: string, pass: boolean, amount: number): { released: number; strikes: number; blocked: boolean }; forfeit(account: string, amount: number): void };
  /** Source of spot checks, replaceable in tests. */
  spotCheck?: () => SpotCheck;
}

interface Peer {
  id: string; conn: Conn; account?: string;
  ip: string; address: string; // the network that limits count, and the exact address
  role: "new" | "verifying" | "worker" | "client" | "closed";
  worker?: WorkerEntry; client?: ClientEntry;
}
interface WorkerEntry extends WorkerInfo {
  peer: Peer; name: string; served: number;
  /** Paid answers until the next spot check, credits earned since the last one, and the check in progress. */
  checkIn: number; unchecked: number; check?: { id: string; test: SpotCheck; text: string; timer: ReturnType<typeof setTimeout> };
}
interface ClientEntry { peer: Peer; job?: Job }
interface Job {
  id: string; client: ClientEntry; model: string; messages: ChatTurn[];
  worker?: WorkerEntry; queuedAt: number; dispatchedAt: number;
  gotFirst: boolean; chars: number; attempts: number; tried: Set<string>; firstAt: number; timer?: ReturnType<typeof setTimeout>; receipt?: Receipt;
}

// NOTE: prompts and replies are only held in memory while a job runs. Nothing is logged or stored.
export class Hub {
  private workers = new Map<string, WorkerEntry>();
  private clients = new Set<ClientEntry>();
  private queue: Job[] = [];
  private jobs = new Map<string, Job>();
  private lim: Limits;
  private ipLimiter: SlidingWindow;
  private connLimiter: SlidingWindow;
  private peers = new Set<Peer>();
  private sweeper?: ReturnType<typeof setInterval>;
  readonly metrics: Metrics;
  private log: LogFn;

  constructor(private opts: HubOptions = {}) {
    this.lim = { ...LIMITS, ...opts.limits };
    this.ipLimiter = new SlidingWindow(this.lim.perIpPerMin, 60_000);
    this.connLimiter = new SlidingWindow(this.lim.perConnPerMin, 60_000);
    this.metrics = new Metrics(() => this.now());
    this.log = opts.log ?? nullLogger;
  }
  private now(): number { return (this.opts.now ?? Date.now)(); }

  connect(conn: Conn, ip: string, account?: string): Session {
    const peer: Peer = { id: crypto.randomUUID().slice(0, 8), conn, ip: networkOf(ip), address: ip, account, role: "new" };
    this.peers.add(peer);
    this.ensureSweeper();
    return {
      message: (raw) => { this.handle(peer, raw).catch(() => this.drop(peer, 1011, "internal error")); },
      close: () => this.cleanup(peer),
    };
  }

  /** Run one maintenance pass: drop stale workers, expire queued jobs. Called by a timer. */
  sweep(): void {
    const now = this.now();
    for (const w of [...this.workers.values()]) {
      if (now - w.lastSeen > HEARTBEAT_TIMEOUT_MS) { this.log("warn", "worker_heartbeat_timeout", { worker: w.id, silentMs: now - w.lastSeen }); this.metrics.inc("worker_heartbeat_timeouts"); this.drop(w.peer, 1001, "heartbeat timeout"); }
    }
    for (const j of [...this.queue]) {
      if (now - j.queuedAt > this.lim.queueTimeoutMs) {
        this.queue.splice(this.queue.indexOf(j), 1);
        j.client.job = undefined;
        this.reportError(j, "timeout", "Nobody was free in time. Try again.");
      }
    }
    this.ipLimiter.sweep(now); this.connLimiter.sweep(now);
    if (this.peers.size === 0 && this.sweeper) { clearInterval(this.sweeper); this.sweeper = undefined; }
  }

  stats() {
    const now = this.now();
    return {
      type: "stats",
      queued: this.queue.length,
      models: MODELS.map((m) => {
        const ws = [...this.workers.values()].filter((w) => w.model === m.id && isHealthy(w, now));
        return { id: m.id, workers: ws.length, busy: ws.filter((w) => w.inflight > 0).length };
      }),
    };
  }

  /** Operational snapshot for /api/status. Contains no prompts, replies or IP addresses. */
  status() {
    const now = this.now(), m = this.metrics;
    const ws = [...this.workers.values()];
    const healthy = ws.filter((w) => isHealthy(w, now));
    const w5 = m.windowStats();
    return {
      ok: true,
      uptimeSeconds: Math.round((now - m.startedAt) / 1000),
      workers: {
        connected: ws.length, healthy: healthy.length, busy: healthy.filter((w) => w.inflight > 0).length,
        byModel: MODELS.map((x) => ({ id: x.id, label: x.label, healthy: healthy.filter((w) => w.model === x.id).length })).filter((x) => x.healthy > 0),
      },
      clients: this.clients.size,
      queueDepth: this.queue.length,
      inflight: this.jobs.size,
      requests: { total: m.counters.chat_requests ?? 0, completed: m.counters.chat_completed ?? 0, serviceErrors: m.counters.chat_service_errors ?? 0, clientErrors: m.counters.chat_client_errors ?? 0, failovers: m.counters.failovers ?? 0, cancelled: m.counters.chat_cancelled ?? 0 },
      errorsByCode: { ...m.errorsByCode },
      window: w5,
      latencyMs: { queueWait: m.queueWait.summary(), timeToFirstToken: m.ttft.summary(), request: m.e2e.summary() },
    };
  }
  /** Per-device view. Only exposed to members of a private cluster, never on the public network. */
  devices() {
    const now = this.now();
    return [...this.workers.values()].map((w) => ({ id: w.id, name: w.name, model: w.model, healthy: isHealthy(w, now), busy: w.inflight > 0, served: w.served, latencyMs: w.served ? Math.round(w.latencyMs) : null }));
  }
  get connected(): number { return this.peers.size; }
  /** Tell everyone why, then disconnect them (invite link reset, cluster deleted). */
  closeAll(code: string, message: string): void {
    for (const p of [...this.peers]) { this.send(p, { type: "error", code, message }); this.drop(p, 1008, code); }
  }
  prometheus(): string {
    const s = this.status();
    return toPrometheus(this.metrics, {
      workers_connected: s.workers.connected, workers_healthy: s.workers.healthy, workers_busy: s.workers.busy,
      clients_connected: s.clients, queue_depth: s.queueDepth, jobs_inflight: s.inflight, uptime_seconds: s.uptimeSeconds,
    });
  }

  // ---------- internals ----------
  private cost(model: string): number { return MODELS.find((m) => m.id === model)?.credits ?? 1; }
  private sendCredits(peer: Peer, extra: object = {}): void { if (this.opts.credits) this.send(peer, { type: "credits", ...this.opts.credits.view(peer), ...extra }); }
  /** Ends the payment for a job: the device that answered earns, or, if nothing came back, the asker gets a refund. */
  private settle(job: Job, answered = job.chars > 0): void {
    const book = this.opts.credits, r = job.receipt, asker = job.client.peer; job.receipt = undefined;
    if (!book || !r) return;
    if (!answered) book.refund(asker, r);
    else {
      const w = job.worker?.peer, amount = this.cost(job.model);
      const made = w ? book.earn(w, asker, amount) : 0;
      if (made) { w!.worker!.checkIn--; w!.worker!.unchecked += made; this.sendCredits(w!); }
    }
    this.sendCredits(asker);
  }
  /** Give a signed-in device a question we know the answer to. It looks like any other job. */
  private startCheck(w: WorkerEntry): void {
    const test = (this.opts.spotCheck ?? spotCheck)(), id = crypto.randomUUID(), { thinks, maxOutputTokens, jobTimeoutMs } = this.outputLimits(w.model);
    w.inflight++; w.check = { id, test, text: "", timer: setTimeout(() => this.endCheck(w, null), jobTimeoutMs) };
    const ask = { role: "user", content: test.question };
    this.send(w.peer, { type: "job", id, messages: thinks ? [ask] : [{ role: "system", content: SYSTEM_PROMPT }, ask], maxTokens: maxOutputTokens });
  }
  /** `reply` is null when there was none. That is no strike, but the credits stay pending until a check passes. */
  private endCheck(w: WorkerEntry, reply: string | null): void {
    const c = w.check!, account = w.peer.account!; clearTimeout(c.timer); w.check = undefined; w.inflight--;
    if (reply === null) { w.checkIn = 1; this.send(w.peer, { type: "cancel", id: c.id }); this.metrics.inc("spot_checks_missed"); }
    else {
      const book = this.opts.credits!, pass = c.test.passes(reply);
      // A pass vouches for this device, and for credits left by tabs that have since closed, but not for other open tabs.
      let others = 0; for (const x of this.workers.values()) if (x !== w && x.peer.account === account) others += x.unchecked;
      const v = book.verdict(account, pass, pass ? (book.view(w.peer).pending ?? 0) - others : w.unchecked); w.unchecked = 0;
      this.metrics.inc(pass ? "spot_checks_passed" : "spot_checks_failed"); this.log(pass ? "info" : "warn", "spot_check", { worker: w.id, model: w.model, pass, strikes: v.strikes });
      w.checkIn = pass ? 2 + Math.floor(Math.random() * 7) : 1; // unpredictable, about one in five
      this.sendCredits(w.peer, { released: v.released });
      if (v.blocked) for (const x of [...this.workers.values()]) if (x.peer.account === account) this.refuseBlocked(x.peer);
    }
    this.dispatch();
  }
  private refuseBlocked(peer: Peer): void {
    this.send(peer, { type: "error", code: "paused", message: "This device's answers failed several checks, so sharing from this account is paused for a day. A smaller model may work better." });
    this.drop(peer, 1008, "paused");
  }
  private reportError(job: Job, code: string, message: string): void {
    this.settle(job, false);
    this.metrics.recordError(code);
    this.log(code === "bad_request" ? "info" : "warn", "request_failed", { job: job.id, model: job.model, code, attempts: job.attempts, worker: job.worker?.id });
    this.send(job.client.peer, { type: "error", code, message });
  }
  private ensureSweeper(): void {
    if (!this.sweeper) this.sweeper = setInterval(() => this.sweep(), 5_000);
  }
  private send(peer: Peer, obj: object): void { try { peer.conn.send(JSON.stringify(obj)); } catch { /* socket gone */ } }
  private drop(peer: Peer, code: number, reason: string): void {
    try { peer.conn.close(code, reason); } catch { /* already closed */ }
    this.cleanup(peer);
  }
  private broadcastStats(): void {
    const s = this.stats();
    for (const c of this.clients) this.send(c.peer, s);
  }
  /** A model's own output limits where it has them, otherwise the defaults. */
  private outputLimits(model: string): Pick<Limits, "maxOutputTokens" | "maxOutputChars" | "jobTimeoutMs"> & Pick<ModelInfo, "thinks"> {
    const m = MODELS.find((x) => x.id === model);
    return { thinks: m?.thinks, maxOutputTokens: m?.maxOutputTokens ?? this.lim.maxOutputTokens, maxOutputChars: m?.maxOutputChars ?? this.lim.maxOutputChars, jobTimeoutMs: m?.jobTimeoutMs ?? this.lim.jobTimeoutMs };
  }
  private count(set: Iterable<{ peer: Peer }>, ip: string): number {
    let n = 0; for (const e of set) if (e.peer.ip === ip) n++; return n;
  }

  private async handle(peer: Peer, raw: string): Promise<void> {
    if (peer.role === "closed" || peer.role === "verifying") return;
    if (typeof raw !== "string" || raw.length > this.lim.maxFrameChars) return this.drop(peer, 1009, "message too big");
    let m: any;
    try { m = JSON.parse(raw); } catch { return this.drop(peer, 1003, "bad json"); }
    if (!m || typeof m.type !== "string") return this.drop(peer, 1003, "bad message");
    if (peer.role === "new") return this.hello(peer, m);
    if (peer.role === "worker") return this.workerMsg(peer, m);
    return this.clientMsg(peer, m);
  }

  private async hello(peer: Peer, m: any): Promise<void> {
    if (m.type !== "hello") return this.drop(peer, 1008, "expected hello");
    if (this.opts.authorize) {
      peer.role = "verifying";
      const ok = await this.opts.authorize(typeof m.key === "string" ? m.key : undefined).catch(() => false);
      if ((peer.role as string) === "closed") return;
      if (!ok) { this.send(peer, { type: "error", code: "bad_key", message: "This invite link is not valid any more. Ask for a new one." }); return this.drop(peer, 1008, "bad key"); }
      peer.role = "new";
    }
    if (m.role === "worker") {
      if (typeof m.model !== "string" || !MODEL_IDS.has(m.model)) { this.send(peer, { type: "error", code: "bad_model", message: "Unknown model" }); return this.drop(peer, 1008, "bad model"); }
      if (this.count(this.workers.values(), peer.ip) >= this.lim.maxWorkersPerIp) { this.send(peer, { type: "error", code: "too_many_workers", message: "Too many sharing tabs from your network" }); return this.drop(peer, 1008, "too many workers"); }
      if (peer.account) {
        if (this.opts.credits?.blocked(peer.account)) return this.refuseBlocked(peer);
        if ([...this.workers.values()].filter((x) => x.peer.account === peer.account).length >= this.lim.maxWorkersPerIp) { this.send(peer, { type: "error", code: "too_many_workers", message: "This account is already sharing from its maximum number of tabs" }); return this.drop(peer, 1008, "too many workers"); }
      }
      const w: WorkerEntry = { id: peer.id, model: m.model, inflight: 0, maxConcurrent: 1, latencyMs: 1000, lastSeen: this.now(), peer, name: cleanName(m.name, "Unnamed device"), served: 0, checkIn: 1, unchecked: 0 };
      peer.role = "worker"; peer.worker = w; this.workers.set(w.id, w);
      this.metrics.inc("workers_registered"); this.log("info", "worker_joined", { worker: w.id, model: w.model });
      this.send(peer, { type: "registered", id: w.id });
      this.broadcastStats(); this.dispatch();
    } else if (m.role === "client") {
      if (this.count(this.clients, peer.ip) >= this.lim.maxClientsPerIp) { this.send(peer, { type: "error", code: "too_many_clients", message: "Too many chat tabs from your network" }); return this.drop(peer, 1008, "too many clients"); }
      if (this.opts.verifyHuman) {
        peer.role = "verifying";
        const ok = await this.opts.verifyHuman(typeof m.turnstile === "string" ? m.turnstile : undefined, peer.address).catch(() => false);
        if ((peer.role as string) === "closed") return;
        if (!ok) { this.send(peer, { type: "error", code: "human_check", message: "Human check failed. Reload the page." }); return this.drop(peer, 1008, "human check"); }
      }
      const c: ClientEntry = { peer }; peer.role = "client"; peer.client = c; this.clients.add(c);
      this.send(peer, this.stats()); this.sendCredits(peer);
    } else {
      this.drop(peer, 1008, "bad role");
    }
  }

  private clientMsg(peer: Peer, m: any): void {
    const c = peer.client!;
    if (m.type === "cancel") { if (c.job) this.cancelJob(c.job, "cancelled"); return; }
    if (m.type !== "chat") return;
    this.metrics.inc("chat_requests");
    const err = (code: string, message: string, extra: object = {}) => {
      this.metrics.recordError(code);
      this.log("info", "request_rejected", { peer: peer.id, code });
      this.send(peer, { type: "error", code, message, ...extra });
    };
    if (c.job) return err("busy", "Wait for the current answer to finish.");
    if (typeof m.model !== "string" || !MODEL_IDS.has(m.model)) return err("bad_model", "Unknown model");
    const v = validateChat(m);
    if (!v.ok) return err("bad_request", v.message);
    const now = this.now();
    const wait = this.ipLimiter.take(peer.ip, now) || (peer.account ? this.ipLimiter.take(`account ${peer.account}`, now) : 0) || this.connLimiter.take(peer.id, now);
    if (wait) return err("rate_limited", "Slow down a little.", { retryAfterMs: wait });
    let inflight = 0;
    for (const cl of this.clients) if ((cl.peer.ip === peer.ip || (peer.account && cl.peer.account === peer.account)) && cl.job) inflight++;
    if (inflight >= this.lim.maxInflightPerIp) return err("rate_limited", "Too many requests in progress.");
    if (![...this.workers.values()].some((w) => w.model === m.model && isHealthy(w, now))) return err("no_workers", "Nobody is sharing this model right now.");
    if (this.queue.length >= this.lim.queueMax) return err("busy", "The queue is full. Try again soon.");
    const job: Job = { id: crypto.randomUUID(), client: c, model: m.model, messages: v.messages, queuedAt: now, dispatchedAt: 0, gotFirst: false, chars: 0, attempts: 0, tried: new Set(), firstAt: 0 };
    if (this.opts.credits) {
      const r = this.opts.credits.charge(peer, this.cost(job.model));
      if (!r) return err("no_credits", peer.account ? "You are out of credits for now. Share a device to earn more, wait for tomorrow's free ones, or run the model on this device." : "You have used today's free messages. Run the model on this device for free, or sign in and share a device to earn credits.");
      job.receipt = r; this.sendCredits(peer);
    }
    c.job = job; this.queue.push(job);
    this.log("info", "job_queued", { job: job.id, model: job.model, queueDepth: this.queue.length });
    this.send(peer, { type: "queued", position: this.queue.length });
    this.dispatch();
  }

  private dispatch(): void {
    const now = this.now();
    for (let i = 0; i < this.queue.length; ) {
      const j = this.queue[i];
      const w = pickWorker(this.workers.values(), j.model, now, j.tried);
      if (!w) { i++; continue; }
      this.queue.splice(i, 1);
      w.inflight++; j.worker = w; j.dispatchedAt = now; j.gotFirst = false; j.chars = 0;
      this.jobs.set(j.id, j);
      this.metrics.queueWait.observe(now - j.queuedAt);
      // Stuck-worker guard: a donor that never produces a first token is retried elsewhere.
      j.timer = setTimeout(() => this.retryOrFail(j, "timeout", "The device answering took too long."), this.lim.firstTokenTimeoutMs);
      this.log("info", "job_dispatched", { job: j.id, worker: w.id, model: j.model, queueWaitMs: now - j.queuedAt, attempt: j.attempts });
      const { thinks, maxOutputTokens } = this.outputLimits(j.model);
      // DeepSeek's model card says not to use a system prompt with R1 models.
      this.send(w.peer, { type: "job", id: j.id, messages: thinks ? j.messages : [{ role: "system", content: SYSTEM_PROMPT }, ...j.messages], maxTokens: maxOutputTokens });
      this.send(j.client.peer, { type: "routed" });
    }
  }

  private workerMsg(peer: Peer, m: any): void {
    const w = peer.worker!;
    w.lastSeen = this.now();
    if (m.type === "heartbeat") return;
    if (typeof m.id !== "string") return;
    const check = w.check;
    if (check && check.id === m.id) {
      if (m.type === "delta" && typeof m.text === "string") check.text = (check.text + m.text).slice(0, this.outputLimits(w.model).maxOutputChars);
      else if (m.type === "done") this.endCheck(w, check.text);
      else if (m.type === "error") this.endCheck(w, null);
      return;
    }
    const job = this.jobs.get(m.id);
    if (!job || job.worker !== w) return;
    if (m.type === "delta") {
      if (typeof m.text !== "string") return;
      const text = m.text.slice(0, this.lim.maxDeltaChars);
      if (!job.gotFirst) {
        const t = this.now(); job.gotFirst = true; job.firstAt = t; updateLatency(w, t - job.dispatchedAt);
        this.metrics.ttft.observe(t - job.dispatchedAt);
        if (job.timer) clearTimeout(job.timer);
        job.timer = setTimeout(() => this.failJob(job, "timeout", "The device answering took too long."), this.outputLimits(job.model).jobTimeoutMs);
      }
      job.chars += text.length;
      this.send(job.client.peer, { type: "delta", text });
      if (job.chars > this.outputLimits(job.model).maxOutputChars) { this.send(w.peer, { type: "cancel", id: job.id }); this.complete(job, { truncated: true }); }
    } else if (m.type === "done") {
      const tps = typeof m.tokensPerSec === "number" && isFinite(m.tokensPerSec) ? Math.max(0, Math.min(1000, m.tokensPerSec)) : undefined;
      this.complete(job, { tokensPerSec: tps, ...(m.truncated === true && { truncated: true }) });
    } else if (m.type === "error") {
      this.retryOrFail(job, "worker_error", "The device answering hit an error. Try again.");
    }
  }

  /** Detach a running job from its worker without touching the client. */
  private release(job: Job): void {
    if (job.timer) clearTimeout(job.timer);
    this.jobs.delete(job.id);
    if (job.worker) job.worker.inflight = Math.max(0, job.worker.inflight - 1);
    job.worker = undefined;
  }
  /** Release a running job's resources. Does not notify the client. */
  private finish(job: Job): void {
    this.release(job);
    job.client.job = undefined;
    this.dispatch();
  }
  private complete(job: Job, extra: { tokensPerSec?: number; truncated?: boolean }): void {
    const now = this.now(), wid = job.worker?.id, w = job.worker;
    this.settle(job);
    this.metrics.e2e.observe(now - job.queuedAt); this.metrics.recordSuccess();
    if (job.worker) job.worker.served++;
    if (extra.truncated) this.metrics.inc("chat_truncated");
    this.log("info", "job_done", { job: job.id, worker: wid, model: job.model, ttftMs: job.firstAt ? job.firstAt - job.dispatchedAt : null, totalMs: now - job.queuedAt, chars: job.chars, attempts: job.attempts, ...extra });
    if (w && w.checkIn <= 0 && !w.check) this.startCheck(w); // before finish(), which hands out the next real job
    this.finish(job); this.send(job.client.peer, { type: "done", ...extra });
  }
  private failJob(job: Job, code: string, message: string): void {
    const w = job.worker;
    if (w) this.send(w.peer, { type: "cancel", id: job.id });
    this.finish(job);
    job.worker = w; this.reportError(job, code, message); job.worker = undefined;
  }
  /** Worker-side fault. Retry (from scratch) on a different donor, up to this.lim.maxRetries; then tell the user. */
  private retryOrFail(job: Job, code: string, message: string): void {
    if (job.attempts >= this.lim.maxRetries) return this.failJob(job, code, message);
    const w = job.worker;
    if (w) { this.send(w.peer, { type: "cancel", id: job.id }); job.tried.add(w.id); }
    this.release(job);
    this.requeue(job, code);
    this.dispatch();
  }
  private requeue(job: Job, reason: string): void {
    const midStream = job.gotFirst;
    job.attempts++; this.queue.unshift(job);
    this.metrics.inc("failovers"); if (midStream) this.metrics.inc("failovers_mid_stream");
    this.log("warn", "job_failover", { job: job.id, model: job.model, reason, attempt: job.attempts, midStream });
    if (midStream) { job.gotFirst = false; job.chars = 0; this.send(job.client.peer, { type: "restart" }); } // client discards the partial answer
    this.send(job.client.peer, { type: "queued", position: 1, retry: true });
  }
  private cancelJob(job: Job, _why: string): void {
    const qi = this.queue.indexOf(job);
    if (qi >= 0) { this.queue.splice(qi, 1); job.client.job = undefined; this.settle(job, false); this.metrics.inc("chat_cancelled"); this.send(job.client.peer, { type: "done", cancelled: true }); return; }
    if (job.worker) this.send(job.worker.peer, { type: "cancel", id: job.id });
    this.metrics.inc("chat_cancelled");
    this.settle(job);
    const client = job.client; this.finish(job);
    this.send(client.peer, { type: "done", cancelled: true });
  }

  private cleanup(peer: Peer): void {
    if (peer.role === "closed") return;
    const role = peer.role; peer.role = "closed"; this.peers.delete(peer);
    if (role === "worker" && peer.worker) {
      const w = peer.worker; this.workers.delete(w.id);
      if (w.check) { clearTimeout(w.check.timer); this.opts.credits?.forfeit(peer.account!, w.unchecked); } // leaving mid-check is not a way to keep them
      this.metrics.inc("workers_lost"); this.log("info", "worker_left", { worker: w.id, model: w.model, inflight: w.inflight });
      for (const j of [...this.jobs.values()]) {
        if (j.worker !== w) continue;
        if (j.timer) clearTimeout(j.timer);
        this.jobs.delete(j.id); j.worker = undefined; j.tried.add(w.id);
        if (j.attempts < this.lim.maxRetries) this.requeue(j, "worker_lost"); // retry on another donor; a partial answer is discarded via "restart"
        else { j.client.job = undefined; this.reportError(j, "worker_lost", "The device answering went offline. Try again."); }
      }
      this.broadcastStats(); this.dispatch();
    } else if (role === "client" && peer.client) {
      const c = peer.client; this.clients.delete(c);
      if (c.job) {
        const qi = this.queue.indexOf(c.job);
        if (qi >= 0) { this.queue.splice(qi, 1); this.settle(c.job, false); }
        else { this.settle(c.job); if (c.job.worker) this.send(c.job.worker.peer, { type: "cancel", id: c.job.id }); this.finish(c.job); }
      }
    }
  }
}
