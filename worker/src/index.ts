import { DurableObject } from "cloudflare:workers";
import { Directory } from "../../shared/directory.js";
import { LIMITS, SlidingWindow } from "../../shared/limits.js";
import { MODELS } from "../../shared/models.js";
import type { Session } from "../../shared/hub.js";
import type { Member, RolesState } from "../../shared/introducer.js";
import { handleOps } from "../../shared/ops.js";
import { jsonLogger } from "../../shared/log.js";
import { MAX_ROOMS, ROOM_CREATE_PER_HOUR, ROOM_ID_RE, ROOM_IDLE_MS, Room, card, handleRooms, newRoom, refuse, type Fail, type RoomCard, type RoomInfo, type RoomLive, type RoomRecord, type RoomReport } from "../../shared/rooms.js";

interface Env {
  HUB: DurableObjectNamespace<HubDO>;
  ASSETS: Fetcher;
  TURNSTILE_SITEKEY?: string;
  TURNSTILE_SECRET?: string;
  METRICS_TOKEN?: string;
  ADMIN_TOKEN?: string;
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
    const main = () => env.HUB.getByName("main");                 // the list of rooms
    const room = (id: string) => env.HUB.getByName(`room:${id}`); // one Durable Object per room
    if (url.pathname === "/api/config") {
      return Response.json({ mode: "hosted", models: MODELS, turnstileSiteKey: env.TURNSTILE_SITEKEY || null, limits: { maxPromptChars: LIMITS.maxPromptChars }, addresses: [] }, { headers: { "cache-control": "no-store" } });
    }
    if (url.pathname === "/healthz" || url.pathname === "/api/status" || url.pathname === "/metrics") {
      return main().fetch(request); // answered by the Durable Object, which owns the state
    }
    if (url.pathname === "/ws") {
      if (request.headers.get("Upgrade") !== "websocket") return new Response("Expected WebSocket", { status: 426 });
      const origin = request.headers.get("Origin");
      if (origin && new URL(origin).host !== url.host) return new Response("Forbidden origin", { status: 403 });
      const id = url.searchParams.get("room") ?? "";
      if (!ROOM_ID_RE.test(id)) return new Response("Bad room id", { status: 400 });
      return room(id).fetch(request);
    }
    const ip = request.headers.get("CF-Connecting-IP") ?? "unknown";
    const r = await handleRooms({
      method: request.method, pathname: url.pathname, authorization: request.headers.get("Authorization"), contentType: request.headers.get("Content-Type"),
      body: async () => { if (Number(request.headers.get("Content-Length") ?? Infinity) > LIMITS.maxFrameChars) throw new Error("too big"); return request.text(); },
    }, {
      list: async () => (await main().listRooms()) as (RoomCard & RoomLive)[],
      async create(o, turnstile) {
        if (env.TURNSTILE_SECRET && !(await verifyTurnstile(env.TURNSTILE_SECRET, typeof turnstile === "string" ? turnstile : undefined, ip).catch(() => false))) return { ok: false, code: "human_check" };
        const made = await newRoom(o); if (!made) return { ok: false, code: "bad_model" };
        const no = await main().reserveRoom(ip); if (no) return { ok: false, code: no };
        await room(made.record.id).createRoom(made.record);
        await main().putRoom(card(made.record));
        return { ok: true, room: card(made.record), code: made.code, ownerKey: made.ownerKey };
      },
      info: async (id, code) => (await room(id).roomInfo(code, ip)) as RoomInfo | Fail,
      setLock: async (id, ownerKey, locked) => (await room(id).lockRoom(ownerKey, locked)) as { ok: true; code: string | null } | Fail,
      setLaptops: async (id, ownerKey, laptops) => (await room(id).setLaptops(ownerKey, laptops)) as { ok: true; code: null } | Fail,
      remove: async (id, ownerKey) => (await room(id).removeRoom(ownerKey, !!env.ADMIN_TOKEN && ownerKey === env.ADMIN_TOKEN)) as { ok: true } | Fail,
    });
    if (r) return new Response(r.body, { status: r.status, headers: r.headers });
    return env.ASSETS.fetch(request);
  },
};

const NO_ROOM: Fail = { ok: false, code: "no_room" };

/**
 * One class, two uses: the instance named "main" is the Directory, and "room:<id>" is a room, where
 * WebSockets terminate. Live state is in memory. Stored: a room's record (name, model, hashes, dates),
 * and in "main" one card per room for the list.
 *
 * A room run by its laptops only needs this object to introduce tabs and approve a take-over, so its
 * sockets use hibernation: the object sleeps between messages, and what it must remember is stored
 * (the roles) or attached to each socket (the member).
 */
export class HubDO extends DurableObject<Env> {
  private room: Room | null = null;
  private sessions = new Map<WebSocket, Session>(); // sockets that may outlive this object
  private dir?: Promise<Directory>;
  private roomQuota = new SlidingWindow(ROOM_CREATE_PER_HOUR, 3600_000);
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      const rec = await ctx.storage.get<RoomRecord>("room");
      if (rec?.model) {
        this.room = this.open(rec, await ctx.storage.get<RolesState>("roles"));
        for (const ws of ctx.getWebSockets()) this.adopt(ws);
      }
      else if (rec) await this.wipe(); // a private cluster from before rooms existed: its invite link no longer works
    });
  }
  private async wipe(): Promise<void> { await this.ctx.storage.deleteAlarm(); await this.ctx.storage.deleteAll(); }
  /** Sets up a hibernating socket, both when it opens and when this object wakes up again. */
  private adopt(ws: WebSocket): Session {
    const { ip, member } = ws.deserializeAttachment() as { ip: string; member?: Member };
    const s = this.room!.connect(ws, ip, member); this.sessions.set(ws, s); return s;
  }
  webSocketMessage(ws: WebSocket, data: string | ArrayBuffer): void { this.sessions.get(ws)?.message(typeof data === "string" ? data : ""); }
  webSocketClose(ws: WebSocket): void { this.sessions.get(ws)?.close(); this.sessions.delete(ws); }
  webSocketError(ws: WebSocket): void { this.webSocketClose(ws); }
  private open(rec: RoomRecord, roles?: RolesState): Room {
    const main = this.env.HUB.getByName("main"), secret = this.env.TURNSTILE_SECRET;
    return new Room(rec, {
      save: async (r) => {
        if (r) await this.ctx.storage.put("room", r); else { this.room = null; await this.wipe(); }
        if (r) await main.putRoom(card(r)); else await main.dropRoom(rec.id);
      },
      // A lost report is harmless: the next one follows within 20 s.
      report: (r) => { this.ctx.waitUntil(main.reportRoom(rec.id, r).catch(() => {})); },
      log: jsonLogger(),
      roles, saveRoles: (s) => this.ctx.storage.put("roles", s),
      saveMember: (conn, member) => { const ws = conn as WebSocket; ws.serializeAttachment({ ...ws.deserializeAttachment(), member }); },
      verifyHuman: secret ? (token, ip) => verifyTurnstile(secret, token, ip) : undefined,
    });
  }

  // ---------- "main": called by the Worker and by rooms over RPC, not reachable from the internet ----------
  private directory(): Promise<Directory> {
    return (this.dir ??= (async () => {
      // Sign-in and credits were removed: delete the accounts they left behind.
      for (const t of ["account", "passkey", "session", "challenge"]) this.ctx.storage.sql.exec(`DROP TABLE IF EXISTS ${t}`);
      return new Directory((await this.ctx.storage.list<RoomCard>({ prefix: "card:" })).values(), Date.now, [...await this.ctx.storage.list<RoomReport["live"]>({ prefix: "live:" })].map(([k, l]): [string, RoomLive] => [k.slice(5), l]));
    })());
  }
  async listRooms() { return (await this.directory()).list(); }
  async reserveRoom(ip: string): Promise<"full" | "rate_limited" | null> {
    if ((await this.directory()).size >= MAX_ROOMS) return "full";
    const now = Date.now(); this.roomQuota.sweep(now); return this.roomQuota.take(ip, now) ? "rate_limited" : null;
  }
  async putRoom(c: RoomCard): Promise<void> { (await this.directory()).put(c); await this.ctx.storage.put(`card:${c.id}`, c); if (!c.laptops) await this.ctx.storage.delete(`live:${c.id}`); }
  async dropRoom(id: string): Promise<void> { (await this.directory()).delete(id); await this.ctx.storage.delete([`card:${id}`, `live:${id}`]); }
  async reportRoom(id: string, r: RoomReport): Promise<void> { (await this.directory()).report(id, r); if (r.steady) await this.ctx.storage.put(`live:${id}`, r.live); }

  // ---------- "room:<id>": called by the Worker over RPC ----------
  async createRoom(rec: RoomRecord): Promise<void> {
    if (this.room) throw new Error("room exists");
    await this.ctx.storage.put("room", rec);
    await this.ctx.storage.setAlarm(Date.now() + ROOM_IDLE_MS);
    this.room = this.open(rec);
  }
  async roomInfo(code: string | undefined, ip: string): Promise<RoomInfo | Fail> { return this.room ? this.room.info(code, ip) : NO_ROOM; }
  async lockRoom(ownerKey: string | undefined, locked: boolean) { return this.room ? this.room.setLock(ownerKey, locked) : NO_ROOM; }
  async setLaptops(ownerKey: string | undefined, laptops: boolean) { return this.room ? this.room.setLaptops(ownerKey, laptops) : NO_ROOM; }
  async removeRoom(ownerKey: string | undefined, admin: boolean) { return this.room ? this.room.remove(ownerKey, admin) : NO_ROOM; }
  /** Deletes a room nobody has used for 7 days; otherwise looks again in a day. */
  async alarm(): Promise<void> {
    if (this.room && !(await this.room.expireIfIdle())) await this.ctx.storage.setAlarm(Date.now() + 24 * 3600_000);
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname !== "/ws") {
      const r = handleOps(await this.directory(), url.pathname, request.headers.get("Authorization"), this.env.METRICS_TOKEN);
      return r ? new Response(r.body, { status: r.status, headers: r.headers }) : new Response("not found", { status: 404 });
    }
    const [client, server] = Object.values(new WebSocketPair());
    const ip = request.headers.get("CF-Connecting-IP") ?? "unknown";
    if (this.room?.card.laptops) {
      this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong")); // answered without waking
      this.ctx.acceptWebSocket(server); server.serializeAttachment({ ip }); this.adopt(server);
      return new Response(null, { status: 101, webSocket: client });
    }
    server.accept();
    const conn = { send: (d: string) => server.send(d), close: (c?: number, r?: string) => server.close(c, r) };
    if (!this.room) { refuse(conn); return new Response(null, { status: 101, webSocket: client }); }
    const session = this.room.connect(conn, ip);
    server.addEventListener("message", (e) => session.message(typeof e.data === "string" ? e.data : ""));
    server.addEventListener("close", () => session.close());
    server.addEventListener("error", () => session.close());
    return new Response(null, { status: 101, webSocket: client });
  }
}
