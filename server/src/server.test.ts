import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { X509Certificate } from "node:crypto";
import { RoomStore } from "./store.js";
import { certificate, lanAddresses } from "./lan.js";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "gpushare-"));

test("rooms survive a server restart, without the codes being on disk", async () => {
  const dir = tmp(), access = "AB".repeat(32), c = await new RoomStore(dir).backend("1.1.1.1").create({ name: "Home", access }, undefined); assert.ok(c.ok);
  const file = fs.readFileSync(path.join(dir, "rooms.json"), "utf8"); assert.ok(!file.includes(access) && !file.includes(c.ownerKey));
  const b = new RoomStore(dir).backend("1.1.1.1");
  assert.deepEqual((await b.list()).map((r) => [r.name, r.locked]), [["Home", true]]);
  const info = await b.info(c.room.id, access); assert.ok(info.ok); assert.equal(info.room.name, "Home");
  assert.ok((await b.remove(c.room.id, c.ownerKey)).ok);
  const after = new RoomStore(dir).backend("1.1.1.1");
  assert.deepEqual(await after.info(c.room.id, access), { ok: false, code: "no_room" }); assert.deepEqual(await after.list(), []);
});

test("the site admin can delete any room, but only when a token is set", async () => {
  const s = new RoomStore(tmp()), c = await s.backend("1.1.1.1").create({}, undefined); assert.ok(c.ok);
  assert.equal((await s.backend("2.2.2.2").remove(c.room.id, undefined)).ok, false);
  assert.equal((await s.backend("2.2.2.2", "admin").remove(c.room.id, "nope")).ok, false);
  assert.equal((await s.backend("2.2.2.2", "admin").remove(c.room.id, "admin")).ok, true);
});

test("private clusters from before rooms existed are skipped", async () => {
  const dir = tmp(); fs.writeFileSync(path.join(dir, "rooms.json"), JSON.stringify([{ id: "abcdefghijkl", name: "Old", keyHash: "x", ownerHash: "y", createdAt: 1, lastUsedAt: 1 }]));
  assert.equal(new RoomStore(dir).size, 0);
});

test("room creation is rate limited per IP", async () => {
  const s = new RoomStore(tmp()); let last;
  for (let i = 0; i < 21; i++) last = await s.backend("1.1.1.1").create({}, undefined);
  assert.deepEqual(last, { ok: false, code: "rate_limited" }); assert.ok((await s.backend("2.2.2.2").create({}, undefined)).ok);
});

test("a damaged data file stops the server instead of wiping rooms", () => {
  const dir = tmp(); fs.writeFileSync(path.join(dir, "rooms.json"), "{oops"); assert.throws(() => new RoomStore(dir));
});

test("LAN address picking skips loopback and prefers real adapters", () => {
  const a = (address: string, internal = false, family = "IPv4") => ({ address, internal, family }) as os.NetworkInterfaceInfo;
  assert.deepEqual(lanAddresses({ lo: [a("127.0.0.1", true)], docker0: [a("172.17.0.1")], "vEthernet (WSL)": [a("172.20.0.1")], wlan0: [a("fe80::1", false, "IPv6"), a("192.168.1.5")], x: [a("169.254.3.3")] }), ["192.168.1.5", "172.17.0.1", "172.20.0.1"]);
});

test("certificate covers the LAN address, is reused, and is remade when the address changes", async () => {
  const dir = tmp(), one = await certificate(dir, ["192.168.1.5"]);
  assert.ok(new X509Certificate(one.cert).checkIP("192.168.1.5")); assert.equal((await certificate(dir, ["192.168.1.5"])).cert, one.cert);
  const two = await certificate(dir, ["192.168.1.9", "pc.local"]); assert.notEqual(two.cert, one.cert);
  assert.ok(new X509Certificate(two.cert).checkIP("192.168.1.9") && new X509Certificate(two.cert).checkHost("pc.local"));
  if (process.platform !== "win32") assert.equal(fs.statSync(path.join(dir, "tls-key.pem")).mode & 0o777, 0o600);
});
