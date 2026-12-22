import { Metrics, summarize, toPrometheus } from "./metrics.js";
import { MODELS } from "./models.js";
import type { RoomCard, RoomLive, RoomReport } from "./rooms.js";

const STALE_MS = 60_000; // rooms report at least every 20 s while anyone is in them
const EMPTY: RoomLive = { devices: 0, busy: 0, people: 0, queued: 0, inflight: 0 };

/**
 * The list of rooms, like a torrent tracker: it knows which rooms exist and how busy they are, but
 * chats never pass through it. It also adds up every room's metrics for /status and /metrics.
 * Rooms send reports; saving the cards is up to the runtime.
 */
export class Directory {
  private cards = new Map<string, RoomCard>();
  private live = new Map<string, RoomLive & { at: number; steady?: boolean }>();
  readonly metrics: Metrics;
  constructor(saved: Iterable<RoomCard> = [], private now: () => number = Date.now, live: Iterable<[string, RoomLive]> = []) {
    for (const [id, l] of live) this.live.set(id, { ...l, at: 0, steady: true });
    for (const c of saved) this.cards.set(c.id, c);
    this.metrics = new Metrics(now);
  }
  get size(): number { return this.cards.size; }
  put(c: RoomCard): void { this.cards.set(c.id, c); }
  delete(id: string): void { this.cards.delete(id); this.live.delete(id); }
  report(id: string, r: RoomReport): void {
    if (!this.cards.has(id)) return; // deleted meanwhile
    this.live.set(id, { ...r.live, at: this.now(), steady: r.steady });
    if (r.metrics) this.metrics.merge(r.metrics);
  }
  private liveOf(id: string): RoomLive {
    const l = this.live.get(id); if (!l || (!l.steady && this.now() - l.at > STALE_MS)) return EMPTY;
    const { at: _at, steady: _steady, ...live } = l; return live;
  }
  /** Busiest first, then newest. */
  list(): (RoomCard & RoomLive)[] {
    return [...this.cards.values()].map((c) => ({ ...c, ...this.liveOf(c.id) })).sort((a, b) => b.devices - a.devices || b.people - a.people || b.createdAt - a.createdAt);
  }
  /** The whole site, for /api/status. Contains no prompts, replies, room names or IP addresses. */
  status() {
    const rooms = this.list(), sum = (k: keyof RoomLive) => rooms.reduce((n, r) => n + r[k], 0);
    return {
      ok: true,
      uptimeSeconds: Math.round((this.now() - this.metrics.startedAt) / 1000),
      rooms: { total: rooms.length, active: rooms.filter((r) => r.devices > 0).length, locked: rooms.filter((r) => r.locked).length },
      workers: {
        healthy: sum("devices"), busy: sum("busy"),
        byModel: MODELS.map((m) => ({ id: m.id, label: m.label, healthy: rooms.reduce((n, r) => n + (r.model === m.id ? r.devices : 0), 0) })).filter((m) => m.healthy > 0),
      },
      clients: sum("people"), queueDepth: sum("queued"), inflight: sum("inflight"),
      ...summarize(this.metrics),
    };
  }
  prometheus(): string {
    const s = this.status();
    return toPrometheus(this.metrics, {
      rooms: s.rooms.total, rooms_active: s.rooms.active, workers_healthy: s.workers.healthy, workers_busy: s.workers.busy,
      clients_connected: s.clients, queue_depth: s.queueDepth, jobs_inflight: s.inflight, uptime_seconds: s.uptimeSeconds,
    });
  }
}
