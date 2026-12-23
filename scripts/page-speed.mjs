// How long do pages take to be ready to use? Compares any copy of this project with another, on a pretend home connection.
//   node scripts/page-speed.mjs [folder of the project, default this one] [--rtt 50] [--mbps 20] [--runs 7]
// Needs Playwright with Chromium. It starts that folder's server and puts two things in front of it: a small copy of what
// Cloudflare does (HTTP/2, compression, "nothing changed" answers), and a line that delays every byte. So the numbers are
// good for before and after, and not a promise about the live site.
import { spawn } from "node:child_process";
import { createHash, X509Certificate } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import http2 from "node:http2";
import { createRequire } from "node:module";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { generate } from "selfsigned";
const { chromium } = createRequire(import.meta.url)("playwright");
const args = process.argv.slice(2), opt = (n, d) => { const i = args.indexOf(`--${n}`); return i < 0 ? d : Number(args[i + 1]); };
const root = path.resolve(args[0]?.startsWith("--") ? "." : args[0] ?? "."), RTT = opt("rtt", 50), MBPS = opt("mbps", 20), RUNS = opt("runs", 7), PORT = 19080;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "page-speed-")), sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const server = spawn(process.execPath, ["--import", "tsx", "server/src/index.ts"], { cwd: root, env: { ...process.env, PORT: String(PORT), DATA_DIR: tmp, QUIET: "1" }, stdio: ["ignore", "ignore", "inherit"] }); process.on("exit", () => server.kill());
for (let i = 0; i < 100; i++) { try { await fetch(`http://127.0.0.1:${PORT}/healthz`); break; } catch { await sleep(100); } }

const pem = await generate([{ name: "commonName", value: "localhost" }], { keySize: 2048 });
const front = http2.createSecureServer({ key: pem.private, cert: pem.cert, allowHTTP1: true }, (req, res) => {
  const headers = Object.fromEntries(Object.entries(req.headers).filter(([k]) => !k.startsWith(":") && k !== "accept-encoding" && k !== "if-none-match")); headers.host = "localhost";
  req.pipe(http.request({ port: PORT, host: "127.0.0.1", method: req.method, path: req.url, headers }, async (r) => {
    const parts = []; for await (const c of r) parts.push(c); let body = Buffer.concat(parts); const h = { ...r.headers }; for (const k of ["connection", "keep-alive", "transfer-encoding", "content-length", "date"]) delete h[k];
    if (!req.url.startsWith("/api/")) { h.etag = `W/"${createHash("md5").update(body).digest("hex")}"`; h["cache-control"] = "public, max-age=0, must-revalidate"; if (req.headers["if-none-match"] === h.etag) { delete h["content-type"]; res.writeHead(304, h); return res.end(); } }
    if (body.length > 200) { body = zlib.brotliCompressSync(body, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 5 } }); h["content-encoding"] = "br"; }
    res.writeHead(r.statusCode, h); res.end(body);
  }));
});
front.on("upgrade", (req, socket) => { const up = net.connect(PORT, "127.0.0.1", () => { up.write(`GET ${req.url} HTTP/1.1\r\n${Object.entries({ ...req.headers, origin: "http://localhost", host: "localhost" }).map(([k, v]) => `${k}: ${v}`).join("\r\n")}\r\n\r\n`); up.pipe(socket).pipe(up); }); for (const s of [up, socket]) s.on("error", () => { up.destroy(); socket.destroy(); }); });
await new Promise((r) => front.listen(PORT + 1, "127.0.0.1", r));
/** Every byte waits half a round trip, and big answers also wait for the line's speed. */
const slow = (from, to) => {
  const queue = []; let line = 0, timer; const next = () => { timer = null; while (queue.length && queue[0].at <= performance.now()) { const { d } = queue.shift(); if (d) { if (to.writable) to.write(d); } else to.destroy(); } if (queue.length) timer = setTimeout(next, Math.ceil(queue[0].at - performance.now())); };
  const add = (d) => { line = Math.max(performance.now(), line) + ((d?.length ?? 0) * 8) / MBPS / 1000; queue.push({ d, at: line + RTT / 2 }); timer ??= setTimeout(next, Math.ceil(line + RTT / 2 - performance.now())); };
  from.on("data", add); from.on("close", () => add(null)); from.on("error", () => {});
};
const line = net.createServer((a) => { a.pause(); setTimeout(() => { const b = net.connect(PORT + 1, "127.0.0.1"); a.setNoDelay(); b.setNoDelay(); slow(a, b); slow(b, a); a.resume(); }, RTT); }); // RTT: opening a connection takes one round trip
await new Promise((r) => line.listen(PORT + 2, "127.0.0.1", r));

const SITE = `https://localhost:${PORT + 2}`, spki = createHash("sha256").update(new X509Certificate(pem.cert).publicKey.export({ type: "spki", format: "der" })).digest("base64");
let n = 0; const profile = () => chromium.launchPersistentContext(path.join(tmp, `p${n++}`), { args: [`--ignore-certificate-errors-spki-list=${spki}`] });
/** Notes the first moment the page can be used: on the chat page the Send button works, on the room list the list is there. */
const watch = () => { try { localStorage.setItem("gpushare.welcomed", "1"); } catch { /* about:blank */ } const look = () => { const $ = (id) => document.getElementById(id), ok = $("send") ? $("note")?.textContent && !$("send").disabled && (!location.hash || !$("bar").hidden) : $("list") && $("state").textContent !== "Looking for rooms..."; if (ok) window.readyAt = performance.now(); else requestAnimationFrame(look); }; look(); };
async function visit(c, url) {
  const p = await c.newPage(); let bad; p.on("pageerror", (e) => (bad = e)); await p.goto(SITE + url, { waitUntil: "commit" }); await p.waitForFunction(() => window.readyAt, null, { timeout: 30_000 }).catch((e) => { throw bad ?? e; });
  await sleep(150); const r = await p.evaluate(() => { const all = [...performance.getEntriesByType("navigation"), ...performance.getEntriesByType("resource")]; return { ms: window.readyAt, requests: all.length, kb: all.reduce((s, e) => s + e.transferSize, 0) / 1024 }; }); await p.close(); return r;
}
const mid = (xs) => [...xs].sort((a, b) => a - b)[xs.length >> 1];
const results = {}; const note = (name, r) => { (results[name] ??= []).push(r); };
const maker = await profile(), ids = {}; await maker.addInitScript(watch);
for (const locked of [false, true]) { const p = await maker.newPage(); await p.goto(`${SITE}/rooms?mock=1`); await p.waitForFunction(() => window.readyAt); await p.click("#open"); await p.fill("#name", "Speed"); if (locked) await p.check('input[name=lock][value="1"]'); await p.click("#go"); await p.waitForSelector("#bar:visible"); ids[locked] = new URL(p.url()).hash; ids.code = await p.evaluate(() => JSON.parse(localStorage.getItem("gpushare.rooms"))[0].code); await p.close(); }
for (let i = 0; i < RUNS; i++) {
  const c = await profile(); await c.addInitScript(watch); await c.addInitScript(([id, code]) => { try { if (!localStorage.getItem("gpushare.rooms")) localStorage.setItem("gpushare.rooms", JSON.stringify([{ id, name: "Speed", code }])); } catch { /* about:blank */ } }, [ids.true.slice(1), ids.code]);
  note("home, first visit", await visit(c, "/")); note("home, again", await visit(c, "/")); note("room list", await visit(c, "/rooms"));
  note("join an open room", await visit(c, `/?mock=1${ids.false}`)); await visit(c, `/?mock=1${ids.true}`); note("join a locked room again", await visit(c, `/?mock=1${ids.true}`)); await c.close();
}
await maker.close();
console.log(`${root}\n${RTT} ms round trip, ${MBPS} Mbit/s, middle of ${RUNS} runs`);
for (const [name, rs] of Object.entries(results)) console.log(`${name.padEnd(26)} ready after ${String(Math.round(mid(rs.map((r) => r.ms)))).padStart(5)} ms   ${mid(rs.map((r) => r.requests))} requests, ${mid(rs.map((r) => r.kb)).toFixed(0)} KB`);
process.exit(0);
