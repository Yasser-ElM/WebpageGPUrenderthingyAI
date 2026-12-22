/**
 * A tab's side of a room run by its own laptops. Keeps a direct connection to the Matchmaker and to the
 * Backup, runs the Matchmaker (the same Hub the server uses) when it is this tab's turn, and
 * reports a silent Matchmaker to the Introducer.
 *
 * Pages use `open()` in place of `new WebSocket()`. On a take-over that socket closes, and the
 * page's normal reconnect opens a new one, which leads to the new Matchmaker.
 */
import { Hub, type Session } from "./hub.js";
import { LOCKED_LIMITS } from "./limits.js";

/** One stream inside a direct connection. */
export interface Channel { send(data: string): void; close(): void; onmessage?: (data: string) => void; onclose?: () => void }
/** A direct connection to one other tab (web/rtc.js, or a fake in tests). */
export interface Link { note(data: unknown): void; channel(): Channel; beat(data: string): void; close(): void }
export interface LinkEvents { onnote(data: unknown): void; onopen(): void; onclose(): void; onbeat(data: string): void; onchannel(c: Channel): void }
export type MakeLink = (initiator: boolean, on: LinkEvents) => Link;
interface IntroSocket { send(data: string): void; close(): void; onopen: any; onmessage: any; onclose: any }

export interface Roles { turn: number; matchmaker: string | null; backup: string | null }
export interface PeerRoomOptions {
  id: string;
  connect: () => IntroSocket;
  /** What to say first on every connection to the Introducer. */
  hello?: () => object;
  /** The Introducer refused us. Every open socket hears the same message, then closes. */
  onrefused?: (m: { code: string; message: string }) => void;
  /** A clock that browsers do not slow down in hidden tabs. Defaults to setInterval. */
  every?: (run: () => void, ms: number) => () => void;
  makeLink: MakeLink;
  makeHub: () => Hub;
  onroles?: (r: Roles, me: string) => void;
  /** This network will not let us reach the Matchmaker directly. */
  onblocked?: () => void;
  beatMs?: number; silentMs?: number;
}

/** Looks enough like a WebSocket for the pages. */
export class RoomSocket {
  readyState = 0;
  onopen?: () => void; onmessage?: (e: { data: string }) => void; onclose?: () => void;
  /** @internal */ out?: { send(d: string): void; close(): void };
  /** @internal */ host?: string;
  constructor(private gone: (s: RoomSocket) => void) {}
  send(d: string): void { if (this.readyState === 1) this.out?.send(d); }
  close(): void { this.end(); }
  /** @internal */ opened(): void { if (this.readyState === 0) { this.readyState = 1; this.onopen?.(); } }
  /** @internal */ end(): void {
    if (this.readyState === 3) return;
    this.readyState = 3; this.gone(this); this.out?.close(); this.onclose?.();
  }
}

const READY = "ready", PONG = "pong", MAX_BACKOFF = 15_000;
interface Tie { link: Link; open: boolean; mine: boolean }

export class PeerRoom {
  roles: Roles = { turn: 0, matchmaker: null, backup: null };
  private intro?: IntroSocket; private introUp = false; private joined = false; private backoff = 500; private retry: ReturnType<typeof setTimeout> | undefined;
  private ties = new Map<string, Tie>();
  private heard = new Map<string, number>(); // last sign of life from the Matchmaker and Backup
  private misses = 0;
  private sockets = new Set<RoomSocket>();
  private hub?: Hub; private sessions = new Set<() => void>();
  private can = false; private stopped = false;
  private unclock: () => void; private lastTick = Date.now(); private pingAt = Date.now(); private pingDue = 0;
  private beatMs: number; private silentMs: number;

  constructor(private o: PeerRoomOptions) {
    this.beatMs = o.beatMs ?? 2_000; this.silentMs = o.silentMs ?? 8_000;
    const every = o.every ?? ((run, ms) => { const t = setInterval(run, ms); return () => clearInterval(t); });
    this.unclock = every(() => this.tick(), this.beatMs);
    this.dial();
  }
  get isMatchmaker(): boolean { return this.roles.matchmaker === this.o.id; }

  /** Offer to be Matchmaker, or stop offering. Pages do this while they share. */
  setCan(value: boolean): void { this.can = value; if (this.joined) this.tell({ type: "can", value }); }
  open(): RoomSocket {
    const s = new RoomSocket((x) => this.sockets.delete(x));
    this.sockets.add(s); queueMicrotask(() => this.attach(s));
    return s;
  }
  /** The browser is about to freeze this tab: hand over now, and join again when it wakes. */
  nap(): void { this.tell({ type: "bye" }); }
  /** Leave for good. Saying goodbye lets the Backup take over at once. */
  stop(): void {
    if (this.stopped) return;
    this.tell({ type: "bye" }); this.stopped = true;
    this.unclock(); clearTimeout(this.retry!);
    this.stepDown();
    for (const s of [...this.sockets]) s.end();
    for (const id of [...this.ties.keys()]) this.cut(id);
    this.intro?.close();
  }

  // ---------- the Introducer ----------
  private tell(o: object): void { if (this.introUp) try { this.intro!.send(JSON.stringify(o)); } catch { /* reconnecting */ } }
  private dial(): void {
    if (this.stopped) return;
    const ws = (this.intro = this.o.connect());
    ws.onopen = () => { if (ws !== this.intro) return; this.introUp = true; this.backoff = 500; this.pingAt = Date.now(); this.pingDue = 0; if (this.o.hello) this.tell(this.o.hello()); };
    ws.onmessage = (e: { data: string }) => { if (ws === this.intro) this.fromIntro(String(e.data)); };
    ws.onclose = () => { if (ws === this.intro) this.redial(); };
  }
  private redial(): void {
    const old = this.intro; this.intro = undefined; this.introUp = this.joined = false;
    try { old?.close(); } catch { /* already closed */ }
    if (this.stopped) return;
    clearTimeout(this.retry!); this.retry = setTimeout(() => this.dial(), this.backoff); this.backoff = Math.min(this.backoff * 2, MAX_BACKOFF);
  }
  private fromIntro(raw: string): void {
    this.pingDue = 0;
    if (raw === PONG) return;
    let m: any; try { m = JSON.parse(raw); } catch { return; }
    if (m.type === "error") {
      this.introUp = false;
      for (const s of [...this.sockets]) s.onmessage?.({ data: raw });
      this.stop(); this.o.onrefused?.(m);
    }
    else if (m.type === "alive?") this.tell({ type: "alive" });
    else if (m.type === "roles") {
      if (!this.joined) { this.joined = true; if (this.can) this.tell({ type: "can", value: true }); } // the first roles message means we are in
      this.setRoles({ turn: m.turn, matchmaker: m.matchmaker, backup: m.backup });
    }
    else if (m.type === "note") this.note(m.from, m.data);
    else if (m.type === "still_there") {
      // It is on, but our direct connection to it is not working: build a new one.
      this.cut(m.who); this.tie(m.who); this.heard.set(m.who, Date.now());
      if (m.who === this.roles.matchmaker && ++this.misses >= 3) this.o.onblocked?.();
    }
  }

  // ---------- roles ----------
  private setRoles(r: Roles): void {
    if (r.turn < this.roles.turn) return;
    const was = this.roles, me = this.o.id; this.roles = r;
    if (was.matchmaker === me && r.matchmaker !== me) this.stepDown();
    if (was.matchmaker !== r.matchmaker) { this.misses = 0; for (const s of [...this.sockets]) if (s.host && s.host !== r.matchmaker) s.end(); }
    for (const id of this.heard.keys()) if (!this.watched().includes(id)) this.heard.delete(id);
    for (const id of this.watched()) { if (id !== was.matchmaker && id !== was.backup) this.heard.set(id, Date.now()); this.tie(id); }
    if (me !== r.matchmaker && me !== r.backup) for (const id of [...this.ties.keys()]) if (id !== r.matchmaker && id !== r.backup) this.cut(id);
    this.o.onroles?.(r, me);
    this.attachAll();
  }
  /** Who this tab must be connected to and listen for. */
  private watched(): string[] { const { matchmaker: a, backup: b } = this.roles, me = this.o.id; return me === a ? [] : [a, b].filter((x): x is string => !!x && x !== me); }
  private stepDown(): void { for (const end of [...this.sessions]) end(); this.sessions.clear(); this.hub = undefined; }

  // ---------- direct connections ----------
  private tie(id: string): void { if (!this.ties.has(id)) this.make(id, true); }
  private make(id: string, mine: boolean): Tie {
    const on = <A extends unknown[]>(f: (...a: A) => void) => (...a: A) => { if (this.ties.get(id) === t) f(...a); };
    const t: Tie = { open: false, mine, link: undefined as unknown as Link };
    this.ties.set(id, t);
    t.link = this.o.makeLink(mine, {
      onnote: on((data) => this.tell({ type: "note", to: id, data })),
      onopen: on(() => { t.open = true; this.beat(t); this.attachAll(); }),
      onclose: on(() => { this.cut(id); }),
      onbeat: on(() => { this.heard.set(id, Date.now()); if (id === this.roles.matchmaker) this.misses = 0; }),
      onchannel: on((c) => this.serve(id, c)),
    });
    return t;
  }
  private cut(id: string): void {
    const t = this.ties.get(id); if (!t) return;
    this.ties.delete(id); t.link.close();
    for (const s of [...this.sockets]) if (s.host === id) s.end();
  }
  private note(from: string, data: any): void {
    let t = this.ties.get(from);
    if (data?.offer) {
      // Both sides called at once: the lower id's call wins, and both agree on that.
      if (t && t.mine && !t.open && this.o.id < from) return;
      this.cut(from); t = this.make(from, false);
    }
    t?.link.note(data);
  }

  // ---------- being the Matchmaker ----------
  private serve(from: string, c: Channel): void {
    if (!this.isMatchmaker) return c.close(); // the caller heard about a change before we did; it retries
    this.host(from, c); c.send(READY);
  }
  private host(from: string, c: Channel): void {
    const hub = (this.hub ??= this.o.makeHub());
    let s: Session | undefined;
    const end = () => { if (!s) return; const x = s; s = undefined; this.sessions.delete(end); x.close(); c.close(); };
    s = hub.connect({ send: (d) => c.send(d), close: () => queueMicrotask(end) }, from);
    this.sessions.add(end);
    c.onmessage = (d) => s?.message(d);
    c.onclose = end;
  }

  // ---------- the pages' sockets ----------
  private attachAll(): void { for (const s of [...this.sockets]) this.attach(s); }
  private attach(s: RoomSocket): void {
    const mm = this.roles.matchmaker;
    if (s.readyState !== 0 || s.host || !mm) return;
    if (this.isMatchmaker) {
      s.host = mm;
      const c: Channel = { send: (d) => queueMicrotask(() => { if (s.readyState === 1) s.onmessage?.({ data: d }); }), close: () => s.end() };
      s.out = { send: (d) => queueMicrotask(() => c.onmessage?.(d)), close: () => queueMicrotask(() => c.onclose?.()) };
      this.host(mm, c); s.opened();
      return;
    }
    const t = this.ties.get(mm);
    if (!t?.open) return; // attachAll() runs again when the connection opens
    const c = t.link.channel(); s.host = mm; s.out = c;
    c.onmessage = (d) => { if (s.readyState === 0) { if (d === READY) s.opened(); } else s.onmessage?.({ data: d }); };
    c.onclose = () => {
      if (s.readyState !== 0) return s.end();
      s.host = s.out = undefined; setTimeout(() => this.attach(s), 200);
    };
  }

  // ---------- signs of life ----------
  private beat(t: Tie): void { const { matchmaker, backup } = this.roles, me = this.o.id; if (t.open && (me === matchmaker || me === backup)) t.link.beat(String(this.roles.turn)); }
  private tick(): void {
    const now = Date.now(), asleep = now - this.lastTick > this.silentMs; this.lastTick = now;
    if (this.pingDue && now > this.pingDue) { this.pingDue = 0; this.redial(); }
    else if (this.introUp && !this.pingDue && (asleep || now - this.pingAt > 30_000)) { this.pingAt = now; this.pingDue = now + 3 * this.beatMs; try { this.intro!.send("ping"); } catch { /* closing */ } }
    for (const t of this.ties.values()) this.beat(t);
    for (const id of this.watched()) {
      if (asleep) { this.heard.set(id, now); continue; } // we were the one asleep; listen again first
      if (now - (this.heard.get(id) ?? now) > this.silentMs) { this.heard.set(id, now - this.silentMs / 2); this.tell({ type: "silent", who: id }); }
      this.tie(id);
    }
  }
}

/** The Matchmaker for one room, run in a tab. Member ids take the place of IP addresses. */
export const roomHub = (model: string): Hub => new Hub({ model, limits: LOCKED_LIMITS, inRoom: true });
