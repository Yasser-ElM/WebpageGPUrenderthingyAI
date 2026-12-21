import { test } from "node:test";
import assert from "node:assert/strict";
import type { Conn } from "./hub.js";
import { MODELS } from "./models.js";
import { cleanName } from "./limits.js";
import { jsonLogger } from "./log.js";
import { PrivateRoom, ROOM_IDLE_MS, handleRooms, newRoom, sha256, type RoomBackend, type RoomRecord } from "./rooms.js";

const M = MODELS[0].id;
class Fake implements Conn {
  got: any[] = []; closed = false;
  send(d: string) { this.got.push(JSON.parse(d)); }
  close() { this.closed = true; }
  last(type: string) { return [...this.got].reverse().find((m) => m.type === type); }
}
const settle = () => new Promise((r) => setTimeout(r, 20)); // key checks are async (WebCrypto)
const make = async (opts: { now?: () => number; log?: (l: string) => void } = {}) => {
  const { record, key, ownerKey } = await newRoom("Home", opts.now?.());
  const saves: (RoomRecord | null)[] = [];
  const room = new PrivateRoom(record, (r) => saves.push(r), opts.log && jsonLogger(opts.log), opts.now);
  const join = async (hello: object, ip = "1.1.1.1") => { const c = new Fake(); const s = room.hub.connect(c, ip); s.message(JSON.stringify({ type: "hello", ...hello })); await settle(); return { c, s, say: (o: object) => s.message(JSON.stringify(o)) }; };
  return { room, record, key, ownerKey, saves, join };
};

test("private cluster: donors and chat users both need the key", async () => {
  const { key, ownerKey, join, room } = await make();
  for (const role of ["worker", "client"]) for (const k of [undefined, "wrong", ownerKey, 5]) {
    const x = await join({ role, model: M, key: k });
    assert.equal(x.c.last("error").code, "bad_key"); assert.ok(x.c.closed);
  }
  assert.equal(room.hub.devices().length, 0);
  const w = await join({ role: "worker", model: M, key, name: "Chromebook 3" }), c = await join({ role: "client", key }, "2.2.2.2");
  c.say({ type: "chat", model: M, messages: [{ role: "user", content: "hi" }] });
  const job = w.c.last("job"); w.say({ type: "delta", id: job.id, text: "yo" }); w.say({ type: "done", id: job.id });
  assert.equal(c.c.last("delta").text, "yo"); assert.ok(c.c.last("done"));
  const info = await room.info(key); assert.ok(info.ok);
  assert.deepEqual(info.devices.map((d) => [d.name, d.served, d.busy]), [["Chromebook 3", 1, false]]);
  assert.ok(!JSON.stringify(info).includes("1.1.1.1"), "no IP addresses");
  assert.equal((await room.info("nope")).ok, false);
  w.s.close(); c.s.close();
});

test("two clusters never share donors", async () => {
  const a = await make(), b = await make();
  const w = await a.join({ role: "worker", model: M, key: a.key }), c = await b.join({ role: "client", key: b.key });
  c.say({ type: "chat", model: M, messages: [{ role: "user", content: "hi" }] });
  assert.equal(c.c.last("error").code, "no_workers"); assert.equal(w.c.last("job"), undefined);
  const x = await b.join({ role: "worker", model: M, key: a.key }); assert.equal(x.c.last("error").code, "bad_key");
  w.s.close(); c.s.close();
});

test("a whole classroom behind one IP can join", async () => {
  const { key, join, room } = await make();
  const ws = await Promise.all(Array.from({ length: 30 }, () => join({ role: "worker", model: M, key })));
  assert.equal(room.hub.devices().length, 30); ws.forEach((w) => w.s.close());
});

test("resetting the invite needs the owner key, disconnects everyone and kills the old key", async () => {
  const { room, key, ownerKey, join, saves } = await make();
  const w = await join({ role: "worker", model: M, key });
  assert.equal((await room.rotate(key)).ok, false); assert.ok(!w.c.closed);
  const r = await room.rotate(ownerKey); assert.ok(r.ok);
  assert.ok(w.c.closed); assert.equal(w.c.last("error").code, "bad_key"); assert.equal(room.hub.devices().length, 0);
  assert.equal((await room.info(key)).ok, false); assert.equal((await room.info(r.key)).ok, true);
  assert.equal(saves.at(-1)!.keyHash, await sha256(r.key));
});

test("a key checked while the invite is being reset is refused", async () => {
  const { room, key, ownerKey } = await make();
  const c = new Fake(); const rotating = room.rotate(ownerKey);
  room.hub.connect(c, "1.1.1.1").message(JSON.stringify({ type: "hello", role: "worker", model: M, key }));
  await rotating; await settle();
  assert.ok(c.closed); assert.equal(room.hub.devices().length, 0);
});

test("deleting needs the owner key and removes the record", async () => {
  const { room, key, ownerKey, join, saves } = await make();
  const c = await join({ role: "client", key });
  assert.equal((await room.remove(key)).ok, false);
  assert.equal((await room.remove(ownerKey)).ok, true);
  assert.equal(c.c.last("error").code, "no_room"); assert.ok(c.c.closed); assert.equal(saves.at(-1), null);
  assert.equal((await room.info(key)).ok, false);
});

test("idle clusters expire, used ones do not", async () => {
  let t = 1_000_000; const { room, key, join, saves } = await make({ now: () => t });
  const w = await join({ role: "worker", model: M, key });
  t += ROOM_IDLE_MS + 1; assert.equal(await room.expireIfIdle(), false, "in use");
  w.s.close(); t += ROOM_IDLE_MS - 1; assert.equal(await room.expireIfIdle(), false);
  t += 1; assert.equal(await room.expireIfIdle(), true); assert.equal(saves.at(-1), null);
});

test("keys are never stored or logged", async () => {
  const lines: string[] = []; const { record, key, ownerKey, join, room } = await make({ log: (l) => lines.push(l) });
  const w = await join({ role: "worker", model: M, key }); w.s.close(); await room.rotate(ownerKey);
  assert.ok(lines.some((l) => l.includes(`"room":"${record.id}"`)));
  for (const s of [key, ownerKey]) { assert.ok(!lines.join().includes(s)); assert.ok(!JSON.stringify(record).includes(s)); }
});

test("device names are cleaned", () => {
  assert.equal(cleanName("  My\n\u202Ephone\u0000  ", "x"), "My phone");
  assert.equal(cleanName("a".repeat(99), "x").length, 40);
  for (const v of [undefined, 3, "", " \u200B "]) assert.equal(cleanName(v, "x"), "x");
});

test("rooms API: routes, auth header, and bad input", async () => {
  const { room, record, key, ownerKey } = await make(); const none = { ok: false, code: "no_room" } as const;
  const backend: RoomBackend = {
    create: async (name) => ({ ok: true, id: "abcdefghijkl", name: String(name), key: "k", ownerKey: "o" }),
    info: async (id, k) => (id === record.id ? room.info(k) : none), rotate: async (id, k) => (id === record.id ? room.rotate(k) : none), remove: async (id, k) => (id === record.id ? room.remove(k) : none),
  };
  const call = async (method: string, pathname: string, secret?: string, body = "", contentType: string | null = "application/json") => {
    const r = await handleRooms({ method, pathname, authorization: secret ? `Bearer ${secret}` : null, contentType, body: async () => body }, backend);
    return r && { status: r.status, body: JSON.parse(r.body) };
  };
  assert.equal(await call("GET", "/api/status"), null);
  assert.deepEqual(await call("POST", "/api/rooms", undefined, '{"name":"x"}'), { status: 201, body: { id: "abcdefghijkl", name: "x", key: "k", ownerKey: "o" } });
  assert.equal((await call("POST", "/api/rooms", undefined, '{"name":"x"}', "text/plain"))!.status, 400);
  for (const b of ["", "null", "nope"]) assert.equal((await call("POST", "/api/rooms", undefined, b))!.status, 400);
  assert.equal((await call("GET", "/api/rooms"))!.status, 405);
  const p = `/api/rooms/${record.id}`;
  assert.equal((await call("GET", p, key))!.body.name, "Home");
  assert.equal((await call("GET", p))!.status, 403); assert.equal((await call("DELETE", p, key))!.status, 403);
  assert.equal((await call("GET", "/api/rooms/zzzzzzzzzzzz", key))!.status, 404);
  assert.equal((await call("GET", "/api/rooms/../../etc", key))!.status, 404);
  const rotated = await call("POST", `${p}/rotate`, ownerKey); assert.equal(rotated!.status, 200);
  assert.equal((await call("GET", p, key))!.status, 403); assert.equal((await call("GET", p, rotated!.body.key))!.status, 200);
  assert.equal((await call("DELETE", p, ownerKey))!.status, 200);
});
