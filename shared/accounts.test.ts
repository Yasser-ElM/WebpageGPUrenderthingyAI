import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { AccountLimits, Accounts, FREE_PER_DAY, handleAccount } from "./accounts.js";
import { Hub, type Conn } from "./hub.js";
import { MODELS } from "./models.js";

const O = "https://gpu.example", DAY = 86_400_000;
const make = (now?: () => number) => { const db = new DatabaseSync(":memory:"); return { db, a: new Accounts((q, ...p) => db.prepare(q).all(...p), now) }; };
function site(a: Accounts) {
  const lim = new AccountLimits(); let cookie: string | null = null;
  return {
    get cookie() { return cookie; }, set cookie(c) { cookie = c; },
    async call(method: string, action = "", body: any = {}, o: { originHeader?: string; contentType?: string } = {}) {
      const r = await handleAccount({ method, pathname: "/api/account" + action, origin: O, originHeader: O, contentType: "application/json", ...o, cookie, ip: "1.1.1.1", body: async () => JSON.stringify(body) }, a, lim);
      const set = r.headers["set-cookie"]; if (set) cookie = set.split(";")[0]; return { status: r.status, set, ...JSON.parse(r.body) };
    },
  };
}
/** A software passkey. */
function device(alg: -7 | -257 = -7) {
  const { publicKey, privateKey } = alg === -7 ? generateKeyPairSync("ec", { namedCurve: "P-256" }) : generateKeyPairSync("rsa", { modulusLength: 2048 });
  const id = Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString("base64url");
  const parts = (type: string, challenge: string, origin: string, host: string, flags = 1) => ({ client: Buffer.from(JSON.stringify({ type, challenge, origin })), auth: Buffer.concat([createHash("sha256").update(host).digest(), Buffer.from([flags, 0, 0, 0, 0])]) });
  return {
    create(challenge: string, origin = O) { const p = parts("webauthn.create", challenge, origin, "gpu.example"); return { id, alg, publicKey: publicKey.export({ type: "spki", format: "der" }).toString("base64url"), clientData: p.client.toString("base64url"), authData: p.auth.toString("base64url") }; },
    get(challenge: string, origin = O, host = "gpu.example", flags = 1) { const p = parts("webauthn.get", challenge, origin, host, flags); return { id, clientData: p.client.toString("base64url"), authData: p.auth.toString("base64url"), signature: sign("sha256", Buffer.concat([p.auth, createHash("sha256").update(p.client).digest()]), privateKey).toString("base64url") }; },
  };
}

test("passkey account: create, sign out, sign in, delete", async () => {
  for (const alg of [-7, -257] as const) {
    const s = site(make().a), d = device(alg), ch = async () => (await s.call("POST", "/challenge")).challenge;
    const made = await s.call("POST", "/register", { name: " Yo\u202e ", passkey: d.create(await ch()) });
    assert.equal(made.status, 201); assert.match(made.code, /^([A-Z2-9]{5}-){3}[A-Z2-9]{5}$/); assert.match(made.set!, /HttpOnly; SameSite=Lax; .*Secure/);
    assert.deepEqual((await s.call("GET")).account, { name: "Yo", balance: 0, earned: 0, spent: 0, free: 30, passkeys: 1 });
    const old = s.cookie; await s.call("POST", "/logout"); assert.equal((await s.call("GET")).account, null);
    s.cookie = old; assert.equal((await s.call("GET")).account, null); // the old cookie is dead, not just forgotten
    for (let i = 0; i < 12; i++) { assert.equal((await s.call("POST", "/login", { passkey: d.get(await ch()) })).status, 200); await s.call("POST", "/logout"); } // signatures vary in length
    await s.call("POST", "/login", { code: made.code.toLowerCase() }); assert.equal((await s.call("GET")).account.name, "Yo");
    assert.equal((await s.call("DELETE")).status, 200); assert.equal((await s.call("POST", "/login", { code: made.code })).code, "bad_code");
  }
});
test("passkey checks: replay, other site, wrong host, no tap, forged signature, duplicate", async () => {
  const s = site(make().a), d = device(), ch = async () => (await s.call("POST", "/challenge")).challenge;
  assert.equal((await s.call("POST", "/register", { passkey: d.create(await ch(), "https://evil.example") })).code, "bad_passkey");
  await s.call("POST", "/register", { name: "a", passkey: d.create(await ch()) }); await s.call("POST", "/logout");
  assert.equal((await s.call("POST", "/register", { name: "b", passkey: d.create(await ch()) })).code, "bad_passkey");
  const once = d.get(await ch()); assert.equal((await s.call("POST", "/login", { passkey: once })).status, 200); await s.call("POST", "/logout");
  const bad = [once, d.get("made-up"), d.get(await ch(), "https://evil.example"), d.get(await ch(), O, "evil.example"), d.get(await ch(), O, "gpu.example", 0), { ...device().get(await ch()), id: once.id }, { ...d.get(await ch()), signature: "AAAA" }, { id: 5 }, d.create(await ch())];
  for (const passkey of bad) assert.equal((await s.call("POST", "/login", { passkey })).code, "bad_passkey");
});
test("account API refuses other sites, forms and guessing; secrets are stored only as hashes", async () => {
  const { a, db } = make(), s = site(a);
  assert.equal((await s.call("POST", "/register", { name: "x" }, { originHeader: "https://evil.example" })).status, 400);
  assert.equal((await s.call("POST", "/register", { name: "x" }, { contentType: "text/plain" })).status, 400);
  assert.equal((await s.call("DELETE")).status, 401);
  const { code } = await s.call("POST", "/register", { name: "x" });
  const dump = JSON.stringify(["account", "session", "passkey"].map((t) => db.prepare(`SELECT * FROM ${t}`).all()));
  assert.ok(!dump.includes(code.replace(/-/g, "")) && !dump.includes(s.cookie!.split("=")[1]));
  let r; for (let i = 0; i < 61; i++) r = await s.call("POST", "/login", { code: "AAAAA-AAAAA-AAAAA-AAAAA" }); assert.equal(r!.code, "rate_limited");
});
test("free allowance is used first, resets daily, then credits; refunds go back where they came from", async () => {
  let t = 100 * DAY; const { a } = make(() => t); const { id } = await a.create("x"), p = { account: id, ip: "i" };
  a.earn(id, 3); assert.ok(a.charge(p, FREE_PER_DAY.account - 1));
  const r = a.charge(p, 3)!; assert.deepEqual([r.free, r.paid], [1, 2]); assert.deepEqual(a.view(p), { balance: 1, free: 0 });
  assert.equal(a.charge(p, 2), null); assert.deepEqual(a.view(p), { balance: 1, free: 0 });
  a.refund(p, r); assert.deepEqual(a.view(p), { balance: 3, free: 1 }); t += DAY; assert.deepEqual(a.view(p), { balance: 3, free: 30 });
  a.refund(p, r); assert.equal(a.view(p).free, 30); // a refund from yesterday cannot exceed the allowance
  const g = { ip: "g" }; assert.ok(a.charge(g, 10)); assert.equal(a.charge(g, 1), null); assert.equal(a.view({ ip: "h" }).free, 10); t += DAY; assert.equal(a.view(g).free, 10);
});

class Fake implements Conn { got: any[] = []; send(d: string) { this.got.push(JSON.parse(d)); } close() {} last(t: string) { return this.got.filter((m) => m.type === t).at(-1); } }
test("a helper earns what the answer cost, never from itself, and failures cost nothing", async () => {
  const { a } = make(), hub = new Hub({ credits: a }), big = MODELS[2], helper = (await a.create("h")).id, asker = (await a.create("a")).id;
  const join = (role: string, ip: string, account?: string) => { const c = new Fake(), s = hub.connect(c, ip, account); s.message(JSON.stringify({ type: "hello", role, model: big.id })); return { c, s, say: (o: object) => s.message(JSON.stringify(o)) }; };
  const w = join("worker", "1", helper), c = join("client", "2", asker), self = join("client", "3", helper), sameNet = join("client", "1"); await new Promise((r) => setTimeout(r, 5));
  const ask = (x: typeof c, end: "done" | "error" | "cancel" | "empty") => {
    x.say({ type: "chat", model: big.id, messages: [{ role: "user", content: "q" }] }); const id = w.c.last("job").id;
    if (end === "error") { w.say({ type: "error", id }); return; } // retried, nobody else is there: stays queued
    if (end === "cancel") { x.say({ type: "cancel" }); return; }
    if (end === "done") w.say({ type: "delta", id, text: "a" }); w.say({ type: "done", id });
  };
  assert.deepEqual(c.c.last("credits"), { type: "credits", balance: 0, free: 30 });
  ask(c, "done"); assert.equal(a.view({ account: helper, ip: "" }).balance, 5); assert.equal(w.c.last("credits").earned, 5); assert.equal(c.c.last("credits").free, 25);
  ask(self, "done"); ask(sameNet, "done"); assert.equal(a.view({ account: helper, ip: "" }).balance, 5);
  ask(c, "cancel"); ask(c, "empty"); assert.equal(c.c.last("credits").free, 25); assert.equal(a.view({ account: helper, ip: "" }).balance, 5);
  ask(sameNet, "done"); ask(sameNet, "done"); assert.equal(sameNet.c.last("error").code, "no_credits"); // guests: 10 a day
  ask(c, "error"); assert.equal(c.c.last("credits").free, 20); c.s.close(); assert.equal(a.view({ account: asker, ip: "" }).free, 25);
  for (const x of [w, self, sameNet]) x.s.close();
});
