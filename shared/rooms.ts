import { Hub } from "./hub.js";
import { PRIVATE_LIMITS, cleanName } from "./limits.js";
import type { LogFn } from "./log.js";
import type { OpsResult } from "./ops.js";

/**
 * Private clusters ("rooms"). Each one is its own Hub, so donors, queue and limits never mix with
 * the public network or with another cluster.
 *
 *   id        routes a connection to the right Hub. Not secret: it appears in URLs and logs.
 *   key       the secret in the invite link. Needed to chat, donate or see the cluster.
 *   ownerKey  given only to the creator. Needed to reset the invite link or delete the cluster.
 *
 * Only SHA-256 hashes of the two keys are stored. Both are 128 random bits, so a fast hash is enough.
 */
export interface RoomRecord { id: string; name: string; keyHash: string; ownerHash: string; createdAt: number; lastUsedAt: number }
export type Fail = { ok: false; code: "no_room" | "bad_key" };
export type RoomInfo = { ok: true; name: string; createdAt: number; status: ReturnType<Hub["status"]>; devices: ReturnType<Hub["devices"]> };

export const ROOM_ID_RE = /^[A-Za-z0-9_-]{12}$/;
export const ROOM_IDLE_MS = 30 * 24 * 3600_000; // unused this long = deleted
export const ROOM_CREATE_PER_HOUR = 20;         // per IP; a classroom shares one
const TOUCH_MS = 24 * 3600_000;

function randomToken(bytes: number): string {
  const b = crypto.getRandomValues(new Uint8Array(bytes));
  return btoa(String.fromCharCode(...b)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
export async function sha256(s: string): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)));
  return [...d].map((x) => x.toString(16).padStart(2, "0")).join("");
}

export async function newRoom(name: unknown, now = Date.now()): Promise<{ record: RoomRecord; key: string; ownerKey: string }> {
  const id = randomToken(9), key = randomToken(16), ownerKey = randomToken(16);
  const record = { id, name: cleanName(name, "My cluster"), keyHash: await sha256(key), ownerHash: await sha256(ownerKey), createdAt: now, lastUsedAt: now };
  return { record, key, ownerKey };
}

/** One private cluster: its Hub plus access control. `save(null)` means the record must be deleted. */
export class PrivateRoom {
  readonly hub: Hub;
  private gone = false;
  constructor(private record: RoomRecord, private save: (r: RoomRecord | null) => unknown, log?: LogFn, private now: () => number = Date.now) {
    this.hub = new Hub({
      limits: PRIVATE_LIMITS, now,
      log: log && ((level, event, fields) => log(level, event, { room: record.id, ...fields })),
      authorize: async (key) => { const ok = await this.hasKey(key); if (ok) await this.touch(); return ok; },
    });
  }
  // The stored hash is read after the await, so a key that was reset meanwhile is refused.
  private async hasKey(key?: string): Promise<boolean> { const h = await sha256(key ?? ""); return !this.gone && h === this.record.keyHash; }
  private async hasOwnerKey(key?: string): Promise<boolean> { const h = await sha256(key ?? ""); return !this.gone && h === this.record.ownerHash; }

  async info(key?: string): Promise<RoomInfo | Fail> {
    if (!(await this.hasKey(key))) return { ok: false, code: "bad_key" };
    await this.touch();
    return { ok: true, name: this.record.name, createdAt: this.record.createdAt, status: this.hub.status(), devices: this.hub.devices() };
  }
  /** New invite key. Everyone connected with the old one is disconnected. */
  async rotate(ownerKey?: string): Promise<{ ok: true; key: string } | Fail> {
    if (!(await this.hasOwnerKey(ownerKey))) return { ok: false, code: "bad_key" };
    const key = randomToken(16);
    this.record = { ...this.record, keyHash: await sha256(key) };
    await this.save(this.record);
    this.hub.closeAll("bad_key", "The invite link was reset. Ask for the new one.");
    return { ok: true, key };
  }
  async remove(ownerKey?: string): Promise<{ ok: true } | Fail> {
    if (!(await this.hasOwnerKey(ownerKey))) return { ok: false, code: "bad_key" };
    await this.destroy();
    return { ok: true };
  }
  async touch(): Promise<void> {
    if (this.gone || this.now() - this.record.lastUsedAt < TOUCH_MS) return;
    this.record = { ...this.record, lastUsedAt: this.now() };
    await this.save(this.record);
  }
  /** Deletes the cluster if nobody has used it for ROOM_IDLE_MS. */
  async expireIfIdle(): Promise<boolean> {
    if (this.hub.connected > 0) { await this.touch(); return false; }
    if (this.now() - this.record.lastUsedAt < ROOM_IDLE_MS) return false;
    await this.destroy();
    return true;
  }
  private async destroy(): Promise<void> {
    this.gone = true;
    this.hub.closeAll("no_room", "This cluster was deleted.");
    await this.save(null);
  }
}

/** What each runtime (Node, Cloudflare) has to provide. */
export interface RoomBackend {
  create(name: unknown, turnstile: unknown): Promise<{ ok: true; id: string; name: string; key: string; ownerKey: string } | { ok: false; code: "rate_limited" | "human_check" | "full" }>;
  info(id: string, key?: string): Promise<RoomInfo | Fail>;
  rotate(id: string, ownerKey?: string): Promise<{ ok: true; key: string } | Fail>;
  remove(id: string, ownerKey?: string): Promise<{ ok: true } | Fail>;
  /** Origins other devices can open, when the page's own origin (localhost) is not one. */
  inviteOrigins?(): string[];
}

const ERRORS: Record<string, [number, string]> = {
  no_room: [404, "This cluster does not exist. It may have been deleted."],
  bad_key: [403, "This link is not valid any more. Ask for a new one."],
  rate_limited: [429, "Too many new clusters from your network. Try again later."],
  human_check: [403, "Human check failed. Reload the page."],
  full: [503, "This server has reached its limit of clusters."],
  bad_request: [400, "Bad request."],
  bad_method: [405, "Method not allowed."],
};

/**
 * POST   /api/rooms              {name}            -> {id, name, key, ownerKey}
 * GET    /api/rooms/:id          Bearer key        -> name, live status, devices
 * POST   /api/rooms/:id/rotate   Bearer ownerKey   -> {key}
 * DELETE /api/rooms/:id          Bearer ownerKey
 * Returns null for any other path.
 */
export async function handleRooms(req: { method: string; pathname: string; authorization: string | null; contentType: string | null; body: () => Promise<string> }, backend: RoomBackend): Promise<OpsResult | null> {
  if (req.pathname !== "/api/rooms" && !req.pathname.startsWith("/api/rooms/")) return null;
  const json = (status: number, o: unknown): OpsResult => ({ status, headers: { "content-type": "application/json", "cache-control": "no-store" }, body: JSON.stringify(o) });
  const fail = (code: string) => json(ERRORS[code][0], { code, message: ERRORS[code][1] });

  if (req.pathname === "/api/rooms") {
    if (req.method !== "POST") return fail("bad_method");
    // A JSON content type cannot be sent cross-site without a CORS preflight, which we never answer.
    if (!req.contentType?.toLowerCase().startsWith("application/json")) return fail("bad_request");
    let b: any;
    try { b = JSON.parse(await req.body()); } catch { return fail("bad_request"); }
    if (!b || typeof b !== "object") return fail("bad_request");
    const r = await backend.create(b.name, b.turnstile);
    if (!r.ok) return fail(r.code);
    const { ok: _ok, ...out } = r;
    return json(201, out);
  }
  const [id, action, ...rest] = req.pathname.slice("/api/rooms/".length).split("/");
  if (!ROOM_ID_RE.test(id) || rest.length) return fail("no_room");
  const secret = /^Bearer (\S+)$/.exec(req.authorization ?? "")?.[1];
  if (action === undefined && req.method === "GET") {
    const r = await backend.info(id, secret);
    return r.ok ? json(200, { ...r, inviteOrigins: backend.inviteOrigins?.() ?? null }) : fail(r.code);
  }
  if (action === undefined && req.method === "DELETE") { const r = await backend.remove(id, secret); return r.ok ? json(200, { ok: true }) : fail(r.code); }
  if (action === "rotate" && req.method === "POST") { const r = await backend.rotate(id, secret); return r.ok ? json(200, { key: r.key }) : fail(r.code); }
  return fail("bad_method");
}

/** Accept a socket only to say why it is refused: browsers hide HTTP errors on WebSocket upgrades. */
export function refuse(conn: { send(d: string): void; close(code?: number, reason?: string): void }, code: "no_room" | "no_public"): void {
  const message = code === "no_room" ? ERRORS.no_room[1] : "This server only runs private clusters. Open an invite link.";
  conn.send(JSON.stringify({ type: "error", code, message })); conn.close(1008, code);
}
