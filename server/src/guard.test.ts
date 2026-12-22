import { after, test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { forwardedIp, knownHost, sameOrigin } from "./guard.js";

test("only names this server goes by are accepted", () => {
  for (const h of ["localhost:8080", "127.0.0.1", "192.168.1.5:8443", "[::1]:8080", "chromebook:8443", "pc.local", "abc-def.trycloudflare.com", undefined, "GPU.example.com"]) assert.ok(knownHost(h, ["gpu.example.com:443"]), h);
  for (const h of ["evil.example", "evil.example:8080", "127.0.0.1.evil.example", "local.evil.example", "xtrycloudflare.com"]) assert.ok(!knownHost(h), h);
});
test("other sites cannot open a WebSocket", () => {
  assert.ok(sameOrigin(undefined, "localhost:8080")); assert.ok(sameOrigin("http://localhost:8080", "localhost:8080")); assert.ok(sameOrigin("https://gpu.example.com", "app:8080", "https://gpu.example.com/"));
  for (const o of ["https://evil.example", "null", "http://localhost:3000", "garbage"]) assert.ok(!sameOrigin(o, "localhost:8080"), o);
});
test("made-up X-Forwarded-For entries are ignored", () => { assert.equal(forwardedIp("6.6.6.6, 7.7.7.7"), "7.7.7.7"); assert.equal(forwardedIp(undefined), ""); });

const port = 20_000 + Math.floor(Math.random() * 20_000), root = path.resolve(import.meta.dirname, "../..");
const server = spawn(process.execPath, ["--import", "tsx", "server/src/index.ts"], { cwd: root, env: { ...process.env, PORT: String(port), HOST: "127.0.0.1", QUIET: "1", DATA_DIR: fs.mkdtempSync(path.join(os.tmpdir(), "gpushare-")) } });
after(() => server.kill());
const up = new Promise<void>((yes, no) => { server.stdout.once("data", () => yes()); server.once("exit", () => no(new Error("server stopped"))); });
const raw = (lines: string[]) => new Promise<string>((done) => {
  let d = ""; const s = net.connect(port, "127.0.0.1", () => s.write(lines.join("\r\n") + "\r\n\r\n")); s.on("data", (x) => { d += x; s.destroy(); }); s.on("close", () => done(d)); s.on("error", () => done(d));
});
const upgrade = (p: string, extra: string[] = []) => raw([`GET ${p} HTTP/1.1`, "Host: localhost", "Connection: Upgrade", "Upgrade: websocket", "Sec-WebSocket-Version: 13", "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==", ...extra]);

test("a broken address does not stop the server", async () => {
  await up; await upgrade("//"); assert.match(await raw(["GET // HTTP/1.1", "Host: localhost"]), /^HTTP\/1.1 400/);
  assert.match(await raw(["GET /healthz HTTP/1.1", "Host: localhost"]), /^HTTP\/1.1 200/);
});
test("the running server refuses other sites and unknown names", async () => {
  await up; assert.match(await upgrade("/ws?room=aaaaaaaaaaaa", ["Origin: https://evil.example"]), /^HTTP\/1.1 403/); assert.match(await upgrade("/ws?room=aaaaaaaaaaaa", ["Origin: http://localhost"]), /^HTTP\/1.1 101/);
  assert.match(await raw(["GET /api/rooms HTTP/1.1", "Host: evil.example"]), /^HTTP\/1.1 421/);
});
test("pages carry the security headers, but not the HTTPS-only one", async () => {
  await up; const r = await raw(["GET / HTTP/1.1", "Host: localhost"]); assert.match(r, /content-security-policy: .*object-src 'none'/i); assert.match(r, /x-frame-options: DENY/i); assert.doesNotMatch(r, /strict-transport/i);
});
