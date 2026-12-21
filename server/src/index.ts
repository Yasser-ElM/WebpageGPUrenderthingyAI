// Local dev server: same Hub as the Cloudflare deployment, over Node + ws.
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { WebSocketServer } from "ws";
import { Hub } from "../../shared/hub.js";
import { LIMITS } from "../../shared/limits.js";
import { MODELS } from "../../shared/models.js";
import { handleOps } from "../../shared/ops.js";
import { jsonLogger } from "../../shared/log.js";

const PORT = Number(process.env.PORT ?? 8080);
const WEB_DIR = path.resolve(import.meta.dirname, "../../web");
const MIME: Record<string, string> = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml" };
const hub = new Hub({ log: process.env.QUIET ? undefined : jsonLogger() }); // no Turnstile locally

const server = http.createServer((req, res) => {
  const url = new URL(req.url ?? "/", "http://x");
  if (url.pathname === "/api/config") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ models: MODELS, turnstileSiteKey: null, limits: { maxPromptChars: LIMITS.maxPromptChars } }));
    return;
  }
  const ops = handleOps(hub, url.pathname, req.headers.authorization ?? null, process.env.METRICS_TOKEN);
  if (ops) { res.writeHead(ops.status, ops.headers); res.end(ops.body); return; }
  let rel = url.pathname === "/" ? "/index.html" : url.pathname;
  if (!path.extname(rel)) rel += ".html"; // /donate -> donate.html (matches Cloudflare behavior)
  const p = path.join(WEB_DIR, path.normalize(rel));
  if (!p.startsWith(WEB_DIR) || !fs.existsSync(p) || fs.statSync(p).isDirectory()) { res.writeHead(404).end("not found"); return; }
  res.writeHead(200, { "content-type": MIME[path.extname(p)] ?? "application/octet-stream" });
  fs.createReadStream(p).pipe(res);
});

const wss = new WebSocketServer({ server, path: "/ws", maxPayload: LIMITS.maxFrameChars * 4 });
wss.on("connection", (ws, req) => {
  const ip = (process.env.TRUST_PROXY ? String(req.headers["x-forwarded-for"] ?? "").split(",")[0].trim() : "") || req.socket.remoteAddress || "unknown";
  const s = hub.connect({ send: (d) => ws.send(d), close: (c, r) => ws.close(c, r) }, ip);
  ws.on("message", (d) => s.message(d.toString()));
  ws.on("close", () => s.close());
  ws.on("error", () => s.close());
});

server.listen(PORT, () => console.log(`Local server: http://localhost:${PORT}  (chat: /, donate: /donate)`));
