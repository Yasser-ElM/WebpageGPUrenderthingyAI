import { Hub } from "./hub.js";
import { LOCKED_LIMITS, SPLIT_LIMITS, SlidingWindow, cleanName, netOf } from "./limits.js";
import type { LogFn } from "./log.js";
import type { MetricsDelta } from "./metrics.js";
import { ALL_MODELS, MODELS } from "./models.js";
import type { OpsResult } from "./ops.js";

/**
 * Rooms. Each one runs one model and is its own Hub, so devices, queue and limits never mix with
 * another room. Every room is listed in the Directory, where anyone can find it.
 *
 *   id        routes a connection to the right Hub. Not secret: it is in the public list and in URLs.
 *   code      locked rooms only. Needed to chat, share a device or see who is inside. Made in the owner's browser and never
 *             sent here: browsers send a value worked out from it (web/seal.js, codeKeys), called "access" below, because the
 *             code itself also protects chats from the matchmaker.
 *   ownerKey  given only to the browser that made the room. Needed to lock, unlock or delete it.
 *
 * Only SHA-256 hashes of the access value and the owner key are stored.
 */
export interface RoomCard { id: string; name: string; model: string; locked: boolean; createdAt: number }
export interface RoomRecord { id: string; name: string; model: string; codeHash: string | null; ownerHash: string; createdAt: number; lastUsedAt: number }
export interface RoomLive { devices: number; busy: number; people: number; queued: number; inflight: number }
export interface RoomReport { live: RoomLive; metrics: MetricsDelta }
export type FailCode = "no_room" | "need_code" | "wrong_code" | "too_many_tries" | "not_owner";
export type Fail = { ok: false; code: FailCode; room?: RoomCard };
export type RoomInfo = { ok: true; room: RoomCard; status: ReturnType<Hub["status"]>; devices: ReturnType<Hub["devices"]> };

export const ROOM_ID_RE = /^[A-Za-z0-9_-]{12}$/;
export const ROOM_IDLE_MS = 7 * 24 * 3600_000; // unused this long = deleted
export const ROOM_CREATE_PER_HOUR = 20;        // per IP; a classroom shares one
export const MAX_ROOMS = 500;                  // on one site
const TOUCH_MS = 3600_000;
const REPORT_EVERY_MS = 20_000;                // even when nothing changed, so the Directory knows the room is alive
const WRONG_CODES = 10, WRONG_CODES_MS = 10 * 60_000; // per IP and room

/** What a browser sends in place of a new room code. */
export const ACCESS_RE = /^[0-9A-F]{64}$/;
const tidy = (code: string) => code.toUpperCase().replace(/[^A-Z0-9]/g, "");

function randomToken(bytes: number): string {
  const b = crypto.getRandomValues(new Uint8Array(bytes));
  return btoa(String.fromCharCode(...b)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
export async function sha256(s: string): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)));
  return [...d].map((x) => x.toString(16).padStart(2, "0")).join("");
}
const isAccess = (v: unknown): v is string => typeof v === "string" && ACCESS_RE.test(v);
const hashCode = (id: string, code: string) => sha256(`${id}:${tidy(code)}`);

/** `access` (checked by the caller) makes it a locked room. */
export interface NewRoom { name?: unknown; model?: unknown; access?: string | null }
/** Returns null if the model is not on the list. Without one, the smallest is used. */
export async function newRoom(o: NewRoom, now = Date.now()): Promise<{ record: RoomRecord; ownerKey: string } | null> {
  const model = o.model === undefined ? MODELS[0].id : ALL_MODELS.find((m) => m.id === o.model)?.id;
  if (!model) return null;
  const id = randomToken(9), code = o.access ?? null, ownerKey = randomToken(16);
  return { record: { id, name: cleanName(o.name, "Untitled room"), model, codeHash: code && (await hashCode(id, code)), ownerHash: await sha256(ownerKey), createdAt: now, lastUsedAt: now }, ownerKey };
}
export const card = (r: RoomRecord): RoomCard => ({ id: r.id, name: r.name, model: r.model, locked: r.codeHash !== null, createdAt: r.createdAt });

export interface RoomHooks {
  /** null means the record must be deleted. */
  save(r: RoomRecord | null): unknown;
  report?(r: RoomReport): unknown;
  log?: LogFn; now?: () => number;
  verifyHuman?: (token: string | undefined, ip: string) => Promise<boolean>;
}

/** One room: its Hub plus access control. */
export class Room {
  hub!: Hub;
  private gone = false;
  private wrong = new SlidingWindow(WRONG_CODES, WRONG_CODES_MS);
  private lastReport = ""; private lastReportAt = 0;
  private now: () => number;
  constructor(private record: RoomRecord, private hooks: RoomHooks) {
    this.now = hooks.now ?? Date.now;
    this.open();
  }
  /** Limits depend on whether the room is locked, so locking and unlocking start a fresh Hub. */
  private open(): void {
    const { log, verifyHuman } = this.hooks, { id, model, codeHash } = this.record, locked = codeHash !== null, split = ALL_MODELS.some((m) => m.id === model && m.split);
    const hub: Hub = new Hub({
      model, now: this.now, limits: { ...(locked && LOCKED_LIMITS), ...(split && SPLIT_LIMITS) }, ...(!locked && { verifyHuman }), // knowing the code already proves access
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
  get card(): RoomCard { return card(this.record); }

  /** What is wrong with this code, or null if it opens the room. */
  private check(code: string | undefined, ip: string): Promise<FailCode | null> {
    // One at a time, so a burst of parallel guesses cannot slip past the limit, and a whole class with the right code can join at once.
    const turn = this.checking.then(() => this.checkNow(code, ip));
    this.checking = turn.catch(() => null);
    return turn;
  }
  private checking: Promise<unknown> = Promise.resolve();
  private async checkNow(code: string | undefined, addr: string): Promise<FailCode | null> {
    const ip = netOf(addr);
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
  /** Lock the room with a new code's access value, or unlock it (null). Everyone inside is disconnected and rejoins. */
  async setLock(ownerKey: string | undefined, access: string | null): Promise<{ ok: true } | Fail> {
    if (!(await this.isOwner(ownerKey))) return { ok: false, code: "not_owner" };
    const codeHash = access && (await hashCode(this.record.id, access));
    if (this.gone) return { ok: false, code: "no_room" };
    this.replace({ ...this.record, codeHash });
    await this.hooks.save(this.record);
    return { ok: true };
  }
  /** Take over a new record. If the lock changed, everyone is disconnected. */
  private replace(record: RoomRecord): void {
    const old = this.hub, changed = record.codeHash !== this.record.codeHash, code = record.codeHash !== null ? "need_code" : "room_changed";
    this.record = record; if (!changed) return;
    this.open(); old.closeAll(code, ERRORS[code][1]); this.report(old);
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
    if (this.hub.connected > 0) { await this.touch(); return false; }
    if (this.now() - this.record.lastUsedAt < ROOM_IDLE_MS) return false;
    await this.destroy();
    return true;
  }
  private async destroy(): Promise<void> {
    this.gone = true;
    this.hub.closeAll("no_room", "This room was deleted.");
    await this.hooks.save(null);
  }
  private report(hub: Hub): void {
    if (this.gone || !this.hooks.report) return;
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
  create(o: NewRoom, turnstile: unknown): Promise<{ ok: true; room: RoomCard; ownerKey: string } | { ok: false; code: "rate_limited" | "human_check" | "full" | "bad_model" }>;
  info(id: string, code?: string): Promise<RoomInfo | Fail>;
  setLock(id: string, ownerKey: string | undefined, access: string | null): Promise<{ ok: true } | Fail>;
  remove(id: string, ownerKey?: string): Promise<{ ok: true } | Fail>;
}

const ERRORS = {
  no_room: [404, "This room doesn't exist any more."],
  need_code: [403, "This room is locked. Enter its room code."],
  wrong_code: [403, "That code didn't work. Check it with whoever made the room."],
  too_many_tries: [429, "Too many wrong codes. Wait 10 minutes and try again."],
  room_changed: [409, "The room's lock was changed. Joining again..."],
  not_owner: [403, "Only the browser that made this room can do that."],
  rate_limited: [429, "Too many new rooms from your network. Try again later."],
  human_check: [403, "Human check failed. Reload the page."],
  full: [503, "There are too many rooms right now. Join one, or try again later."],
  bad_model: [400, "Pick a model from the list."],
  bad_request: [400, "That didn't work. Reload the page and try again."],
  bad_method: [405, "Method not allowed."],
} satisfies Record<string, [number, string]>;

/**
 * GET    /api/rooms                                 -> {rooms}
 * POST   /api/rooms              {name,model,access?} -> {room, ownerKey}   (access = locked)
 * GET    /api/rooms/:id          Bearer access      -> room, live status, devices
 * POST   /api/rooms/:id/lock     Bearer ownerKey, {access}  (also replaces an old code)
 * POST   /api/rooms/:id/unlock   Bearer ownerKey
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
    if ((b.locked || b.access !== undefined) && !isAccess(b.access)) return fail("bad_request"); // "locked" alone comes from an old page, and must not end up as an open room
    const r = await backend.create({ name: b.name, model: b.model, access: b.access ?? null }, b.turnstile);
    return r.ok ? json(201, { room: r.room, id: r.room.id, ownerKey: r.ownerKey }) : fail(r.code);
  }
  const [id, action, ...rest] = req.pathname.slice("/api/rooms/".length).split("/");
  if (!ROOM_ID_RE.test(id) || rest.length) return fail("no_room");
  const secret = /^Bearer (\S+)$/.exec(req.authorization ?? "")?.[1];
  if (action === undefined && req.method === "GET") { const r = await backend.info(id, secret); return r.ok ? json(200, r) : fail(r.code, r.room && { room: r.room }); }
  if (action === undefined && req.method === "DELETE") { const r = await backend.remove(id, secret); return r.ok ? json(200, { ok: true }) : fail(r.code); }
  if ((action === "lock" || action === "unlock") && req.method === "POST") {
    let access: unknown = null; if (action === "lock") { try { access = JSON.parse(await req.body())?.access; } catch { /* refused below */ } if (!isAccess(access)) return fail("bad_request"); }
    const r = await backend.setLock(id, secret, access as string | null); return r.ok ? json(200, { ok: true }) : fail(r.code);
  }
  return fail("bad_method");
}

/** Accept a socket only to say why it is refused: browsers hide HTTP errors on WebSocket upgrades. */
export function refuse(conn: { send(d: string): void; close(code?: number, reason?: string): void }): void {
  conn.send(JSON.stringify({ type: "error", code: "no_room", message: ERRORS.no_room[1] })); conn.close(1008, "no_room");
}
