/**
 * End-to-end smoke test over real HTTP and WebSockets.
 *   npm run smoke                          boots the server in both modes and tests each
 *   npm run smoke -- http://localhost:8787 tests a running hosted-mode server (e.g. `npm run dev:cf`)
 */
import { spawn } from "node:child_process";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import WebSocket from "ws";

const MODEL = "gemma3-1b-it-q4f16_1-MLC";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

class Tab {
  msgs: any[] = []; private wake = () => {};
  private constructor(private ws: WebSocket) { ws.on("message", (raw) => { this.msgs.push(JSON.parse(raw.toString())); this.wake(); }); }
  static open(base: string, room: { id: string; key: string } | null, hello: object): Promise<Tab> {
    const ws = new WebSocket(`${base.replace(/^http/, "ws")}/ws${room ? `?room=${room.id}` : ""}`, { rejectUnauthorized: false }); const t = new Tab(ws);
    return new Promise((res, rej) => { ws.on("error", rej); ws.on("open", () => { ws.send(JSON.stringify({ type: "hello", key: room?.key, ...hello })); res(t); }); });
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
/** One fake donor and one chat user: the answer must come back. */
async function chatOnce(base: string, room: { id: string; key: string } | null, check?: () => Promise<void>) {
  const w = await Tab.open(base, room, { role: "worker", model: MODEL, name: "smoke donor" }); await w.until("registered");
  const c = await Tab.open(base, room, { role: "client" }); await c.until("stats");
  c.send({ type: "chat", model: MODEL, messages: [{ role: "user", content: "hi" }] });
  const job = await w.until("job"); w.send({ type: "delta", id: job.id, text: "ok" }); w.send({ type: "done", id: job.id });
  assert.equal((await c.until("done", "error")).type, "done"); assert.equal(c.msgs.find((m) => m.type === "delta").text, "ok");
  await check?.(); w.close(); c.close();
}
const get = (url: string, secret?: string) => fetch(url, { headers: secret ? { authorization: `Bearer ${secret}` } : {} });

async function hosted(base: string) {
  const h: any = await (await get(`${base}/healthz`)).json(); assert.equal(h.ok, true);
  for (const p of ["/", "/share", "/devices", "/settings", "/chat", "/donate", "/cluster", "/status", "/host", "/check", "/privacy", "/app.js", "/engine.js", "/theme.js", "/icon.svg"]) assert.equal((await get(base + p)).status, 200, p);
  await chatOnce(base, null);
  const s: any = await (await get(`${base}/api/status`)).json(); assert.ok(s.requests.completed >= 1);
  assert.match(await (await get(`${base}/metrics`)).text(), /gpushare_chat_completed_total \d/);
}
/** Create an account with a code, sign out, sign in again, delete it. Passkeys are covered by shared/accounts.test.ts. */
async function account(base: string) {
  let cookie = "";
  const call = async (method: string, action = "", body: object = {}) => { const r = await fetch(`${base}/api/account${action}`, { method, headers: { cookie, ...(method !== "GET" && { "content-type": "application/json" }) }, body: method === "GET" ? undefined : JSON.stringify(body) }); const c = r.headers.get("set-cookie"); if (c) cookie = c.split(";")[0]; return (await r.json()) as any; };
  const { code } = await call("POST", "/register", { name: "smoke" }); assert.ok(code);
  assert.equal((await call("GET")).account.name, "smoke"); await call("POST", "/logout"); assert.equal((await call("GET")).account, null);
  await call("POST", "/login", { code }); assert.equal((await call("GET")).account.free, 30); assert.equal((await call("DELETE")).ok, true);
}
async function privateCluster(base: string) {
  const made = await fetch(`${base}/api/rooms`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "Smoke" }) });
  assert.equal(made.status, 201); const r: any = await made.json(); const url = `${base}/api/rooms/${r.id}`;
  await chatOnce(base, r, async () => { const i: any = await (await get(url, r.key)).json(); assert.equal(i.name, "Smoke"); assert.equal(i.devices[0].name, "smoke donor"); assert.equal(i.devices[0].served, 1); });
  assert.equal((await get(url)).status, 403);
  assert.equal((await (await Tab.open(base, { id: r.id, key: "wrong" }, { role: "client" })).until("error")).code, "bad_key");
  assert.equal((await (await Tab.open(base, { id: "AAAAAAAAAAAA", key: r.key }, { role: "client" })).until("error")).code, "no_room");
  const rot: any = await (await fetch(`${url}/rotate`, { method: "POST", headers: { authorization: `Bearer ${r.ownerKey}` } })).json();
  assert.equal((await get(url, r.key)).status, 403); await chatOnce(base, { id: r.id, key: rot.key });
  assert.equal((await fetch(url, { method: "DELETE", headers: { authorization: `Bearer ${r.ownerKey}` } })).status, 200);
  assert.equal((await get(url, rot.key)).status, 404);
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
if (target) { await hosted(target); await account(target); await privateCluster(target); }
else await Promise.all([
  withServer(18181, [], async (base) => { await hosted(base); await account(base); await privateCluster(base); }),
  withServer(18191, ["--self-host"], async (base) => {
    await privateCluster(base);
    assert.equal((await (await Tab.open(base, null, { role: "client" })).until("error")).code, "no_public");
    const t = await Tab.open("https://127.0.0.1:18192", { id: "AAAAAAAAAAAA", key: "x" }, { role: "client" }); assert.equal((await t.until("error")).code, "no_room"); // HTTPS listener works
  }),
]);
console.log("smoke ok");
process.exit(0);
