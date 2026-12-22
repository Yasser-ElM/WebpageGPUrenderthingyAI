/**
 * End-to-end smoke test over real HTTP and WebSockets.
 *   npm run smoke                          boots the server in both modes and tests each
 *   npm run smoke -- http://localhost:8787 tests a running server (e.g. `npm run dev:cf`)
 */
import { spawn } from "node:child_process";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import WebSocket from "ws";
// @ts-ignore the pages' own code, plain JavaScript
import { codeKeys, createHelper, newCode, sealQuestion } from "../web/seal.js";

const MODEL = "gemma3-1b-it-q4f16_1-MLC";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

type R = { id: string; code?: string | null; via?: string };

class Tab {
  msgs: any[] = []; private wake = () => {};
  private constructor(private ws: WebSocket) { ws.on("message", (raw) => { this.msgs.push(JSON.parse(raw.toString())); this.wake(); }); }
  static open(base: string, room: R, hello: object): Promise<Tab> {
    const ws = new WebSocket(`${base.replace(/^http/, "ws")}/ws?room=${room.id}${room.via ?? ""}`, { rejectUnauthorized: false }); const t = new Tab(ws);
    return new Promise((res, rej) => { ws.on("error", rej); ws.on("open", () => { ws.send(JSON.stringify({ type: "hello", code: room.code, ...hello })); res(t); }); });
  }
  send(o: object) { this.ws.send(JSON.stringify(o)); }
  close() { this.ws.close(); }
  async until(...types: string[]): Promise<any> {
    const end = Date.now() + 8000;
    for (;;) {
      const m = this.msgs.find((x) => types.includes(x.type)); if (m) return m;
      if (Date.now() > end) throw new Error(`no ${types.join("/")} message; got ${JSON.stringify(this.msgs)}`);
      await Promise.race([new Promise<void>((r) => (this.wake = r)), sleep(500)]);
    }
  }
}
/** One fake device and one chat user: the answer must come back. */
async function chatOnce(base: string, room: R, check?: () => Promise<void>) {
  const helper = await createHelper({ room: room.id }), messages = [{ role: "user", content: "hi" }];
  const w = await Tab.open(base, room, { role: "worker", model: MODEL, name: "smoke device", key: helper.pub }); await w.until("registered");
  const c = await Tab.open(base, room, { role: "client" }); await c.until("stats");
  c.send({ type: "chat", model: MODEL }); const to = await c.until("routed"), mine = await sealQuestion({ helper: to.key, room: room.id, messages }); c.send({ type: "question", to: to.to, key: mine.key, box: mine.box });
  const job = await w.until("job"), chat = await helper.open(job, (m: object) => w.send({ id: job.id, ...m })); assert.deepEqual(chat.messages, messages); chat.say("ok"); chat.end({});
  const done = await c.until("done", "error"); assert.equal(done.type, "done"); assert.equal((await mine.open(c.msgs.find((m) => m.type === "delta").box)).t, "ok"); assert.ok((await mine.open(done.box)).end);
  await check?.(); w.close(); c.close();
}
const get = (url: string, secret?: string) => fetch(url, { headers: secret ? { authorization: `Bearer ${secret}` } : {} });

async function site(base: string) {
  const h: any = await (await get(`${base}/healthz`)).json(); assert.equal(h.ok, true);
  for (const p of ["/", "/rooms", "/welcome", "/settings", "/chat", "/share", "/donate", "/devices", "/cluster", "/status", "/host", "/check", "/privacy", "/app.js", "/room.js", "/seal.js", "/share.js", "/engine.js", "/theme.js", "/icon.svg"]) assert.equal((await get(base + p)).status, 200, p);
  assert.match(await (await get(`${base}/metrics`)).text(), /gpushare_rooms \d/);
}
async function make(base: string, body: object): Promise<any> {
  const r = await fetch(`${base}/api/rooms`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: MODEL, ...body }) }); assert.equal(r.status, 201); return r.json();
}
const listed = async (base: string, id: string) => ((await (await get(`${base}/api/rooms`)).json()) as any).rooms.find((r: any) => r.id === id);
const act = (method: string, url: string, secret: string, body?: object) => fetch(url, { method, headers: { authorization: `Bearer ${secret}`, ...(body && { "content-type": "application/json" }) }, body: body && JSON.stringify(body) });

async function rooms(base: string) {
  // an open room: listed, anyone can use it, and it counts towards the site's totals
  const o = await make(base, { name: "Smoke open" }); assert.equal(o.room.locked, false);
  await chatOnce(base, o, async () => { await sleep(300); const l = await listed(base, o.id); assert.equal(l.devices, 1); assert.equal(l.locked, false); });
  let done = 0; for (let i = 0; i < 40 && !done; i++) { await sleep(250); done = ((await (await get(`${base}/api/status`)).json()) as any).requests.completed; } assert.ok(done >= 1);
  assert.equal((await act("DELETE", `${base}/api/rooms/${o.id}`, o.ownerKey)).status, 200); assert.equal(await listed(base, o.id), undefined);
  // a locked room
  const lock = async () => (await codeKeys(newCode())).access, code = await lock(), r = { ...(await make(base, { name: "Smoke locked", access: code })), code }, url = `${base}/api/rooms/${r.id}`; assert.ok((await listed(base, r.id)).locked);
  await chatOnce(base, r, async () => { const i: any = await (await get(url, r.code)).json(); assert.equal(i.room.name, "Smoke locked"); assert.equal(i.devices[0].name, "smoke device"); });
  assert.equal((await get(url)).status, 403);
  assert.equal((await (await Tab.open(base, { id: r.id, code: "wrong" }, { role: "client" })).until("error")).code, "wrong_code");
  assert.equal((await (await Tab.open(base, { id: "AAAAAAAAAAAA" }, { role: "client" })).until("error")).code, "no_room");
  const again = await lock(); assert.equal((await act("POST", `${url}/lock`, r.ownerKey, { access: again })).status, 200);
  assert.equal((await get(url, r.code)).status, 403); await chatOnce(base, { id: r.id, code: again });
  assert.equal((await act("DELETE", url, r.ownerKey)).status, 200); assert.equal((await get(url, again)).status, 404);
}
async function withServer(port: number, args: string[], run: (base: string) => Promise<void>) {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), "gpushare-smoke-"));
  const child = spawn(process.execPath, ["--import", "tsx", "server/src/index.ts", ...args], { env: { ...process.env, PORT: String(port), HTTPS_PORT: args.length ? String(port + 1) : "0", DATA_DIR: data, QUIET: "1" }, stdio: ["ignore", "ignore", "inherit"] });
  try {
    const base = `http://127.0.0.1:${port}`;
    for (let i = 0; i < 50; i++) { try { await fetch(`${base}/healthz`); break; } catch { await sleep(200); } }
    await run(base);
  } finally { child.kill(); fs.rmSync(data, { recursive: true, force: true }); }
}

const target = process.argv[2]?.replace(/\/$/, "");
if (target) { await site(target); await rooms(target); }
else await Promise.all([
  withServer(18181, [], async (base) => { await site(base); await rooms(base); }),
  withServer(18191, ["--self-host"], async (base) => {
    await site(base); await rooms(base);
    const t = await Tab.open("https://127.0.0.1:18192", { id: "AAAAAAAAAAAA" }, { role: "client" }); assert.equal((await t.until("error")).code, "no_room"); // HTTPS listener works
  }),
]);
console.log("smoke ok");
process.exit(0);
