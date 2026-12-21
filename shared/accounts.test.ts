import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { AccountLimits, Accounts, EARN_PER_DAY, FREE_PER_DAY, MAX_STRIKES, handleAccount, type Payer } from "./accounts.js";
import { spotCheck } from "./spotcheck.js";
import { Hub, type Conn } from "./hub.js";
import { networkOf } from "./limits.js";
import { MODELS } from "./models.js";

const O = "https://gpu.example", DAY = 86_400_000;
/** Pay an account directly. */
const give = (a: Accounts, id: string, n: number) => { assert.equal(a.earn({ account: id, ip: "h" }, { ip: "q" }, n), n); a.verdict(id, true, n); };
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
    assert.deepEqual((await s.call("GET")).account, { name: "Yo", balance: 0, pending: 0, paused: false, earned: 0, spent: 0, free: 30, passkeys: 1 });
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
  give(a, id, 3); assert.ok(a.charge(p, FREE_PER_DAY.account - 1));
  const r = a.charge(p, 3)!; assert.deepEqual([r.free, r.paid], [1, 2]); assert.deepEqual(a.view(p), { balance: 1, free: 0, pending: 0 });
  assert.equal(a.charge(p, 2), null); assert.deepEqual(a.view(p), { balance: 1, free: 0, pending: 0 });
  a.refund(p, r); assert.deepEqual(a.view(p), { balance: 3, free: 1, pending: 0 }); t += DAY; assert.deepEqual(a.view(p), { balance: 3, free: 30, pending: 0 });
  a.refund(p, r); assert.equal(a.view(p).free, 30); // a refund from yesterday cannot exceed the allowance
  const g = { ip: "g" }; assert.ok(a.charge(g, 10)); assert.equal(a.charge(g, 1), null); assert.equal(a.view({ ip: "h" }).free, 10); t += DAY; assert.equal(a.view(g).free, 10);
});

class Fake implements Conn { got: any[] = []; send(d: string) { this.got.push(JSON.parse(d)); } close() {} all(t: string) { return this.got.filter((m) => m.type === t); } last(t: string) { return this.all(t).at(-1); } }
const RIGHT = { question: "2+2?", passes: (r: string) => r === "4" };
function network(a: Accounts) {
  const hub = new Hub({ credits: a, spotCheck: () => RIGHT }), big = MODELS[2], all: { s: { close(): void } }[] = [];
  const join = (role: string, ip: string, account?: string) => { const c = new Fake(), s = hub.connect(c, ip, account); s.message(JSON.stringify({ type: "hello", role, model: big.id })); const x = { c, s, say: (o: object) => s.message(JSON.stringify(o)) }; all.push(x); return x; };
  type T = ReturnType<typeof join>;
  const isCheck = (w: T) => w.c.last("job")?.messages[0].content === RIGHT.question;
  const reply = (w: T, text: string) => { const id = w.c.last("job").id; if (text) w.say({ type: "delta", id, text }); w.say({ type: "done", id }); };
  const ask = (x: T) => x.say({ type: "chat", model: big.id, messages: [{ role: "user", content: "q" }] });
  return { hub, join, reply, ask, isCheck, close: () => all.forEach((x) => x.s.close()) };
}
const settled = () => new Promise((r) => setTimeout(r, 5));

test("earnings wait for a spot check; own chats and unfinished answers earn nothing, and failures are refunded", async () => {
  const { a } = make(), n = network(a), helper = (await a.create("h")).id, asker = (await a.create("a")).id, purse = () => { const v = a.view({ account: helper, ip: "" }); return [v.balance, v.pending]; };
  const w = n.join("worker", "1", helper), c = n.join("client", "2", asker), self = n.join("client", "3", helper), sameNet = n.join("client", "1"); await settled();
  assert.deepEqual(c.c.last("credits"), { type: "credits", balance: 0, free: 30, pending: 0 });
  n.ask(self); n.reply(w, "x"); n.ask(sameNet); n.reply(w, "x"); assert.deepEqual(purse(), [0, 0]); assert.ok(!n.isCheck(w));
  n.ask(c); n.reply(w, "x"); assert.deepEqual(purse(), [0, 5]); assert.equal(c.c.last("credits").free, 25);
  assert.ok(n.isCheck(w)); assert.deepEqual(Object.keys(w.c.last("job")), Object.keys(w.c.all("job")[0])); // looks like any other job
  n.ask(c); assert.ok(n.isCheck(w)); assert.equal(c.c.last("routed") && c.c.all("routed").length, 1); // real chats wait for the check to end
  n.reply(w, "4"); assert.deepEqual(purse(), [5, 0]); assert.equal(w.c.last("credits").released, 5); assert.ok(!n.isCheck(w)); // and then go ahead
  c.say({ type: "cancel" }); n.ask(c); n.reply(w, ""); assert.equal(c.c.last("credits").free, 25); assert.deepEqual(purse(), [5, 0]);
  n.ask(sameNet); n.reply(w, "x"); n.ask(sameNet); assert.equal(sameNet.c.last("error").code, "no_credits"); // guests get 10 a day
  n.ask(c); w.say({ type: "error", id: w.c.last("job").id }); assert.equal(c.c.last("credits").free, 20); c.s.close(); assert.equal(a.view({ account: asker, ip: "" }).free, 25);
  n.close();
});
test("a device that returns junk never gets paid and is paused, on every tab and after reconnecting", async () => {
  let t = 100 * DAY; const { a } = make(() => t), n = network(a), cheat = (await a.create("c")).id;
  const w = n.join("worker", "1", cheat), other = n.join("worker", "9", cheat);
  for (let i = 0; i < MAX_STRIKES; i++) {
    const c = n.join("client", `2${i}`); await settled(); const before = [w.c.all("job").length, other.c.all("job").length];
    n.ask(c); const x = w.c.all("job").length > before[0] ? w : other; n.reply(x, "junk"); assert.ok(n.isCheck(x)); n.reply(x, "junk");
  }
  // Strikes belong to the account, so spreading junk over two tabs does not help.
  assert.equal(w.c.last("error")?.code, "paused"); assert.equal(other.c.last("error")?.code, "paused");
  assert.deepEqual([a.profile(cheat)!.balance, a.profile(cheat)!.pending, a.profile(cheat)!.paused], [0, 0, true]);
  assert.equal(n.join("worker", "5", cheat).c.last("error").code, "paused"); assert.equal(a.earn({ account: cheat, ip: "1" }, { ip: "2" }, 5), 0);
  t += DAY + 1; assert.ok(n.join("worker", "5", cheat).c.last("registered")); n.close();
});
test("dodging a check keeps the credits pending; a device cannot name its own price", async () => {
  const { a } = make(), n = network(a), id = (await a.create("d")).id, w = n.join("worker", "1", id), c = n.join("client", "2"); await settled();
  n.ask(c); w.say({ type: "delta", id: w.c.last("job").id, text: "x" }); w.say({ type: "done", id: w.c.last("job").id, credits: 999, earned: 999, tokensPerSec: 1e9 });
  w.say({ type: "error", id: w.c.last("job").id }); assert.deepEqual([a.profile(id)!.balance, a.profile(id)!.pending], [0, 5]);
  w.say({ type: "credits", released: 50 }); w.say({ type: "done", id: "made-up" }); w.s.close(); assert.deepEqual([a.profile(id)!.balance, a.profile(id)!.pending], [0, 5]);
  const again = n.join("worker", "1", id); n.ask(c); n.reply(again, "x"); assert.ok(n.isCheck(again)); n.reply(again, "4"); assert.equal(a.profile(id)!.balance, 10); n.close();
});
test("a check speaks for one device: another tab's credits stay pending, and a failed one loses them", async () => {
  const { a } = make(), n = network(a), id = (await a.create("m")).id, purse = () => [a.profile(id)!.balance, a.profile(id)!.pending];
  const c = n.join("client", "2"), d = n.join("client", "3"), w = n.join("worker", "1", id); await settled();
  n.ask(c); n.reply(w, "x"); assert.ok(n.isCheck(w)); // w is busy with its check, so the next chat goes to junk
  const junk = n.join("worker", "1", id); n.ask(d); n.reply(junk, "junk"); assert.ok(n.isCheck(junk)); assert.deepEqual(purse(), [0, 10]);
  n.reply(w, "4"); assert.deepEqual(purse(), [5, 5]); // only what w earned
  n.reply(junk, "junk"); assert.deepEqual(purse(), [5, 0]); n.close();
});
test("closing the tab during a check loses what it was about", async () => {
  const { a } = make(), n = network(a), id = (await a.create("l")).id, w = n.join("worker", "1", id), c = n.join("client", "2"); await settled();
  n.ask(c); n.reply(w, "x"); assert.ok(n.isCheck(w)); assert.equal(a.profile(id)!.pending, 5); w.s.close(); assert.equal(a.profile(id)!.pending, 0); n.close();
});
test("one honest device cannot cancel out the strikes of others", async () => {
  const { a } = make(), id = (await a.create("s")).id; let r;
  for (const pass of [false, true, false, false, true, false, false]) r = a.verdict(id, pass, 0);
  assert.equal(r!.blocked, true);
});
test("accounts made before spot checks existed keep working", () => {
  const { db } = make(); db.exec("DROP TABLE account; CREATE TABLE account (id TEXT PRIMARY KEY, name TEXT NOT NULL, code_hash TEXT NOT NULL UNIQUE, created INTEGER NOT NULL, balance INTEGER NOT NULL DEFAULT 0, earned INTEGER NOT NULL DEFAULT 0, spent INTEGER NOT NULL DEFAULT 0, free_day INTEGER NOT NULL DEFAULT 0, free_used INTEGER NOT NULL DEFAULT 0); INSERT INTO account (id, name, code_hash, created, balance) VALUES ('old', 'Old', 'h', 1, 7)");
  const open = () => new Accounts((q, ...p) => db.prepare(q).all(...p)); open(); const a = open(); // twice: the second start finds the columns there
  give(a, "old", 5); assert.deepEqual([a.profile("old")!.balance, a.profile("old")!.pending, a.profile("old")!.paused], [12, 0, false]);
});
test("one IPv6 customer counts as one network", () => {
  for (const ip of ["2001:db8:1:2::1", "2001:0db8:1:2:aaaa:bbbb:cccc:dddd", "2001:DB8:1:2:0:0:0:9"]) assert.equal(networkOf(ip), "2001:db8:1:2::/64");
  assert.notEqual(networkOf("2001:db8:1:3::1"), networkOf("2001:db8:1:2::1")); assert.equal(networkOf("::1"), "0:0:0:0::/64");
  assert.equal(networkOf("1.2.3.4"), "1.2.3.4"); assert.equal(networkOf("::ffff:1.2.3.4"), "1.2.3.4"); assert.equal(networkOf("unknown"), "unknown");
});
test("daily caps per pair, network and account", async () => {
  let t = 100 * DAY; const { a } = make(() => t), ids = [(await a.create("1")).id, (await a.create("2")).id];
  const total = (h: Payer, asker: (i: number) => Payer) => { let s = 0; for (let i = 0; i < 200; i++) s += a.earn(h, asker(i), 5); return s; };
  assert.equal(total({ account: ids[0], ip: "h" }, () => ({ ip: "friend" })), EARN_PER_DAY.pair);
  assert.equal(total({ account: ids[0], ip: "h" }, (i) => ({ ip: `x${i}` })), EARN_PER_DAY.account - EARN_PER_DAY.pair);
  assert.equal(total({ account: ids[1], ip: "h" }, (i) => ({ ip: `x${i}` })), EARN_PER_DAY.ip - EARN_PER_DAY.account);
  t += DAY; assert.equal(a.earn({ account: ids[0], ip: "h" }, { ip: "friend" }, 5), 5);
});
test("chat limits follow the account across networks", async () => {
  const { a } = make(), n = network(a), id = (await a.create("x")).id; for (let i = 0; i < 5; i++) { a.earn({ account: id, ip: "h" }, { ip: `q${i}` }, 20); } a.verdict(id, true, 99); const w = n.join("worker", "1");
  let limited = 0; for (let i = 0; i < 13; i++) { const c = n.join("client", `ip${i}`, id); await settled(); n.ask(c); if (c.c.last("error")?.code === "rate_limited") limited++; else n.reply(w, "x"); c.s.close(); }
  assert.equal(limited, 1);
  const tabs = [1, 2, 3, 4, 5].map((i) => n.join("worker", `w${i}`, id)); assert.equal(tabs.filter((x) => x.c.last("registered")).length, 4); n.close();
});
test("sign-up needs the human check when there is one, and is limited per network", async () => {
  const { a } = make(), lim = new AccountLimits(), reg = async (turnstile?: string, ip = "1") => JSON.parse((await handleAccount({ method: "POST", pathname: "/api/account/register", origin: O, originHeader: O, contentType: "application/json", cookie: null, ip, body: async () => JSON.stringify({ name: "x", turnstile }), verifyHuman: async (tok) => tok === "human" }, a, lim)).body);
  assert.equal((await reg()).code, "human_check"); assert.equal((await reg("bot")).code, "human_check");
  for (let i = 0; i < 5; i++) assert.ok((await reg("human")).code.length > 20); assert.equal((await reg("human")).code, "too_many_accounts"); assert.ok((await reg("human", "2")).code.length > 20);
});
test("spot checks: right answers pass; echoes, junk and answer lists do not", () => {
  const everything = Array.from({ length: 60 }, (_, i) => i).join(" ") + " Paris Rome Madrid Berlin Tokyo Cairo Athens Lisbon London Moscow Beijing Ottawa Dublin Vienna Warsaw Oslo Stockholm Havana Lima Seoul cold down right night white close closed dry sad no south winter full ".repeat(3);
  const seen = new Set<string>();
  for (let i = 0; i < 3000; i++) {
    const c = spotCheck(), q = c.question; seen.add(q);
    for (const bad of [q, `You asked: ${q}`, "", "ok", "This is a mock reply", "I'm not sure.", everything]) assert.equal(c.passes(bad), false, `${q} -> ${bad.slice(0, 40)}`);
    const nums = q.match(/\d+/g); if (nums) { const s = Number(nums[0]) + Number(nums[1]); assert.ok(c.passes(`The answer is **${s}**.`) && c.passes(`<think>${nums} hm 999</think>\n${s}`) && !c.passes(`${s}7`) && !c.passes(`<think>${s}</think>dunno`), q); }
  }
  assert.ok(seen.size > 500);
  assert.ok(spotCheck(() => 0.3).question.includes("capital"));
  // A correct answer may go on to mention the other two.
  for (let i = 0; i < 500; i++) { const c = spotCheck(() => i % 2 ? Math.random() * 0.24 + 0.75 : Math.random()), list = /animal: (.*)\?$/.exec(c.question)?.[1].split(", "); if (list) assert.equal(list.filter((x) => c.passes(`The ${x} is an animal. ${list.filter((y) => y !== x).join(" and ")} are objects.`)).length, 1, c.question); }
});
