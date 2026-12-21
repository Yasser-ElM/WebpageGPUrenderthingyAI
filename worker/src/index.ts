import { DurableObject } from "cloudflare:workers";
import { AccountLimits, Accounts, PUBLIC_CREDITS, handleAccount } from "../../shared/accounts.js";
import { Hub } from "../../shared/hub.js";
import { LIMITS, SlidingWindow, networkOf } from "../../shared/limits.js";
import { MODELS } from "../../shared/models.js";
import { handleOps } from "../../shared/ops.js";
import { jsonLogger } from "../../shared/log.js";
import { PrivateRoom, ROOM_CREATE_PER_HOUR, ROOM_ID_RE, ROOM_IDLE_MS, handleRooms, newRoom, refuse, type Fail, type RoomInfo, type RoomRecord } from "../../shared/rooms.js";

interface Env {
  HUB: DurableObjectNamespace<HubDO>;
  ASSETS: Fetcher;
  TURNSTILE_SITEKEY?: string;
  TURNSTILE_SECRET?: string;
  METRICS_TOKEN?: string;
}

async function verifyTurnstile(secret: string, token: string | undefined, ip: string): Promise<boolean> {
  if (!token) return false;
  const body = new FormData();
  body.set("secret", secret); body.set("response", token); body.set("remoteip", ip);
  const r = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", { method: "POST", body });
  return ((await r.json()) as { success?: boolean }).success === true;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const main = () => env.HUB.getByName("main");       // the public network
    const room = (id: string) => env.HUB.getByName(`room:${id}`); // one Durable Object per private cluster
    if (url.pathname === "/api/config") {
      return Response.json({ mode: "hosted", publicNetwork: true, models: MODELS, turnstileSiteKey: env.TURNSTILE_SITEKEY || null, limits: { maxPromptChars: LIMITS.maxPromptChars }, credits: PUBLIC_CREDITS }, { headers: { "cache-control": "no-store" } });
    }
    if (url.pathname === "/healthz" || url.pathname === "/api/status" || url.pathname === "/metrics" || url.pathname === "/api/account" || url.pathname.startsWith("/api/account/")) {
      return main().fetch(request); // answered by the Durable Object, which owns the state
    }
    if (url.pathname === "/ws") {
      if (request.headers.get("Upgrade") !== "websocket") return new Response("Expected WebSocket", { status: 426 });
      const origin = request.headers.get("Origin");
      if (origin && new URL(origin).host !== url.host) return new Response("Forbidden origin", { status: 403 });
      const id = url.searchParams.get("room");
      if (id === null) return main().fetch(request);
      if (!ROOM_ID_RE.test(id)) return new Response("Bad room id", { status: 400 });
      return room(id).fetch(request);
    }
    const ip = request.headers.get("CF-Connecting-IP") ?? "unknown";
    const r = await handleRooms({
      method: request.method, pathname: url.pathname, authorization: request.headers.get("Authorization"), contentType: request.headers.get("Content-Type"),
      body: async () => { if (Number(request.headers.get("Content-Length") ?? Infinity) > LIMITS.maxFrameChars) throw new Error("too big"); return request.text(); },
    }, {
      async create(name, turnstile) {
        if (env.TURNSTILE_SECRET && !(await verifyTurnstile(env.TURNSTILE_SECRET, typeof turnstile === "string" ? turnstile : undefined, ip).catch(() => false))) return { ok: false, code: "human_check" };
        if (!(await main().takeRoomQuota(networkOf(ip)))) return { ok: false, code: "rate_limited" };
        const { record, key, ownerKey } = await newRoom(name);
        await room(record.id).createRoom(record);
        return { ok: true, id: record.id, name: record.name, key, ownerKey };
      },
      info: async (id, key) => (await room(id).roomInfo(key)) as RoomInfo | Fail,
      rotate: async (id, ownerKey) => room(id).rotateRoom(ownerKey),
      remove: async (id, ownerKey) => room(id).removeRoom(ownerKey),
    });
    if (r) return new Response(r.body, { status: r.status, headers: r.headers });
    return env.ASSETS.fetch(request);
  },
};

const NO_ROOM: Fail = { ok: false, code: "no_room" };

/**
 * One class, two uses: the instance named "main" is the public network, and "room:<id>" is a
 * private cluster. WebSockets terminate here and live state is in memory. Stored: a cluster's record
 * (name, key hashes, dates), and in "main" the accounts and credits, in its own SQLite database.
 */
export class HubDO extends DurableObject<Env> {
  private hub: Hub;
  private room: PrivateRoom | null = null;
  private book?: Accounts;
  private accountLimits = new AccountLimits();
  private roomQuota = new SlidingWindow(ROOM_CREATE_PER_HOUR, 3600_000);
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    // Opened on first use, so private clusters never get account tables.
    const book = () => this.accounts();
    this.hub = new Hub({ credits: { view: (p) => book().view(p), charge: (p, c) => book().charge(p, c), refund: (p, r) => book().refund(p, r), earn: (h, a, n) => book().earn(h, a, n), blocked: (a) => book().blocked(a), verdict: (a, ok, n) => book().verdict(a, ok, n), forfeit: (a, n) => book().forfeit(a, n) }, log: jsonLogger(), verifyHuman: env.TURNSTILE_SECRET ? (token, ip) => verifyTurnstile(env.TURNSTILE_SECRET!, token, ip) : undefined });
    ctx.blockConcurrencyWhile(async () => {
      const rec = await ctx.storage.get<RoomRecord>("room");
      if (rec) this.room = this.open(rec);
    });
  }
  private accounts(): Accounts { return (this.book ??= new Accounts((q, ...p) => this.ctx.storage.sql.exec(q, ...p).toArray())); }
  private open(rec: RoomRecord): PrivateRoom {
    return new PrivateRoom(rec, async (r) => {
      if (r) await this.ctx.storage.put("room", r);
      else { this.room = null; await this.ctx.storage.deleteAlarm(); await this.ctx.storage.deleteAll(); }
    }, jsonLogger());
  }

  // Called by the Worker above over RPC, not reachable from the internet.
  takeRoomQuota(ip: string): boolean { const now = Date.now(); this.roomQuota.sweep(now); return this.roomQuota.take(ip, now) === 0; }
  async createRoom(rec: RoomRecord): Promise<void> {
    if (this.room) throw new Error("room exists");
    await this.ctx.storage.put("room", rec);
    await this.ctx.storage.setAlarm(Date.now() + ROOM_IDLE_MS);
    this.room = this.open(rec);
  }
  async roomInfo(key?: string): Promise<RoomInfo | Fail> { return this.room ? this.room.info(key) : NO_ROOM; }
  async rotateRoom(ownerKey?: string) { return this.room ? this.room.rotate(ownerKey) : NO_ROOM; }
  async removeRoom(ownerKey?: string) { return this.room ? this.room.remove(ownerKey) : NO_ROOM; }
  /** Deletes a cluster nobody has used for 30 days; otherwise looks again in a day. */
  async alarm(): Promise<void> {
    if (this.room && !(await this.room.expireIfIdle())) await this.ctx.storage.setAlarm(Date.now() + 24 * 3600_000);
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const ip = request.headers.get("CF-Connecting-IP") ?? "unknown";
    if (url.pathname.startsWith("/api/account")) {
      const r = await handleAccount({
        method: request.method, pathname: url.pathname, origin: url.origin, originHeader: request.headers.get("Origin"), cookie: request.headers.get("Cookie"), contentType: request.headers.get("Content-Type"), ip,
        body: async () => { if (Number(request.headers.get("Content-Length") ?? Infinity) > LIMITS.maxFrameChars) throw new Error("too big"); return request.text(); },
        verifyHuman: this.env.TURNSTILE_SECRET ? (token, from) => verifyTurnstile(this.env.TURNSTILE_SECRET!, token, from) : undefined,
      }, this.accounts(), this.accountLimits);
      return new Response(r.body, { status: r.status, headers: r.headers });
    }
    if (url.pathname !== "/ws") {
      const r = handleOps(this.hub, url.pathname, request.headers.get("Authorization"), this.env.METRICS_TOKEN);
      return r ? new Response(r.body, { status: r.status, headers: r.headers }) : new Response("not found", { status: 404 });
    }
    const account = url.searchParams.has("room") ? undefined : await this.accounts().fromCookie(request.headers.get("Cookie"));
    const [client, server] = Object.values(new WebSocketPair());
    server.accept();
    const conn = { send: (d: string) => server.send(d), close: (c?: number, r?: string) => server.close(c, r) };
    // A connection that names a room never falls back to the public hub.
    const hub = url.searchParams.has("room") ? this.room?.hub : this.hub;
    if (!hub) { refuse(conn, "no_room"); return new Response(null, { status: 101, webSocket: client }); }
    const session = hub.connect(conn, ip, account);
    server.addEventListener("message", (e) => session.message(typeof e.data === "string" ? e.data : ""));
    server.addEventListener("close", () => session.close());
    server.addEventListener("error", () => session.close());
    return new Response(null, { status: 101, webSocket: client });
  }
}
