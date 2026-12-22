import { Hub, type Conn, type Session } from "./hub.js";
import { Introducer, type Member, type RolesState } from "./introducer.js";
import { LIMITS, LOCKED_LIMITS, SlidingWindow, cleanName } from "./limits.js";
import type { LogFn } from "./log.js";
import type { MetricsDelta } from "./metrics.js";
import { MODELS } from "./models.js";
import type { OpsResult } from "./ops.js";

/**
 * Rooms. Each one runs one model and is its own Hub, so devices, queue and limits never mix with
 * another room. Every room is listed in the Directory, where anyone can find it.
 *
 *   id        routes a connection to the right Hub. Not secret: it is in the public list and in URLs.
 *   code      locked rooms only. Needed to chat, share a device or see who is inside.
 *   ownerKey  given only to the browser that made the room. Needed to lock, unlock or delete it.
 *
 * Only SHA-256 hashes of the code and the owner key are stored.
 */
export interface RoomCard { id: string; name: string; model: string; locked: boolean; createdAt: number; /** Its Matchmaker runs on one of its laptops. */ laptops?: true }
export interface RoomRecord { id: string; name: string; model: string; codeHash: string | null; ownerHash: string; createdAt: number; lastUsedAt: number; laptops?: boolean }
export interface RoomLive { devices: number; busy: number; people: number; queued: number; inflight: number }
export interface RoomReport { live: RoomLive; metrics?: MetricsDelta; /** Sent only when something changes, so silence does not mean the room is empty. */ steady?: boolean }
export type FailCode = "no_room" | "need_code" | "wrong_code" | "too_many_tries" | "not_owner" | "lock_first" | "full_room";
export type Fail = { ok: false; code: FailCode; room?: RoomCard };
export type RoomInfo = { ok: true; room: RoomCard; status: ReturnType<Hub["status"]>; devices: ReturnType<Hub["devices"]> };

export const ROOM_ID_RE = /^[A-Za-z0-9_-]{12}$/;
export const ROOM_IDLE_MS = 7 * 24 * 3600_000; // unused this long = deleted
export const ROOM_CREATE_PER_HOUR = 20;        // per IP; a classroom shares one
export const MAX_ROOMS = 500;                  // on one site
const TOUCH_MS = 3600_000;
const REPORT_EVERY_MS = 20_000;                // even when nothing changed, so the Directory knows the room is alive
const WRONG_CODES = 10, WRONG_CODES_MS = 10 * 60_000; // per IP and room

const LETTERS = "ABCDEFGHJKMNPQRSTUVWXYZ23456789"; // no I, L, O, 0 or 1
/** Eight characters, about 40 random bits. Guessing is limited per IP, so this is out of reach online. */
export function newCode(): string {
  let s = "";
  while (s.length < 8) { const b = crypto.getRandomValues(new Uint8Array(1))[0]; if (b < 248) s += LETTERS[b % 31]; } // 248 = 8 x 31: no bias
  return s.slice(0, 4) + "-" + s.slice(4);
}
const tidy = (code: string) => code.toUpperCase().replace(/[^A-Z0-9]/g, "");

function randomToken(bytes: number): string {
  const b = crypto.getRandomValues(new Uint8Array(bytes));
  return btoa(String.fromCharCode(...b)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
export async function sha256(s: string): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)));
  return [...d].map((x) => x.toString(16).padStart(2, "0")).join("");
}
/** A tab's public id in a room run by its laptops. Only the tab that knows the secret can use it. */
export const memberId = async (secret: string) => (await sha256(secret)).slice(0, 16);
const hashCode = (id: string, code: string) => sha256(`${id}:${tidy(code)}`);

export interface NewRoom { name?: unknown; model?: unknown; locked?: unknown; laptops?: unknown }
/** Returns null if the model is not on the list. Without one, the smallest is used. */
export async function newRoom(o: NewRoom, now = Date.now()): Promise<{ record: RoomRecord; code: string | null; ownerKey: string } | null> {
  const model = o.model === undefined ? MODELS[0].id : MODELS.find((m) => m.id === o.model)?.id;
  if (!model) return null;
  const id = randomToken(9), code = o.locked === true ? newCode() : null, ownerKey = randomToken(16);
  return { record: { id, name: cleanName(o.name, "Untitled room"), model, codeHash: code && (await hashCode(id, code)), ownerHash: await sha256(ownerKey), createdAt: now, lastUsedAt: now, ...(code && o.laptops === true && { laptops: true }) }, code, ownerKey };
}
export const card = (r: RoomRecord): RoomCard => ({ id: r.id, name: r.name, model: r.model, locked: r.codeHash !== null, createdAt: r.createdAt, ...(r.laptops && { laptops: true as const }) });

export interface RoomHooks {
  /** null means the record must be deleted. */
  save(r: RoomRecord | null): unknown;
  report?(r: RoomReport): unknown;
  log?: LogFn; now?: () => number;
  verifyHuman?: (token: string | undefined, ip: string) => Promise<boolean>;
  /** Rooms run by their laptops: who is Matchmaker, kept across restarts. */
  roles?: RolesState; saveRoles?(s: RolesState): unknown;
  /** Store a member with its socket, for a runtime that sleeps while sockets stay open. */
  saveMember?(conn: Conn, m: Member): unknown;
}

/** One room: its Hub plus access control. */
export class Room {
  hub!: Hub;
  /** Used instead of the hub when the room's laptops run it. */
  readonly introducer: Introducer;
  private gone = false;
  private wrong = new SlidingWindow(WRONG_CODES, WRONG_CODES_MS);
  private lastReport = ""; private lastReportAt = 0;
  private now: () => number;
  constructor(private record: RoomRecord, private hooks: RoomHooks) {
    this.now = hooks.now ?? Date.now;
    this.introducer = new Introducer({ now: this.now, state: hooks.roles, save: hooks.saveRoles, saveMember: hooks.saveMember });
    this.open();
  }
  /** Limits depend on whether the room is locked, so locking and unlocking start a fresh Hub. */
  private open(): void {
    const { log, verifyHuman } = this.hooks, { id, model, codeHash } = this.record, locked = codeHash !== null;
    const hub: Hub = new Hub({
      model, now: this.now, ...(locked ? { limits: LOCKED_LIMITS } : { verifyHuman }), // knowing the code already proves access
      log: log && ((level, event, fields) => log(level, event, { room: id, ...fields })),
      authorize: async (code, ip) => {
        const bad = await this.check(code, ip);
        if (!bad && this.hub !== hub) return { code: "room_changed", message: ERRORS.room_changed[1] }; // locked or unlocked meanwhile
        if (bad) return { code: bad, message: ERRORS[bad][1] };
        await this.touch(); return true;
      },
      onChange: () => this.report(hub),
    });
    this.hub = hub;
  }
  /** A new socket. In a room run by its laptops it goes to the Introducer, otherwise to the hub. */
  connect(conn: Conn, ip: string, member?: Member): Session {
    let to: Session | undefined, id = member?.id, state: "new" | "checking" | "in" | "closed" = member ? "in" : "new";
    if (member) this.introducer.restore(member, conn);
    const refuse = (o: { code: string; message: string } & Record<string, unknown>) => { state = "closed"; try { conn.send(JSON.stringify({ type: "error", ...o })); conn.close(1008, o.code); } catch { /* socket gone */ } };
    const hello = async (raw: string, m: any, peer: boolean) => {
      const secret = typeof m?.secret === "string" ? m.secret : "";
      if (raw.length > LIMITS.maxFrameChars || m?.type !== "hello") return refuse({ code: "bad_request", message: ERRORS.bad_request[1] });
      const bad = await this.check(typeof m.code === "string" ? m.code : undefined, ip);
      if (state === "closed") return;
      if (bad) return refuse({ code: bad, message: ERRORS[bad][1] });
      if (peer !== !!this.record.laptops) return refuse(this.moved());
      if (secret.length < 20) return refuse({ code: "bad_request", message: ERRORS.bad_request[1] });
      const pid = await memberId(secret); await this.touch();
      if ((state as string) === "closed") return;
      if (!this.record.laptops) return refuse(this.moved());
      if (!this.introducer.join(pid, conn)) return refuse({ code: "full_room", message: ERRORS.full_room[1] });
      id = pid; state = "in"; this.reportLaptops();
    };
    return {
      message: (raw) => {
        if (to) return to.message(raw);
        if (state === "in") { if (raw === "ping") conn.send("pong"); else { this.introducer.receive(id!, raw); this.reportLaptops(); } return; }
        if (state !== "new") return;
        let m: any; try { m = JSON.parse(raw); } catch { /* the hub or hello() refuses it */ }
        const peer = m?.role === "peer";
        if (!this.record.laptops && !peer) { to = this.hub.connect(conn, ip); return to.message(raw); }
        state = "checking"; hello(raw, m, peer).catch(() => refuse({ code: "internal", message: "Something went wrong. Try again." }));
      },
      close: () => { const was = state; state = "closed"; if (to) to.close(); else if (was === "in") { this.introducer.leave(id!, conn); this.reportLaptops(); } },
    };
  }
  private moved() { return { code: "mode_changed", message: ERRORS.mode_changed[1], laptops: !!this.record.laptops }; }
  /** Let the room's laptops run it, or give the job back to the site. Everyone inside reconnects. */
  async setLaptops(ownerKey: string | undefined, laptops: boolean): Promise<{ ok: true; code: null } | Fail> {
    if (!(await this.isOwner(ownerKey))) return { ok: false, code: "not_owner" };
    if (laptops && this.record.codeHash === null) return { ok: false, code: "lock_first" };
    if (!!this.record.laptops !== laptops) {
      this.record = { ...this.record, laptops }; const o = this.moved();
      this.introducer.closeAll(o); this.hub.closeAll(o.code, o.message, { laptops }); this.lastReport = "";
      await this.hooks.save(this.record);
    }
    return { ok: true, code: null };
  }
  private reportLaptops(): void {
    if (this.gone || !this.hooks.report || !this.record.laptops) return;
    const live: RoomLive = { devices: this.introducer.sharing, busy: 0, people: this.introducer.size, queued: 0, inflight: 0 }, key = JSON.stringify(live);
    if (key === this.lastReport) return;
    this.lastReport = key; this.lastReportAt = this.now(); this.hooks.report({ live, steady: true });
  }
  get card(): RoomCard { return card(this.record); }

  /** What is wrong with this code, or null if it opens the room. */
  private check(code: string | undefined, ip: string): Promise<FailCode | null> {
    // One at a time, so a burst of parallel guesses cannot slip past the limit, and a whole class with the right code can join at once.
    const turn = this.checking.then(() => this.checkNow(code, ip));
    this.checking = turn.catch(() => null);
    return turn;
  }
  private checking: Promise<unknown> = Promise.resolve();
  private async checkNow(code: string | undefined, ip: string): Promise<FailCode | null> {
    if (this.gone) return "no_room";
    if (this.record.codeHash === null) return null;
    if (!code) return "need_code";
    this.wrong.sweep(this.now());
    if (this.wrong.full(ip, this.now())) return "too_many_tries";
    const h = await hashCode(this.record.id, code);
    if (this.gone) return "no_room";
    if (this.record.codeHash !== null && h !== this.record.codeHash) { this.wrong.take(ip, this.now()); return "wrong_code"; } // read after the await: an old code is refused
    return null;
  }
  private async isOwner(key?: string): Promise<boolean> { const h = await sha256(key ?? ""); return !this.gone && h === this.record.ownerHash; }

  async info(code: string | undefined, ip: string): Promise<RoomInfo | Fail> {
    const bad = await this.check(code, ip);
    if (bad) return { ok: false, code: bad, ...(bad !== "no_room" && { room: this.card }) }; // the name and model are public
    await this.touch();
    return { ok: true, room: this.card, status: this.hub.status(), devices: this.hub.devices() };
  }
  /** Lock the room with a new code, or unlock it. Everyone inside is disconnected and rejoins. */
  async setLock(ownerKey: string | undefined, locked: boolean): Promise<{ ok: true; code: string | null } | Fail> {
    if (!(await this.isOwner(ownerKey))) return { ok: false, code: "not_owner" };
    const code = locked ? newCode() : null, codeHash = code && (await hashCode(this.record.id, code));
    if (this.gone) return { ok: false, code: "no_room" };
    this.replace({ ...this.record, codeHash, ...(!locked && { laptops: false }) }); // open rooms are always run by the site
    await this.hooks.save(this.record);
    return { ok: true, code };
  }
  /** Take over a new record. If the lock changed, everyone is disconnected. */
  private replace(record: RoomRecord): void {
    const old = this.hub, changed = record.codeHash !== this.record.codeHash, code = record.codeHash !== null ? "need_code" : "room_changed";
    this.record = record; if (!changed) return;
    this.open(); old.closeAll(code, ERRORS[code][1]); this.introducer.closeAll({ code, message: ERRORS[code][1] }); this.report(old);
  }
  async remove(ownerKey?: string, admin = false): Promise<{ ok: true } | Fail> {
    if (!admin && !(await this.isOwner(ownerKey))) return { ok: false, code: "not_owner" };
    await this.destroy();
    return { ok: true };
  }
  private async touch(): Promise<void> {
    if (this.gone || this.now() - this.record.lastUsedAt < TOUCH_MS) return;
    this.record = { ...this.record, lastUsedAt: this.now() };
    await this.hooks.save(this.record);
  }
  /** Deletes the room if nobody has used it for ROOM_IDLE_MS. */
  async expireIfIdle(): Promise<boolean> {
    if (this.hub.connected + this.introducer.size > 0) { await this.touch(); return false; }
    if (this.now() - this.record.lastUsedAt < ROOM_IDLE_MS) return false;
    await this.destroy();
    return true;
  }
  private async destroy(): Promise<void> {
    this.gone = true;
    this.hub.closeAll("no_room", "This room was deleted."); this.introducer.closeAll({ code: "no_room", message: "This room was deleted." });
    await this.hooks.save(null);
  }
  private report(hub: Hub): void {
    if (this.gone || !this.hooks.report || this.record.laptops) return;
    const s = this.hub.status(), live: RoomLive = { devices: s.workers.healthy, busy: s.workers.busy, people: s.clients, queued: s.queueDepth, inflight: s.inflight };
    const key = JSON.stringify([live, hub.metrics.counters, hub.metrics.errorsByCode]);
    if (key === this.lastReport && this.now() - this.lastReportAt < REPORT_EVERY_MS) return;
    this.lastReport = key; this.lastReportAt = this.now();
    this.hooks.report({ live, metrics: hub.metrics.drain() });
  }
}

/** What each runtime (Node, Cloudflare) has to provide. */
export interface RoomBackend {
  list(): Promise<(RoomCard & RoomLive)[]>;
  create(o: NewRoom, turnstile: unknown): Promise<{ ok: true; room: RoomCard; code: string | null; ownerKey: string } | { ok: false; code: "rate_limited" | "human_check" | "full" | "bad_model" }>;
  info(id: string, code?: string): Promise<RoomInfo | Fail>;
  setLock(id: string, ownerKey: string | undefined, locked: boolean): Promise<{ ok: true; code: string | null } | Fail>;
  setLaptops(id: string, ownerKey: string | undefined, laptops: boolean): Promise<{ ok: true; code: null } | Fail>;
  remove(id: string, ownerKey?: string): Promise<{ ok: true } | Fail>;
}

const ERRORS = {
  no_room: [404, "This room doesn't exist any more."],
  need_code: [403, "This room is locked. Enter its room code."],
  wrong_code: [403, "That code didn't work. Check it with whoever made the room."],
  too_many_tries: [429, "Too many wrong codes. Wait 10 minutes and try again."],
  room_changed: [409, "The room's lock was changed. Joining again..."],
  mode_changed: [409, "The room is switching Matchmaker. Joining again..."],
  lock_first: [409, "Lock the room first. Only locked rooms can be run by their own laptops."],
  full_room: [503, "This room is full."],
  not_owner: [403, "Only the browser that made this room can do that."],
  rate_limited: [429, "Too many new rooms from your network. Try again later."],
  human_check: [403, "Human check failed. Reload the page."],
  full: [503, "There are too many rooms right now. Join one, or try again later."],
  bad_model: [400, "Pick a model from the list."],
  bad_request: [400, "Bad request."],
  bad_method: [405, "Method not allowed."],
} satisfies Record<string, [number, string]>;

/**
 * GET    /api/rooms                                 -> {rooms}
 * POST   /api/rooms              {name,model,locked} -> {room, code, ownerKey}
 * GET    /api/rooms/:id          Bearer code        -> room, live status, devices
 * POST   /api/rooms/:id/lock     Bearer ownerKey    -> {code}  (also replaces an old code)
 * POST   /api/rooms/:id/unlock   Bearer ownerKey
 * POST   /api/rooms/:id/laptops  Bearer ownerKey   the room's laptops run it (locked rooms only)
 * POST   /api/rooms/:id/site     Bearer ownerKey   the site runs it again
 * DELETE /api/rooms/:id          Bearer ownerKey, or the site's ADMIN_TOKEN
 * Returns null for any other path.
 */
export async function handleRooms(req: { method: string; pathname: string; authorization: string | null; contentType: string | null; body: () => Promise<string> }, backend: RoomBackend): Promise<OpsResult | null> {
  if (req.pathname !== "/api/rooms" && !req.pathname.startsWith("/api/rooms/")) return null;
  const json = (status: number, o: unknown): OpsResult => ({ status, headers: { "content-type": "application/json", "cache-control": "no-store" }, body: JSON.stringify(o) });
  const fail = (code: keyof typeof ERRORS, extra: object = {}) => json(ERRORS[code][0], { code, message: ERRORS[code][1], ...extra });

  if (req.pathname === "/api/rooms") {
    if (req.method === "GET") return json(200, { rooms: await backend.list() });
    if (req.method !== "POST") return fail("bad_method");
    // A JSON content type cannot be sent cross-site without a CORS preflight, which we never answer.
    if (!req.contentType?.toLowerCase().startsWith("application/json")) return fail("bad_request");
    let b: any;
    try { b = JSON.parse(await req.body()); } catch { return fail("bad_request"); }
    if (!b || typeof b !== "object") return fail("bad_request");
    const r = await backend.create({ name: b.name, model: b.model, locked: b.locked, laptops: b.laptops }, b.turnstile);
    return r.ok ? json(201, { room: r.room, id: r.room.id, code: r.code, ownerKey: r.ownerKey }) : fail(r.code);
  }
  const [id, action, ...rest] = req.pathname.slice("/api/rooms/".length).split("/");
  if (!ROOM_ID_RE.test(id) || rest.length) return fail("no_room");
  const secret = /^Bearer (\S+)$/.exec(req.authorization ?? "")?.[1];
  if (action === undefined && req.method === "GET") { const r = await backend.info(id, secret); return r.ok ? json(200, r) : fail(r.code, r.room && { room: r.room }); }
  if (action === undefined && req.method === "DELETE") { const r = await backend.remove(id, secret); return r.ok ? json(200, { ok: true }) : fail(r.code); }
  if ((action === "lock" || action === "unlock") && req.method === "POST") { const r = await backend.setLock(id, secret, action === "lock"); return r.ok ? json(200, { code: r.code }) : fail(r.code); }
  if ((action === "laptops" || action === "site") && req.method === "POST") { const r = await backend.setLaptops(id, secret, action === "laptops"); return r.ok ? json(200, { ok: true }) : fail(r.code); }
  return fail("bad_method");
}

/** Accept a socket only to say why it is refused: browsers hide HTTP errors on WebSocket upgrades. */
export function refuse(conn: { send(d: string): void; close(code?: number, reason?: string): void }): void {
  conn.send(JSON.stringify({ type: "error", code: "no_room", message: ERRORS.no_room[1] })); conn.close(1008, "no_room");
}
