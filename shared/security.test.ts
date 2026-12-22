// Attacks found in the December 2026 security test. Each one worked before its fix.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Hub, type HubOptions } from "./hub.js";
import { LIMITS, netOf } from "./limits.js";
import { KEY, box, question } from "./fake.js";
import { MODELS } from "./models.js";
import { Room, newRoom } from "./rooms.js";

const M = MODELS[0].id;
class Peer {
  got: any[] = []; closed = ""; private s;
  constructor(hub: Hub, ip: string, hello?: object) { this.s = hub.connect({ send: (d) => { const m = JSON.parse(d); this.got.push(m); if (m.type === "routed") this.say(question(m)); }, close: (_c, r) => { this.closed ||= r ?? "closed"; } }, ip); if (hello) this.say({ type: "hello", key: KEY, ...hello }); }
  say(o: object) { this.s.message(JSON.stringify(o)); }
  last(type: string) { return this.got.filter((m) => m.type === type).at(-1); }
  leave() { this.s.close(); }
}
const settle = () => new Promise((r) => setTimeout(r, 5));
const make = (o: HubOptions = {}) => { let t = 1_000_000; const hub = new Hub({ now: () => t, ...o }); return { hub, wait: (ms: number) => { t += ms; hub.sweep(); } }; };
const helper = (hub: Hub, ip: string) => new Peer(hub, ip, { role: "worker", model: M }), chatter = (hub: Hub, ip = "9.9.9.9") => new Peer(hub, ip, { role: "client" });
const ask = { type: "chat", model: M };

test("a whole IPv6 home block counts as one visitor", () => {
  assert.equal(netOf("2001:db8:1:2::1"), netOf("2001:0DB8:0001:0002:ffff:1:2:3")); assert.notEqual(netOf("2001:db8:1:2::1"), netOf("2001:db8:1:3::1"));
  assert.equal(netOf("::1"), "0:0:0:0::/64"); assert.equal(netOf("::ffff:1.2.3.4"), "1.2.3.4"); assert.equal(netOf("1.2.3.4"), "1.2.3.4"); assert.equal(netOf("unknown"), "unknown");
});
test("changing IPv6 address does not give more tries at a room code", async () => {
  const made = (await newRoom({ access: "AB".repeat(32) }))!, room = new Room(made.record, { save() {} }), codes: string[] = [];
  for (let i = 1; i <= 12; i++) { const r = await room.info("AAAA-AAAA", `2001:db8::${i}`); if (!r.ok) codes.push(r.code); }
  assert.deepEqual(codes.slice(9), ["wrong_code", "too_many_tries", "too_many_tries"]);
  assert.ok((await room.info("AB".repeat(32), "2001:db8:0:1::1")).ok, "someone else with the right code still gets in");
});
test("silent connections are closed, and cannot keep a room alive", () => {
  const { hub, wait } = make(), p = new Peer(hub, "1.1.1.1"); wait(5_000); assert.equal(p.closed, ""); wait(6_000); assert.equal(p.closed, "no hello"); assert.equal(hub.connected, 0);
});
test("one network cannot open endless connections, and others are not affected", () => {
  const { hub } = make(), all = Array.from({ length: 50 }, () => new Peer(hub, "1.1.1.1")), max = LIMITS.maxWorkersPerIp + LIMITS.maxClientsPerIp + 10;
  assert.equal(all.filter((p) => !p.closed).length, max); assert.equal(hub.connected, max); assert.equal(all.at(-1)!.last("error").code, "too_many_clients");
  const other = new Peer(hub, "2.2.2.2"); assert.equal(other.closed, ""); [...all, other].forEach((p) => p.leave());
});
test("flooding closes the connection, normal speed does not", async () => {
  const { hub, wait } = make(), w = helper(hub, "1.1.1.1"), c = chatter(hub); await settle();
  for (let i = 0; i < 99; i++) c.say({ type: "junk" }); assert.equal(c.closed, ""); for (let i = 0; i < 5; i++) c.say({ type: "junk" }); assert.equal(c.closed, "too many messages");
  for (let s = 0; s < 30; s++) { for (let i = 0; i < 300; i++) w.say({ type: "heartbeat" }); wait(1_000); } assert.equal(w.closed, "", "300 word pieces a second is fine");
  for (let i = 0; i < 6_000; i++) w.say({ type: "heartbeat" }); assert.equal(w.closed, "too many messages");
});
test("empty word pieces do not count as an answer", async () => {
  const { hub } = make(), w = helper(hub, "1.1.1.1"), c = chatter(hub); await settle(); c.say(ask); const { id } = w.last("job");
  w.say({ type: "delta", id, box: "" }); assert.equal(c.last("delta"), undefined); assert.equal(hub.status().latencyMs.timeToFirstToken.p50, null); w.leave(); c.leave();
});
test("a helper that finishes without answering is replaced by another", async () => {
  const { hub } = make(), bad = helper(hub, "1.1.1.1"), good = helper(hub, "2.2.2.2"), c = chatter(hub); await settle(); c.say(ask);
  const [first, second] = bad.last("job") ? [bad, good] : [good, bad]; first.say({ type: "done", id: first.last("job").id });
  assert.equal(c.last("done"), undefined); const { id } = second.last("job"); second.say({ type: "delta", id, box: box("yo") }); second.say({ type: "done", id }); assert.ok(c.last("done")); [bad, good, c].forEach((p) => p.leave());
});
test("parallel human checks cannot slip past the tab limit", async () => {
  const { hub } = make({ verifyHuman: async () => true }), all = Array.from({ length: 12 }, () => chatter(hub)); await settle();
  assert.equal(all.filter((p) => !p.closed).length, LIMITS.maxClientsPerIp); all.forEach((p) => p.leave());
});
// These held up in the test. They are here so they stay that way.
test("nobody can read, cancel or answer someone else's chat", async () => {
  const { hub } = make(), w = helper(hub, "1.1.1.1"), spy = helper(hub, "1.1.1.2"), a = chatter(hub, "3.3.3.3"), b = chatter(hub, "4.4.4.4"); await settle(); a.say(ask);
  const [own, other] = w.last("job") ? [w, spy] : [spy, w], { id } = own.last("job");
  other.say({ type: "delta", id, box: box("FAKE") }); other.say({ type: "done", id }); b.say({ type: "delta", id, box: box("FAKE") }); b.say({ type: "cancel", id });
  assert.equal(a.last("delta"), undefined); assert.equal(a.last("done"), undefined); own.say({ type: "delta", id, box: box("secret") });
  assert.equal(a.last("delta").box, box("secret")); assert.ok(!JSON.stringify([b.got, other.got]).includes(box("secret"))); [w, spy, a, b].forEach((p) => p.leave());
});
