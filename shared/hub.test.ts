import { test } from "node:test";
import assert from "node:assert/strict";
import { Hub, type Conn } from "./hub.js";
import { MODELS } from "./models.js";
import { KEY, box, question, unbox } from "./fake.js";
import { pickWorker, type WorkerInfo } from "./balancer.js";

const M = MODELS[0].id, M2 = MODELS[1].id;
class Fake implements Conn {
  got: any[] = []; closed = false; asks = "hi"; answer = (_m: any) => {};
  send(d: string) { const m = JSON.parse(d); this.got.push(m); if (m.type === "routed") this.answer(m); }
  close() { this.closed = true; }
  last(type: string) { return [...this.got].reverse().find((m) => m.type === type); }
  all(type: string) { return this.got.filter((m) => m.type === type); }
}
const open = (hub: Hub, ip: string, hello: object) => { const c = new Fake(); const s = hub.connect(c, ip); c.answer = (m) => s.message(JSON.stringify(question(m, c.asks))); s.message(JSON.stringify({ key: KEY, ...hello })); return { c, s }; };
const tick = () => new Promise((r) => setTimeout(r, 5));
const worker = (hub: Hub, ip = "1.1.1.1", model = M) => open(hub, ip, { type: "hello", role: "worker", model });
const client = async (hub: Hub, ip = "9.9.9.9") => { const x = open(hub, ip, { type: "hello", role: "client" }); await tick(); return x; };
const chat = (x: { c: Fake; s: { message(r: string): void } }, text = "hi", model = M) => { x.c.asks = text; x.s.message(JSON.stringify({ type: "chat", model })); };
const dispose = (...h: { s: { close(): void } }[]) => h.forEach((x) => x.s.close());

test("routes a chat to a worker and streams back", async () => {
  const hub = new Hub(); const w = worker(hub); const c = await client(hub);
  chat(c); const job = w.c.last("job");
  assert.ok(job); assert.equal(unbox(job.box), "hi"); assert.equal(job.key, KEY);
  w.s.message(JSON.stringify({ type: "delta", id: job.id, box: box("yo") }));
  w.s.message(JSON.stringify({ type: "done", id: job.id, tokensPerSec: 5 }));
  assert.equal(c.c.last("delta").box, box("yo")); assert.equal(c.c.last("done").tokensPerSec, 5);
  dispose(w, c);
});
test("no workers -> error", async () => {
  const hub = new Hub(); const c = await client(hub); chat(c);
  assert.equal(c.c.last("error").code, "no_workers"); dispose(c);
});
test("routes by model", async () => {
  const hub = new Hub(); const a = worker(hub, "1.1.1.1", M), b = worker(hub, "2.2.2.2", M2); const c = await client(hub);
  chat(c, "hi", M2); assert.ok(b.c.last("job")); assert.equal(a.c.last("job"), undefined); dispose(a, b, c);
});
test("refuses unsealed chats, damaged boxes and oversized ones", async () => {
  const hub = new Hub(); const w = worker(hub); const c = await client(hub);
  c.s.message(JSON.stringify({ type: "chat", model: M, messages: [{ role: "user", content: "x" }] })); assert.equal(c.c.last("error").code, "bad_request"); assert.equal(c.c.last("routed"), undefined);
  for (const bad of [{ box: "x".repeat(14_001) }, { box: "short" }, { box: "<b>".repeat(50) }, { box: undefined }, { key: "x" }]) {
    c.c.got = []; c.c.answer = (m) => c.s.message(JSON.stringify({ ...question(m), ...bad })); c.s.message(JSON.stringify({ type: "chat", model: M })); assert.equal(c.c.last("error").code, "bad_request");
  }
  assert.equal(w.c.last("job"), undefined); dispose(w, c);
});
test("a question goes only to the computer that was picked, once", async () => {
  const hub = new Hub(); const w1 = worker(hub, "1.1.1.1"); const c = await client(hub); const sent: any[] = []; c.c.answer = (m) => sent.push(m); chat(c);
  const w2 = worker(hub, "2.2.2.2"); assert.equal(w1.c.last("job"), undefined, "picked, but nothing to read yet"); w1.s.close(); assert.equal(sent.length, 2);
  c.s.message(JSON.stringify(question(sent[0]))); assert.equal(w2.c.last("job"), undefined, "sealed for the one that left");
  for (let i = 0; i < 2; i++) c.s.message(JSON.stringify(question(sent[1]))); assert.equal(w2.c.all("job").length, 1); dispose(w2, c);
});
test("a question the computer can't open fails at once instead of being tried elsewhere", async () => {
  const hub = new Hub(); const w = worker(hub), spare = worker(hub, "2.2.2.2"); const c = await client(hub); chat(c); const [on, other] = w.c.last("job") ? [w, spare] : [spare, w];
  on.s.message(JSON.stringify({ type: "error", id: on.c.last("job").id, unopened: true })); assert.equal(c.c.last("error").code, "unopened"); assert.equal(other.c.last("job"), undefined); dispose(w, spare, c);
});
test("a page that never sends its question doesn't hold a computer for long", async () => {
  const hub = new Hub({ limits: { questionTimeoutMs: 20 } }); const w = worker(hub); const a = await client(hub), b = await client(hub, "8.8.8.8"); a.c.answer = () => {}; chat(a); chat(b);
  assert.equal(w.c.last("job"), undefined); await new Promise((r) => setTimeout(r, 40)); assert.equal(a.c.last("error").code, "question_timeout"); assert.ok(w.c.last("job")); dispose(w, a, b);
});
test("rate limits per connection", async () => {
  const hub = new Hub(); const w = worker(hub); const c = await client(hub);
  for (let i = 0; i < 9; i++) { chat(c); const j = w.c.last("job"); if (j && i < 8) { w.s.message(JSON.stringify({ type: "delta", id: j.id, box: box("ok") })); w.s.message(JSON.stringify({ type: "done", id: j.id })); } }
  assert.equal(c.c.last("error").code, "rate_limited"); dispose(w, c);
});
test("fails over to another worker if one dies before first token", async () => {
  const hub = new Hub(); const w1 = worker(hub, "1.1.1.1"); const c = await client(hub); chat(c);
  const w2 = worker(hub, "2.2.2.2"); w1.s.close();
  assert.ok(w2.c.last("job")); assert.equal(c.c.last("error"), undefined); dispose(w2, c);
});
test("truncates runaway output", async () => {
  const hub = new Hub(); const w = worker(hub); const c = await client(hub); chat(c); const id = w.c.last("job").id;
  for (let i = 0; i < 800; i++) w.s.message(JSON.stringify({ type: "delta", id, box: box("a") }));
  assert.equal(c.c.last("done").truncated, true); assert.ok(w.c.last("cancel")); dispose(w, c);
});
test("a reasoning model gets a longer answer, and reports hitting its limit", async () => {
  const big = MODELS.find((m) => m.thinks)!;
  const hub = new Hub({ limits: { maxWorkerMsgsPer10s: 1e6 } }); const w = worker(hub, "1.1.1.1", big.id), small = worker(hub, "2.2.2.2"); const c = await client(hub), c2 = await client(hub, "8.8.8.8");
  chat(c2); assert.equal(small.c.last("job").maxTokens, 400);
  chat(c, "hi", big.id); const job = w.c.last("job");
  assert.equal(job.maxTokens, 2048);
  for (let i = 0; i < 2048; i++) w.s.message(JSON.stringify({ type: "delta", id: job.id, box: box("a") }));
  assert.equal(c.c.last("done"), undefined);
  w.s.message(JSON.stringify({ type: "done", id: job.id, truncated: true })); assert.equal(c.c.last("done").truncated, true);
  chat(c, "again", big.id); const id = w.c.last("job").id;
  for (let i = 0; i < 2 * 2048; i++) w.s.message(JSON.stringify({ type: "delta", id, box: box("a") }));
  assert.ok(w.c.last("cancel")); assert.equal(c.c.all("done").length, 2); dispose(w, small, c, c2);
});
test("limits workers per ip and rejects unknown models", async () => {
  const hub = new Hub(); const ws = [1, 2, 3, 4].map(() => worker(hub));
  const extra = worker(hub); assert.ok(extra.c.closed);
  const bad = open(hub, "5.5.5.5", { type: "hello", role: "worker", model: "evil" }); assert.ok(bad.c.closed); dispose(...ws);
});
test("turnstile check gates clients", async () => {
  const hub = new Hub({ verifyHuman: async (t) => t === "ok" });
  const bad = open(hub, "3.3.3.3", { type: "hello", role: "client", turnstile: "no" }); await tick(); assert.ok(bad.c.closed);
  const good = open(hub, "3.3.3.4", { type: "hello", role: "client", turnstile: "ok" }); await tick(); assert.ok(!good.c.closed); assert.ok(good.c.last("stats")); dispose(good);
});
test("oversized frames close the connection", () => {
  const hub = new Hub(); const x = open(hub, "7.7.7.7", { type: "hello", role: "client" }); x.s.message("x".repeat(20000));
  assert.ok(x.c.closed);
});
test("balancer prefers faster, skips stale and saturated", () => {
  const mk = (id: string, o: Partial<WorkerInfo> = {}): WorkerInfo => ({ id, model: "m", inflight: 0, maxConcurrent: 1, latencyMs: 500, lastSeen: 1000, ...o });
  assert.equal(pickWorker([mk("a", { latencyMs: 900 }), mk("b", { latencyMs: 300 })], "m", 1000)?.id, "b");
  assert.equal(pickWorker([mk("a", { inflight: 1 }), mk("b")], "m", 1000)?.id, "b");
  assert.equal(pickWorker([mk("a", { lastSeen: 0 })], "m", 100_000), undefined);
});
