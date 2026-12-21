import { SlidingWindow, cleanName } from "./limits.js";
import type { OpsResult } from "./ops.js";
import { sha256 } from "./rooms.js";

/**
 * Accounts and credits for the public network. Private clusters never touch this.
 *
 * Credits are a thank-you, not money: they cannot be bought, sold or cashed out. Everyone gets a free
 * daily allowance, and answering other people earns credits for going past it.
 *
 * Sign-in uses passkeys, so there are no passwords or email addresses to store or leak. An account
 * code (100 random bits, stored only as a hash) works where passkeys do not.
 */
export type Sql = (query: string, ...params: (string | number)[]) => Record<string, any>[];
export interface Payer { account?: string; ip: string }
export interface Receipt { free: number; paid: number; day: number }
export interface CreditView { balance: number | null; free: number }
export const FREE_PER_DAY = { guest: 10, account: 30 };

const DAY = 86_400_000, SESSION_MS = 90 * DAY, CHALLENGE_MS = 5 * 60_000, MAX_KEYS = 10;
const COOKIE = "gs_session";
const B32 = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // no I, O, 0 or 1

const b64u = (b: Uint8Array) => btoa(String.fromCharCode(...b)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
function unb64u(s: unknown): Uint8Array<ArrayBuffer> {
  if (typeof s !== "string" || !/^[A-Za-z0-9_-]{1,4000}$/.test(s)) throw new Error("bad base64url");
  return Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
}
const token = (n: number) => b64u(crypto.getRandomValues(new Uint8Array(n)));
const same = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((x, i) => x === b[i]);

export class Accounts {
  // Guests are counted by IP address in memory only, so no address is ever written down.
  private guests = new Map<string, number>();
  private guestDay = 0;
  constructor(private sql: Sql, private now: () => number = Date.now) {
    for (const q of [
      "CREATE TABLE IF NOT EXISTS account (id TEXT PRIMARY KEY, name TEXT NOT NULL, code_hash TEXT NOT NULL UNIQUE, created INTEGER NOT NULL, balance INTEGER NOT NULL DEFAULT 0, earned INTEGER NOT NULL DEFAULT 0, spent INTEGER NOT NULL DEFAULT 0, free_day INTEGER NOT NULL DEFAULT 0, free_used INTEGER NOT NULL DEFAULT 0)",
      "CREATE TABLE IF NOT EXISTS passkey (id TEXT PRIMARY KEY, account TEXT NOT NULL, public_key TEXT NOT NULL, alg INTEGER NOT NULL)",
      "CREATE TABLE IF NOT EXISTS session (hash TEXT PRIMARY KEY, account TEXT NOT NULL, expires INTEGER NOT NULL)",
      "CREATE TABLE IF NOT EXISTS challenge (id TEXT PRIMARY KEY, expires INTEGER NOT NULL)",
    ]) sql(q);
  }

  // ---------- credits ----------
  private today(): number { return Math.floor(this.now() / DAY); }
  private guestUsed(ip: string): number {
    const d = this.today(); if (d !== this.guestDay) { this.guestDay = d; this.guests.clear(); }
    return this.guests.get(ip) ?? 0;
  }
  private row(id: string) { return this.sql("SELECT * FROM account WHERE id = ?", id)[0]; }
  private freeUsed(r: Record<string, any>): number { return r.free_day === this.today() ? r.free_used : 0; }

  view(p: Payer): CreditView {
    const r = p.account ? this.row(p.account) : undefined;
    return r ? { balance: r.balance, free: FREE_PER_DAY.account - this.freeUsed(r) } : { balance: null, free: Math.max(0, FREE_PER_DAY.guest - this.guestUsed(p.ip)) };
  }
  /** Takes the cost up front, free allowance first. Returns null, and takes nothing, if there is not enough. */
  charge(p: Payer, cost: number): Receipt | null {
    const v = this.view(p), free = Math.min(cost, v.free), paid = cost - free, day = this.today();
    if (paid > (v.balance ?? 0)) return null;
    if (v.balance !== null) this.sql("UPDATE account SET balance = balance - ?, spent = spent + ?, free_used = ?, free_day = ? WHERE id = ?", paid, paid, FREE_PER_DAY.account - v.free + free, day, p.account!);
    else this.guests.set(p.ip, this.guestUsed(p.ip) + free);
    return { free, paid, day };
  }
  refund(p: Payer, r: Receipt): void {
    const free = r.day === this.today() ? r.free : 0; // yesterday's allowance is gone anyway
    if (p.account && this.row(p.account)) this.sql("UPDATE account SET balance = balance + ?, spent = spent - ?, free_used = MAX(0, free_used - ?) WHERE id = ?", r.paid, r.paid, free, p.account);
    else if (!p.account) this.guests.set(p.ip, Math.max(0, this.guestUsed(p.ip) - free));
  }
  earn(account: string, amount: number): void { this.sql("UPDATE account SET balance = balance + ?, earned = earned + ? WHERE id = ?", amount, amount, account); }

  // ---------- accounts ----------
  profile(id: string) {
    const r = this.row(id); if (!r) return null;
    return { name: r.name as string, balance: r.balance as number, earned: r.earned as number, spent: r.spent as number, free: FREE_PER_DAY.account - this.freeUsed(r), passkeys: this.sql("SELECT COUNT(*) AS n FROM passkey WHERE account = ?", id)[0].n as number };
  }
  async create(name: unknown): Promise<{ id: string; code: string }> {
    const id = token(12), raw = [...crypto.getRandomValues(new Uint8Array(20))].map((x) => B32[x & 31]).join("");
    this.sql("INSERT INTO account (id, name, code_hash, created) VALUES (?, ?, ?, ?)", id, cleanName(name, "Friend"), await sha256(raw), this.now());
    return { id, code: raw.match(/.{5}/g)!.join("-") };
  }
  async byCode(code: unknown): Promise<string | undefined> {
    const raw = typeof code === "string" ? code.toUpperCase().replace(/[\s-]/g, "") : "";
    return raw.length === 20 ? this.sql("SELECT id FROM account WHERE code_hash = ?", await sha256(raw))[0]?.id : undefined;
  }
  remove(id: string): void {
    this.sql("DELETE FROM passkey WHERE account = ?", id); this.sql("DELETE FROM session WHERE account = ?", id); this.sql("DELETE FROM account WHERE id = ?", id);
  }
  async startSession(account: string): Promise<string> {
    const t = token(24); this.sql("DELETE FROM session WHERE expires < ?", this.now());
    this.sql("INSERT INTO session VALUES (?, ?, ?)", await sha256(t), account, this.now() + SESSION_MS);
    return t;
  }
  async endSession(cookie: string | null): Promise<void> { const t = readCookie(cookie); if (t) this.sql("DELETE FROM session WHERE hash = ?", await sha256(t)); }
  async fromCookie(cookie: string | null): Promise<string | undefined> {
    const t = readCookie(cookie);
    return t ? this.sql("SELECT account FROM session WHERE hash = ? AND expires > ?", await sha256(t), this.now())[0]?.account : undefined;
  }

  // ---------- passkeys (WebAuthn, no attestation) ----------
  challenge(): string {
    const c = token(32); this.sql("DELETE FROM challenge WHERE expires < ?", this.now());
    this.sql("INSERT INTO challenge VALUES (?, ?)", c, this.now() + CHALLENGE_MS); return c;
  }
  /** Checks what the browser signed over: right ceremony, our one-time challenge, our origin, a real tap. */
  private async checkCeremony(type: string, origin: string, clientData: Uint8Array, auth: Uint8Array): Promise<boolean> {
    const c = JSON.parse(new TextDecoder().decode(clientData));
    if (typeof c.challenge !== "string" || !this.sql("DELETE FROM challenge WHERE id = ? AND expires > ? RETURNING id", c.challenge, this.now()).length) return false;
    const rp = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(new URL(origin).hostname)));
    return c.type === type && c.origin === origin && auth.length >= 37 && same(auth.slice(0, 32), rp) && (auth[32] & 1) === 1;
  }
  async readNewPasskey(b: any, origin: string): Promise<{ id: string; key: string; alg: number } | null> {
    try {
      if (!(await this.checkCeremony("webauthn.create", origin, unb64u(b.clientData), unb64u(b.authData)))) return null;
      unb64u(b.id); await importKey(b.publicKey, b.alg); // throws if it is not a usable key
      return this.sql("SELECT id FROM passkey WHERE id = ?", b.id).length ? null : { id: b.id, key: b.publicKey, alg: b.alg };
    } catch { return null; }
  }
  addPasskey(account: string, k: { id: string; key: string; alg: number }): boolean {
    if (this.sql("SELECT COUNT(*) AS n FROM passkey WHERE account = ?", account)[0].n >= MAX_KEYS) return false;
    this.sql("INSERT INTO passkey VALUES (?, ?, ?, ?)", k.id, account, k.key, k.alg); return true;
  }
  async byPasskey(b: any, origin: string): Promise<string | undefined> {
    try {
      const client = unb64u(b.clientData), auth = unb64u(b.authData);
      if (!(await this.checkCeremony("webauthn.get", origin, client, auth))) return;
      const k = this.sql("SELECT * FROM passkey WHERE id = ?", String(b.id))[0]; if (!k) return;
      const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", client)), signed = new Uint8Array(auth.length + 32);
      signed.set(auth); signed.set(hash, auth.length);
      const sig = unb64u(b.signature), es = k.alg === -7;
      const ok = await crypto.subtle.verify(es ? { name: "ECDSA", hash: "SHA-256" } : "RSASSA-PKCS1-v1_5", await importKey(k.public_key, k.alg), es ? derToRaw(sig) : sig, signed);
      return ok ? k.account : undefined;
    } catch { return; }
  }
}

function importKey(spki: string, alg: unknown): Promise<CryptoKey> {
  if (alg !== -7 && alg !== -257) throw new Error("unsupported key type");
  return crypto.subtle.importKey("spki", unb64u(spki), alg === -7 ? { name: "ECDSA", namedCurve: "P-256" } : { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
}
/** Passkeys sign in DER; Web Crypto wants r and s as 32 bytes each. */
export function derToRaw(d: Uint8Array): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(64); let i = 2;
  if (d[0] !== 0x30) throw new Error("bad signature");
  for (const end of [32, 64]) {
    if (d[i] !== 2) throw new Error("bad signature");
    let n = d.slice(i + 2, i + 2 + d[i + 1]); i += 2 + d[i + 1];
    while (n.length > 32 && n[0] === 0) n = n.slice(1);
    if (n.length > 32) throw new Error("bad signature");
    out.set(n, end - n.length);
  }
  return out;
}
const readCookie = (h: string | null) => new RegExp(`(?:^|; *)${COOKIE}=([A-Za-z0-9_-]{32})(?:;|$)`).exec(h ?? "")?.[1];

const ERRORS: Record<string, [number, string]> = {
  bad_request: [400, "Bad request."],
  bad_method: [405, "Method not allowed."],
  bad_passkey: [403, "That passkey did not work here. Try again, or use your account code."],
  bad_code: [403, "That account code is not right."],
  signed_out: [401, "Sign in first."],
  too_many_keys: [409, `An account can have up to ${MAX_KEYS} passkeys.`],
  rate_limited: [429, "Too many tries from your network. Wait a while and try again."],
};
/** Per IP. A school shares one address, so these are generous for people and still useless for guessing codes. */
export class AccountLimits { tries = new SlidingWindow(60, 10 * 60_000); creates = new SlidingWindow(20, DAY); }

/**
 * GET    /api/account            -> {account | null, free}
 * POST   /api/account/challenge  -> {challenge}
 * POST   /api/account/register   {name, passkey?}  new account -> {code}; signed in: adds the passkey
 * POST   /api/account/login      {passkey} or {code}
 * POST   /api/account/logout
 * DELETE /api/account
 * `origin` is the site's own origin as the browser sees it.
 */
export async function handleAccount(req: { method: string; pathname: string; origin: string; originHeader: string | null; cookie: string | null; contentType: string | null; ip: string; body: () => Promise<string> }, a: Accounts, lim: AccountLimits): Promise<OpsResult> {
  const reply = (status: number, o: unknown, cookie?: string): OpsResult => ({ status, headers: { "content-type": "application/json", "cache-control": "no-store", ...(cookie !== undefined && { "set-cookie": cookie }) }, body: JSON.stringify(o) });
  const fail = (code: string) => reply(ERRORS[code][0], { code, message: ERRORS[code][1] });
  const setCookie = (t: string) => `${COOKIE}=${t}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${t ? SESSION_MS / 1000 : 0}${req.origin.startsWith("https:") ? "; Secure" : ""}`;
  const me = await a.fromCookie(req.cookie), action = req.pathname.slice("/api/account".length);

  if (req.method === "GET" && action === "") return reply(200, { account: me ? a.profile(me) : null, free: a.view({ account: me, ip: req.ip }).free });
  if (req.originHeader !== null && req.originHeader !== req.origin) return fail("bad_request"); // another site is asking
  if (req.method === "DELETE" && action === "") { if (!me) return fail("signed_out"); a.remove(me); return reply(200, { ok: true }, setCookie("")); }
  if (req.method !== "POST") return fail("bad_method");
  if (!req.contentType?.toLowerCase().startsWith("application/json")) return fail("bad_request");
  let b: any; try { b = JSON.parse(await req.body()); } catch { return fail("bad_request"); }
  if (!b || typeof b !== "object") return fail("bad_request");
  if (action === "/logout") { await a.endSession(req.cookie); return reply(200, { ok: true }, setCookie("")); }

  const now = Date.now(); lim.tries.sweep(now); lim.creates.sweep(now);
  if (lim.tries.take(req.ip, now)) return fail("rate_limited");
  if (action === "/challenge") return reply(200, { challenge: a.challenge() });
  if (action === "/login") {
    const id = b.passkey ? await a.byPasskey(b.passkey, req.origin) : await a.byCode(b.code);
    return id ? reply(200, { ok: true }, setCookie(await a.startSession(id))) : fail(b.passkey ? "bad_passkey" : "bad_code");
  }
  if (action === "/register") {
    const key = b.passkey ? await a.readNewPasskey(b.passkey, req.origin) : null;
    if (b.passkey && !key) return fail("bad_passkey");
    if (me) return !key ? fail("bad_request") : a.addPasskey(me, key) ? reply(200, { ok: true }) : fail("too_many_keys");
    if (lim.creates.take(req.ip, now)) return fail("rate_limited");
    const { id, code } = await a.create(b.name);
    if (key) a.addPasskey(id, key);
    return reply(201, { code }, setCookie(await a.startSession(id)));
  }
  return fail("bad_method");
}
