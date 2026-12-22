import { DurableObject } from "cloudflare:workers";
import { Directory } from "../../shared/directory.js";
import { LIMITS, SlidingWindow, netOf } from "../../shared/limits.js";
import { MODELS, SPLIT_MODELS } from "../../shared/models.js";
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

function hostOf(origin: string): string | null { try { return new URL(origin).host; } catch { return null; } }

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const main = () => env.HUB.getByName("main");                 // the list of rooms
    const room = (id: string) => env.HUB.getByName(`room:${id}`); // one Durable Object per room
    if (url.pathname === "/api/config") {
      return Response.json({ mode: "hosted", models: MODELS, splitModels: SPLIT_MODELS, turnstileSiteKey: env.TURNSTILE_SITEKEY || null, limits: { maxPromptChars: LIMITS.maxPromptChars, maxOutputChars: LIMITS.maxOutputChars }, addresses: [] }, { headers: { "cache-control": "no-store" } });
    }
    if (url.pathname === "/healthz" || url.pathname === "/api/status" || url.pathname === "/metrics") {
      return main().fetch(request); // answered by the Durable Object, which owns the state
    }
    if (url.pathname === "/ws") {
      if (request.headers.get("Upgrade") !== "websocket") return new Response("Expected WebSocket", { status: 426 });
      const origin = request.headers.get("Origin"); // "null" (a sandboxed page) is not a URL and is refused too
      if (origin && hostOf(origin) !== url.host) return new Response("Forbidden origin", { status: 403 });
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
        return { ok: true, room: card(made.record), ownerKey: made.ownerKey };
      },
      info: async (id, code) => (await room(id).roomInfo(code, ip)) as RoomInfo | Fail,
      setLock: async (id, ownerKey, access) => (await room(id).lockRoom(ownerKey, access)) as { ok: true } | Fail,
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
 */
export class HubDO extends DurableObject<Env> {
  private room: Room | null = null;
  private dir?: Promise<Directory>;
  private roomQuota = new SlidingWindow(ROOM_CREATE_PER_HOUR, 3600_000);
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      const rec = await ctx.storage.get<RoomRecord>("room");
      if (rec?.model) this.room = this.open(rec);
      else if (rec) await this.wipe(); // a private cluster from before rooms existed: its invite link no longer works
    });
  }
  private async wipe(): Promise<void> { await this.ctx.storage.deleteAlarm(); await this.ctx.storage.deleteAll(); }
  private open(rec: RoomRecord): Room {
    const main = this.env.HUB.getByName("main"), secret = this.env.TURNSTILE_SECRET;
    return new Room(rec, {
      save: async (r) => {
        if (r) await this.ctx.storage.put("room", r); else { this.room = null; await this.wipe(); }
        if (r) await main.putRoom(card(r)); else await main.dropRoom(rec.id);
      },
      // A lost report is harmless: the next one follows within 20 s.
      report: (r) => { this.ctx.waitUntil(main.reportRoom(rec.id, r).catch(() => {})); },
      log: jsonLogger(),
      verifyHuman: secret ? (token, ip) => verifyTurnstile(secret, token, ip) : undefined,
    });
  }

  // ---------- "main": called by the Worker and by rooms over RPC, not reachable from the internet ----------
  private directory(): Promise<Directory> {
    return (this.dir ??= (async () => {
      // Sign-in and credits were removed: delete the accounts they left behind.
      for (const t of ["account", "passkey", "session", "challenge"]) this.ctx.storage.sql.exec(`DROP TABLE IF EXISTS ${t}`);
      return new Directory((await this.ctx.storage.list<RoomCard>({ prefix: "card:" })).values());
    })());
  }
  async listRooms() { return (await this.directory()).list(); }
  async reserveRoom(ip: string): Promise<"full" | "rate_limited" | null> {
    if ((await this.directory()).size >= MAX_ROOMS) return "full";
    const now = Date.now(); this.roomQuota.sweep(now); return this.roomQuota.take(netOf(ip), now) ? "rate_limited" : null;
  }
  async putRoom(c: RoomCard): Promise<void> { (await this.directory()).put(c); await this.ctx.storage.put(`card:${c.id}`, c); }
  async dropRoom(id: string): Promise<void> { (await this.directory()).delete(id); await this.ctx.storage.delete(`card:${id}`); }
  async reportRoom(id: string, r: RoomReport): Promise<void> { (await this.directory()).report(id, r); }

  // ---------- "room:<id>": called by the Worker over RPC ----------
  async createRoom(rec: RoomRecord): Promise<void> {
    if (this.room) throw new Error("room exists");
    await this.ctx.storage.put("room", rec);
    await this.ctx.storage.setAlarm(Date.now() + ROOM_IDLE_MS);
    this.room = this.open(rec);
  }
  async roomInfo(code: string | undefined, ip: string): Promise<RoomInfo | Fail> { return this.room ? this.room.info(code, ip) : NO_ROOM; }
  async lockRoom(ownerKey: string | undefined, access: string | null) { return this.room ? this.room.setLock(ownerKey, access) : NO_ROOM; }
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
    server.accept();
    const conn = { send: (d: string) => server.send(d), close: (c?: number, r?: string) => server.close(c, r) };
    if (!this.room) { refuse(conn); return new Response(null, { status: 101, webSocket: client }); }
    const session = this.room.hub.connect(conn, request.headers.get("CF-Connecting-IP") ?? "unknown");
    server.addEventListener("message", (e) => session.message(typeof e.data === "string" ? e.data : ""));
    server.addEventListener("close", () => session.close());
    server.addEventListener("error", () => session.close());
    return new Response(null, { status: 101, webSocket: client });
  }
}
