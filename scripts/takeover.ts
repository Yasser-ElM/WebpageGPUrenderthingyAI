/**
 * Take-over test in real browser tabs, over real WebRTC. Models are faked, so this measures the
 * take-over and not GPUs, and all tabs are on one machine.
 *
 *   npm run takeover -- [rounds] [result file] [goodbye|crash|sleep]     needs Playwright with Chromium
 *
 * Each round asks a question, stops the Matchmaker in the middle of the answer, and checks that the
 * whole answer still arrives and that exactly one Matchmaker is left. It stops in three ways:
 *   goodbye  the tab is closed normally
 *   crash    the tab dies without a word
 *   sleep    the tab freezes with its connections open, then wakes up thinking it is still in charge
 */
import http from "node:http";
import { createRequire } from "node:module";
import { build } from "esbuild";
import { WebSocketServer } from "ws";
import { readFileSync, writeFileSync } from "node:fs";
import { Introducer } from "../shared/introducer.js";

const rounds = Number(process.argv[2] ?? 50), out = process.argv[3], only = process.argv[4];
const { chromium } = createRequire("/")("playwright");
const bundle = (await build({ stdin: { contents: `export { PeerRoom } from "./shared/takeover.ts"; export { Hub } from "./shared/hub.ts"; export { MODELS } from "./shared/models.ts";`, resolveDir: process.cwd() }, bundle: true, format: "esm", write: false })).outputFiles[0].text;
const page = `<!doctype html><title>t</title><script type="module">
import { PeerRoom, Hub, MODELS } from "/bundle.js"; import { makeLink } from "/rtc.js";
const id = [...crypto.getRandomValues(new Uint8Array(8))].map((b) => b.toString(16).padStart(2, "0")).join("");
const share = location.hash === "#share", model = MODELS[0].id;
const room = window.room = new PeerRoom({ id, makeLink, makeHub: () => new Hub({ limits: { maxWorkersPerIp: 99, perIpPerMin: 999, perConnPerMin: 999 } }), connect: () => new WebSocket("ws://" + location.host + "/intro?id=" + id), onblocked: () => (window.blocked = true) });
window.me = id; if (share) room.setCan(true);
let s, beat; const seen = window.seen = { restarts: 0 };
let ask, retry; const sendAsk = () => { if (ask && s.readyState === 1) { ask.text = ""; s.send(JSON.stringify({ type: "chat", model, messages: [{ role: "user", content: ask.q }] })); } };
window.askNow = (q) => new Promise((done) => { ask = { q, text: "", done, t: performance.now(), last: performance.now(), gap: 0 }; sendAsk(); });
window.partial = () => ask?.text ?? "";
function dial() {
  s = room.open();
  s.onopen = () => { s.send(JSON.stringify({ type: "hello", role: share ? "worker" : "client", model })); if (share) beat = setInterval(() => s.send('{"type":"heartbeat"}'), 5000); else sendAsk(); };
  s.onclose = () => { clearInterval(beat); clearTimeout(retry); setTimeout(dial, 100); };
  s.onmessage = async (e) => {
    const m = JSON.parse(e.data), mine = s;
    if (m.type === "job") { for (let i = 0; i < 20; i++) { await new Promise((r) => setTimeout(r, 100)); mine.send(JSON.stringify({ type: "delta", id: m.id, text: i + " " })); } mine.send(JSON.stringify({ type: "done", id: m.id })); }
    if (!ask) return;
    if (m.type === "delta") { const n = performance.now(); ask.gap = Math.max(ask.gap, n - ask.last); ask.last = n; ask.text += m.text; }
    if (m.type === "restart") ask.text = "";
    if (m.type === "error") { if (m.code === "no_workers") retry = setTimeout(sendAsk, 300); else { ask.done({ error: m.code }); ask = undefined; } }
    if (m.type === "done") { const a = ask; ask = undefined; a.done({ text: a.text, gap: a.gap, first: a.last }); }
  };
}
dial(); addEventListener("pagehide", () => room.stop());
</script>`;
const intro = new Introducer();
const server = http.createServer((q, r) => { const p = q.url!; r.setHeader("content-type", p.endsWith(".js") ? "text/javascript" : "text/html"); r.end(p === "/bundle.js" ? bundle : p === "/rtc.js" ? readFileSync("web/rtc.js") : page); });
new WebSocketServer({ server, path: "/intro" }).on("connection", (ws, q) => {
  const id = new URL(q.url!, "http://x").searchParams.get("id")!; const conn = { send: (d: string) => ws.send(d), close: (c?: number, y?: string) => ws.close(c, y) };
  intro.join(id, conn); ws.on("message", (d) => (String(d) === "ping" ? ws.send("pong") : intro.receive(id, String(d)))); ws.on("close", () => intro.leave(id, conn));
});
await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
const base = `http://127.0.0.1:${(server.address() as any).port}/`;

const browser = await chromium.launch({ args: ["--disable-features=WebRtcHideLocalIpsWithMdns"] });
const until = async (f: () => Promise<boolean> | boolean, ms: number, what: string) => { const t = Date.now(); while (!(await f())) { if (Date.now() - t > ms) throw new Error("timed out: " + what); await new Promise((r) => setTimeout(r, 50)); } };
const openTab = async (hash: string) => { const c = await browser.newContext(); const p = await c.newPage(); p.on("pageerror", (e: Error) => { console.error("page error", e.message); process.exitCode = 1; }); await p.goto(base + hash); await p.waitForFunction("window.me"); return { p, c, id: await p.evaluate("me") as string }; };
const chat = await openTab("");
let sharers = await Promise.all([0, 1, 2].map(() => openTab("#share")));
const expected = [...Array(20).keys()].map((i) => i + " ").join("");
const leaders = async () => (await Promise.all([chat, ...sharers].map((t) => t.p.evaluate("room.isMatchmaker")))).filter(Boolean).length;
const results: { mode: string; ok: boolean; waitMs?: number; note?: string }[] = [];
await until(async () => (await leaders()) === 1, 10_000, "first Matchmaker");
const plain: any = await chat.p.evaluate("askNow('warm up')"); console.log("no take-over: longest gap", Math.round(plain.gap), "ms");
for (let i = 0; i < rounds; i++) {
  const mode = only ?? ["goodbye", "crash", "sleep"][i % 3];
  try {
    const mm = sharers.find((t) => t.id === intro.state.matchmaker)!, turn = intro.state.turn;
    const answer = chat.p.evaluate(`askNow('q${i}')`) as Promise<any>;
    await until(async () => ((await chat.p.evaluate("partial()")) as string).length > 6, 15_000, "answer to start");
    if (mode === "goodbye") await mm.p.close({ runBeforeUnload: false }).then(() => mm.c.close());
    else if (mode === "crash") mm.p.goto("chrome://crash").catch(() => {});
    else mm.p.evaluate("(() => { const t = Date.now() + 14000; while (Date.now() < t); })()").catch(() => {});
    const a = await Promise.race([answer, new Promise((r) => setTimeout(() => r({ error: "no answer in 40 s" }), 40_000))]) as any;
    if (mode !== "sleep") { if (mode === "crash") await mm.c.close().catch(() => {}); sharers = sharers.filter((t) => t !== mm); sharers.push(await openTab("#share")); }
    await until(async () => (await leaders()) === 1, 20_000, "exactly one Matchmaker");
    await until(() => intro.size === 4 && !!intro.state.backup, 20_000, "everyone back");
    const ok = a.text === expected && intro.state.turn === turn + 1;
    results.push({ mode, ok, waitMs: Math.round(a.gap ?? 0), ...(!ok && { note: `${a.error ?? a.text} turn ${turn} -> ${intro.state.turn}` }) });
  } catch (e: any) { results.push({ mode, ok: false, note: e.message }); }
  console.log(i + 1, JSON.stringify(results.at(-1)));
  if (!results.at(-1)!.ok) { process.exitCode = 1; if (results.filter((r) => !r.ok).length > 3) break; }
}
const summary = ["goodbye", "crash", "sleep"].map((mode) => { const r = results.filter((x) => x.mode === mode), w = r.filter((x) => x.ok).map((x) => x.waitMs!).sort((a, b) => a - b); return { mode, passed: `${w.length}/${r.length}`, medianWaitMs: w[w.length >> 1], worstWaitMs: w.at(-1) }; });
console.table(summary);
if (out) writeFileSync(out, JSON.stringify({ date: new Date().toISOString(), rounds, summary, results }, null, 1));
await browser.close(); server.close(); process.exit();
