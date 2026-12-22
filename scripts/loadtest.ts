/**
 * Load test for the coordinator. Starts the real Node server (same Hub as production) and drives it over
 * real WebSockets with simulated donor workers (mock tokens, no GPU) and simulated chat users.
 *
 *   npm run loadtest                     # all scenarios, writes docs/loadtest-results.{json,md}
 *   npm run loadtest -- --only chaos     # one scenario
 *   npm run loadtest -- --url ws://host/ws --no-spawn   # against a running server (needs its limits lifted)
 *
 * What the numbers mean: they measure the COORDINATOR (routing, queueing, failover, rate limiting), not model speed.
 * Worker "inference" is a timer: ttft + tokens * tokenMs.
 */
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import WebSocket from "ws";
import { KEY, box, question } from "../shared/fake.js"; // stand-ins: the coordinator can't tell them from sealed boxes

const args = process.argv.slice(2);
const flag = (n: string) => args.includes(`--${n}`);
const opt = (n: string, d: string) => { const i = args.indexOf(`--${n}`); return i >= 0 ? args[i + 1] : d; };
const PORT = Number(opt("port", "18080"));
const SIM = { ttftMs: Number(opt("ttft", "250")), tokens: Number(opt("tokens", "24")), tokenMs: Number(opt("token-ms", "40")) };
const SERVICE_MS = SIM.ttftMs + SIM.tokens * SIM.tokenMs;
const MODEL = "gemma3-1b-it-q4f16_1-MLC";
let WS_URL = opt("url", `ws://127.0.0.1:${PORT}/ws`);
const HTTP = WS_URL.replace(/^ws/, "http").replace(/\/ws$/, "");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const rand = (a: number, b: number) => a + Math.random() * (b - a);
let lastServiceMs = 0; // donor-side wall time of the most recent job (only used by the sequential baseline)
let ipCounter = 0;
const nextIp = () => `10.${(ipCounter >> 16) & 255}.${(ipCounter >> 8) & 255}.${ipCounter++ & 255}`;

const q = (xs: number[], p: number) => { if (!xs.length) return null; const s = [...xs].sort((a, b) => a - b); return Math.round(s[Math.min(s.length - 1, Math.ceil(p * s.length) - 1)]); };
const stats = (xs: number[]) => ({ n: xs.length, p50: q(xs, 0.5), p95: q(xs, 0.95), p99: q(xs, 0.99), max: xs.length ? Math.round(Math.max(...xs)) : null });

// ---------- simulated donor ----------
interface Donor { ws: WebSocket; ip: string; busyMs: number[]; jobs: number; stop(): void; kill(): void }
async function startDonor(): Promise<Donor> {
  const ip = nextIp();
  const ws = new WebSocket(WS_URL, { headers: { "x-forwarded-for": ip } });
  const d: Donor = { ws, ip, busyMs: [], jobs: 0, stop: () => ws.close(1000), kill: () => ws.terminate() };
  const cancelled = new Set<string>();
  await new Promise<void>((res, rej) => { ws.on("open", res); ws.on("error", rej); });
  ws.send(JSON.stringify({ type: "hello", role: "worker", model: MODEL, key: KEY }));
  const hb = setInterval(() => ws.readyState === 1 && ws.send(JSON.stringify({ type: "heartbeat" })), 5000);
  ws.on("close", () => clearInterval(hb));
  ws.on("message", async (raw) => {
    const m = JSON.parse(raw.toString());
    if (m.type === "cancel") { cancelled.add(m.id); return; }
    if (m.type !== "job") return;
    const t0 = performance.now();
    await sleep(SIM.ttftMs * rand(0.8, 1.2));
    for (let i = 0; i < SIM.tokens && !cancelled.has(m.id) && ws.readyState === 1; i++) {
      ws.send(JSON.stringify({ type: "delta", id: m.id, box: box("tok ") }));
      await sleep(SIM.tokenMs * rand(0.8, 1.2));
    }
    lastServiceMs = performance.now() - t0;
    if (ws.readyState === 1) ws.send(JSON.stringify({ type: "done", id: m.id, tokensPerSec: 25 }));
    d.jobs++; d.busyMs.push(lastServiceMs);
  });
  return d;
}

// ---------- simulated chat user ----------
interface Outcome { kind: "ok" | string; total: number; firstToken: number | null; retried: boolean; overhead?: number }
interface User { ws: WebSocket; ip: string; ask(): Promise<Outcome>; close(): void }
async function startUser(ip = nextIp()): Promise<User> {
  const ws = new WebSocket(WS_URL, { headers: { "x-forwarded-for": ip } });
  await new Promise<void>((res, rej) => { ws.on("open", res); ws.on("error", rej); });
  await new Promise<void>((res) => { ws.once("message", () => res()); ws.send(JSON.stringify({ type: "hello", role: "client" })); }); // let in: anything sent before this is ignored
  let pending: ((o: Outcome) => void) | undefined, t0 = 0, first: number | null = null, retried = false;
  ws.on("message", (raw) => {
    const m = JSON.parse(raw.toString());
    if (m.type === "queued" && m.retry) retried = true;
    if (m.type === "routed") ws.send(JSON.stringify(question(m, "load test")));
    if (m.type === "delta" && first === null) first = performance.now() - t0;
    const end = (kind: string) => { const p = pending; pending = undefined; p?.({ kind, total: performance.now() - t0, firstToken: first, retried }); };
    if (m.type === "done") end("ok");
    else if (m.type === "error") end(m.code);
  });
  ws.on("close", () => pending?.({ kind: "disconnected", total: performance.now() - t0, firstToken: first, retried }));
  return {
    ws, ip,
    ask: () => new Promise((res) => { if (ws.readyState !== 1) return res({ kind: "disconnected", total: 0, firstToken: null, retried: false }); pending = res; t0 = performance.now(); first = null; retried = false; ws.send(JSON.stringify({ type: "chat", model: MODEL })); }),
    close: () => ws.close(1000),
  };
}

// The room's own status, because the site-wide one lags a few seconds behind.
let roomId = "";
async function status() { return ((await (await fetch(`${HTTP}/api/rooms/${roomId}`)).json()) as any).status; }

function summarize(name: string, outcomes: Outcome[], wallS: number, extra: Record<string, unknown> = {}) {
  const by: Record<string, number> = {}; for (const o of outcomes) by[o.kind] = (by[o.kind] ?? 0) + 1;
  const ok = outcomes.filter((o) => o.kind === "ok");
  return {
    scenario: name, requests: outcomes.length, outcomes: by,
    successRate: outcomes.length ? +(ok.length / outcomes.length).toFixed(4) : null,
    throughputPerSec: +(ok.length / wallS).toFixed(2), wallSeconds: +wallS.toFixed(1),
    firstTokenMs: stats(ok.map((o) => o.firstToken!).filter((x) => x != null)), totalMs: stats(ok.map((o) => o.total)),
    retriedAndSucceeded: ok.filter((o) => o.retried).length, ...extra,
  };
}

// ---------- scenarios ----------
type Result = ReturnType<typeof summarize>;
const scenarios: Record<string, () => Promise<Result>> = {
  // One request at a time against idle donors: total - service time = coordinator overhead.
  async baseline() {
    const donors = await Promise.all(Array.from({ length: 5 }, startDonor)); await sleep(300);
    const outs: Outcome[] = []; const t0 = performance.now();
    for (let i = 0; i < 100; i++) { const u = await startUser(); const o = await u.ask(); o.overhead = o.total - lastServiceMs; outs.push(o); u.close(); }
    const wall = (performance.now() - t0) / 1000;
    const ok = outs.filter((o) => o.kind === "ok");
    const r = summarize("baseline (idle, 5 donors, 100 sequential requests)", outs, wall, {
      overheadMs: stats(ok.map((o) => o.overhead!)), note: "overhead = user-measured total minus the donor's own measured processing time for that request: routing + queue + two WebSocket hops over loopback",
    });
    donors.forEach((d) => d.stop()); await sleep(300); return r;
  },
  // Many users with think time, capacity about equal to offered load.
  async steady() {
    const W = 20, U = 100, R = 5;
    const donors = await Promise.all(Array.from({ length: W }, startDonor)); await sleep(300);
    const users = await Promise.all(Array.from({ length: U }, () => startUser()));
    const outs: Outcome[] = []; let peakQueue = 0; const t0 = performance.now();
    const poll = setInterval(async () => { peakQueue = Math.max(peakQueue, (await status()).queueDepth); }, 500);
    await Promise.all(users.map(async (u) => { await sleep(rand(0, 3000)); for (let i = 0; i < R; i++) { outs.push(await u.ask()); await sleep(rand(1000, 5000)); } }));
    clearInterval(poll); const wall = (performance.now() - t0) / 1000;
    const idealPerSec = W / (SERVICE_MS / 1000);
    const r = summarize(`steady (${W} donors, ${U} users x ${R} requests)`, outs, wall, { donors: W, users: U, peakQueueDepth: peakQueue, donorCapacityPerSec: +idealPerSec.toFixed(1), jobsPerDonor: stats(donors.map((d) => d.jobs)) });
    users.forEach((u) => u.close()); donors.forEach((d) => d.stop()); await sleep(300); return r;
  },
  // Everyone asks at once against few donors: queue fills, then the coordinator must shed load cleanly.
  async overload() {
    const W = 10, U = 120;
    const donors = await Promise.all(Array.from({ length: W }, startDonor)); await sleep(300);
    const users = await Promise.all(Array.from({ length: U }, () => startUser()));
    const t0 = performance.now(); let peakQueue = 0;
    const poll = setInterval(async () => { peakQueue = Math.max(peakQueue, (await status()).queueDepth); }, 200);
    const outs = await Promise.all(users.map((u) => u.ask()));
    clearInterval(poll); const wall = (performance.now() - t0) / 1000;
    const r = summarize(`overload (${W} donors, ${U} simultaneous requests, queue cap 50)`, outs, wall, { donors: W, users: U, peakQueueDepth: peakQueue });
    users.forEach((u) => u.close()); donors.forEach((d) => d.stop()); await sleep(300); return r;
  },
  // 30% of donors vanish mid-run (tab closed / network drop), then come back.
  async chaos() {
    const W = 20, U = 80, R = 5;
    let donors = await Promise.all(Array.from({ length: W }, startDonor)); await sleep(300);
    const users = await Promise.all(Array.from({ length: U }, () => startUser()));
    const outs: Outcome[] = []; const t0 = performance.now(); let killed = 0;
    const killer = (async () => {
      await sleep(12_000);
      for (const d of donors.slice(0, Math.floor(W * 0.3))) { d.kill(); killed++; }
      await sleep(8_000);
      donors.push(...(await Promise.all(Array.from({ length: killed }, startDonor)))); // tabs reopen
    })();
    await Promise.all(users.map(async (u) => { await sleep(rand(0, 2000)); for (let i = 0; i < R; i++) { outs.push(await u.ask()); await sleep(rand(1000, 4000)); } }));
    await killer; const wall = (performance.now() - t0) / 1000;
    const s = await status();
    const r = summarize(`chaos (${W} donors, 30% killed at t=12s and restored at t=20s, ${U} users x ${R})`, outs, wall, { donorsKilled: killed, serverFailovers: s.requests.failovers, serverWorkerLostErrors: s.errorsByCode.worker_lost ?? 0 });
    users.forEach((u) => u.close()); donors.forEach((d) => d.stop()); await sleep(300); return r;
  },
  // One abusive IP hammers the endpoint while legitimate users keep working.
  async abuse() {
    const donors = await Promise.all(Array.from({ length: 10 }, startDonor)); await sleep(300);
    const bad = await startUser("203.0.113.7"); const good = await Promise.all(Array.from({ length: 20 }, () => startUser()));
    const abuse: Outcome[] = []; const legit: Outcome[] = []; const t0 = performance.now();
    const attacker = (async () => { for (let i = 0; i < 200; i++) { abuse.push(await bad.ask()); } })();
    await Promise.all(good.map(async (u) => { for (let i = 0; i < 3; i++) { legit.push(await u.ask()); await sleep(500); } }));
    await attacker; const wall = (performance.now() - t0) / 1000;
    const a = summarize("abuse: 1 IP sends 200 requests back-to-back", abuse, wall);
    const l = summarize("abuse: legitimate users during the attack (20 users x 3)", legit, wall);
    bad.close(); good.forEach((u) => u.close()); donors.forEach((d) => d.stop()); await sleep(300);
    return { ...l, scenario: "abuse (1 IP, 200 requests) with legit traffic alongside", abuserAllowed: a.outcomes.ok ?? 0, abuserRateLimited: a.outcomes.rate_limited ?? 0, abuserOther: a.requests - (a.outcomes.ok ?? 0) - (a.outcomes.rate_limited ?? 0), legitSuccessRate: l.successRate };
  },
};

// ---------- main ----------
let child: ChildProcess | undefined;
async function main() {
  if (!flag("no-spawn")) {
    child = spawn(process.execPath, ["--import", "tsx", "server/src/index.ts"], { env: { ...process.env, PORT: String(PORT), TRUST_PROXY: "1", DATA_DIR: fs.mkdtempSync(path.join(os.tmpdir(), "gpushare-load-")), QUIET: "1" }, stdio: ["ignore", "ignore", "inherit"] });
    for (let i = 0; i < 50; i++) { try { await fetch(`${HTTP}/healthz`); break; } catch { await sleep(200); } }
  }
  const made: any = await (await fetch(`${HTTP}/api/rooms`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "Load test", model: MODEL }) })).json();
  roomId = made.id; WS_URL += `?room=${roomId}`;
  const only = opt("only", "");
  const results: Result[] = [];
  for (const [name, fn] of Object.entries(scenarios)) {
    if (only && only !== name) continue;
    process.stderr.write(`running ${name}...\n`);
    results.push(await fn());
  }
  const final = await status();
  const rss = child?.pid ? Number(fs.readFileSync(`/proc/${child.pid}/status`, "utf8").match(/VmRSS:\s+(\d+)/)?.[1] ?? 0) / 1024 : null;
  const out = {
    generatedAt: new Date().toISOString(),
    environment: { node: process.version, cpus: os.cpus().length, cpuModel: os.cpus()[0]?.model, platform: `${os.platform()} ${os.release()}`, note: "server, simulated donors and simulated users share one machine over loopback" },
    simulatedDonor: { ...SIM, nominalServiceMs: SERVICE_MS }, results,
    serverAfterRun: { requests: final.requests, latencyMs: final.latencyMs, serverRssMB: rss ? Math.round(rss) : null },
  };
  const dir = path.resolve(import.meta.dirname, "../docs");
  if (!only) { fs.writeFileSync(path.join(dir, "loadtest-results.json"), JSON.stringify(out, null, 2) + "\n"); }
  console.log(JSON.stringify(out, null, 2));
  child?.kill();
}
main().catch((e) => { console.error(e); child?.kill(); process.exit(1); });
