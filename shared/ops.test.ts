import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { Hub, type Conn } from "./hub.js";
import { MODELS } from "./models.js";
import { KEY, box, question } from "./fake.js";
import { Histogram, Metrics, toPrometheus } from "./metrics.js";
import { jsonLogger, redact } from "./log.js";
import { handleOps } from "./ops.js";

const M = MODELS[0].id;
class Fake implements Conn {
  got: any[] = []; closed = false; asks = "hi"; answer = (_m: any) => {};
  send(d: string) { const m = JSON.parse(d); this.got.push(m); if (m.type === "routed") this.answer(m); }
  close() { this.closed = true; }
  last(type: string) { return [...this.got].reverse().find((m) => m.type === type); }
}
// Without verifyHuman, hello is handled synchronously, so no await is needed.
const open = (hub: Hub, ip: string, hello: object) => { const c = new Fake(); const s = hub.connect(c, ip); c.answer = (m) => s.message(JSON.stringify(question(m, c.asks))); s.message(JSON.stringify({ key: KEY, ...hello })); return { c, s }; };
const worker = (hub: Hub, ip: string) => open(hub, ip, { type: "hello", role: "worker", model: M });
const client = (hub: Hub, ip = "9.9.9.9") => open(hub, ip, { type: "hello", role: "client" });
const chat = (x: { c: Fake; s: { message(r: string): void } }, text = "secret prompt text") => { x.c.asks = text; x.s.message(JSON.stringify({ type: "chat", model: M })); };
const send = (x: { s: { message(r: string): void } }, o: object) => x.s.message(JSON.stringify(o));

test("histogram quantiles and prometheus buckets", () => {
  const h = new Histogram();
  for (let i = 1; i <= 100; i++) h.observe(i * 10); // 10..1000 ms
  assert.equal(h.quantile(0.5), 500); assert.equal(h.quantile(0.95), 950); assert.equal(h.quantile(0.99), 990);
  assert.equal(new Histogram().quantile(0.5), null);
  const b = h.buckets(); assert.equal(b[b.length - 1].count, 100); assert.equal(b.find((x) => x.le === "0.5")!.count, 50);
  h.observe(NaN); h.observe(-5); assert.equal(h.count, 100);
});

test("error rate counts only service errors, over a rolling window", () => {
  let t = 1_000_000; const m = new Metrics(() => t);
  m.recordSuccess(); m.recordSuccess(); m.recordSuccess();
  m.recordError("bad_request"); m.recordError("rate_limited"); // user errors: excluded
  m.recordError("worker_error");
  assert.equal(m.windowStats().errorRate, 0.25);
  t += 6 * 60_000; // everything ages out of the 5 min window
  assert.equal(m.windowStats().errorRate, null);
  assert.equal(m.counters.chat_completed, 3); // counters are cumulative
});

test("prometheus output is well formed", () => {
  const m = new Metrics(); m.inc("chat_requests"); m.recordError("timeout"); m.e2e.observe(1200);
  const out = toPrometheus(m, { queue_depth: 3 });
  assert.match(out, /gpushare_queue_depth 3/); assert.match(out, /gpushare_chat_requests_total 1/);
  assert.match(out, /gpushare_errors_total\{code="timeout"\} 1/); assert.match(out, /gpushare_request_seconds_bucket\{le="\+Inf"\} 1/);
});

test("logger emits one JSON line and redacts prompt-bearing fields", () => {
  const lines: string[] = []; const log = jsonLogger((l) => lines.push(l), () => 0);
  log("info", "x", { job: "a", text: "hello", messages: [1], box: "x", access: "x", ip: "1.2.3.4", n: 2 });
  const o = JSON.parse(lines[0]); assert.deepEqual(o, { ts: "1970-01-01T00:00:00.000Z", level: "info", event: "x", job: "a", n: 2 });
  assert.deepEqual(redact({ content: "x", keep: 1 }), { keep: 1 });
});

test("hub never logs prompt text or IPs, and status reflects activity", () => {
  const lines: string[] = []; const hub = new Hub({ log: jsonLogger((l) => lines.push(l)) });
  const w = worker(hub, "1.1.1.1"); const c = client(hub, "8.8.8.8"); chat(c, "my secret prompt");
  const job = w.c.last("job"); send(w, { type: "delta", id: job.id, box: box("secret reply") }); send(w, { type: "done", id: job.id, tokensPerSec: 4 });
  const all = lines.join("\n"); assert.ok(all.includes("job_done") && all.includes("worker_joined"));
  for (const bad of ["my secret prompt", "secret reply", box("my secret prompt"), box("secret reply"), KEY, "1.1.1.1", "8.8.8.8"]) assert.ok(!all.includes(bad), bad);
  const s = hub.status(); assert.equal(s.workers.healthy, 1); assert.equal(s.requests.completed, 1); assert.equal(s.requests.total, 1);
  assert.equal(s.latencyMs.request.count, 1); assert.equal(s.queueDepth, 0);
  assert.ok(!JSON.stringify(s).includes("8.8.8.8")); w.s.close(); c.s.close();
});

test("worker error before first token retries on a different donor", () => {
  const hub = new Hub(); const w1 = worker(hub, "1.1.1.1"); const c = client(hub); chat(c);
  const w2 = worker(hub, "2.2.2.2");
  const j1 = w1.c.last("job"); assert.ok(j1);
  send(w1, { type: "error", id: j1.id });
  const j2 = w2.c.last("job"); assert.ok(j2, "retried on w2"); assert.equal(c.c.last("error"), undefined);
  assert.equal(hub.status().requests.failovers, 1);
  send(w2, { type: "delta", id: j2.id, box: box("ok") }); send(w2, { type: "done", id: j2.id }); assert.ok(c.c.last("done"));
  w1.s.close(); w2.s.close(); c.s.close();
});

test("a failed job is not retried on the donor that failed it", () => {
  const hub = new Hub(); const w1 = worker(hub, "1.1.1.1"); const c = client(hub); chat(c);
  send(w1, { type: "error", id: w1.c.last("job").id });
  assert.equal(w1.c.got.filter((m) => m.type === "job").length, 1);
  assert.equal(c.c.last("queued").retry, true); w1.s.close(); c.s.close();
});

test("worker error mid-stream restarts the answer on another donor; a second failure is surfaced", () => {
  const hub = new Hub(); const w1 = worker(hub, "1.1.1.1"); const w2 = worker(hub, "2.2.2.2"); const c = client(hub); chat(c);
  const [first, other] = w1.c.last("job") ? [w1, w2] : [w2, w1]; const j = first.c.last("job");
  send(first, { type: "delta", id: j.id, box: box("a") }); send(first, { type: "error", id: j.id });
  assert.ok(c.c.last("restart"), "client told to discard partial text"); const j2 = other.c.last("job"); assert.ok(j2);
  assert.equal(hub.status().requests.failovers, 1); assert.equal(hub.metrics.counters.failovers_mid_stream, 1);
  send(other, { type: "delta", id: j2.id, box: box("b") }); send(other, { type: "error", id: j2.id }); // retries exhausted
  assert.equal(c.c.last("error").code, "worker_error"); assert.equal(hub.status().errorsByCode.worker_error, 1);
  w1.s.close(); w2.s.close(); c.s.close();
});

test("donor dies mid-answer: answer restarts elsewhere and completes", () => {
  const hub = new Hub(); const w1 = worker(hub, "1.1.1.1"); const c = client(hub); chat(c); const w2 = worker(hub, "2.2.2.2");
  send(w1, { type: "delta", id: w1.c.last("job").id, box: box("par") }); w1.s.close();
  assert.ok(c.c.last("restart")); const j = w2.c.last("job"); assert.ok(j);
  send(w2, { type: "delta", id: j.id, box: box("full") }); send(w2, { type: "done", id: j.id });
  assert.ok(c.c.last("done")); assert.equal(c.c.last("error"), undefined); w2.s.close(); c.s.close();
});

test("silent worker hits first-token timeout and the job fails over", () => {
  mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
  try {
    const hub = new Hub(); const w1 = worker(hub, "1.1.1.1"); const c = client(hub); chat(c); const w2 = worker(hub, "2.2.2.2");
    for (let i = 0; i < 7; i++) { mock.timers.tick(5_000); send(w1, { type: "heartbeat" }); send(w2, { type: "heartbeat" }); } // alive but never produces a token
    assert.ok(w2.c.last("job"), "job moved to w2"); assert.equal(hub.status().requests.failovers, 1);
    w1.s.close(); w2.s.close(); c.s.close();
  } finally { mock.timers.reset(); }
});

test("stale worker is evicted by sweep and shows in metrics", () => {
  mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"] });
  try {
    const hub = new Hub(); const w = worker(hub, "1.1.1.1"); assert.equal(hub.status().workers.healthy, 1);
    mock.timers.tick(16_000); hub.sweep();
    assert.ok(w.c.closed); assert.equal(hub.status().workers.connected, 0); assert.equal(hub.metrics.counters.worker_heartbeat_timeouts, 1);
    assert.equal(hub.devices()[0].state, "silent"); mock.timers.tick(11 * 60_000); hub.sweep(); assert.equal(hub.devices().length, 0);
  } finally { mock.timers.reset(); }
});

test("a tab that goes to sleep hands its chat over, is listed as asleep, and comes back as itself", () => {
  const hub = new Hub(), hello = { type: "hello", role: "worker", model: M, name: "Laptop", tab: "t1" };
  const w1 = open(hub, "1.1.1.1", hello), c = client(hub); chat(c); const w2 = worker(hub, "2.2.2.2");
  send(w1, { type: "sleeping" }); assert.ok(w1.c.closed); assert.ok(w2.c.last("job"), "moved at once");
  assert.deepEqual(hub.devices().map((d) => d.state).sort(), ["asleep", "busy"]); assert.equal(hub.status().workers.healthy, 1);
  const back = open(hub, "1.1.1.1", hello); assert.deepEqual(hub.devices().map((d) => [d.name, d.state]), [["Unnamed device", "busy"], ["Laptop", "idle"]]);
  for (const x of [w2, back, c]) x.s.close(); assert.equal(hub.devices().length, 0, "closing the tab on purpose leaves nothing behind");
});

test("ops endpoints: healthz, status, metrics auth", () => {
  const hub = new Hub();
  const h = JSON.parse(handleOps(hub, "/healthz", null)!.body); assert.equal(h.ok, true); assert.equal(h.ready, false);
  const w = worker(hub, "1.1.1.1"); assert.equal(JSON.parse(handleOps(hub, "/healthz", null)!.body).ready, true);
  const st = handleOps(hub, "/api/status", null)!; assert.equal(st.headers["access-control-allow-origin"], "*");
  assert.equal(handleOps(hub, "/metrics", null)!.status, 200);
  assert.equal(handleOps(hub, "/metrics", null, "tok")!.status, 401);
  assert.equal(handleOps(hub, "/metrics", "Bearer wrong", "tok")!.status, 401);
  assert.equal(handleOps(hub, "/metrics", "Bearer tok", "tok")!.status, 200);
  assert.equal(handleOps(hub, "/nope", null), null); w.s.close();
});
