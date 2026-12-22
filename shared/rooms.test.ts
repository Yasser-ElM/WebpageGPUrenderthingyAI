import { test } from "node:test";
import assert from "node:assert/strict";
import type { Conn } from "./hub.js";
import { Directory } from "./directory.js";
import { MODELS } from "./models.js";
import { cleanName } from "./limits.js";
import { jsonLogger } from "./log.js";
import { ROOM_IDLE_MS, Room, card, handleRooms, newCode, memberId, newRoom, sha256, type RoomBackend, type RoomRecord, type RoomReport } from "./rooms.js";

const M = MODELS[1].id;
class Fake implements Conn {
  got: any[] = []; closed = false;
  send(d: string) { this.got.push(JSON.parse(d)); }
  close() { this.closed = true; }
  last(type: string) { return [...this.got].reverse().find((m) => m.type === type); }
}
const settle = () => new Promise((r) => setTimeout(r, 20)); // code checks are async (WebCrypto)
const make = async (opts: { locked?: boolean; now?: () => number; log?: (l: string) => void } = {}) => {
  const { record, code, ownerKey } = (await newRoom({ name: "Home", model: M, locked: opts.locked ?? true }, opts.now?.()))!;
  const saves: (RoomRecord | null)[] = [], reports: RoomReport[] = [];
  const room = new Room(record, { save: (r) => saves.push(r), report: (r) => reports.push(r), log: opts.log && jsonLogger(opts.log), now: opts.now });
  const join = async (hello: object, ip = "1.1.1.1") => { const c = new Fake(); const s = room.hub.connect(c, ip); s.message(JSON.stringify({ type: "hello", ...hello })); await settle(); return { c, s, say: (o: object) => s.message(JSON.stringify(o)) }; };
  return { room, record, code: code ?? undefined, ownerKey, saves, reports, join };
};
const ask = { type: "chat", model: M, messages: [{ role: "user", content: "hi" }] };

test("open room: anyone can chat and share, but only with the room's model", async () => {
  const { join, room, code } = await make({ locked: false }); assert.equal(code, undefined);
  const w = await join({ role: "worker", model: M, name: "Gaming PC" }), c = await join({ role: "client" }, "2.2.2.2");
  assert.equal((await join({ role: "worker", model: MODELS[0].id })).c.last("error").code, "bad_model");
  c.say({ ...ask, model: MODELS[0].id }); assert.equal(c.c.last("error").code, "bad_model");
  c.say(ask); const job = w.c.last("job"); w.say({ type: "delta", id: job.id, text: "yo" }); w.say({ type: "done", id: job.id });
  assert.equal(c.c.last("delta").text, "yo"); assert.ok(c.c.last("done"));
  const info = await room.info(undefined, "3.3.3.3"); assert.ok(info.ok);
  assert.deepEqual(info.devices.map((d) => [d.name, d.served, d.state]), [["Gaming PC", 1, "idle"]]);
  assert.ok(!JSON.stringify(info).includes("1.1.1.1"), "no IP addresses");
  w.s.close(); c.s.close();
});

test("locked room: sharing, chatting and looking inside all need the code", async () => {
  const { code, ownerKey, join, room } = await make();
  for (const role of ["worker", "client"]) for (const [k, want] of [[undefined, "need_code"], [5, "need_code"], ["wrong", "wrong_code"], [ownerKey, "wrong_code"]] as const) {
    const x = await join({ role, model: M, code: k });
    assert.equal(x.c.last("error").code, want); assert.ok(x.c.closed);
  }
  assert.equal(room.hub.devices().length, 0);
  const no = await room.info(undefined, "9.9.9.9"); assert.ok(!no.ok); assert.equal(no.room?.name, "Home"); assert.ok(!("devices" in no));
  const typed = code!.toLowerCase().replace("-", " "); // people type it their own way
  const w = await join({ role: "worker", model: M, code: typed }); assert.ok(w.c.last("registered")); w.s.close();
});

test("room codes are easy to read and guesses are limited, even in parallel", async () => {
  for (let i = 0; i < 50; i++) assert.match(newCode(), /^[A-HJKMNP-Z2-9]{4}-[A-HJKMNP-Z2-9]{4}$/);
  let t = 1_000_000; const { room, code } = await make({ now: () => t });
  const tries = await Promise.all(Array.from({ length: 40 }, () => room.info("AAAA-AAAA", "6.6.6.6")));
  assert.equal(tries.filter((r) => !r.ok && r.code === "wrong_code").length, 10);
  assert.equal(tries.filter((r) => !r.ok && r.code === "too_many_tries").length, 30);
  assert.equal((await room.info(code, "6.6.6.6")).ok, false, "blocked even with the right code");
  for (let i = 0; i < 30; i++) assert.ok((await room.info(code, "7.7.7.7")).ok, "right codes are never counted");
  t += 11 * 60_000; assert.ok((await room.info(code, "6.6.6.6")).ok);
});

test("two rooms never share devices or codes", async () => {
  const a = await make(), b = await make();
  const w = await a.join({ role: "worker", model: M, code: a.code }), c = await b.join({ role: "client", code: b.code });
  c.say(ask); assert.equal(c.c.last("error").code, "no_workers"); assert.equal(w.c.last("job"), undefined);
  assert.equal((await b.join({ role: "worker", model: M, code: a.code })).c.last("error").code, "wrong_code");
  w.s.close(); c.s.close();
});

test("a whole classroom behind one IP can join a locked room", async () => {
  const { code, join, room } = await make();
  const ws = await Promise.all(Array.from({ length: 30 }, () => join({ role: "worker", model: M, code })));
  assert.equal(room.hub.devices().length, 30); ws.forEach((w) => w.s.close());
});

test("locking and unlocking need the owner key, disconnect everyone and change who gets in", async () => {
  const { room, code, ownerKey, join, saves } = await make();
  const w = await join({ role: "worker", model: M, code });
  assert.equal((await room.setLock(code, false)).ok, false); assert.ok(!w.c.closed);
  const again = await room.setLock(ownerKey, true); assert.ok(again.ok && again.code && again.code !== code);
  assert.ok(w.c.closed); assert.equal(w.c.last("error").code, "need_code"); assert.equal(room.hub.devices().length, 0);
  assert.equal((await room.info(code, "2.2.2.2")).ok, false); assert.ok((await room.info(again.code, "2.2.2.2")).ok);
  const c = await join({ role: "client", code: again.code });
  const open = await room.setLock(ownerKey, false); assert.deepEqual(open, { ok: true, code: null });
  assert.equal(c.c.last("error").code, "room_changed"); assert.equal(saves.at(-1)!.codeHash, null); assert.equal(room.card.locked, false);
  const free = await join({ role: "client" }); assert.ok(free.c.last("stats")); free.s.close();
});

test("someone who joins with the old code while the lock changes is refused", async () => {
  const { room, code, ownerKey } = await make();
  const c = new Fake(), before = room.hub, locking = room.setLock(ownerKey, true);
  before.connect(c, "1.1.1.1").message(JSON.stringify({ type: "hello", role: "worker", model: M, code }));
  await locking; await settle();
  assert.ok(c.closed); assert.equal(before.devices().length + room.hub.devices().length, 0);
});

test("deleting needs the owner key or the site admin, and removes the record", async () => {
  const { room, code, ownerKey, join, saves } = await make();
  const c = await join({ role: "client", code });
  assert.equal((await room.remove(code)).ok, false); assert.equal((await room.remove(ownerKey)).ok, true);
  assert.equal(c.c.last("error").code, "no_room"); assert.ok(c.c.closed); assert.equal(saves.at(-1), null);
  assert.equal((await room.info(code, "1.1.1.1")).ok, false);
  const b = await make(); assert.ok((await b.room.remove(undefined, true)).ok); assert.equal(b.saves.at(-1), null);
});

test("idle rooms expire, used ones do not", async () => {
  let t = 1_000_000; const { room, code, join, saves } = await make({ now: () => t });
  const w = await join({ role: "worker", model: M, code });
  t += ROOM_IDLE_MS + 1; assert.equal(await room.expireIfIdle(), false, "in use");
  w.s.close(); t += ROOM_IDLE_MS - 1; assert.equal(await room.expireIfIdle(), false);
  t += 1; assert.equal(await room.expireIfIdle(), true); assert.equal(saves.at(-1), null);
});

test("codes and owner keys are never stored or logged", async () => {
  const lines: string[] = []; const { record, code, ownerKey, join, room, saves } = await make({ log: (l) => lines.push(l) });
  const w = await join({ role: "worker", model: M, code }); w.s.close(); await room.setLock(ownerKey, true);
  assert.ok(lines.some((l) => l.includes(`"room":"${record.id}"`)));
  for (const s of [code!, ownerKey]) for (const where of [lines, record, saves]) assert.ok(!JSON.stringify(where).includes(s));
  assert.notEqual(record.codeHash, await sha256(code!), "salted with the room id");
});

test("directory: lists rooms with live counts, busiest first, and adds up their metrics", async () => {
  let t = 1_000_000; const dir = new Directory([], () => t), a = await make({ locked: false }), b = await make();
  for (const x of [a, b]) dir.put(card(x.record));
  const w = await b.join({ role: "worker", model: M, code: b.code }), c = await b.join({ role: "client", code: b.code });
  c.say(ask); const job = w.c.last("job"); w.say({ type: "delta", id: job.id, text: "secret" }); w.say({ type: "done", id: job.id }); c.say({ ...ask, model: "x" });
  b.room.hub.sweep(); b.room.hub.sweep();
  for (const r of b.reports) dir.report(b.record.id, r);
  const l = dir.list(); assert.deepEqual(l.map((r) => [r.id, r.locked, r.devices, r.people]), [[b.record.id, true, 1, 1], [a.record.id, false, 0, 0]]);
  assert.ok(!JSON.stringify(l).includes(b.record.codeHash!), "hashes stay in the room");
  const s = dir.status(); assert.equal(s.workers.healthy, 1); assert.equal(s.rooms.locked, 1);
  assert.deepEqual([s.requests.total, s.requests.completed, s.requests.clientErrors, s.latencyMs.request.count], [2, 1, 1, 1], "each event is counted once");
  assert.match(dir.prometheus(), /gpushare_rooms_active 1/);
  t += 61_000; assert.equal(dir.list().every((r) => r.devices === 0), true, "a room that went quiet shows as empty");
  dir.delete(b.record.id); dir.report(b.record.id, b.reports[0]); assert.equal(dir.size, 1);
  w.s.close(); c.s.close();
});

test("names are cleaned", () => {
  assert.equal(cleanName("  My\n\u202Ephone\u0000  ", "x"), "My phone");
  assert.equal(cleanName("a".repeat(99), "x").length, 40);
  for (const v of [undefined, 3, "", " \u200B "]) assert.equal(cleanName(v, "x"), "x");
});

test("rooms API: routes, auth header, and bad input", async () => {
  const { room, record, code, ownerKey } = await make(); const none = { ok: false, code: "no_room" } as const, mine = (id: string) => id === record.id;
  const backend: RoomBackend = {
    list: async () => [],
    create: async (o) => { const r = await newRoom(o); return r ? { ok: true, room: card(r.record), code: r.code, ownerKey: "o" } : { ok: false, code: "bad_model" }; },
    info: async (id, k) => (mine(id) ? room.info(k, "1.1.1.1") : none), setLock: async (id, k, l) => (mine(id) ? room.setLock(k, l) : none), setLaptops: async (id, k, l) => (mine(id) ? room.setLaptops(k, l) : none), remove: async (id, k) => (mine(id) ? room.remove(k) : none),
  };
  const call = async (method: string, pathname: string, secret?: string, body = "", contentType: string | null = "application/json") => {
    const r = await handleRooms({ method, pathname, authorization: secret ? `Bearer ${secret}` : null, contentType, body: async () => body }, backend);
    return r && { status: r.status, body: JSON.parse(r.body) };
  };
  assert.equal(await call("GET", "/api/status"), null);
  assert.deepEqual(await call("GET", "/api/rooms"), { status: 200, body: { rooms: [] } });
  const made = (await call("POST", "/api/rooms", undefined, JSON.stringify({ name: "x", model: M, locked: true })))!;
  assert.equal(made.status, 201); assert.equal(made.body.room.locked, true); assert.ok(made.body.code);
  assert.equal((await call("POST", "/api/rooms", undefined, '{"name":"x"}'))!.body.code, null, "open unless asked");
  assert.equal((await call("POST", "/api/rooms", undefined, '{"model":"evil"}'))!.status, 400);
  assert.equal((await call("POST", "/api/rooms", undefined, '{"name":"x"}', "text/plain"))!.status, 400);
  for (const b of ["", "null", "nope"]) assert.equal((await call("POST", "/api/rooms", undefined, b))!.status, 400);
  assert.equal((await call("PUT", "/api/rooms"))!.status, 405);
  const p = `/api/rooms/${record.id}`;
  assert.equal((await call("GET", p, code))!.body.room.name, "Home");
  assert.equal((await call("GET", p))!.body.code, "need_code"); assert.equal((await call("DELETE", p, code))!.status, 403);
  assert.equal((await call("GET", "/api/rooms/zzzzzzzzzzzz", code))!.status, 404); assert.equal((await call("GET", "/api/rooms/../../etc"))!.status, 404);
  const locked = await call("POST", `${p}/lock`, ownerKey); assert.equal(locked!.status, 200);
  assert.equal((await call("GET", p, code))!.status, 403); assert.equal((await call("GET", p, locked!.body.code))!.status, 200);
  assert.equal((await call("POST", `${p}/unlock`, ownerKey))!.status, 200); assert.equal((await call("GET", p))!.status, 200);
  assert.equal((await call("DELETE", p, ownerKey))!.status, 200);
});

test("a locked room can be run by its laptops: the site introduces them and never gets a chat", async () => {
  const { room, code, ownerKey, saves, reports } = await make({ locked: true });
  assert.deepEqual(await room.setLaptops("nope", true), { ok: false, code: "not_owner" });
  const enter = async (hello: object) => { const c = new Fake(), s = room.connect(c, "1.1.1.1"); s.message(JSON.stringify({ type: "hello", ...hello })); await settle(); return { c, s, say: (o: object) => s.message(JSON.stringify(o)) }; };
  const before = await enter({ role: "client", code });
  assert.equal((await enter({ role: "peer", secret: "a".repeat(32), code })).c.last("error").code, "mode_changed");
  assert.ok((await room.setLaptops(ownerKey, true)).ok); assert.equal(saves.at(-1)!.laptops, true); assert.equal(room.card.laptops, true);
  assert.deepEqual([before.c.last("error").code, before.c.last("error").laptops, before.c.closed], ["mode_changed", true, true]);
  assert.equal((await enter({ role: "peer", secret: "a".repeat(32), code: "nope" })).c.last("error").code, "wrong_code");
  assert.equal((await enter({ role: "client", code })).c.last("error").code, "mode_changed");
  assert.equal((await enter({ role: "peer", secret: "short", code })).c.last("error").code, "bad_request");
  const a = await enter({ role: "peer", secret: "a".repeat(32), code }), b = await enter({ role: "peer", secret: "b".repeat(32), code });
  a.say({ type: "can", value: true });
  assert.equal(b.c.last("roles").matchmaker, await memberId("a".repeat(32)));
  assert.deepEqual([reports.at(-1)!.steady, reports.at(-1)!.live.devices, reports.at(-1)!.live.people], [true, 1, 2]);
  await room.setLock(ownerKey, true); // a new code throws everyone out
  assert.deepEqual([a.c.last("error").code, b.c.closed], ["need_code", true]);
  await room.setLock(ownerKey, false); assert.equal(room.card.laptops, undefined, "open rooms are run by the site");
  assert.deepEqual(await room.setLaptops(ownerKey, true), { ok: false, code: "lock_first" });
});

test("a room can start run by its laptops, but only if it is locked", async () => {
  assert.equal((await newRoom({ locked: true, laptops: true }))!.record.laptops, true);
  assert.equal((await newRoom({ locked: false, laptops: true }))!.record.laptops, undefined);
});

test("a name that looks like a peer greeting still reaches the hub", async () => {
  const { room } = await make({ locked: false }), c = new Fake(), s = room.connect(c, "1.1.1.1");
  s.message(JSON.stringify({ type: "hello", role: "worker", model: M, name: "peer" })); await settle();
  assert.ok(c.last("registered")); s.close();
});
