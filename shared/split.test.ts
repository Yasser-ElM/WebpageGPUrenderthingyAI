import { afterEach, test } from "node:test";
import assert from "node:assert/strict";
import { Room, newRoom } from "./rooms.js";
import { MODELS, SPLIT_MODELS } from "./models.js";
import { LEAD_GRACE_MS } from "./split.js";
import { KEY, box, question, unbox } from "./fake.js";

const { SPLIT_MODELS: ENGINE_MODELS } = await import(new URL("../web/split/models.js", import.meta.url).href);
const M = SPLIT_MODELS[0].id, CODE = "x".repeat(300), settle = () => new Promise((r) => setTimeout(r, 15));
const open: Tab[] = []; afterEach(() => { for (const t of open.splice(0)) t.s.close(); }); // hubs keep a timer while anyone is connected
class Tab {
  got: any[] = []; closed = ""; s; asks = "";
  constructor(hub: Room["hub"], ip: string, hello: object) { this.s = hub.connect({ send: (d) => { const m = JSON.parse(d); this.got.push(m); if (m.type === "routed") this.say(question(m, this.asks)); }, close: (_c, r) => { this.closed ||= r ?? "closed"; } }, ip); open.push(this); this.say({ type: "hello", key: KEY, ...hello }); }
  say(o: any) { if (o.type === "chat") this.asks = o.asks; this.s.message(JSON.stringify(o)); }
  all(type: string) { return this.got.filter((m) => m.type === type); }
  last(type: string) { return this.all(type).at(-1); }
}
async function make(locked = false) {
  let t = 1_000_000, ip = 0; const code = locked ? "AB".repeat(32) : undefined, made = (await newRoom({ name: "Big", model: M, access: code }))!, room = new Room(made.record, { save() {}, now: () => t });
  const help = async (tab: string, offerGB: unknown, extra: object = {}) => { const x = new Tab(room.hub, `1.1.1.${++ip}`, { role: "worker", model: M, name: tab, tab, offerGB, code, ...extra }); await settle(); return x; };
  const chat = async () => { const x = new Tab(room.hub, `2.2.2.${++ip}`, { role: "client", code }); await settle(); return x; };
  const wait = async (ms: number, alive: Tab[]) => { for (let left = ms; left > 0; left -= 5_000) { t += Math.min(5_000, left); alive.forEach((x) => x.say({ type: "heartbeat" })); room.hub.sweep(); } await settle(); };
  return { room, made, help, chat, wait };
}
const id = (x: Tab) => x.last("group").you, leads = (x: Tab) => x.last("group").lead === id(x), ready = (x: Tab, chats = 2, places: unknown[] = []) => x.say({ type: "group", phase: "ready", chats, layers: 36, places });
const ask = (q: string) => ({ type: "chat", model: M, asks: q });

test("every split model is one the engine knows, and none can be mistaken for an ordinary one", () => {
  for (const m of SPLIT_MODELS) { assert.ok(m.split); assert.equal(ENGINE_MODELS.find((x: any) => x.id === m.id)?.gb, m.downloadGB); assert.ok(!MODELS.some((x) => x.id === m.id)); }
});
test("the first computer leads, a bigger one takes over only while nothing is loaded", async () => {
  const { help } = await make(), a = await help("a", 4); assert.ok(leads(a)); assert.deepEqual(a.last("group").members, []);
  const b = await help("b", 8); assert.ok(leads(b)); assert.ok(!leads(a)); assert.deepEqual(b.last("group").members, [id(a)]); assert.equal(a.last("group").members, undefined, "helpers aren't told who else is here");
  b.say({ type: "group", phase: "loading", progress: 0.2 }); const c = await help("c", 100); assert.ok(leads(b)); assert.ok(!leads(c)); assert.equal(b.last("group").members.length, 2);
});
test("a computer has to say how much memory it offers", async () => {
  const { help } = await make(); for (const bad of [undefined, 0, -1, "8", null, 1e9]) assert.equal((await help("a", bad)).last("error").code, "bad_model");
});
test("introductions only pass between the lead and a helper", async () => {
  const { help, chat } = await make(), a = await help("a", 8), b = await help("b", 4), c = await help("c", 4), p = await chat();
  a.say({ type: "signal", to: id(b), n: 1, code: CODE }); assert.deepEqual(b.last("signal"), { type: "signal", from: id(a), n: 1, code: CODE });
  b.say({ type: "signal", to: id(c), n: 1, code: CODE }); assert.equal(c.last("signal"), undefined); assert.equal(a.last("signal").from, id(b));
  p.say({ type: "signal", to: id(c), n: 1, code: CODE }); assert.equal(c.last("signal"), undefined);
  for (const code of ["", "short", 5, "<b>" + CODE, "x".repeat(13_000)]) a.say({ type: "signal", to: id(c), n: 1, code }); a.say({ type: "signal", to: "nobody", n: 1, code: CODE }); assert.equal(c.last("signal"), undefined);
  for (let i = 0; i < 1000; i++) a.say({ type: "signal", to: id(c), n: i, code: CODE }); assert.ok(c.all("signal").length <= 200, "limited per minute");
});
test("nobody can ask until the model is loaded, then only the lead answers", async () => {
  const { help, chat, room } = await make(), a = await help("a", 8), b = await help("b", 4), p = await chat();
  p.say(ask("hi")); assert.equal(p.last("error").code, "no_workers"); ready(b); p.say(ask("hi")); assert.equal(a.last("job"), undefined, "a helper can't claim the group is ready");
  ready(a, 2, [{ id: id(a), state: "layers", from: 0, to: 20 }, { id: id(b), state: "layers", from: 20, to: 36 }, { id: "ghost", state: "layers" }, null]);
  p.say(ask("hi")); const job = a.last("job"); assert.equal(b.last("job"), undefined);
  a.say({ type: "delta", id: job.id, box: box("yo") }); a.say({ type: "done", id: job.id }); assert.equal(p.last("delta").box, box("yo")); assert.ok(p.last("done"));
  assert.deepEqual(room.hub.devices().map((d: any) => d.place), [{ lead: true, state: "layers", from: 0, to: 20, of: 36 }, { lead: false, state: "layers", from: 20, to: 36, of: 36 }]);
});
test("chats stay private and separate, at most as many at once as the group has room for", async () => {
  const { help, chat } = await make(), a = await help("a", 8), b = await help("b", 4), [p, q, r] = [await chat(), await chat(), await chat()]; ready(a, 2);
  p.say(ask("secret-p")); q.say(ask("secret-q")); r.say(ask("secret-r")); const jobs = a.all("job"); assert.equal(jobs.length, 2); assert.notEqual(jobs[0].chat, jobs[1].chat); assert.equal(r.last("queued").position, 1);
  a.say({ type: "delta", id: jobs[0].id, box: box("for-p") }); b.say({ type: "delta", id: jobs[1].id, box: box("FAKE") });
  assert.equal(p.last("delta").box, box("for-p")); assert.deepEqual(jobs.map((j: any) => unbox(j.box)), ["secret-p", "secret-q"]); for (const x of [q, r]) assert.equal(x.last("delta"), undefined); for (const t of ["secret-p", "secret-q", "secret-r", "for-p"]) assert.ok(!JSON.stringify([b.got, q.got, r.got]).includes(box(t)));
  a.say({ type: "done", id: jobs[0].id }); assert.equal(a.all("job").length, 3, "the next in line gets the free place");
  p.s.close(); assert.deepEqual(a.last("forget"), { type: "forget", chat: jobs[0].chat });
});
test("a lead that drops out for a moment stays the lead, and a gone one is replaced", async () => {
  const { help, chat, wait } = await make(), a = await help("a", 8), b = await help("b", 4), c = await help("c", 6), p = await chat(), me = id(a); ready(a); p.say(ask("hi"));
  a.s.close(); assert.equal(p.last("error").code, "worker_lost"); assert.match(p.last("error").message, /leading/); await wait(5_000, [b, c]); assert.equal(b.last("group").lead, me);
  const a2 = await help("a", 8, { leading: true }); assert.ok(leads(a2)); assert.equal(id(a2), me); assert.equal(b.last("group").lead, me);
  a2.s.close(); await wait(LEAD_GRACE_MS, [b, c]); assert.ok(leads(c), "the biggest offer"); assert.equal(b.last("group").lead, id(c)); c.say({ type: "group", phase: "loading" });
  const a3 = await help("a", 8, { leading: true }); assert.ok(!leads(a3), "too late: it is a helper now");
});
test("after the matchmaker restarts, the group keeps its lead whoever comes back first", async () => {
  const { help, wait } = await make(), b = await help("b", 9, { linked: true }); assert.equal(b.last("group"), undefined); const a = await help("a", 4, { linked: true, leading: true }); assert.ok(leads(a)); assert.equal(b.last("group").lead, id(a));
  const o = await make(), d = await o.help("d", 4, { linked: true }); await o.wait(LEAD_GRACE_MS, [d]); assert.ok(leads(d), "nobody came back"); void wait;
});
test("a reconnecting tab replaces its old connection", async () => {
  const { help, room } = await make(), a = await help("a", 8), a2 = await help("a", 8); assert.ok(a.closed); assert.equal(a2.closed, ""); assert.ok(leads(a2)); assert.equal(room.hub.devices().length, 1);
});
test("reports from the lead are cleaned before anyone sees them", async () => {
  const { help, chat } = await make(), a = await help("a", 8), p = await chat(); a.s.message('{"type":"group","phase":"waiting","missingGB":1e999,"progress":-5,"places":"x"}'); await new Promise((r) => setTimeout(r, 350));
  assert.deepEqual(p.last("stats").split, { phase: "waiting", offeredGB: 8, missingGB: null, progress: 0 });
  a.say({ type: "group", phase: "ready", chats: 0 }); a.say({ type: "group", phase: "<b>" }); p.say(ask("hi")); assert.equal(p.last("error").code, "no_workers");
  a.say({ type: "group", phase: "ready", chats: 9999 }); const before = p.all("stats").length; for (let i = 0; i < 500; i++) a.say({ type: "group", phase: "loading", progress: i / 500 }); await new Promise((r) => setTimeout(r, 350)); assert.ok(p.all("stats").length - before <= 2, "chat tabs aren't flooded");
});
test("a locked split room needs its code to join the group", async () => {
  const { help, room } = await make(true); assert.equal((await help("a", 8, { code: "wrong" })).last("error").code, "wrong_code"); assert.equal(room.hub.devices().length, 0); const a = await help("a", 8); assert.ok(leads(a));
});
