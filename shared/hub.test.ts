import { test } from "node:test";
import assert from "node:assert/strict";
import { Hub, type Conn } from "./hub.js";
import { MODELS } from "./models.js";
import { pickWorker, type WorkerInfo } from "./balancer.js";

const M = MODELS[0].id, M2 = MODELS[1].id;
class Fake implements Conn {
  got: any[] = []; closed = false;
  send(d: string) { this.got.push(JSON.parse(d)); }
  close() { this.closed = true; }
  last(type: string) { return [...this.got].reverse().find((m) => m.type === type); }
  all(type: string) { return this.got.filter((m) => m.type === type); }
}
const open = (hub: Hub, ip: string, hello: object) => { const c = new Fake(); const s = hub.connect(c, ip); s.message(JSON.stringify(hello)); return { c, s }; };
const tick = () => new Promise((r) => setTimeout(r, 5));
const worker = (hub: Hub, ip = "1.1.1.1", model = M) => open(hub, ip, { type: "hello", role: "worker", model });
const client = async (hub: Hub, ip = "9.9.9.9") => { const x = open(hub, ip, { type: "hello", role: "client" }); await tick(); return x; };
const chat = (x: { s: { message(r: string): void } }, text = "hi", model = M) => x.s.message(JSON.stringify({ type: "chat", model, messages: [{ role: "user", content: text }] }));
const dispose = (...h: { s: { close(): void } }[]) => h.forEach((x) => x.s.close());

test("routes a chat to a worker and streams back", async () => {
  const hub = new Hub(); const w = worker(hub); const c = await client(hub);
  chat(c); const job = w.c.last("job");
  assert.ok(job); assert.equal(job.messages[0].role, "system");
  w.s.message(JSON.stringify({ type: "delta", id: job.id, text: "yo" }));
  w.s.message(JSON.stringify({ type: "done", id: job.id, tokensPerSec: 5 }));
  assert.equal(c.c.last("delta").text, "yo"); assert.equal(c.c.last("done").tokensPerSec, 5);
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
test("rejects system messages and oversized prompts", async () => {
  const hub = new Hub(); const w = worker(hub); const c = await client(hub);
  c.s.message(JSON.stringify({ type: "chat", model: M, messages: [{ role: "system", content: "x" }] }));
  assert.equal(c.c.last("error").code, "bad_request");
  chat(c, "x".repeat(2001)); assert.equal(c.c.last("error").code, "bad_request"); dispose(w, c);
});
test("rate limits per connection", async () => {
  const hub = new Hub(); const w = worker(hub); const c = await client(hub);
  for (let i = 0; i < 9; i++) { chat(c); const j = w.c.last("job"); if (j && i < 8) { w.s.message(JSON.stringify({ type: "delta", id: j.id, text: "ok" })); w.s.message(JSON.stringify({ type: "done", id: j.id })); } }
  assert.equal(c.c.last("error").code, "rate_limited"); dispose(w, c);
});
test("fails over to another worker if one dies before first token", async () => {
  const hub = new Hub(); const w1 = worker(hub, "1.1.1.1"); const c = await client(hub); chat(c);
  const w2 = worker(hub, "2.2.2.2"); w1.s.close();
  assert.ok(w2.c.last("job")); assert.equal(c.c.last("error"), undefined); dispose(w2, c);
});
test("truncates runaway output", async () => {
  const hub = new Hub(); const w = worker(hub); const c = await client(hub); chat(c); const id = w.c.last("job").id;
  for (let i = 0; i < 4; i++) w.s.message(JSON.stringify({ type: "delta", id, text: "a".repeat(1500) }));
  assert.equal(c.c.last("done").truncated, true); assert.ok(w.c.last("cancel")); dispose(w, c);
});
test("a reasoning model gets a longer answer, no system prompt, and reports hitting its limit", async () => {
  const big = MODELS.find((m) => m.thinks)!;
  const hub = new Hub(); const w = worker(hub, "1.1.1.1", big.id), small = worker(hub, "2.2.2.2"); const c = await client(hub), c2 = await client(hub, "8.8.8.8");
  chat(c2); assert.equal(small.c.last("job").maxTokens, 400);
  chat(c, "hi", big.id); const job = w.c.last("job");
  assert.equal(job.maxTokens, 2048); assert.deepEqual(job.messages, [{ role: "user", content: "hi" }]);
  for (let i = 0; i < 4; i++) w.s.message(JSON.stringify({ type: "delta", id: job.id, text: "a".repeat(1500) }));
  assert.equal(c.c.last("done"), undefined);
  w.s.message(JSON.stringify({ type: "done", id: job.id, truncated: true })); assert.equal(c.c.last("done").truncated, true);
  chat(c, "again", big.id); const id = w.c.last("job").id;
  for (let i = 0; i < 9; i++) w.s.message(JSON.stringify({ type: "delta", id, text: "a".repeat(1500) }));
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
