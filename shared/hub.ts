import { HEARTBEAT_TIMEOUT_MS, isHealthy, pickWorker, updateLatency, type WorkerInfo } from "./balancer.js";
import { LIMITS, SlidingWindow, cleanName, netOf, type Limits } from "./limits.js";
import { ALL_MODELS, MODELS, type ModelInfo } from "./models.js";
import { nullLogger, type LogFn } from "./log.js";
import { MAX_OFFER_GB, SplitGroup } from "./split.js";
import { Metrics, summarize, toPrometheus } from "./metrics.js";

/** Minimal transport so the same Hub runs under Node (ws) and Cloudflare Durable Objects. */
export interface Conn { send(data: string): void; close(code?: number, reason?: string): void }
export interface Session { message(raw: string): void; close(): void }
export interface HubOptions {
  /** Called for each new chat client. Return false to reject (e.g. failed Turnstile check). */
  verifyHuman?: (token: string | undefined, ip: string) => Promise<boolean>;
  now?: () => number;
  /** Structured event sink. Events carry ids, counts and timings only, never chats, not even sealed ones. */
  log?: LogFn;
  /** Checked for sharing devices and chat users alike before they can do anything. `code` is what they typed. */
  authorize?: (code: string | undefined, ip: string) => Promise<true | { code: string; message: string }>;
  /** Overrides for LIMITS. Locked rooms raise the per-IP caps because a household or classroom shares one IP. */
  limits?: Partial<Limits>;
  /** The only model this hub runs. Without it, every model in models.ts is allowed. */
  model?: string;
  /** Called when devices come or go, and every few seconds while anyone is connected, plus once after the last one leaves. */
  onChange?: () => void;
}

interface Peer {
  id: string; conn: Conn;
  ip: string;  // the key for per-IP limits, see netOf
  addr: string; // the real address, only for the human check
  since: number; msgs: number; msgsSince: number;
  role: "new" | "verifying" | "worker" | "client" | "closed";
  worker?: WorkerEntry; client?: ClientEntry;
}
interface WorkerEntry extends WorkerInfo { peer: Peer; name: string; served: number; tab: string; mid: string; offerGB: number; key: string; send(o: object): void }
/** A device that stopped by itself. Kept in the list for a while so people can see why it is gone. */
interface Sleeper { id: string; name: string; model: string; served: number; since: number; state: "asleep" | "silent" }
const SLEEPER_MS = 10 * 60_000, MAX_SLEEPERS = 20;
interface ClientEntry { peer: Peer; job?: Job }
interface Job {
  id: string; client: ClientEntry; model: string;
  worker?: WorkerEntry; queuedAt: number; dispatchedAt: number;
  sent: boolean; gotFirst: boolean; pieces: number; attempts: number; tried: Set<string>; firstAt: number; timer?: ReturnType<typeof setTimeout>;
}

async function groupId(tab: string): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(tab))); return [...d.slice(0, 8)].map((x) => x.toString(16).padStart(2, "0")).join("");
}

const KEY_RE = /^[A-Za-z0-9_-]{87}$/, BOX_RE = /^[A-Za-z0-9_-]{38,}$/; // a P-256 public key; 12 bytes of nonce plus 16 of proof is the least a box can be
const isBox = (v: unknown, max: number): v is string => typeof v === "string" && v.length <= max && BOX_RE.test(v);

/**
 * Chats pass through here sealed (web/seal.js): the Hub picks a computer and carries boxes it has no key for.
 * A question stays in the asker's browser until a computer is picked, and boxes are passed on at once, never kept, logged or stored.
 */
export class Hub {
  private workers = new Map<string, WorkerEntry>();
  private sleepers = new Map<string, Sleeper>(); // by tab
  private clients = new Set<ClientEntry>();
  private queue: Job[] = [];
  private jobs = new Map<string, Job>();
  private lim: Limits;
  private ipLimiter: SlidingWindow;
  private connLimiter: SlidingWindow;
  private peers = new Set<Peer>();
  private sweeper?: ReturnType<typeof setInterval>;
  readonly metrics: Metrics;
  private models: ModelInfo[];
  private toldPeople = 0;
  private log: LogFn;
  /** Set when this hub runs one model split across its computers. */
  private split?: SplitGroup<WorkerEntry>;
  private telling?: ReturnType<typeof setTimeout>;

  constructor(private opts: HubOptions = {}) {
    this.lim = { ...LIMITS, ...opts.limits };
    this.ipLimiter = new SlidingWindow(this.lim.perIpPerMin, 60_000);
    this.connLimiter = new SlidingWindow(this.lim.perConnPerMin, 60_000);
    this.metrics = new Metrics(() => this.now());
    this.log = opts.log ?? nullLogger;
    this.models = opts.model ? ALL_MODELS.filter((m) => m.id === opts.model) : MODELS;
    if (opts.model && this.models[0]?.split) this.split = new SplitGroup(() => this.now(), () => this.splitChanged());
  }
  private now(): number { return (this.opts.now ?? Date.now)(); }

  connect(conn: Conn, ip: string): Session {
    const peer: Peer = { id: crypto.randomUUID().slice(0, 8), conn, ip: netOf(ip), addr: ip, role: "new", since: this.now(), msgs: 0, msgsSince: this.now() };
    let open = 0; for (const p of this.peers) if (p.ip === peer.ip) open++;
    if (open >= this.lim.maxWorkersPerIp + this.lim.maxClientsPerIp + 10) { // the 10 are for tabs still joining
      this.send(peer, { type: "error", code: "too_many_clients", message: "Too many connections from your network" }); this.drop(peer, 1008, "too many connections");
      return { message: () => {}, close: () => {} };
    }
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
      if (now - w.lastSeen > HEARTBEAT_TIMEOUT_MS) { this.log("warn", "worker_heartbeat_timeout", { worker: w.id, silentMs: now - w.lastSeen }); this.rest(w, "silent"); this.metrics.inc("worker_heartbeat_timeouts"); this.drop(w.peer, 1001, "heartbeat timeout"); }
    }
    // Without this, silent connections pile up for free, and one is enough to keep a room from ever expiring.
    for (const p of [...this.peers]) if ((p.role === "new" && now - p.since > this.lim.helloTimeoutMs) || (p.role === "verifying" && now - p.since > 3 * this.lim.helloTimeoutMs)) this.drop(p, 1008, "no hello");
    for (const [k, s] of this.sleepers) if (now - s.since > SLEEPER_MS) this.sleepers.delete(k);
    for (const j of [...this.queue]) {
      if (now - j.queuedAt > this.lim.queueTimeoutMs) {
        this.queue.splice(this.queue.indexOf(j), 1);
        j.client.job = undefined;
        this.reportError(j, "timeout", "Nobody was free in time. Try again.");
      }
    }
    this.split?.sweep();
    this.ipLimiter.sweep(now); this.connLimiter.sweep(now);
    if (this.clients.size !== this.toldPeople) this.broadcastStats(); else this.opts.onChange?.();
    if (this.peers.size === 0 && this.sweeper) { clearInterval(this.sweeper); this.sweeper = undefined; }
  }

  stats() {
    const now = this.now();
    return {
      type: "stats",
      queued: this.queue.length,
      people: this.clients.size,
      ...(this.split && { split: this.split.view() }),
      models: this.models.map((m) => {
        const ws = [...this.workers.values()].filter((w) => w.model === m.id && isHealthy(w, now));
        return { id: m.id, workers: ws.length, busy: ws.filter((w) => w.inflight > 0).length };
      }),
    };
  }

  /** Operational snapshot for /api/status. Contains no prompts, replies or IP addresses. */
  status() {
    const now = this.now();
    const ws = [...this.workers.values()];
    const healthy = ws.filter((w) => isHealthy(w, now));
    return {
      ok: true,
      uptimeSeconds: Math.round((now - this.metrics.startedAt) / 1000),
      workers: {
        connected: ws.length, healthy: healthy.length, busy: healthy.filter((w) => w.inflight > 0).length,
        byModel: this.models.map((x) => ({ id: x.id, label: x.label, healthy: healthy.filter((w) => w.model === x.id).length })).filter((x) => x.healthy > 0),
      },
      clients: this.clients.size,
      queueDepth: this.queue.length,
      inflight: this.jobs.size,
      ...summarize(this.metrics),
    };
  }
  /** Just the numbers for the list of rooms. Asked for on every change, so it leaves out the timings, which need sorting. */
  live() {
    const now = this.now(); let devices = 0, busy = 0; for (const w of this.workers.values()) if (isHealthy(w, now)) { devices++; if (w.inflight > 0) busy++; }
    return { devices, busy, people: this.clients.size, queued: this.queue.length, inflight: this.jobs.size };
  }
  /** Per-device view, for people in the room. */
  devices() {
    const now = this.now();
    return [
      ...[...this.workers.values()].map((w) => ({ id: w.id, name: w.name, model: w.model, state: !isHealthy(w, now) ? "silent" as const : w.inflight > 0 ? "busy" as const : "idle" as const, served: w.served, latencyMs: w.served ? Math.round(w.latencyMs) : null, ...(this.split && { offerGB: w.offerGB, place: this.split.place(w.mid) }) })),
      ...[...this.sleepers.values()].map(({ since: _since, ...s }) => ({ ...s, latencyMs: null })),
    ];
  }
  get connected(): number { return this.peers.size; }
  /** Tell everyone why, then disconnect them (room locked, room deleted). */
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
  private reportError(job: Job, code: string, message: string): void {
    this.metrics.recordError(code);
    this.log(code === "bad_request" ? "info" : "warn", "request_failed", { job: job.id, model: job.model, code, attempts: job.attempts, worker: job.worker?.id });
    this.send(job.client.peer, { type: "error", code, message });
  }
  private allowed(model: string): boolean { return this.models.some((m) => m.id === model); }
  /** Remember why a device stopped, until it comes back or some time passes. */
  private rest(w: WorkerEntry, state: Sleeper["state"]): void {
    if (this.sleepers.size >= MAX_SLEEPERS) this.sleepers.delete(this.sleepers.keys().next().value!);
    this.sleepers.set(w.tab, { id: w.id, name: w.name, model: w.model, served: w.served, since: this.now(), state });
  }
  private ensureSweeper(): void {
    if (!this.sweeper) this.sweeper = setInterval(() => this.sweep(), 5_000);
  }
  private send(peer: Peer, obj: object): void { this.sendText(peer, JSON.stringify(obj)); }
  private sendText(peer: Peer, text: string): void { try { peer.conn.send(text); } catch { /* socket gone */ } }
  private drop(peer: Peer, code: number, reason: string): void {
    try { peer.conn.close(code, reason); } catch { /* already closed */ }
    this.cleanup(peer);
  }
  /** A group reports often while it loads, so chat tabs hear about it at most every 300 ms. Waiting chats start straight away. */
  private splitChanged(): void {
    for (const w of this.workers.values()) w.maxConcurrent = this.split!.slots(w);
    this.dispatch();
    this.telling ??= setTimeout(() => { this.telling = undefined; if (this.peers.size) this.broadcastStats(); }, 300);
  }
  private broadcastStats(): void {
    const s = JSON.stringify(this.stats()); this.toldPeople = this.clients.size; // everyone hears the same, so it is written out once
    for (const c of this.clients) this.sendText(c.peer, s);
    this.opts.onChange?.();
  }
  /** A model's own output limits where it has them, otherwise the defaults. */
  private outputLimits(model: string): Pick<Limits, "maxOutputTokens" | "jobTimeoutMs"> {
    const m = ALL_MODELS.find((x) => x.id === model);
    return { maxOutputTokens: m?.maxOutputTokens ?? this.lim.maxOutputTokens, jobTimeoutMs: m?.jobTimeoutMs ?? this.lim.jobTimeoutMs };
  }
  private count(set: Iterable<{ peer: Peer }>, ip: string): number {
    let n = 0; for (const e of set) if (e.peer.ip === ip) n++; return n;
  }

  private async handle(peer: Peer, raw: string): Promise<void> {
    if (peer.role === "closed") return;
    const now = this.now(); if (now - peer.msgsSince > 10_000) { peer.msgsSince = now; peer.msgs = 0; }
    if (++peer.msgs > (peer.role === "worker" ? this.lim.maxWorkerMsgsPer10s : this.lim.maxMsgsPer10s)) { this.metrics.inc("connections_flooding"); return this.drop(peer, 1008, "too many messages"); }
    if (peer.role === "verifying") return;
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
      const ok = await this.opts.authorize(typeof m.code === "string" ? m.code : undefined, peer.ip).catch(() => ({ code: "internal", message: "Something went wrong. Try again." }));
      if ((peer.role as string) === "closed") return;
      if (ok !== true) { this.send(peer, { type: "error", ...ok }); return this.drop(peer, 1008, ok.code); }
      peer.role = "new";
    }
    if (m.role === "worker") {
      if (typeof m.model !== "string" || !this.allowed(m.model)) { this.send(peer, { type: "error", code: "bad_model", message: "Unknown model" }); return this.drop(peer, 1008, "bad model"); }
      if (this.count(this.workers.values(), peer.ip) >= this.lim.maxWorkersPerIp) { this.send(peer, { type: "error", code: "too_many_workers", message: "Too many sharing tabs from your network" }); return this.drop(peer, 1008, "too many workers"); }
      const offerGB = typeof m.offerGB === "number" && m.offerGB > 0 && m.offerGB <= MAX_OFFER_GB ? m.offerGB : 0;
      if (this.split && !offerGB) { this.send(peer, { type: "error", code: "bad_model", message: "The page couldn't tell how much graphics memory this computer has. Reload it and try again." }); return this.drop(peer, 1008, "bad offer"); }
      // No key means a page from before chats were sealed. bad_model is an error those pages stop at instead of retrying.
      if (typeof m.key !== "string" || !KEY_RE.test(m.key)) { this.send(peer, { type: "error", code: "bad_model", message: "This page is out of date. Reload it to keep helping." }); return this.drop(peer, 1008, "no key"); }
      const tab = typeof m.tab === "string" ? m.tab.slice(0, 40) : this.split ? crypto.randomUUID() : peer.id;
      // The same tab keeps its place in the group when it reconnects. Others see only this hash, so they can't pose as it.
      if (this.split) peer.role = "verifying"; // nothing else is accepted while the hash is worked out
      const mid = this.split ? await groupId(tab) : ""; if ((peer.role as string) === "closed") return;
      if (this.count(this.workers.values(), peer.ip) >= this.lim.maxWorkersPerIp) { this.send(peer, { type: "error", code: "too_many_workers", message: "Too many sharing tabs from your network" }); return this.drop(peer, 1008, "too many workers"); } // others may have joined meanwhile
      const w: WorkerEntry = { id: peer.id, model: m.model, inflight: 0, maxConcurrent: this.split ? 0 : 1, mid, offerGB, key: m.key, send: (o) => this.send(peer, o), latencyMs: 1000, lastSeen: this.now(), peer, name: cleanName(m.name, "Unnamed device"), served: 0, tab };
      w.served = this.sleepers.get(w.tab)?.served ?? 0; this.sleepers.delete(w.tab);
      peer.role = "worker"; peer.worker = w; this.workers.set(w.id, w);
      this.metrics.inc("workers_registered"); this.log("info", "worker_joined", { worker: w.id, model: w.model });
      this.send(peer, { type: "registered", id: w.id });
      const old = this.split?.join(mid, w, m.linked === true, m.leading === true);
      if (old) this.drop(old.peer, 1000, "replaced by a newer connection");
      this.broadcastStats(); this.dispatch();
    } else if (m.role === "client") {
      const full = () => {
        if (this.count(this.clients, peer.ip) < this.lim.maxClientsPerIp) return false;
        this.send(peer, { type: "error", code: "too_many_clients", message: "Too many chat tabs from your network" }); this.drop(peer, 1008, "too many clients"); return true;
      };
      if (full()) return;
      if (this.opts.verifyHuman) {
        peer.role = "verifying";
        const ok = await this.opts.verifyHuman(typeof m.turnstile === "string" ? m.turnstile : undefined, peer.addr).catch(() => false);
        if ((peer.role as string) === "closed") return;
        if (!ok) { this.send(peer, { type: "error", code: "human_check", message: "Human check failed. Reload the page." }); return this.drop(peer, 1008, "human check"); }
        if (full()) return; // others may have joined during the check
      }
      const c: ClientEntry = { peer }; peer.role = "client"; peer.client = c; this.clients.add(c);
      this.send(peer, this.stats());
    } else {
      this.drop(peer, 1008, "bad role");
    }
  }

  private clientMsg(peer: Peer, m: any): void {
    const c = peer.client!;
    if (m.type === "cancel") { if (c.job) this.cancelJob(c.job, "cancelled"); return; }
    if (m.type === "question") return this.deliver(c.job, m);
    if (m.type !== "chat") return;
    this.metrics.inc("chat_requests");
    const err = (code: string, message: string, extra: object = {}) => {
      this.metrics.recordError(code);
      this.log("info", "request_rejected", { peer: peer.id, code });
      this.send(peer, { type: "error", code, message, ...extra });
    };
    if (c.job) return err("busy", "Wait for the current answer to finish.");
    if (typeof m.model !== "string" || !this.allowed(m.model)) return err("bad_model", "Unknown model");
    if (m.messages !== undefined) return err("bad_request", "This page is out of date. Reload it and ask again."); // chats are only accepted sealed
    const now = this.now();
    const wait = this.ipLimiter.take(peer.ip, now) || this.connLimiter.take(peer.id, now);
    if (wait) return err("rate_limited", "Slow down a little.", { retryAfterMs: wait });
    let inflight = 0;
    for (const cl of this.clients) if (cl.peer.ip === peer.ip && cl.job) inflight++;
    if (inflight >= this.lim.maxInflightPerIp) return err("rate_limited", "Too many requests in progress.");
    if (this.split && !this.split.ready) return err("no_workers", "The model isn't loaded yet.");
    if (![...this.workers.values()].some((w) => w.model === m.model && isHealthy(w, now))) return err("no_workers", "Nobody is sharing this model right now.");
    if (this.queue.length >= this.lim.queueMax) return err("busy", "The queue is full. Try again soon.");
    const job: Job = { id: crypto.randomUUID(), client: c, model: m.model, queuedAt: now, dispatchedAt: 0, sent: false, gotFirst: false, pieces: 0, attempts: 0, tried: new Set(), firstAt: 0 };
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
      w.inflight++; j.worker = w; j.dispatchedAt = now; j.sent = false; j.gotFirst = false; j.pieces = 0;
      this.jobs.set(j.id, j);
      this.metrics.queueWait.observe(now - j.queuedAt);
      j.timer = setTimeout(() => this.failJob(j, "question_timeout", "Your question didn't arrive in time. Try again."), this.lim.questionTimeoutMs);
      this.log("info", "job_dispatched", { job: j.id, worker: w.id, model: j.model, queueWaitMs: now - j.queuedAt, attempt: j.attempts });
      this.send(j.client.peer, { type: "routed", to: w.id, key: w.key }); // their page seals the question to this computer's key
    }
  }
  /** The sealed question for the computer that was just picked. */
  private deliver(j: Job | undefined, m: any): void {
    const w = j?.worker; if (!j || !w || j.sent || m.to !== w.id) return; // meant for a computer that has left since
    if (typeof m.key !== "string" || !KEY_RE.test(m.key) || !isBox(m.box, this.lim.maxQuestionBox)) return this.failJob(j, "bad_request", "That question couldn't be sent. Reload the page and try again.");
    j.sent = true; j.dispatchedAt = this.now(); if (j.timer) clearTimeout(j.timer);
    // Stuck-worker guard: a donor that never produces a first token is retried elsewhere.
    j.timer = setTimeout(() => this.retryOrFail(j, "timeout", "The device answering took too long."), this.lim.firstTokenTimeoutMs);
    this.send(w.peer, { type: "job", id: j.id, key: m.key, box: m.box, maxTokens: this.outputLimits(j.model).maxOutputTokens, ...(this.split && { chat: j.client.peer.id }) });
  }
  private stopWorker(job: Job): void { if (job.worker && job.sent) this.send(job.worker.peer, { type: "cancel", id: job.id }); }

  private workerMsg(peer: Peer, m: any): void {
    const w = peer.worker!;
    w.lastSeen = this.now();
    if (m.type === "heartbeat") return;
    // The browser is about to freeze the tab: hand its work to another device now, not after the heartbeat timeout.
    if (m.type === "sleeping") { this.rest(w, "asleep"); this.metrics.inc("workers_slept"); return this.drop(peer, 1000, "asleep"); }
    if (this.split?.message(w.mid, m)) return;
    if (typeof m.id !== "string") return;
    const job = this.jobs.get(m.id);
    if (!job || job.worker !== w || !job.sent) return;
    if (m.type === "delta") {
      if (!isBox(m.box, this.lim.maxAnswerBox)) return; // an empty piece must not count as "started answering"
      if (!job.gotFirst) {
        const t = this.now(); job.gotFirst = true; job.firstAt = t; updateLatency(w, t - job.dispatchedAt);
        this.metrics.ttft.observe(t - job.dispatchedAt);
        if (job.timer) clearTimeout(job.timer);
        job.timer = setTimeout(() => this.failJob(job, "timeout", "The device answering took too long."), this.outputLimits(job.model).jobTimeoutMs);
      }
      this.send(job.client.peer, { type: "delta", box: m.box });
      if (++job.pieces >= 2 * this.outputLimits(job.model).maxOutputTokens) { this.stopWorker(job); this.complete(job, { truncated: true }); } // one piece is about one token
    } else if (m.type === "done") {
      if (!job.pieces) return this.retryOrFail(job, "worker_error", "The device answering sent nothing back. Try again."); // broken or fake: let another device try
      const tps = typeof m.tokensPerSec === "number" && isFinite(m.tokensPerSec) ? Math.max(0, Math.min(1000, m.tokensPerSec)) : undefined;
      this.complete(job, { tokensPerSec: tps, ...(m.truncated === true && { truncated: true }) }, isBox(m.box, this.lim.maxAnswerBox) ? m.box : undefined);
    } else if (m.type === "error" && m.unopened === true) { // sealed for another key or with another room code: asking someone else hides the problem
      this.failJob(job, "unopened", "The computer that was picked couldn't open your question, so nobody read it. The lock may have been swapped on the way. Reload the page and try again.");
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
  private complete(job: Job, extra: { tokensPerSec?: number; truncated?: boolean }, box?: string): void {
    const now = this.now(), wid = job.worker?.id;
    this.metrics.e2e.observe(now - job.queuedAt); this.metrics.recordSuccess();
    if (job.worker) job.worker.served++;
    if (extra.truncated) this.metrics.inc("chat_truncated");
    this.log("info", "job_done", { job: job.id, worker: wid, model: job.model, ttftMs: job.firstAt ? job.firstAt - job.dispatchedAt : null, totalMs: now - job.queuedAt, pieces: job.pieces, attempts: job.attempts, ...extra });
    this.finish(job); this.send(job.client.peer, { type: "done", ...extra, box });
  }
  private failJob(job: Job, code: string, message: string): void {
    const w = job.worker;
    this.stopWorker(job); this.finish(job);
    job.worker = w; this.reportError(job, code, message); job.worker = undefined;
  }
  /** Worker-side fault. Retry (from scratch) on a different donor, up to this.lim.maxRetries; then tell the user. */
  private retryOrFail(job: Job, code: string, message: string): void {
    if (job.attempts >= this.lim.maxRetries) return this.failJob(job, code, message);
    const w = job.worker;
    if (w) { this.stopWorker(job); job.tried.add(w.id); }
    this.release(job);
    this.requeue(job, code);
    this.dispatch();
  }
  private requeue(job: Job, reason: string): void {
    const midStream = job.gotFirst;
    job.attempts++; this.queue.unshift(job);
    this.metrics.inc("failovers"); if (midStream) this.metrics.inc("failovers_mid_stream");
    this.log("warn", "job_failover", { job: job.id, model: job.model, reason, attempt: job.attempts, midStream });
    if (midStream) { job.gotFirst = false; job.pieces = 0; this.send(job.client.peer, { type: "restart" }); } // client discards the partial answer
    this.send(job.client.peer, { type: "queued", position: 1, retry: true });
  }
  private cancelJob(job: Job, _why: string): void {
    const qi = this.queue.indexOf(job);
    if (qi >= 0) { this.queue.splice(qi, 1); job.client.job = undefined; this.metrics.inc("chat_cancelled"); this.send(job.client.peer, { type: "done", cancelled: true }); return; }
    this.stopWorker(job);
    this.metrics.inc("chat_cancelled");
    const client = job.client; this.finish(job);
    this.send(client.peer, { type: "done", cancelled: true });
  }

  private cleanup(peer: Peer): void {
    if (peer.role === "closed") return;
    const role = peer.role; peer.role = "closed"; this.peers.delete(peer);
    if (role === "worker" && peer.worker) {
      const w = peer.worker; this.workers.delete(w.id); this.split?.leave(w.mid, w);
      this.metrics.inc("workers_lost"); this.log("info", "worker_left", { worker: w.id, model: w.model, inflight: w.inflight });
      for (const j of [...this.jobs.values()]) {
        if (j.worker !== w) continue;
        if (j.timer) clearTimeout(j.timer);
        this.jobs.delete(j.id); j.worker = undefined; j.tried.add(w.id);
        if (j.attempts < this.lim.maxRetries) this.requeue(j, "worker_lost"); // retry on another donor; a partial answer is discarded via "restart"
        else { j.client.job = undefined; this.reportError(j, "worker_lost", this.split ? "The computer leading this room left, so your answer was lost. Ask again once the model is back." : "The device answering went offline. Try again."); }
      }
      this.broadcastStats(); this.dispatch();
    } else if (role === "client" && peer.client) {
      const c = peer.client; this.clients.delete(c);
      this.split?.lead?.send({ type: "forget", chat: peer.id });
      if (c.job) {
        const qi = this.queue.indexOf(c.job);
        if (qi >= 0) this.queue.splice(qi, 1);
        else { this.stopWorker(c.job); this.finish(c.job); }
      }
    }
  }
}
