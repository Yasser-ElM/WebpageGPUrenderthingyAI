/**
 * Node server: the same coordinator as the Cloudflare deployment, over Node + ws.
 *
 *   npm start      self-host mode: private clusters only, plus HTTPS so other devices can use WebGPU
 *   npm run dev    behaves like the public site (public network + private clusters), HTTP only
 *
 * Settings (all optional): PORT, HTTPS_PORT (0 turns HTTPS off), HOST, DATA_DIR, LAN_HOST, PUBLIC_URL,
 * METRICS_TOKEN, TRUST_PROXY, QUIET. See docs/SELF_HOSTING.md.
 */
import http from "node:http";
import https from "node:https";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { WebSocketServer } from "ws";
import { AccountLimits, Accounts, PUBLIC_CREDITS, handleAccount } from "../../shared/accounts.js";
import { Hub } from "../../shared/hub.js";
import { LIMITS } from "../../shared/limits.js";
import { MODELS } from "../../shared/models.js";
import { handleOps } from "../../shared/ops.js";
import { jsonLogger } from "../../shared/log.js";
import { handleRooms, refuse } from "../../shared/rooms.js";
import { RoomStore } from "./store.js";
import { certificate, lanAddresses } from "./lan.js";

const SELF_HOST = process.argv.includes("--self-host");
const ROOT = path.resolve(import.meta.dirname, "../..");
const WEB_DIR = path.join(ROOT, "web");
const PORT = Number(process.env.PORT ?? 8080);
const HTTPS_PORT = Number(process.env.HTTPS_PORT ?? (SELF_HOST ? 8443 : 0));
// Self-host: plain HTTP stays on this computer, other devices come in over HTTPS.
const HOST = process.env.HOST ?? (SELF_HOST ? "127.0.0.1" : undefined);
const DATA_DIR = path.resolve(process.env.DATA_DIR ?? path.join(ROOT, "data"));
const IN_CONTAINER = fs.existsSync("/.dockerenv"); // its own addresses are useless to other devices
const LAN_HOSTS = process.env.LAN_HOST ? process.env.LAN_HOST.split(",").map((s) => s.trim()).filter(Boolean) : IN_CONTAINER ? [] : lanAddresses();
const MIME: Record<string, string> = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml" };
const SECURITY_HEADERS = { "x-content-type-options": "nosniff", "referrer-policy": "no-referrer", "x-frame-options": "DENY" }; // keep in step with web/_headers

const log = process.env.QUIET ? undefined : jsonLogger();
// `npm run dev` only: accounts live in memory and vanish on restart. CREDITS=off removes the daily limits (load test).
let accounts: Accounts | undefined;
if (!SELF_HOST && process.env.CREDITS !== "off") {
  const { DatabaseSync } = await import("node:sqlite"); const db = new DatabaseSync(":memory:");
  accounts = new Accounts((q, ...p) => db.prepare(q).all(...p));
}
const accountLimits = new AccountLimits();
const hub = new Hub({ log, credits: accounts }); // public network; no Turnstile locally
const rooms = new RoomStore(DATA_DIR, log);
setInterval(() => void rooms.expire(), 3600_000).unref();

const inviteOrigins = () => (process.env.PUBLIC_URL ? [new URL(process.env.PUBLIC_URL).origin] : HTTPS_PORT ? LAN_HOSTS.map((h) => `https://${h}:${HTTPS_PORT}`) : []);
const ipOf = (req: http.IncomingMessage) => (process.env.TRUST_PROXY ? String(req.headers["x-forwarded-for"] ?? "").split(",")[0].trim() : "") || req.socket.remoteAddress || "unknown";

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let s = "";
    req.setEncoding("utf8");
    req.on("data", (d) => { s += d; if (s.length > LIMITS.maxFrameChars) { req.pause(); reject(new Error("too big")); } });
    req.on("end", () => resolve(s)); req.on("error", reject);
  });
}

async function handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  const url = new URL(req.url ?? "/", "http://x");
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) res.setHeader(k, v);
  const json = (o: unknown) => { res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" }); res.end(JSON.stringify(o)); };
  if (url.pathname === "/api/config") return json({ mode: SELF_HOST ? "self-host" : "hosted", publicNetwork: !SELF_HOST, models: MODELS, turnstileSiteKey: null, limits: { maxPromptChars: LIMITS.maxPromptChars }, credits: accounts ? PUBLIC_CREDITS : null });
  if (SELF_HOST && url.pathname === "/healthz") return json({ ok: true, clusters: rooms.size, uptimeSeconds: Math.round(process.uptime()) });
  if (accounts && /^\/api\/account(\/|$)/.test(url.pathname)) {
    const a = await handleAccount({ method: req.method ?? "GET", pathname: url.pathname, origin: `http://${req.headers.host}`, originHeader: req.headers.origin ?? null, cookie: req.headers.cookie ?? null, contentType: req.headers["content-type"] ?? null, ip: ipOf(req), body: () => readBody(req) }, accounts, accountLimits);
    res.writeHead(a.status, a.headers); res.end(a.body); return;
  }
  const r = await handleRooms({ method: req.method ?? "GET", pathname: url.pathname, authorization: req.headers.authorization ?? null, contentType: req.headers["content-type"] ?? null, body: () => readBody(req) }, rooms.backend(ipOf(req), inviteOrigins))
    ?? (SELF_HOST ? null : handleOps(hub, url.pathname, req.headers.authorization ?? null, process.env.METRICS_TOKEN));
  if (r) { res.writeHead(r.status, r.headers); res.end(r.body); return; }
  let rel = url.pathname === "/" ? "/index.html" : url.pathname;
  if (!path.extname(rel)) rel += ".html"; // /share -> share.html (matches Cloudflare behavior)
  const p = path.join(WEB_DIR, path.normalize(rel));
  if (!p.startsWith(WEB_DIR + path.sep) || !fs.existsSync(p) || fs.statSync(p).isDirectory()) { res.writeHead(404).end("not found"); return; }
  res.writeHead(200, { "content-type": MIME[path.extname(p)] ?? "application/octet-stream" });
  fs.createReadStream(p).pipe(res);
}
const listener: http.RequestListener = (req, res) => { handle(req, res).catch((e) => { log?.("error", "http_error", { message: String(e?.message ?? e) }); if (!res.headersSent) res.writeHead(500); res.end(); }); };

const wss = new WebSocketServer({ noServer: true, maxPayload: LIMITS.maxFrameChars * 4 });
function attach(server: http.Server | https.Server): void {
  server.on("upgrade", (req, socket, head) => {
    const url = new URL(req.url ?? "/", "http://x");
    if (url.pathname !== "/ws") { socket.destroy(); return; }
    const who = accounts ? accounts.fromCookie(req.headers.cookie ?? null) : Promise.resolve(undefined);
    void who.then((account) => wss.handleUpgrade(req, socket, head, (ws) => {
      const conn = { send: (d: string) => ws.send(d), close: (c?: number, r?: string) => ws.close(c, r) };
      ws.on("error", () => ws.terminate()); // "close" always follows
      const id = url.searchParams.get("room");
      if (id === null && SELF_HOST) return refuse(conn, "no_public");
      const target = id === null ? hub : rooms.get(id)?.hub; // a connection that names a room never falls back to the public hub
      if (!target) return refuse(conn, "no_room");
      const s = target.connect(conn, ipOf(req), id === null ? account : undefined);
      ws.on("message", (d) => s.message(d.toString()));
      ws.on("close", () => s.close());
    }));
  });
}
function listen(server: http.Server | https.Server, port: number, host: string | undefined, setting: string): Promise<void> {
  attach(server);
  return new Promise((resolve) => {
    server.once("error", (e: NodeJS.ErrnoException) => {
      console.error(e.code === "EADDRINUSE" ? `Port ${port} is already in use. Is it already running? Otherwise set ${setting} to another number.` : `Could not start on port ${port}: ${e.message}`);
      process.exit(1);
    });
    server.listen(port, host, resolve);
  });
}

await listen(http.createServer(listener), PORT, HOST, "PORT");
if (HTTPS_PORT) await listen(https.createServer(await certificate(DATA_DIR, LAN_HOSTS), listener), HTTPS_PORT, process.env.HOST, "HTTPS_PORT");

const local = `http://localhost:${PORT}`;
console.log(SELF_HOST ? `\n  Your GPU cluster is running.\n\n  On this computer:  ${local}` : `Local server: ${local}`);
if (SELF_HOST) console.log(`  Other devices:     ${inviteOrigins().join("  or  ") || "set LAN_HOST to this computer's address (see docs/SELF_HOSTING.md)"}\n\n  Create a cluster on the page above, then open its invite link on your other devices.\n  Press Ctrl+C to stop.\n`);
if (process.argv.includes("--open")) {
  const [cmd, args] = process.platform === "win32" ? ["cmd", ["/c", "start", "", local]] as const : process.platform === "darwin" ? ["open", [local]] as const : ["xdg-open", [local]] as const;
  spawn(cmd, args, { stdio: "ignore", detached: true }).on("error", () => { /* no desktop: the address is printed above */ }).unref();
}
