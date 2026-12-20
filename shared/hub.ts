import { HEARTBEAT_TIMEOUT_MS, isHealthy, pickWorker, updateLatency, type WorkerInfo } from "./balancer.js";
import { LIMITS, SlidingWindow, validateChat, type ChatTurn } from "./limits.js";
import { MODELS, MODEL_IDS, SYSTEM_PROMPT } from "./models.js";

/** Minimal transport so the same Hub runs under Node (ws) and Cloudflare Durable Objects. */
export interface Conn { send(data: string): void; close(code?: number, reason?: string): void }
export interface Session { message(raw: string): void; close(): void }
export interface HubOptions {
  /** Called for each new chat client. Return false to reject (e.g. failed Turnstile check). */
  verifyHuman?: (token: string | undefined, ip: string) => Promise<boolean>;
  now?: () => number;
}

interface Peer {
  id: string; conn: Conn; ip: string;
  role: "new" | "verifying" | "worker" | "client" | "closed";
  worker?: WorkerEntry; client?: ClientEntry;
}
interface WorkerEntry extends WorkerInfo { peer: Peer }
interface ClientEntry { peer: Peer; job?: Job }
interface Job {
  id: string; client: ClientEntry; model: string; messages: ChatTurn[];
  worker?: WorkerEntry; queuedAt: number; dispatchedAt: number;
  gotFirst: boolean; chars: number; attempts: number; timer?: ReturnType<typeof setTimeout>;
}

// NOTE: prompts and replies are only held in memory while a job runs. Nothing is logged or stored.
export class Hub {
  private workers = new Map<string, WorkerEntry>();
  private clients = new Set<ClientEntry>();
  private queue: Job[] = [];
  private jobs = new Map<string, Job>();
  private ipLimiter = new SlidingWindow(LIMITS.perIpPerMin, 60_000);
  private connLimiter = new SlidingWindow(LIMITS.perConnPerMin, 60_000);
  private peers = new Set<Peer>();
  private sweeper?: ReturnType<typeof setInterval>;

  constructor(private opts: HubOptions = {}) {}
  private now(): number { return (this.opts.now ?? Date.now)(); }

  connect(conn: Conn, ip: string): Session {
    const peer: Peer = { id: crypto.randomUUID().slice(0, 8), conn, ip, role: "new" };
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
      if (now - w.lastSeen > HEARTBEAT_TIMEOUT_MS) this.drop(w.peer, 1001, "heartbeat timeout");
    }
    for (const j of [...this.queue]) {
      if (now - j.queuedAt > LIMITS.queueTimeoutMs) {
        this.queue.splice(this.queue.indexOf(j), 1);
        j.client.job = undefined;
        this.send(j.client.peer, { type: "error", code: "timeout", message: "No donor was free in time. Try again." });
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

  // ---------- internals ----------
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
  private count(set: Iterable<{ peer: Peer }>, ip: string): number {
    let n = 0; for (const e of set) if (e.peer.ip === ip) n++; return n;
  }

  private async handle(peer: Peer, raw: string): Promise<void> {
    if (peer.role === "closed" || peer.role === "verifying") return;
    if (typeof raw !== "string" || raw.length > LIMITS.maxFrameChars) return this.drop(peer, 1009, "message too big");
    let m: any;
    try { m = JSON.parse(raw); } catch { return this.drop(peer, 1003, "bad json"); }
    if (!m || typeof m.type !== "string") return this.drop(peer, 1003, "bad message");
    if (peer.role === "new") return this.hello(peer, m);
    if (peer.role === "worker") return this.workerMsg(peer, m);
    return this.clientMsg(peer, m);
  }

  private async hello(peer: Peer, m: any): Promise<void> {
    if (m.type !== "hello") return this.drop(peer, 1008, "expected hello");
    if (m.role === "worker") {
      if (typeof m.model !== "string" || !MODEL_IDS.has(m.model)) { this.send(peer, { type: "error", code: "bad_model", message: "Unknown model" }); return this.drop(peer, 1008, "bad model"); }
      if (this.count(this.workers.values(), peer.ip) >= LIMITS.maxWorkersPerIp) { this.send(peer, { type: "error", code: "too_many_workers", message: "Too many donor tabs from your network" }); return this.drop(peer, 1008, "too many workers"); }
      const w: WorkerEntry = { id: peer.id, model: m.model, inflight: 0, maxConcurrent: 1, latencyMs: 1000, lastSeen: this.now(), peer };
      peer.role = "worker"; peer.worker = w; this.workers.set(w.id, w);
      this.send(peer, { type: "registered", id: w.id });
      this.broadcastStats(); this.dispatch();
    } else if (m.role === "client") {
      if (this.count(this.clients, peer.ip) >= LIMITS.maxClientsPerIp) { this.send(peer, { type: "error", code: "too_many_clients", message: "Too many chat tabs from your network" }); return this.drop(peer, 1008, "too many clients"); }
      if (this.opts.verifyHuman) {
        peer.role = "verifying";
        const ok = await this.opts.verifyHuman(typeof m.turnstile === "string" ? m.turnstile : undefined, peer.ip).catch(() => false);
        if ((peer.role as string) === "closed") return;
        if (!ok) { this.send(peer, { type: "error", code: "human_check", message: "Human check failed. Reload the page." }); return this.drop(peer, 1008, "human check"); }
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
    if (m.type !== "chat") return;
    const err = (code: string, message: string, extra: object = {}) => this.send(peer, { type: "error", code, message, ...extra });
    if (c.job) return err("busy", "Wait for the current answer to finish.");
    if (typeof m.model !== "string" || !MODEL_IDS.has(m.model)) return err("bad_model", "Unknown model");
    const v = validateChat(m);
    if (!v.ok) return err("bad_request", v.message);
    const now = this.now();
    const wait = this.ipLimiter.take(peer.ip, now) || this.connLimiter.take(peer.id, now);
    if (wait) return err("rate_limited", "Slow down a little.", { retryAfterMs: wait });
    let inflight = 0;
    for (const cl of this.clients) if (cl.peer.ip === peer.ip && cl.job) inflight++;
    if (inflight >= LIMITS.maxInflightPerIp) return err("rate_limited", "Too many requests in progress.");
    if (![...this.workers.values()].some((w) => w.model === m.model && isHealthy(w, now))) return err("no_workers", "No donors are online for this model right now.");
    if (this.queue.length >= LIMITS.queueMax) return err("busy", "The queue is full. Try again soon.");
    const job: Job = { id: crypto.randomUUID(), client: c, model: m.model, messages: v.messages, queuedAt: now, dispatchedAt: 0, gotFirst: false, chars: 0, attempts: 0 };
    c.job = job; this.queue.push(job);
    this.send(peer, { type: "queued", position: this.queue.length });
    this.dispatch();
  }

  private dispatch(): void {
    const now = this.now();
    for (let i = 0; i < this.queue.length; ) {
      const j = this.queue[i];
      const w = pickWorker(this.workers.values(), j.model, now);
      if (!w) { i++; continue; }
      this.queue.splice(i, 1);
      w.inflight++; j.worker = w; j.dispatchedAt = now; j.gotFirst = false; j.chars = 0;
      this.jobs.set(j.id, j);
      j.timer = setTimeout(() => this.failJob(j, "timeout", "The donor took too long."), LIMITS.jobTimeoutMs);
      this.send(w.peer, { type: "job", id: j.id, messages: [{ role: "system", content: SYSTEM_PROMPT }, ...j.messages], maxTokens: LIMITS.maxOutputTokens });
      this.send(j.client.peer, { type: "routed" });
    }
  }

  private workerMsg(peer: Peer, m: any): void {
    const w = peer.worker!;
    w.lastSeen = this.now();
    if (m.type === "heartbeat") return;
    if (typeof m.id !== "string") return;
    const job = this.jobs.get(m.id);
    if (!job || job.worker !== w) return;
    if (m.type === "delta") {
      if (typeof m.text !== "string") return;
      const text = m.text.slice(0, LIMITS.maxDeltaChars);
      if (!job.gotFirst) { job.gotFirst = true; updateLatency(w, this.now() - job.dispatchedAt); }
      job.chars += text.length;
      this.send(job.client.peer, { type: "delta", text });
      if (job.chars > LIMITS.maxOutputChars) { this.send(w.peer, { type: "cancel", id: job.id }); this.finish(job); this.send(job.client.peer, { type: "done", truncated: true }); }
    } else if (m.type === "done") {
      const tps = typeof m.tokensPerSec === "number" && isFinite(m.tokensPerSec) ? Math.max(0, Math.min(1000, m.tokensPerSec)) : undefined;
      this.finish(job); this.send(job.client.peer, { type: "done", tokensPerSec: tps });
    } else if (m.type === "error") {
      this.failJob(job, "worker_error", "The donor's browser hit an error. Try again.");
    }
  }

  /** Release a running job's resources. Does not notify the client. */
  private finish(job: Job): void {
    if (job.timer) clearTimeout(job.timer);
    this.jobs.delete(job.id);
    if (job.worker) job.worker.inflight = Math.max(0, job.worker.inflight - 1);
    job.worker = undefined;
    job.client.job = undefined;
    this.dispatch();
  }
  private failJob(job: Job, code: string, message: string): void {
    if (job.worker) this.send(job.worker.peer, { type: "cancel", id: job.id });
    const client = job.client; this.finish(job);
    this.send(client.peer, { type: "error", code, message });
  }
  private cancelJob(job: Job, _why: string): void {
    const qi = this.queue.indexOf(job);
    if (qi >= 0) { this.queue.splice(qi, 1); job.client.job = undefined; this.send(job.client.peer, { type: "done", cancelled: true }); return; }
    if (job.worker) this.send(job.worker.peer, { type: "cancel", id: job.id });
    const client = job.client; this.finish(job);
    this.send(client.peer, { type: "done", cancelled: true });
  }

  private cleanup(peer: Peer): void {
    if (peer.role === "closed") return;
    const role = peer.role; peer.role = "closed"; this.peers.delete(peer);
    if (role === "worker" && peer.worker) {
      const w = peer.worker; this.workers.delete(w.id);
      for (const j of [...this.jobs.values()]) {
        if (j.worker !== w) continue;
        if (j.timer) clearTimeout(j.timer);
        this.jobs.delete(j.id); j.worker = undefined;
        if (!j.gotFirst && j.attempts < 1) { // failover: nothing was sent yet, so retry on another donor
          j.attempts++; this.queue.unshift(j);
          this.send(j.client.peer, { type: "queued", position: 1, retry: true });
        } else {
          j.client.job = undefined;
          this.send(j.client.peer, { type: "error", code: "worker_lost", message: "The donor went offline mid-answer. Try again." });
        }
      }
      this.broadcastStats(); this.dispatch();
    } else if (role === "client" && peer.client) {
      const c = peer.client; this.clients.delete(c);
      if (c.job) {
        const qi = this.queue.indexOf(c.job);
        if (qi >= 0) this.queue.splice(qi, 1);
        else { if (c.job.worker) this.send(c.job.worker.peer, { type: "cancel", id: c.job.id }); this.finish(c.job); }
      }
    }
  }
}
