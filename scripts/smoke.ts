/** CI smoke test: boot the real server, check the ops endpoints, route one request end to end. */
import { spawn } from "node:child_process";
import assert from "node:assert/strict";
import WebSocket from "ws";

const PORT = 18181, base = `http://127.0.0.1:${PORT}`;
const child = spawn(process.execPath, ["--import", "tsx", "server/src/index.ts"], { env: { ...process.env, PORT: String(PORT), QUIET: "1" }, stdio: ["ignore", "ignore", "inherit"] });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const open = (role: string, extra: object = {}) => new Promise<WebSocket>((res, rej) => { const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws`); ws.on("open", () => { ws.send(JSON.stringify({ type: "hello", role, ...extra })); res(ws); }); ws.on("error", rej); });
try {
  for (let i = 0; i < 50; i++) { try { await fetch(`${base}/healthz`); break; } catch { await sleep(200); } }
  const h = (await (await fetch(`${base}/healthz`)).json()) as any; assert.equal(h.ok, true);
  const page = await fetch(`${base}/status`); assert.equal(page.status, 200);
  const w = await open("worker", { model: "gemma3-1b-it-q4f16_1-MLC" });
  w.on("message", (raw) => { const m = JSON.parse(raw.toString()); if (m.type === "job") { w.send(JSON.stringify({ type: "delta", id: m.id, text: "ok" })); w.send(JSON.stringify({ type: "done", id: m.id })); } });
  const c = await open("client");
  const reply = await new Promise<string>((res) => { let t = ""; c.on("message", (raw) => { const m = JSON.parse(raw.toString()); if (m.type === "delta") t += m.text; if (m.type === "done") res(t); if (m.type === "error") res("ERR " + m.code); }); setTimeout(() => c.send(JSON.stringify({ type: "chat", model: "gemma3-1b-it-q4f16_1-MLC", messages: [{ role: "user", content: "hi" }] })), 200); });
  assert.equal(reply, "ok");
  const s = (await (await fetch(`${base}/api/status`)).json()) as any; assert.equal(s.requests.completed, 1);
  const metrics = await (await fetch(`${base}/metrics`)).text(); assert.match(metrics, /gpushare_chat_completed_total 1/);
  console.log("smoke ok");
} finally { child.kill(); }
process.exit(0);
